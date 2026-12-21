/**
 * @file awakeClock.ts
 * @description Time the machine was awake, for budgets that must not count sleep.
 *
 * Node's timers and `Date.now()` both keep running while macOS sleeps: a 30 s
 * `setTimeout` armed two seconds before the lid closed fires the moment the
 * machine next wakes, even a Power Nap dark wake an hour later. A budget meant
 * to catch a wedged process ("no output for 10 minutes", "never reached its
 * prompt in 30 s") then blames the process for the time the machine was off. On
 * 2026-12-19 every one of 22 Claude TUI turns killed for silence or a slow
 * start failed within a second of a wake in `pmset -g log`.
 *
 * Node exposes no clock that stops during sleep, so this one infers sleep from
 * its own heartbeat: it samples the wall clock every `tickMs`, and a gap far
 * longer than one tick means the process did not run in between (the machine
 * slept, or the process was stopped). That gap is taken out of every elapsed
 * time the clock reports. Every query samples first, so code that runs on the
 * wake before the heartbeat does still sees the gap.
 *
 * An event loop blocked longer than `slackMs` reads as a gap too. That errs the
 * right way for a liveness budget: a process that could not run cannot be
 * blamed for its silence.
 */

/** Heartbeat period: how often the clock samples the wall clock. */
export const AWAKE_CLOCK_TICK_MS = 1000;
/** A heartbeat this much later than due means the process was not running. */
export const AWAKE_CLOCK_SLACK_MS = 5000;

export interface AwakeTimer {
	/** Cancel the timer. Idempotent. */
	clear(): void;
}

export interface AwakeClock {
	/**
	 * Milliseconds of awake time since `wallMs`, a `Date.now()` reading taken
	 * while this clock was running. Never negative.
	 */
	awakeSince(wallMs: number): number;
	/** Run `fn` once `ms` of awake time has passed. Fires at most once. */
	setTimeout(fn: () => void, ms: number): AwakeTimer;
	/** Total time this clock has seen the process not running. */
	suspendedMs(): number;
	/** Stop the heartbeat and drop every pending timer. */
	stop(): void;
}

export interface AwakeClockOptions {
	tickMs?: number;
	slackMs?: number;
	/** Wall clock; injectable for tests. */
	now?: () => number;
}

interface Gap {
	/** Wall time the process stopped running (the last sample before the gap). */
	from: number;
	/** Wall time it ran again. */
	to: number;
}

interface PendingTimer {
	/** Awake time at which it fires. */
	due: number;
	fn: () => void;
	/** The native timer standing in for it until then. */
	native: ReturnType<typeof setTimeout> | null;
}

export function createAwakeClock(options: AwakeClockOptions = {}): AwakeClock {
	const tickMs = options.tickMs ?? AWAKE_CLOCK_TICK_MS;
	const slackMs = options.slackMs ?? AWAKE_CLOCK_SLACK_MS;
	const now = options.now ?? ((): number => Date.now());

	const startedAt = now();
	let lastSample = startedAt;
	const gaps: Gap[] = [];
	let suspendedTotal = 0;
	const timers = new Set<PendingTimer>();

	// Record a gap when the wall clock moved far more than one tick since the
	// last sample. The first tick of the gap is treated as time the process ran,
	// which is all it can prove.
	const sample = (): number => {
		const wall = now();
		const elapsed = wall - lastSample;
		if (elapsed > tickMs + slackMs) {
			const from = lastSample + tickMs;
			gaps.push({ from, to: wall });
			suspendedTotal += wall - from;
		}
		// A wall clock set backwards is not sleep; never let it shrink a gap.
		if (wall > lastSample) lastSample = wall;
		return wall;
	};

	// Awake time since the clock started, the timeline timers are scheduled on.
	const awakeNow = (): number => sample() - startedAt - suspendedTotal;

	const awakeSince = (wallMs: number): number => {
		const wall = sample();
		let slept = 0;
		for (const gap of gaps) {
			const from = Math.max(gap.from, wallMs);
			if (gap.to > from) slept += gap.to - from;
		}
		return Math.max(0, wall - wallMs - slept);
	};

	// A native timer runs on wall time, so on a wake it fires early by however
	// long the machine slept. It only stands in until then: when it fires, the
	// awake time decides, and a timer not yet due is armed again for the rest.
	const arm = (timer: PendingTimer): void => {
		const left = timer.due - awakeNow();
		if (left <= 0) {
			timer.native = null;
			timers.delete(timer);
			timer.fn();
			return;
		}
		timer.native = setTimeout(() => arm(timer), left);
	};

	// Keeps `lastSample` fresh, so a gap is measured from just before the sleep.
	// It never keeps a process alive on its own.
	let heartbeat: ReturnType<typeof setInterval> | null = setInterval(sample, tickMs);
	heartbeat.unref?.();

	return {
		awakeSince,
		setTimeout(fn, ms) {
			const timer: PendingTimer = { due: awakeNow() + Math.max(0, ms), fn, native: null };
			timers.add(timer);
			timer.native = setTimeout(() => arm(timer), Math.max(0, ms));
			return {
				clear: () => {
					if (timer.native) clearTimeout(timer.native);
					timer.native = null;
					timers.delete(timer);
				},
			};
		},
		suspendedMs: () => {
			sample();
			return suspendedTotal;
		},
		stop() {
			if (heartbeat) clearInterval(heartbeat);
			heartbeat = null;
			for (const timer of timers) if (timer.native) clearTimeout(timer.native);
			timers.clear();
		},
	};
}
