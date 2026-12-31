import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserWindow } from 'electron';
type Handler = (...args: unknown[]) => unknown;
type Guest = EventEmitter & {
	debugger: { isAttached: () => boolean; sendCommand: ReturnType<typeof vi.fn> };
};
type WindowFixture = { width: number; height: number; webContents: Guest };
type OwnerFixture = EventEmitter & {
	isDestroyed: () => boolean;
	webContents: {
		id: number;
		isDestroyed: () => boolean;
		setBackgroundThrottling: ReturnType<typeof vi.fn>;
		send: (channel: string, payload: { requestId: string }) => void;
	};
};

const ipc = vi.hoisted(() => ({
	handlers: new Map<string, Handler>(),
	listeners: new Map<string, Handler>(),
	windows: [] as WindowFixture[],
	native: null as (Guest & { id: number }) | null,
	nativeSession: {},
	sessions: new Map<string, unknown>(),
}));
const { openBrowserPartition } = vi.hoisted(() => ({
	openBrowserPartition: vi.fn(
		async (_partition: string): Promise<Record<string, unknown>> => ({ route: 'local' })
	),
}));
const tunnelIcons = vi.hoisted(() => ({
	isBrowserPartitionTunneled: vi.fn(() => false),
	browserPartitionAttachProblem: vi.fn((): string | null => null),
	fetchBrowserPartitionIcon: vi.fn(async (): Promise<string | null> => null),
}));
vi.mock('../../../main/browser-tunnel', () => ({ openBrowserPartition, ...tunnelIcons }));
// One session per partition, as in Electron.
const sessionOf = (partition: string) => {
	const known = ipc.sessions.get(partition) ?? {
		setPermissionRequestHandler: vi.fn(),
		setPermissionCheckHandler: vi.fn(),
	};
	ipc.sessions.set(partition, known);
	return known;
};
vi.mock('electron', () => ({
	webContents: { fromId: (id: number) => (ipc.native?.id === id ? ipc.native : null) },
	session: { fromPartition: () => ipc.nativeSession },
	ipcMain: {
		handle: (channel: string, handler: Handler) => ipc.handlers.set(channel, handler),
		on: (channel: string, listener: Handler) => ipc.listeners.set(channel, listener),
	},
	BrowserWindow: class extends EventEmitter {
		static getAllWindows = () => ipc.windows;
		width: number;
		height: number;
		webContents: Guest;
		constructor(options: { width: number; height: number; webPreferences: { partition: string } }) {
			super();
			this.width = options.width;
			this.height = options.height;
			this.webContents = Object.assign(new EventEmitter(), {
				id: ipc.windows.length + 2,
				isDestroyed: () => false,
				setFrameRate: vi.fn(),
				startPainting: vi.fn(),
				stopPainting: vi.fn(),
				invalidate: () =>
					queueMicrotask(() =>
						this.webContents.emit(
							'paint',
							{},
							{},
							{
								isEmpty: () => false,
								toJPEG: () => Buffer.from(`${this.width}x${this.height}`),
							}
						)
					),
				session: sessionOf(options.webPreferences.partition),
				loadURL: vi.fn().mockResolvedValue(undefined),
				getURL: () => 'https://example.com',
				getTitle: () => 'Shared page',
				isLoading: () => false,
				isLoadingMainFrame: () => false,
				getZoomFactor: () => 1,
				navigationHistory: { canGoBack: () => false, canGoForward: () => false },
				debugger: { isAttached: () => true, sendCommand: vi.fn().mockResolvedValue(undefined) },
			});
			ipc.windows.push(this);
		}
		isDestroyed() {
			return false;
		}
		destroy = vi.fn();
		setContentSize(width: number, height: number) {
			this.width = width;
			this.height = height;
		}
	},
}));
vi.mock('../../../main/app-lifecycle/guest-webview-security', () => ({
	attachBrowserPageSecurity: vi.fn(),
	hardenBrowserTabSession: vi.fn(),
	isAllowedBrowserTabUrl: (url: string) => url.startsWith('https://'),
}));

import { hardenBrowserTabSession } from '../../../main/app-lifecycle/guest-webview-security';
import { closeBrowserPages } from '../../../main/browser/browser-pages';
import {
	closeBrowserRelayClient,
	registerBrowserRelayHandlers,
} from '../../../main/browser/browser-relay';

