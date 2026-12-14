import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import {
	acknowledgeWebSocketChunk,
	enableWebSocketChunks,
	sendBounded,
	WEB_CLIENT_CHUNK_SIZE,
	WEB_CLIENT_CHUNK_WINDOW_BYTES,
} from '../../main/web-server/services/socket-send';

vi.mock('../../main/utils/logger', () => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.resetModules();
	delete window.__MAESTRO_CONFIG__;
});

it('completes a 5 MiB read at 100 ms RTT within the unchanged read deadline', async () => {
	vi.useFakeTimers();
	const payload = 'x'.repeat(5 * 1024 * 1024);
	const peers: EventEmitter[] = [];
	let sent = 0;
	let acknowledged = 0;
	let largestOutstanding = 0;
	class BrowserSocket extends EventTarget {
		static readonly OPEN = 1;
		static readonly CONNECTING = 0;
		readyState = 0;
		readonly host;
		constructor(_url: string) {
			super();
			const browser = this;
			this.host = Object.assign(new EventEmitter(), {
				readyState: 1,
				bufferedAmount: 0,
				send(data: string, _options?: unknown, complete?: () => void) {
					const packet = JSON.parse(data);
					if (packet.type === 'bridge.chunk') {
						sent = packet.offset + packet.data.length;
						largestOutstanding = Math.max(largestOutstanding, sent - acknowledged);
					}
					setTimeout(() => browser.dispatchEvent(new MessageEvent('message', { data })), 50);
					setTimeout(() => complete?.(), 0);
				},
				close: vi.fn(),
				terminate: vi.fn(),
			});
			peers.push(this.host);
			enableWebSocketChunks(this.host as never);
			setTimeout(() => {
				this.readyState = 1;
				this.dispatchEvent(new Event('open'));
			}, 0);
		}
		send(data: string) {
			setTimeout(() => {
				const packet = JSON.parse(data);
				if (packet.type === 'bridge.chunkAck') {
					acknowledged = packet.offset;
					acknowledgeWebSocketChunk(this.host as never, packet.offset);
				} else if (packet.type === 'bridge.invoke') {
					sendBounded(
						this.host as never,
						JSON.stringify({
							type: 'bridge.response',
							requestId: packet.requestId,
							ok: true,
							result: payload,
						})
					);
				} else if (packet.type === 'ping') {
					sendBounded(this.host as never, JSON.stringify({ type: 'pong' }), undefined, true);
				}
			}, 50);
		}
		close() {
			this.readyState = 3;
			this.dispatchEvent(new Event('close'));
		}
	}
	vi.stubGlobal('WebSocket', BrowserSocket);
	window.__MAESTRO_CONFIG__ = { wsUrl: 'ws://localhost/test-window' } as never;
	const { ipcRenderer } = await import('../../web-desktop/electron-shim');
	await vi.advanceTimersByTimeAsync(0);
	let outcome: unknown;
	let settledAt: number | undefined;
	const startedAt = Date.now();
	void ipcRenderer.invoke('sessions:getDeferredContent', 'agent', 'tab', false).then(
		(value) => {
			outcome = value;
			settledAt = Date.now();
		},
		(error) => {
			outcome = error;
		}
	);
	await vi.advanceTimersByTimeAsync(30_001);
	expect(outcome === payload).toBe(true);
	expect((settledAt ?? Infinity) - startedAt).toBeLessThan(30_000);
	expect(largestOutstanding).toBeGreaterThan(WEB_CLIENT_CHUNK_SIZE);
	expect(largestOutstanding).toBeLessThanOrEqual(WEB_CLIENT_CHUNK_WINDOW_BYTES);
	for (const peer of peers) peer.emit('close');
});

