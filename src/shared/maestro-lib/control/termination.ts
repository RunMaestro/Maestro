// src/shared/maestro-lib/control/termination.ts

import { execFile, execFileSync, type ChildProcess } from 'child_process';
import type * as pty from 'node-pty';

import { captureException, logger } from '../host';
import { isWindows } from '../../platformDetection';
import { killPty } from './pty-kill';
import {
	killProcessTreeNow,
	killQuiet,
	killSurvivors,
	refreshProcessTree,
	snapshotProcessTree,
	type ProcessTreeSnapshot,
} from './process-tree';

/** Grace between stages for a turn someone is watching: desktop chat, terminal tabs. */
export const INTERACTIVE_STOP_GRACE_MS = 2000;

/** Grace between stages for an unattended run: Cue, the CLI, the pianola supervisor. */
export const BACKGROUND_STOP_GRACE_MS = 5000;

const TASKKILL_TIMEOUT_MS = 5000;

/**
 * How often the descendant record is re-read while a stop is pending, so a
 * tool the agent starts AFTER the stop was requested is recorded too.
 */
export const TREE_REFRESH_MS = 250;
const LOG_CONTEXT = 'Termination';

/**
 * The three stages of stopping a process, in order.
 *
 * | Stage       | POSIX pipe child | POSIX PTY         | Windows                 |
 * | ----------- | ---------------- | ----------------- | ----------------------- |
 * | `interrupt` | SIGINT           | Ctrl+C on the PTY | Ctrl+C on stdin or PTY  |
 * | `terminate` | SIGTERM          | SIGTERM           | `taskkill /t /f`        |
 * | `kill`      | SIGKILL the tree | SIGKILL the tree  | done by `terminate`     |
 */
export type StopStage = 'interrupt' | 'terminate' | 'kill';

const STAGE_ORDER: Record<StopStage, number> = { interrupt: 0, terminate: 1, kill: 2 };

export interface StopTarget {
	/** A pipe-backed child process. */
	child?: ChildProcess;
	/** A PTY-backed process. */
	pty?: pty.IPty;
	/** Defaults to the child's or the PTY's own pid. */
	pid?: number;
}

export interface StopOptions {
	/**
	 * The first stage to run. A stop the user asked for starts at `interrupt` so
	 * the agent can end its turn itself; a closed tab, a timeout or an aborted
	 * run starts at `terminate`.
	 */
	from: StopStage;
	/** How long a stage gets before the next one runs. */
	graceMs: number;
	/**
	 * The last stage this request may run; `kill` when omitted. A host that is
	 * quitting passes `terminate` for an agent that should get SIGTERM and the
	 * chance to write its state, with no SIGKILL sent right behind it.
	 */
	upTo?: StopStage;
	/**
	 * Called before the first signal. The caller records here that the stop was
	 * asked for, so the exit that follows resolves as `interrupted` rather than
	 * as a crash caused by a signal nobody requested.
	 */
	onStopRequested?: () => void;
	/**
	 * Run every remaining stage now, with no timer and no exit listener. For
	 * shutdown: the event loop may drain before a timer fires, and a listener
	 * left on a PTY races Electron's environment teardown (MAESTRO-3B).
	 */
	immediate?: boolean;
	/** Wait for `taskkill` to return, so the tree is gone before the host exits. */
	blocking?: boolean;
	/**
	 * Also stop what the process started. On by default. Turn it off for a
	 * terminal tab's shell: a job the user deliberately left running there is
	 * theirs to keep. The latest request decides: turning it off also leaves
	 * alone a tree an earlier stop on the same process recorded.
	 */
	includeDescendants?: boolean;
	sessionId?: string;
	label?: string;
}

export interface StopHandle {
	/** The stage reached so far; `undefined` when there was nothing left to stop. */
	stage(): StopStage | undefined;
	/** Drop the pending escalation and the exit listener. Sends no signal. */
	dispose(): void;
}

interface Ladder {
	handle: StopHandle;
	request(options: StopOptions): void;
	finished(): boolean;
}

