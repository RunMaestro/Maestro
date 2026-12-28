import { useCachedResource } from '../utils/useCachedResource';

/**
 * When the Maestro app started (ms since epoch), or `undefined` until the main
 * process answers. Cached app-wide, so the palette and the About modal share
 * one fetch. Format with `describeAppUptime()` in src/shared/appUptime.ts.
 */
export function useAppStartedAt(): number | undefined {
	return useCachedResource('app:startedAt', async () => window.maestro.app.getStartedAt()).data;
}
