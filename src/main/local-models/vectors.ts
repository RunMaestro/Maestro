/**
 * Vector arithmetic for embeddings.
 *
 * Its own leaf module (no imports) because two things need it and neither
 * should pull in the other: the embedding service normalizes what a model
 * produced, and the embedding store compares what was stored. The store must
 * not load ONNX Runtime wiring to compute a dot product.
 */

/** Scale a vector to unit length in place. A zero vector is returned unchanged. */
export function l2Normalize(vector: Float32Array): Float32Array {
	let sum = 0;
	for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i];
	const norm = Math.sqrt(sum);
	if (norm > 0) for (let i = 0; i < vector.length; i++) vector[i] /= norm;
	return vector;
}

/**
 * Dot product of two vectors of the same length. For unit vectors this IS the
 * cosine similarity, which is why every stored vector is normalized first.
 */
export function dotProduct(a: Float32Array, b: Float32Array): number {
	let sum = 0;
	for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
	return sum;
}

/** Vectors as one base64 string of little-endian float32, row after row, for the Maestro Pool. */
export function encodeVectors(vectors: readonly Float32Array[]): string {
	return Buffer.concat(
		vectors.map((vector) => Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength))
	).toString('base64');
}

/** Read {@link encodeVectors} back, or null unless it holds exactly `count` rows of `dimensions`. */
export function decodeVectors(
	encoded: string,
	dimensions: number,
	count: number
): Float32Array[] | null {
	const bytes = Buffer.from(encoded, 'base64');
	const rowBytes = dimensions * Float32Array.BYTES_PER_ELEMENT;
	if (bytes.byteLength !== rowBytes * count) return null;
	return Array.from({ length: count }, (_, row) => {
		// Copied: a Buffer from the shared pool need not sit on a four-byte boundary.
		const vector = new Float32Array(dimensions);
		new Uint8Array(vector.buffer).set(bytes.subarray(row * rowBytes, (row + 1) * rowBytes));
		return vector;
	});
}
