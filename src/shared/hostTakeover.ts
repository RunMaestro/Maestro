/**
 * What the hand-over window shows (`src/main/host-takeover/`), as main tells its page. Types and
 * wording only, so the preload can import it.
 */

import type { HostWork } from './maestro-lib/client/host-control';
import { formatDurationHuman } from './duration';
import { pluralize } from './stringUtils';

/** One piece of work the takeover waits for. */
export interface TakeoverWorkRow {
	key: string;
	label: string;
	detail: string;
	/** It waits for a person's answer, so it does not finish by itself. */
	needsAnswer?: boolean;
	done?: boolean;
}

export type TakeoverView =
	/** Asking the host, or waiting for it to go. Nothing to decide. */
	| { phase: 'taking-over' }
	/** The host is busy: finish first, or stop it now? */
	| { phase: 'choose'; about?: string; rows: TakeoverWorkRow[] }
	/** The person chose to wait. Finished rows stay, marked done. */
	| { phase: 'waiting'; rows: TakeoverWorkRow[] }
	/** A TUI has the directory. It serves nothing, so only its user can end it. */
	| { phase: 'tui'; pid: number; computer?: string }
	| { phase: 'failed'; message: string };

/** `attach`: open beside the host and leave it running (`hostAttach.ts`). */
export type TakeoverAction = 'when-finished' | 'now' | 'attach' | 'back' | 'retry' | 'quit';

export const TAKEOVER_ACTIONS: readonly TakeoverAction[] = [
	'when-finished',
	'now',
	'attach',
	'back',
	'retry',
	'quit',
];

/** One line about the host itself. */
export function describeTakeoverHost(host: { uptimeMs: number; clients: number }): string {
	const clients = host.clients > 0 ? `, ${pluralize(host.clients, 'client')} connected` : '';
	return `Headless host, up ${formatDurationHuman(host.uptimeMs)}${clients}`;
}

/** The host's work as rows, one for each thing a person would recognize. */
export function takeoverWorkRows(work: HostWork): TakeoverWorkRow[] {
	const rows: TakeoverWorkRow[] = [];
	const named = work.turnAgents ?? [];
	for (const agent of named) {
		rows.push({ key: `turn:${agent.agentId}`, label: agent.name, detail: 'Chat turn' });
	}
	// A host that predates the names reports the count alone; so do shell commands, which are no tab's.
	const unnamed = work.turns - named.length;
	if (unnamed > 0) {
		rows.push({
			key: 'turns',
			label: named.length > 0 ? 'Other work' : 'Chat',
			detail: pluralize(unnamed, named.length > 0 ? 'task' : 'turn'),
		});
	}
	for (const run of work.runs) {
		rows.push({
			key: `run:${run.agentId}`,
			label: run.agentName ?? 'Auto Run',
			detail: run.paused ? 'Auto Run, needs an answer' : 'Auto Run',
			...(run.paused ? { needsAnswer: true } : {}),
		});
	}
	if (work.rounds) {
		rows.push({ key: 'rounds', label: 'Group chat', detail: pluralize(work.rounds, 'round') });
	}
	if (work.consults) {
		rows.push({ key: 'consults', label: 'Consults', detail: pluralize(work.consults, 'question') });
	}
	if (work.cueRuns) {
		rows.push({ key: 'cue', label: 'Cue', detail: pluralize(work.cueRuns, 'run') });
	}
	return rows;
}

/** The rows of a wait: what is still running, in place, and what finished since, marked done. */
export function mergeTakeoverRows(
	shown: readonly TakeoverWorkRow[],
	running: readonly TakeoverWorkRow[]
): TakeoverWorkRow[] {
	const live = new Map(running.map((row) => [row.key, row]));
	const known = new Set(shown.map((row) => row.key));
	return [
		...shown.map((row) => live.get(row.key) ?? { ...row, needsAnswer: false, done: true }),
		...running.filter((row) => !known.has(row.key)),
	];
}