const target = { sessionId: 'session', tabId: 'tab' };
const remote = { type: 'bridge', clientId: 'lite' };
const nativeSize = { width: 1200, height: 800 };
const remoteSize = { width: 640, height: 480 };
let owner: OwnerFixture;
let interval: ReturnType<typeof setInterval>;
const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> =>
	ipc.handlers.get(channel)!(...args);

beforeEach(() => {
	ipc.handlers.clear();
	ipc.listeners.clear();
	ipc.windows.length = 0;
	ipc.sessions.clear();
	ipc.native = null;
	owner = Object.assign(new EventEmitter(), {
		isDestroyed: () => false,
		webContents: {
			id: 1,
			isDestroyed: () => false,
			setBackgroundThrottling: vi.fn(),
			send: (channel: string, payload: { requestId: string; sessionId?: string }) => {
				if (channel === 'browser:relayRequest')
					ipc.listeners.get('browser:relayResponse')!(
						{ sender: owner.webContents },
						payload.requestId,
						{
							ok: true,
							initialUrl: 'https://example.com',
							webContentsId: ipc.native?.id,
							partition: `persist:maestro-browser-session-${payload.sessionId}`,
						}
					);
			},
		},
	});
	const original = globalThis.setInterval;
	vi.spyOn(globalThis, 'setInterval').mockImplementation(((
		...args: Parameters<typeof setInterval>
	) => {
		interval = original(...args);
		return interval;
	}) as typeof setInterval);
	// Electron is replaced only at the native boundary; production relay and page queues run unchanged.
	const hostWindow = owner as unknown as BrowserWindow;
	registerBrowserRelayHandlers({ getMainWindow: () => hostWindow });
	invoke('browser:relayReady', { sender: owner.webContents }, true);
});
afterEach(() => {
	closeBrowserRelayClient(remote.clientId);
	clearInterval(interval);
	vi.restoreAllMocks();
});

