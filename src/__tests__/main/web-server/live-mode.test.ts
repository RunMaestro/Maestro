/**
 * @file live-mode.test.ts
 * @description Tests for the Live Mode service pieces the IPC handler tests do
 * not reach: turning Live off from the CLI, the tunnel's Live gate, and the
 * Persistent Web Link surviving a restart.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
	app: { getVersion: vi.fn(() => '1.0.0') },
	BrowserWindow: { getAllWindows: vi.fn(() => []) },
}));

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../main/tunnel-manager', () => ({
	// disableAllLive reads the singleton's status for the live:stateChanged push.
	tunnelManager: {
		start: vi.fn(),
		stop: vi.fn(),
		getStatus: vi.fn(() => ({ isRunning: false, url: null, error: null })),
		onEstablished: vi.fn(() => () => {}),
		onStateChanged: vi.fn(() => () => {}),
	},
}));

vi.mock('../../../shared/cli-server-discovery', () => ({
	writeCliServerInfo: vi.fn(),
	deleteCliServerInfo: vi.fn(),
	readCliServerInfo: vi.fn(() => null),
}));

vi.mock('../../../main/web-server/auth/cli-secret', () => ({
	getCliSecret: vi.fn(() => 'secret'),
}));

// The stable link talks to runmaestro.ai; never let a test reach the network.
vi.mock('../../../main/utils/fetchWithTimeout', () => ({
	fetchWithTimeout: vi.fn(async () => ({ ok: true, status: 200 })),
}));

import {
	turnLiveModeOff,
	startTunnel,
	stopTunnel,
	isLiveModeOn,
	startLiveServer,
	stopLiveServer,
	configureLiveMode,
	restorePersistentLiveMode,
	rememberedLivePort,
	LIVE_LAST_PORT_KEY,
	LIVE_MODE_WAS_ON_KEY,
	REMOTE_CONTROL_WAS_ON_KEY,
	REMOTE_CONTROL_NAMED_TUNNEL_KEY,
	setNamedTunnel,
	getNamedTunnelSummary,
	setStableLink,
	getStableLinkSummary,
	resetRemoteControlRestoreForTests,
	type LiveModeDependencies,
	type TunnelManagerLike,
} from '../../../main/web-server/live-mode';
// A new tunnel address works at once here; the wait has its own test.
vi.mock('../../../main/web-server/tunnel-address', () => ({
	waitForTunnelAddress: vi.fn(async () => {}),
}));

import { tunnelManager } from '../../../main/tunnel-manager';
import { fetchWithTimeout } from '../../../main/utils/fetchWithTimeout';
import {
	REMOTE_CONTROL_STABLE_LINK_KEY,
	resetStableLinkForTests,
} from '../../../main/web-server/stable-link';
import { BrowserWindow } from 'electron';

// Registered once, when live-mode loads. Read it before beforeEach clears mock calls.
const onTunnelEstablished = vi.mocked(tunnelManager.onEstablished).mock.calls[0][0] as (
	url: string
) => void;

function makeServer(overrides: Record<string, unknown> = {}) {
	return {
		isActive: vi.fn(() => true),
		isLanAccessible: vi.fn(() => true),
		getSecureUrl: vi.fn(() => 'http://192.168.1.5:8080/tok'),
		getLiveSessions: vi.fn(() => [{ sessionId: 'a' }]),
		setSessionOffline: vi.fn(),
		stop: vi.fn().mockResolvedValue(undefined),
		...overrides,
	};
}

function makeTunnel() {
	return {
		start: vi.fn(),
		stop: vi.fn().mockResolvedValue(undefined),
		getStatus: vi.fn(() => ({ isRunning: false, url: null, error: null })),
	} satisfies TunnelManagerLike;
}

/** A machine-local store double backed by a plain object. */
function makeMachineStore(initial: Record<string, unknown> = {}) {
	const data: Record<string, unknown> = { ...initial };
	return {
		get: vi.fn((key: string) => data[key]),
		set: vi.fn((key: string, value: unknown) => {
			data[key] = value;
		}),
	} as never as LiveModeDependencies['machineLocalStore'] & {
		get: ReturnType<typeof vi.fn>;
		set: ReturnType<typeof vi.fn>;
	};
}

