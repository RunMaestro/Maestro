/**
 * Coerce an agent-authored leaf value to a safe React child. Specs are untrusted
 * JSON, so a field typed `string` may arrive as an object/array/number; rendering
 * that raw throws "Objects are not valid as a React child" and (bare-mounted)
 * blanks the whole app. Everything funnels through here at the render leaves.
 */
export function toText(value: unknown): string {
	if (value == null) return '';
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}
