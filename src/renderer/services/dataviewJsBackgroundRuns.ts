/**
 * dataviewJsBackgroundRuns - the DataviewJS runs of one window that belong to no block on screen.
 *
 * A script runs in a `<webview>` guest, and a guest dies with the component that renders it. So a note's scripts
 * run in guests of the window's own host (`DataviewBackgroundHost`, mounted by `AppShell` while Dataview is on):
 * switching tab, agent, or file ends no run, and a block far down a long note runs without being on screen.
 *
 * This module is the line between the two sides: `runDataviewJsInBackground()` asks for a run, the host renders
 * one hidden `DataviewJsFrame` per job in `dataviewJsJobs()` and settles it. At most
 * {@link DATAVIEW_JS_MAX_BACKGROUND_RUNS} jobs run at once, first those of a note on screen.
 */

import { DATAVIEW_JS_MAX_BACKGROUND_RUNS } from '../../shared/dataview';
import { isCachedResourceWatched } from '../hooks/utils/useCachedResource';
import type { DataviewBlockSource, DataviewJsAnswer } from './dataviewBlockRenders';

export interface DataviewJsJob {
	id: number;
	/** The block's place in the resource cache; a job whose key is on screen goes first. */
	key: string;
	block: DataviewBlockSource;
	/** The run ended, with output or with the script's own problem. */
	settle(answer: DataviewJsAnswer): void;
	/** The run could not happen at all (main refused the snapshot, the host went away). */
	fail(message: string): void;
}

const NO_JOBS: readonly DataviewJsJob[] = [];

/** How long a script waits for the host to load before its block runs it itself. */
const HOST_WAIT_MS = 10_000;

let hostCount = 0;
const awaitingHost = new Set<() => void>();
let jobCount = 0;
let waiting: DataviewJsJob[] = [];
/** Replaced, never mutated: `useSyncExternalStore` compares it. */
let running: readonly DataviewJsJob[] = NO_JOBS;
const listeners = new Set<() => void>();

function setRunning(next: readonly DataviewJsJob[]): void {
	running = next;
	for (const notify of [...listeners]) notify();
}

function pump(): void {
	const next = [...running];
	while (waiting.length > 0 && next.length < DATAVIEW_JS_MAX_BACKGROUND_RUNS) {
		const watched = waiting.findIndex((job) => isCachedResourceWatched(job.key));
		next.push(...waiting.splice(Math.max(0, watched), 1));
	}
	if (next.length !== running.length) setRunning(next);
}

function finish(job: DataviewJsJob): void {
	waiting = waiting.filter((other) => other !== job);
	setRunning(running.filter((other) => other !== job));
	pump();
}

/**
 * Whether this window has a host that runs scripts in the background. The host loads lazily, after a note restored
 * at startup may have asked for its scripts, so this waits a while for one before it says no.
 */
export function dataviewJsHostReady(): Promise<boolean> {
	if (hostCount > 0) return Promise.resolve(true);
	return new Promise((resolve) => {
		const arrived = () => {
			clearTimeout(timer);
			resolve(true);
		};
		const timer = setTimeout(() => {
			awaitingHost.delete(arrived);
			resolve(false);
		}, HOST_WAIT_MS);
		awaitingHost.add(arrived);
	});
}

/** Run a block's script in the host's guests. Rejects when the run could not happen. */
export function runDataviewJsInBackground(
	key: string,
	block: DataviewBlockSource
): Promise<DataviewJsAnswer> {
	return new Promise((resolve, reject) => {
		const job: DataviewJsJob = {
			id: ++jobCount,
			key,
			block,
			settle: (answer) => {
				finish(job);
				resolve(answer);
			},
			fail: (message) => {
				finish(job);
				reject(new Error(message));
			},
		};
		waiting.push(job);
		pump();
	});
}

/** The jobs the host renders now. */
export function dataviewJsJobs(): readonly DataviewJsJob[] {
	return running;
}

export function subscribeDataviewJsJobs(notify: () => void): () => void {
	listeners.add(notify);
	return () => {
		listeners.delete(notify);
	};
}

/** The host mounted. Returns what to call when it unmounts: with no host left, every run in it fails. */
export function registerDataviewJsHost(): () => void {
	hostCount += 1;
	for (const arrived of [...awaitingHost]) arrived();
	awaitingHost.clear();
	return () => {
		hostCount -= 1;
		if (hostCount > 0) return;
		const dropped = [...running, ...waiting];
		waiting = [];
		for (const job of dropped) job.fail('DataviewJS was turned off while the script ran.');
	};
}
