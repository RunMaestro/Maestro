/**
 * The Live mode controller: the ONE switch behind the Left Bar LIVE pill
 * (`live:set`), the raw `live:startServer|stopServer|disableAll` channels, and
 * `maestro-cli live on|off`. These tests drive it against a fake web server and
 * check that `set()` makes the same server calls the pill always made, stays
 * idempotent, runs single-flight, and tells every window the result.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../shared/cli-server-discovery', () => ({
	deleteCliServerInfo: vi.fn(),
}));

// The stable link talks to runmaestro.ai; never let a test reach the network.
vi.mock('../../../main/utils/fetchWithTimeout', () => ({
	fetchWithTimeout: vi.fn(async () => ({ ok: true, status: 200 })),
}));

import {
	createLiveModeController,
	getLiveModeController,
	setLiveModeController,
	rememberedLivePort,
	LIVE_LAST_PORT_KEY,
	LIVE_MODE_WAS_ON_KEY,
	REMOTE_CONTROL_WAS_ON_KEY,
	REMOTE_CONTROL_NAMED_TUNNEL_KEY,
	WEB_HTTPS_KEY,
	type LiveModeControllerDeps,
} from '../../../main/web-server/live-mode';
// A new tunnel address works at once here; the wait has its own test.
vi.mock('../../../main/web-server/tunnel-address', () => ({
	waitForTunnelAddress: vi.fn(async () => {}),
}));

import { deleteCliServerInfo } from '../../../shared/cli-server-discovery';
import { fetchWithTimeout } from '../../../main/utils/fetchWithTimeout';
import {
	REMOTE_CONTROL_STABLE_LINK_KEY,
	resetStableLinkForTests,
} from '../../../main/web-server/stable-link';
import type { WebServer } from '../../../main/web-server/WebServer';
import type { TunnelHealth } from '../../../shared/liveMode';
import { DEFAULT_WEB_HTTPS_PORT } from '../../../shared/webHttps';

interface FakeServer {
	lan: boolean;
	active: boolean;
	token: string;
	port: number;
	liveSessions: Array<{ sessionId: string }>;
	start: ReturnType<typeof vi.fn>;
	stop: ReturnType<typeof vi.fn>;
	isActive: () => boolean;
	isLanAccessible: () => boolean;
	getSecureUrl: () => string;
	getPort: () => number;
	getSecurityToken: () => string;
	getLiveSessions: () => Array<{ sessionId: string }>;
	setSessionOffline: ReturnType<typeof vi.fn>;
	httpsPort: number | null;
	startHttps: ReturnType<typeof vi.fn>;
	stopHttps: ReturnType<typeof vi.fn>;
	getHttps: () => { port: number; fingerprint: string; certificatePath: string } | null;
}

const HTTPS_OFF = {
	enabled: false,
	port: DEFAULT_WEB_HTTPS_PORT,
	url: null,
	fingerprint: null,
	certificatePath: null,
};

let serial = 0;

function fakeServer(lan: boolean, active = false): FakeServer {
	serial += 1;
	const server: FakeServer = {
		lan,
		active,
		token: `token-${serial}`,
		port: 9000 + serial,
		liveSessions: [],
		start: vi.fn(async () => {
			server.active = true;
			return { port: server.port, token: server.token, url: server.getSecureUrl() };
		}),
		stop: vi.fn(async () => {
			server.active = false;
		}),
		isActive: () => server.active,
		isLanAccessible: () => server.lan,
		getSecureUrl: () => `http://192.168.1.5:${server.port}/${server.token}`,
		getPort: () => server.port,
		getSecurityToken: () => server.token,
		getLiveSessions: () => server.liveSessions,
		setSessionOffline: vi.fn(),
		httpsPort: null,
		startHttps: vi.fn(async (port: number) => {
			server.httpsPort = port;
		}),
		stopHttps: vi.fn(async () => {
			server.httpsPort = null;
		}),
		getHttps: () =>
			server.httpsPort === null
				? null
				: { port: server.httpsPort, fingerprint: 'AA:BB', certificatePath: '/data/cert.pem' },
	};
	return server;
}

function harness(
	initial: FakeServer | null = null,
	settings: Record<string, unknown> = {},
	machine: Record<string, unknown> = {}
) {
	let current: FakeServer | null = initial;
	const created: FakeServer[] = [];
	const establishedListeners: Array<(url: string) => void> = [];
	const stateListeners: Array<() => void> = [];
	const deps = {
		getWebServer: vi.fn(() => current as unknown as WebServer | null),
		setWebServer: vi.fn((server: WebServer | null) => {
			current = server as unknown as FakeServer | null;
		}),
		createWebServer: vi.fn((options?: { lanAccess?: boolean }) => {
			const server = fakeServer(options?.lanAccess === true);
			created.push(server);
			return server as unknown as WebServer;
		}),
		settingsStore: {
			get: vi.fn((key: string, fallback?: unknown) => (key in settings ? settings[key] : fallback)),
			set: vi.fn((key: string, value: unknown) => {
				settings[key] = value;
			}),
		} as unknown as LiveModeControllerDeps['settingsStore'],
		ensureCliServer: vi.fn(async () => true),
		publishCliDiscovery: vi.fn(),
		tunnel: {
			start: vi.fn(
				async (_port: number): Promise<{ success: boolean; url?: string; error?: string }> => ({
					success: true,
					url: 'https://abc.trycloudflare.com',
				})
			),
			stop: vi.fn(async () => {}),
			getStatus: vi.fn(
				(): {
					isRunning: boolean;
					url: string | null;
					error: string | null;
					health?: TunnelHealth | null;
				} => ({ isRunning: false, url: null, error: null })
			),
			onEstablished: vi.fn((listener: (url: string) => void) => {
				establishedListeners.push(listener);
				return () => {};
			}),
			onStateChanged: vi.fn((listener: () => void) => {
				stateListeners.push(listener);
				return () => {};
			}),
		},
		machineLocalStore: {
			get: vi.fn((key: string) => machine[key] as boolean | undefined),
			set: vi.fn((key: string, value: boolean) => {
				machine[key] = value;
			}),
		},
		accessRevokers: [vi.fn(async () => 2), vi.fn(async () => 1)],
		onStateChanged: vi.fn(),
		onSettingChanged: vi.fn(),
	};
	const controller = createLiveModeController(deps);
	return {
		controller,
		deps,
		created,
		machine,
		current: () => current,
		established: (url: string) => establishedListeners.forEach((listener) => listener(url)),
		tunnelChanged: () => stateListeners.forEach((listener) => listener()),
	};
}

describe('createLiveModeController', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe('getStatus', () => {
		it('reports off with no server', () => {
			const { controller } = harness();
			expect(controller.getStatus()).toEqual({
				live: false,
				url: null,
				remoteControl: false,
				remoteControlUrl: null,
				namedTunnel: null,
				stableLink: null,
				https: HTTPS_OFF,
				revision: 0,
			});
		});

		it('reports off while only the loopback CLI server runs', () => {
			const { controller } = harness(fakeServer(false, true));
			expect(controller.getStatus()).toMatchObject({ live: false, url: null });
		});

		it('reports on, with the LAN URL, while a LAN server runs', () => {
			const server = fakeServer(true, true);
			const { controller } = harness(server);
			expect(controller.getStatus()).toMatchObject({ live: true, url: server.getSecureUrl() });
		});

		it('reads Remote Control from the tunnel, and treats a throwing tunnel as off', () => {
			const server = fakeServer(true, true);
			const { controller, deps } = harness(server);
			deps.tunnel.getStatus.mockReturnValue({
				isRunning: true,
				url: 'https://abc.trycloudflare.com',
				error: null,
			});
			// The public URL carries the server's token path, as the LAN URL does.
			expect(controller.getStatus()).toMatchObject({
				remoteControl: true,
				remoteControlUrl: `https://abc.trycloudflare.com/${server.token}`,
			});
			deps.tunnel.getStatus.mockImplementation(() => {
				throw new Error('no tunnel manager');
			});
			expect(controller.getStatus()).toMatchObject({
				remoteControl: false,
				remoteControlUrl: null,
				namedTunnel: null,
			});
		});

		it('reports why Remote Control is down', () => {
			const { controller, deps } = harness();
			deps.tunnel.getStatus.mockReturnValue({ isRunning: false, url: null, error: 'exited' });
			expect(controller.getStatus()).toMatchObject({
				remoteControl: false,
				remoteControlError: 'exited',
			});
		});
	});

	it('pushes a tunnel that goes unreachable on its own, with its health', () => {
		const { deps, tunnelChanged } = harness(fakeServer(true, true));
		const health: TunnelHealth = {
			state: 'down',
			connections: 0,
			detail: '0 edge connections',
			lastCheckedAt: 1,
			downSince: 1,
			restarts: 0,
			lastRestartAt: null,
			lastRestartReason: null,
		};
		deps.tunnel.getStatus.mockReturnValue({
			isRunning: true,
			url: 'https://abc.trycloudflare.com',
			error: null,
			health,
		});

		tunnelChanged();

		expect(deps.onStateChanged).toHaveBeenCalledWith(
			expect.objectContaining({ remoteControl: true, remoteControlHealth: health })
		);
	});

	describe('set(true)', () => {
		it('creates and starts a LAN server, publishes discovery, and broadcasts', async () => {
			const { controller, deps, created } = harness();

			const result = await controller.set(true);

			expect(deps.createWebServer).toHaveBeenCalledWith({ lanAccess: true });
			expect(created).toHaveLength(1);
			expect(created[0].start).toHaveBeenCalledTimes(1);
			expect(deps.publishCliDiscovery).toHaveBeenCalledWith(created[0].port, created[0].token);
			expect(result).toMatchObject({
				success: true,
				changed: true,
				status: { live: true, url: created[0].getSecureUrl(), revision: 1 },
			});
			expect(deps.onStateChanged).toHaveBeenCalledWith({
				live: true,
				url: created[0].getSecureUrl(),
				remoteControl: false,
				remoteControlUrl: null,
				namedTunnel: null,
				stableLink: null,
				https: HTTPS_OFF,
			});
		});

		it('replaces the loopback CLI server with a LAN server', async () => {
			const loopback = fakeServer(false, true);
			const { controller, deps, current } = harness(loopback);

			await controller.set(true);

			expect(loopback.stop).toHaveBeenCalledTimes(1);
			expect(deps.setWebServer).toHaveBeenCalledWith(null);
			expect(current()?.lan).toBe(true);
			expect(current()?.active).toBe(true);
		});

		it('is a no-op while Live is already on, so the token never rotates', async () => {
			const server = fakeServer(true, true);
			const { controller, deps } = harness(server);

			const result = await controller.set(true);

			expect(result).toMatchObject({ success: true, changed: false, status: { revision: 0 } });
			expect(server.stop).not.toHaveBeenCalled();
			expect(deps.createWebServer).not.toHaveBeenCalled();
			expect(deps.onStateChanged).not.toHaveBeenCalled();
		});

		it('never starts the tunnel', async () => {
			const { controller, deps } = harness();
			await controller.set(true);
			expect(deps.tunnel.start).not.toHaveBeenCalled();
			expect(deps.tunnel.stop).not.toHaveBeenCalled();
		});

		it('runs two concurrent switches single-flight: one server, one start', async () => {
			const { controller, deps, created } = harness();

			const [first, second] = await Promise.all([controller.set(true), controller.set(true)]);

			expect(deps.createWebServer).toHaveBeenCalledTimes(1);
			expect(created[0].start).toHaveBeenCalledTimes(1);
			expect(first.changed).toBe(true);
			expect(second.changed).toBe(false);
		});

		it('reports a failed start, records lastError, and still broadcasts', async () => {
			const { controller, deps } = harness();
			deps.createWebServer.mockImplementationOnce(() => {
				const server = fakeServer(true);
				server.start.mockRejectedValue(new Error('EADDRINUSE'));
				return server as unknown as WebServer;
			});

			const result = await controller.set(true);

			expect(result).toMatchObject({
				success: false,
				changed: true,
				error: 'EADDRINUSE',
				status: { live: false, revision: 1, lastError: 'EADDRINUSE' },
			});
			expect(deps.onStateChanged).toHaveBeenCalledWith({
				live: false,
				url: null,
				remoteControl: false,
				remoteControlUrl: null,
				namedTunnel: null,
				stableLink: null,
				https: HTTPS_OFF,
			});

			// The next success clears the error.
			const retry = await controller.set(true);
			expect(retry.success).toBe(true);
			expect(retry.status.lastError).toBeUndefined();
			expect(retry.status.revision).toBe(2);
		});
	});

	describe('set(false)', () => {
		it('stops the tunnel first, takes sessions offline, stops the server, and restores the CLI server', async () => {
			const server = fakeServer(true, true);
			server.liveSessions = [{ sessionId: 'a' }, { sessionId: 'b' }];
			const { controller, deps, current } = harness(server);
			const order: string[] = [];
			deps.tunnel.stop.mockImplementation(async () => {
				order.push('tunnel');
			});
			server.stop.mockImplementation(async () => {
				order.push('server');
				server.active = false;
			});
			deps.ensureCliServer.mockImplementation(async () => {
				order.push('cli');
				return true;
			});

			const result = await controller.set(false);

			expect(order).toEqual(['tunnel', 'server', 'cli']);
			expect(server.setSessionOffline).toHaveBeenCalledWith('a');
			expect(server.setSessionOffline).toHaveBeenCalledWith('b');
			expect(deleteCliServerInfo).toHaveBeenCalled();
			expect(current()).toBeNull();
			expect(result).toMatchObject({
				success: true,
				changed: true,
				status: { live: false, url: null, revision: 1 },
			});
			expect(deps.onStateChanged).toHaveBeenCalledWith({
				live: false,
				url: null,
				remoteControl: false,
				remoteControlUrl: null,
				namedTunnel: null,
				stableLink: null,
				https: HTTPS_OFF,
			});
		});

		it('still stops the server when the tunnel fails to stop', async () => {
			const server = fakeServer(true, true);
			const { controller, deps } = harness(server);
			deps.tunnel.stop.mockRejectedValue(new Error('tunnel stuck'));

			const result = await controller.set(false);

			expect(server.stop).toHaveBeenCalled();
			expect(result.success).toBe(true);
		});

		it('is a no-op while Live is already off', async () => {
			const loopback = fakeServer(false, true);
			const { controller, deps } = harness(loopback);

			const result = await controller.set(false);

			expect(result).toMatchObject({ success: true, changed: false });
			expect(loopback.stop).not.toHaveBeenCalled();
			expect(deps.tunnel.stop).not.toHaveBeenCalled();
			expect(deps.onStateChanged).not.toHaveBeenCalled();
		});
	});

	describe('raw switches', () => {
		it('startServer rotates a running LAN server unless Persistent Web Link is on', async () => {
			const server = fakeServer(true, true);
			const { controller, deps } = harness(server);

			await controller.startServer();

			expect(server.stop).toHaveBeenCalled();
			expect(deps.createWebServer).toHaveBeenCalledWith({ lanAccess: true });
		});

		it('startServer keeps a running LAN server when Persistent Web Link is on', async () => {
			const server = fakeServer(true, true);
			const { controller, deps } = harness(server, { persistentWebLink: true });

			const result = await controller.startServer();

			expect(server.stop).not.toHaveBeenCalled();
			expect(deps.createWebServer).not.toHaveBeenCalled();
			expect(deps.publishCliDiscovery).toHaveBeenCalledWith(server.port, server.token);
			expect(result).toEqual({ success: true, url: server.getSecureUrl() });
		});

		it('two concurrent startServer calls leave exactly one server listening', async () => {
			const { controller, created } = harness();

			await Promise.all([controller.startServer(), controller.startServer()]);

			expect(created.filter((server) => server.active)).toHaveLength(1);
		});

		it('stopServer stops the server and restores the CLI server', async () => {
			const server = fakeServer(true, true);
			const { controller, deps, current } = harness(server);

			expect(await controller.stopServer()).toEqual({ success: true });
			expect(server.stop).toHaveBeenCalled();
			expect(current()).toBeNull();
			expect(deps.ensureCliServer).toHaveBeenCalled();
			expect(deps.tunnel.stop).not.toHaveBeenCalled();
		});

		it('disableAll with no server only restores the CLI server', async () => {
			const { controller, deps } = harness();
			expect(await controller.disableAll()).toEqual({ success: true, count: 0 });
			expect(deps.ensureCliServer).toHaveBeenCalled();
		});

		it('every raw switch advances the revision and broadcasts', async () => {
			const { controller, deps } = harness();
			await controller.startServer();
			await controller.stopServer();
			expect(controller.getStatus().revision).toBe(2);
			expect(deps.onStateChanged).toHaveBeenCalledTimes(2);
		});
	});
});

describe('Persistent Web Link across a restart', () => {
	const TOKEN = 'persisted-token';

	beforeEach(() => {
		vi.clearAllMocks();
	});

	/** Settings that outlive a launch, as the settings file does. */
	function memoryStore(initial: Record<string, unknown>) {
		const values = new Map<string, unknown>(Object.entries(initial));
		const store = {
			get: (key: string, fallback?: unknown) => (values.has(key) ? values.get(key) : fallback),
			set: (key: string, value: unknown) => {
				values.set(key, value);
			},
		} as unknown as LiveModeControllerDeps['settingsStore'];
		return { values, store };
	}

	/**
	 * One run of the app over `memory`. The fake factory does what the real one
	 * does for a LAN server: it binds the remembered port and reuses the
	 * persistent token. A port in `takenPorts` refuses to bind.
	 */
	function launch(
		memory: ReturnType<typeof memoryStore>,
		options: { takenPorts?: number[]; startError?: Error } = {}
	) {
		let current: FakeServer | null = null;
		const created: FakeServer[] = [];
		const onStateChanged = vi.fn();
		const createWebServer = vi.fn((serverOptions?: { lanAccess?: boolean }) => {
			const server = fakeServer(serverOptions?.lanAccess === true);
			const remembered = server.lan ? rememberedLivePort(memory.store) : null;
			if (remembered !== null) server.port = remembered;
			if (memory.values.get('persistentWebLink')) server.token = TOKEN;
			if (options.startError) {
				server.start = vi.fn().mockRejectedValue(options.startError);
			} else if (options.takenPorts?.includes(server.port)) {
				const wanted = server.port;
				server.start = vi.fn(async () => {
					throw Object.assign(new Error(`listen EADDRINUSE :::${wanted}`), {
						code: 'EADDRINUSE',
					});
				});
			}
			created.push(server);
			return server as unknown as WebServer;
		});
		const controller = createLiveModeController({
			getWebServer: () => current as unknown as WebServer | null,
			setWebServer: (server) => {
				current = server as unknown as FakeServer | null;
			},
			createWebServer,
			settingsStore: memory.store,
			ensureCliServer: async () => true,
			publishCliDiscovery: vi.fn(),
			tunnel: {
				start: async () => ({ success: true, url: 'https://abc.trycloudflare.com' }),
				stop: async () => {},
				getStatus: () => ({ isRunning: false, url: null, error: null }),
			},
			onStateChanged,
		});
		return { controller, created, createWebServer, onStateChanged, current: () => current };
	}

	it('comes back on at the same URL after a quit and relaunch (update restart)', async () => {
		const memory = memoryStore({ persistentWebLink: true, webAuthToken: TOKEN });
		const first = launch(memory);
		const before = await first.controller.set(true);
		expect(before.success).toBe(true);

		// Quitting stops the server without a Live switch, so the memory stays.
		const second = launch(memory);
		expect(await second.controller.restorePersistent()).toEqual({ restored: true });

		const status = second.controller.getStatus();
		expect(status.live).toBe(true);
		expect(status.url).toBe(before.status.url);
		expect(second.onStateChanged).toHaveBeenCalledWith(
			expect.objectContaining({ live: true, url: before.status.url })
		);
	});

	it('stays off after a relaunch when the user turned Live off first', async () => {
		const memory = memoryStore({ persistentWebLink: true, webAuthToken: TOKEN });
		const first = launch(memory);
		await first.controller.set(true);
		await first.controller.set(false);
		expect(memory.values.get(LIVE_MODE_WAS_ON_KEY)).toBe(false);

		const second = launch(memory);
		expect(await second.controller.restorePersistent()).toEqual({ restored: false });
		expect(second.createWebServer).not.toHaveBeenCalled();
		expect(second.onStateChanged).not.toHaveBeenCalled();
	});

	it('stopServer clears the memory too, so launch leaves Live off', async () => {
		const memory = memoryStore({ persistentWebLink: true, webAuthToken: TOKEN });
		const first = launch(memory);
		await first.controller.startServer();
		expect(memory.values.get(LIVE_MODE_WAS_ON_KEY)).toBe(true);
		await first.controller.stopServer();
		expect(memory.values.get(LIVE_MODE_WAS_ON_KEY)).toBe(false);
	});

	it('does not restore Live when the link is not persistent', async () => {
		const memory = memoryStore({ persistentWebLink: false });
		const first = launch(memory);
		await first.controller.set(true);

		const second = launch(memory);
		expect(await second.controller.restorePersistent()).toEqual({ restored: false });
		expect(second.current()).toBeNull();
	});

	it('leaves the start to the renderer when the web interface auto-starts', async () => {
		const run = launch(
			memoryStore({
				persistentWebLink: true,
				webInterfaceAutoStart: true,
				[LIVE_MODE_WAS_ON_KEY]: true,
			})
		);
		expect(await run.controller.restorePersistent()).toEqual({ restored: false });
		expect(run.current()).toBeNull();
	});

	it('does nothing while Live is already on', async () => {
		const memory = memoryStore({ persistentWebLink: true, webAuthToken: TOKEN });
		const run = launch(memory);
		await run.controller.set(true);
		run.onStateChanged.mockClear();

		expect(await run.controller.restorePersistent()).toEqual({ restored: false });
		expect(run.created).toHaveLength(1);
		expect(run.created[0].start).toHaveBeenCalledOnce();
		expect(run.onStateChanged).not.toHaveBeenCalled();
	});

	it('starts on a new port, and remembers it, when the old port was taken', async () => {
		const memory = memoryStore({
			persistentWebLink: true,
			webAuthToken: TOKEN,
			[LIVE_MODE_WAS_ON_KEY]: true,
			[LIVE_LAST_PORT_KEY]: 51234,
		});
		const run = launch(memory, { takenPorts: [51234] });

		expect(await run.controller.restorePersistent()).toEqual({ restored: true });

		const server = run.current();
		expect(run.created).toHaveLength(2);
		expect(server?.getPort()).not.toBe(51234);
		expect(memory.values.get(LIVE_LAST_PORT_KEY)).toBe(server?.getPort());
		expect(server?.getSecurityToken()).toBe(TOKEN);
	});

	it('does not retry other start failures on a new port', async () => {
		const memory = memoryStore({
			persistentWebLink: true,
			webAuthToken: TOKEN,
			[LIVE_LAST_PORT_KEY]: 51234,
		});
		const run = launch(memory, { startError: new Error('setup failed') });

		expect(await run.controller.startServer()).toEqual({ success: false, error: 'setup failed' });
		expect(run.createWebServer).toHaveBeenCalledOnce();
		expect(memory.values.get(LIVE_LAST_PORT_KEY)).toBe(51234);
	});

	it('reports why a launch-time restore failed', async () => {
		const memory = memoryStore({ persistentWebLink: true, [LIVE_MODE_WAS_ON_KEY]: true });
		const run = launch(memory, { startError: new Error('setup failed') });

		expect(await run.controller.restorePersistent()).toEqual({
			restored: false,
			error: 'setup failed',
		});
	});
});

