import { NEW_AI_TAB } from '../../shared/aiTabTarget';
import { resolveStoredAiTabId } from './storage';

/**
 * An option that names an AI tab of `sessionId` (`browser-pick --ai-tab`,
 * `diff-review send --tab`, `file-review send --tab`), by exact id or unique
 * prefix among its stored tabs. `new` goes through as it is: open a tab for it. A tab the store does not know yet (opened a moment ago) goes through as
 * typed; the desktop checks it against the live tabs and says so when there is
 * no such tab. Throws on an ambiguous prefix.
 */
export function resolveAiTabOption(
	sessionId: string,
	aiTab: string | undefined
): string | undefined {
	const ref = aiTab?.trim();
	if (!ref) return undefined;
	if (ref === NEW_AI_TAB) return ref;
	return resolveStoredAiTabId(sessionId, ref) ?? ref;
}
