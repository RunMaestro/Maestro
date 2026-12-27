/**
 * Which power source Cue counts: the live one, once a change of it has lasted.
 *
 * One watcher over `src/main/power-source.ts` for everything in Cue that acts on
 * battery or mains: the battery hold (`cue-battery-hold.ts`) and the
 * `power.battery` / `power.ac` triggers. They share it so they agree on when the
 * computer switched, and so the settle rule exists once.
 *
 * - **A change must last** {@link CUE_BATTERY_SETTLE_MS}, so a bumped cable does
 *   nothing.
 * - **The state at the first watch is not a change.** It did not just happen. The
 *   hold watches for as long as the engine runs, so a cue.yaml reload, which
 *   rebuilds the triggers, neither repeats a change nor loses one that is still
 *   settling.
 *
 * In a process that cannot read the power source nothing is ever reported.
 */

import { hasPowerSource, isOnBattery, whenPowerMayHaveChanged } from '../power-source';
import { captureException } from '../utils/sentry';

/** How long the power source must stay changed before it counts. */
export const CUE_BATTERY_SETTLE_MS = 2 * 60_000;

/** A change of power source that lasted. */
export interface CuePowerChange {
	source: 'battery' | 'ac';
	/**
	 * When the new source was first seen, epoch ms. A change made while the
	 * computer slept is first seen when it wakes.
	 */
	changedAt: number;
}

/**
 * Called on every look at the power source: when it may have changed, once a
 * minute, and when a change has settled. `change` is set on that last one only.
 */
export type CuePowerListener = (change: CuePowerChange | null) => void;

const listeners = new Set<CuePowerListener>();
let watching: AbortController | null = null;
/** The power source that counts: the live one once it has lasted. */
let onBattery = false;
/** A live source that differs from {@link onBattery}, not yet for long enough. */
let changing: { since: number; seenAt: number } | null = null;
/** A settled change the listeners have not heard about yet. */
let unreported: CuePowerChange | null = null;
let lastLookAt = 0;
let timer: NodeJS.Timeout | null = null;

/** Read the live power source and move {@link onBattery} once a change has lasted. */
function settle(): void {
	const now = Date.now();
	const live = isOnBattery();
	if (live === onBattery) {
		changing = null;
	} else {
		// A gap this long between two looks means the computer slept through it.
		// The change is then older than this look, and overdue work is about to
		// fire: waiting again would let all of it start on battery.
		changing ??= {
			since: now - lastLookAt >= CUE_BATTERY_SETTLE_MS ? lastLookAt : now,
			seenAt: now,
		};
		if (now - changing.since >= CUE_BATTERY_SETTLE_MS) {
			onBattery = live;
			unreported = { source: live ? 'battery' : 'ac', changedAt: changing.seenAt };
			changing = null;
		}
	}
	lastLookAt = now;
}

/** Look again the moment a pending change has lasted, or at once to report one. */
function schedule(): void {
	if (timer) clearTimeout(timer);
	timer = null;
	const dueAt = unreported ? 0 : changing ? changing.since + CUE_BATTERY_SETTLE_MS : null;
	if (dueAt === null) return;
	timer = setTimeout(look, Math.max(0, dueAt - Date.now()));
	timer.unref?.();
}

function look(): void {
	if (!watching) return;
	settle();
	const change = unreported;
	unreported = null;
	schedule();
	for (const listener of [...listeners]) {
		// Stopped by a listener before this one.
		if (!listeners.has(listener)) continue;
		try {
			listener(change);
		} catch (err) {
			void captureException(err, { operation: 'cue:power-listener' });
		}
	}
}

async function watch(signal: AbortSignal): Promise<void> {
	while (!signal.aborted) {
		await whenPowerMayHaveChanged(signal);
		if (!signal.aborted) look();
	}
}

/**
 * Whether the computer counts as on battery now. Reads the live source, so a
 * caller about to act does not trust a state from before a sleep. A change found
 * this way reaches the listeners on the next tick, never inside this call. False
 * while nothing watches.
 */
export function countsAsOnBattery(): boolean {
	if (!watching) return false;
	settle();
	schedule();
	return onBattery;
}

/**
 * Watch the power source until the returned function is called. The first
 * watcher sets the state changes are measured from. Null when this process
 * cannot read the power source.
 */
export function watchCuePower(listener: CuePowerListener): (() => void) | null {
	if (!hasPowerSource()) return null;
	// One entry per call, also when the same function watches twice.
	const entry: CuePowerListener = (change) => listener(change);
	listeners.add(entry);
	if (!watching) {
		onBattery = isOnBattery();
		changing = null;
		unreported = null;
		lastLookAt = Date.now();
		watching = new AbortController();
		void watch(watching.signal);
	}
	return () => {
		if (!listeners.delete(entry) || listeners.size > 0) return;
		watching?.abort();
		watching = null;
		if (timer) clearTimeout(timer);
		timer = null;
	};
}
