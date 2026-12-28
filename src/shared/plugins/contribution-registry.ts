/**
 * Generalized contribution-registry substrate (pure, bundle-safe).
 *
 * ONE merge contract for every plugin-extensible surface (themes, prompts,
 * commands, docked panels, sidebar items, ...), generalizing the two seams that
 * already work end-to-end: the ThemeContribution merge and createAgentRegistry's
 * collision rule. The contract:
 *  - ids are namespaced `<pluginId>/<localId>` for plugin entries, bare for built-ins;
 *  - BUILT-IN ALWAYS WINS a collision (a plugin can never shadow or impersonate a
 *    first-party surface), and an earlier plugin wins over a later duplicate;
 *  - a dropped entry is recorded as an error, never thrown - one bad item never
 *    breaks the surface;
 *  - every entry carries non-suppressible provenance so the UI can always show
 *    where a surface came from (anti-impersonation).
 */

/** Anything mergeable carries a fully-qualified id. */
export interface RegistryEntry {
	id: string;
}

export type Provenance = { source: 'builtin' } | { source: 'plugin'; pluginId: string };

export interface RegisteredItem<T extends RegistryEntry> {
	item: T;
	provenance: Provenance;
}

/** One plugin's entries for a single surface. */
export interface PluginEntries<T extends RegistryEntry> {
	pluginId: string;
	items: readonly T[];
}

export interface MergeResult<T extends RegistryEntry> {
	/** Built-ins first (registration order), then surviving plugin entries. */
	items: RegisteredItem<T>[];
	/** Per-entry errors (collision with a built-in or another plugin). Never throws. */
	errors: string[];
}

export interface MergeContributionsOptions {
	/**
	 * Optional reserved ids (e.g. the 15 built-in Crew persona slugs) that plugin
	 * entries may NEVER claim or shadow, even if not currently present in `builtins`.
	 */
	reservedIds?: ReadonlySet<string>;
}

const FORBIDDEN_REGISTRY_IDS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Merge built-in entries with plugin-contributed entries under the shared
 * contract above. Pure and deterministic.
 */
export function mergeContributions<T extends RegistryEntry>(
	builtins: readonly T[],
	pluginEntries: readonly PluginEntries<T>[],
	options?: MergeContributionsOptions
): MergeResult<T> {
	const errors: string[] = [];
	const byId = new Map<string, RegisteredItem<T>>();
	const reserved = options?.reservedIds;

	for (const b of builtins) {
		byId.set(b.id, { item: b, provenance: { source: 'builtin' } });
	}

	for (const { pluginId, items } of pluginEntries) {
		for (const item of items) {
			const normalizedId = item.id.trim().toLowerCase();
			if (FORBIDDEN_REGISTRY_IDS.has(normalizedId)) {
				errors.push(
					`plugin "${pluginId}" entry "${item.id}" uses a forbidden prototype key and was dropped`
				);
				continue;
			}
			if (reserved && reserved.has(normalizedId)) {
				errors.push(
					`plugin "${pluginId}" entry "${item.id}" collides with a reserved built-in slug and was dropped`
				);
				continue;
			}
			const existing = byId.get(item.id);
			if (existing) {
				errors.push(
					existing.provenance.source === 'builtin'
						? `plugin "${pluginId}" entry "${item.id}" collides with a built-in and was dropped`
						: `plugin "${pluginId}" entry "${item.id}" duplicates another contribution and was dropped`
				);
				continue;
			}
			byId.set(item.id, { item, provenance: { source: 'plugin', pluginId } });
		}
	}

	return { items: [...byId.values()], errors };
}

/** Convenience: just the merged items (built-ins win), dropping provenance. */
export function mergedItems<T extends RegistryEntry>(
	builtins: readonly T[],
	pluginEntries: readonly PluginEntries<T>[],
	options?: MergeContributionsOptions
): T[] {
	return mergeContributions(builtins, pluginEntries, options).items.map((r) => r.item);
}
