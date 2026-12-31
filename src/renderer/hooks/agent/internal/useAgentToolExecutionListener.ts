/**
 * useAgentToolExecutionListener - registers `window.maestro.process.onToolExecution`
 *
 * Buffers tool events (running/completed/failed) and merges them into the
 * matching tab's logs. Identification rules (preserved verbatim):
 *  1. If the event has a `toolCallId`, build a deterministic log id
 *     `tool-${toolCallId}` and merge by id.
 *  2. Otherwise (Codex and similar agents that don't emit a call id), if
 *     the event finalises a tool call, walk the log array from newest to
 *     oldest and attribute it to the most recent still-`running` entry
 *     with the same `toolName`.
 *  3. Failing both, append a fresh tool log.
 *
 * The hook owns no shared state; it pulls `setSessions` from the store
 * lazily per-event so the closure stays small.
 */

import { useEffect, useRef } from 'react';
import { getSessionById, updateSessionWith } from '../../../stores/sessionStore';
import { noteRetryProgress } from '../../../stores/retryStore';
import { findChatTab, updateChatTabs } from '../../../utils/tabHelpers';
import { noteLiveTabOutput } from './helpers/liveTabOutput';
import { REGEX_AI_TAB } from '../../../utils/sessionIdParser';
import { useOwnedProcessEvent } from './useOwnedSessionGate';
import type { LogEntry } from '../../../types';

export const TOOL_PROGRESS_COALESCE_MS = 80;

type ToolCancelHandler = (sessionId: string, tabId?: string) => void;
const toolCancelHandlers = new Set<ToolCancelHandler>();

/**
 * Cancel any pending throttled tool progress updates for a tab (or all tabs of
 * `sessionId` when `tabId` is omitted). Called on user Stop (`turnInterrupt.ts`)
 * and turn exit (`useAgentExitListener.ts`) so stale progress timers never fire
 * after a turn has ended.
 */
export function cancelPendingToolUpdates(sessionId: string, tabId?: string): void {
	for (const cancel of toolCancelHandlers) {
		cancel(sessionId, tabId);
	}
}

type ToolExecutionCallback = Parameters<
	NonNullable<Window['maestro']['process']['onToolExecution']>
>[0];
type ToolExecutionEvent = Parameters<ToolExecutionCallback>[1];

interface PendingToolUpdate {
	actualSessionId: string;
	tabId: string;
	event: ToolExecutionEvent;
}

interface ToolThrottleEntry {
	timer: ReturnType<typeof setTimeout>;
	pending: PendingToolUpdate | null;
}

function mergePendingToolEvent(
	prev: ToolExecutionEvent,
	next: ToolExecutionEvent
): ToolExecutionEvent {
	const prevState = prev.state as NonNullable<LogEntry['metadata']>['toolState'] | undefined;
	const nextState = next.state as NonNullable<LogEntry['metadata']>['toolState'] | undefined;
	const mergedState =
		prevState || nextState
			? {
					...prevState,
					...nextState,
					input: nextState?.input ?? prevState?.input,
				}
			: undefined;
	const prevParent = (prev as { parentToolUseId?: string }).parentToolUseId;
	const nextParent = (next as { parentToolUseId?: string }).parentToolUseId;
	const mergedParent = nextParent ?? prevParent;
	return {
		...prev,
		...next,
		state: mergedState as ToolExecutionEvent['state'],
		...(mergedParent ? { parentToolUseId: mergedParent } : {}),
	} as ToolExecutionEvent;
}

function applyToolEventToStore(
	actualSessionId: string,
	tabId: string,
	toolEvent: ToolExecutionEvent,
	options?: { onlyUpdateRunningExisting?: boolean }
): void {
	const logId = toolEvent.toolCallId
		? `tool-${toolEvent.toolCallId}`
		: `tool-${Date.now()}-${toolEvent.toolName}`;

	updateSessionWith(actualSessionId, (s) => {
		const targetTab = findChatTab(s, tabId);
		if (!targetTab) return s;

		const newState = toolEvent.state as NonNullable<LogEntry['metadata']>['toolState'] | undefined;
		const isInteractive = s.claudeInteractive?.mode === 'interactive';
		const isFinalizing =
			newState?.status === 'completed' ||
			newState?.status === 'failed' ||
			newState?.status === 'error';

		let existingIdx = -1;
		if (toolEvent.toolCallId) {
			for (let i = targetTab.logs.length - 1; i >= 0; i--) {
				if (targetTab.logs[i].id === logId) {
					existingIdx = i;
					break;
				}
			}
		} else if (isFinalizing) {
			for (let i = targetTab.logs.length - 1; i >= 0; i--) {
				const log = targetTab.logs[i];
				if (
					log.source === 'tool' &&
					log.text === toolEvent.toolName &&
					log.metadata?.toolState?.status === 'running'
				) {
					existingIdx = i;
					break;
				}
			}
		}

		// Timer-driven coalesced progress updates must only refine an existing
		// tool card that is still running - never recreate a card that was
		// cleaned up on turn-end/Stop or reopen a stopped/completed card.
		if (options?.onlyUpdateRunningExisting) {
			if (existingIdx < 0) return s;
			if (targetTab.logs[existingIdx].metadata?.toolState?.status !== 'running') return s;
		}

		const parentToolUseId = (toolEvent as { parentToolUseId?: string }).parentToolUseId;
		let updatedLogs: LogEntry[];
		if (existingIdx >= 0) {
			const existing = targetTab.logs[existingIdx];
			const existingState = existing.metadata?.toolState;
			const mergedState: NonNullable<LogEntry['metadata']>['toolState'] = {
				...existingState,
				// A result that lands after the turn was drawn ended says how the call really went.
				...(newState?.status && { interrupted: undefined }),
				...newState,
				input: newState?.input ?? existingState?.input,
			};
			const mergedParentToolUseId = parentToolUseId ?? existing.metadata?.parentToolUseId;
			const mergedLog: LogEntry = {
				...existing,
				metadata: {
					...existing.metadata,
					toolState: mergedState,
					...(mergedParentToolUseId ? { parentToolUseId: mergedParentToolUseId } : {}),
				},
				...(isInteractive ? { renderStyle: 'text-stream' as const } : {}),
			};
			updatedLogs = targetTab.logs.slice();
			updatedLogs[existingIdx] = mergedLog;
		} else {
			const toolLog: LogEntry = {
				id: logId,
				timestamp: toolEvent.timestamp,
				source: 'tool',
				text: toolEvent.toolName,
				metadata: {
					toolState: newState,
					...(parentToolUseId ? { parentToolUseId } : {}),
				},
				...(isInteractive ? { renderStyle: 'text-stream' as const } : {}),
			};
			updatedLogs = [...targetTab.logs, toolLog];
		}

		return updateChatTabs(s, new Set([tabId]), (tab) => ({
			...tab,
			logs: updatedLogs,
			...(tab.turnRefusalChain ? { turnUsedTools: true } : {}),
		}));
	});
}