describe('Live Mode service', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetRemoteControlRestoreForTests();
	});

	describe('turnLiveModeOff', () => {
		it('stops the tunnel before it stops the server', async () => {
			const order: string[] = [];
			const server = makeServer({
				stop: vi.fn(async () => {
					order.push('server');
				}),
			});
			const tunnel = makeTunnel();
			tunnel.stop.mockImplementation(async () => {
				order.push('tunnel');
			});
			let current: unknown = server;
			const deps = {
				getWebServer: vi.fn(() => current),
				setWebServer: vi.fn((s: unknown) => {
					current = s;
				}),
				// The loopback CLI server that ensureCliServer brings back fails to
				// start here; only the ordering and the result matter.
				createWebServer: vi.fn(() => {
					throw new Error('no cli server in this test');
				}),
				settingsStore: { get: vi.fn(), set: vi.fn() },
			} as unknown as LiveModeDependencies;

			vi.useFakeTimers();
			const pending = turnLiveModeOff(deps, tunnel);
			await vi.runAllTimersAsync();
			const result = await pending;
			vi.useRealTimers();

			expect(order).toEqual(['tunnel', 'server']);
			expect(server.setSessionOffline).toHaveBeenCalledWith('a');
			expect(result).toEqual({ success: true, count: 1 });
		});

		it('still stops the server when stopping the tunnel throws', async () => {
			const server = makeServer();
			const tunnel = makeTunnel();
			tunnel.stop.mockRejectedValue(new Error('cloudflared hung'));
			let current: unknown = server;
			const deps = {
				getWebServer: vi.fn(() => current),
				setWebServer: vi.fn((s: unknown) => {
					current = s;
				}),
				createWebServer: vi.fn(() => {
					throw new Error('no cli server in this test');
				}),
				settingsStore: { get: vi.fn(), set: vi.fn() },
			} as unknown as LiveModeDependencies;

			vi.useFakeTimers();
			const pending = turnLiveModeOff(deps, tunnel);
			await vi.runAllTimersAsync();
			const result = await pending;
			vi.useRealTimers();

			expect(server.stop).toHaveBeenCalled();
			expect(result.success).toBe(true);
		});
	});

	it('stopLiveServer stops the tunnel before the server', async () => {
		const order: string[] = [];
		const server = makeServer({
			stop: vi.fn(async () => {
				order.push('server');
			}),
		});
		const tunnel = makeTunnel();
		tunnel.stop.mockImplementation(async () => {
			order.push('tunnel');
		});
		let current: unknown = server;
		const deps = {
			getWebServer: vi.fn(() => current),
			setWebServer: vi.fn((s: unknown) => {
				current = s;
			}),
			createWebServer: vi.fn(() => {
				throw new Error('no cli server in this test');
			}),
			settingsStore: { get: vi.fn(), set: vi.fn() },
		} as unknown as LiveModeDependencies;

		vi.useFakeTimers();
		const pending = stopLiveServer(deps, tunnel);
		await vi.runAllTimersAsync();
		await pending;
		vi.useRealTimers();

		expect(order).toEqual(['tunnel', 'server']);
	});

	describe('supervised reconnect', () => {
		it('saves Remote Control as on and pushes the state to every window', () => {
			const local = { get: vi.fn(), set: vi.fn() };
			configureLiveMode({
				getWebServer: () => makeServer(),
				setWebServer: vi.fn(),
				createWebServer: vi.fn(),
				settingsStore: { get: vi.fn(), set: vi.fn() },
				machineLocalStore: local,
			} as unknown as LiveModeDependencies);
			const win = {
				isDestroyed: () => false,
				webContents: { isDestroyed: () => false, send: vi.fn() },
			};
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValueOnce([win] as never);
			vi.mocked(tunnelManager.getStatus).mockReturnValueOnce({
				isRunning: true,
				url: 'https://retry.trycloudflare.com',
				error: null,
			});

			// The first attempt timed out; the supervisor's retry connects.
			onTunnelEstablished('https://retry.trycloudflare.com');

			expect(local.set).toHaveBeenCalledWith(REMOTE_CONTROL_WAS_ON_KEY, true);
			expect(win.webContents.send).toHaveBeenCalledWith('live:stateChanged', {
				live: true,
				url: 'http://192.168.1.5:8080/tok',
				tunnel: {
					isRunning: true,
					url: 'https://retry.trycloudflare.com/tok',
					error: null,
				},
				namedTunnel: null,
				stableLink: null,
			});
		});
	});

	describe('startTunnel', () => {
		it('refuses the loopback CLI server', async () => {
			const server = makeServer({ isLanAccessible: vi.fn(() => false) });
			const tunnel = makeTunnel();

			const result = await startTunnel(server as never, tunnel);

			expect(result.success).toBe(false);
			expect(tunnel.start).not.toHaveBeenCalled();
		});

		it('appends the token path to the tunnel URL', async () => {
			const tunnel = makeTunnel();
			tunnel.start.mockResolvedValue({ success: true, url: 'https://x.trycloudflare.com' });

			const result = await startTunnel(makeServer() as never, tunnel);

			expect(tunnel.start).toHaveBeenCalledWith(8080, null);
			expect(result).toEqual({ success: true, url: 'https://x.trycloudflare.com/tok' });
		});

		it('runs the named tunnel saved on this machine, at its fixed hostname', async () => {
			const tunnel = makeTunnel();
			tunnel.start.mockResolvedValue({ success: true, url: 'https://maestro.example.com' });
			const store = makeMachineStore({
				remoteControlNamedTunnel: { hostname: 'maestro.example.com', tunnel: 'maestro' },
			});

			const result = await startTunnel(makeServer() as never, tunnel, store);

			expect(tunnel.start).toHaveBeenCalledWith(8080, {
				hostname: 'maestro.example.com',
				tunnel: 'maestro',
			});
			expect(result).toEqual({ success: true, url: 'https://maestro.example.com/tok' });
		});

		it('falls back to a quick tunnel when the saved named tunnel is malformed', async () => {
			const tunnel = makeTunnel();
			tunnel.start.mockResolvedValue({ success: true, url: 'https://x.trycloudflare.com' });
			const store = makeMachineStore({ remoteControlNamedTunnel: { hostname: 'nope' } });

			await startTunnel(makeServer() as never, tunnel, store);

			expect(tunnel.start).toHaveBeenCalledWith(8080, null);
		});
	});

	describe('named tunnel setting', () => {
		const TUNNEL_TOKEN = btoa(
			JSON.stringify({
				a: '0123456789abcdef0123456789abcdef',
				t: '11111111-2222-3333-4444-555555555555',
				s: 'c2VjcmV0LXNlY3JldC1zZWNyZXQ=',
			})
		);

		it('saves a valid tunnel on this machine and reports it without the token', async () => {
			const store = makeMachineStore();
			const tunnel = makeTunnel();

			const result = await setNamedTunnel(
				{ hostname: 'https://Maestro.example.com/', tunnel: TUNNEL_TOKEN },
				makeServer() as never,
				tunnel,
				store
			);

			expect(store.set).toHaveBeenCalledWith(REMOTE_CONTROL_NAMED_TUNNEL_KEY, {
				hostname: 'maestro.example.com',
				tunnel: TUNNEL_TOKEN,
			});
			expect(result).toEqual({
				success: true,
				namedTunnel: {
					hostname: 'maestro.example.com',
					kind: 'token',
					name: null,
					service: 'http://127.0.0.1:8080',
				},
			});
			expect(JSON.stringify(result)).not.toContain(TUNNEL_TOKEN);
			// Not running, so nothing restarts.
			expect(tunnel.start).not.toHaveBeenCalled();
		});

		it('refuses bad input and leaves the saved tunnel alone', async () => {
			const store = makeMachineStore();

			const result = await setNamedTunnel(
				{ hostname: 'abc.trycloudflare.com', tunnel: 'maestro' },
				makeServer() as never,
				makeTunnel(),
				store
			);

			expect(result.success).toBe(false);
			expect(result.error).toMatch(/public hostname/);
			expect(store.set).not.toHaveBeenCalled();
		});

		it('moves a running tunnel onto the new setting at once', async () => {
			const store = makeMachineStore();
			const tunnel = makeTunnel();
			tunnel.getStatus.mockReturnValue({
				isRunning: true,
				url: 'https://old.trycloudflare.com',
				error: null,
			} as never);
			tunnel.start.mockResolvedValue({ success: true, url: 'https://maestro.example.com' });

			const result = await setNamedTunnel(
				{ hostname: 'maestro.example.com', tunnel: 'maestro' },
				makeServer() as never,
				tunnel,
				store
			);

			expect(tunnel.start).toHaveBeenCalledWith(8080, {
				hostname: 'maestro.example.com',
				tunnel: 'maestro',
			});
			expect(result.tunnel).toEqual({ success: true, url: 'https://maestro.example.com/tok' });
		});

		it('clears the tunnel with null, back to quick tunnels', async () => {
			const store = makeMachineStore({
				remoteControlNamedTunnel: { hostname: 'maestro.example.com', tunnel: 'maestro' },
			});

			const result = await setNamedTunnel(null, makeServer() as never, makeTunnel(), store);

			expect(store.set).toHaveBeenCalledWith(REMOTE_CONTROL_NAMED_TUNNEL_KEY, null);
			expect(result).toEqual({ success: true, namedTunnel: null });
		});

		it('summarizes the saved tunnel with no service while Live is off', () => {
			const store = makeMachineStore({
				remoteControlNamedTunnel: { hostname: 'maestro.example.com', tunnel: 'maestro' },
			});

			expect(getNamedTunnelSummary(null, store)).toEqual({
				hostname: 'maestro.example.com',
				kind: 'name',
				name: 'maestro',
				service: null,
			});
		});
	});

	describe('Persistent Web Link across a restart', () => {
		const TOKEN = '550e8400-e29b-4bd4-a716-446655440000';

		/** A settings store that keeps what is written, like the real one on disk. */
		function memoryStore(initial: Record<string, unknown>) {
			const values = new Map<string, unknown>(Object.entries(initial));
			return {
				values,
				get: vi.fn((key: string, fallback?: unknown) =>
					values.has(key) ? values.get(key) : fallback
				),
				set: vi.fn((key: string, value: unknown) => {
					values.set(key, value);
				}),
			};
		}

		/**
		 * Stand-in for createWebServerFactory: the persistent token from settings,
		 * the remembered port for a LAN server (what the real factory does), and
		 * a fresh random port otherwise. `taken` holds ports another program owns.
		 */
		function fakeFactory(store: ReturnType<typeof memoryStore>, taken = new Set<number>()) {
			let nextRandomPort = 50000;
			let ephemeral = 0;
			return vi.fn((options?: { lanAccess?: boolean }) => {
				const lan = options?.lanAccess === true;
				const wanted = lan ? (rememberedLivePort(store as never) ?? 0) : 0;
				const token = store.get('persistentWebLink', false)
					? (store.get('webAuthToken') as string)
					: `ephemeral-${++ephemeral}`;
				let active = false;
				let port = wanted;
				const url = () => `http://192.168.1.5:${port}/${token}`;
				return {
					isActive: () => active,
					isLanAccessible: () => lan,
					getPort: () => port,
					getSecurityToken: () => token,
					getSecureUrl: url,
					getLiveSessions: () => [],
					setSessionOffline: vi.fn(),
					start: vi.fn(async () => {
						if (wanted && taken.has(wanted)) {
							throw Object.assign(new Error(`listen EADDRINUSE :::${wanted}`), {
								code: 'EADDRINUSE',
							});
						}
						port = wanted || nextRandomPort++;
						active = true;
						return { port, token, url: url() };
					}),
					stop: vi.fn(async () => {
						active = false;
					}),
				};
			});
		}

		/**
		 * One app run: an empty server slot over the settings that are on disk.
		 * `local` is this machine's own store (maestro-bootstrap in userData);
		 * `store` may be a synced settings file other machines also read.
		 */
		function launch(
			store: ReturnType<typeof memoryStore>,
			taken?: Set<number>,
			local: ReturnType<typeof memoryStore> = memoryStore({})
		) {
			// A new process: its first Live start decides on Remote Control again.
			resetRemoteControlRestoreForTests();
			let current: any = null;
			const deps = {
				getWebServer: () => current,
				setWebServer: (server: unknown) => {
					current = server;
				},
				createWebServer: fakeFactory(store, taken),
				settingsStore: store,
				machineLocalStore: local,
			} as unknown as LiveModeDependencies;
			// What main does at startup: it reads the settings this run began with.
			configureLiveMode(deps);
			return { deps, server: () => current, local };
		}

		/** The Live start the renderer's start-at-launch makes. */
		const LAUNCH = { restoreRemoteControl: 'auto-start' } as const;

		/** Settings with "Turn on web interface at launch" on, so LAUNCH is a real launch. */
		const AUTO_START = {
			persistentWebLink: true,
			webAuthToken: TOKEN,
			webInterfaceAutoStart: true,
		};

		/** Quit the way quit-handler does: stop the server, touch no settings. */
		async function quit(run: ReturnType<typeof launch>) {
			await run.server()?.stop();
		}

		it('comes back on at the same URL after a quit and relaunch (update restart)', async () => {
			const store = memoryStore({ persistentWebLink: true, webAuthToken: TOKEN });

			const first = launch(store);
			const before = await startLiveServer(first.deps);
			expect(before.success).toBe(true);
			await quit(first);

			const second = launch(store);
			const restored = await restorePersistentLiveMode(second.deps);

			expect(restored).toEqual({ restored: true });
			expect(isLiveModeOn(second.server())).toBe(true);
			expect(second.server().getSecureUrl()).toBe(before.url);
		});

		it('stays off after a relaunch when the user turned Live off first', async () => {
			const store = memoryStore({ persistentWebLink: true, webAuthToken: TOKEN });

			const first = launch(store);
			await startLiveServer(first.deps);
			vi.useFakeTimers();
			const stopping = stopLiveServer(first.deps);
			await vi.runAllTimersAsync();
			await stopping;
			vi.useRealTimers();
			expect(store.values.get(LIVE_MODE_WAS_ON_KEY)).toBe(false);
			await quit(first);

			const second = launch(store);
			expect(await restorePersistentLiveMode(second.deps)).toEqual({ restored: false });
			expect(second.server()).toBeNull();
		});

		it('does not restore Live when the link is not persistent', async () => {
			const store = memoryStore({ persistentWebLink: false });

			const first = launch(store);
			await startLiveServer(first.deps);
			await quit(first);

			const second = launch(store);
			expect(await restorePersistentLiveMode(second.deps)).toEqual({ restored: false });
			expect(second.server()).toBeNull();
		});

		it('leaves the start to the renderer when the web interface auto-starts', async () => {
			const store = memoryStore({
				persistentWebLink: true,
				webAuthToken: TOKEN,
				webInterfaceAutoStart: true,
				[LIVE_MODE_WAS_ON_KEY]: true,
			});

			const run = launch(store);
			expect(await restorePersistentLiveMode(run.deps)).toEqual({ restored: false });
			expect(run.server()).toBeNull();
		});

		it('starts on a new port, and remembers it, when the old port was taken', async () => {
			const store = memoryStore({
				persistentWebLink: true,
				webAuthToken: TOKEN,
				[LIVE_MODE_WAS_ON_KEY]: true,
				[LIVE_LAST_PORT_KEY]: 51234,
			});

			const run = launch(store, new Set([51234]));
			const restored = await restorePersistentLiveMode(run.deps);

			expect(restored).toEqual({ restored: true });
			const port = run.server().getPort();
			expect(port).not.toBe(51234);
			expect(store.values.get(LIVE_LAST_PORT_KEY)).toBe(port);
			// The token is what a bookmark authenticates with; it still persists.
			expect(run.server().getSecurityToken()).toBe(TOKEN);
		});

		/** A tunnel double that connects, and reports running once it has. */
		function connectingTunnel() {
			let running = false;
			const tunnel = makeTunnel();
			tunnel.start.mockImplementation(async () => {
				running = true;
				return { success: true, url: 'https://quick.trycloudflare.com' };
			});
			tunnel.stop.mockImplementation(async () => {
				running = false;
			});
			tunnel.getStatus.mockImplementation(() => ({
				isRunning: running,
				url: running ? 'https://quick.trycloudflare.com' : null,
				error: null,
			}));
			return tunnel;
		}

		it('turns Remote Control and Stable Link on by default at launch and restores after a quit (#2342)', async () => {
			const store = memoryStore(AUTO_START);
			const local = memoryStore({});

			const first = launch(store, undefined, local);
			const firstTunnel = connectingTunnel();
			await startLiveServer(first.deps, firstTunnel, LAUNCH);
			expect(firstTunnel.start).toHaveBeenCalledOnce();
			await vi.waitFor(() => expect(firstTunnel.getStatus().isRunning).toBe(true), {
				interval: 5,
			});
			expect(local.values.get(REMOTE_CONTROL_WAS_ON_KEY)).toBe(true);
			expect(local.values.get(REMOTE_CONTROL_STABLE_LINK_KEY)).toBeTruthy();
			await quit(first);

			// Auto-start path: the renderer starts Live through startLiveServer.
			const second = launch(store, undefined, local);
			const secondTunnel = connectingTunnel();
			await startLiveServer(second.deps, secondTunnel, LAUNCH);

			expect(secondTunnel.start).toHaveBeenCalledOnce();
			expect(secondTunnel.start).toHaveBeenCalledWith(second.server().getPort(), null);
			await vi.waitFor(() => expect(secondTunnel.getStatus().isRunning).toBe(true), {
				interval: 5,
			});
			expect(local.values.get(REMOTE_CONTROL_WAS_ON_KEY)).toBe(true);

			// Only the first Live start of a launch restores; later ones never do.
			await secondTunnel.stop();
			await startLiveServer(second.deps, secondTunnel, LAUNCH);
			expect(secondTunnel.start).toHaveBeenCalledOnce();
		});

		it('turns Remote Control back on when launch restores the Persistent Web Link', async () => {
			const store = memoryStore({
				persistentWebLink: true,
				webAuthToken: TOKEN,
				[LIVE_MODE_WAS_ON_KEY]: true,
			});
			const run = launch(store, undefined, memoryStore({ [REMOTE_CONTROL_WAS_ON_KEY]: true }));
			// restorePersistentLiveMode starts the tunnel on the singleton.
			vi.mocked(tunnelManager.start).mockResolvedValue({
				success: true,
				url: 'https://quick.trycloudflare.com',
			});

			expect(await restorePersistentLiveMode(run.deps)).toEqual({ restored: true });
			expect(tunnelManager.start).toHaveBeenCalledOnce();
			expect(tunnelManager.start).toHaveBeenCalledWith(run.server().getPort(), null);
		});

		it('keeps Remote Control memory out of the synced settings store', async () => {
			// Two machines share one synced settings file; each has its own userData.
			const synced = memoryStore(AUTO_START);
			const localA = memoryStore({});
			const localB = memoryStore({
				[REMOTE_CONTROL_WAS_ON_KEY]: false,
				[REMOTE_CONTROL_STABLE_LINK_KEY]: null,
			});

			// Machine A turns Remote Control on.
			const a = launch(synced, undefined, localA);
			await startLiveServer(a.deps, connectingTunnel(), LAUNCH);
			await startTunnel(a.server(), connectingTunnel(), localA as never);
			expect(localA.values.get(REMOTE_CONTROL_WAS_ON_KEY)).toBe(true);
			expect(synced.values.has(REMOTE_CONTROL_WAS_ON_KEY)).toBe(false);
			expect(synced.get).not.toHaveBeenCalledWith(REMOTE_CONTROL_WAS_ON_KEY, expect.anything());

			// Machine B explicitly turned Remote Control and Stable Link off locally:
			// Machine A turning them on does not re-enable them on Machine B.
			const b = launch(synced, undefined, localB);
			const tunnelB = connectingTunnel();
			await startLiveServer(b.deps, tunnelB, LAUNCH);
			expect(tunnelB.start).not.toHaveBeenCalled();
			expect(localB.values.get(REMOTE_CONTROL_WAS_ON_KEY)).toBe(false);
			expect(localB.values.get(REMOTE_CONTROL_STABLE_LINK_KEY)).toBeNull();
		});

		it('does not restore Remote Control when the first Live start is not a launch path', async () => {
			const store = memoryStore(AUTO_START);
			const run = launch(store, undefined, memoryStore({ [REMOTE_CONTROL_WAS_ON_KEY]: true }));
			const tunnel = connectingTunnel();

			// `maestro-cli live on` and the LIVE toggle start Live with no options.
			const result = await startLiveServer(run.deps, tunnel);
			expect(result.success).toBe(true);
			expect(tunnel.start).not.toHaveBeenCalled();

			// That first start spent the decision: a later launch-path start cannot
			// open the tunnel hours into the run either.
			await startLiveServer(run.deps, tunnel, LAUNCH);
			expect(tunnel.start).not.toHaveBeenCalled();
			// The memory is untouched, so the next real launch still restores.
			expect(run.local.values.get(REMOTE_CONTROL_WAS_ON_KEY)).toBe(true);
		});

		it('does not restore Remote Control when auto-start is turned on mid-run', async () => {
			// Auto-start and the Persistent Web Link were off at launch, so no Live
			// start happened at launch. Remote Control was on at the last quit.
			const store = memoryStore({ persistentWebLink: false, webInterfaceAutoStart: false });
			const run = launch(store, undefined, memoryStore({ [REMOTE_CONTROL_WAS_ON_KEY]: true }));
			expect(await restorePersistentLiveMode(run.deps)).toEqual({ restored: false });
			const tunnel = connectingTunnel();

			// Mid-run the user turns on "Turn on web interface at launch". The
			// renderer's auto-start effect runs and makes the first Live start of
			// the run, carrying the launch opt-in.
			store.set('webInterfaceAutoStart', true);
			const result = await startLiveServer(run.deps, tunnel, LAUNCH);

			expect(result.success).toBe(true);
			expect(tunnel.start).not.toHaveBeenCalled();
			// The memory is untouched, so the next real launch still restores.
			expect(run.local.values.get(REMOTE_CONTROL_WAS_ON_KEY)).toBe(true);
		});

		it('leaves Remote Control off when the tunnel stops while a restore is starting', async () => {
			const store = memoryStore(AUTO_START);
			const run = launch(store, undefined, memoryStore({ [REMOTE_CONTROL_WAS_ON_KEY]: true }));
			const tunnel = makeTunnel();
			let finishStart!: (result: { success: boolean; url?: string }) => void;
			tunnel.start.mockImplementation(
				() =>
					new Promise((resolve) => {
						finishStart = resolve;
					})
			);
			// The restore's cloudflared prints its URL while stop() waits for it to exit.
			tunnel.stop.mockImplementation(async () => {
				finishStart({ success: true, url: 'https://late.trycloudflare.com' });
				await new Promise((resolve) => setTimeout(resolve, 0));
			});

			await startLiveServer(run.deps, tunnel, LAUNCH);
			expect(tunnel.start).toHaveBeenCalledOnce();
			await stopTunnel(run.server(), tunnel, run.local as never);

			expect(run.local.values.get(REMOTE_CONTROL_WAS_ON_KEY)).toBe(false);
		});

		it('leaves Remote Control off after a relaunch when the user turned it off', async () => {
			const store = memoryStore(AUTO_START);
			const local = memoryStore({});

			const first = launch(store, undefined, local);
			const firstTunnel = connectingTunnel();
			await startLiveServer(first.deps, firstTunnel, LAUNCH);
			await startTunnel(first.server(), firstTunnel, local as never);
			await stopTunnel(first.server(), firstTunnel, local as never);
			expect(local.values.get(REMOTE_CONTROL_WAS_ON_KEY)).toBe(false);
			await quit(first);

			const second = launch(store, undefined, local);
			const secondTunnel = connectingTunnel();
			await startLiveServer(second.deps, secondTunnel, LAUNCH);
			expect(secondTunnel.start).not.toHaveBeenCalled();
		});

		it('forgets Remote Control when the user turns Live off', async () => {
			const store = memoryStore({ persistentWebLink: true, webAuthToken: TOKEN });
			const run = launch(store, undefined, memoryStore({ [REMOTE_CONTROL_WAS_ON_KEY]: true }));
			const tunnel = connectingTunnel();
			vi.useFakeTimers();
			const stopping = turnLiveModeOff(run.deps, tunnel);
			await vi.runAllTimersAsync();
			await stopping;
			vi.useRealTimers();

			expect(run.local.values.get(REMOTE_CONTROL_WAS_ON_KEY)).toBe(false);
		});

		it('does not retry other start failures on a new port', async () => {
			const store = memoryStore({
				persistentWebLink: true,
				webAuthToken: TOKEN,
				[LIVE_LAST_PORT_KEY]: 51234,
			});
			const run = launch(store);
			const createWebServer = run.deps.createWebServer as ReturnType<typeof vi.fn>;
			createWebServer.mockImplementationOnce(() => ({
				isActive: () => false,
				isLanAccessible: () => true,
				start: vi.fn().mockRejectedValue(new Error('setup failed')),
			}));

			const result = await startLiveServer(run.deps);

			expect(result).toEqual({ success: false, error: 'setup failed' });
			expect(createWebServer).toHaveBeenCalledOnce();
			expect(store.values.get(LIVE_LAST_PORT_KEY)).toBe(51234);
		});
	});

	it('isLiveModeOn needs an active, LAN-accessible server', () => {
		expect(isLiveModeOn(null)).toBe(false);
		expect(isLiveModeOn(makeServer({ isActive: vi.fn(() => false) }) as never)).toBe(false);
		expect(isLiveModeOn(makeServer({ isLanAccessible: vi.fn(() => false) }) as never)).toBe(false);
		expect(isLiveModeOn(makeServer() as never)).toBe(true);
	});
});