describe('Remote Control', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('refuses to start while Live is off, without touching the tunnel', async () => {
		// Only the loopback CLI server runs: tunneling it would publish the CLI's
		// control channel to the internet.
		const { controller, deps } = harness(fakeServer(false, true));
		const result = await controller.startRemoteControl();

		expect(result).toMatchObject({ success: false, status: { live: false } });
		expect(result.error).toMatch(/Live mode is off/);
		expect(deps.tunnel.start).not.toHaveBeenCalled();
	});

	it('tunnels the LAN server port and answers with the tokenized URL', async () => {
		const server = fakeServer(true, true);
		const { controller, deps } = harness(server);
		const result = await controller.startRemoteControl();

		expect(deps.tunnel.start).toHaveBeenCalledWith(server.port, null);
		expect(result).toMatchObject({
			success: true,
			url: `https://abc.trycloudflare.com/${server.token}`,
		});
		expect(deps.onStateChanged).toHaveBeenCalledTimes(1);
		expect(controller.getStatus().revision).toBe(1);
	});

	it('reports a tunnel failure as the switch error', async () => {
		const { controller, deps } = harness(fakeServer(true, true));
		deps.tunnel.start.mockResolvedValue({ success: false, error: 'cloudflared is not installed' });

		const result = await controller.startRemoteControl();
		expect(result).toMatchObject({ success: false, error: 'cloudflared is not installed' });
		expect(controller.getStatus().lastError).toBe('cloudflared is not installed');
	});

	it('stops the tunnel and leaves Live on', async () => {
		const server = fakeServer(true, true);
		const { controller, deps } = harness(server);
		const result = await controller.stopRemoteControl();

		expect(deps.tunnel.stop).toHaveBeenCalledTimes(1);
		expect(server.stop).not.toHaveBeenCalled();
		expect(result).toMatchObject({ success: true, status: { live: true } });
	});

	it('waits for a Live switch already in flight before starting', async () => {
		const { controller, deps } = harness();
		const order: string[] = [];
		deps.tunnel.start.mockImplementation(async () => {
			order.push(`tunnel:${controller.getStatus().live}`);
			return { success: true, url: 'https://abc.trycloudflare.com' };
		});

		await Promise.all([controller.set(true), controller.startRemoteControl()]);
		// Queued behind the Live start, so it sees the LAN server and goes ahead.
		expect(order).toEqual(['tunnel:true']);
	});
});

