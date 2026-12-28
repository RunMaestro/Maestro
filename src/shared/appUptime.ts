/**
 * How long the running Maestro desktop app has been up, described the same way
 * on every surface that shows it: the About modal, the command palette, and
 * `maestro-cli version` / `status`.
 *
 * The start time itself comes from the main process (`getAppStartedAt()` in
 * `src/main/utils/app-uptime.ts`), served to the renderer over
 * `app:getStartedAt` and to the CLI in the `get_app_info` reply. A renderer
 * must never use its own `performance.timeOrigin`: a reload or a second window
 * restarts that clock while the app keeps running.
 *
 * CLI-safe: no Electron, no DOM.
 */

import { formatDurationLong, formatTimestamp } from './formatters';

export interface AppUptime {
	/** Milliseconds since the app started, never negative. */
	uptimeMs: number;
	/** Two largest units: `"45s"`, `"2h 15m"`, `"6d 7h"`. */
	duration: string;
	/** Local start time: `"Dec 11, 9:02 AM"`. */
	since: string;
}

export function describeAppUptime(startedAt: number, now: number = Date.now()): AppUptime {
	const uptimeMs = Math.max(0, now - startedAt);
	return {
		uptimeMs,
		duration: formatDurationLong(uptimeMs),
		since: formatTimestamp(startedAt, 'datetime'),
	};
}
