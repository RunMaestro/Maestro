/**
 * Keyboard Mastery progress (`keyboardMasteryStats`) only ever grows.
 *
 * The used-shortcut list is a lifetime record: once a shortcut has been fired
 * it stays mastered. The level fields are high-water marks. Nothing in Maestro
 * lowers them on purpose.
 *
 * They were still lost, the same way `usageStats` peaks and `autoRunStats`
 * totals were lost (see `src/shared/usagePeaks.ts` and
 * `src/shared/autoRunStatsMerge.ts`): `recordShortcutUsage` does a
 * read-modify-write of the WHOLE object from the renderer's in-memory copy. A
 * renderer whose copy is still the empty default - one still hydrating, a
 * second window, a web-desktop client - turns its first shortcut press into
 * `{ usedShortcuts: ['renameTab'], currentLevel: 0 }` and persists it over the
 * real record. Observed: 113 mastered shortcuts (Virtuoso) replaced by one, and
 * the user started over at Beginner.
 *
 * So the merge belongs at the persistence layer, against what is on disk:
 * `settings:set` runs `mergeKeyboardMasteryStats` for the `keyboardMasteryStats`
 * key, and no caller, in whatever state, can drop a shortcut or a level.
 *
 * Import-free so the main process and the renderer share it.
 */

/** Structurally identical to `KeyboardMasteryStats` in renderer types. */
export interface MergeableKeyboardMasteryStats {
	usedShortcuts: string[];
	currentLevel: number;
	lastLevelUpTimestamp: number;
	lastAcknowledgedLevel: number;
}

/** A stored or incoming counter as a usable non-negative number. */
function toCount(value: unknown): number {
	const n = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(n) || n < 0) return 0;
	return n;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Union of both lists: stored order first, then ids only the incoming one has. */
function mergeUsedShortcuts(stored: unknown, incoming: unknown): string[] {
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const list of [stored, incoming]) {
		if (!Array.isArray(list)) continue;
		for (const id of list) {
			if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue;
			seen.add(id);
			merged.push(id);
		}
	}
	return merged;
}

/**
 * Merge an incoming `keyboardMasteryStats` write into the stored one. Never
 * drops a used shortcut and never lowers a level. A stored value that is
 * missing or malformed (a fresh install) lets the incoming one through.
 */
export function mergeKeyboardMasteryStats(
	stored: unknown,
	incoming: unknown
): MergeableKeyboardMasteryStats {
	const a = isRecord(stored) ? stored : {};
	const b = isRecord(incoming) ? incoming : {};

	// The level-up time belongs to the level it records; take the pair from the
	// winner so a stale writer cannot stamp today's date on an old level.
	const storedLevel = toCount(a.currentLevel);
	const incomingLevel = toCount(b.currentLevel);
	const levelFromIncoming = incomingLevel > storedLevel;

	return {
		usedShortcuts: mergeUsedShortcuts(a.usedShortcuts, b.usedShortcuts),
		currentLevel: Math.max(storedLevel, incomingLevel),
		lastLevelUpTimestamp: toCount(
			levelFromIncoming
				? b.lastLevelUpTimestamp
				: (a.lastLevelUpTimestamp ?? b.lastLevelUpTimestamp)
		),
		lastAcknowledgedLevel: Math.max(
			toCount(a.lastAcknowledgedLevel),
			toCount(b.lastAcknowledgedLevel)
		),
	};
}
