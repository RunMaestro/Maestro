/**
 * What Pianola is doing right now, in one place. PURE.
 *
 * The header, the Dashboard tab, the Left Bar row and the Watching list all read
 * this, so none of them can say "watching" while another says "stopped". It only
 * claims what the host reported: a state it cannot read is `unknown`.
 */

import { formatRelativeTime } from '../../../shared/formatters';
import type { Tone } from './controls';
import type { StoppedChat } from './needs';
import type { WatchList, WatchOverview } from './watch';

export type SupervisorKind =
	| 'loading'
	| 'unknown'
	/** No agent was ever chosen. */
	| 'none'
	| 'starting'
	| 'watching'
	/** Watching, but the agent that judges is out, so its questions come to the user. */
	| 'signed-out'
	/** Some of the chosen agents are not covered. */
	| 'partly'
	| 'paused'
	| 'restarting'
	| 'stopped';

export interface SupervisorState {
	kind: SupervisorKind;
	tone: Tone;
	headline: string;
	/** What that means for the user. Absent when there is nothing to add. */
	detail?: string;
}

const count = (n: number, noun: string): string => `${n} ${n === 1 ? noun : `${noun}s`}`;

/** Kinds worth a mark on the Left Bar row and the tab. The rest is business as usual. */
export const needsMark = ({ kind }: SupervisorState): boolean =>
	kind === 'unknown' ||
	kind === 'signed-out' ||
	kind === 'partly' ||
	kind === 'paused' ||
	kind === 'restarting' ||
	kind === 'stopped';

export function deriveSupervisorState({
	loaded,
	error,
	overview,
	judgeDown,
}: {
	/** The watch registry has been read at least once. */
	loaded: boolean;
	/** The last read of it failed. */
	error: string | null;
	overview: WatchOverview;
	/** The agent that judges, when it is in use and cannot work. */
	judgeDown?: StoppedChat;
}): SupervisorState {
	if (!loaded) return { kind: 'loading', tone: 'busy', headline: 'Loading Pianola' };
	if (error)
		return {
			kind: 'unknown',
			tone: 'bad',
			headline: 'Pianola cannot tell what it is watching',
			detail: 'Check your chats for questions until this is fixed.',
		};
	const { lists, chats, agentCount, watchedCount } = overview;
	if (lists.length + chats.length === 0)
		return { kind: 'none', tone: 'off', headline: 'Not watching anything yet' };

	const active = lists.filter((list) => list.health !== 'paused');
	const activeChats = chats.filter((row) => row.enabled);
	if (active.length + activeChats.length === 0)
		return {
			kind: 'paused',
			tone: 'off',
			headline: 'Paused, not watching',
			detail:
				'Your agents keep working. Until you resume, nothing is answered for you and new questions wait in their chats.',
		};

	const working =
		active.some((list) => list.health === 'on' || list.health === 'partly') ||
		activeChats.some((row) => row.state === 'running');
	if (!working) return idleState(active, activeChats, agentCount);

	const judging = judgeDown
		? `${judgeDown.signedOut ? `${judgeDown.provider} is signed out` : `${judgeDown.agentName} stopped on an error`}, so nothing is judged. Your rules still answer. Every other question comes to you.`
		: undefined;
	const troubled = active.find((list) => list.problem);
	const chatDown = activeChats.some((row) => row.state !== 'running');
	const pausedCount = lists.length - active.length + chats.length - activeChats.length;
	if (troubled || chatDown || watchedCount < agentCount) {
		const why =
			troubled?.problem ??
			(chatDown
				? 'One chat watch is not running.'
				: pausedCount > 0
					? `${count(pausedCount, 'list')} paused.`
					: 'The rest is still starting.');
		const wrong = !!troubled || chatDown;
		return {
			kind: 'partly',
			tone: wrong || judging ? 'warn' : 'on',
			headline:
				watchedCount < agentCount
					? `Watching ${watchedCount} of ${count(agentCount, 'agent')}`
					: `Watching ${count(agentCount, 'agent')}, with gaps`,
			detail: [why, judging].filter(Boolean).join(' '),
		};
	}

	const watching =
		agentCount === 0 ? 'Watching for new agents' : `Watching ${count(agentCount, 'agent')}`;
	if (judging)
		return {
			kind: 'signed-out',
			tone: 'warn',
			headline: `${watching}, judging is off`,
			detail: judging,
		};
	return { kind: 'watching', tone: 'on', headline: watching };
}

/** Nothing is being watched although something should be. */
function idleState(
	active: readonly WatchList[],
	activeChats: WatchOverview['chats'],
	agentCount: number
): SupervisorState {
	const dead = active.find((list) => list.health === 'stopped');
	if (dead || activeChats.some((row) => row.state === 'failed'))
		return {
			kind: 'stopped',
			tone: 'bad',
			headline: 'Not watching',
			detail: `${dead?.problem ?? 'It stopped after repeated errors.'}${dead?.since ? ` That was ${formatRelativeTime(dead.since)}.` : ''} Questions stay in their chats until it runs again.`,
		};
	if (
		active.some((list) => list.health === 'restarting') ||
		activeChats.some((row) => row.state === 'backing-off')
	)
		return {
			kind: 'restarting',
			tone: 'warn',
			headline: 'Not watching right now',
			detail: 'It hit an error and is starting again on its own.',
		};
	return {
		kind: 'starting',
		tone: 'busy',
		headline: `Starting to watch ${count(agentCount, 'agent')}`,
	};
}
