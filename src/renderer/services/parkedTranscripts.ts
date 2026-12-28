/**
 * Parks the transcripts of idle hidden tabs and brings them back when anything needs them.
 *
 * - Parking: a slow sweep sends a few idle hidden tabs at a time to main, which writes and verifies
 *   each file. Only then do the rows leave the tab, in one store update, and only from a tab nobody
 *   touched meanwhile. The normal save carries the marker to the sessions store, so a crash before
 *   it leaves the rows where they were.
 * - Loading: a store watcher loads a parked tab as soon as `transcriptHold()` names a reason to (it
 *   was revealed, a message was queued, a row arrived). A failed load is recorded per tab and shown
 *   on it with a Retry; the marker stays, so nothing can save the tab as empty.
 * - Reading: a caller that needs one tab's rows uses `ensureTabTranscript()` (load it) or
 *   `withTabTranscript()` (a copy, the store untouched).
 *
 * Rules and the list of readers: `docs/agent-guides/PARKED-TRANSCRIPTS.md`.
 */

import { create } from 'zustand';
import type { AITab, LogEntry, Session } from '../types';
import {
	isTranscriptParked,
	unparkedTab,
	type ParkedTranscript,
} from '../../shared/parkedTranscript';
import { mergeDeferredLogs } from '../../shared/deferredSessionContent';
import { ipcErrorMessage } from '../../shared/serializeError';
import { updateAiTab, useSessionStore } from '../stores/sessionStore';
import { hasPendingRetry } from '../stores/retryStore';
import { useCrossAgentInFlightStore } from '../stores/crossAgentInFlightStore';
import {
	canParkTranscript,
	isTranscriptElsewhere,
	PARK_AFTER_IDLE_MS,
	transcriptHold,
} from '../utils/transcriptParking';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';

/** The first sweep waits this long, so parking never competes with startup. */
const FIRST_SWEEP_MS = 3 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
/** Tabs parked per sweep. An old install works through its backlog in the background. */
const TABS_PER_SWEEP = 25;

/** What an action answers when it needed a tab's messages and could not read them. */
export const TRANSCRIPT_NOT_LOADED =
	'The messages of this tab could not be loaded, so nothing was changed or sent. Open the tab and try again.';

const tabKey = (sessionId: string, tabId: string): string => `${sessionId}:${tabId}`;

interface TranscriptLoadState {
	/** Why a tab's parked transcript could not be read, by `sessionId:tabId`. */
	failures: Record<string, string>;
}

export const useTranscriptLoadStore = create<TranscriptLoadState>()(() => ({ failures: {} }));

function setFailure(key: string, message: string | null): void {
	const { failures } = useTranscriptLoadStore.getState();
	if (message === null) {
		if (!(key in failures)) return;
		const { [key]: _cleared, ...rest } = failures;
		useTranscriptLoadStore.setState({ failures: rest });
		return;
	}
	useTranscriptLoadStore.setState({ failures: { ...failures, [key]: message } });
}

/** Why this tab's transcript could not be read, or undefined. */
export function useTranscriptLoadFailure(
	sessionId: string | undefined,
	tabId: string | undefined
): string | undefined {
	return useTranscriptLoadStore((state) =>
		sessionId && tabId ? state.failures[tabKey(sessionId, tabId)] : undefined
	);
}

const loads = new Map<string, Promise<boolean>>();
/** When each tab last loaded: a transcript someone asked for stays loaded for a while. */
const loadedAt = new Map<string, number>();

function findTab(sessionId: string, tabId: string): { session: Session; tab: AITab } | undefined {
	const session = useSessionStore.getState().sessions.find((item) => item.id === sessionId);
	const tab = session?.aiTabs.find((item) => item.id === tabId);
	return session && tab ? { session, tab } : undefined;
}

