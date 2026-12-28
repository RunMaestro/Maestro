/**
 * Command mode (`!command`) of a hosted agent: the command runs on the agent's Federation host, as
 * its turns do, so it goes on while this computer sleeps, and every computer that shows the agent
 * sees its card.
 *
 * The host owns the process and the stored card (`chat_shell_command`, `TabsApi.shellCommand`).
 * This side draws the card at once under an id it picks, asks the host to run under that id, and
 * reads the output from where the card stops until the command ends.
 *
 * The command is asked for ONCE. When the answer to `run` is lost, only reads follow: the host
 * either knows the id, or it never got the command and the card says so.
 */

import type { LogEntry } from '../types';
import {
	isRunningShellCard,
	SHELL_HOST_STOPPED_NOTE,
	type ChatShellRun,
} from '../../shared/chatShellCommands';
import type { ChatShellRequest } from '../../shared/maestro-lib/client/peer-actions';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import { generateId } from '../utils/ids';
import { hostTabForInput, hostedTargetOf, isHostTab, mayHaveBeenDone } from './hostedTurns';
import type { HostedTarget } from './hostedTurns';
import {
	callMirroredAgentAction,
	settleMirroredAnswer,
	type MirroredActionAnswer,
} from './peerMirror';
import { drawShellCard, patchShellCard } from './shellCard';
import type { RunShellCommandOptions } from './shellCommand';
import { requestTranscriptScrollToBottom } from './transcriptScroll';

/** The longest wait between two reads while a command prints. */
export const HOSTED_SHELL_POLL_MS = 1_000;
/** The wait before the first read; each one after waits twice as long, so a quick command is quick. */
const FIRST_POLL_MS = 200;
/**
 * The longest wait while it prints nothing. How it ended does not wait for a read: the host stores
 * the finished card, and its transcript change brings it here.
 */
export const HOSTED_SHELL_QUIET_POLL_MS = 5_000;
/** The wait while nobody looks at this window; showing it reads at once. */
export const HOSTED_SHELL_HIDDEN_POLL_MS = 15_000;
/** How often the link is looked at again while the host cannot be read. */
export const HOSTED_SHELL_RETRY_MS = 5_000;
/** Reads in a row that must not find a run whose start was never confirmed before it counts as lost. */
const LOST_RUN_READS = 2;
/** Reads without an answer to tell whether a host has a run whose start was never confirmed. */
const UNCONFIRMED_RUN_READS = 12;

const isHidden = (): boolean => typeof document !== 'undefined' && document.hidden;

interface Follow {
	/** Settles once the host answered the `run`, or its answer was lost: a Stop waits for it. */
	asked: Promise<void>;
	/** Ends the wait between two reads. */
	wake: () => void;
	/** Called once after the next read, then dropped. */
	onRead: (() => void)[];
}

/** Cards of this window whose command runs on a host, by card id. */
const follows = new Map<string, Follow>();

/** Whether this window follows the command of card `logId` on its host. */
export function isHostedShellCommandFollowed(logId: string): boolean {
	return follows.has(logId);
}

interface CardPlace {
	sessionId: string;
	tabId: string;
	logId: string;
}

function readCard(place: CardPlace): LogEntry | undefined {
	return selectSessionById(place.sessionId)(useSessionStore.getState())
		?.aiTabs.find((tab) => tab.id === place.tabId)
		?.logs.find((entry) => entry.id === place.logId);
}

/** Where a running card of a hosted agent is, for a Stop that only knows the card's id. */
function findRunningCard(logId: string): CardPlace | undefined {
	for (const session of useSessionStore.getState().sessions) {
		if (!hostedTargetOf(session)) continue;
		for (const tab of session.aiTabs) {
			const card = tab.logs.find((entry) => entry.id === logId);
			if (card) {
				return card.shellCommand?.status === 'running'
					? { sessionId: session.id, tabId: tab.id, logId }
					: undefined;
			}
		}
	}
	return undefined;
}