describe('Remote Control across a restart', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	// Every switch runs on one queue, so a no-op switch resolves only after the
	// restore it queued behind has settled.
	const flush = (controller: { set: (live: boolean) => Promise<unknown> }) => controller.set(true);

	it('remembers Remote Control on this machine when it starts and forgets it when it stops', async () => {
		const { controller, machine } = harness(fakeServer(true, true));

		await controller.startRemoteControl();
		expect(machine[REMOTE_CONTROL_WAS_ON_KEY]).toBe(true);

		await controller.stopRemoteControl();
		expect(machine[REMOTE_CONTROL_WAS_ON_KEY]).toBe(false);
	});

	it('turning Live off forgets Remote Control', async () => {
		const { controller, machine } = harness(
			fakeServer(true, true),
			{},
			{
				[REMOTE_CONTROL_WAS_ON_KEY]: true,
			}
		);

		await controller.set(false);

		expect(machine[REMOTE_CONTROL_WAS_ON_KEY]).toBe(false);
	});

	it('a supervised reconnect remembers Remote Control and tells every window', async () => {
		const { deps, machine, established } = harness(fakeServer(true, true));

		established('https://late.trycloudflare.com');

		expect(machine[REMOTE_CONTROL_WAS_ON_KEY]).toBe(true);
		expect(deps.onStateChanged).toHaveBeenCalledTimes(1);
	});

	it('the Persistent Web Link restore at launch brings the tunnel back', async () => {
		const { controller, deps } = harness(
			null,
			{ persistentWebLink: true, [LIVE_MODE_WAS_ON_KEY]: true },
			{ [REMOTE_CONTROL_WAS_ON_KEY]: true }
		);

		expect(await controller.restorePersistent()).toEqual({ restored: true });
		await flush(controller);

		expect(deps.tunnel.start).toHaveBeenCalledTimes(1);
	});

	it('the renderer start-at-launch brings the tunnel back when auto-start was on at launch', async () => {
		const { controller, deps } = harness(
			null,
			{ webInterfaceAutoStart: true },
			{ [REMOTE_CONTROL_WAS_ON_KEY]: true }
		);

		await controller.set(true, { restoreRemoteControl: 'auto-start' });
		await flush(controller);

		expect(deps.tunnel.start).toHaveBeenCalledTimes(1);
	});

	it('ignores the auto-start request when auto-start was turned on after launch', async () => {
		const settings: Record<string, unknown> = { webInterfaceAutoStart: false };
		const { controller, deps } = harness(null, settings, { [REMOTE_CONTROL_WAS_ON_KEY]: true });
		settings.webInterfaceAutoStart = true;

		await controller.set(true, { restoreRemoteControl: 'auto-start' });
		await flush(controller);

		expect(deps.tunnel.start).not.toHaveBeenCalled();
	});

	it('does not start the tunnel when Remote Control was off at the last run', async () => {
		const { controller, deps } = harness(null, { webInterfaceAutoStart: true });

		await controller.set(true, { restoreRemoteControl: 'auto-start' });
		await flush(controller);

		expect(deps.tunnel.start).not.toHaveBeenCalled();
	});

	it('only the first Live start of a run decides: a plain start spends it', async () => {
		const { controller, deps } = harness(
			null,
			{ webInterfaceAutoStart: true },
			{ [REMOTE_CONTROL_WAS_ON_KEY]: true }
		);

		await controller.startServer();
		await controller.startServer({ restoreRemoteControl: 'auto-start' });
		await flush(controller);

		expect(deps.tunnel.start).not.toHaveBeenCalled();
	});

	it('a Live off queued behind the restore leaves the tunnel off', async () => {
		const { controller, deps } = harness(
			null,
			{ webInterfaceAutoStart: true },
			{ [REMOTE_CONTROL_WAS_ON_KEY]: true }
		);

		const on = controller.set(true, { restoreRemoteControl: 'auto-start' });
		const off = controller.set(false);
		await Promise.all([on, off]);
		await controller.set(false);

		expect(deps.tunnel.start).not.toHaveBeenCalled();
	});
});