const INERT_HANDLE: StopHandle = { stage: () => undefined, dispose: () => {} };

// One ladder per process, so a second stop (Stop pressed twice, a tab closed
// while a Stop is pending) advances the ladder already running instead of
// stacking a second set of timers beside it.
const ladders = new WeakMap<object, Ladder>();

// Pipe children started as the leader of their own process group (`startTurn`
// with `processGroup`). Recorded by the launcher, because a stop is often sent
// from somewhere else (the desktop's ProcessManager) holding only the child.
const processGroupLeaders = new WeakSet<ChildProcess>();

/**
 * Record that `child` leads its own process group (POSIX `detached: true`), so
 * a stop also signals the group once the child has exited. Only the code that
 * spawned the child knows this; never call it for a child started otherwise,
 * or the group signal would land on the host's own group.
 */
export function markProcessGroupLeader(child: ChildProcess): void {
	processGroupLeaders.add(child);
}

interface TrackedProcessTree {
	tree: ProcessTreeSnapshot;
	/** Keep sweeping late observations after a stop; undefined cancels that policy. */
	sweep(context: { sessionId?: string; label?: string } | undefined): void;
	finish(): Promise<void>;
}

const trackedTrees = new WeakMap<ChildProcess, TrackedProcessTree>();

/**
 * Retain verified POSIX descendants from spawn until the pipes close. Opt-in:
 * ordinary turns do not pay for continuous process-table reads. This is an
 * observation record, not containment: an unobserved fork-and-exit or a Windows
 * orphan still requires host-owned containment before claiming a strict bound.
 * The returned cleanup waits for the last read/sweep before releasing ownership.
 */
export function trackProcessTree(child: ChildProcess): (() => Promise<void>) | undefined {
	const existing = trackedTrees.get(child);
	if (existing) return existing.finish;
	const pid = child.pid;
	if (!pid || isWindows() || child.exitCode !== null || child.signalCode !== null) return;
	const tree = snapshotProcessTree(pid);
	if (!tree.owned) return;

	let closing = false;
	let pending: Promise<void> | undefined;
	let sweepContext: { sessionId?: string; label?: string } | undefined;
	const tracked: TrackedProcessTree = {
		tree,
		sweep(context) {
			sweepContext = context;
			if (context) killSurvivors(tracked.tree.descendants, context);
		},
		async finish() {
			closing = true;
			clearInterval(timer);
			// A read begun before exit can discover a tool the first sweep missed.
			// Join it instead of abandoning either the observation or its processes.
			await pending;
			trackedTrees.delete(child);
		},
	};
	trackedTrees.set(child, tracked);
	const timer = setInterval(() => {
		if (closing || pending) return;
		const current = tracked.tree;
		pending = refreshProcessTree(pid, current)
			.then(
				(next) => {
					// A synchronous stop snapshot may have added tools during this read.
					const recorded = new Set(
						tracked.tree.descendants.map((entry) => `${entry.pid} ${entry.startedAt}`)
					);
					tracked.tree = {
						...tracked.tree,
						descendants: [
							...tracked.tree.descendants,
							...next.descendants.filter(
								(entry) => !recorded.has(`${entry.pid} ${entry.startedAt}`)
							),
						],
					};
					if (sweepContext) tracked.sweep(sweepContext);
				},
				() => {
					logger.debug('[Termination] Process tree refresh unavailable', LOG_CONTEXT, { pid });
				}
			)
			.finally(() => {
				pending = undefined;
			});
	}, TREE_REFRESH_MS);
	timer.unref?.();
	return tracked.finish;
}

