/**
 * Pianola's live data: the decision log and the portfolio, polled once however
 * many surfaces show it. The Left Bar badge keeps a slow poll going while the
 * plugin is on; an open workspace speeds it up.
 *
 * A failed read keeps the last good data and says so. An empty page would tell
 * the user that nothing needs them, which is the one thing this must not get
 * wrong.
 */

import { useEffect } from 'react';
import { create } from 'zustand';
import type { PianolaDamagedFile } from '../../../main/pianola/pianola-files';
import type { PianolaSupervisorSnapshot } from '../../../main/ipc/handlers/pianola';
import { isTranscriptElsewhere } from '../../utils/transcriptParking';
import { judgeInUse } from '../../../shared/pianola/judge-answers';
import { holdsBack } from '../../../shared/pianola/pianola-standing';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import { awaySentences, AWAY_AFTER_MS, deriveAway, type AwaySummary } from './away';
import { composeBriefing, briefingHeadline, briefingReport, type BriefingEntry } from './briefing';
import { deriveDriving, type DrivingData } from './driving';
import { deriveSupervisorState, type SupervisorState } from './supervisorState';
import { deriveWatchState } from './usePianolaSupervisor';
import {
	deriveCoverage,
	deriveWatchOverview,
	watchedAgents,
	type PianolaCoverage,
	type WatchOverview,
} from './watch';
import type { PianolaBriefingReport } from '../../../shared/pianola/pianola-briefing';
import {
	NO_ATTENTION,
	type PianolaAttention,
	type PianolaAttentionChange,
} from '../../../shared/pianola/pianola-attention';
import type { LogEntry } from '../../types';
import { useSettingsStore } from '../../stores/settingsStore';
import { subscribeToActivity } from '../../utils/activityBus';
import { captureException } from '../../utils/sentry';
import { NO_REACH, notePianolaReach } from '../../services/pianolaDriving';
import { useAuthOutageStore } from '../../stores/authOutageStore';
import { usePermissionRequestStore } from '../../stores/permissionRequestStore';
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
	/** What the person closed, and when they were last here. */
	attention: PianolaAttention;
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
	attention: NO_ATTENTION,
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
			const [decisions, brief, asks, programs, attention] = await Promise.all([
				pianola.getDecisions(DECISION_LIMIT),
				pianola.getBrief(),
				pianola.getAsks('open'),
				pianola.getPrograms(),
				pianola.getAttention(),
			]).finally(() => watching);
			usePianolaFeedStore.setState({
				decisions,
				portfolio: { brief, asks, programs },
				attention,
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
		if (readers.open + readers.badge === 1) startFacts();
		return () => {
			readers[kind] -= 1;
			reschedule();
			if (readers.open + readers.badge === 0) stopFacts();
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

/** The last stretch without the person, and when they were last seen in this window. */
let lastAbsence: { from: number; to: number } | null = null;
let lastActive: number | null = null;
/** Coming back is worth a summary for a while, not for the rest of the day. */
const AWAY_SHOWN_MS = 2 * 3_600_000;

const NOTHING: WatchOverview = { lists: [], chats: [], agentCount: 0, watchedCount: 0 };
/** While a watch runs, a question is either recorded within this time or was never seen. */
const RECORDED_WITHIN_MS = 25_000;

export interface PianolaStatus {
	state: SupervisorState;
	overview: WatchOverview;
	coverage: PianolaCoverage;
	/** Pianola answers and continues the agents, as opposed to only watching them. */
	driving: boolean;
	/** Why plans, programs and watches without a list send nothing right now. */
	held: ReturnType<typeof holdsBack>;
	/** The agent that judges, while it is in use and cannot work. */
	judgeDown?: StoppedChat;
	needs: NeedsData;
	portfolio: PortfolioData;
	/** Lists whose planned tasks wait for a new approval. Empty while no task waits. */
	tasksHeld: readonly string[];
	/** What only the person can do, most important first. */
	entries: readonly BriefingEntry[];
	/** Chats being worked in, and what got finished. */
	chats: DrivingData;
	away: AwaySummary | null;
	/** The one thing worth saying in the Left Bar. */
	headline: string | null;
	/** How many things wait on the user. The same number everywhere. */
	count: number;
}

/**
 * Everything Pianola says anywhere, worked out in one place from what is known now.
 * The page, the Left Bar, the tab and the command line all read this.
 */
/** Whether finished turns wait because no model answers. */
export const cannotRead = ({ name, problem }: PianolaSupervisorSnapshot['reader']): boolean =>
	!name || !!problem;

export function readPianolaStatus(now = Date.now()): PianolaStatus {
	const {
		decisions,
		portfolio: snapshot,
		watching,
		watchError,
		damaged,
		transcripts,
		attention,
	} = usePianolaFeedStore.getState();
	const { sessions, groups } = useSessionStore.getState();
	const targets = watching?.targets ?? [];
	const coverage = deriveCoverage(
		sessions,
		groups,
		targets,
		useSettingsStore.getState().federationHostedAgents === true
	);
	const watched = watching ? watchedAgents(sessions, targets) : null;
	const outages = Object.values(useAuthOutageStore.getState().outages);
	const found = deriveNeeds(sessions, decisions, {
		...(watching && {
			// An agent nobody asks to judge is not missed when it is signed out.
			judgeIds: judgeInUse(watching.judge) ? watched!.judgeIds : new Set<string>(),
			untrackedTabIds: untrackedTabs(watching),
		}),
		watchedAgentIds: new Set([...coverage.seen, ...(watched?.watchedAgentIds ?? [])]),
		leftOutIds: coverage.leftOutIds,
		unrecordedAfterMs: coverage.mode === 'none' ? 0 : RECORDED_WITHIN_MS,
		signedOutTabIds: new Set(
			outages.flatMap(({ blocked }) => blocked.flatMap(({ tabIds }) => tabIds))
		),
		pendingRequests: usePermissionRequestStore.getState().queue,
		transcripts,
		now,
	});
	const needs: NeedsData = {
		...found,
		earlier: found.earlier.filter((question) => !attention.dismissed[question.id]),
		stopped: found.stopped.filter(
			(stoppage) => !attention.dismissed[`stopped:${stoppage.key}:${stoppage.chats[0]?.since ?? 0}`]
		),
		prompts: found.prompts.filter((prompt) => !attention.dismissed[prompt.key]),
	};
	const portfolio = derivePortfolio(snapshot, sessions, transcripts);
	const overview = watching
		? deriveWatchOverview(sessions, {
				...watching,
				watched: deriveWatchState(sessions, targets, watching.health).watched,
			})
		: NOTHING;
	const driving = targets.some((target) => target.enabled && target.drive === true);
	const held = holdsBack(targets);
	const judgeDown = needs.stopped.flatMap(({ chats }) => chats).find((chat) => chat.judges);
	const tasksHeld = portfolio.waiting.length > 0 ? (watching?.rulesChangedFor ?? []) : [];
	const seen = sessions.filter((session) => coverage.seen.has(session.id));
	const chats = deriveDriving(seen, decisions, now);
	const entries = composeBriefing({ needs, portfolio, approvalFor: tasksHeld });
	const absence = lastAbsence && now - lastAbsence.to < AWAY_SHOWN_MS ? lastAbsence : null;
	const away = absence ? deriveAway(absence, { sessions: seen, decisions }) : null;
	return {
		needs,
		portfolio,
		overview,
		coverage,
		driving,
		held,
		judgeDown,
		tasksHeld,
		entries,
		chats,
		away: away && awaySentences(away).length > 0 ? away : null,
		headline: briefingHeadline(entries, chats, driving, !!watching && cannotRead(watching.reader)),
		state: deriveSupervisorState({
			loaded: !!watching || !!watchError,
			error: watchError,
			overview,
			judgeDown,
			signedOut: needs.stopped
				.flatMap(({ chats: stopped }) => stopped)
				.filter((chat) => chat.signedOut && !chat.judges),
			unreadable: damaged.map((file) => file.id),
			judging: !!watching && !held && judgeInUse(watching.judge),
			driving,
			everything: coverage.mode === 'everything',
		}),
		count:
			coverage.mode === 'none'
				? 0
				: countNeeds(needs) +
					portfolio.asks.length +
					portfolio.stuckTasks.filter((task) => !task.awaitingChecks).length +
					(tasksHeld.length > 0 ? 1 : 0),
	};
}

/** The briefing for the command line, from the very facts the page shows. */
export async function readPianolaBriefing(): Promise<PianolaBriefingReport> {
	await refreshPianolaFeed();
	const status = readPianolaStatus();
	return briefingReport({
		state: status.state,
		driving: status.driving,
		coverage: status.coverage,
		away: status.away,
		entries: status.entries,
		chats: status.chats,
	});
}

const useStatusStore = create<PianolaStatus>(() => readPianolaStatus());

/** A streaming agent changes the stores many times a second. Nobody reads that fast. */
const STATUS_EVERY_MS = 400;
let statusTimer: ReturnType<typeof setTimeout> | undefined;
/** Agents observed in `waiting_input` during this session, so ended waits clear stale dismissals. */
const seenWaitingAgents = new Set<string>();

function publishStatus(): void {
	statusTimer = undefined;
	const status = readPianolaStatus();
	useStatusStore.setState(status, true);
	const { mode, seen, seenOnly, leftOut } = status.coverage;
	const elsewhere = new Set(seenOnly.map(({ agentId }) => agentId));
	const activelyWatching =
		mode !== 'none' &&
		(status.state.kind === 'watching' ||
			status.state.kind === 'signed-out' ||
			status.state.kind === 'partly');
	notePianolaReach({
		on: true,
		driven: new Set(status.driving ? [...seen].filter((id) => !elsewhere.has(id)) : []),
		watched: activelyWatching ? new Set(seen) : new Set(),
		covered: mode === 'everything' ? seen : null,
		leftOut: new Set(
			leftOut.flatMap(({ subject }) => ('agentId' in subject ? [subject.agentId] : []))
		),
	});
	const { transcripts, attention } = usePianolaFeedStore.getState();
	const { sessions } = useSessionStore.getState();
	const nowWaiting = new Set(
		sessions.filter((session) => session.state === 'waiting_input').map((session) => session.id)
	);
	const endedWaitAgents: string[] = [];
	for (const agentId of seenWaitingAgents) {
		if (!nowWaiting.has(agentId)) {
			seenWaitingAgents.delete(agentId);
			endedWaitAgents.push(agentId);
		}
	}
	for (const agentId of nowWaiting) seenWaitingAgents.add(agentId);
	if (endedWaitAgents.length > 0) {
		const stalePromptKeys = Object.keys(attention.dismissed).filter((key) =>
			endedWaitAgents.some((id) => key === `prompt:${id}` || key.startsWith(`prompt:${id}:`))
		);
		if (stalePromptKeys.length > 0) void changePianolaAttention({ undismiss: stalePromptKeys });
	}
	// A chat the user opened keeps its own text current; the copy would go stale.
	const elsewhereTabs = new Set(
		sessions.flatMap((session) =>
			session.aiTabs.filter((tab) => isTranscriptElsewhere(session, tab)).map((tab) => tab.id)
		)
	);
	const kept = [...transcripts].filter(([tabId]) => elsewhereTabs.has(tabId));
	if (kept.length < transcripts.size) usePianolaFeedStore.setState({ transcripts: new Map(kept) });
	const unread = [...status.needs.unread, ...status.portfolio.unread];
	if (unread.length > 0) void fetchTranscripts(unread);
}

const scheduleStatus = (): void => {
	statusTimer ??= setTimeout(publishStatus, STATUS_EVERY_MS);
};

/** Often enough to know tomorrow when the person left today. */
const SEEN_EVERY_MS = 60_000;

function noteActivity(): void {
	const now = Date.now();
	const before = lastActive ?? usePianolaFeedStore.getState().attention.seenAt;
	if (before && now - before >= AWAY_AFTER_MS) {
		lastAbsence = { from: before, to: now };
		scheduleStatus();
	}
	if (!lastActive || now - (usePianolaFeedStore.getState().attention.seenAt ?? 0) > SEEN_EVERY_MS)
		void changePianolaAttention({ seenAt: now });
	lastActive = now;
}

/** Put the summary away before its time. */
export function clearAway(): void {
	lastAbsence = null;
	scheduleStatus();
}

export async function changePianolaAttention(change: PianolaAttentionChange): Promise<void> {
	try {
		const attention = await window.maestro.pianola.noteAttention(change);
		usePianolaFeedStore.setState({ attention });
	} catch (error) {
		if (!ipcErrorMessage(error).includes('PianolaDisabled'))
			void captureException(error, { tags: { feature: 'pianola' } });
	}
}

let stops: (() => void)[] = [];

function startFacts(): void {
	stops = [
		useSessionStore.subscribe(scheduleStatus),
		usePianolaFeedStore.subscribe(scheduleStatus),
		useAuthOutageStore.subscribe(scheduleStatus),
		usePermissionRequestStore.subscribe(scheduleStatus),
		subscribeToActivity(noteActivity),
	];
	scheduleStatus();
}

function stopFacts(): void {
	for (const stop of stops) stop();
	stops = [];
	clearTimeout(statusTimer);
	statusTimer = undefined;
	seenWaitingAgents.clear();
	notePianolaReach(NO_REACH);
}

/** What Pianola is doing and what it needs, for every surface that says so. */
export const usePianolaStatus = (): PianolaStatus => useStatusStore();
