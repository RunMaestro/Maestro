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

import { getSessionById, updateSessionWith } from '../../../stores/sessionStore';
import { noteRetryProgress } from '../../../stores/retryStore';
import { noteLiveTabOutput } from './helpers/liveTabOutput';
import { REGEX_AI_TAB } from '../../../utils/sessionIdParser';
import { useOwnedProcessEvent } from './useOwnedSessionGate';
import type { LogEntry } from '../../../types';

export function useAgentToolExecutionListener(): void {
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

			const logId = toolEvent.toolCallId
				? `tool-${toolEvent.toolCallId}`
				: `tool-${Date.now()}-${toolEvent.toolName}`;

			updateSessionWith(actualSessionId, (s) => {
				const targetTab = s.aiTabs.find((t) => t.id === tabId);
				if (!targetTab) return s;

				const newState = toolEvent.state as
					| NonNullable<LogEntry['metadata']>['toolState']
					| undefined;
				const isInteractive = s.claudeInteractive?.mode === 'interactive';
				const isFinalizing =
					newState?.status === 'completed' ||
					newState?.status === 'failed' ||
					newState?.status === 'error';

				let existingIdx = -1;
				if (toolEvent.toolCallId) {
					existingIdx = targetTab.logs.findIndex((l) => l.id === logId);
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

				const parentToolUseId = (toolEvent as { parentToolUseId?: string }).parentToolUseId;
				let updatedLogs: LogEntry[];
				if (existingIdx >= 0) {
					const existing = targetTab.logs[existingIdx];
					const existingState = existing.metadata?.toolState;
					const mergedState: NonNullable<LogEntry['metadata']>['toolState'] = {
						...existingState,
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
					updatedLogs = [
						...targetTab.logs.slice(0, existingIdx),
						mergedLog,
						...targetTab.logs.slice(existingIdx + 1),
					];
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

				return {
					...s,
					aiTabs: s.aiTabs.map((tab) => (tab.id === tabId ? { ...tab, logs: updatedLogs } : tab)),
				};
			});
		},
		{ sideEffectOnly: true }
	);
}
