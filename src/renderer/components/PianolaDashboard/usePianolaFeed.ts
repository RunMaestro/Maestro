/**
 * Pianola's live data: the decision log and the portfolio, polled once however
 * many surfaces show it. The Left Bar badge keeps a slow poll going while the
 * plugin is on; an open workspace speeds it up.
 *
 * A failed read keeps the last good data and says so. An empty page would tell
 * the user that nothing needs them, which is the one thing this must not get
 * wrong.
 */

import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import type { PianolaDamagedFile } from '../../../main/pianola/pianola-files';
import type { PianolaSupervisorSnapshot } from '../../../main/ipc/handlers/pianola';
import { judgeInUse } from '../../../shared/pianola/judge-answers';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import { deriveSupervisorState, type SupervisorState } from './supervisorState';
import { deriveWatchState } from './usePianolaSupervisor';
import { deriveWatchOverview, watchedAgents, type WatchOverview } from './watch';
import type { LogEntry } from '../../types';
import { useAuthOutageStore } from '../../stores/authOutageStore';
import { useSessionStore } from '../../stores/sessionStore';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import {
	countNeeds,
	deriveNeeds,
	type NeedsData,
	type StoppedChat,
	type UnreadChat,
} from './needs';
import { derivePortfolio, type PortfolioData, type PortfolioSnapshot } from './programs';

const OPEN_POLL_MS = 4000;
const BADGE_POLL_MS = 12_000;
/** Enough history for the log, rule previews and repeated asks. */
const DECISION_LIMIT = 500;

interface PianolaFeedState {
	decisions: PianolaDecisionRecord[];
	portfolio: PortfolioSnapshot;
	/** The watch registry with live health, or null until it was read. */
	watching: PianolaSupervisorSnapshot | null;
	/** Pianola's own files that cannot be read. The open workspace checks for them. */
	damaged: readonly PianolaDamagedFile[];
	/** The last read of the registry failed; `watching` is the last good one. */
	watchError: string | null;
	/** Browser only: text of background chats that had to be fetched, by tab id. */
	transcripts: ReadonlyMap<string, LogEntry[]>;
	loaded: boolean;
	error: string | null;
}

const EMPTY: PianolaFeedState = {
	decisions: [],
	portfolio: { brief: null, asks: [], programs: [] },
	watching: null,
	damaged: [],
	watchError: null,
	transcripts: new Map(),
	loaded: false,
	error: null,
};

export const usePianolaFeedStore = create<PianolaFeedState>(() => EMPTY);

/** Every reader of the registry reports here, so all surfaces show the same state. */
export function publishWatching(result: PianolaSupervisorSnapshot | { error: string }): void {
	usePianolaFeedStore.setState(
		'error' in result ? { watchError: result.error } : { watching: result, watchError: null }
	);
}

/** The Left Bar and the tab have no registry reader of their own; the workspace has. */
async function readWatching(): Promise<void> {
	if (readers.open > 0) return;
	try {
		publishWatching(await window.maestro.pianola.supervisor.list());
	} catch (error) {
		const message = ipcErrorMessage(error);
		if (!message.includes('PianolaDisabled')) publishWatching({ error: message });
	}
}

let inFlight: Promise<void> | null = null;

/** One read at a time; a caller that arrives during one shares its result. */
function readFeed(): Promise<void> {
	inFlight ??= (async () => {
		const { pianola } = window.maestro;
		try {
			const watching = readWatching();
			const [decisions, brief, asks, programs] = await Promise.all([
				pianola.getDecisions(DECISION_LIMIT),
				pianola.getBrief(),
				pianola.getAsks('open'),
				pianola.getPrograms(),
			]).finally(() => watching);
			usePianolaFeedStore.setState({
				decisions,
				portfolio: { brief, asks, programs },
				loaded: true,
				error: null,
			});
		} catch (error) {
			const message = ipcErrorMessage(error);
			usePianolaFeedStore.setState(
				message.includes('PianolaDisabled') ? EMPTY : { loaded: true, error: message }
			);
		} finally {
			inFlight = null;
		}
	})();
	return inFlight;
}

/**
 * Read everything again, starting now. A read already under way began before the
 * change the caller wants to see, so it is waited out rather than reused.
 */
export async function refreshPianolaFeed(): Promise<void> {
	await inFlight;
	await readFeed();
}

const readers = { open: 0, badge: 0 };
let timer: ReturnType<typeof setInterval> | undefined;

function reschedule(): void {
	clearInterval(timer);
	timer = undefined;
	if (readers.open + readers.badge === 0) return;
	timer = setInterval(
		() => {
			if (!inFlight) void readFeed();
		},
		readers.open > 0 ? OPEN_POLL_MS : BADGE_POLL_MS
	);
}

/** Keep the feed fresh for as long as the caller is mounted. */
export function usePianolaFeedPolling(kind: 'open' | 'badge'): void {
	useEffect(() => {
		readers[kind] += 1;
		void refreshPianolaFeed();
		reschedule();
		return () => {
			readers[kind] -= 1;
			reschedule();
		};
	}, [kind]);
}

const fetching = new Set<string>();