it('queues one >8 MiB response behind an active stream without 1013 and still rejects runaway oversized backlogs', async () => {
	const sentFrames: string[] = [];
	const close = vi.fn();
	const host = Object.assign(new EventEmitter(), {
		readyState: 1,
		bufferedAmount: 0,
		send(data: string, _options?: unknown, complete?: () => void) {
			sentFrames.push(data);
			complete?.();
		},
		close,
		terminate: vi.fn(),
	});
	enableWebSocketChunks(host as never);
	const hugeA = JSON.stringify({
		type: 'bridge.response',
		requestId: 1,
		ok: true,
		result: 'a'.repeat(9 * 1024 * 1024),
	});
	const hugeB = JSON.stringify({
		type: 'bridge.response',
		requestId: 2,
		ok: true,
		result: 'b'.repeat(9 * 1024 * 1024),
	});
	const hugeC = JSON.stringify({
		type: 'bridge.response',
		requestId: 3,
		ok: true,
		result: 'c'.repeat(9 * 1024 * 1024),
	});
	const smallEvent = JSON.stringify({ type: 'sessions_changed', seq: 1, data: 'ok' });

	// First oversized payload starts streaming immediately; a small event and a second
	// oversized payload queue cleanly without disconnecting a healthy client with 1013.
	expect(sendBounded(host as never, hugeA)).toBe(true);
	expect(sendBounded(host as never, smallEvent)).toBe(true);
	expect(sendBounded(host as never, hugeB)).toBe(true);
	expect(close).not.toHaveBeenCalled();

	// A third oversized payload while one is already active and one is already queued exceeds
	// the bounded oversized queue slot and disconnects with 1013.
	expect(sendBounded(host as never, hugeC)).toBe(false);
	expect(close).toHaveBeenCalledWith(
		1013,
		'Client output backlog exceeded; reconnect to resynchronize'
	);
	host.emit('close');

	// Healthy drain case: acknowledge all chunks and verify hugeA, smallEvent, and hugeB arrive in order.
	const delivered: string[] = [];
	let assembling = '';
	const drainClose = vi.fn();
	const drainHost = Object.assign(new EventEmitter(), {
		readyState: 1,
		bufferedAmount: 0,
		send(data: string, _options?: unknown, complete?: () => void) {
			const parsed = JSON.parse(data);
			if (parsed.type === 'bridge.chunk') {
				assembling += parsed.data;
				acknowledgeWebSocketChunk(drainHost as never, parsed.offset + parsed.data.length);
				if (parsed.final) {
					delivered.push(assembling);
					assembling = '';
				}
			} else {
				delivered.push(data);
			}
			complete?.();
		},
		close: drainClose,
		terminate: vi.fn(),
	});
	enableWebSocketChunks(drainHost as never);
	expect(sendBounded(drainHost as never, hugeA)).toBe(true);
	expect(sendBounded(drainHost as never, smallEvent)).toBe(true);
	expect(sendBounded(drainHost as never, hugeB)).toBe(true);
	// Let setImmediate continuation bursts drain both 9 MiB chunked streams.
	for (let i = 0; i < 400 && delivered.length < 3; i++) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	expect(drainClose).not.toHaveBeenCalled();
	expect(delivered).toEqual([hugeA, smallEvent, hugeB]);
	drainHost.emit('close');
});

it('keeps slow WAN chunked reads alive past 30s while chunks advance, and still times out on a stall', async () => {
	vi.useFakeTimers();
	const payload = 'w'.repeat(4 * 1024 * 1024);
	const peers: EventEmitter[] = [];
	let stalled = false;
	class SlowWanSocket extends EventTarget {
		static readonly OPEN = 1;
		static readonly CONNECTING = 0;
		readyState = 0;
		readonly host;
		constructor(_url: string) {
			super();
			const browser = this;
			this.host = Object.assign(new EventEmitter(), {
				readyState: 1,
				bufferedAmount: 0,
				send(data: string, _options?: unknown, complete?: () => void) {
					const parsed = JSON.parse(data);
					if (stalled && parsed.type !== 'pong') return;
					// 3500ms one-way latency (7s RTT) forces a 4 MiB transfer past 30s total even with a 1 MiB window.
					setTimeout(() => browser.dispatchEvent(new MessageEvent('message', { data })), 3500);
					setTimeout(() => complete?.(), 0);
				},
				close: vi.fn(),
				terminate: vi.fn(),
			});
			peers.push(this.host);
			enableWebSocketChunks(this.host as never);
			setTimeout(() => {
				this.readyState = 1;
				this.dispatchEvent(new Event('open'));
			}, 0);
		}
		send(data: string) {
			setTimeout(() => {
				const packet = JSON.parse(data);
				if (packet.type === 'bridge.chunkAck') {
					acknowledgeWebSocketChunk(this.host as never, packet.offset);
				} else if (packet.type === 'bridge.invoke') {
					sendBounded(
						this.host as never,
						JSON.stringify({
							type: 'bridge.response',
							requestId: packet.requestId,
							ok: true,
							result: payload,
						})
					);
				} else if (packet.type === 'ping') {
					sendBounded(this.host as never, JSON.stringify({ type: 'pong' }), undefined, true);
				}
			}, 3500);
		}
		close() {
			this.readyState = 3;
			this.dispatchEvent(new Event('close'));
		}
	}
	vi.stubGlobal('WebSocket', SlowWanSocket);
	window.__MAESTRO_CONFIG__ = { wsUrl: 'ws://localhost/test-slow-wan' } as never;
	const { ipcRenderer } = await import('../../web-desktop/electron-shim');
	await vi.advanceTimersByTimeAsync(0);

	const startedAt = Date.now();
	let settledAt: number | undefined;
	let result: unknown;
	let queuedResult: unknown;
	void ipcRenderer.invoke('sessions:getAll').then(
		(value) => {
			result = value;
			settledAt = Date.now();
		},
		(error) => {
			result = error;
		}
	);
	await vi.advanceTimersByTimeAsync(1_000);
	// A second read queued behind the first >30s chunked response must not expire while
	// the server's single chunked lane is actively streaming the first response.
	void ipcRenderer.invoke('sessions:getDeferredContent', 's2', 't2', false).then(
		(value) => {
			queuedResult = value;
		},
		(error) => {
			queuedResult = error;
		}
	);
	await vi.advanceTimersByTimeAsync(120_000);
	expect(result === payload).toBe(true);
	expect(queuedResult === payload).toBe(true);
	expect((settledAt ?? 0) - startedAt).toBeGreaterThan(30_000);

	// Verify a stalled read with no incoming chunks still times out after 30s.
	stalled = true;
	const stalledCall = ipcRenderer.invoke('sessions:getAll');
	const stalledRejection = expect(stalledCall).rejects.toThrow(/Bridge request timed out/);
	await vi.advanceTimersByTimeAsync(31_000);
	await stalledRejection;
	for (const peer of peers) peer.emit('close');
});

