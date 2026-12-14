import { useRef } from 'react';

/**
 * Shallowly memoizes a derived value keyed by an object of primitive or stable
 * dependencies, returning the previous result reference whenever every own
 * property of `deps` is `Object.is`-equal to the previous render.
 */
export function useShallowObjectMemo<D extends object, R>(deps: D, compute: (deps: D) => R): R {
	const cacheRef = useRef<{ deps: D; value: R } | null>(null);
	const prev = cacheRef.current;
	if (prev) {
		const nextKeys = Object.keys(deps) as Array<keyof D>;
		const prevKeys = Object.keys(prev.deps) as Array<keyof D>;
		if (
			nextKeys.length === prevKeys.length &&
			nextKeys.every((key) => Object.is(prev.deps[key], deps[key]))
		) {
			return prev.value;
		}
	}
	const value = compute(deps);
	cacheRef.current = { deps, value };
	return value;
}
