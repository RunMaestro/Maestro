// When the Maestro desktop app started, as a wall-clock timestamp (ms).
//
// The main process lives exactly as long as the app, so its own uptime is the
// app's uptime. Derived from `process.uptime()` rather than captured at module
// load, so the answer is right no matter when this module is first imported.
// Format it with `describeAppUptime()` in src/shared/appUptime.ts.

let cachedStartedAt: number | null = null;

export function getAppStartedAt(): number {
	if (cachedStartedAt === null) {
		cachedStartedAt = Math.round(Date.now() - process.uptime() * 1000);
	}
	return cachedStartedAt;
}