function hostOf(sessionId: string): HostedTarget | undefined {
	return hostedTargetOf(selectSessionById(sessionId)(useSessionStore.getState()));
}

/** Send one verb of the run to the agent's host. */
function askHostedShell(
	target: HostedTarget,
	request: ChatShellRequest
): Promise<MirroredActionAnswer | null> {
	return callMirroredAgentAction(target.tabPeer, target.agentId, {
		kind: 'chat-shell',
		...request,
	});
}

function runOf(answer: MirroredActionAnswer | null): ChatShellRun | undefined {
	return answer?.ok && answer.result.kind === 'chat-shell' ? answer.result.run : undefined;
}

/** End a card here, with a line that says why. A card the host settled meanwhile is left alone. */
function endCard(place: CardPlace, status: 'finished' | 'cancelled', note: string): void {
	patchShellCard(place.sessionId, place.tabId, place.logId, (entry) =>
		entry.shellCommand?.status === 'running'
			? {
					...entry,
					text: `${entry.text}${entry.text ? '\n' : ''}${note}`,
					shellCommand: {
						...entry.shellCommand,
						status,
						...(status === 'finished' ? { exitCode: 1 } : {}),
						durationMs: Date.now() - entry.timestamp,
					},
				}
			: entry
	);
}

/**
 * Bring the card up to what the host answered. `from`: where `run.raw` starts in the card. Nothing
 * is written when the answer brings nothing new, so a quiet command costs no store update.
 */
function applyRun(place: CardPlace, run: ChatShellRun, from: number): void {
	if (run.status === 'interrupted') {
		applyRun(place, { ...run, status: 'running' }, from);
		endCard(place, 'cancelled', SHELL_HOST_STOPPED_NOTE);
		return;
	}
	const { status } = run;
	patchShellCard(place.sessionId, place.tabId, place.logId, (entry) => {
		// The host's stored card can land first (`mergeHostedLogs()`): it is whole, and it is final.
		if (entry.shellCommand?.status !== 'running') return entry;
		const isNews =
			!!run.raw ||
			status !== 'running' ||
			run.cwd !== entry.shellCommand.cwd ||
			(run.truncated === true && !entry.shellCommand.truncated);
		if (!isNews) return entry;
		return {
			...entry,
			text: run.raw ? entry.text.slice(0, from) + run.raw : entry.text,
			shellCommand: {
				...entry.shellCommand,
				cwd: run.cwd,
				status,
				...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
				...(run.durationMs !== undefined ? { durationMs: run.durationMs } : {}),
				...(run.truncated ? { truncated: true } : {}),
			},
		};
	});
}

/**
 * Read the run from the host until it ends. `lost`: why the host may never have got the command,
 * for a `run` whose answer did not come; the first read that finds the run clears it.
 */
async function followRun(place: CardPlace, follow: Follow, lost?: string): Promise<void> {
	let missing = 0;
	let unconfirmed = 0;
	let poll = FIRST_POLL_MS;
	let delay = poll;
	for (;;) {
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, delay);
			follow.wake = () => {
				clearTimeout(timer);
				resolve();
			};
		});
		const card = readCard(place);
		// Settled by the host's stored card, or gone with its tab or a delete.
		if (card?.shellCommand?.status !== 'running') return;
		const target = hostOf(place.sessionId);
		if (!target) {
			endCard(place, 'cancelled', 'The agent left its host, so this command is not followed here.');
			return;
		}
		delay = HOSTED_SHELL_RETRY_MS;
		// The peer mirror brings the link back. An action on a peer that is down dials it at once, and
		// a poll must not defeat its backoff.
		if (usePeerMirrorStore.getState().peers[target.peerId]?.connection !== 'connected') continue;

		const from = card.text.length;
		const answer = await askHostedShell(target, {
			action: 'read',
			tabId: place.tabId,
			runId: place.logId,
			rawFrom: from,
		});
		const run = runOf(answer);
		if (run) {
			lost = undefined;
			missing = 0;
			applyRun(place, run, from);
			tellReaders(follow);
			if (run.status !== 'running') return;
			poll = Math.min(poll * 2, run.raw ? HOSTED_SHELL_POLL_MS : HOSTED_SHELL_QUIET_POLL_MS);
			delay = isHidden() ? HOSTED_SHELL_HIDDEN_POLL_MS : poll;
			continue;
		}
		const code = answer && !answer.ok ? answer.code : undefined;
		// No such run, or no such agent on that host any more.
		if (code === 'not-found' || !target.agent) {
			missing += 1;
			if (missing < LOST_RUN_READS) continue;
			if (lost) endCard(place, 'finished', `Failed to run command: ${lost}`);
			else endCard(place, 'cancelled', 'The host no longer has this command.');
			return;
		}
		if (code === 'unsupported' || code === 'invalid') {
			endCard(place, 'cancelled', `This command cannot be followed: ${refusal(answer)}`);
			return;
		}
		// Anything else passes (a slow answer, a desktop host with no window open), so a run the host
		// is known to have is read again. One it never confirmed is not waited for without end.
		if (lost && ++unconfirmed >= UNCONFIRMED_RUN_READS) {
			endCard(
				place,
				'cancelled',
				`The host never confirmed this command, so it may or may not have run: ${lost}`
			);
			return;
		}
	}
}

