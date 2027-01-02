/**
 * Electron's `powerMonitor` with a second opinion from macOS itself.
 *
 * On macOS 27 `isOnBatteryPower()` is always false and `on-battery` / `on-ac`
 * never fire. Chromium reads the charge before it reports the power source, and
 * macOS 27 moved those keys (`AppleRawCurrentCapacity`, `AppleRawMaxCapacity`)
 * into a nested dictionary, so the whole reading comes back unknown. Electron
 * gives unknown as "not on battery". Chromium 156 (Electron 45) reads the new
 * place; Electron 42 to 44 do not.
 *
 * So "on battery" from Electron is believed, and "not on battery" is checked
 * with `pmset -g batt`. Nothing runs on a timer: a reading is taken only when
 * somebody asks. A recent one is answered from memory and renewed in the
 * background, which reports a change it finds like Electron would.
 */

import type { PowerSourceMonitorLike } from './power-source';
import { execFileNoThrow, execFileSyncNoThrow } from './utils/execFile';
import { logger } from './utils/logger';

const PMSET = '/usr/bin/pmset';
const PMSET_ARGS = ['-g', 'batt'];
const PMSET_TIMEOUT_MS = 2_000;

/** A reading younger than this is used as it is. */
const RENEW_AFTER_MS = 30_000;

/**
 * A reading older than this is not used: the computer may have slept since. The
 * caller waits for a new one (about 20 ms), because overdue work starts right
 * after a wake. Longer than the minute between two looks by `cue-power-monitor`,
 * so an awake computer renews in the background.
 */
const DISCARD_AFTER_MS = 90_000;

/** True on battery, false on mains, null when the output does not say. */
export function parsePmsetOnBattery(output: string): boolean | null {
	const source = /drawing from '([^']+)'/.exec(output)?.[1];
	return source === undefined ? null : source === 'Battery Power';
}

export function createMacPowerMonitor(electron: PowerSourceMonitorLike): PowerSourceMonitorLike {
	const listeners = new Map<string, Set<() => void>>();
	let onBattery = false;
	let readAt = Number.NEGATIVE_INFINITY;
	let renewing = false;
	let warned = false;

	function store(output: string): void {
		const reading = parsePmsetOnBattery(output);
		if (reading === null && !warned) {
			warned = true;
			logger.warn('pmset did not name the power source; using what Electron says', 'PowerSource');
		}
		onBattery = reading ?? false;
		readAt = Date.now();
	}

	async function renew(): Promise<void> {
		if (renewing) return;
		renewing = true;
		const replaces = readAt;
		const { stdout } = await execFileNoThrow(PMSET, PMSET_ARGS, undefined, {
			timeout: PMSET_TIMEOUT_MS,
		});
		renewing = false;
		// A newer reading was taken while this one ran, as after a sleep: that one counts.
		if (readAt !== replaces) return;
		const before = onBattery;
		store(stdout);
		if (onBattery === before) return;
		for (const listener of listeners.get(onBattery ? 'on-battery' : 'on-ac') ?? []) listener();
	}

	return {
		isOnBatteryPower() {
			if (electron.isOnBatteryPower()) return true;
			const age = Date.now() - readAt;
			if (age >= DISCARD_AFTER_MS) {
				store(execFileSyncNoThrow(PMSET, PMSET_ARGS, PMSET_TIMEOUT_MS));
			} else if (age >= RENEW_AFTER_MS) {
				void renew();
			}
			return onBattery;
		},

		on(event, listener) {
			const forEvent = listeners.get(event) ?? new Set();
			listeners.set(event, forEvent.add(listener));
			return electron.on(event, listener);
		},
	};
}
