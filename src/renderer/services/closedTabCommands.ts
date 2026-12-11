/**
 * closedTabCommands - the renderer end of `closed_tab_command`
 * (`maestro-cli tab closed` / `tab reopen`).
 *
 * The owning window answers from its live `unifiedClosedTabHistory`, so the
 * CLI sees a close the moment it happens and `--index 0` is the entry
 * Cmd+Shift+T reopens next. A reopen runs the shortcut's own function,
 * `reopenClosedTabWithTiling()` (index-aware for a deeper entry), then waits
 * for the tab's content and a tracked flush before it answers, so a following
 * `session show` reads the restored transcript from the store.
 */

import type { ClosedTabEntry, Session } from '../types';
import type { ReopenUnifiedClosedTabResult } from '../utils/tabHelpers';
import {
	ownedHistoryConversation,
	type ClosedTabCommandRequest,
	type ClosedTabCommandResult,
	type ClosedTabSummary,
	type ReopenedContentState,
} from '../../shared/closedTabCommands';
import { readBackgroundField } from '../../shared/focusPlacement';
import {
	matchesNativeSessionBinding,
	type NativeSessionBinding,
} from '../../shared/maestro-lib/agents/providerSwap';
import { updateSessionWith, useSessionStore } from '../stores/sessionStore';
import { createTab, getTabDisplayName } from '../utils/tabHelpers';
import { visibleAiTabs } from '../utils/unifiedTabOrderUtils';
import { reopenClosedTabWithTiling } from '../utils/panelLayout';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import {
	loadResumableSession,
	resumeSelectionKey,
	SessionResumeRefusedError,
} from './resumableSession';
import { useSettingsStore } from '../stores/settingsStore';
import { captureException } from '../utils/sentry';
import { getParkedTabLabel } from '../utils/snoozeHelpers';
import { noteDesktopAiTabSelection } from '../utils/desktopTabSelectionSync';
import { loadReopenedTabContent } from './reopenedTabContent';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';
import { hostedTargetOf, reopenHostedClosedTab, type HostedTarget } from './hostedTurns';
import { readMirrorClosedTabs } from './peerMirror';

/**
 * How long a reopen waits for the tab's transcript or file before it answers
 * with `content: 'pending'`. The read carries on; the reply must fit the CLI's
 * 10 s request budget together with the flush.
 */
export const REOPEN_CONTENT_BUDGET_MS = 5_000;

/** What a reopen needs from App's hook tree. */
export interface ClosedTabCommandDeps {
	/** App's agent selector (dismisses a group chat, flushes batched updates). */
	selectAgent?: (sessionId: string) => void;
}

/** Display label for a closed tab: `getTabDisplayName()` for AI, the parked-tab label otherwise. */
export function getClosedTabLabel(entry: ClosedTabEntry): string {
	return entry.type === 'ai' ? getTabDisplayName(entry.tab) : getParkedTabLabel(entry);
}

/** Flatten one stack entry for the wire. */
export function toClosedTabSummary(entry: ClosedTabEntry, index: number): ClosedTabSummary {
	return {
		index,
		type: entry.type,
		label: getClosedTabLabel(entry),
		tabId: entry.tab.id,
		closedAt: entry.closedAt,
		...(entry.tilePlacement ? { tiled: true } : {}),
		...(entry.type === 'ai' && entry.tab.agentSessionId
			? { agentSessionId: entry.tab.agentSessionId }
			: {}),
		...(entry.type === 'ai' && entry.tab.nativeSessionBinding?.state === 'bound'
			? { nativeSessionBinding: entry.tab.nativeSessionBinding }
			: {}),
	};
}

/** An agent's closed-tab stack, newest first, as the CLI lists it. */
export function listClosedTabs(session: Session): ClosedTabSummary[] {
	return (session.unifiedClosedTabHistory ?? []).map(toClosedTabSummary);
}

/** Pick the stack position a reopen request names. */
function resolveEntryIndex(
	history: ClosedTabEntry[],
	request: ClosedTabCommandRequest
): { ok: true; index: number } | { ok: false; error: string } {
	if (history.length === 0) return { ok: false, error: 'No closed tabs to reopen' };

	if (request.tabId) {
		const ref = request.tabId;
		const exact = history.findIndex((entry) => entry.tab.id === ref);
		if (exact !== -1) return { ok: true, index: exact };
		if (request.expectedNativeSessionBinding)
			return { ok: false, error: `No closed tab with id ${ref}` };
		const matches = history
			.map((entry, index) => ({ entry, index }))
			.filter(({ entry }) => entry.tab.id.startsWith(ref));
		if (matches.length === 1) return { ok: true, index: matches[0].index };
		if (matches.length > 1) {
			return {
				ok: false,
				error: `Tab id prefix "${ref}" matches ${matches.length} closed tabs; use more characters or --index`,
			};
		}
		return { ok: false, error: `No closed tab with id ${ref}` };
	}

	const index = request.index ?? 0;
	if (index >= history.length) {
		return {
			ok: false,
			error: `No closed tab at index ${index} (the stack holds ${history.length})`,
		};
	}
	return { ok: true, index };
}

