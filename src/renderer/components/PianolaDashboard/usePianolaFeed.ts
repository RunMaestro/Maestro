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
import type {
	PianolaDecisionRecord,
	PianolaSupervisedTarget,
} from '../../../shared/pianola/storage';
import { watchedAgents } from './watch';
import type { LogEntry } from '../../types';
import { useAuthOutageStore } from '../../stores/authOutageStore';
import { useSessionStore } from '../../stores/sessionStore';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { countNeeds, deriveNeeds, type NeedsData, type UnreadChat } from './needs';
import { derivePortfolio, type PortfolioSnapshot } from './programs';

const OPEN_POLL_MS = 4000;
const BADGE_POLL_MS = 12_000;
/** Enough history for the log, rule previews and repeated asks. */
const DECISION_LIMIT = 500;

interface PianolaFeedState {
	decisions: PianolaDecisionRecord[];
	portfolio: PortfolioSnapshot;
	targets: PianolaSupervisedTarget[];
	/** Browser only: text of background chats that had to be fetched, by tab id. */
	transcripts: ReadonlyMap<string, LogEntry[]>;
	loaded: boolean;
	error: string | null;
}

const EMPTY: PianolaFeedState = {
	decisions: [],
	portfolio: { brief: null, asks: [], programs: [] },
	targets: [],
	transcripts: new Map(),
	loaded: false,
	error: null,
};

export const usePianolaFeedStore = create<PianolaFeedState>(() => EMPTY);

let inFlight: Promise<void> | null = null;

/** One read at a time; a caller that arrives during one shares its result. */
function readFeed(): Promise<void> {
	inFlight ??= (async () => {
		const { pianola } = window.maestro;
		try {
			const [decisions, brief, asks, programs, watching] = await Promise.all([
				pianola.getDecisions(DECISION_LIMIT),
				pianola.getBrief(),
				pianola.getAsks('open'),
				pianola.getPrograms(),
				pianola.supervisor.list(),
			]);
			usePianolaFeedStore.setState({
				decisions,
				portfolio: { brief, asks, programs },
				targets: watching.targets,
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

/** Everything waiting on the user, from the log and the chats themselves. */
export function usePianolaNeeds(untrackedTabIds?: ReadonlySet<string>): NeedsData {
	const targets = usePianolaFeedStore((state) => state.targets);
	const decisions = usePianolaFeedStore((state) => state.decisions);
	const transcripts = usePianolaFeedStore((state) => state.transcripts);
	const sessions = useSessionStore((state) => state.sessions);
	const outages = useAuthOutageStore((state) => state.outages);
	const needs = useMemo(
		() =>
			deriveNeeds(sessions, decisions, {
				...watchedAgents(sessions, targets),
				signedOutTabIds: new Set(
					Object.values(outages).flatMap(({ blocked }) => blocked.flatMap(({ tabIds }) => tabIds))
				),
				untrackedTabIds,
				transcripts,
			}),
		[sessions, decisions, targets, outages, untrackedTabIds, transcripts]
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

/** How many things wait on the user, for the badge on Pianola's row and tab. */
export function usePianolaNeedsCount(): number {
	const needs = usePianolaNeeds();
	const portfolio = usePianolaFeedStore((state) => state.portfolio);
	const sessions = useSessionStore((state) => state.sessions);
	return useMemo(() => {
		const { asks, stuckTasks } = derivePortfolio(portfolio, sessions);
		return countNeeds(needs) + asks.length + stuckTasks.length;
	}, [needs, portfolio, sessions]);
}
