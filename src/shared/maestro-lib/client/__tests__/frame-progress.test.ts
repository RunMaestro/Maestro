import { describe, expect, it } from 'vitest';
import { FrameProgress } from '../frame-progress';

/** A frame as a server sends it, with the shortest length encoding that fits. */
function frame(firstByte: number, payloadBytes: number): Buffer {
	let header: Buffer;
	if (payloadBytes < 126) {
		header = Buffer.from([firstByte, payloadBytes]);
	} else if (payloadBytes < 65_536) {
		header = Buffer.from([firstByte, 126, 0, 0]);
		header.writeUInt16BE(payloadBytes, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = firstByte;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(payloadBytes), 2);
	}
	// 0xff everywhere: read as a header, a payload byte would break the count.
	return Buffer.concat([header, Buffer.alloc(payloadBytes, 0xff)]);
}

const TEXT = 0x81;
const TEXT_FRAGMENT = 0x01;
const LAST_FRAGMENT = 0x80;
const PING = 0x89;

describe('FrameProgress', () => {
	it.each([1, 3, 1000, Infinity])('finds every frame in reads of %s bytes', (readSize) => {
		const sizes = [0, 5, 125, 126, 65_535, 65_536];
		const stream = Buffer.concat(sizes.flatMap((size) => [frame(TEXT, size), frame(PING, 4)]));
		const progress = new FrameProgress();
		for (let at = 0; at < stream.length; at += readSize) {
			progress.push(stream.subarray(at, at + readSize));
		}
		expect(progress.dataBytes).toBe(sizes.reduce((sum, size) => sum + size, 0));
		expect(progress.messagePartWay).toBe(false);
	});

	it('is part way from the first header byte to the last payload byte', () => {
		const message = frame(TEXT, 300);
		const progress = new FrameProgress();
		for (let at = 0; at < message.length - 1; at++) {
			progress.push(message.subarray(at, at + 1));
			expect(progress.messagePartWay).toBe(true);
		}
		progress.push(message.subarray(message.length - 1));
		expect(progress.messagePartWay).toBe(false);
	});

	it('stays part way between fragments, with a ping among them', () => {
		const progress = new FrameProgress();
		progress.push(frame(TEXT_FRAGMENT, 10));
		progress.push(frame(PING, 4));
		expect(progress.messagePartWay).toBe(true);
		expect(progress.dataBytes).toBe(10);
		progress.push(frame(LAST_FRAGMENT, 10));
		expect(progress.messagePartWay).toBe(false);
		expect(progress.dataBytes).toBe(20);
	});

	it('does not take a ping that is part way in for a message', () => {
		const progress = new FrameProgress();
		progress.push(frame(PING, 100).subarray(0, 1));
		expect(progress.messagePartWay).toBe(false);
		progress.push(frame(PING, 100).subarray(1, 50));
		expect(progress.messagePartWay).toBe(false);
	});
});
