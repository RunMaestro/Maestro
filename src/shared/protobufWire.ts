/**
 * Read-only access to protobuf bytes whose schema is not published: fields are
 * addressed by number path (`[20, 1]`), and malformed input reads as "not there".
 */

/** One protobuf wire field: a varint value or a length-delimited byte range. */
export interface WireField {
	field: number;
	value?: number;
	bytes?: Uint8Array;
}

function readVarint(buf: Uint8Array, pos: number): [number, number] {
	let value = 0;
	let shift = 0;
	let p = pos;
	while (p < buf.length) {
		const byte = buf[p++];
		value += (byte & 0x7f) * 2 ** shift; // multiply: a 32-bit shift overflows
		if ((byte & 0x80) === 0) break;
		shift += 7;
		if (shift > 63) break;
	}
	return [value, p];
}

/** Walk one level of protobuf fields. Stops quietly on malformed input. */
export function* wireFields(buf: Uint8Array): Generator<WireField> {
	let p = 0;
	while (p < buf.length) {
		const [tag, afterTag] = readVarint(buf, p);
		if (afterTag <= p) return;
		p = afterTag;
		const field = Math.floor(tag / 8);
		const wire = tag & 7;
		if (wire === 0) {
			const [value, afterValue] = readVarint(buf, p);
			p = afterValue;
			yield { field, value };
		} else if (wire === 2) {
			const [length, afterLength] = readVarint(buf, p);
			if (afterLength + length > buf.length) return;
			yield { field, bytes: buf.subarray(afterLength, afterLength + length) };
			p = afterLength + length;
		} else if (wire === 1) {
			p += 8;
		} else if (wire === 5) {
			p += 4;
		} else {
			return; // groups or garbage: bail rather than misread
		}
	}
}

/** Every length-delimited value at a nested field path (the last hop may repeat). */
export function fieldsAt(buf: Uint8Array, fieldPath: number[]): Uint8Array[] {
	if (fieldPath.length === 0) return [buf];
	const [wanted, ...rest] = fieldPath;
	for (const entry of wireFields(buf)) {
		if (entry.field === wanted && entry.bytes) {
			// Only the LAST hop fans out: earlier hops are singular messages.
			if (rest.length > 0) return fieldsAt(entry.bytes, rest);
		}
	}
	if (rest.length > 0) return [];
	const out: Uint8Array[] = [];
	for (const entry of wireFields(buf)) {
		if (entry.field === wanted && entry.bytes) out.push(entry.bytes);
	}
	return out;
}

/** The bytes at a nested field path (`[20, 3]`), or undefined. */
export function fieldAt(buf: Uint8Array, fieldPath: number[]): Uint8Array | undefined {
	return fieldsAt(buf, fieldPath)[0];
}

/** The varint at a nested field path (`[5, 9, 2]`), or undefined. */
export function varintAt(buf: Uint8Array, fieldPath: number[]): number | undefined {
	const parent = fieldAt(buf, fieldPath.slice(0, -1));
	if (!parent) return undefined;
	const wanted = fieldPath[fieldPath.length - 1];
	for (const entry of wireFields(parent)) {
		if (entry.field === wanted && entry.value !== undefined) return entry.value;
	}
	return undefined;
}

export function utf8(bytes: Uint8Array | undefined): string {
	return bytes ? new TextDecoder('utf-8').decode(bytes) : '';
}