test('unrelated chunked server events do not postpone a stalled pending read timeout', async () => {
	vi.useFakeTimers();
	const peers: EventEmitter[] = [];
	const largeEventPayload = JSON.stringify({
		type: 'bridge.event',
		channel: 'process:data',
		args: ['s1', 'x'.repeat(256 * 1024)],
		seq: 1,
	});
	class UnrelatedTrafficSocket extends EventTarget {
		static readonly CONNECTING = 0;
		static readonly OPEN = 1;
		static readonly CLOSING = 2;
		static readonly CLOSED = 3;
		readyState = 0;
		host: EventEmitter & { readyState: number; bufferedAmount: number };
		constructor() {
			super();
			const browser = this;
			this.host = Object.assign(new EventEmitter(), {
				readyState: 1,
				bufferedAmount: 0,
				send(data: string, _options?: unknown, complete?: () => void) {
					setTimeout(() => browser.dispatchEvent(new MessageEvent('message', { data })), 500);
					setTimeout(() => complete?.(), 0);
				},
				close: vi.fn(),
				terminate: vi.fn(),
			});
			peers.push(this.host);
			enableWebSocketChunks(this.host as never);
			setTimeout(() => {
				this.readyState = 1;
				this.dispatchEvent(new Event('open'));
			}, 0);
		}
		send(data: string) {
			const packet = JSON.parse(data);
			if (packet.type === 'bridge.chunkAck') {
				acknowledgeWebSocketChunk(this.host as never, packet.offset);
			} else if (packet.type === 'ping') {
				sendBounded(this.host as never, JSON.stringify({ type: 'pong' }), undefined, true);
			}
			// Intentionally never reply to bridge.invoke so the pending read is stalled.
		}
		close() {
			this.readyState = 3;
			this.dispatchEvent(new Event('close'));
		}
	}
	vi.stubGlobal('WebSocket', UnrelatedTrafficSocket);
	window.__MAESTRO_CONFIG__ = { wsUrl: 'ws://localhost/test-unrelated-chunks' } as never;
	const { ipcRenderer } = await import('../../web-desktop/electron-shim');
	await vi.advanceTimersByTimeAsync(0);

	const stalledRead = ipcRenderer.invoke('fs:readFile', '/tmp/stalled.txt');
	const stalledExpectation = expect(stalledRead).rejects.toThrow(/Bridge request timed out/);
	// Continuously stream large unrelated chunked server events every 4s.
	const pump = setInterval(() => {
		for (const peer of peers) sendBounded(peer as never, largeEventPayload);
	}, 4_000);
	try {
		await vi.advanceTimersByTimeAsync(31_000);
		await stalledExpectation;
	} finally {
		clearInterval(pump);
		for (const peer of peers) peer.emit('close');
	}
});