function tellReaders(follow: Follow): void {
	for (const tell of follow.onRead.splice(0)) tell();
}

function refusal(answer: MirroredActionAnswer | null): string {
	return answer && !answer.ok ? answer.error : 'Federation is not available in this window.';
}

function beginFollow(logId: string, asked: Promise<void>): Follow {
	const follow: Follow = { asked, wake: () => {}, onRead: [] };
	follows.set(logId, follow);
	return follow;
}

/**
 * Run a command on the agent's host and stream it into the tab's card. Resolves when the command
 * ended or cannot be followed any more; a refusal is written on the card, and nothing ever runs
 * here or over SSH instead.
 */
export async function runHostedShellCommand(
	options: RunShellCommandOptions,
	target: HostedTarget
): Promise<void> {
	const { session, command, request, reveal = true } = options;
	const logId = options.logId ?? generateId();
	const cwd = target.agent?.cwd || session.cwd;
	const draw = (tabId: string): CardPlace => {
		drawShellCard(session.id, tabId, {
			logId,
			startedAt: Date.now(),
			command,
			request,
			cwd,
			originHost: options.originHost,
		});
		if (reveal) requestTranscriptScrollToBottom(session.id, tabId);
		return { sessionId: session.id, tabId, logId };
	};

	// Drawn in the same tick for a tab the host has, as a local run's card is.
	let place: CardPlace;
	if (isHostTab(target, options.tabId)) place = draw(options.tabId);
	else {
		const placed = await hostTabForInput(session, target, options.tabId);
		place = draw(placed?.hostTabId ?? options.tabId);
		if (!placed) {
			endCard(place, 'finished', 'Failed to run command: the host could not open this tab.');
			return;
		}
	}

	let asked = (): void => {};
	const follow = beginFollow(logId, new Promise<void>((resolve) => (asked = resolve)));
	try {
		const answer = await askHostedShell(target, {
			action: 'run',
			tabId: place.tabId,
			command,
			runId: logId,
			background: true,
			...(request ? { request } : {}),
			...(options.originHost ? { originHost: options.originHost } : {}),
		});
		asked();
		const run = runOf(answer);
		if (run) {
			// How it ended, when it is over already, comes with its output from the first read.
			applyRun(place, { ...run, status: 'running' }, 0);
			await followRun(place, follow);
			return;
		}
		const maybeStarted =
			mayHaveBeenDone(answer) || (answer?.ok === false && answer.code === 'failed');
		if (maybeStarted) await followRun(place, follow, refusal(answer));
		else endCard(place, 'finished', `Failed to run command: ${refusal(answer)}`);
	} finally {
		asked();
		follows.delete(logId);
	}
}

/**
 * Stop a command that runs on a host: one this window started, or a running card another computer
 * (or this one, before a restart) started. False when there was nothing to stop or the host could
 * not be told, which its own toast says.
 */
