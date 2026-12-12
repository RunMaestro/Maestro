/**
 * Shared runtime type-narrowing helpers for untrusted JSON, IPC, and wire payloads.
 *
 * `isRecord` checks `typeof value === 'object' && value !== null && !Array.isArray(value)`
 * (no prototype check, matching JSON/wire validation across shared modules). Callers that
 * specifically need `Object.prototype` / `null`-prototype checks should keep their own
 * prototype-aware guard.
 */

/** True when `value` is a non-null, non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Narrow `value` to a record, or `undefined` when it is not a non-null, non-array object. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}

/** True when `value` is a string with at least one character (does not trim). */
export function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0;
}

/** Return `value` when it is a non-empty string (does not trim), else `undefined`. */
export function nonEmptyString(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Return `value.trim()` when `value` is a string with non-whitespace content, else `undefined`. */
export function trimmedNonEmptyString(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** True when `value` is an array whose elements are all strings. */
export function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** True when `value` is a finite number (excludes `NaN`, `Infinity`, and `-Infinity`). */
export function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}
