/**
 * Bounded UTF-8 ring buffer for a live process's stdout/stderr.
 *
 * Keeps in-flight child process output bounded in RAM regardless of how much
 * data a chatty agent, shell command, or CLI child prints. When the stream
 * exceeds `maxBytes`, oldest bytes are dropped on a valid UTF-8 character
 * boundary and the rendered output is prefixed with `[truncated N bytes]\n`.
 * A tail view for a live read also starts at a line: the cut nearly always lands
 * inside one, and half of a JSON record is noise to a person and to a parser.
 *
 * Electron-free: the desktop, the standalone Cue engine, a headless host, and the CLI share it.
 */

/** Per-stream hard memory cap for live stdout/stderr capture (512 KB UTF-8). */
export const LIVE_STREAM_MAX_BYTES = 512 * 1024;

/** The most of one stream a live read of it returns (64 KB UTF-8). */
export const LIVE_OUTPUT_TAIL_MAX_BYTES = 64 * 1024;

/**
 * Trim the front of `buf` so at most `maxBytes` remain, advancing past any
 * UTF-8 continuation bytes (`10xxxxxx`) so multi-byte characters are never cut
 * in half.
 */
function trimBufferHeadToUtf8Boundary(
	buf: Buffer,
	maxBytes: number
): { tail: Buffer; dropped: number } {
	if (maxBytes <= 0) {
		return { tail: Buffer.alloc(0), dropped: buf.length };
	}
	if (buf.length <= maxBytes) {
		return { tail: buf, dropped: 0 };
	}
	let start = buf.length - maxBytes;
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
		start++;
	}
	return { tail: buf.subarray(start), dropped: start };
}

/**
 * Format the truncation banner consistently across buffer reads and IPC tail slices.
 */
function formatTruncatedOutput(droppedBytes: number, body: string): string {
	if (droppedBytes <= 0) return body;
	return `[truncated ${droppedBytes} bytes]\n${body}`;
}

/**
 * {@link formatTruncatedOutput} for a live tail: also drops the cut line at the
 * front, and counts it. Kept whole when that line is all there is, so a stream
 * with no line breaks still shows its end.
 */
function formatTruncatedTail(droppedBytes: number, body: string): string {
	const lineEnd = droppedBytes > 0 ? body.indexOf('\n') : -1;
	if (lineEnd === -1 || lineEnd === body.length - 1) {
		return formatTruncatedOutput(droppedBytes, body);
	}
	const cutLine = body.slice(0, lineEnd + 1);
	return formatTruncatedOutput(
		droppedBytes + Buffer.byteLength(cutLine, 'utf8'),
		body.slice(lineEnd + 1)
	);
}

/** The banner {@link formatTruncatedOutput} writes. */
const TRUNCATION_BANNER = /^\[truncated (\d+) bytes\]\n/;

/**
 * Slice an arbitrary UTF-8 string to its last `maxBytes` UTF-8 bytes, starting
 * at a line. Prepends `[truncated N bytes]\n` when bytes were dropped.
 *
 * Text that is already such a tail keeps its banner and its count: a live read
 * passes several layers that each hold the cap, and slicing the banner off
 * reported a truncation of 21 bytes, the length of the banner.
 */
export function sliceLiveOutputTail(
	text: string,
	maxBytes: number = LIVE_OUTPUT_TAIL_MAX_BYTES
): string {
	if (!text) return '';
	const banner = TRUNCATION_BANNER.exec(text);
	const buf = Buffer.from(banner ? text.slice(banner[0].length) : text, 'utf8');
	if (buf.length <= maxBytes) return text;
	const { tail, dropped } = trimBufferHeadToUtf8Boundary(buf, maxBytes);
	return formatTruncatedTail(dropped + Number(banner?.[1] ?? 0), tail.toString('utf8'));
}

export class BoundedRingBuffer {
	private chunks: Buffer[] = [];
	private headIndex = 0;
	private currentBytes = 0;
	private droppedBytes = 0;

	constructor(readonly maxBytes: number = LIVE_STREAM_MAX_BYTES) {
		if (!Number.isInteger(maxBytes) || maxBytes < 0) {
			throw new RangeError(`BoundedRingBuffer maxBytes must be a non-negative integer`);
		}
	}

	/** Current retained UTF-8 byte length (excluding truncation banner). */
	get byteLength(): number {
		return this.currentBytes;
	}