/**
 * Stop a process: interrupt, then terminate, then kill its tree.
 *
 * Every launcher used to carry its own copy of this, and they had drifted.
 * Desktop's interrupt checked `child.killed` to decide whether to escalate,
 * which Node sets as soon as a signal is SENT, so on POSIX an agent that
 * ignored SIGINT was never escalated at all. Desktop's kill never followed
 * SIGTERM with SIGKILL for a pipe child. The CLI had no Windows tree kill.
 * None of them stopped what the agent had started.
 *
 * The rules, in one place:
 * - "Stop requested" is recorded before the first signal.
 * - A process is running while `exitCode` and `signalCode` are both null.
 *   `child.killed` says a signal was sent, not that anything died.
 * - Every stage schedules the next, for pipes and PTYs alike.
 * - Descendants are recorded before the first signal, re-read while the stop
 *   is pending, and swept once the process exits, because an agent that exits
 *   on a signal leaves its tools running.
 * - A child that leads its own process group (`markProcessGroupLeader`) has
 *   the group killed when it exits during a stop. That catches a tool started
 *   too late for the record: once the agent is gone, the tool is reparented
 *   and only its group still leads back to the agent.
 * - A tree is only killed when the pid is provably a running child of this
 *   process. Anything else gets the signal through its own handle and no more.
 */
export function stopProcess(target: StopTarget, options: StopOptions): StopHandle {
	const key = target.child ?? target.pty;
	if (!key) return INERT_HANDLE;

	const running = ladders.get(key);
	if (running && !running.finished()) {
		running.request(options);
		return running.handle;
	}

	const ladder = createLadder(target, key);
	ladders.set(key, ladder);
	ladder.request(options);
	return ladder.handle;
}