export async function stopHostedShellCommand(logId: string): Promise<boolean> {
	const followed = follows.get(logId);
	// The host must have the run before it can stop it.
	await followed?.asked;
	const place = findRunningCard(logId);
	const target = place && hostOf(place.sessionId);
	if (!place || !target) return false;
	const stop: ChatShellRequest = { action: 'stop', tabId: place.tabId, runId: logId };
	const answer = await askHostedShell(target, stop);
	// Refused because the command just ended: the read below shows how, and there is no news to tell.
	const ended = !!answer && !answer.ok && answer.code === 'rejected' && !answer.notSent;
	const stopped = ended || settleMirroredAnswer({ kind: 'chat-shell', ...stop }, answer) !== null;
	if (stopped) await followHostedShellCommand(logId);
	return stopped;
}

/**
 * Follow the running card of a command this window did not start (another computer's, or its own
 * from before a restart), or read a followed one now. Resolves after the next read, at most
 * `HOSTED_SHELL_RETRY_MS` later; does nothing for a card that no host runs.
 */
export async function followHostedShellCommand(logId: string): Promise<void> {
	let follow = follows.get(logId);
	if (!follow) {
		const place = findRunningCard(logId);
		if (!place) return;
		follow = beginFollow(logId, Promise.resolve());
		void followRun(place, follow).finally(() => {
			follows.delete(logId);
			if (follow) tellReaders(follow);
		});
	}
	const current = follow;
	const read = new Promise<void>((resolve) => {
		current.onRead.push(resolve);
		setTimeout(resolve, HOSTED_SHELL_RETRY_MS);
	});
	current.wake();
	await read;
}

/** The running cards of a transcript, once per array: a store update leaves most of them as they are. */
const runningCards = new WeakMap<readonly LogEntry[], string[]>();

function runningCardIds(logs: readonly LogEntry[]): string[] {
	let ids = runningCards.get(logs);
	if (!ids) {
		ids = logs.filter(isRunningShellCard).map((entry) => entry.id);
		runningCards.set(logs, ids);
	}
	return ids;
}

/** Follow every running card a connected host has and this window does not follow yet. */
function followUnfollowedCards(): void {
	const { peers } = usePeerMirrorStore.getState();
	for (const session of useSessionStore.getState().sessions) {
		if (!session.liftedTo) continue;
		const ids = session.aiTabs.flatMap((tab) => runningCardIds(tab.logs));
		if (ids.every((id) => follows.has(id))) continue;
		const target = hostedTargetOf(session);
		// Its agent list not read yet: an answer could not be told from an agent that is gone.
		if (!target?.agent || peers[target.peerId]?.connection !== 'connected') continue;
		for (const id of ids) if (!follows.has(id)) void followHostedShellCommand(id);
	}
}

/**
 * Keep the output of hosted agents' running commands live in this window, whoever started them:
 * another computer, or this one before a reload. A card is followed as soon as it is here and its
 * host's link is up. Returns the stop.
 */
export function startHostedShellFollowing(): () => void {
	let scheduled = false;
	let stopped = false;
	const schedule = (): void => {
		if (scheduled || stopped) return;
		scheduled = true;
		queueMicrotask(() => {
			scheduled = false;
			if (!stopped) followUnfollowedCards();
		});
	};
	const readNow = (): void => {
		if (!isHidden()) for (const follow of follows.values()) follow.wake();
	};
	const offSessions = useSessionStore.subscribe((state, prev) => {
		if (state.sessions !== prev.sessions) schedule();
	});
	const offPeers = usePeerMirrorStore.subscribe((state, prev) => {
		if (state.peers !== prev.peers) schedule();
	});
	const page = typeof document === 'undefined' ? undefined : document;
	page?.addEventListener('visibilitychange', readNow);
	schedule();
	return () => {
		stopped = true;
		offSessions();
		offPeers();
		page?.removeEventListener('visibilitychange', readNow);
	};
}
