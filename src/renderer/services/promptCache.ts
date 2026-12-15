/**
 * Centralized IPC prompt cache for the renderer process.
 *
 * Replaces duplicated module-local prompt caches and loader boilerplate across
 * services, hooks, and stores with a single keyed cache loaded via
 * `window.maestro.prompts.get(id)`.
 */

const cache = new Map<string, string>();

/**
 * Load one or more prompt IDs into the cache via IPC.
 * Already-cached IDs are skipped unless `force` is true.
 * Deduplicates duplicate IDs within the same call and caches every
 * successful response before propagating any failure so one broken prompt
 * does not leave unrelated features empty.
 */
export async function loadPromptIds(ids: readonly string[], force = false): Promise<void> {
	const uniqueIds = Array.from(new Set(ids));
	const toLoad = force ? uniqueIds : uniqueIds.filter((id) => !cache.has(id));
	if (toLoad.length === 0) return;

	const settled = await Promise.allSettled(toLoad.map((id) => window.maestro.prompts.get(id)));
	let firstError: unknown;
	settled.forEach((outcome, i) => {
		if (outcome.status === 'rejected') {
			firstError ??= outcome.reason;
			return;
		}
		const result = outcome.value;
		if (!result.success) {
			firstError ??= new Error(`Failed to load ${toLoad[i]} prompt: ${result.error}`);
			return;
		}
		cache.set(toLoad[i], result.content ?? '');
	});
	if (firstError !== undefined) {
		throw firstError;
	}
}

/**
 * Read a cached prompt synchronously, returning '' when not yet loaded.
 */
export function getPrompt(id: string): string {
	return cache.get(id) ?? '';
}

/**
 * Check whether a single prompt ID is currently cached.
 */
export function hasPrompt(id: string): boolean {
	return cache.has(id);
}

/**
 * Check whether every requested prompt ID is currently cached.
 */
export function arePromptsLoaded(ids: readonly string[]): boolean {
	return ids.every((id) => cache.has(id));
}

/**
 * Store a prompt value directly (used by flows that prefetch or migrate a
 * prompt before caching, such as settingsStore's legacy /commit migration).
 */
export function setPrompt(id: string, content: string): void {
	cache.set(id, content);
}

/**
 * Test-only: clear all cached prompts.
 */
export function _resetPromptCacheForTests(): void {
	cache.clear();
}
