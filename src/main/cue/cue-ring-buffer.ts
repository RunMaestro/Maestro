/**
 * Bounded UTF-8 ring buffer for live Cue process stdout/stderr capture.
 *
 * Keeps in-flight child process output bounded in RAM regardless of how much
 * data a chatty agent, shell command, or CLI child prints. When the stream
 * exceeds `maxBytes`, oldest bytes are dropped on a valid UTF-8 character
 * boundary and the rendered output is prefixed with `[truncated N bytes]\n`.
 *
 * Electron-free so desktop, standalone headless engine, and CLI share it.
 */

/** Per-stream hard memory cap for live stdout/stderr capture (512 KB UTF-8). */
export const CUE_LIVE_STREAM_MAX_BYTES = 512 * 1024;

/** Bounded raw parser fallback tail for CueRunStreamCapture (64 KB UTF-8). */
export const CUE_PARSER_FALLBACK_MAX_BYTES = 64 * 1024;

/** Maximum tail bytes returned per stream over `cue:getRunLiveOutput` IPC (64 KB UTF-8). */
export const CUE_LIVE_OUTPUT_IPC_MAX_BYTES = 64 * 1024;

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
 * Slice an arbitrary UTF-8 string to its last `maxBytes` UTF-8 bytes without
 * splitting multi-byte characters. Prepends `[truncated N bytes]\n` when bytes
 * were dropped.
 */
export function sliceLiveOutputTail(
	text: string,
	maxBytes: number = CUE_LIVE_OUTPUT_IPC_MAX_BYTES
): string {
	if (!text) return '';
	const buf = Buffer.from(text, 'utf8');
	if (buf.length <= maxBytes) return text;
	const { tail, dropped } = trimBufferHeadToUtf8Boundary(buf, maxBytes);
	return formatTruncatedOutput(dropped, tail.toString('utf8'));
}

export class BoundedRingBuffer {
	private chunks: Buffer[] = [];
	private headIndex = 0;
	private currentBytes = 0;
	private droppedBytes = 0;

	constructor(readonly maxBytes: number = CUE_LIVE_STREAM_MAX_BYTES) {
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
	 * Return at most the last `maxBytes` UTF-8 bytes of the stream. If either the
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
		return formatTruncatedOutput(this.droppedBytes + skippedInBuffer, body);
	}
}
