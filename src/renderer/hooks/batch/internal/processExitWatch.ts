/**
 * Knowing when a killed process is really gone.
 *
 * `window.maestro.process.kill()` answers as soon as termination has STARTED:
 * main sends the first signal, drops its tracking entry and returns `true`.
 * The process can outlive that answer by the whole stop ladder (SIGTERM, a
 * grace period, then SIGKILL), and the list of active processes no longer
 * shows it. The exit itself is only announced by `process:exit`, so that event
 * is what a caller waits for when something must not start while the process
 * can still write files.
 */

/**
 * How long to wait for main to announce a killed process's exit. The exit can
 * trail the kill by main's grace between SIGTERM and SIGKILL
 * (`INTERACTIVE_STOP_GRACE_MS`, 2 s), and the announcement can trail the exit
 * by the time main gives the process's stdio to close (`STDIO_CLOSE_GRACE_MS`,
 * 5 s: held pipes, as under an SSH ControlMaster). The renderer cannot import
 * either, so a test pins this above their sum.
 *
 * It bounds a wait, not the process: some exits are announced later still (a
 * provider that reconciles its session on exit), and for a remote agent the
 * local exit is the ssh client's. A caller that reaches the bound goes on.
 */
export const KILLED_PROCESS_EXIT_WAIT_MS = 10_000;

export interface ProcessExitWatch {
	/**
	 * Settle once the exit of every one of `ids` has been announced, or after
	 * `timeoutMs`. Resolves to the ids with no exit announced: empty when they
	 * all were.
	 */
	settled(ids: readonly string[], timeoutMs: number): Promise<string[]>;
	/** Stop listening. Call once the wait is over. */
	stop(): void;
}

/**
 * Start recording process exits. Call it BEFORE listing or killing anything,
 * so an exit that lands between the list and the wait is not missed.
 */
export function watchProcessExits(): ProcessExitWatch {
	const exited = new Set<string>();
	let onExit: (() => void) | undefined;
	const unsubscribe = window.maestro.process.onExit((processId: string) => {
		exited.add(processId);
		onExit?.();
	});

	return {
		settled(ids, timeoutMs) {
			const stillRunning = () => ids.filter((id) => !exited.has(id));
			if (stillRunning().length === 0) return Promise.resolve([]);
			return new Promise((resolve) => {
				const finish = () => {
					clearTimeout(timer);
					onExit = undefined;
					resolve(stillRunning());
				};
				const timer = setTimeout(finish, timeoutMs);
				onExit = () => {
					if (stillRunning().length === 0) finish();
				};
			});
		},
		stop: unsubscribe,
	};
}