export function useAgentToolExecutionListener(): void {
	const throttleMapRef = useRef<Map<string, ToolThrottleEntry>>(new Map());

	useEffect(() => {
		const throttleMap = throttleMapRef.current;
		const cancelForScope: ToolCancelHandler = (targetSessionId, targetTabId) => {
			const prefix =
				targetTabId !== undefined ? `${targetSessionId}:${targetTabId}:` : `${targetSessionId}:`;
			for (const [key, entry] of throttleMap) {
				if (key.startsWith(prefix)) {
					clearTimeout(entry.timer);
					throttleMap.delete(key);
				}
			}
		};
		toolCancelHandlers.add(cancelForScope);

		return () => {
			toolCancelHandlers.delete(cancelForScope);
			for (const entry of throttleMap.values()) {
				clearTimeout(entry.timer);
				if (entry.pending) {
					applyToolEventToStore(
						entry.pending.actualSessionId,
						entry.pending.tabId,
						entry.pending.event,
						{ onlyUpdateRunningExisting: true }
					);
				}
			}
			throttleMap.clear();
		};
	}, []);

	useOwnedProcessEvent(
		'onToolExecution',
		(sessionId: string, toolEvent) => {
			const aiTabMatch = sessionId.match(REGEX_AI_TAB);
			if (!aiTabMatch) return;

			const actualSessionId = aiTabMatch[1];
			const tabId = aiTabMatch[2];
			if (!getSessionById(actualSessionId)) return;

			// A tool call proves an auto-retry resend got through (see noteRetryProgress),
			// and that the turn is running, whoever started it.
			noteRetryProgress(actualSessionId, tabId);
			noteLiveTabOutput(actualSessionId, tabId);

			const newState = toolEvent.state as
				| NonNullable<LogEntry['metadata']>['toolState']
				| undefined;
			const status = newState?.status;
			const toolCallId = toolEvent.toolCallId;
			const throttleMap = throttleMapRef.current;

			if (!toolCallId || status !== 'running') {
				let eventToApply = toolEvent;
				if (toolCallId) {
					const throttleKey = `${actualSessionId}:${tabId}:${toolCallId}`;
					const existing = throttleMap.get(throttleKey);
					if (existing) {
						clearTimeout(existing.timer);
						if (existing.pending) {
							eventToApply = mergePendingToolEvent(existing.pending.event, toolEvent);
						}
						throttleMap.delete(throttleKey);
					}
				}
				applyToolEventToStore(actualSessionId, tabId, eventToApply);
				return;
			}

			// Non-terminal running update with a toolCallId: leading-edge immediate
			// commit so the tool card appears immediately, followed by 80ms trailing
			// coalescing for subsequent running progress updates on the same toolCallId.
			const throttleKey = `${actualSessionId}:${tabId}:${toolCallId}`;
			const existing = throttleMap.get(throttleKey);
			if (existing) {
				existing.pending = {
					actualSessionId,
					tabId,
					event: existing.pending
						? mergePendingToolEvent(existing.pending.event, toolEvent)
						: toolEvent,
				};
				return;
			}

			applyToolEventToStore(actualSessionId, tabId, toolEvent);

			const scheduleCooldown = () => {
				const timer = setTimeout(() => {
					const current = throttleMap.get(throttleKey);
					if (!current) return;
					if (current.pending) {
						const pending = current.pending;
						current.pending = null;
						applyToolEventToStore(pending.actualSessionId, pending.tabId, pending.event, {
							onlyUpdateRunningExisting: true,
						});
						current.timer = scheduleCooldown();
					} else {
						throttleMap.delete(throttleKey);
					}
				}, TOOL_PROGRESS_COALESCE_MS);
				return timer;
			};

			throttleMap.set(throttleKey, {
				timer: scheduleCooldown(),
				pending: null,
			});
		},
		{ sideEffectOnly: true }
	);
}