/** The fields that decide what the user sees inside an agent. */
function focusFields(
	session: Session
): Pick<
	Session,
	| 'activeTabId'
	| 'activeFileTabId'
	| 'activeBrowserTabId'
	| 'activeTerminalTabId'
	| 'activeGroupId'
	| 'inputMode'
> {
	return {
		activeTabId: session.activeTabId,
		activeFileTabId: session.activeFileTabId,
		activeBrowserTabId: session.activeBrowserTabId,
		activeTerminalTabId: session.activeTerminalTabId,
		activeGroupId: session.activeGroupId,
		inputMode: session.inputMode,
	};
}

/** Wait for the content read, but no longer than the budget. */
async function awaitContent(read: Promise<ReopenedContentState>): Promise<ReopenedContentState> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const budget = new Promise<ReopenedContentState>((resolve) => {
		timer = setTimeout(() => resolve('pending'), REOPEN_CONTENT_BUDGET_MS);
	});
	try {
		return await Promise.race([read, budget]);
	} finally {
		clearTimeout(timer);
	}
}

/** Hosted agents with a reopen on the way to their host: a second press waits for the first. */
const pendingHostedReopens = new Set<string>();

interface HostedClosedEntryOptions {
	background?: boolean;
	expectedNativeSessionBinding?: NativeSessionBinding;
	onRefused?: (message: string) => void;
}

/**
 * Reopen a hosted agent's closed AI tab on its host, so its conversation continues there, as a
 * local agent's reopened tab continues here. The tab closed here as `entry` was the host's tab of
 * the same id (a close goes to the host too), and the entry leaves this stack once the host has
 * the tab back. A host that cannot reopen it says so in a red toast and the entry stays.
 */
export async function reopenHostedClosedEntry(
	session: Pick<Session, 'id' | 'liftedTo' | 'sessionSshRemoteConfig'>,
	entry: ClosedTabEntry,
	options: HostedClosedEntryOptions = {}
): Promise<{ tabId: string; wasDuplicate?: boolean } | null> {
	if (entry.type !== 'ai' || pendingHostedReopens.has(session.id)) return null;
	pendingHostedReopens.add(session.id);
	try {
		// Back in its old slot, as a local reopen restores it (`restoreClosedAiTab()`).
		const reopened = await reopenHostedClosedTab(
			session,
			{
				tabId: entry.tab.id,
				...(options.expectedNativeSessionBinding
					? { expectedNativeSessionBinding: options.expectedNativeSessionBinding }
					: {}),
			},
			{ slot: entry.unifiedIndex, ...(options.background ? { background: true } : {}) },
			options.onRefused
		);
		if (reopened) {
			// The draft and staged images were this machine's, as a local tab's are: they come back
			// with the tab, unless something was typed into it while the host answered.
			const archived = entry.tab;
			updateSessionWith(session.id, (current) => ({
				...current,
				aiTabs: current.aiTabs.map((tab) =>
					tab.id === reopened.tabId
						? {
								...tab,
								inputValue: tab.inputValue || archived.inputValue || '',
								stagedImages: tab.stagedImages?.length
									? tab.stagedImages
									: (archived.stagedImages ?? []),
							}
						: tab
				),
				unifiedClosedTabHistory: (current.unifiedClosedTabHistory ?? []).filter(
					(candidate) => candidate !== entry
				),
			}));
		}
		return reopened;
	} finally {
		pendingHostedReopens.delete(session.id);
	}
}

/**
 * Cmd+Shift+T on a hosted agent: when the newest closed tab is an AI tab, it reopens on the host
 * (`reopenHostedClosedEntry`) and this answers true. A file, terminal, or browser tab is this
 * machine's, and false leaves it to the local reopen, as for any agent.
 */
export function reopenHostedTabIfNeeded(session: Session): boolean {
	if (!hostedTargetOf(session)) return false;
	const entry = session.unifiedClosedTabHistory?.[0];
	if (entry?.type === 'ai') {
		void reopenHostedClosedEntry(session, entry);
		return true;
	}
	if (entry) return false;
	// Nothing closed from this machine: the host's stack holds what was closed there (or from
	// another machine), and its newest AI tab comes back as it would here. Nothing there: nothing
	// happens, as for a local agent with an empty stack.
	void reopenNewestHostClosedTab(session);
	return true;
}