/** Fetch chats one at a time. A failed one is asked for again on the next poll. */
async function fetchTranscripts(chats: readonly UnreadChat[]): Promise<void> {
	for (const { agentId, tabId } of chats) {
		if (fetching.has(tabId)) continue;
		fetching.add(tabId);
		try {
			const { logs = [] } = await window.maestro.sessions.getDeferredContent(agentId, tabId, false);
			usePianolaFeedStore.setState(({ transcripts }) => ({
				transcripts: new Map(transcripts).set(tabId, logs),
			}));
		} catch (error) {
			usePianolaFeedStore.setState({ error: ipcErrorMessage(error) });
		} finally {
			fetching.delete(tabId);
		}
	}
}

/** Chats whose turn began before Pianola could follow it, so no reply can be proven there. */
const untrackedTabs = (watching: PianolaSupervisorSnapshot): ReadonlySet<string> =>
	new Set(
		watching.checkpoints.flatMap(
			({ coverage }) =>
				coverage?.tabs.filter((tab) => tab.awaitingTurn).map((tab) => tab.tabId) ?? []
		)
	);

/** Everything waiting on the user, from the log and the chats themselves. */
function usePianolaNeeds(): NeedsData {
	const watching = usePianolaFeedStore((state) => state.watching);
	const decisions = usePianolaFeedStore((state) => state.decisions);
	const transcripts = usePianolaFeedStore((state) => state.transcripts);
	const sessions = useSessionStore((state) => state.sessions);
	const outages = useAuthOutageStore((state) => state.outages);
	const needs = useMemo(
		() =>
			deriveNeeds(sessions, decisions, {
				...(watching && {
					watchedAgentIds: watchedAgents(sessions, watching.targets).watchedAgentIds,
					// An agent nobody asks to judge is not missed when it is signed out.
					judgeIds: judgeInUse(watching.judge)
						? watchedAgents(sessions, watching.targets).judgeIds
						: new Set<string>(),
					untrackedTabIds: untrackedTabs(watching),
				}),
				signedOutTabIds: new Set(
					Object.values(outages).flatMap(({ blocked }) => blocked.flatMap(({ tabIds }) => tabIds))
				),
				transcripts,
			}),
		[sessions, decisions, watching, outages, transcripts]
	);
	useEffect(() => {
		if (needs.unread.length > 0) void fetchTranscripts(needs.unread);
	}, [needs]);
	useEffect(() => {
		// A chat the user opened keeps its own text current; the copy would go stale.
		const stale = [...transcripts.keys()].filter(
			(tabId) => !sessions.some((session) => session.deferredContent?.tabIds.includes(tabId))
		);
		if (stale.length === 0) return;
		const kept = new Map(transcripts);
		for (const tabId of stale) kept.delete(tabId);
		usePianolaFeedStore.setState({ transcripts: kept });
	}, [sessions, transcripts]);
	return needs;
}

const NOTHING: WatchOverview = { lists: [], chats: [], agentCount: 0, watchedCount: 0 };

export interface PianolaStatus {
	state: SupervisorState;
	overview: WatchOverview;
	/** The agent that judges, while it is in use and cannot work. */
	judgeDown?: StoppedChat;
	needs: NeedsData;
	portfolio: PortfolioData;
	/** Lists whose planned tasks wait for a new approval. Empty while no task waits. */
	tasksHeld: readonly string[];
	/** How many things wait on the user. The same number everywhere. */
	count: number;
}

/** What Pianola is doing and what it needs, for every surface that says so. */
export function usePianolaStatus(): PianolaStatus {
	const needs = usePianolaNeeds();
	const watching = usePianolaFeedStore((state) => state.watching);
	const watchError = usePianolaFeedStore((state) => state.watchError);
	const damaged = usePianolaFeedStore((state) => state.damaged);
	const snapshot = usePianolaFeedStore((state) => state.portfolio);
	const sessions = useSessionStore((state) => state.sessions);
	const transcripts = usePianolaFeedStore((state) => state.transcripts);
	const portfolio = useMemo(
		() => derivePortfolio(snapshot, sessions, transcripts),
		[snapshot, sessions, transcripts]
	);
	useEffect(() => {
		if (portfolio.unread.length > 0) void fetchTranscripts(portfolio.unread);
	}, [portfolio]);
	return useMemo(() => {
		const overview = watching
			? deriveWatchOverview(sessions, {
					...watching,
					watched: deriveWatchState(sessions, watching.targets, watching.health).watched,
				})
			: NOTHING;
		const judgeDown = needs.stopped.flatMap(({ chats }) => chats).find((chat) => chat.judges);
		const tasksHeld = portfolio.waiting.length > 0 ? (watching?.rulesChangedFor ?? []) : [];
		return {
			needs,
			portfolio,
			overview,
			judgeDown,
			tasksHeld,
			state: deriveSupervisorState({
				loaded: !!watching || !!watchError,
				error: watchError,
				overview,
				judgeDown,
				signedOut: needs.stopped
					.flatMap(({ chats }) => chats)
					.filter((chat) => chat.signedOut && !chat.judges),
				unreadable: damaged.map((file) => file.id),
				judging: !!watching && judgeInUse(watching.judge),
			}),
			count:
				countNeeds(needs) +
				portfolio.asks.length +
				portfolio.stuckTasks.length +
				(tasksHeld.length > 0 ? 1 : 0),
		};
	}, [needs, watching, watchError, damaged, portfolio, sessions]);
}