describe('stable link (one fixed address through runmaestro.ai)', () => {
	const SLUG = '3f2a9c1e-7b4d-4e8f-9a6b-1c2d3e4f5a6b-AbCdEfGhIjKlMnOpQrStUvWx';
	const KEY = 'k'.repeat(43);
	const fetchMock = vi.mocked(fetchWithTimeout);

	function liveServer() {
		return makeServer({ getSecurityToken: vi.fn(() => 'tok') });
	}

	function makeSettings(values: Record<string, unknown> = { persistentWebLink: true }) {
		const data = { ...values };
		return {
			get: vi.fn((key: string, fallback?: unknown) => data[key] ?? fallback),
			set: vi.fn((key: string, value: unknown) => {
				data[key] = value;
			}),
		};
	}

	/** A window whose settings broadcasts the test can read. */
	function watchWindow() {
		const win = {
			isDestroyed: () => false,
			webContents: { isDestroyed: () => false, send: vi.fn() },
		};
		vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([win] as never);
		return () =>
			win.webContents.send.mock.calls.filter(([channel]) => channel === 'settings:externalChange');
	}

	function makeDeps(store: ReturnType<typeof makeMachineStore>, settings = makeSettings()) {
		return { settingsStore: settings, machineLocalStore: store } as never;
	}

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
		vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
	});

	it('reports nothing while the stable link is off', () => {
		expect(getStableLinkSummary(liveServer() as never, makeDeps(makeMachineStore()))).toBeNull();
	});

	it('builds the link with the access token in the fragment, and no write key', () => {
		const store = makeMachineStore({ [REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY } });

		const summary = getStableLinkSummary(liveServer() as never, makeDeps(store));

		expect(summary).toEqual({
			url: `https://runmaestro.ai/r/${SLUG}#tok`,
			slug: SLUG,
			blocker: null,
			lastPublish: null,
			addressPending: false,
		});
		expect(JSON.stringify(summary)).not.toContain(KEY);
	});

	it('uses the saved token while Live is off, and warns when the link will not survive a restart', () => {
		const store = makeMachineStore({ [REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY } });
		const token = '7d7f7162-614c-43e2-bb8a-8a8123c2f56a';

		const persistent = getStableLinkSummary(
			null,
			makeDeps(store, makeSettings({ persistentWebLink: true, webAuthToken: token }))
		);
		expect(persistent?.url).toBe(`https://runmaestro.ai/r/${SLUG}#${token}`);

		const ephemeral = getStableLinkSummary(
			null,
			makeDeps(store, makeSettings({ persistentWebLink: false }))
		);
		expect(ephemeral).toMatchObject({ url: null, blocker: 'persistent-link-off' });
	});

	it('flags a named tunnel, which already has a fixed address', () => {
		const store = makeMachineStore({
			[REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY },
			remoteControlNamedTunnel: { hostname: 'maestro.example.com', tunnel: 'maestro' },
		});
		expect(getStableLinkSummary(liveServer() as never, makeDeps(store))?.blocker).toBe(
			'named-tunnel'
		);
	});

	it('turns on: saves a new identity on this machine and publishes the running tunnel', async () => {
		const store = makeMachineStore();
		const tunnel = makeTunnel();
		tunnel.getStatus.mockReturnValue({
			isRunning: true,
			url: 'https://brave-fox.trycloudflare.com',
			error: null,
		} as never);

		const result = await setStableLink('on', liveServer() as never, tunnel, makeDeps(store));

		expect(result.success).toBe(true);
		const saved = store.set.mock.calls.find(
			([key]) => key === REMOTE_CONTROL_STABLE_LINK_KEY
		)?.[1] as { slug: string; key: string };
		expect(saved.slug).toMatch(/^[0-9a-f-]{36}-[A-Za-z0-9]{24}$/);
		expect(result.stableLink?.url).toBe(`https://runmaestro.ai/r/${saved.slug}#tok`);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		expect(bodies()[0]).toEqual({
			url: `https://runmaestro.ai/api/relay/${saved.slug}`,
			method: 'PUT',
			body: { key: saved.key, origin: 'https://brave-fox.trycloudflare.com' },
		});
	});

	it('turning on also turns on the Persistent Web Link, keeping the running token', async () => {
		const settingsBroadcasts = watchWindow();
		const settings = makeSettings({ persistentWebLink: false });

		const result = await setStableLink(
			'on',
			liveServer() as never,
			makeTunnel(),
			makeDeps(makeMachineStore(), settings)
		);

		expect(settings.get('persistentWebLink', false)).toBe(true);
		expect(settings.get('webAuthToken', null)).toBe('tok');
		expect(settingsBroadcasts()).toEqual([
			['settings:externalChange', { key: 'persistentWebLink', value: true }],
		]);
		expect(result).toMatchObject({ success: true, stableLink: { blocker: null } });
		expect(result.stableLink?.url).toContain('#tok');
	});

	it('turning on while Live is off sets only the flag: the next start mints the token', async () => {
		const settings = makeSettings({ persistentWebLink: false });

		await setStableLink('on', null, makeTunnel(), makeDeps(makeMachineStore(), settings));

		expect(settings.get('persistentWebLink', false)).toBe(true);
		expect(settings.set).not.toHaveBeenCalledWith('webAuthToken', expect.anything());
	});

	it('never saves the loopback CLI server token', async () => {
		const settings = makeSettings({ persistentWebLink: false });
		const cliServer = makeServer({
			isLanAccessible: vi.fn(() => false),
			getSecurityToken: vi.fn(() => 'cli-tok'),
		});

		await setStableLink(
			'on',
			cliServer as never,
			makeTunnel(),
			makeDeps(makeMachineStore(), settings)
		);

		expect(settings.get('persistentWebLink', false)).toBe(true);
		expect(settings.set).not.toHaveBeenCalledWith('webAuthToken', expect.anything());
	});

	it('does not turn on the stable link when the Persistent Web Link cannot be saved', async () => {
		const settingsBroadcasts = watchWindow();
		const store = makeMachineStore();
		const settings = makeSettings({ persistentWebLink: false });
		settings.set.mockImplementationOnce(() => {
			throw new Error('disk full');
		});

		const result = await setStableLink(
			'on',
			liveServer() as never,
			makeTunnel(),
			makeDeps(store, settings)
		);

		expect(result).toMatchObject({ success: false, error: expect.stringMatching(/disk full/) });
		expect(store.set).not.toHaveBeenCalledWith(REMOTE_CONTROL_STABLE_LINK_KEY, expect.anything());
		expect(settings.get('persistentWebLink', false)).toBe(false);
		expect(settingsBroadcasts()).toEqual([]);
	});

	it('leaves an already-on Persistent Web Link and its token alone', async () => {
		const settingsBroadcasts = watchWindow();
		const settings = makeSettings();

		await setStableLink(
			'on',
			liveServer() as never,
			makeTunnel(),
			makeDeps(makeMachineStore(), settings)
		);

		expect(settings.set).not.toHaveBeenCalled();
		expect(settingsBroadcasts()).toEqual([]);
	});

	it('at launch, turns on the Persistent Web Link for a link saved without one', async () => {
		const settingsBroadcasts = watchWindow();
		const settings = makeSettings({ persistentWebLink: false });

		await restorePersistentLiveMode(
			{
				getWebServer: () => null,
				setWebServer: vi.fn(),
				createWebServer: vi.fn(),
				settingsStore: settings,
				machineLocalStore: makeMachineStore({
					[REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY },
				}),
			} as unknown as LiveModeDependencies,
			makeTunnel()
		);

		expect(settings.get('persistentWebLink', false)).toBe(true);
		expect(settingsBroadcasts()).toEqual([
			['settings:externalChange', { key: 'persistentWebLink', value: true }],
		]);
	});

	it('turning on again keeps the same link', async () => {
		const store = makeMachineStore({ [REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY } });

		const result = await setStableLink('on', liveServer() as never, makeTunnel(), makeDeps(store));

		expect(result.stableLink?.slug).toBe(SLUG);
		expect(store.set).not.toHaveBeenCalled();
	});

	it('turns off: runmaestro.ai forgets the link before this machine does', async () => {
		const store = makeMachineStore({ [REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY } });

		const result = await setStableLink('off', liveServer() as never, makeTunnel(), makeDeps(store));

		expect(bodies()).toEqual([
			{ url: `https://runmaestro.ai/api/relay/${SLUG}`, method: 'DELETE', body: { key: KEY } },
		]);
		expect(store.set).toHaveBeenCalledWith(REMOTE_CONTROL_STABLE_LINK_KEY, null);
		expect(result).toEqual({ success: true, stableLink: null });
	});

	it('keeps the link and says so when runmaestro.ai cannot be reached to remove it', async () => {
		fetchMock.mockRejectedValueOnce(new Error('offline'));
		const store = makeMachineStore({ [REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY } });

		const result = await setStableLink('off', liveServer() as never, makeTunnel(), makeDeps(store));

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/still works/);
		expect(store.set).not.toHaveBeenCalled();
		expect(result.stableLink?.slug).toBe(SLUG);
	});

	it('rotates: removes the old link and makes a new one', async () => {
		const store = makeMachineStore({ [REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY } });

		const result = await setStableLink(
			'rotate',
			liveServer() as never,
			makeTunnel(),
			makeDeps(store)
		);

		expect(bodies()[0]).toMatchObject({ method: 'DELETE', body: { key: KEY } });
		expect(result.success).toBe(true);
		expect(result.stableLink?.slug).not.toBe(SLUG);
	});

	it('refuses an unknown action', async () => {
		const result = await setStableLink(
			'delete' as never,
			liveServer() as never,
			makeTunnel(),
			makeDeps(makeMachineStore())
		);
		expect(result).toMatchObject({ success: false, error: expect.stringMatching(/Unknown/) });
	});

	it('tells the relay this Maestro is offline when the tunnel stops', async () => {
		const store = makeMachineStore({ [REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY } });

		await stopTunnel(liveServer() as never, makeTunnel(), store);

		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		expect(bodies()[0]).toMatchObject({ method: 'PUT', body: { key: KEY, origin: null } });
	});

	it('publishes each new quick-tunnel origin, reconnects included', async () => {
		const store = makeMachineStore({ [REMOTE_CONTROL_STABLE_LINK_KEY]: { slug: SLUG, key: KEY } });
		configureLiveMode({
			getWebServer: () => liveServer(),
			setWebServer: vi.fn(),
			createWebServer: vi.fn(),
			settingsStore: makeSettings(),
			machineLocalStore: store,
		} as unknown as LiveModeDependencies);

		onTunnelEstablished('https://second-try.trycloudflare.com');

		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		expect(bodies()[0].body).toEqual({ key: KEY, origin: 'https://second-try.trycloudflare.com' });
	});
});
