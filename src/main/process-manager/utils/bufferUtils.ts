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

/**
 * Bounded O(1)-amortized tail buffer for streaming process output.
 *
 * Replaces repeated `appendToBuffer(buf, line)` string concatenation and slicing
 * (which copied up to 100 KB on every line once full) while keeping retained
 * chunks strictly bounded by `maxSize` so materializing `toString()` at exit
 * never exceeds the byte budget or V8 string length limits.
 */
export class RingStringBuffer {
	private chunks: string[] = [];
	private head = 0;
	private totalLength = 0;
	private cachedString: string | null = '';

	constructor(private readonly maxSize: number = MAX_BUFFER_SIZE) {}

	append(data: string): void {
		if (!data || this.maxSize <= 0) return;
		this.cachedString = null;

		if (data.length >= this.maxSize) {
			const tail = data.length === this.maxSize ? data : data.slice(-this.maxSize);
			this.chunks = [tail];
			this.head = 0;
			this.totalLength = tail.length;
			return;
		}

		this.chunks.push(data);
		this.totalLength += data.length;
		this.trimOldEntries();
	}

	private trimOldEntries(): void {
		while (this.head < this.chunks.length) {
			const oldest = this.chunks[this.head];
			if (this.totalLength - oldest.length >= this.maxSize) {
				this.totalLength -= oldest.length;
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
		return Math.min(this.totalLength, this.maxSize);
	}

	toString(): string {
		if (this.cachedString !== null) return this.cachedString;
		if (this.head >= this.chunks.length) {
			this.cachedString = '';
			return '';
		}

		let result = this.head === 0 ? this.chunks.join('') : this.chunks.slice(this.head).join('');
		if (result.length > this.maxSize) {
			result = result.slice(-this.maxSize);
		}

		this.chunks = result ? [result] : [];
		this.head = 0;
		this.totalLength = result.length;
		this.cachedString = result;
		return result;
	}

	reset(value: string = ''): void {
		const trimmed = value.length > this.maxSize ? value.slice(-this.maxSize) : value;
		this.chunks = trimmed ? [trimmed] : [];
		this.head = 0;
		this.totalLength = trimmed.length;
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
 * Serialize a pre-parsed JSON event once and append it to a managed process's
 * strictly byte-bounded stdout ring buffer. Returns the serialized JSON string
 * (without trailing newline) when serialization succeeds.
 */
export function appendManagedStdoutJson(
	managedProcess: ManagedProcess,
	value: unknown,
	maxSize: number = MAX_BUFFER_SIZE
): string | undefined {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value);
	} catch {
		// Ignore non-serializable diagnostic payloads
		return undefined;
	}
	if (serialized === undefined) return undefined;

	const ring = ensureStdoutRingBuffer(managedProcess, maxSize);
	if (maxSize > 0) {
		if (serialized.length >= maxSize) {
			ring.append(maxSize > 1 ? serialized.slice(-(maxSize - 1)) + '\n' : '\n');
		} else {
			ring.append(serialized + '\n');
		}
	}
	return serialized;
}
