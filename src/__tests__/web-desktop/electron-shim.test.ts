/**
 * Unit tests for the web-desktop electron shim: webFrame zoom emulation and
 * the bridge's reconnect-resync behavior.
 *
 * In the real desktop app Electron's webFrame scales the WebFrame contents; the
 * web-desktop bundle emulates that with the document `zoom` CSS property. These
 * tests lock in the factor <-> level relation (factor = 1.2 ** level) and the
 * document side effect so Cmd+Plus / Cmd+Minus can drive zoom in the browser.
 */

import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';

// The shim constructs a BridgeClient (and therefore a WebSocket) at module
// load. Stub WebSocket with an inert class BEFORE importing the module so the
// test never opens a real socket or schedules reconnect timers. The dynamic
// import below evaluates the module only after this stub is in place. The stub
// records instances and listeners so the reconnect tests can drive the socket
// lifecycle (open -> close -> reopen) by hand.
class InertWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static instances: InertWebSocket[] = [];
	readyState = 0;
	readonly url: string;
	sent: string[] = [];
	private listeners = new Map<string, Set<(ev?: unknown) => void>>();
	constructor(url: string) {
		this.url = url;
		InertWebSocket.instances.push(this);
	}
	send(frame: string): void {
		this.sent.push(frame);
	}
	closeCalls = 0;
	closeCodes: Array<number | undefined> = [];
	close(code?: number): void {
		if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
			throw new DOMException(
				`Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`,
				'InvalidAccessError'
			);
		}
		this.closeCalls += 1;
		this.closeCodes.push(code);
	}
	addEventListener(type: string, cb: (ev?: unknown) => void): void {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(cb);
	}
	removeEventListener(type: string, cb: (ev?: unknown) => void): void {
		this.listeners.get(type)?.delete(cb);
	}
	emit(type: string, ev?: unknown): void {
		for (const cb of this.listeners.get(type) ?? []) cb(ev);
	}
	set onopen(_v: unknown) {}
	set onmessage(_v: unknown) {}
	set onclose(_v: unknown) {}
	set onerror(_v: unknown) {}
}
vi.stubGlobal('WebSocket', InertWebSocket);

// A navigation spy also proves recovery never replaces the mounted page.
const originalLocation = window.location;
Object.defineProperty(window, 'location', {
	configurable: true,
	writable: true,
	value: { ...originalLocation, reload: vi.fn() },
});

let ipcRenderer: typeof import('../../web-desktop/electron-shim').ipcRenderer;
let webFrame: typeof import('../../web-desktop/electron-shim').webFrame;
let BRIDGE_HEARTBEAT_INTERVAL_MS: number;
let BRIDGE_PONG_TIMEOUT_MS: number;
let requestTimeoutMs: typeof import('../../web-desktop/electron-shim').requestTimeoutMs;
const reconcileInPlace = (event: Event) => {
	const detail = (event as CustomEvent).detail;
	if (detail?.authoritative) detail.waitUntil(Promise.resolve());
};
const cleanups: Array<() => void> = [];
beforeEach(async () => {
	vi.resetModules();
	vi.useFakeTimers();
	InertWebSocket.instances = [];
	vi.stubGlobal('WebSocket', InertWebSocket);
	Object.defineProperty(window, 'location', {
		configurable: true,
		writable: true,
		value: { ...originalLocation, reload: vi.fn() },
	});
	const origWinAdd = window.addEventListener.bind(window);
	const origDocAdd = document.addEventListener.bind(document);
	const winSpy = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, opts) => {
		cleanups.push(() => window.removeEventListener(type, listener, opts));
		return origWinAdd(type, listener, opts);
	});
	const docSpy = vi
		.spyOn(document, 'addEventListener')
		.mockImplementation((type, listener, opts) => {
			cleanups.push(() => document.removeEventListener(type, listener, opts));
			return origDocAdd(type, listener, opts);
		});
	try {
		({
			ipcRenderer,
			webFrame,
			BRIDGE_HEARTBEAT_INTERVAL_MS,
			BRIDGE_PONG_TIMEOUT_MS,
			requestTimeoutMs,
		} = await import('../../web-desktop/electron-shim'));
	} finally {
		winSpy.mockRestore();
		docSpy.mockRestore();
	}
	window.addEventListener('maestro:webBridgeReconcile', reconcileInPlace);
});
afterEach(() => {
	InertWebSocket.instances.at(-1)?.emit('close', { code: 4403 });
	window.removeEventListener('maestro:webBridgeReconcile', reconcileInPlace);
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.clearAllTimers();
	vi.useRealTimers();
});

afterAll(() => {
	vi.unstubAllGlobals();
	Object.defineProperty(window, 'location', {
		configurable: true,
		writable: true,
		value: originalLocation,
	});
});

describe('web-desktop electron-shim webFrame zoom', () => {
	beforeEach(() => {
		// Reset the module-level zoom singleton to a known baseline (factor 1).
		webFrame.setZoomLevel(0);
	});

	it('starts at factor 1 / level 0 and reflects that on the document', () => {
		expect(webFrame.getZoomFactor()).toBe(1);
		expect(webFrame.getZoomLevel()).toBe(0);
		expect(document.documentElement.style.zoom).toBe('1');
	});

	it('setZoomFactor stores the factor and applies it to the document', () => {
		webFrame.setZoomFactor(1.5);
		expect(webFrame.getZoomFactor()).toBe(1.5);
		expect(document.documentElement.style.zoom).toBe('1.5');
	});

	it('setZoomLevel maps level to factor via 1.2 ** level', () => {
		webFrame.setZoomLevel(2);
		expect(webFrame.getZoomFactor()).toBeCloseTo(1.2 ** 2, 10);
		expect(document.documentElement.style.zoom).toBe(String(1.2 ** 2));
	});

	it('setZoomLevel with a negative level zooms out below 1', () => {
		webFrame.setZoomLevel(-1);
		expect(webFrame.getZoomFactor()).toBeCloseTo(1.2 ** -1, 10);
	});

	it('getZoomLevel round-trips a level set via setZoomLevel', () => {
		webFrame.setZoomLevel(3);
		expect(webFrame.getZoomLevel()).toBeCloseTo(3, 10);
	});

	it('getZoomLevel derives the level from a factor set via setZoomFactor', () => {
		webFrame.setZoomFactor(1.2);
		expect(webFrame.getZoomLevel()).toBeCloseTo(1, 10);
	});
});

