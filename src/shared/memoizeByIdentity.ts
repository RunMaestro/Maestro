/**
 * Remember a value derived from one object, for as long as that object lives.
 *
 * For state that is replaced, never mutated (agents, tabs, transcripts): the
 * cached value stays right while the object is the same object, so a pass over
 * hundreds of them costs only what changed. Do not use it on an object that is
 * edited in place: the old value would be served.
 *
 * `inputsOf` names what else the value reads. The entry is recomputed when any
 * of them is a different value (`Object.is`), so list the fields, not the whole
 * owner, when the owner is replaced more often than those fields change.
 */
export function memoizeByIdentity<Key extends object, Args extends unknown[], Value>(
	compute: (key: Key, ...args: Args) => Value,
	inputsOf?: (...args: Args) => readonly unknown[]
): (key: Key, ...args: Args) => Value {
	const cache = new WeakMap<Key, { inputs: readonly unknown[]; value: Value }>();
	return (key, ...args) => {
		const inputs = inputsOf?.(...args) ?? [];
		const hit = cache.get(key);
		if (hit && hit.inputs.every((input, index) => Object.is(input, inputs[index]))) {
			return hit.value;
		}
		const value = compute(key, ...args);
		cache.set(key, { inputs, value });
		return value;
	};
}