	/** Total oldest bytes dropped so far due to exceeding `maxBytes`. */
	get truncatedBytes(): number {
		return this.droppedBytes;
	}

	/** Whether any bytes have been evicted from the front of the buffer. */
	get isTruncated(): boolean {
		return this.droppedBytes > 0;
	}

	/** True when no bytes have been appended yet. */
	get isEmpty(): boolean {
		return this.currentBytes === 0 && this.droppedBytes === 0;
	}

	/** Append a UTF-8 string chunk, evicting oldest bytes if the cap is exceeded. */
	append(text: string): void {
		if (!text) return;
		const chunk = Buffer.from(text, 'utf8');
		if (chunk.length === 0) return;

		if (this.maxBytes === 0) {
			this.droppedBytes += chunk.length;
			return;
		}

		if (chunk.length >= this.maxBytes) {
			this.droppedBytes += this.currentBytes;
			const { tail, dropped } = trimBufferHeadToUtf8Boundary(chunk, this.maxBytes);
			this.droppedBytes += dropped;
			// Copy tail into a fresh Buffer so a huge incoming chunk can be GC'd.
			this.chunks = tail.length > 0 ? [Buffer.from(tail)] : [];
			this.headIndex = 0;
			this.currentBytes = tail.length;
			return;
		}

		this.chunks.push(chunk);
		this.currentBytes += chunk.length;

		while (this.currentBytes > this.maxBytes && this.headIndex < this.chunks.length) {
			const first = this.chunks[this.headIndex];
			const excess = this.currentBytes - this.maxBytes;
			if (first.length <= excess) {
				this.currentBytes -= first.length;
				this.droppedBytes += first.length;
				this.headIndex++;
			} else {
				let cut = excess;
				while (cut < first.length && (first[cut] & 0xc0) === 0x80) {
					cut++;
				}
				if (cut >= first.length) {
					this.currentBytes -= first.length;
					this.droppedBytes += first.length;
					this.headIndex++;
				} else {
					this.chunks[this.headIndex] = Buffer.from(first.subarray(cut));
					this.currentBytes -= cut;
					this.droppedBytes += cut;
				}
			}
		}

		if (this.headIndex > 64 && this.headIndex * 2 >= this.chunks.length) {
			this.chunks = this.chunks.slice(this.headIndex);
			this.headIndex = 0;
		}
	}

	/** Return the retained content, prefixed with `[truncated N bytes]\n` if truncated. */
	toString(): string {
		if (this.currentBytes === 0 && this.droppedBytes === 0) return '';
		const active = this.headIndex === 0 ? this.chunks : this.chunks.slice(this.headIndex);
		const body =
			active.length === 0 ? '' : Buffer.concat(active, this.currentBytes).toString('utf8');
		return formatTruncatedOutput(this.droppedBytes, body);
	}

	/**
	 * Return at most the last `maxBytes` UTF-8 bytes of the stream, starting at a line. If either the
	 * ring buffer or this tail view dropped bytes, prepends `[truncated N bytes]\n`
	 * with the total dropped byte count.
	 */
	tail(maxBytes: number): string {
		if (this.currentBytes === 0 && this.droppedBytes === 0) return '';
		if (maxBytes <= 0) {
			return formatTruncatedOutput(this.droppedBytes + this.currentBytes, '');
		}
		if (this.currentBytes <= maxBytes) {
			return this.toString();
		}

		const selected: Buffer[] = [];
		let remaining = maxBytes;
		let keptBytes = 0;

		for (let i = this.chunks.length - 1; i >= this.headIndex && remaining > 0; i--) {
			const chunk = this.chunks[i];
			if (chunk.length <= remaining) {
				selected.push(chunk);
				keptBytes += chunk.length;
				remaining -= chunk.length;
			} else {
				const { tail } = trimBufferHeadToUtf8Boundary(chunk, remaining);
				if (tail.length > 0) {
					selected.push(tail);
					keptBytes += tail.length;
				}
				remaining = 0;
			}
		}

		selected.reverse();
		const skippedInBuffer = this.currentBytes - keptBytes;
		const body = selected.length === 0 ? '' : Buffer.concat(selected, keptBytes).toString('utf8');
		return formatTruncatedTail(this.droppedBytes + skippedInBuffer, body);
	}
}