describe('web-desktop electron-shim desktop navigation sync', () => {
	it('never routes the desktop active-session packet: focus is per client', () => {
		const listener = vi.fn();
		ipcRenderer.on('remote:selectSession', listener);

		InertWebSocket.instances[0].emit('message', {
			data: JSON.stringify({ type: 'active_session_changed', sessionId: 'session-2' }),
		});

		expect(listener).not.toHaveBeenCalled();
		ipcRenderer.removeListener('remote:selectSession', listener);
	});

	it('routes tabs_changed as an inventory snapshot without the activeTabChanged flag', () => {
		const listener = vi.fn();
		ipcRenderer.on('remote:selectTab', listener);
		const aiTabs = [
			{
				id: 'tab-3',
				agentSessionId: 'provider-session-3',
				name: 'Synced tab',
				starred: false,
				inputValue: '',
				createdAt: 1700000000000,
				state: 'idle',
			},
		];

		InertWebSocket.instances[0].emit('message', {
			data: JSON.stringify({
				type: 'tabs_changed',
				sessionId: 'session-2',
				activeTabId: 'tab-3',
				activeTabChanged: true,
				aiTabs,
			}),
		});

		expect(listener).toHaveBeenCalledWith({ senderFrame: null }, 'session-2', 'tab-3', aiTabs);
		ipcRenderer.removeListener('remote:selectTab', listener);
	});
});

describe('web-desktop electron-shim foreground recovery', () => {
	it('probes the socket immediately when the page returns to the foreground', () => {
		const socket = InertWebSocket.instances[0];
		socket.readyState = InertWebSocket.OPEN;
		const before = socket.sent.length;

		window.dispatchEvent(new Event('pageshow'));

		expect(JSON.parse(socket.sent[before])).toEqual({ type: 'ping' });
		socket.emit('message', { data: JSON.stringify({ type: 'pong' }) });
	});
});

describe('web-desktop electron-shim autorun_state routing', () => {
	// Auto Run is renderer-owned in-memory state. The owning client pushes it to
	// main, which fans it out to every WebSocket client as an `autorun_state`
	// packet - the only way a browser tab can learn a run exists. The router had
	// no case for it, so the frame was parsed and dropped and every Auto Run
	// surface in the browser stayed empty for the whole run.
	it('routes an autorun_state packet onto the mirror channel', () => {
		const listener = vi.fn();
		ipcRenderer.on('remote:autoRunStateMirror', listener);

		const state = {
			isRunning: true,
			totalTasks: 6,
			completedTasks: 2,
			currentTaskIndex: 2,
			documents: ['plan'],
		};

		InertWebSocket.instances[0].emit('message', {
			data: JSON.stringify({ type: 'autorun_state', sessionId: 'session-9', state }),
		});

		expect(listener).toHaveBeenCalledWith({ senderFrame: null }, 'session-9', state);
		ipcRenderer.removeListener('remote:autoRunStateMirror', listener);
	});

	it('replays the latest frame when the renderer subscribes after socket setup', () => {
		const first = { isRunning: true, totalTasks: 4, completedTasks: 1, currentTaskIndex: 1 };
		const latest = { ...first, completedTasks: 2, currentTaskIndex: 2 };

		InertWebSocket.instances[0].emit('message', {
			data: JSON.stringify({ type: 'autorun_state', sessionId: 'late-session', state: first }),
		});
		InertWebSocket.instances[0].emit('message', {
			data: JSON.stringify({ type: 'autorun_state', sessionId: 'late-session', state: latest }),
		});

		const listener = vi.fn();
		ipcRenderer.on('remote:autoRunStateMirror', listener);

		expect(listener).toHaveBeenCalledTimes(1);
		expect(listener).toHaveBeenCalledWith({ senderFrame: null }, 'late-session', latest);
		ipcRenderer.removeListener('remote:autoRunStateMirror', listener);
	});

	it('replays only one buffered frame to a once listener and preserves the rest', () => {
		for (const sessionId of ['first-session', 'second-session']) {
			InertWebSocket.instances[0].emit('message', {
				data: JSON.stringify({
					type: 'autorun_state',
					sessionId,
					state: { isRunning: true },
				}),
			});
		}

		const onceListener = vi.fn();
		ipcRenderer.once('remote:autoRunStateMirror', onceListener);

		expect(onceListener).toHaveBeenCalledTimes(1);
		expect(onceListener).toHaveBeenCalledWith({ senderFrame: null }, 'first-session', {
			isRunning: true,
		});

		const remainingListener = vi.fn();
		ipcRenderer.on('remote:autoRunStateMirror', remainingListener);
		expect(remainingListener).toHaveBeenCalledTimes(1);
		expect(remainingListener).toHaveBeenCalledWith({ senderFrame: null }, 'second-session', {
			isRunning: true,
		});
		ipcRenderer.removeListener('remote:autoRunStateMirror', remainingListener);
	});

	it('forwards a null state (run cleared) rather than dropping the frame', () => {
		const listener = vi.fn();
		ipcRenderer.on('remote:autoRunStateMirror', listener);

		InertWebSocket.instances[0].emit('message', {
			data: JSON.stringify({ type: 'autorun_state', sessionId: 'session-9', state: null }),
		});

		expect(listener).toHaveBeenCalledWith({ senderFrame: null }, 'session-9', null);
		ipcRenderer.removeListener('remote:autoRunStateMirror', listener);
	});

	it('ignores a packet with no sessionId to address it to', () => {
		const listener = vi.fn();
		ipcRenderer.on('remote:autoRunStateMirror', listener);

		InertWebSocket.instances[0].emit('message', {
			data: JSON.stringify({ type: 'autorun_state', state: { isRunning: true } }),
		});

		expect(listener).not.toHaveBeenCalled();
		ipcRenderer.removeListener('remote:autoRunStateMirror', listener);
	});
});

