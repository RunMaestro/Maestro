import { resolveStoredAiTabId } from './storage';

/**
 * An option that names an AI tab of `sessionId` (`browser-pick --ai-tab`,
 * `file-review send --tab`), by exact id or unique prefix among its stored
 * tabs. A tab the store does not know yet (opened a moment ago) goes through as
 * typed; the desktop checks it against the live tabs and says so when there is
 * no such tab. Throws on an ambiguous prefix.
 */
export function resolveAiTabOption(
	sessionId: string,
	aiTab: string | undefined
): string | undefined {
	const ref = aiTab?.trim();
	if (!ref) return undefined;
	return resolveStoredAiTabId(sessionId, ref) ?? ref;
}