/** Reopen the newest AI tab of a hosted agent's own closed-tab stack, if it has one. */
async function reopenNewestHostClosedTab(
	session: Pick<Session, 'id' | 'liftedTo'>,
	options: { background?: boolean; tabId?: string } = {}
): Promise<{ tabId: string; wasDuplicate?: boolean } | null> {
	const host = hostedTargetOf(session);
	if (!host || pendingHostedReopens.has(session.id)) return null;
	pendingHostedReopens.add(session.id);
	try {
		return await reopenNewestOnHost(session, host, options);
	} finally {
		pendingHostedReopens.delete(session.id);
	}
}

async function reopenNewestOnHost(
	session: Pick<Session, 'id' | 'liftedTo'>,
	host: HostedTarget,
	options: { background?: boolean; tabId?: string }
): Promise<{ tabId: string; wasDuplicate?: boolean } | null> {
	const stack = await readMirrorClosedTabs(host.address ?? host.peerId, host.agentId);
	const entry = stack.find(
		(candidate) =>
			candidate.type === 'ai' &&
			(!options.tabId ||
				candidate.tabId === options.tabId ||
				candidate.tabId.startsWith(options.tabId))
	);
	if (!entry) return null;
	return reopenHostedClosedTab(
		session,
		{ tabId: entry.tabId },
		options.background ? { background: true } : {}
	);
}

/**
 * Run one closed-tab verb. Answers rather than throws for every expected
 * outcome (unknown agent, empty stack, bad index): the caller is a CLI process
 * reporting to a human.
 */
export async function runRemoteClosedTabCommand(
	request: ClosedTabCommandRequest,
	deps: ClosedTabCommandDeps = {}
): Promise<ClosedTabCommandResult> {
	const { sessionId } = request;
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!session) return { success: false, error: `Session not found: ${sessionId}` };

	if (request.action === 'list') {
		return { success: true, closedTabs: listClosedTabs(session) };
	}
	if (request.historyEntryId !== undefined) return restoreHostedHistoryTab(session, request);

	const history = session.unifiedClosedTabHistory ?? [];
	const picked = resolveEntryIndex(history, request);
	// A hosted agent's tab closed on its host (or from another machine) is only in the host's stack.
	if (
		!picked.ok &&
		!request.expectedNativeSessionBinding &&
		hostedTargetOf(session) &&
		request.index === undefined
	) {
		const hosted = await reopenNewestHostClosedTab(session, {
			background: readBackgroundField(request),
			...(request.tabId ? { tabId: request.tabId } : {}),
		});
		if (hosted) {
			if (!readBackgroundField(request)) deps.selectAgent?.(sessionId);
			return {
				success: true,
				tabId: hosted.tabId,
				tabType: 'ai',
				...(hosted.wasDuplicate ? { wasDuplicate: true } : {}),
				content: 'loaded',
			};
		}
	}
	if (!picked.ok) return { success: false, error: picked.error };
	const entry = history[picked.index];
	const expected = request.expectedNativeSessionBinding;
	if (
		expected &&
		(expected.state !== 'bound' ||
			!request.tabId ||
			session.toolType !== expected.provider ||
			entry.type !== 'ai' ||
			entry.tab.agentSessionId !== expected.nativeSessionId ||
			!matchesNativeSessionBinding(entry.tab.nativeSessionBinding, expected))
	) {
		return {
			success: false,
			error: 'The retained conversation no longer matches its History entry.',
		};
	}
	const summary = toClosedTabSummary(entry, picked.index);
	const background = readBackgroundField(request);

	// A hosted agent's AI tab reopens on its host, where its conversation runs.
	if (entry.type === 'ai' && hostedTargetOf(session)) {
		const hosted = await reopenHostedClosedEntry(session, entry, {
			background,
			expectedNativeSessionBinding: expected,
		});
		if (!hosted) return { success: false, error: `The host did not reopen ${entry.tab.id}` };
		if (!background) deps.selectAgent?.(sessionId);
		return {
			success: true,
			reopened: summary,
			tabId: hosted.tabId,
			tabType: 'ai',
			...(hosted.wasDuplicate ? { wasDuplicate: true } : {}),
			content: 'loaded',
		};
	}

	let reopened = null as ReopenUnifiedClosedTabResult | null;
	updateSessionWith(sessionId, (current) => {
		// The store write is synchronous, so the entry is still at this index;
		// the identity check guards a future async gap all the same.
		if (current.unifiedClosedTabHistory?.[picked.index] !== entry) return current;
		const result = reopenClosedTabWithTiling(current, picked.index);
		if (!result) return current;
		reopened = result;
		// `--background`: the tab comes back where it was closed, and the view
		// inside the agent stays where the user left it.
		return background ? { ...result.session, ...focusFields(current) } : result.session;
	});
	if (!reopened) return { success: false, error: `Could not reopen closed tab ${entry.tab.id}` };
	const { tabId, tabType, wasDuplicate } = reopened;

	if (!background) {
		deps.selectAgent?.(sessionId);
		if (tabType === 'ai') noteDesktopAiTabSelection(sessionId, tabId);
	}

	const content = await awaitContent(
		loadReopenedTabContent(sessionId, { type: tabType, id: tabId })
	);
	await flushSessionPersistenceNow(useSessionStore.getState().sessions);

	return {
		success: true,
		reopened: summary,
		tabId,
		tabType,
		...(wasDuplicate ? { wasDuplicate: true } : {}),
		content,
	};
}

