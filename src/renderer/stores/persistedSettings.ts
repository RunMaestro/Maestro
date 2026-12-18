/**
 * Typed descriptor and generator for persisted settings in settingsStore and its
 * domain slices.
 *
 * Eliminates repetitive `setFoo: (value) => { set({ foo: value }); window.maestro.settings.set('foo', value); }`
 * and `if (allSettings['foo'] !== undefined) patch.foo = ...` boilerplate while
 * preserving exact types, persistence keys, sanitizers, and hydration guards.
 */

const PERSISTED_SETTING_BRAND = Symbol('PersistedSettingSpec');

export interface PersistedSettingOptions<T> {
	/** Persisted electron-store key; defaults to the state field name. */
	key?: string;
	/** Transform/clamp applied in the setter before updating state and persisting. */
	sanitize?: (value: T) => T;
	/** Optional gate deciding whether to persist after updating state. Defaults to always persist. */
	shouldPersist?: (value: T) => boolean;
	/**
	 * Write the value somewhere other than the shared settings store (a side
	 * panel width a web-desktop client keeps per device). Defaults to
	 * `window.maestro.settings.set(key, value)`.
	 */
	persist?: (value: T) => void;
	/**
	 * Parse/validate a loaded value from `allSettings[key]`.
	 * Return `undefined` to ignore an invalid stored value and keep the current/default value.
	 */
	hydrate?: (raw: unknown) => T | undefined;
	/** When true, `hydrate` runs even when `allSettings[key]` is undefined. */
	hydrateWhenMissing?: boolean;
}

export interface PersistedSettingSpec<T> extends PersistedSettingOptions<T> {
	readonly [PERSISTED_SETTING_BRAND]: true;
	readonly default: T;
}

export function persistedSetting<T>(
	defaultValue: T,
	options?: PersistedSettingOptions<T>
): PersistedSettingSpec<T> {
	return {
		[PERSISTED_SETTING_BRAND]: true,
		default: defaultValue,
		...options,
	};
}

function isPersistedSettingSpec(value: unknown): value is PersistedSettingSpec<unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		PERSISTED_SETTING_BRAND in value &&
		(value as Record<symbol, unknown>)[PERSISTED_SETTING_BRAND] === true
	);
}

export type PersistedState<S extends Record<string, unknown>> = {
	[K in keyof S]: S[K] extends PersistedSettingSpec<infer T> ? T : S[K];
};

export type PersistedActions<S extends Record<string, unknown>> = {
	[K in keyof S & string as `set${Capitalize<K>}`]: (
		value: S[K] extends PersistedSettingSpec<infer T> ? T : S[K]
	) => void;
};

export type PersistedSlice<S extends Record<string, unknown>> = PersistedState<S> &
	PersistedActions<S>;

// ============================================================================
// Reusable Hydration Helpers
// ============================================================================

export const asBoolean = (raw: unknown): boolean | undefined =>
	typeof raw === 'boolean' ? raw : undefined;

export const toBoolean = (raw: unknown): boolean => Boolean(raw);

export const isTrue = (raw: unknown): boolean => raw === true;

export function asArray<T>(raw: unknown): T[] | undefined {
	return Array.isArray(raw) ? (raw as T[]) : undefined;
}

export function asTrimmedStringArray(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	return raw
		.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
		.map((v) => v.trim());
}

export function asEnum<T extends string>(allowed: readonly T[]): (raw: unknown) => T | undefined {
	return (raw) => (typeof raw === 'string' && allowed.includes(raw as T) ? (raw as T) : undefined);
}

export function asFiniteNumber(
	transform: (value: number) => number
): (raw: unknown) => number | undefined {
	return (raw) => (typeof raw === 'number' && Number.isFinite(raw) ? transform(raw) : undefined);
}

export function asNumberInRange(min: number, max: number): (raw: unknown) => number | undefined {
	return (raw) => (typeof raw === 'number' && raw >= min && raw <= max ? raw : undefined);
}

export function mergeDefaults<T extends object>(defaults: T): (raw: unknown) => T {
	return (raw) => ({ ...defaults, ...(raw as Partial<T>) });
}

// ============================================================================
// Generator
// ============================================================================

function capitalize(field: string): string {
	return field.charAt(0).toUpperCase() + field.slice(1);
}

export interface PersistedSettingsGroup<S extends Record<string, unknown>> {
	readonly specs: S;
	buildState: () => PersistedState<S>;
	buildActions: (set: (partial: Partial<PersistedState<S>>) => void) => PersistedActions<S>;
	buildSlice: (set: (partial: Partial<PersistedState<S>>) => void) => PersistedSlice<S>;
	hydrate: (allSettings: Record<string, unknown>, patch: Partial<PersistedState<S>>) => void;
}

export function createPersistedSettings<S extends Record<string, unknown>>(
	specs: S
): PersistedSettingsGroup<S> {
	const entries = Object.entries(specs).map(([field, rawSpec]) => {
		const spec = isPersistedSettingSpec(rawSpec) ? rawSpec : null;
		return {
			field,
			setterName: `set${capitalize(field)}`,
			storageKey: spec?.key ?? field,
			defaultValue: spec ? spec.default : rawSpec,
			spec,
		};
	});

	const buildState = (): PersistedState<S> => {
		const state: Record<string, unknown> = {};
		for (const entry of entries) {
			state[entry.field] = entry.defaultValue;
		}
		return state as PersistedState<S>;
	};

	const buildActions = (
		set: (partial: Partial<PersistedState<S>>) => void
	): PersistedActions<S> => {
		const actions: Record<string, (value: unknown) => void> = {};
		for (const entry of entries) {
			const { field, setterName, storageKey, spec } = entry;
			actions[setterName] = (value: unknown) => {
				const next = spec?.sanitize ? spec.sanitize(value) : value;
				set({ [field]: next } as Partial<PersistedState<S>>);
				if (!spec?.shouldPersist || spec.shouldPersist(next)) {
					if (spec?.persist) spec.persist(next);
					else window.maestro.settings.set(storageKey, next);
				}
			};
		}
		return actions as PersistedActions<S>;
	};

	const buildSlice = (set: (partial: Partial<PersistedState<S>>) => void): PersistedSlice<S> => ({
		...buildState(),
		...buildActions(set),
	});

	const hydrate = (
		allSettings: Record<string, unknown>,
		patch: Partial<PersistedState<S>>
	): void => {
		const target = patch as Record<string, unknown>;
		for (const entry of entries) {
			const raw = allSettings[entry.storageKey];
			if (raw === undefined && !entry.spec?.hydrateWhenMissing) continue;
			if (entry.spec?.hydrate) {
				const parsed = entry.spec.hydrate(raw);
				if (parsed !== undefined) {
					target[entry.field] = parsed;
				}
			} else {
				target[entry.field] = raw;
			}
		}
	};

	return {
		specs,
		buildState,
		buildActions,
		buildSlice,
		hydrate,
	};
}
