/**
 * Stream a JSONL file one line at a time.
 *
 * Provider transcripts routinely reach hundreds of MB. Reading one with
 * `fs.readFile` + `split('\n')` holds the whole file as one string, a second
 * copy as the line array, and then every parsed record, all on the Electron
 * main thread. One read of a 207MB Claude transcript took the main heap past
 * 2.8GB, and four overlapping reads on a 1.2GB baseline aborted the process
 * with a V8 heap OOM (#1862). Streaming keeps one line alive at a time, so the
 * cost is bounded by the longest line rather than by the file.
 *
 * Blank lines are skipped, matching the `split('\n').filter((l) => l.trim())`
 * idiom this replaces. A missing or unreadable file rejects, as `readFile` did.
 * `splitFileLines` is the lossless form, for rewriting a file in place.
 *
 * A transcript a provider compressed (`<name>.jsonl.zst`: Codex compresses old
 * rollouts in place) is read through zstd, so every reader sees the same lines
 * it would have read before the compression. zstd is in Node from 22.15/23.8
 * (Electron 42 has it); a plain-Node host without it cannot read such a file,
 * so discovery asks {@link supportsZstdTranscripts} and leaves those files out.
 */

import fsp from 'fs/promises';
import readline from 'readline';
import zlib from 'zlib';
import { once } from 'events';
import type { Readable } from 'stream';

/** The suffix a provider gives a transcript it compressed with zstd. */
export const ZSTD_TRANSCRIPT_SUFFIX = '.jsonl.zst';

/** The suffix of a plain JSONL transcript. */
export const JSONL_TRANSCRIPT_SUFFIX = '.jsonl';

/** zstd in this runtime, or null when it has none (an older plain-Node host). */
function zstd(): {
	createZstdDecompress: () => NodeJS.ReadWriteStream;
	zstdDecompress: (buffer: Buffer, callback: (error: Error | null, result: Buffer) => void) => void;
} | null {
	const lib = zlib as unknown as Record<string, unknown>;
	return typeof lib.createZstdDecompress === 'function' && typeof lib.zstdDecompress === 'function'
		? (lib as unknown as ReturnType<typeof zstd>)
		: null;
}

/** Whether this runtime can read a `.jsonl.zst` transcript. */
export function supportsZstdTranscripts(): boolean {
	return zstd() !== null;
}

/** Whether a path names a zstd-compressed transcript. */
export function isZstdTranscript(filePath: string): boolean {
	return filePath.endsWith(ZSTD_TRANSCRIPT_SUFFIX);
}

/**
 * The name of a transcript file without its transcript suffix (`.jsonl` or
 * `.jsonl.zst`), or null when the name is not a transcript this runtime can
 * read. A rollout keeps ONE stem across its compression, so a cache keyed on
 * the stem keeps one entry for it, never two.
 */
export function transcriptFileStem(fileName: string): string | null {
	if (fileName.endsWith(ZSTD_TRANSCRIPT_SUFFIX)) {
		return supportsZstdTranscripts() ? fileName.slice(0, -ZSTD_TRANSCRIPT_SUFFIX.length) : null;
	}
	if (fileName.endsWith(JSONL_TRANSCRIPT_SUFFIX)) {
		return fileName.slice(0, -JSONL_TRANSCRIPT_SUFFIX.length);
	}
	return null;
}

/**
 * The transcript files of one folder listing, one per stem: while a provider
 * compresses a rollout both forms can exist for a moment, and the plain one
 * (the one still being written) wins.
 */
export function uniqueTranscriptFiles(fileNames: readonly string[]): string[] {
	const byStem = new Map<string, string>();
	for (const name of fileNames) {
		const stem = transcriptFileStem(name);
		if (stem === null) continue;
		const existing = byStem.get(stem);
		if (!existing || existing.endsWith(ZSTD_TRANSCRIPT_SUFFIX)) byStem.set(stem, name);
	}
	return [...byStem.values()];
}

/**
 * Whole-file read of a transcript's JSONL bytes, decompressing a `.jsonl.zst` one. Pass `readFile`
 * for a file on another computer.
 */
export async function readTranscriptBytes(
	filePath: string,
	readFile: (filePath: string) => Promise<Buffer> = (file) => fsp.readFile(file)
): Promise<Buffer> {
	if (!isZstdTranscript(filePath)) return readFile(filePath);
	const lib = zstd();
	if (!lib) throw zstdUnavailableError(filePath);
	const compressed = await readFile(filePath);
	return new Promise((resolve, reject) => {
		lib.zstdDecompress(compressed, (error, result) => (error ? reject(error) : resolve(result)));
	});
}

/** Whole-file read of a transcript as text, decompressing a `.jsonl.zst` one. */
export async function readTranscriptText(filePath: string): Promise<string> {
	return (await readTranscriptBytes(filePath)).toString('utf8');
}

/** The error a read of a compressed transcript raises where zstd is missing. */
function zstdUnavailableError(filePath: string): NodeJS.ErrnoException {
	const error: NodeJS.ErrnoException = new Error(
		`Cannot read ${filePath}: this runtime has no zstd decompression`
	);
	error.code = 'ERR_ZSTD_UNAVAILABLE';
	return error;
}

/**
 * The non-blank lines of a file, in order. The file handle is closed before
 * the generator finishes, including when the consumer stops early or throws:
 * on Windows an open handle blocks the delete or rename a caller may do next.
 */