describe('web-desktop electron-shim chunked transfers', () => {
	const frame = (msg: object) => ({ data: JSON.stringify(msg) });

	it('negotiates chunks and resolves an interleaved reply before dispatching the whole Unicode event', async () => {
		const socket = InertWebSocket.instances[0];
		expect(new URL(socket.url).searchParams.get('bridgeChunks')).toBe('1');
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		const listener = vi.fn();
		ipcRenderer.on('test:chunked-event', listener);
		const text = 'Hello 😀 \\"\n';
		const event = JSON.stringify({
			type: 'bridge.event',
			channel: 'test:chunked-event',
			args: [text],
			seq: 6,
		});
		const splitAt = event.indexOf('😀') + 2;
		const query = ipcRenderer.invoke('process:getActiveProcesses');
		const response = expect(query).resolves.toEqual([{ sessionId: 'agent-ai-tab' }]);
		await Promise.resolve();
		const request = JSON.parse(socket.sent.at(-1)!);
		socket.emit(
			'message',
			frame({
				type: 'bridge.chunk',
				data: event.slice(0, splitAt),
				offset: 0,
				total: event.length,
				final: false,
			})
		);
		expect(listener).not.toHaveBeenCalled();
		socket.emit(
			'message',
			frame({
				type: 'bridge.response',
				requestId: request.requestId,
				ok: true,
				result: [{ sessionId: 'agent-ai-tab' }],
			})
		);
		await response;
		expect(listener).not.toHaveBeenCalled();
		socket.emit(
			'message',
			frame({
				type: 'bridge.chunk',
				data: event.slice(splitAt),
				offset: splitAt,
				total: event.length,
				final: true,
			})
		);
		expect(listener).toHaveBeenCalledExactlyOnceWith({ senderFrame: null }, text);
		expect(
			socket.sent
				.map((data) => JSON.parse(data))
				.filter((packet) => packet.type === 'bridge.chunkAck')
		).toEqual([{ type: 'bridge.chunkAck', offset: event.length }]);
		expect(socket.closeCodes).toEqual([]);
	});

	it('coalesces bridge.chunkAck by chunk count, byte threshold, 50ms fallback timer, and immediate final flush', () => {
		const socket = InertWebSocket.instances[0];
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'ack-run', bridgeSeq: 0 }));
		socket.sent.length = 0;

		const payload = JSON.stringify({
			type: 'bridge.event',
			channel: 'test:coalesce',
			args: ['a'.repeat(100)],
			seq: 1,
		});
		const total = payload.length;
		// Send 2 small chunks (<4 chunks, <256 KiB): no immediate ACK yet.
		socket.emit(
			'message',
			frame({ type: 'bridge.chunk', data: payload.slice(0, 10), offset: 0, total, final: false })
		);
		socket.emit(
			'message',
			frame({ type: 'bridge.chunk', data: payload.slice(10, 20), offset: 10, total, final: false })
		);
		expect(
			socket.sent.map((d) => JSON.parse(d)).filter((p) => p.type === 'bridge.chunkAck')
		).toEqual([]);

		// 50ms fallback timer flushes one cumulative ACK at offset 20.
		vi.advanceTimersByTime(50);
		expect(
			socket.sent.map((d) => JSON.parse(d)).filter((p) => p.type === 'bridge.chunkAck')
		).toEqual([{ type: 'bridge.chunkAck', offset: 20 }]);

		// 4 more small chunks trigger immediate coalesced ACK at the 4th chunk.
		socket.sent.length = 0;
		for (let i = 0; i < 4; i++) {
			const start = 20 + i * 5;
			socket.emit(
				'message',
				frame({
					type: 'bridge.chunk',
					data: payload.slice(start, start + 5),
					offset: start,
					total,
					final: false,
				})
			);
		}
		expect(
			socket.sent.map((d) => JSON.parse(d)).filter((p) => p.type === 'bridge.chunkAck')
		).toEqual([{ type: 'bridge.chunkAck', offset: 40 }]);

		// Final chunk flushes immediately.
		socket.sent.length = 0;
		socket.emit(
			'message',
			frame({
				type: 'bridge.chunk',
				data: payload.slice(40),
				offset: 40,
				total,
				final: true,
			})
		);
		expect(
			socket.sent.map((d) => JSON.parse(d)).filter((p) => p.type === 'bridge.chunkAck')
		).toEqual([{ type: 'bridge.chunkAck', offset: total }]);
	});

	it('resumes before the incomplete sequence and starts its replay from a clean assembly', async () => {
		const first = InertWebSocket.instances[0];
		first.readyState = InertWebSocket.OPEN;
		first.emit('open');
		first.emit('message', frame({ type: 'connected', bridgeEpoch: 'chunk-run', bridgeSeq: 5 }));
		const listener = vi.fn();
		ipcRenderer.on('test:replayed-chunk', listener);
		const event = JSON.stringify({
			type: 'bridge.event',
			channel: 'test:replayed-chunk',
			args: ['complete'],
			seq: 6,
		});
		const splitAt = Math.floor(event.length / 2);
		const firstChunk = {
			type: 'bridge.chunk',
			data: event.slice(0, splitAt),
			offset: 0,
			total: event.length,
			final: false,
		};
		const lastChunk = {
			type: 'bridge.chunk',
			data: event.slice(splitAt),
			offset: splitAt,
			total: event.length,
			final: true,
		};
		first.emit('message', frame(firstChunk));
		first.emit('close');
		await vi.advanceTimersByTimeAsync(1000);
		const second = InertWebSocket.instances.at(-1)!;
		expect(second).not.toBe(first);
		const resumedUrl = new URL(second.url);
		expect(resumedUrl.searchParams.get('since')).toBe('5');
		expect(resumedUrl.searchParams.get('bridgeChunks')).toBe('1');
		// A late frame from the abandoned socket must not finish the old packet.
		first.emit('message', frame(lastChunk));
		expect(listener).not.toHaveBeenCalled();
		second.readyState = InertWebSocket.OPEN;
		second.emit('open');
		second.emit(
			'message',
			frame({ type: 'connected', bridgeEpoch: 'chunk-run', bridgeSeq: 6, resumed: true })
		);
		second.emit('message', frame(firstChunk));
		second.emit('message', frame(lastChunk));
		expect(listener).toHaveBeenCalledExactlyOnceWith({ senderFrame: null }, 'complete');
		expect(second.closeCodes).toEqual([]);
		second.emit('close');
		await vi.advanceTimersByTimeAsync(1000);
		expect(new URL(InertWebSocket.instances.at(-1)!.url).searchParams.get('since')).toBe('6');
	});

	it('counts partial chunks as heartbeat progress before their event is complete', () => {
		const socket = InertWebSocket.instances[0];
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		const event = JSON.stringify({ type: 'bridge.event', channel: 'test:progress', args: [] });
		vi.advanceTimersByTime(BRIDGE_HEARTBEAT_INTERVAL_MS);
		socket.emit(
			'message',
			frame({
				type: 'bridge.chunk',
				data: event.slice(0, 10),
				offset: 0,
				total: event.length,
				final: false,
			})
		);
		vi.advanceTimersByTime(BRIDGE_PONG_TIMEOUT_MS + 1);
		expect(socket.closeCodes).toEqual([]);
		socket.emit(
			'message',
			frame({
				type: 'bridge.chunk',
				data: event.slice(10),
				offset: 10,
				total: event.length,
				final: true,
			})
		);
		expect(socket.closeCodes).toEqual([]);
	});

	it('charges the assembled event against the recovery backlog while host restoration is stalled', async () => {
		const { chunkBrowserRelayText } = await import('../../shared/browserRelay');
		let recoverySignal: AbortSignal | undefined;
		let finishRecovery!: () => void;
		const stalled = new Promise<void>((resolve) => {
			finishRecovery = resolve;
		});
		const holdRecovery = (event: Event) => {
			const detail = (event as CustomEvent).detail;
			if (!detail?.authoritative) return;
			recoverySignal = detail.signal;
			detail.waitUntil(stalled);
		};
		window.addEventListener('maestro:webBridgeReconcile', holdRecovery);
		try {
			const first = InertWebSocket.instances[0];
			first.readyState = InertWebSocket.OPEN;
			first.emit('open');
			first.emit('close');
			await vi.advanceTimersByTimeAsync(1000);
			const socket = InertWebSocket.instances.at(-1)!;
			socket.readyState = InertWebSocket.OPEN;
			socket.emit('open');
			socket.emit('message', frame({ type: 'connected', resumed: false }));
			expect(recoverySignal?.aborted).toBe(false);
			const listener = vi.fn();
			ipcRenderer.on('test:recovery-backlog', listener);
			const event = JSON.stringify({
				type: 'bridge.event',
				channel: 'test:recovery-backlog',
				args: ['x'.repeat(4 * 1024 * 1024)],
			});
			let offset = 0;
			for (const data of chunkBrowserRelayText(event)) {
				socket.emit(
					'message',
					frame({
						type: 'bridge.chunk',
						data,
						offset,
						total: event.length,
						final: offset + data.length === event.length,
					})
				);
				offset += data.length;
			}
			// The last envelope is tiny, but the retained event exceeds 8 MiB.
			expect(recoverySignal?.aborted).toBe(true);
			expect(listener).not.toHaveBeenCalled();
		} finally {
			window.removeEventListener('maestro:webBridgeReconcile', holdRecovery);
			finishRecovery();
			await Promise.resolve();
		}
	});

	it.each([
		{ name: 'nonzero initial offset', start: false, data: '{', offset: 1, total: 5, final: false },
		{ name: 'changed total', start: true, data: '}', offset: 1, total: 6, final: false },
		{ name: 'offset gap', start: true, data: '}', offset: 2, total: 5, final: false },
		{
			name: 'unsafe total',
			start: false,
			data: '{',
			offset: 0,
			total: Number.MAX_SAFE_INTEGER + 1,
			final: false,
		},
		{ name: 'negative total', start: false, data: '{', offset: 0, total: -1, final: false },
		{ name: 'payload beyond total', start: false, data: '{}', offset: 0, total: 1, final: true },
		{ name: 'premature final flag', start: false, data: '{', offset: 0, total: 2, final: true },
		{ name: 'missing final flag', start: false, data: '{}', offset: 0, total: 2, final: false },
	])('closes malformed chunk streams with 4003: $name', ({ start, data, offset, total, final }) => {
		const socket = InertWebSocket.instances[0];
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		if (start)
			socket.emit(
				'message',
				frame({ type: 'bridge.chunk', data: '{', offset: 0, total: 5, final: false })
			);
		socket.emit('message', frame({ type: 'bridge.chunk', data, offset, total, final }));
		expect(socket.closeCodes).toEqual([4003]);
		expect(
			socket.sent
				.map((packet) => JSON.parse(packet))
				.filter((packet) => packet.type === 'bridge.chunkAck')
		).toHaveLength(0);
		expect((window as any).__MAESTRO_BRIDGE_STATE__).toBe('reconnecting');
	});
	it('closes malformed JSON frames with valid application code 4003 without throwing', () => {
		const socket = InertWebSocket.instances[0];
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		expect(() => socket.emit('message', { data: '{corrupted-json' })).not.toThrow();
		expect(socket.closeCodes).toEqual([4003]);
		expect((window as any).__MAESTRO_BRIDGE_STATE__).toBe('reconnecting');
	});
});

