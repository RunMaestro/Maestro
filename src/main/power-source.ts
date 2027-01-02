/**
 * Whether this computer runs on battery or on mains power.
 *
 * One reader over Electron's `powerMonitor`, installed once at startup. The
 * battery hold on background model work (`local-models/battery-hold.ts`) and the
 * Maestro Pool (a machine on battery offers no inference) both ask here.
 *
 * A computer with no battery, and any process with no monitor installed (tests,
 * the CLI), reads as plugged in: nothing is held for a reason nobody can see.
 *
 * macOS and Windows report a change as it happens. Linux reports none, so a
 * reader there sees the change at its own next check. macOS 27 does not report
 * one either, nor the right state: `mac-power-monitor.ts` stands in for
 * Electron's monitor there.
 */

/** The slice of Electron's `powerMonitor` used here (structural, so no Electron import). */
export interface PowerSourceMonitorLike {
	isOnBatteryPower(): boolean;
	on(event: string, listener: () => void): unknown;
}

let monitor: PowerSourceMonitorLike | null = null;
const listeners = new Set<() => void>();

export function installPowerSource(source: PowerSourceMonitorLike): void {
	monitor = source;
	const notify = () => {
		for (const listener of listeners) listener();
	};
	source.on('on-ac', notify);
	source.on('on-battery', notify);
}

/**
 * Whether this process can tell battery from mains at all. A caller that would
 * act on "plugged in" asks first: without a monitor that is only a default.
 */
export function hasPowerSource(): boolean {
	return monitor !== null;
}

/** Read live, so a caller never acts on a state from before a sleep. */
export function isOnBattery(): boolean {
	return monitor?.isOnBatteryPower() ?? false;
}

/** Run `listener` when the power source changes. Read {@link isOnBattery} for the new state. */
export function onPowerSourceChange(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** How often a waiter looks for itself, for a platform that reports no change (Linux). */
const POWER_RECHECK_MS = 60_000;

/**
 * Resolve when the power source may have changed: on a reported change, after a
 * minute, or when `signal` fires. The caller reads the state again and decides.
 */
export function whenPowerMayHaveChanged(signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			release();
			signal?.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, POWER_RECHECK_MS);
		timer.unref?.();
		const release = onPowerSourceChange(done);
		signal?.addEventListener('abort', done, { once: true });
	});
}

/** Test seam: forget the monitor and every listener. */
export function resetPowerSourceForTests(): void {
	monitor = null;
	listeners.clear();
}