describe('Named tunnel', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	const TUNNEL_TOKEN = btoa(
		JSON.stringify({
			a: '0123456789abcdef0123456789abcdef',
			t: '11111111-2222-3333-4444-555555555555',
			s: 'c2VjcmV0LXNlY3JldC1zZWNyZXQ=',
		})
	);

	it('runs the named tunnel saved on this machine, at its fixed hostname', async () => {
		const server = fakeServer(true, true);
		const { controller, deps } = harness(
			server,
			{},
			{ [REMOTE_CONTROL_NAMED_TUNNEL_KEY]: { hostname: 'maestro.example.com', tunnel: 'maestro' } }
		);
		deps.tunnel.start.mockResolvedValue({ success: true, url: 'https://maestro.example.com' });

		const result = await controller.startRemoteControl();

		expect(deps.tunnel.start).toHaveBeenCalledWith(server.port, {
			hostname: 'maestro.example.com',
			tunnel: 'maestro',
		});
		expect(result).toMatchObject({
			success: true,
			url: `https://maestro.example.com/${server.token}`,
		});
	});

	it('falls back to a quick tunnel when the saved named tunnel is malformed', async () => {
		const server = fakeServer(true, true);
		const { controller, deps } = harness(
			server,
			{},
			{ [REMOTE_CONTROL_NAMED_TUNNEL_KEY]: { hostname: 'nope' } }
		);

		await controller.startRemoteControl();

		expect(deps.tunnel.start).toHaveBeenCalledWith(server.port, null);
	});

	it('saves a valid tunnel on this machine and reports it without the token', async () => {
		const server = fakeServer(true, true);
		const { controller, deps, machine } = harness(server);

		const result = await controller.setNamedTunnel({
			hostname: 'https://Maestro.example.com/',
			tunnel: TUNNEL_TOKEN,
		});

		expect(machine[REMOTE_CONTROL_NAMED_TUNNEL_KEY]).toEqual({
			hostname: 'maestro.example.com',
			tunnel: TUNNEL_TOKEN,
		});
		expect(result).toMatchObject({
			success: true,
			namedTunnel: {
				hostname: 'maestro.example.com',
				kind: 'token',
				name: null,
				service: `http://127.0.0.1:${server.port}`,
			},
		});
		expect(result.tunnel).toBeUndefined();
		expect(JSON.stringify(result)).not.toContain(TUNNEL_TOKEN);
		// Not running, so nothing restarts; every window still hears the change.
		expect(deps.tunnel.start).not.toHaveBeenCalled();
		expect(deps.onStateChanged).toHaveBeenCalledWith(
			expect.objectContaining({ namedTunnel: result.namedTunnel })
		);
	});

	it('refuses bad input and leaves the saved tunnel alone', async () => {
		const { controller, deps } = harness(fakeServer(true, true));

		const result = await controller.setNamedTunnel({
			hostname: 'abc.trycloudflare.com',
			tunnel: 'maestro',
		});

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/public hostname/);
		expect(deps.machineLocalStore.set).not.toHaveBeenCalled();
	});

	it('moves a running tunnel onto the new setting at once', async () => {
		const server = fakeServer(true, true);
		const { controller, deps } = harness(server);
		deps.tunnel.getStatus.mockReturnValue({
			isRunning: true,
			url: 'https://old.trycloudflare.com',
			error: null,
		});
		deps.tunnel.start.mockResolvedValue({ success: true, url: 'https://maestro.example.com' });

		const result = await controller.setNamedTunnel({
			hostname: 'maestro.example.com',
			tunnel: 'maestro',
		});

		expect(deps.tunnel.start).toHaveBeenCalledWith(server.port, {
			hostname: 'maestro.example.com',
			tunnel: 'maestro',
		});
		expect(result.tunnel).toEqual({
			success: true,
			url: `https://maestro.example.com/${server.token}`,
		});
	});

	it('clears the tunnel with null, back to quick tunnels', async () => {
		const { controller, machine } = harness(
			fakeServer(true, true),
			{},
			{ [REMOTE_CONTROL_NAMED_TUNNEL_KEY]: { hostname: 'maestro.example.com', tunnel: 'maestro' } }
		);

		const result = await controller.setNamedTunnel(null);

		expect(machine[REMOTE_CONTROL_NAMED_TUNNEL_KEY]).toBeNull();
		expect(result).toMatchObject({ success: true, namedTunnel: null });
		expect(controller.getStatus().namedTunnel).toBeNull();
	});

	it('summarizes the saved tunnel with no service while Live is off', () => {
		const { controller } = harness(
			null,
			{},
			{
				[REMOTE_CONTROL_NAMED_TUNNEL_KEY]: { hostname: 'maestro.example.com', tunnel: 'maestro' },
			}
		);

		const expected = {
			hostname: 'maestro.example.com',
			kind: 'name',
			name: 'maestro',
			service: null,
		};
		expect(controller.getNamedTunnel()).toEqual(expected);
		expect(controller.getStatus().namedTunnel).toEqual(expected);
	});
});