/** The rows of a parked tab's file. Rejects with the reason when they cannot be read. */
async function readFileRows(tab: AITab): Promise<LogEntry[]> {
	const result = await window.maestro.sessions.readParkedTranscript(tab.parkedTranscript);
	if (!result.ok) throw new Error(result.message);
	return result.rows as LogEntry[];
}

/**
 * Put a parked tab's transcript back in the store. True when the tab's rows are in memory
 * afterwards. A failure is recorded for the tab to show and answers false; it never rejects.
 */
export function ensureTabTranscript(sessionId: string, tabId: string): Promise<boolean> {
	const found = findTab(sessionId, tabId);
	if (!found || !isTranscriptParked(found.tab)) return Promise.resolve(Boolean(found));
	const key = tabKey(sessionId, tabId);
	const running = loads.get(key);
	if (running) return running;
	setFailure(key, null);
	const load = (async () => {
		try {
			const rows = await readFileRows(found.tab);
			loadedAt.set(key, Date.now());
			updateAiTab(sessionId, tabId, (tab) =>
				isTranscriptParked(tab) ? unparkedTab(tab, rows) : tab
			);
			return true;
		} catch (error) {
			logger.error('A parked transcript could not be loaded', 'Sessions', {
				sessionId,
				tabId,
				error: ipcErrorMessage(error),
			});
			setFailure(key, ipcErrorMessage(error));
			return false;
		} finally {
			loads.delete(key);
		}
	})();
	loads.set(key, load);
	return load;
}

/**
 * `tab` with its whole transcript, for a reader that must not change the store. The tab itself when
 * it is not parked. Rejects when the file cannot be read.
 */
export async function readTabTranscript(tab: AITab): Promise<AITab> {
	return isTranscriptParked(tab) ? unparkedTab(tab, await readFileRows(tab)) : tab;
}

/**
 * The agent with this tab's messages in place, or undefined when they cannot be read. Covers both
 * reasons a tab's rows are elsewhere: parked in a file, or unloaded in the browser app. A reader
 * must not take such a tab for an empty one. The store is left as it is.
 */
export async function withTabTranscript(
	session: Session,
	tabId: string | undefined
): Promise<Session | undefined> {
	const tab = tabId ? session.aiTabs.find((item) => item.id === tabId) : undefined;
	if (!tab || !isTranscriptElsewhere(session, tab)) return session;
	const withTab = (whole: AITab): Session => ({
		...session,
		aiTabs: session.aiTabs.map((item) => (item.id === tab.id ? whole : item)),
	});
	try {
		if (isTranscriptParked(tab)) return withTab(await readTabTranscript(tab));
		const { logs } = await window.maestro.sessions.getDeferredContent(session.id, tab.id, false);
		return logs && withTab({ ...tab, logs: mergeDeferredLogs(logs, tab.logs) });
	} catch (error) {
		captureException(error, {
			extra: { operation: 'transcript.read', sessionId: session.id, tabId },
		});
		return undefined;
	}
}

/** A tab that needs its rows while something outside its record is still using it. */
function heldElsewhere(sessionId: string, tabId: string): boolean {
	if (loads.has(tabKey(sessionId, tabId)) || hasPendingRetry(sessionId, tabId)) return true;
	return Object.values(useCrossAgentInFlightStore.getState().requests).some(
		(request) => request.sourceTabId === tabId || request.targetTabId === tabId
	);
}

function mayPark(session: Session, tab: AITab, now: number): boolean {
	return (
		canParkTranscript(session, tab, now) &&
		now - (loadedAt.get(tabKey(session.id, tab.id)) ?? 0) >= PARK_AFTER_IDLE_MS &&
		!heldElsewhere(session.id, tab.id)
	);
}

let sweeping = false;