/** Rebuild a desktop host tab from its own durable History and the scoped provider reader. */
async function restoreHostedHistoryTab(
	session: Session,
	request: ClosedTabCommandRequest
): Promise<ClosedTabCommandResult> {
	const binding = request.expectedNativeSessionBinding;
	if (
		readLiftedTo(session.liftedTo) ||
		binding?.state !== 'bound' ||
		session.toolType !== binding.provider
	) {
		return {
			success: false,
			error: 'The History conversation does not belong to this host agent and provider.',
		};
	}
	if (binding.provider !== 'grok' || binding.host.kind !== 'local' || !session.cwd) {
		return {
			success: false,
			error:
				'This host cannot verify native History ownership for this provider or execution target.',
		};
	}
	const selectionKey = resumeSelectionKey(session);
	const historyMismatch = {
		success: false,
		error: 'The host has no matching History record for this agent and native conversation.',
	} as const;
	const ownEntry = async () =>
		ownedHistoryConversation(
			await window.maestro.history.getAll(undefined, session.id),
			session.id,
			request
		);
	try {
		const entry = await ownEntry();
		if (!entry) return historyMismatch;
		const resumable = await loadResumableSession({
			ownerAgentId: session.id,
			nativeSessionBinding: binding,
			toolType: binding.provider,
			projectRoot: session.cwd,
			agentSessionId: binding.nativeSessionId,
			sessionName: entry.sessionName,
		});
		if (!resumable)
			return { success: false, error: 'The native conversation has no displayable messages.' };
		if (!(await ownEntry())) return historyMismatch;
		let receipt: ClosedTabCommandResult = {
			success: false,
			error: 'The host agent selection changed while reading History. Try again.',
		};
		updateSessionWith(session.id, (current) => {
			if (readLiftedTo(current.liftedTo) || resumeSelectionKey(current) !== selectionKey)
				return current;
			const existing = visibleAiTabs(current.aiTabs).find(
				(tab) =>
					tab.agentSessionId === binding.nativeSessionId &&
					matchesNativeSessionBinding(tab.nativeSessionBinding, binding)
			);
			if (existing) {
				receipt = {
					success: true,
					tabId: existing.id,
					tabType: 'ai',
					wasDuplicate: true,
					content: 'loaded',
				};
				return current;
			}
			const { defaultSaveToHistory, defaultShowThinking } = useSettingsStore.getState();
			const created = createTab(current, {
				agentSessionId: binding.nativeSessionId,
				logs: resumable.messages,
				name: resumable.name,
				activate: false,
				saveToHistory: defaultSaveToHistory,
				showThinking: defaultShowThinking,
			});
			if (!created) return current;
			receipt = { success: true, tabId: created.tab.id, tabType: 'ai', content: 'loaded' };
			return {
				...created.session,
				aiTabs: created.session.aiTabs.map((tab) =>
					tab.id === created.tab.id ? { ...tab, nativeSessionBinding: binding } : tab
				),
			};
		});
		if (receipt.success && !receipt.wasDuplicate) {
			await flushSessionPersistenceNow(useSessionStore.getState().sessions);
		}
		return receipt;
	} catch (error) {
		if (!(error instanceof SessionResumeRefusedError)) captureException(error);
		return {
			success: false,
			error:
				error instanceof SessionResumeRefusedError
					? error.message
					: 'The host could not verify the native History transcript in the agent’s selected account and directory.',
		};
	}
}