describe('web-desktop electron-shim bridge reconnect', () => {
	const frame = (msg: object) => ({ data: JSON.stringify(msg) });

	// Drop the socket and let the shim's 1s reconnect timer fire. Returns the
	// socket it opened for the retry.
	function reconnect(current: InertWebSocket): InertWebSocket {
		current.emit('close');
		vi.advanceTimersByTime(1000);
		const next = InertWebSocket.instances[InertWebSocket.instances.length - 1];
		expect(next).not.toBe(current);
		return next;
	}

	/**
	 * Web Login. A socket refused because the browser holds no session cannot be
	 * fixed by reconnecting - it would spin against the wall once a second
	 * forever, with the page looking merely slow - so the shim goes and gets a
	 * session instead. The server sends the same code when an account is
	 * deleted, disabled, or has its password reset, which is how a revocation
	 * reaches a browser that is already connected.
	 */
	it('goes to the login page on a 4401 close instead of reconnecting', () => {
		const before = InertWebSocket.instances.length;
		const current = InertWebSocket.instances[before - 1];
		window.__MAESTRO_CONFIG__ = { securityToken: 'tok-123' } as never;

		vi.useFakeTimers();
		try {
			current.emit('close', { code: 4401 });
			vi.advanceTimersByTime(5000);
		} finally {
			vi.useRealTimers();
		}

		expect(window.location.href).toBe('/tok-123/login');
		// No retry was scheduled: a reconnect here is a loop, not a recovery.
		expect(InertWebSocket.instances.length).toBe(before);
		delete window.__MAESTRO_CONFIG__;
	});

	it('replays retained history and reconciles missing history in place', async () => {
		const first = InertWebSocket.instances[0];
		expect(first).toBeDefined();

		// First successful open: a normal boot, no reload. The server names its
		// run and reports where its counter stands at connect time.
		first.readyState = InertWebSocket.OPEN;
		first.emit('open');
		first.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-1', bridgeSeq: 5 }));
		expect(window.location.reload).not.toHaveBeenCalled();

		// Drop before a single broadcast arrived. The baseline is the counter the
		// server reported at connect time, not 0: since=0 would replay history
		// from before the tab opened, or force a reload once seq 1 was evicted.
		const second = reconnect(first);
		const url = new URL(second.url);
		expect(url.searchParams.get('since')).toBe('5');
		expect(url.searchParams.get('epoch')).toBe('run-1');

		// Actions issued during a gap fail immediately, never wait then run.
		second.readyState = InertWebSocket.OPEN;
		const invoke = ipcRenderer.invoke('process:spawn', { sessionId: 'remote' });
		await expect(invoke).rejects.toThrow('Not submitted');
		second.emit('open');
		expect(second.sent).toHaveLength(0);

		// Event replay still resumes in place without resubmitting rejected work.
		second.emit(
			'message',
			frame({ type: 'connected', bridgeEpoch: 'run-1', bridgeSeq: 99, resumed: true })
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(window.location.reload).not.toHaveBeenCalled();
		expect(
			second.sent.map((data) => JSON.parse(data)).some((packet) => packet.type === 'bridge.invoke')
		).toBe(false);
		second.emit('message', frame({ type: 'bridge.event', channel: 'noop', args: [], seq: 6 }));

		// A lost epoch refreshes host state without discarding this page.
		const third = reconnect(second);
		expect(new URL(third.url).searchParams.get('since')).toBe('6');
		third.readyState = InertWebSocket.OPEN;
		third.emit('open');
		third.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: false }));
		await vi.advanceTimersByTimeAsync(0);
		expect((window as any).__MAESTRO_BRIDGE_STATE__).toBe('connected');

		// An older server that knows nothing about resume behaves the same way.
		const fourth = reconnect(third);
		fourth.readyState = InertWebSocket.OPEN;
		fourth.emit('open');
		fourth.emit('message', frame({ type: 'connected' }));
		await vi.advanceTimersByTimeAsync(0);
		expect((window as any).__MAESTRO_BRIDGE_STATE__).toBe('connected');
		expect(window.location.reload).not.toHaveBeenCalled();
	});
	it('allows a new save after an acknowledged rejection without replaying the rejected save', async () => {
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		const first = ipcRenderer.invoke('sessions:setMany', [{ id: 'stale' }]);
		const refused = expect(first).rejects.toThrow('stale execution queue');
		await Promise.resolve();
		const request = JSON.parse(socket.sent.at(-1)!);
		socket.emit(
			'message',
			frame({
				type: 'bridge.response',
				requestId: request.requestId,
				ok: false,
				error: 'stale execution queue',
			})
		);
		await refused;
		const second = ipcRenderer.invoke('sessions:setMany', [{ id: 'fresh' }]);
		const accepted = expect(second).resolves.toBe(true);
		await Promise.resolve();
		const nextRequest = JSON.parse(socket.sent.at(-1)!);
		expect(nextRequest.args).toEqual([[{ id: 'fresh' }]]);
		socket.emit(
			'message',
			frame({ type: 'bridge.response', requestId: nextRequest.requestId, ok: true, result: true })
		);
		await accepted;
		expect(
			socket.sent
				.map((data) => JSON.parse(data))
				.filter(
					(packet) => packet.channel === 'sessions:setMany' && packet.args[0][0]?.id === 'stale'
				)
		).toHaveLength(1);
	});

	it('shows lost-acknowledgement uncertainty and never reissues an accepted mutation', async () => {
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		const submission = ipcRenderer.invoke('process:spawn', { sessionId: 'accepted-on-host' });
		const rejected = expect(submission).rejects.toThrow('Submission uncertainty');
		await Promise.resolve();
		expect(
			socket.sent
				.map((data) => JSON.parse(data))
				.filter((packet) => packet.channel === 'process:spawn')
		).toHaveLength(1);
		const next = reconnect(socket);
		await rejected;
		expect(document.getElementById('maestro-submission-notice')?.textContent).toContain(
			'host may have accepted it'
		);
		next.readyState = InertWebSocket.OPEN;
		next.emit('open');
		next.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		await Promise.resolve();
		expect(
			next.sent.map((data) => JSON.parse(data)).some((packet) => packet.channel === 'process:spawn')
		).toBe(false);
		expect(sessionStorage.getItem('maestro:web-desktop:uncertain-submission:v3')).toContain(
			'process:spawn'
		);
	});
	it.each([
		['plugins:contributions', 'PluginsDisabled'],
		[
			'cross-agent:consultBudget',
			'Channel "cross-agent:consultBudget" is not available over the web interface',
		],
		['localModels:taskReadiness', 'Readiness unavailable'],
		['localModels:userModels', 'Store unavailable'],
		['localModels:server:report', 'Report unavailable'],
		['localModels:pool:report', 'Report unavailable'],
		['localModels:systemOne:report', 'Report unavailable'],
		[
			'acappella:input-devices',
			'Channel "acappella:input-devices" is not available over the web interface',
		],
	])(
		'preserves %s read rejection without a submission banner while mutations remain visible',
		async (channel, error) => {
			document.getElementById('maestro-submission-notice')?.remove();
			sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
			const socket = InertWebSocket.instances.at(-1)!;
			socket.readyState = InertWebSocket.OPEN;
			socket.emit('open');
			socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
			const query = ipcRenderer.invoke(channel);
			const queryRejected = expect(query).rejects.toThrow(error);
			await Promise.resolve();
			const queryRequest = JSON.parse(socket.sent.at(-1)!);
			socket.emit(
				'message',
				frame({
					type: 'bridge.response',
					requestId: queryRequest.requestId,
					ok: false,
					error,
				})
			);
			await queryRejected;
			expect(document.getElementById('maestro-submission-notice')).toBeNull();
			expect(sessionStorage.getItem('maestro:web-desktop:uncertain-submission:v3')).toBeNull();
			const mutation = ipcRenderer.invoke('agentRun:event', { runId: 'rejected', type: 'note' });
			const mutationRejected = expect(mutation).rejects.toThrow('Permission denied');
			await Promise.resolve();
			const mutationRequest = JSON.parse(socket.sent.at(-1)!);
			socket.emit(
				'message',
				frame({
					type: 'bridge.response',
					requestId: mutationRequest.requestId,
					ok: false,
					error: 'Permission denied',
				})
			);
			await mutationRejected;
			expect(document.getElementById('maestro-submission-notice')?.textContent).toContain(
				'Submission rejected for agentRun:event'
			);
		}
	);

	it('rejects a channel the web interface does not offer without a submission banner', async () => {
		document.getElementById('maestro-submission-notice')?.remove();
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		const denied = 'Channel "web:takeOrphanedAutoRuns" is not available over the web interface';
		const call = ipcRenderer.invoke('web:takeOrphanedAutoRuns', 'client-1');
		const rejected = expect(call).rejects.toThrow(denied);
		await Promise.resolve();
		const request = JSON.parse(socket.sent.at(-1)!);
		socket.emit(
			'message',
			frame({ type: 'bridge.response', requestId: request.requestId, ok: false, error: denied })
		);
		await rejected;
		expect(document.getElementById('maestro-submission-notice')).toBeNull();
		expect(sessionStorage.getItem('maestro:web-desktop:uncertain-submission:v3')).toBeNull();
	});

	it('raises a banner for a lost Quick Chat message, not for a lost state request', async () => {
		const lose = async (command: Record<string, unknown>) => {
			document.getElementById('maestro-submission-notice')?.remove();
			sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
			const socket = InertWebSocket.instances.at(-1)!;
			socket.readyState = InertWebSocket.OPEN;
			socket.emit('open');
			socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
			const call = ipcRenderer.invoke('quickChat:command', command);
			const rejected = expect(call).rejects.toThrow('refused');
			await Promise.resolve();
			const { requestId } = JSON.parse(socket.sent.at(-1)!);
			socket.emit(
				'message',
				frame({ type: 'bridge.response', requestId, ok: false, error: 'refused' })
			);
			await rejected;
			return document.getElementById('maestro-submission-notice');
		};
		expect(await lose({ type: 'sync' })).toBeNull();
		expect(await lose({ type: 'send', text: 'hi' })).not.toBeNull();
		document.getElementById('maestro-submission-notice')?.remove();
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
	});

	it('restores state after a lost autosave acknowledgement without a submission banner', async () => {
		document.getElementById('maestro-submission-notice')?.remove();
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		const save = ipcRenderer.invoke('sessions:setMany', [{ id: 'autosave' }], [], []);
		const uncertain = expect(save).rejects.toThrow('Submission uncertainty');
		await Promise.resolve();
		const next = reconnect(socket);
		await uncertain;
		expect(document.getElementById('maestro-submission-notice')).toBeNull();
		expect(sessionStorage.getItem('maestro:web-desktop:uncertain-submission:v3')).toBeNull();
		next.readyState = InertWebSocket.OPEN;
		next.emit('open');
		next.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		await Promise.resolve();
		// Uncertain persistence still forces an authoritative read instead of trusting the resume.
		expect(
			next.sent
				.map((data) => JSON.parse(data))
				.some((packet) => packet.channel === 'sessions:setMany')
		).toBe(false);
		expect((window as any).__MAESTRO_BRIDGE_STATE__).not.toBe('connected');
	});

	it('does not replay a banner an older build stored, and still replays its own', async () => {
		document.getElementById('maestro-submission-notice')?.remove();
		sessionStorage.setItem(
			'maestro:web-desktop:uncertain-submission',
			'Submission rejected for web:takeOrphanedAutoRuns: Channel "web:takeOrphanedAutoRuns" is not available over the web interface.'
		);
		vi.resetModules();
		await import('../../web-desktop/electron-shim');
		expect(document.getElementById('maestro-submission-notice')).toBeNull();

		// v2 builds stored a cue:setActive banner on every phone lock.
		sessionStorage.setItem(
			'maestro:web-desktop:uncertain-submission:v2',
			'Submission uncertainty: connection lost before acknowledgement of cue:setActive.'
		);
		vi.resetModules();
		await import('../../web-desktop/electron-shim');
		expect(document.getElementById('maestro-submission-notice')).toBeNull();

		sessionStorage.setItem(
			'maestro:web-desktop:uncertain-submission:v3',
			'Submission uncertainty: connection lost before acknowledgement of process:spawn.'
		);
		vi.resetModules();
		await import('../../web-desktop/electron-shim');
		expect(document.getElementById('maestro-submission-notice')?.textContent).toContain(
			'process:spawn'
		);
		document.getElementById('maestro-submission-notice')?.remove();
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission');
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v2');
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
	});

	it('raises no banner when background traffic loses its acknowledgement to a phone lock', async () => {
		document.getElementById('maestro-submission-notice')?.remove();
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		// Fired by the renderer on visibility, mount, layout, timers, and counters.
		const background = [
			ipcRenderer.invoke('cue:setActive', false),
			ipcRenderer.invoke('process:resize', 'agent-1', 80, 24),
			ipcRenderer.invoke('autorun:watchFolder', '/docs'),
			ipcRenderer.invoke('stats:record-shortcut-usage', 'newTab'),
			ipcRenderer.invoke('tabNaming:generateTabName', { userMessage: 'hi' }),
			ipcRenderer.invoke('settings:set', 'totalActiveTimeMs', 1234),
			ipcRenderer.invoke('settings:addTotalActiveTimeMs', 1234),
		].map((call) => call.catch((error: unknown) => error));
		await Promise.resolve();
		const next = reconnect(socket);
		const errors = await Promise.all(background);
		expect(errors.every((error) => error instanceof Error)).toBe(true);
		expect(document.getElementById('maestro-submission-notice')).toBeNull();
		expect(sessionStorage.getItem('maestro:web-desktop:uncertain-submission:v3')).toBeNull();
		next.readyState = InertWebSocket.OPEN;
		next.emit('open');
		next.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		await Promise.resolve();
		// None of them touched persistence, so the resume is trusted as-is.
		expect((window as any).__MAESTRO_BRIDGE_STATE__).toBe('connected');
	});

	it('still raises the banner for a setting the user changed', async () => {
		document.getElementById('maestro-submission-notice')?.remove();
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		const toggle = ipcRenderer.invoke('settings:set', 'fontSize', 16);
		const uncertain = expect(toggle).rejects.toThrow('Submission uncertainty');
		await Promise.resolve();
		reconnect(socket);
		await uncertain;
		expect(document.getElementById('maestro-submission-notice')?.textContent).toContain(
			'settings:set'
		);
		document.getElementById('maestro-submission-notice')?.remove();
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
	});

	it('raises no rejection banner for a write the renderer made on its own', async () => {
		document.getElementById('maestro-submission-notice')?.remove();
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		const call = ipcRenderer.invoke('settings:set', 'usageStats', { maxAgents: 3 });
		const rejected = expect(call).rejects.toThrow('Permission denied');
		await Promise.resolve();
		const request = JSON.parse(socket.sent.at(-1)!);
		socket.emit(
			'message',
			frame({
				type: 'bridge.response',
				requestId: request.requestId,
				ok: false,
				error: 'Permission denied',
			})
		);
		await rejected;
		expect(document.getElementById('maestro-submission-notice')).toBeNull();
	});

	it.each(['sessions:getBootstrap', 'cross-agent:consultBudget'])(
		'rejects disconnected %s reads without claiming a submission was lost and without replaying them',
		async (channel) => {
			document.getElementById('maestro-submission-notice')?.remove();
			sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
			const socket = InertWebSocket.instances.at(-1)!;
			socket.readyState = InertWebSocket.OPEN;
			socket.emit('open');
			const query = ipcRenderer.invoke(channel);
			const queryRejected = expect(query).rejects.toThrow('bridge disconnected');
			await Promise.resolve();
			const next = reconnect(socket);
			await queryRejected;
			expect(document.getElementById('maestro-submission-notice')).toBeNull();
			expect(sessionStorage.getItem('maestro:web-desktop:uncertain-submission:v3')).toBeNull();
			await expect(ipcRenderer.invoke('plugins:contributions')).rejects.toThrow(/reconnect/i);
			expect(document.getElementById('maestro-submission-notice')).toBeNull();
			next.readyState = InertWebSocket.OPEN;
			next.emit('open');
			next.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
			expect(
				next.sent.map((data) => JSON.parse(data)).some((packet) => packet.type === 'bridge.invoke')
			).toBe(false);
		}
	);
	it('records disconnected diagnostics locally without rejection, replay, or a submission warning', async () => {
		document.getElementById('maestro-submission-notice')?.remove();
		sessionStorage.removeItem('maestro:web-desktop:uncertain-submission:v3');
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		const next = reconnect(socket);
		const localLog = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await expect(
				ipcRenderer.invoke('logger:log', 'error', 'Disconnected diagnostic', 'OfflineSmoke')
			).resolves.toBeUndefined();
			expect(localLog.mock.calls.some((args) => args.includes('Disconnected diagnostic'))).toBe(
				true
			);
			expect(document.getElementById('maestro-submission-notice')).toBeNull();
			expect(sessionStorage.getItem('maestro:web-desktop:uncertain-submission:v3')).toBeNull();
			next.readyState = InertWebSocket.OPEN;
			next.emit('open');
			next.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
			expect(
				next.sent.map((data) => JSON.parse(data)).some((packet) => packet.channel === 'logger:log')
			).toBe(false);
		} finally {
			localLog.mockRestore();
		}
	});
});

