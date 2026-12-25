/**
 * Cue active-state module.
 *
 * Holds one boolean: whether the app window is visible. The renderer flips it
 * via `cue:setActive` IPC on visibility change.
 *
 * No trigger source is gated on it. Cue is unattended automation, and a file
 * change or poll skipped while the window is hidden is a lost trigger (#1164).
 * Use it only for work that can be redone in full once the window is back.
 *
 * The flag defaults to `true` so subsystems that haven't been wired through
 * the IPC bridge yet (e.g. CLI, tests, headless agents) keep their current
 * behavior.
 */

let cueActive = true;

/** Returns true when the Cue subsystem should be doing background work. */
export function isCueActive(): boolean {
	return cueActive;
}

/**
 * Flip the active flag. Called from the `cue:setActive` IPC handler in
 * response to renderer-side `visibilitychange` events.
 *
 * Setting it to `false` does NOT stop any in-flight work - scanners check
 * the flag at the start of each tick. This is intentional: stopping mid-tick
 * could leave partial state (open file handles, in-progress HTTP requests).
 */
export function setCueActive(active: boolean): void {
	cueActive = active;
}

/** Test-only - reset to the default. */
export function resetCueActiveForTests(): void {
	cueActive = true;
}