describe('shared host browser page', () => {
	it.each([1, 2, 2.5])(
		'attaches the live native guest and maps input at device pixel ratio %s',
		async (pixelRatio) => {
			const pixelRatioRead = vi.fn().mockResolvedValue(pixelRatio);
			const capturePage = vi.fn().mockResolvedValue({
				isEmpty: () => false,
				getSize: () => nativeSize,
				toJPEG: () => Buffer.from('native frame'),
			});
			const loadURL = vi.fn();
			ipc.native = Object.assign(new EventEmitter(), {
				id: 42,
				hostWebContents: owner.webContents,
				session: ipc.nativeSession,
				getType: () => 'webview',
				isDestroyed: () => false,
				getURL: () => 'https://example.com/form',
				getTitle: () => 'Unsaved form',
				isLoading: () => false,
				isLoadingMainFrame: () => false,
				getZoomFactor: () => 1,
				navigationHistory: { canGoBack: () => true, canGoForward: () => false },
				capturePage,
				executeJavaScriptInIsolatedWorld: pixelRatioRead,
				loadURL,
				debugger: { isAttached: () => true, sendCommand: vi.fn().mockResolvedValue(undefined) },
			});
			const lease = await invoke('browser:relayOpen', remote, target, remoteSize);
			expect(ipc.windows).toHaveLength(0);
			expect(await invoke('browser:relayFrame', remote, lease, remoteSize)).toMatchObject({
				...nativeSize,
				url: 'https://example.com/form',
				dataUrl: expect.any(String),
				// Frame pixels per page CSS pixel: a client crops and scrolls by it.
				page: {
					scale: nativeSize.width / Math.round(nativeSize.width / pixelRatio),
					loading: false,
					loads: 0,
				},
			});
			await invoke('browser:relayInput', remote, lease, { type: 'text', text: 'continue form' });
			expect(ipc.native.debugger.sendCommand).toHaveBeenCalledWith('Input.insertText', {
				text: 'continue form',
			});
			ipc.native.emit('did-start-navigation', {}, 'https://example.com/form2', false, true);
			pixelRatioRead.mockRejectedValueOnce(new Error('Navigation interrupted the ratio read'));
			await expect(invoke('browser:relayFrame', remote, lease, remoteSize)).rejects.toThrow(
				'Navigation interrupted'
			);
			const scaledSize = { width: 2560, height: 1440 };
			const resize = vi.fn().mockReturnValue({
				getSize: () => scaledSize,
				toJPEG: () => Buffer.from('scaled frame'),
			});
			capturePage.mockResolvedValueOnce({
				isEmpty: () => false,
				getSize: () => ({ width: 3840, height: 2160 }),
				toJPEG: () => Buffer.from('large frame'),
				resize,
			} as Awaited<ReturnType<typeof capturePage>>);
			expect(await invoke('browser:relayFrame', remote, lease, remoteSize)).toMatchObject(
				scaledSize
			);
			expect(resize).toHaveBeenCalledWith(scaledSize);
			await invoke('browser:relayInput', remote, lease, {
				type: 'mouseWheel',
				x: 2500,
				y: 1400,
				deltaX: 0,
				deltaY: 120,
			});
			expect(ipc.native.debugger.sendCommand).toHaveBeenLastCalledWith(
				'Input.dispatchMouseEvent',
				expect.objectContaining({
					type: 'mouseWheel',
					x: Math.round(3750 / pixelRatio),
					y: Math.round(2100 / pixelRatio),
					deltaY: 120,
				})
			);
			await invoke('browser:relayClose', remote, lease);
			expect(loadURL).not.toHaveBeenCalled();
			expect(capturePage).toHaveBeenCalledTimes(3);
			// Native guests retain the desktop keep-alive lifetime. After the host
			// unmounts one, an attached remote view can reopen its URL offscreen.
			const reopened = await invoke('browser:relayOpen', remote, target, remoteSize);
			ipc.native.emit('destroyed');
			ipc.native = null;
			expect(await invoke('browser:relayFrame', remote, reopened, remoteSize)).toMatchObject(
				remoteSize
			);
			expect(ipc.windows).toHaveLength(1);
		}
	);

	it.each(['owner', 'partition', 'type'] as const)(
		'refuses native guest identity with the wrong %s',
		async (field) => {
			ipc.native = Object.assign(new EventEmitter(), {
				id: 42,
				isDestroyed: () => false,
				hostWebContents: field === 'owner' ? { id: 99 } : owner.webContents,
				session: field === 'partition' ? {} : ipc.nativeSession,
				getType: () => (field === 'type' ? 'window' : 'webview'),
				debugger: { isAttached: () => true, sendCommand: vi.fn() },
			});
			await expect(invoke('browser:relayOpen', remote, target, remoteSize)).rejects.toThrow(
				'does not belong'
			);
			expect(ipc.windows).toHaveLength(0);
		}
	);

	it('keeps the visible host viewport while Lite requests different frame sizes', async () => {
		const native = { sender: owner.webContents };
		await invoke('browser:pageOpen', native, target, 'host-view', nativeSize);
		await invoke('browser:pageFrame', native, target, 'host-view', nativeSize);
		const lease = await invoke('browser:relayOpen', remote, target, remoteSize);
		expect(await invoke('browser:relayFrame', remote, lease, remoteSize)).toMatchObject(nativeSize);
		const resized = { width: 1400, height: 900 };
		expect(await invoke('browser:pageFrame', native, target, 'host-view', resized)).toMatchObject(
			resized
		);
		expect(ipc.windows[0]).toMatchObject(resized);
		invoke('browser:pageSuspend', native, target, 'host-view');
		expect(await invoke('browser:relayFrame', remote, lease, remoteSize)).toMatchObject(remoteSize);
	});

	it('counts finished loads in the frame, so a client sees a reload faster than its polling', async () => {
		const lease = await invoke('browser:relayOpen', remote, target, remoteSize);
		expect(await invoke('browser:relayFrame', remote, lease, remoteSize)).toMatchObject({
			page: { scale: 1, loading: false, loads: 0 },
		});
		ipc.windows[0].webContents.emit('did-finish-load');
		expect(await invoke('browser:relayFrame', remote, lease, remoteSize)).toMatchObject({
			page: { loads: 1 },
		});
	});

	it('rejects queued remote input after disconnect without cancelling the host input ahead of it', async () => {
		const lease = await invoke('browser:relayOpen', remote, target, remoteSize);
		const pending = Promise.withResolvers<void>();
		const send = ipc.windows[0].webContents.debugger.sendCommand;
		send.mockImplementationOnce(() => pending.promise);
		const hostInput = invoke('browser:pageInput', { sender: owner.webContents }, target, {
			type: 'text',
			text: 'host',
		});
		await nextTurn();
		const remoteInput = invoke('browser:relayInput', remote, lease, {
			type: 'text',
			text: 'stale remote',
		});
		const result = remoteInput.then(
			() => null,
			(error: Error) => error
		);
		await nextTurn();
		closeBrowserRelayClient(remote.clientId);
		pending.resolve();
		await hostInput;
		expect(await result).toMatchObject({ message: expect.stringContaining('lease expired') });
		expect(send.mock.calls).toEqual([['Input.insertText', { text: 'host' }]]);
	});

	it('opens no page while the tunnel to its machine is down', async () => {
		openBrowserPartition.mockResolvedValueOnce({
			route: 'remote',
			routeKey: 'remote:r1',
			machine: 'Build box',
			state: 'down',
			error: 'ssh exited',
		});
		const native = { sender: owner.webContents };
		await expect(
			invoke('browser:pageOpen', native, target, 'host-view', nativeSize)
		).rejects.toThrow('The browser tunnel to Build box is down: ssh exited');
		expect(ipc.windows).toHaveLength(0);
	});

	it('opens no page when its route changed after the tunnel answered', async () => {
		tunnelIcons.browserPartitionAttachProblem.mockReturnValueOnce('its route is not in place');
		await expect(
			invoke('browser:pageOpen', { sender: owner.webContents }, target, 'v', nativeSize)
		).rejects.toThrow('not in place');
		expect(ipc.windows).toHaveLength(0);
	});

	it('hands the app window the icon of a tunneled page as data, never its URL', async () => {
		const sent = vi.spyOn(owner.webContents, 'send');
		await invoke('browser:pageOpen', { sender: owner.webContents }, target, 'v', nativeSize);
		const guest = ipc.windows[0].webContents;
		const url = 'http://localhost:3000/favicon.ico';
		tunnelIcons.isBrowserPartitionTunneled.mockReturnValueOnce(true);
		tunnelIcons.fetchBrowserPartitionIcon.mockResolvedValueOnce('data:image/png;base64,AA==');
		sent.mockClear();
		guest.emit('page-favicon-updated', {}, [url]);
		await nextTurn();
		expect(sent).toHaveBeenCalledTimes(1);
		expect(sent.mock.calls[0][1]).toMatchObject({
			type: 'page-favicon-updated',
			state: { favicon: 'data:image/png;base64,AA==' },
		});
		expect(JSON.stringify(sent.mock.calls)).not.toContain(url);

		// An icon that is already data needs no machine.
		const inline = 'data:image/svg+xml,<svg/>';
		guest.emit('page-favicon-updated', {}, [inline]);
		expect(sent.mock.calls.at(-1)?.[1]).toMatchObject({ state: { favicon: inline } });
	});

	it('closes only the offscreen pages of the session whose route changes', async () => {
		const native = { sender: owner.webContents };
		await invoke('browser:pageOpen', native, target, 'v', nativeSize);
		await invoke('browser:pageOpen', native, { ...target, tabId: 'second' }, 'v', nativeSize);
		await invoke('browser:pageOpen', native, { ...target, sessionId: 'other' }, 'v', nativeSize);
		const [mine, second, other] = ipc.windows as (WindowFixture & {
			destroy: ReturnType<typeof vi.fn>;
			webContents: { session: Electron.Session };
		})[];
		closeBrowserPages(mine.webContents.session);
		expect(mine.destroy).toHaveBeenCalledOnce();
		expect(second.destroy).toHaveBeenCalledOnce();
		expect(other.destroy).not.toHaveBeenCalled();
	});

	it('puts an offscreen page under the browser-tab permission policy of its tab session (RC-F10)', async () => {
		vi.mocked(hardenBrowserTabSession).mockClear();
		await invoke(
			'browser:pageOpen',
			{ sender: owner.webContents },
			target,
			'host-view',
			nativeSize
		);

		const { session } = ipc.windows[0].webContents as unknown as {
			session: {
				setPermissionRequestHandler: ReturnType<typeof vi.fn>;
				setPermissionCheckHandler: ReturnType<typeof vi.fn>;
			};
		};
		expect(hardenBrowserTabSession).toHaveBeenCalledTimes(1);
		expect(hardenBrowserTabSession).toHaveBeenCalledWith(session);
		// The page installs no handler of its own, which would replace the one the
		// tab's webview shares on this session.
		expect(session.setPermissionRequestHandler).not.toHaveBeenCalled();
		expect(session.setPermissionCheckHandler).not.toHaveBeenCalled();
	});

	it('closes a live page and treats a page that is already gone as closed (MAESTRO-17P)', async () => {
		const native = { sender: owner.webContents };
		// Never opened: nothing to close, and nothing to report.
		await expect(invoke('browser:pageClose', native, target)).resolves.toBeUndefined();

		await invoke('browser:pageOpen', native, target, 'host-view', nativeSize);
		const window = ipc.windows[0] as WindowFixture & { destroy: ReturnType<typeof vi.fn> };
		await invoke('browser:pageClose', native, target);
		expect(window.destroy).toHaveBeenCalledTimes(1);

		// The tab's guest unmounted before the renderer's close arrived, which
		// drops the page entry. The close must still settle cleanly.
		window.webContents.emit('destroyed');
		await expect(invoke('browser:pageClose', native, target)).resolves.toBeUndefined();
		expect(window.destroy).toHaveBeenCalledTimes(1);
	});

	it('reads devicePixelRatio live on every native capture while deduplicating identical frames by revision', async () => {
		let currentDpr = 2;
		const pixelRatioRead = vi.fn().mockImplementation(async () => currentDpr);
		let jpegPayload = Buffer.from('same-frame');
		const capturePage = vi.fn().mockImplementation(async () => ({
			isEmpty: () => false,
			getSize: () => nativeSize,
			toJPEG: () => jpegPayload,
		}));
		ipc.native = Object.assign(new EventEmitter(), {
			id: 42,
			hostWebContents: owner.webContents,
			session: ipc.nativeSession,
			getType: () => 'webview',
			isDestroyed: () => false,
			getURL: () => 'https://example.com/steady',
			getTitle: () => 'Steady',
			isLoading: () => false,
			isLoadingMainFrame: () => false,
			getZoomFactor: () => 1,
			navigationHistory: { canGoBack: () => false, canGoForward: () => false },
			capturePage,
			executeJavaScriptInIsolatedWorld: pixelRatioRead,
			loadURL: vi.fn(),
			debugger: { isAttached: () => true, sendCommand: vi.fn().mockResolvedValue(undefined) },
		});
		const lease = await invoke('browser:relayOpen', remote, target, remoteSize);
		const first = (await invoke('browser:relayFrame', remote, lease, remoteSize)) as {
			frameRevision: number;
			dataUrl: string;
			unchanged?: boolean;
		};
		expect(first.frameRevision).toBe(1);
		expect(first.dataUrl).toContain('data:image/jpeg;base64,');
		expect(first.unchanged).toBeUndefined();
		expect(pixelRatioRead).toHaveBeenCalledTimes(1);

		// Identical bytes + matching lastFrameRevision -> unchanged: true, while DPR is still read live
		// so zoom changes take effect even without a zoom-changed event or physical size change.
		currentDpr = 1.5;
		const second = (await invoke(
			'browser:relayFrame',
			remote,
			lease,
			remoteSize,
			first.frameRevision
		)) as { frameRevision: number; dataUrl: string; unchanged?: boolean };
		expect(second.frameRevision).toBe(1);
		expect(second.unchanged).toBe(true);
		expect(second.dataUrl).toBe('');
		expect(pixelRatioRead).toHaveBeenCalledTimes(2);

		// Input mapping reflects the live updated DPR immediately.
		await invoke('browser:relayInput', remote, lease, {
			type: 'mouseWheel',
			x: 600,
			y: 400,
			deltaX: 0,
			deltaY: 60,
		});
		expect(ipc.native.debugger.sendCommand).toHaveBeenLastCalledWith(
			'Input.dispatchMouseEvent',
			expect.objectContaining({
				x: Math.round(600 / 1.5),
				y: Math.round(400 / 1.5),
			})
		);

		// Changing bytes bumps frameRevision and returns fresh dataUrl.
		jpegPayload = Buffer.from('updated-frame');
		const third = (await invoke(
			'browser:relayFrame',
			remote,
			lease,
			remoteSize,
			first.frameRevision
		)) as { frameRevision: number; dataUrl: string; unchanged?: boolean };
		expect(third.frameRevision).toBe(2);
		expect(third.unchanged).toBeUndefined();
		expect(third.dataUrl).toContain('data:image/jpeg;base64,');
		expect(pixelRatioRead).toHaveBeenCalledTimes(3);
	});
});