/**
 * Liveness.
 *
 * A suspended mobile socket does not reliably fire `close`: iOS freezes the
 * connection on app switch and screen lock, and the tab can come back with
 * `readyState === OPEN` on a socket whose peer is gone. Every invoke then parks
 * in `pending` forever - no resolve, no reject, no error - so the caller's
 * button silently does nothing. The heartbeat turns that into a `close`, which
 * is the one path that already rejects pending invokes and reconnects.
 */
describe('web-desktop electron-shim bridge heartbeat', () => {
	function liveSocket(): InertWebSocket {
		const ws = InertWebSocket.instances[InertWebSocket.instances.length - 1];
		ws.readyState = InertWebSocket.OPEN;
		ws.emit('open');
		return ws;
	}

	it('probes an open socket with the ping the server already answers', () => {
		const ws = liveSocket();
		const before = ws.sent.length;

		vi.advanceTimersByTime(BRIDGE_HEARTBEAT_INTERVAL_MS);

		const probes = ws.sent.slice(before).filter((f) => JSON.parse(f).type === 'ping');
		expect(probes).toHaveLength(1);
	});

	it('closes a socket that stops answering, so pending invokes are rejected', () => {
		const ws = liveSocket();
		const closesBefore = ws.closeCalls;

		vi.advanceTimersByTime(BRIDGE_HEARTBEAT_INTERVAL_MS);
		expect(ws.closeCalls).toBe(closesBefore);

		// No reply within the budget: whatever readyState claims, nothing is
		// listening on the far end.
		vi.advanceTimersByTime(BRIDGE_PONG_TIMEOUT_MS + 1);
		expect(ws.closeCalls).toBe(closesBefore + 1);
	});

	it('treats ANY inbound frame as proof of life, not just a pong', () => {
		// Making liveness depend on one message type would close a healthy socket
		// whenever a `pong` lost a race with a burst of transcript frames.
		const ws = liveSocket();
		const closesBefore = ws.closeCalls;

		vi.advanceTimersByTime(BRIDGE_HEARTBEAT_INTERVAL_MS);
		ws.emit('message', { data: JSON.stringify({ type: 'agent_output', text: 'hi' }) });
		vi.advanceTimersByTime(BRIDGE_PONG_TIMEOUT_MS + 1);

		expect(ws.closeCalls).toBe(closesBefore);
	});

	it('does not probe a socket that is not open', () => {
		const ws = liveSocket();
		ws.readyState = InertWebSocket.CONNECTING;
		const before = ws.sent.length;

		vi.advanceTimersByTime(BRIDGE_HEARTBEAT_INTERVAL_MS * 2);

		expect(ws.sent.slice(before).filter((f) => JSON.parse(f).type === 'ping')).toHaveLength(0);
	});

	it('disconnects dead sockets after consecutive throttled heartbeat probes instead of deferring forever', () => {
		const ws = liveSocket();
		let fakeNow = Date.now();
		const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
		try {
			// Start first probe; simulate background timer throttling (>BRIDGE_PONG_TIMEOUT_MS + 1000).
			vi.advanceTimersByTime(BRIDGE_HEARTBEAT_INTERVAL_MS);
			fakeNow += BRIDGE_PONG_TIMEOUT_MS + 2000;
			vi.advanceTimersByTime(BRIDGE_PONG_TIMEOUT_MS);
			// First throttled probe is deferred once to give a waking tab a chance.
			expect(ws.closeCalls).toBe(0);
			// Second consecutive throttled probe with zero inbound server frames closes the dead socket.
			fakeNow += BRIDGE_PONG_TIMEOUT_MS + 2000;
			vi.advanceTimersByTime(BRIDGE_PONG_TIMEOUT_MS);
			expect(ws.closeCalls).toBe(1);
			expect(ws.closeCodes).toEqual([4000]);
		} finally {
			nowSpy.mockRestore();
		}
	});

	it('coalesces coincident wake events onto a healthy <2s CONNECTING socket and retries immediately if an online-flagged handshake fails', () => {
		const initial = InertWebSocket.instances[0];
		expect(initial.readyState).toBe(InertWebSocket.CONNECTING);
		// Rapid wake burst while the initial socket is <2s old must not abort the handshake.
		window.dispatchEvent(new Event('online'));
		document.dispatchEvent(new Event('visibilitychange'));
		window.dispatchEvent(new Event('pageshow'));
		window.dispatchEvent(new Event('online'));
		expect(initial.closeCalls).toBe(0);
		expect(InertWebSocket.instances).toHaveLength(1);
		// If that socket was started on a dead network right before `online` fired,
		// its failure must trigger an immediate (0ms) reconnect instead of exponential backoff.
		initial.emit('close', { code: 1006 });
		vi.advanceTimersByTime(0);
		expect(InertWebSocket.instances).toHaveLength(2);
	});

	it('reconciles a lost save acknowledgement even when retained events resume', async () => {
		const frame = (packet: Record<string, unknown>) => ({ data: JSON.stringify(packet) });
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		const save = ipcRenderer.invoke('sessions:setMany', [{ id: 'accepted-without-ack' }]);
		const uncertain = expect(save).rejects.toThrow('Submission uncertainty');
		await Promise.resolve();
		socket.emit('close');
		await vi.advanceTimersByTimeAsync(1000);
		await uncertain;
		const next = InertWebSocket.instances.at(-1)!;
		expect(next).not.toBe(socket);
		next.readyState = InertWebSocket.OPEN;
		next.emit('open');
		next.emit('message', frame({ type: 'connected', bridgeEpoch: 'run-2', resumed: true }));
		expect(window.location.reload).not.toHaveBeenCalled();
		await expect(
			ipcRenderer.invoke('sessions:setMany', [{ id: 'unsafe-overwrite' }])
		).rejects.toBeInstanceOf(Error);
		expect(
			next.sent
				.map((data) => JSON.parse(data))
				.filter((packet) => packet.channel === 'sessions:setMany')
		).toEqual([]);
		await vi.advanceTimersByTimeAsync(0);
		expect((window as any).__MAESTRO_BRIDGE_STATE__).toBe('connected');
	});

	it('strips trailing undefined args and marks interior undefined indices in bridge.invoke', () => {
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', {
			data: JSON.stringify({ type: 'connected', bridgeEpoch: 'run-undef' }),
		});

		const before = socket.sent.length;
		const req1 = ipcRenderer.invoke(
			'agentSessions:read',
			'antigravity',
			'C:/repo',
			'session-1',
			{ limit: 20 },
			undefined
		);
		const req2 = ipcRenderer.invoke(
			'agentSessions:read',
			'antigravity',
			undefined,
			'session-2',
			undefined
		);
		req1.catch(() => {});
		req2.catch(() => {});

		const frames = socket.sent.slice(before).map((raw) => JSON.parse(raw));
		expect(frames[0]).toMatchObject({
			type: 'bridge.invoke',
			channel: 'agentSessions:read',
			args: ['antigravity', 'C:/repo', 'session-1', { limit: 20 }],
		});
		expect(frames[0].undefinedArgIndices).toBeUndefined();

		expect(frames[1]).toMatchObject({
			type: 'bridge.invoke',
			channel: 'agentSessions:read',
			args: ['antigravity', null, 'session-2'],
			undefinedArgIndices: [1],
		});
	});

	it('routes logger:log through the guarded local-diagnostic fallback from both send and invoke', async () => {
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const socket = InertWebSocket.instances.at(-1)!;
			// While disconnected/connecting, neither invoke nor send transmits logger:log over WS.
			await ipcRenderer.invoke('logger:log', 'warn', 'offline invoke', 'Ctx');
			ipcRenderer.send('logger:log', 'warn', 'offline send', 'Ctx');
			await Promise.resolve();
			expect(socket.sent).toEqual([]);
			expect(warnSpy).toHaveBeenCalledWith('[bridge:local]', 'offline invoke', 'Ctx', undefined);
			expect(warnSpy).toHaveBeenCalledWith('[bridge:local]', 'offline send', 'Ctx', undefined);
			expect(errorSpy).not.toHaveBeenCalled();

			// Once connected, both invoke('logger:log') and send('logger:log') use one-way bridge.send.
			socket.readyState = InertWebSocket.OPEN;
			socket.emit('open');
			socket.emit('message', {
				data: JSON.stringify({ type: 'connected', bridgeEpoch: 'run-log' }),
			});
			const before = socket.sent.length;
			const p = ipcRenderer.invoke('logger:log', 'info', 'online invoke', 'Ctx');
			ipcRenderer.send('logger:log', 'info', 'online send', 'Ctx');
			ipcRenderer.send('tabs:aiTabClosed', 'agent-1', 'tab-1');
			const frames = socket.sent.slice(before).map((raw) => JSON.parse(raw));
			expect(frames).toHaveLength(3);
			expect(frames[0]).toEqual({
				type: 'bridge.send',
				channel: 'logger:log',
				args: ['info', 'online invoke', 'Ctx'],
			});
			expect(frames[1]).toEqual({
				type: 'bridge.send',
				channel: 'logger:log',
				args: ['info', 'online send', 'Ctx'],
			});
			expect(frames[2]).toEqual({
				type: 'bridge.send',
				channel: 'tabs:aiTabClosed',
				args: ['agent-1', 'tab-1'],
			});
			// Resolves immediately with no bridge.response round trip.
			await p;
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			warnSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
});

