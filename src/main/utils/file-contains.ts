import fsp from 'fs/promises';

const CHUNK_BYTES = 1024 * 1024;

/**
 * Whether a file holds any of these texts, by its raw bytes. Nothing is decoded and
 * one chunk is held at a time, so ruling a large file out costs its read alone.
 * Rejects when the file cannot be read.
 */
export async function fileContainsAny(
	filePath: string,
	texts: readonly string[]
): Promise<boolean> {
	const needles = texts.filter(Boolean).map((text) => Buffer.from(text, 'utf8'));
	if (needles.length === 0) return false;
	// Enough of each chunk is kept for a text that spans two of them.
	const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
	const buffer = Buffer.allocUnsafe(overlap + CHUNK_BYTES);
	const handle = await fsp.open(filePath, 'r');
	try {
		let kept = 0;
		for (;;) {
			const { bytesRead } = await handle.read(buffer, kept, CHUNK_BYTES, null);
			if (bytesRead === 0) return false;
			const filled = buffer.subarray(0, kept + bytesRead);
			if (needles.some((needle) => filled.includes(needle))) return true;
			kept = Math.min(overlap, filled.length);
			buffer.copyWithin(0, filled.length - kept, filled.length);
		}
	} finally {
		await handle.close();
	}
}
