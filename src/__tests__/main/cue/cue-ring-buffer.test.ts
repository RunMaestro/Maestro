/**
 * Unit tests for BoundedRingBuffer and sliceLiveOutputTail (F-07).
 *
 * Covers:
 * - Bounded memory ceiling under a 50 MB stdout flood
 * - Accurate `[truncated N bytes]` banner accounting
 * - Multi-byte UTF-8 boundary preservation (never produces replacement chars)
 * - Tail slicing for `cue:getRunLiveOutput` IPC cap
 */

import { describe, it, expect } from 'vitest';
import {
	BoundedRingBuffer,
	CUE_LIVE_OUTPUT_IPC_MAX_BYTES,
	CUE_LIVE_STREAM_MAX_BYTES,
	sliceLiveOutputTail,
} from '../../../main/cue/cue-ring-buffer';

describe('BoundedRingBuffer', () => {
	it('returns content verbatim without truncation marker when under the cap', () => {
		const buf = new BoundedRingBuffer(1024);
		buf.append('hello ');
		buf.append('world');

		expect(buf.isEmpty).toBe(false);
		expect(buf.isTruncated).toBe(false);
		expect(buf.truncatedBytes).toBe(0);
		expect(buf.byteLength).toBe(11);
		expect(buf.toString()).toBe('hello world');
	});

	it('caps memory under a 50 MB stdout stream to CUE_LIVE_STREAM_MAX_BYTES (512 KB)', () => {
		const buf = new BoundedRingBuffer(CUE_LIVE_STREAM_MAX_BYTES);
		const chunk = 'A'.repeat(64 * 1024); // 64 KB
		const chunkCount = 800; // 51.2 MB total
		for (let i = 0; i < chunkCount; i++) {
			buf.append(chunk);
		}
		buf.append('TAIL_SENTINEL');

		expect(buf.byteLength).toBeLessThanOrEqual(CUE_LIVE_STREAM_MAX_BYTES);
		expect(buf.isTruncated).toBe(true);
		const expectedTotal = chunkCount * 64 * 1024 + Buffer.byteLength('TAIL_SENTINEL', 'utf8');
		expect(buf.truncatedBytes + buf.byteLength).toBe(expectedTotal);

		const rendered = buf.toString();
		expect(rendered.startsWith(`[truncated ${buf.truncatedBytes} bytes]\n`)).toBe(true);
		expect(rendered.endsWith('TAIL_SENTINEL')).toBe(true);
	});

	it('handles a single chunk larger than maxBytes without splitting multi-byte UTF-8', () => {
		const buf = new BoundedRingBuffer(10);
		// Each rocket emoji is 4 UTF-8 bytes; 5 rockets = 20 bytes.
		buf.append('🚀🚀🚀🚀🚀');

		expect(buf.byteLength).toBeLessThanOrEqual(10);
		expect(buf.isTruncated).toBe(true);
		const out = buf.toString();
		expect(out).not.toContain('\uFFFD');
		expect(out.endsWith('🚀🚀')).toBe(true);
		expect(buf.truncatedBytes).toBe(12);
	});

	it('never splits multi-byte UTF-8 characters when trimming across chunk boundaries', () => {
		const buf = new BoundedRingBuffer(10);
		buf.append('😀😀'); // 8 bytes
		buf.append('😀'); // +4 = 12 bytes -> must drop whole first 4-byte emoji (not 2 bytes)

		expect(buf.byteLength).toBe(8);
		expect(buf.truncatedBytes).toBe(4);
		const out = buf.toString();
		expect(out).not.toContain('\uFFFD');
		expect(out).toBe('[truncated 4 bytes]\n😀😀');
	});

	it('slices tail views accurately for IPC payloads', () => {
		const buf = new BoundedRingBuffer(CUE_LIVE_STREAM_MAX_BYTES);
		buf.append('X'.repeat(200 * 1024));
		buf.append('END_MARKER');

		const tail = buf.tail(CUE_LIVE_OUTPUT_IPC_MAX_BYTES);
		expect(tail.startsWith('[truncated ')).toBe(true);
		expect(tail.endsWith('END_MARKER')).toBe(true);
		const body = tail.slice(tail.indexOf('\n') + 1);
		expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(CUE_LIVE_OUTPUT_IPC_MAX_BYTES);
	});

	it('starts a tail view at a whole line and counts the cut one as dropped', () => {
		const buf = new BoundedRingBuffer(1024);
		buf.append('{"first":1}\n{"second":2}\n{"third":3}\n');

		expect(buf.tail(20)).toBe('[truncated 25 bytes]\n{"third":3}\n');
	});
});

describe('sliceLiveOutputTail', () => {
	it('returns strings under maxBytes unchanged', () => {
		expect(sliceLiveOutputTail('short text', 64)).toBe('short text');
	});

	it('slices oversized output to last maxBytes on a UTF-8 boundary', () => {
		const input = '€'.repeat(50) + 'TAIL'; // 50 * 3 + 4 = 154 bytes
		const sliced = sliceLiveOutputTail(input, 10);
		expect(sliced).not.toContain('\uFFFD');
		expect(sliced.endsWith('€€TAIL')).toBe(true);
		expect(sliced.startsWith('[truncated 144 bytes]\n')).toBe(true);
	});

	it('starts at a whole line, so half a JSON record never reaches the reader', () => {
		expect(sliceLiveOutputTail('{"first":1}\n{"second":2}\n{"third":3}\n', 20)).toBe(
			'[truncated 25 bytes]\n{"third":3}\n'
		);
	});

	it('leaves a tail that is already cut alone, with its own count', () => {
		const once = sliceLiveOutputTail('x'.repeat(100), 40);
		expect(once.startsWith('[truncated 60 bytes]\n')).toBe(true);
		expect(sliceLiveOutputTail(once, 40)).toBe(once);
		expect(sliceLiveOutputTail(once, 10)).toBe(`[truncated 90 bytes]\n${'x'.repeat(10)}`);
	});
});
