/** Protobuf bytes for tests of readers that address fields by number (`src/shared/protobufWire.ts`). */

export function varint(value: number): number[] {
	const out: number[] = [];
	while (value > 0x7f) {
		out.push((value & 0x7f) | 0x80);
		value = Math.floor(value / 128);
	}
	out.push(value);
	return out;
}
export const bytes = (...parts: number[][]) => new Uint8Array(parts.flat());
/** A length-delimited field: text, or a nested message from {@link bytes}. */
export function field(n: number, body: Uint8Array | string): number[] {
	const b = typeof body === 'string' ? Array.from(new TextEncoder().encode(body)) : [...body];
	return [...varint(n * 8 + 2), ...varint(b.length), ...b];
}
export const num = (n: number, value: number) => [...varint(n * 8), ...varint(value)];