describe('request timeouts for Local Models', () => {
	it.each([
		'localModels:download',
		'localModels:resume',
		'localModels:runtimes:install',
		'localModels:server:installEngine',
	])('lets the transfer %s run for hours, not the two minutes a mutation gets', (channel) => {
		expect(requestTimeoutMs(channel)).toBeGreaterThanOrEqual(60 * 60_000);
	});

	it.each(['localModels:runTask', 'localModels:dictation:transcribe', 'localModels:verify'])(
		'gives model work like %s ten minutes',
		(channel) => {
			expect(requestTimeoutMs(channel)).toBe(600_000);
		}
	);

	it('keeps the ordinary read timeout for a Local Models read', () => {
		expect(requestTimeoutMs('localModels:list')).toBe(requestTimeoutMs('settings:getAll'));
	});
});

describe('links from the browser', () => {
	it('opens shell:openExternal in this browser and never asks the host', async () => {
		const open = vi.spyOn(window, 'open').mockReturnValue(null);
		const socket = InertWebSocket.instances.at(-1)!;
		const before = socket.sent.length;
		// An earlier test's lost submission leaves its notice up; only a notice this
		// link raises counts here.
		document.getElementById('maestro-submission-notice')?.remove();
		try {
			await ipcRenderer.invoke('shell:openExternal', 'mailto:someone@example.com');
			expect(open).toHaveBeenCalledWith(
				'mailto:someone@example.com',
				'_blank',
				'noopener,noreferrer'
			);
			expect(socket.sent.slice(before).map((data) => JSON.parse(data).channel)).not.toContain(
				'shell:openExternal'
			);
			expect(document.getElementById('maestro-submission-notice')).toBeNull();
		} finally {
			open.mockRestore();
		}
	});
});