describe('disconnectAll (a stolen web link)', () => {
	const OLD_TOKEN = '11111111-1111-4111-8111-111111111111';

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('replaces the saved token before it revokes access and destroys the connections', async () => {
		const settings: Record<string, unknown> = { persistentWebLink: true, webAuthToken: OLD_TOKEN };
		const server = fakeServer(true, true);
		const { controller, deps, current } = harness(server, settings);
		const tokenSeenBy: Record<string, unknown> = {};
		deps.accessRevokers[0].mockImplementation(async () => {
			tokenSeenBy.revoke = settings.webAuthToken;
			return 1;
		});
		server.stop.mockImplementation(async () => {
			tokenSeenBy.stop = settings.webAuthToken;
			expect(deps.accessRevokers[1]).toHaveBeenCalled();
			server.active = false;
		});

		expect(await controller.disconnectAll()).toEqual({ success: true });

		expect(settings.webAuthToken).not.toBe(OLD_TOKEN);
		expect(tokenSeenBy).toEqual({ revoke: settings.webAuthToken, stop: settings.webAuthToken });
		expect(server.stop).toHaveBeenCalledExactlyOnceWith({ force: true });
		expect(current()).not.toBe(server);
		expect(controller.getStatus()).toMatchObject({ live: true, revision: 1 });
	});

	it('brings Remote Control back on the new server only when it was on', async () => {
		const { controller, deps, current } = harness(fakeServer(true, true));
		await controller.disconnectAll();
		expect(deps.tunnel.start).not.toHaveBeenCalled();

		deps.tunnel.getStatus.mockReturnValue({
			isRunning: true,
			url: 'https://abc.trycloudflare.com',
			error: null,
		});
		await controller.disconnectAll();
		expect(deps.tunnel.stop).toHaveBeenCalledOnce();
		expect(deps.tunnel.start).toHaveBeenCalledExactlyOnceWith(current()!.port, null);
	});

	it('works while Live is off, and leaves it off', async () => {
		const settings = { webAuthToken: OLD_TOKEN };
		const { controller, deps } = harness(fakeServer(false, true), settings);
		expect(await controller.disconnectAll()).toEqual({ success: true });
		expect(settings.webAuthToken).not.toBe(OLD_TOKEN);
		expect(deps.ensureCliServer).toHaveBeenCalledOnce();
		expect(controller.getStatus().live).toBe(false);
	});

	it('keeps Live off when the new token cannot be saved, so the old link stays dead', async () => {
		const server = fakeServer(true, true);
		const { controller, deps, created } = harness(server, {
			persistentWebLink: true,
			webAuthToken: OLD_TOKEN,
		});
		vi.mocked(deps.settingsStore.set).mockImplementation((key: string) => {
			if (key === 'webAuthToken') throw new Error('disk full');
		});

		const result = await controller.disconnectAll();

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/new access token could not be saved/);
		expect(server.stop).toHaveBeenCalledOnce();
		expect(created).toEqual([]);
		expect(controller.getStatus().live).toBe(false);
	});

	it('still disconnects everyone when one kind of access cannot be revoked, and says so', async () => {
		const server = fakeServer(true, true);
		const { controller, deps } = harness(server);
		deps.accessRevokers[0].mockRejectedValue(new Error('no store'));

		const result = await controller.disconnectAll();

		expect(result).toMatchObject({ success: false, error: expect.stringContaining('no store') });
		expect(deps.accessRevokers[1]).toHaveBeenCalledOnce();
		expect(server.stop).toHaveBeenCalledOnce();
		expect(controller.getStatus().live).toBe(true);
	});
});

