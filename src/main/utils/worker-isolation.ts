/**
 * The two ways main moves work off its own thread, and how much memory each may take.
 *
 * Every V8 heap in one Electron process shares ONE 4 GB pointer-compression cage: main's heap and the
 * heap of every worker thread together. When the cage is full, V8 aborts the whole process, whichever
 * thread asked for the memory. So a thread's cap only protects the app while the cap, plus everything else
 * in the cage, stays under 4 GB. The Dataview query worker had a 4096 MB cap, which could never trip, and
 * on 2026-12-27 it took the app down when a second large vault opened.
 *
 * - {@link startWorkerThread}: for work whose memory is small and bounded. Past the cap Node stops the
 *   thread alone and its owner hears `ERR_WORKER_OUT_OF_MEMORY`.
 * - {@link forkNodeChild}: for work that grows with the user's data, or that must be killable inside native
 *   code. A process has a cage of its own, so nothing it does can take the app down.
 */

import { fork, type ChildProcess } from 'child_process';
import { Worker, type WorkerOptions } from 'worker_threads';

/** The old-generation heap cap of one worker thread. */
export const WORKER_THREAD_HEAP_MB = 1024;

/** Start a worker thread with a heap cap that trips before the shared cage is full. */
export function startWorkerThread(
	script: string,
	options: Omit<WorkerOptions, 'resourceLimits'> = {}
): Worker {
	return new Worker(script, {
		...options,
		resourceLimits: { maxOldGenerationSizeMb: WORKER_THREAD_HEAP_MB },
	});
}

/**
 * Fork a compiled entry as a child process: this app's own binary run as Node, so it loads the same native
 * modules main does. Messages use the `advanced` serialization (structured clone), so `Infinity`, `Date`,
 * and `undefined` survive the trip. The entry must not import `electron`.
 */
export function forkNodeChild(script: string): ChildProcess {
	return fork(script, [], {
		execPath: process.execPath,
		env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
		serialization: 'advanced',
		stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
	});
}