describe('browser relay channels and submission notice placement', () => {
	it.each([
		'browser:relayFrame',
		'browser:relayOpen',
		'browser:relayClose',
		'browser:relayInput',
		'browser:relayAction',
	])('does not raise a submission notice when %s loses connection mid-flight', async (channel) => {
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', {
			data: JSON.stringify({ type: 'connected', bridgeEpoch: 'run-relay' }),
		});
		document.getElementById('maestro-submission-notice')?.remove();

		const pending = ipcRenderer.invoke(channel, 'lease-1');
		const settled = pending.catch(() => {});
		await Promise.resolve();
		socket.emit('close', { code: 1006 });
		await settled;

		expect(document.getElementById('maestro-submission-notice')).toBeNull();
	});

	it('renders genuine submission uncertainty notices as a compact top-right toast', async () => {
		const socket = InertWebSocket.instances.at(-1)!;
		socket.readyState = InertWebSocket.OPEN;
		socket.emit('open');
		socket.emit('message', {
			data: JSON.stringify({ type: 'connected', bridgeEpoch: 'run-toast' }),
		});
		document.getElementById('maestro-submission-notice')?.remove();

		const pending = ipcRenderer.invoke('process:spawn', {});
		const rejected = expect(pending).rejects.toThrow('Submission uncertainty');
		await Promise.resolve();
		socket.emit('close', { code: 1006 });
		await rejected;

		const notice = document.getElementById('maestro-submission-notice');
		expect(notice).not.toBeNull();
		expect(notice?.style.top).toBe('12px');
		expect(notice?.style.right).toBe('12px');
		expect(notice?.style.bottom).toBe('');
		expect(notice?.style.maxWidth).toBe('420px');
		expect(notice?.textContent).toContain('process:spawn');
		expect(notice?.querySelector('button')?.textContent).toBe('Dismiss');
	});
});