describe('Live mode controller registry', () => {
	it('returns the registered controller, and null once cleared', () => {
		const { controller } = harness();
		setLiveModeController(controller);
		expect(getLiveModeController()).toBe(controller);
		setLiveModeController(null);
		expect(getLiveModeController()).toBeNull();
	});
});

describe('stable link (one fixed address through runmaestro.ai)', () => {
	const SLUG = '3f2a9c1e-7b4d-4e8f-9a6b-1c2d3e4f5a6b-AbCdEfGhIjKlMnOpQrStUvWx';
	const KEY = 'k'.repeat(43);
	const fetchMock = vi.mocked(fetchWithTimeout);
	const saved = () => ({ [REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY } });
	const persistent = { persistentWebLink: true };

	function bodies() {
		return fetchMock.mock.calls.map(([url, init]) => ({
			url,
			method: init?.method,
			body: JSON.parse(String(init?.body)),
		}));
	}

	beforeEach(() => {
		vi.clearAllMocks();
		resetStableLinkForTests();
		fetchMock.mockResolvedValue({ ok: true, status: 200 } as Response);
	});

	it('reports nothing while the stable link is off', () => {
		const { controller } = harness(fakeServer(true, true), persistent);
		expect(controller.getStableLink()).toBeNull();
		expect(controller.getStatus().stableLink).toBeNull();
	});

	it('builds the link with the access token in the fragment, and no write key', () => {
		const server = fakeServer(true, true);
		const { controller } = harness(server, persistent, saved());

		expect(controller.getStableLink()).toEqual({
			url: `https://runmaestro.ai/r/${SLUG}#${server.token}`,
			slug: SLUG,
			blocker: null,
			lastPublish: null,
			addressPending: false,
		});
		expect(JSON.stringify(controller.getStatus())).not.toContain(KEY);
	});

	it('uses the saved token while Live is off, and warns when the link will not survive a restart', () => {
		const token = '7d7f7162-614c-43e2-bb8a-8a8123c2f56a';
		expect(
			harness(null, { ...persistent, webAuthToken: token }, saved()).controller.getStableLink()?.url
		).toBe(`https://runmaestro.ai/r/${SLUG}#${token}`);
		expect(
			harness(null, { persistentWebLink: false }, saved()).controller.getStableLink()
		).toMatchObject({ url: null, blocker: 'persistent-link-off' });
	});

	it('flags a named tunnel, which already has a fixed address', () => {
		const { controller } = harness(fakeServer(true, true), persistent, {
			...saved(),
			[REMOTE_CONTROL_NAMED_TUNNEL_KEY]: { hostname: 'maestro.example.com', tunnel: 'maestro' },
		});
		expect(controller.getStableLink()?.blocker).toBe('named-tunnel');
	});

	it('turns on: saves a new identity on this machine and publishes the running tunnel', async () => {
		const server = fakeServer(true, true);
		const { controller, deps, machine } = harness(server, persistent);
		deps.tunnel.getStatus.mockReturnValue({
			isRunning: true,
			url: 'https://brave-fox.trycloudflare.com',
			error: null,
		});

		const result = await controller.setStableLink('on');

		const identity = machine[REMOTE_CONTROL_STABLE_LINK_KEY] as { slug: string; key: string };
		expect(identity.slug).toMatch(/^[0-9a-f-]{36}-[A-Za-z0-9]{24}$/);
		expect(result).toMatchObject({
			success: true,
			stableLink: { url: `https://runmaestro.ai/r/${identity.slug}#${server.token}` },
		});
		expect(bodies()).toEqual([
			{
				url: `https://runmaestro.ai/api/relay/${identity.slug}`,
				method: 'PUT',
				body: { key: identity.key, origin: 'https://brave-fox.trycloudflare.com' },
			},
		]);
		// The publish settles later; every window hears that too.
		await vi.waitFor(
			() =>
				expect(deps.onStateChanged).toHaveBeenLastCalledWith(
					expect.objectContaining({
						stableLink: expect.objectContaining({
							lastPublish: expect.objectContaining({ ok: true }),
						}),
					})
				),
			{ interval: 5 }
		);
	});

	it('turning on also turns on the Persistent Web Link, keeping the running token', async () => {
		const server = fakeServer(true, true);
		const settings: Record<string, unknown> = { persistentWebLink: false };
		const { controller, deps } = harness(server, settings);

		const result = await controller.setStableLink('on');

		expect(settings.persistentWebLink).toBe(true);
		expect(settings.webAuthToken).toBe(server.token);
		expect(deps.onSettingChanged.mock.calls).toEqual([[{ key: 'persistentWebLink', value: true }]]);
		expect(result).toMatchObject({ success: true, stableLink: { blocker: null } });
		expect(result.stableLink?.url).toContain(`#${server.token}`);
	});

	it('turning on while Live is off sets only the flag: the next start mints the token', async () => {
		const settings: Record<string, unknown> = { persistentWebLink: false };
		const { controller, deps } = harness(null, settings);

		await controller.setStableLink('on');

		expect(settings.persistentWebLink).toBe(true);
		expect(deps.settingsStore.set).not.toHaveBeenCalledWith('webAuthToken', expect.anything());
	});

	it('never saves the loopback CLI server token', async () => {
		const settings: Record<string, unknown> = { persistentWebLink: false };
		const { controller, deps } = harness(fakeServer(false, true), settings);

		await controller.setStableLink('on');

		expect(settings.persistentWebLink).toBe(true);
		expect(deps.settingsStore.set).not.toHaveBeenCalledWith('webAuthToken', expect.anything());
	});

	it('does not turn on the stable link when the Persistent Web Link cannot be saved', async () => {
		const settings: Record<string, unknown> = { persistentWebLink: false };
		const { controller, deps, machine } = harness(fakeServer(true, true), settings);
		vi.mocked(deps.settingsStore.set).mockImplementationOnce(() => {
			throw new Error('disk full');
		});

		const result = await controller.setStableLink('on');

		expect(result).toMatchObject({ success: false, error: expect.stringMatching(/disk full/) });
		expect(machine[REMOTE_CONTROL_STABLE_LINK_KEY]).toBeUndefined();
		expect(settings.persistentWebLink).toBe(false);
		expect(deps.onSettingChanged).not.toHaveBeenCalled();
	});

	it('leaves an already-on Persistent Web Link and its token alone', async () => {
		const { controller, deps } = harness(fakeServer(true, true), { ...persistent });

		await controller.setStableLink('on');

		expect(deps.settingsStore.set).not.toHaveBeenCalled();
		expect(deps.onSettingChanged).not.toHaveBeenCalled();
	});

	it('at launch, turns on the Persistent Web Link for a link saved without one', async () => {
		const settings: Record<string, unknown> = { persistentWebLink: false };
		const { controller, deps } = harness(null, settings, saved());

		await controller.restorePersistent();

		expect(settings.persistentWebLink).toBe(true);
		expect(deps.onSettingChanged.mock.calls).toEqual([[{ key: 'persistentWebLink', value: true }]]);
	});

	it('turning on again keeps the same link', async () => {
		const { controller, deps } = harness(fakeServer(true, true), persistent, saved());

		expect((await controller.setStableLink('on')).stableLink?.slug).toBe(SLUG);
		expect(deps.machineLocalStore.set).not.toHaveBeenCalled();
	});

	it('turns off: runmaestro.ai forgets the link before this machine does', async () => {
		const { controller, machine } = harness(fakeServer(true, true), persistent, saved());

		const result = await controller.setStableLink('off');

		expect(bodies()).toEqual([
			{ url: `https://runmaestro.ai/api/relay/${SLUG}`, method: 'DELETE', body: { key: KEY } },
		]);
		expect(machine[REMOTE_CONTROL_STABLE_LINK_KEY]).toBeNull();
		expect(result).toEqual({ success: true, stableLink: null });
	});

	it('keeps the link and says so when runmaestro.ai cannot be reached to remove it', async () => {
		fetchMock.mockRejectedValueOnce(new Error('offline'));
		const { controller, deps } = harness(fakeServer(true, true), persistent, saved());

		const result = await controller.setStableLink('off');

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/still works/);
		expect(result.stableLink?.slug).toBe(SLUG);
		expect(deps.machineLocalStore.set).not.toHaveBeenCalled();
	});

	it('rotates: removes the old link and makes a new one', async () => {
		const { controller } = harness(fakeServer(true, true), persistent, saved());

		const result = await controller.setStableLink('rotate');

		expect(bodies()[0]).toMatchObject({ method: 'DELETE', body: { key: KEY } });
		expect(result.success).toBe(true);
		expect(result.stableLink?.slug).not.toBe(SLUG);
	});

	it('refuses an unknown action', async () => {
		const { controller } = harness(fakeServer(true, true), persistent);
		expect(await controller.setStableLink('delete' as never)).toMatchObject({
			success: false,
			error: expect.stringMatching(/Unknown/),
		});
	});

	it('a Live switch does not wait for a relay that is slow to answer', async () => {
		let answer!: (response: Response) => void;
		fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (answer = resolve)));
		const { controller } = harness(fakeServer(true, true), persistent, saved());

		const removing = controller.setStableLink('off');
		expect((await controller.set(false)).success).toBe(true);

		answer({ ok: true, status: 200 } as Response);
		expect((await removing).success).toBe(true);
	});

	it.each([
		['Remote Control stops', 'stopRemoteControl'],
		['Live goes off', 'disableAll'],
	] as const)('tells the relay this Maestro is offline when %s', async (_when, verb) => {
		const { controller } = harness(fakeServer(true, true), persistent, saved());

		await controller[verb]();

		expect(bodies()).toEqual([
			expect.objectContaining({ method: 'PUT', body: { key: KEY, origin: null } }),
		]);
	});

	it('publishes each new quick-tunnel origin, reconnects included', async () => {
		const { established } = harness(fakeServer(true, true), persistent, saved());

		established('https://second-try.trycloudflare.com');

		// The publish waits for the new address to work (mocked to work at once).
		await vi.waitFor(() => expect(bodies()).toHaveLength(1), { interval: 5 });
		expect(bodies()[0].body).toEqual({ key: KEY, origin: 'https://second-try.trycloudflare.com' });
	});
});

