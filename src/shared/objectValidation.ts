import { isFiniteNumber, isRecord } from './typeGuards';

export type OptionalFieldKind = 'string' | 'number' | 'boolean' | 'record' | 'stringOrRecord';

export type OptionalFieldValidator<T = unknown> =
	| OptionalFieldKind
	| ((value: unknown) => T | undefined);

function parseOptionalField(value: unknown, validator: OptionalFieldValidator): unknown {
	if (typeof validator === 'function') return validator(value);
	switch (validator) {
		case 'string':
			return typeof value === 'string' ? value : undefined;
		case 'number':
			return isFiniteNumber(value) ? value : undefined;
		case 'boolean':
			return typeof value === 'boolean' ? value : undefined;
		case 'record':
			return isRecord(value) ? { ...value } : undefined;
		case 'stringOrRecord':
			return typeof value === 'string' ? value : isRecord(value) ? { ...value } : undefined;
	}
}

/**
 * Validate and extract optional fields from an untrusted record according to a
 * declarative field spec.
 *
 * When `strict` is true, any present (`!== undefined`) field that fails its
 * validator causes the entire read to return `null`. When `strict` is false,
 * invalid optional fields are omitted.
 */
export function readOptionalFields<T extends object>(
	raw: Record<string, unknown>,
	spec: Partial<Record<keyof T, OptionalFieldValidator>>,
	strict: boolean
): Partial<T> | null {
	const out: Record<string, unknown> = {};
	for (const [key, validator] of Object.entries(spec) as Array<
		[string, OptionalFieldValidator | undefined]
	>) {
		if (!validator) continue;
		const value = raw[key];
		if (value === undefined) continue;
		const parsed = parseOptionalField(value, validator);
		if (parsed === undefined) {
			if (strict) return null;
			continue;
		}
		out[key] = parsed;
	}
	return out as Partial<T>;
}
