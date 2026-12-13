import { MAX_BUFFER_SIZE } from '../constants';
import type { ManagedProcess } from '../types';

/**
 * Append to a buffer while enforcing max size limit.
 * If the buffer exceeds maxSize, keeps only the last maxSize bytes.
 */
export function appendToBuffer(
	buffer: string,
	data: string,
	maxSize: number = MAX_BUFFER_SIZE
): string {
	const combined = buffer + data;
	if (combined.length <= maxSize) {
		return combined;
	}
	return combined.slice(-maxSize);
}

type RingEntry = string | { readonly json: unknown };

const MAX_LAZY_JSON_ENTRIES = 128;

/**
 * Bounded O(1)-amortized tail buffer for streaming process output.
 *
 * Replaces repeated `appendToBuffer(buf, line)` string concatenation and slicing
 * (which copied up to 100 KB on every line once full). Supports both plain text
 * chunks and lazy JSON event objects that are only stringified if `toString()`
 * is actually requested (e.g., at process exit for error diagnostics).
 */
export class RingStringBuffer {
	private chunks: RingEntry[] = [];
	private head = 0;
	private totalStringLength = 0;
	private lazyJsonCount = 0;
	private cachedString: string | null = '';

	constructor(private readonly maxSize: number = MAX_BUFFER_SIZE) {}

	append(data: string): void {
		if (!data || this.maxSize <= 0) return;
		this.cachedString = null;

		if (data.length >= this.maxSize) {
			const tail = data.length === this.maxSize ? data : data.slice(-this.maxSize);
			this.chunks = [tail];
			this.head = 0;
			this.totalStringLength = tail.length;
			this.lazyJsonCount = 0;
			return;
		}

		this.chunks.push(data);
		this.totalStringLength += data.length;
		this.trimOldEntries();
	}

	appendLazyJson(value: unknown): void {
		if (this.maxSize <= 0) return;
		this.cachedString = null;
		this.chunks.push({ json: value });
		this.lazyJsonCount++;
		this.trimOldEntries();
	}

	private trimOldEntries(): void {
		while (this.head < this.chunks.length) {
			const oldest = this.chunks[this.head];
			if (typeof oldest === 'string') {
				if (
					this.totalStringLength - oldest.length >= this.maxSize ||
					this.lazyJsonCount > MAX_LAZY_JSON_ENTRIES
				) {
					this.totalStringLength -= oldest.length;
					this.chunks[this.head] = '';
					this.head++;
					continue;
				}
				break;
			}
			if (this.lazyJsonCount > MAX_LAZY_JSON_ENTRIES) {
				this.lazyJsonCount--;
				this.chunks[this.head] = '';
				this.head++;
				continue;
			}
			break;
		}

		if (this.head >= 64 && this.head * 2 >= this.chunks.length) {
			this.chunks = this.chunks.slice(this.head);
			this.head = 0;
		}
	}

	get length(): number {
		if (this.cachedString !== null) return this.cachedString.length;
		if (this.lazyJsonCount === 0) {
			return Math.min(this.totalStringLength, this.maxSize);
		}
		return this.toString().length;
	}

	toString(): string {
		if (this.cachedString !== null) return this.cachedString;
		if (this.head >= this.chunks.length) {
			this.cachedString = '';
			return '';
		}

		const parts: string[] = [];
		for (let i = this.head; i < this.chunks.length; i++) {
			const entry = this.chunks[i];
			if (typeof entry === 'string') {
				parts.push(entry);
			} else {
				try {
					parts.push(JSON.stringify(entry.json) + '\n');
				} catch {
					// Ignore non-serializable diagnostic payloads
				}
			}
		}

		let result = parts.join('');
		if (result.length > this.maxSize) {
			result = result.slice(-this.maxSize);
		}

		this.chunks = result ? [result] : [];
		this.head = 0;
		this.totalStringLength = result.length;
		this.lazyJsonCount = 0;
		this.cachedString = result;
		return result;
	}

	reset(value: string = ''): void {
		const trimmed = value.length > this.maxSize ? value.slice(-this.maxSize) : value;
		this.chunks = trimmed ? [trimmed] : [];
		this.head = 0;
		this.totalStringLength = trimmed.length;
		this.lazyJsonCount = 0;
		this.cachedString = trimmed;
	}

	clear(): void {
		this.reset('');
	}
}

function ensureStdoutRingBuffer(
	managedProcess: ManagedProcess,
	maxSize: number = MAX_BUFFER_SIZE
): RingStringBuffer {
	if (managedProcess.stdoutRingBuffer) {
		return managedProcess.stdoutRingBuffer;
	}

	const ring = new RingStringBuffer(maxSize);
	const existing = managedProcess.stdoutBuffer;
	if (existing) {
		ring.append(existing);
	}
	managedProcess.stdoutRingBuffer = ring;

	Object.defineProperty(managedProcess, 'stdoutBuffer', {
		get: () => ring.toString(),
		set: (value: string | undefined) => {
			ring.reset(value ?? '');
		},
		enumerable: true,
		configurable: true,
	});

	return ring;
}

/**
 * Append a text chunk to a managed process's bounded stdout ring buffer.
 * Materializes `managedProcess.stdoutBuffer` lazily on read.
 */
export function appendManagedStdout(
	managedProcess: ManagedProcess,
	data: string,
	maxSize: number = MAX_BUFFER_SIZE
): void {
	ensureStdoutRingBuffer(managedProcess, maxSize).append(data);
}

/**
 * Append a pre-parsed JSON event to a managed process's bounded stdout ring buffer,
 * deferring `JSON.stringify` until `managedProcess.stdoutBuffer` is actually read.
 */
export function appendManagedStdoutJson(
	managedProcess: ManagedProcess,
	value: unknown,
	maxSize: number = MAX_BUFFER_SIZE
): void {
	ensureStdoutRingBuffer(managedProcess, maxSize).appendLazyJson(value);
}