async function* jsonlLines(filePath: string): AsyncGenerator<string> {
	const compressed = isZstdTranscript(filePath);
	const lib = compressed ? zstd() : null;
	if (compressed && !lib) throw zstdUnavailableError(filePath);
	// Open first so a missing file rejects here, before any stream exists.
	const handle = await fsp.open(filePath, 'r');
	const raw = handle.createReadStream(lib ? {} : { encoding: 'utf8' });
	let decoded: Readable = raw;
	if (lib) {
		const inflate = lib.createZstdDecompress() as unknown as Readable & NodeJS.WritableStream;
		// A read error on the file must end the line loop, not hang it.
		raw.on('error', (error) => inflate.destroy(error));
		decoded = raw.pipe(inflate);
		decoded.setEncoding('utf8');
	}
	const lines = readline.createInterface({ input: decoded, crlfDelay: Infinity });
	// readline does not forward a stream error: surface it through the loop.
	let streamError: unknown;
	decoded.on('error', (error) => {
		streamError = error;
		lines.close();
	});
	try {
		for await (const line of lines) {
			if (line.trim()) yield line;
		}
		if (streamError) throw streamError;
	} finally {
		lines.close();
		if (decoded !== raw) decoded.destroy();
		await closeReadStream(raw);
	}
}

/**
 * autoClose: destroying the stream also closes the file handle, but destroy()
 * only starts the close, so wait for it to finish. A failure here must not
 * replace the error that brought the caller here.
 */
async function closeReadStream(input: ReturnType<fsp.FileHandle['createReadStream']>) {
	if (input.closed) return;
	const closed = once(input, 'close').catch(() => undefined);
	input.destroy();
	await closed;
}

/**
 * Every `\n`-separated segment of a file, exactly as `content.split('\n')`
 * returns them: blank lines, a trailing `\r`, and the final segment after the
 * last newline (`''` when the file ends in one) are all kept, so joining the
 * segments with `\n` rebuilds the file byte for byte. For a rewrite that must
 * leave the lines it does not touch unchanged; a reader wants
 * `forEachJsonlLine` instead.
 *
 * A line that spans many read chunks is collected as pieces and joined once,
 * so a multi-MB line costs its own size, not its size times the chunk count.
 */
export async function* splitFileLines(filePath: string): AsyncGenerator<string> {
	const handle = await fsp.open(filePath, 'r');
	const input = handle.createReadStream({ encoding: 'utf8' });
	try {
		let pending: string[] = [];
		for await (const chunk of input as AsyncIterable<string>) {
			let start = 0;
			let newline = chunk.indexOf('\n');
			while (newline !== -1) {
				pending.push(chunk.slice(start, newline));
				yield pending.join('');
				pending = [];
				start = newline + 1;
				newline = chunk.indexOf('\n', start);
			}
			if (start < chunk.length) pending.push(chunk.slice(start));
		}
		yield pending.join('');
	} finally {
		await closeReadStream(input);
	}
}

export async function forEachJsonlLine(
	filePath: string,
	onLine: (line: string) => void
): Promise<void> {
	for await (const line of jsonlLines(filePath)) onLine(line);
}

/**
 * The first non-blank line of a file, or null when it has none. Reads only as
 * far as that line, so finding a transcript by its header does not load the
 * whole transcript. With `maxBytes`, a first line past the bound is also null;
 * `onOverLimit` is called then, so a caller can tell it from an empty file.
 */
export async function readFirstJsonlLine(
	filePath: string,
	options: { maxBytes?: number; onOverLimit?: () => void } = {}
): Promise<string | null> {
	if (options.maxBytes !== undefined && !isZstdTranscript(filePath)) {
		return readFirstLineWithin(filePath, options.maxBytes, options.onOverLimit);
	}
	// A compressed file has no byte span to read raw: stream it, and keep the
	// same bound on the decompressed first line.
	if (options.maxBytes !== undefined) {
		for await (const line of jsonlLines(filePath)) {
			if (Buffer.byteLength(line, 'utf8') <= options.maxBytes) return line;
			options.onOverLimit?.();
			return null;
		}
		return null;
	}
	for await (const line of jsonlLines(filePath)) return line;
	return null;
}

/**
 * The first non-blank line that ends within the first `maxBytes` of a file, or null when none
 * does. A file with no newline in that span (one huge header line) is never read further.
 * `onOverLimit` is called when the file goes on past the span, so its first line may lie beyond.
 */
async function readFirstLineWithin(
	filePath: string,
	maxBytes: number,
	onOverLimit?: () => void
): Promise<string | null> {
	const handle = await fsp.open(filePath, 'r');
	try {
		const buffer = Buffer.alloc(Math.max(0, Math.floor(maxBytes)));
		let filled = 0;
		while (filled < buffer.length) {
			const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
			if (bytesRead === 0) break;
			filled += bytesRead;
		}
		const text = buffer.subarray(0, filled);
		const atEnd = filled < buffer.length;
		let start = 0;
		while (start < text.length) {
			const newline = text.indexOf(0x0a, start);
			// The last line counts only when the whole file fit: else it may go on past the span.
			if (newline === -1 && !atEnd) break;
			const end = newline === -1 ? text.length : newline;
			const line = text.subarray(start, end).toString('utf8').replace(/\r$/, '');
			if (line.trim()) return line;
			start = end + 1;
		}
		if (!atEnd) onOverLimit?.();
		return null;
	} finally {
		await handle.close();
	}
}