function createLadder(target: StopTarget, key: object): Ladder {
	const pid = target.pid ?? target.child?.pid ?? target.pty?.pid;
	const hasPid = typeof pid === 'number' && pid > 0;
	const leadsGroup =
		hasPid &&
		!isWindows() &&
		target.child !== undefined &&
		target.child.pid === pid &&
		processGroupLeaders.has(target.child);
	const tracked =
		target.child && pid === target.child.pid ? trackedTrees.get(target.child) : undefined;

	let stage: StopStage | undefined;
	let done = false;
	let exited = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let refreshTimer: ReturnType<typeof setInterval> | undefined;
	let refreshing = false;
	let tree: ProcessTreeSnapshot | undefined;
	// Set by the latest request. A quitting host opts out after an earlier Stop
	// already recorded the tree, and that record must then be left alone too.
	let leaveDescendants = false;
	let removeExitListener: (() => void) | undefined;
	let context: { sessionId?: string; label?: string } = {};

	// A spawn that failed leaves a child with no pid. Until Node reports the
	// error, its `kill()` signals pid 0 on POSIX: this process and its whole group.
	const neverStarted =
		!isWindows() && !hasPid && target.child !== undefined && target.child.pid === undefined;

	const isRunning = (): boolean => {
		if (exited || neverStarted) return false;
		if (target.child) return target.child.exitCode === null && target.child.signalCode === null;
		return true;
	};

	const stopRefreshing = (): void => {
		if (refreshTimer) clearInterval(refreshTimer);
		refreshTimer = undefined;
	};

	const release = (): void => {
		if (timer) clearTimeout(timer);
		timer = undefined;
		stopRefreshing();
		removeExitListener?.();
		removeExitListener = undefined;
		done = true;
		ladders.delete(key);
	};

	const sweep = (): void => {
		if (tracked) {
			tracked.sweep(leaveDescendants ? undefined : context);
		} else if (!leaveDescendants && tree && tree.descendants.length > 0) {
			killSurvivors(tree.descendants, context);
		}
		tree = undefined;
	};

	// The agent has exited, so whatever is left in its group is a tool it
	// started and abandoned, recorded or not. The group outlives its leader
	// while any member runs, and its id cannot be handed to a new group until
	// it is empty, so the signal reaches only those tools. Only for an exit seen
	// during a stop (`stage` is set): a turn that had already ended before the
	// stop was asked for keeps what it left running, as before.
	const killAbandonedGroup = (): void => {
		if (!leadsGroup || leaveDescendants || stage === undefined) return;
		if (killQuiet(-pid, 'SIGKILL')) {
			logger.debug('[Termination] Killed the process group the agent left behind', LOG_CONTEXT, {
				...context,
				pid,
			});
		}
	};

	const onExit = (): void => {
		exited = true;
		release();
		sweep();
		killAbandonedGroup();
	};

	// The first record is taken before anything is signalled. An agent that is
	// winding down can still start a tool after that, so the record is re-read
	// until the process exits or the last stage has run.
	const refreshTree = (): void => {
		const current = tree;
		if (refreshing || !current?.owned || !hasPid) return;
		refreshing = true;
		void refreshProcessTree(pid, current).then(
			(next) => {
				refreshing = false;
				// An exit or a sweep in the meantime owns the record; leave it.
				if (tree === current) tree = next;
			},
			() => {
				refreshing = false;
			}
		);
	};

	const keepTreeFresh = (): void => {
		if (tracked || refreshTimer || !tree?.owned) return;
		refreshTimer = setInterval(refreshTree, TREE_REFRESH_MS);
		refreshTimer.unref?.();
	};

	const listenForExit = (): void => {
		if (removeExitListener) return;
		if (target.child) {
			const child = target.child;
			child.once('exit', onExit);
			removeExitListener = () => child.off('exit', onExit);
		} else if (target.pty) {
			const subscription = target.pty.onExit(onExit);
			removeExitListener = () => subscription.dispose();
		}
	};

	const attempt = (action: string, send: () => void): void => {
		try {
			send();
		} catch (error) {
			// A stop racing the process's own exit is expected, not a fault.
			logger.debug(`[Termination] ${action} failed, process may be gone`, LOG_CONTEXT, {
				...context,
				pid,
				error: String(error),
			});
		}
	};

	// Called directly, never through a shell: the arguments are fixed, and
	// cmd.exe would only add a process to a tree that is being torn down.
	const taskkill = (blocking: boolean): void => {
		const args = ['/pid', String(pid), '/t', '/f'];
		// taskkill could not end the tree. End the process itself through its own
		// handle, so a stop never leaves it running. A child that is already gone
		// makes this a no-op.
		const killThroughHandle = (): void => {
			const child = target.child;
			if (child && isRunning()) attempt('kill after a failed taskkill', () => child.kill());
		};

		if (blocking) {
			try {
				execFileSync('taskkill', args, { timeout: TASKKILL_TIMEOUT_MS });
			} catch {
				// taskkill exits non-zero for a process that is already gone.
				killThroughHandle();
			}
			return;
		}
		execFile('taskkill', args, { timeout: TASKKILL_TIMEOUT_MS }, (error) => {
			if (!error) return;
			// A process that exited before taskkill ran makes it fail benignly.
			// Only a pipe child can prove it is still running (its exit state is
			// locale-independent, unlike taskkill's message); a PTY cannot, so its
			// failure is logged and not reported.
			if (!target.child || !isRunning()) {
				logger.debug('[Termination] taskkill failed, process may be gone', LOG_CONTEXT, {
					...context,
					pid,
					error: String(error),
				});
				return;
			}
			logger.warn('[Termination] taskkill failed for a running process', LOG_CONTEXT, {
				...context,
				pid,
				error: String(error),
			});
			void captureException(error, { operation: 'termination:taskkill', pid });
			killThroughHandle();
		});
	};

	/** Send one stage's signal. Returns the stage that follows, if any. */
	const signal = (next: StopStage, options: StopOptions): StopStage | undefined => {
		const { child, pty: ptyProcess } = target;

		if (next === 'interrupt') {
			if (ptyProcess) {
				attempt('Ctrl+C on the PTY', () => ptyProcess.write('\x03'));
			} else if (child && isWindows()) {
				// POSIX signals do not reach a shell-spawned process on Windows.
				const stdin = child.stdin;
				if (stdin && !stdin.destroyed && !stdin.writableEnded) {
					attempt('Ctrl+C on stdin', () => stdin.write('\x03'));
				}
			} else if (child) {
				attempt('SIGINT', () => child.kill('SIGINT'));
			}
			return 'terminate';
		}

		if (isWindows() && hasPid) {
			// node-pty and child.kill() end only the direct child on Windows;
			// taskkill /t walks the tree, and /f leaves no later stage to run.
			taskkill(Boolean(options.blocking));
			return undefined;
		}

		if (next === 'terminate') {
			if (ptyProcess) {
				// SIGTERM, not the default SIGHUP, which a shell may survive on macOS.
				attempt('SIGTERM on the PTY', () => killPty(ptyProcess, 'SIGTERM'));
			} else if (child) {
				attempt('SIGTERM', () => child.kill('SIGTERM'));
			}
			return 'kill';
		}

		if (ptyProcess) {
			attempt('SIGKILL on the PTY', () => killPty(ptyProcess, 'SIGKILL'));
		}
		if (!leaveDescendants && tree?.owned && hasPid) {
			const current = tracked?.tree ?? tree;
			if (tracked && current.root) {
				// Validate identities again at the final stage, including the root.
				killSurvivors([current.root, ...current.descendants], context);
				// A process-table read can fail. Its own handle still owns the child.
				if (child) attempt('SIGKILL', () => child.kill('SIGKILL'));
			} else {
				killProcessTreeNow(pid, context);
			}
		} else if (child) {
			attempt('SIGKILL', () => child.kill('SIGKILL'));
		}
		return undefined;
	};

	/** Whether `next` is within what this request may send. */
	const allowed = (next: StopStage, options: StopOptions): boolean =>
		STAGE_ORDER[next] <= STAGE_ORDER[options.upTo ?? 'kill'];

	const run = (next: StopStage, options: StopOptions): void => {
		if (timer) clearTimeout(timer);
		timer = undefined;

		if (!isRunning()) {
			onExit();
			return;
		}

		if (stage !== undefined && STAGE_ORDER[next] > STAGE_ORDER[stage]) {
			logger.warn('[Termination] Process outlived a stop stage, escalating', LOG_CONTEXT, {
				...context,
				pid,
				from: stage,
				to: next,
			});
		}
		stage = next;

		const afterSignal = signal(next, options);
		const following = afterSignal && allowed(afterSignal, options) ? afterSignal : undefined;
		if (!following) {
			// Nothing further will be sent, so there is nothing left to record for.
			stopRefreshing();
			if (options.immediate) {
				release();
				sweep();
			}
			return;
		}
		if (options.immediate) {
			run(following, options);
			return;
		}
		timer = setTimeout(() => run(following, options), options.graceMs);
		timer.unref?.();
	};

	const request = (options: StopOptions): void => {
		context = { sessionId: options.sessionId, label: options.label };
		leaveDescendants = options.includeDescendants === false;
		options.onStopRequested?.();
		if (tracked && pid) {
			// Preserve tools started since the last async observation before any
			// signal can sever their parent links. Never re-adopt a reused root.
			tree = tracked.tree = snapshotProcessTree(pid, tracked.tree);
			if (leaveDescendants) tracked.sweep(undefined);
		}

		if (!isRunning()) {
			onExit();
			return;
		}

		if (tree === undefined && options.includeDescendants !== false && hasPid) {
			tree = snapshotProcessTree(pid);
		}
		if (options.immediate) {
			stopRefreshing();
			removeExitListener?.();
			removeExitListener = undefined;
		} else {
			listenForExit();
			keepTreeFresh();
		}

		// A stage already reached is never run twice; its escalation is pending.
		if (stage !== undefined && STAGE_ORDER[options.from] <= STAGE_ORDER[stage]) {
			if (!options.immediate) return;
			const next = stage === 'kill' ? 'kill' : nextStage(stage);
			if (allowed(next, options)) {
				run(next, options);
				return;
			}
			// An earlier stop already sent all this one may. Its escalation is
			// dropped rather than left to fire: a quitting host capped at SIGTERM
			// must not have a SIGKILL follow from a Stop the user pressed before.
			release();
			sweep();
			return;
		}
		run(options.from, options);
	};

	const handle: StopHandle = {
		stage: () => stage,
		dispose: release,
	};

	return { handle, request, finished: () => done };
}

function nextStage(stage: Exclude<StopStage, 'kill'>): StopStage {
	return stage === 'interrupt' ? 'terminate' : 'kill';
}
