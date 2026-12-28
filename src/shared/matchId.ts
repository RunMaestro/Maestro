/**
 * The item an id from outside names: the exact id, or the only one that starts
 * with it. `noun` names the kind of thing in the refusal ("pin", "subagent").
 */
export function matchId<T>(
	items: readonly T[],
	id: string,
	getId: (item: T) => string,
	noun: string
): { ok: true; item: T } | { ok: false; error: string } {
	const exact = items.find((item) => getId(item) === id);
	if (exact) return { ok: true, item: exact };
	const prefixed = items.filter((item) => getId(item).startsWith(id));
	if (prefixed.length === 1) return { ok: true, item: prefixed[0] };
	if (prefixed.length > 1) {
		return { ok: false, error: `"${id}" matches ${prefixed.length} ${noun}s; use more characters` };
	}
	return { ok: false, error: `No ${noun} matches "${id}"` };
}