describe('HTTPS (a second listener on the Live server)', () => {
	const portInUse = () => Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });

	it('turns on beside the running server without restarting it, and tells every window', async () => {
		const server = fakeServer(true, true);
		const { controller, deps, machine } = harness(server);

		const result = await controller.setHttps({ enabled: true, port: 9443 });

		expect(result).toEqual({
			success: true,
			https: {
				enabled: true,
				port: 9443,
				url: `https://192.168.1.5:9443/${server.token}`,
				fingerprint: 'AA:BB',
				certificatePath: '/data/cert.pem',
			},
		});
		expect(machine[WEB_HTTPS_KEY]).toEqual({ enabled: true, port: 9443 });
		expect(server.stop).not.toHaveBeenCalled();
		expect(controller.getStatus().url).toBe(server.getSecureUrl());
		expect(deps.onStateChanged).toHaveBeenCalledWith(
			expect.objectContaining({ https: result.https })
		);
	});

	it('only saves the choice while Live is off, then starts with Live', async () => {
		const { controller, created } = harness();

		expect(await controller.setHttps({ enabled: true })).toMatchObject({
			success: true,
			https: { enabled: true, url: null },
		});

		await controller.set(true);
		expect(created[0].startHttps).toHaveBeenCalledWith(DEFAULT_WEB_HTTPS_PORT);
		expect(controller.getHttps().url).toMatch(/^https:/);
	});

	it('leaves the loopback CLI server on HTTP', async () => {
		const server = fakeServer(false, true);
		const { controller } = harness(server);
		await controller.setHttps({ enabled: true });
		expect(server.startHttps).not.toHaveBeenCalled();
	});

	it('names a port in use, keeps Live up, and stops serving the old port', async () => {
		const server = fakeServer(true, true);
		const { controller } = harness(server, {}, { [WEB_HTTPS_KEY]: { enabled: true, port: 8443 } });
		server.httpsPort = 8443;
		server.startHttps.mockRejectedValueOnce(portInUse());

		const result = await controller.setHttps({ port: 9443 });

		expect(result.success).toBe(false);
		expect(result.error).toContain('Port 9443 is in use');
		expect(result.https).toMatchObject({ enabled: true, port: 9443, url: null });
		expect(controller.getStatus().live).toBe(true);
		expect(server.httpsPort).toBeNull();

		// Turning it off clears the error.
		expect((await controller.setHttps({ enabled: false })).https.error).toBeUndefined();
	});

	it('does not fail the Live switch when HTTPS cannot start', async () => {
		const { controller, deps } = harness(
			null,
			{},
			{
				[WEB_HTTPS_KEY]: { enabled: true, port: 8443 },
			}
		);
		deps.createWebServer.mockImplementationOnce(() => {
			const server = fakeServer(true);
			server.startHttps.mockRejectedValue(portInUse());
			return server as unknown as WebServer;
		});

		const result = await controller.set(true);

		expect(result.success).toBe(true);
		expect(result.status.https).toMatchObject({
			url: null,
			error: expect.stringContaining('8443'),
		});
	});

	it('refuses a port that cannot be bound, and saves nothing', async () => {
		const { controller, machine } = harness(fakeServer(true, true));
		expect((await controller.setHttps({ enabled: true, port: 70000 })).success).toBe(false);
		expect(machine[WEB_HTTPS_KEY]).toBeUndefined();
	});
});