/** Park a few idle hidden tabs of the agents this window owns. Answers how many were parked. */
export async function parkIdleTranscripts(
	ownsSession: (sessionId: string) => boolean,
	limit = TABS_PER_SWEEP
): Promise<number> {
	const { sessions, initialLoadComplete, sessionsReadOk } = useSessionStore.getState();
	if (sweeping || !initialLoadComplete || !sessionsReadOk) return 0;
	sweeping = true;
	try {
		const now = Date.now();
		const candidates: { sessionId: string; tab: AITab }[] = [];
		for (const session of sessions) {
			if (candidates.length >= limit) break;
			if (!ownsSession(session.id)) continue;
			for (const tab of session.aiTabs) {
				if (candidates.length >= limit) break;
				if (mayPark(session, tab, now)) candidates.push({ sessionId: session.id, tab });
			}
		}

		const written = new Map<string, { rows: LogEntry[]; marker: ParkedTranscript }>();
		for (const { sessionId, tab } of candidates) {
			const result = await window.maestro.sessions.parkTranscript(sessionId, tab.id, tab.logs);
			if (result.ok) {
				written.set(tabKey(sessionId, tab.id), { rows: tab.logs, marker: result.marker });
			}
		}
		if (written.size === 0) return 0;

		// The files are on disk and verified. The rows leave only a tab that still holds the very
		// array that was written and that nothing picked up while the files were written.
		let parked = 0;
		useSessionStore.getState().setSessions((current) => {
			parked = 0;
			const next = current.map((session) => {
				let changed = false;
				const aiTabs = session.aiTabs.map((tab) => {
					const file = written.get(tabKey(session.id, tab.id));
					if (!file || tab.logs !== file.rows || !mayPark(session, tab, Date.now())) return tab;
					changed = true;
					parked += 1;
					return { ...tab, logs: [], parkedTranscript: file.marker };
				});
				return changed ? { ...session, aiTabs } : session;
			});
			return parked > 0 ? next : current;
		});
		return parked;
	} catch (error) {
		// Nothing left the store. The next sweep tries again.
		logger.error('Idle transcripts could not be parked', 'Sessions', ipcErrorMessage(error));
		captureException(error, { extra: { operation: 'transcript.park' } });
		return 0;
	} finally {
		sweeping = false;
	}
}

/** Load every parked tab of `session` that something needs, once: a failed load waits for Retry. */
function loadHeldTranscripts(session: Session): void {
	for (const tab of session.aiTabs) {
		if (!isTranscriptParked(tab)) continue;
		const key = tabKey(session.id, tab.id);
		if (loads.has(key) || useTranscriptLoadStore.getState().failures[key]) continue;
		if (transcriptHold(session, tab) !== null || heldElsewhere(session.id, tab.id)) {
			void ensureTabTranscript(session.id, tab.id);
		}
	}
}

/**
 * Watch the store for parked tabs that are needed, and park idle ones in the background. Desktop
 * only: a browser client never sees a marker (its tabs load through `deferredContent`).
 */
export function startTranscriptParking(ownsSession: (sessionId: string) => boolean): () => void {
	let timer: ReturnType<typeof setTimeout>;
	let stopped = false;
	const sweep = async () => {
		await parkIdleTranscripts(ownsSession);
		if (!stopped) timer = setTimeout(() => void sweep(), SWEEP_INTERVAL_MS);
	};
	timer = setTimeout(() => void sweep(), FIRST_SWEEP_MS);

	const unsubscribe = useSessionStore.subscribe((state, previous) => {
		if (state.sessions === previous.sessions) return;
		const before = new Set(previous.sessions);
		for (const session of state.sessions) {
			if (!before.has(session)) loadHeldTranscripts(session);
		}
	});
	for (const session of useSessionStore.getState().sessions) loadHeldTranscripts(session);
	return () => {
		stopped = true;
		clearTimeout(timer);
		unsubscribe();
	};
}

/** Reset the per-run bookkeeping. Test-only. */
export function __resetParkedTranscriptsForTests(): void {
	loads.clear();
	loadedAt.clear();
	sweeping = false;
	useTranscriptLoadStore.setState({ failures: {} });
}
