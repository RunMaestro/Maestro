import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect } from 'node:net';
import { once } from 'node:events';
import {
	BrowserTunnelService,
	type BrowserTunnelDeps,
	type PartitionSession,
} from '../../../main/browser-tunnel/service';
import type { RemoteTunnel, RemoteTunnelStatus } from '../../../main/browser-tunnel/remote-tunnel';
import { getBrowserTabPartition } from '../../../shared/browserTabPartition';

type Agent = ReturnType<BrowserTunnelDeps['sessions']>[number];

const remoteAgent = (id: string, remoteId: string, extra: Partial<Agent> = {}): Agent => ({
	id,
	sessionSshRemoteConfig: { enabled: true, remoteId },
	...extra,
});

class FakeTunnel implements RemoteTunnel {
	current: RemoteTunnelStatus = { state: 'connecting' };
	private listener: () => void = () => {};
	handle = vi.fn<RemoteTunnel['handle']>((client) => void client.end('tunnel'));
	retry = vi.fn();
	release = vi.fn(async () => {});
	status = () => this.current;
	onChange(listener: () => void) {
		this.listener = listener;
	}
	become(status: RemoteTunnelStatus) {
		this.current = status;
		this.listener();
	}
}

let agents: Agent[];
let tunnels: Record<string, FakeTunnel[]>;
let sessions: Map<string, { [K in keyof PartitionSession]: ReturnType<typeof vi.fn> }>;
let configKeys: Record<string, string>;
let problems: Record<string, string>;
let openPartitions: Set<string>;
let onStatus: ReturnType<typeof vi.fn>;
let closeHostPages: ReturnType<typeof vi.fn>;
let service: BrowserTunnelService;

beforeEach(() => {
	agents = [];
	tunnels = {};
	sessions = new Map();
	configKeys = {};
	problems = { gone: 'No such remote.' };
	openPartitions = new Set();
	onStatus = vi.fn();
	closeHostPages = vi.fn();
	service = new BrowserTunnelService({
		sessions: () => agents,
		machine: (remoteId) => ({
			name: `Box ${remoteId}`,
			configKey: configKeys[remoteId] ?? '1',
			...(problems[remoteId] ? { problem: problems[remoteId] } : {}),
			open: () => {
				const tunnel = new FakeTunnel();
				(tunnels[remoteId] ??= []).push(tunnel);
				return tunnel;
			},
		}),
		partitionSession: (partition) => {
			let session = sessions.get(partition);
			if (!session) {
				session = {
					setProxy: vi.fn(async () => {}),
					closeAllConnections: vi.fn(async () => {}),
					clearCache: vi.fn(async () => {}),
					clearStorageData: vi.fn(async () => {}),
				};
				sessions.set(partition, session);
			}
			return session as unknown as PartitionSession;
		},
		isPartitionOpen: (partition) => openPartitions.has(partition),
		closeHostPages,
		onStatus,
		idleMs: 1000,
	});
});

afterEach(() => service.dispose());

const A = getBrowserTabPartition('a');
const B = getBrowserTabPartition('b');
const proxyOf = (partition: string) => sessions.get(partition)!.setProxy.mock.lastCall![0];
const portOf = (partition: string) => Number(/:(\d+)$/.exec(proxyOf(partition).proxyRules)![1]);

/** What a page's connection to the proxy gets back before it closes. */
async function throughProxy(port: number): Promise<string> {
	const socket = connect(port, '127.0.0.1');
	let text = '';
	socket.on('data', (chunk) => (text += chunk));
	socket.on('error', () => {});
	await once(socket, 'close');
	return text;
}

describe('BrowserTunnelService', () => {
	it('refuses the page of a remote agent until its proxy is in place, loopback included', async () => {
		agents = [remoteAgent('a', 'r1')];
		expect(service.attachProblem(A)).toMatch(/not in place/);

		expect(await service.prepare(A)).toMatchObject({
			route: 'remote',
			machine: 'Box r1',
			state: 'connecting',
		});

		expect(service.attachProblem(A)).toBeNull();
		expect(proxyOf(A)).toMatchObject({
			mode: 'fixed_servers',
			proxyRules: expect.stringMatching(/^socks5:\/\/127\.0\.0\.1:\d+$/),
			// Without this Chromium loads localhost from this machine.
			proxyBypassRules: '<-loopback>',
		});
	});

	it('never touches the session of an agent on this machine', async () => {
		agents = [{ id: 'a' }];
		expect(service.attachProblem(A)).toBeNull();
		expect(await service.prepare(A)).toEqual({ route: 'local' });
		expect(sessions.size).toBe(0);
		expect(tunnels).toEqual({});
	});

	it('keeps the proxy on a port of its own that drops connections while the tunnel is down', async () => {
		agents = [remoteAgent('a', 'r1')];
		await service.prepare(A);
		const [tunnel] = tunnels.r1;
		tunnel.become({ state: 'up' });
		expect(await throughProxy(portOf(A))).toBe('tunnel');

		tunnel.become({ state: 'down', error: 'ssh exited' });
		expect(onStatus).toHaveBeenLastCalledWith({
			partition: A,
			status: expect.objectContaining({ state: 'down', error: 'ssh exited' }),
		});
		// The tunnel decides what a connection gets, and the session still points at it.
		tunnel.handle.mockImplementation((client) => void client.destroy());
		expect(await throughProxy(portOf(A))).toBe('');
		expect(sessions.get(A)!.setProxy).toHaveBeenCalledTimes(1);

		await service.retry(A);
		expect(tunnel.retry).toHaveBeenCalledOnce();
	});

	it('gives two machines two proxies, and shares one between agents of the same machine', async () => {
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r2'), remoteAgent('c', 'r1')];
		const C = getBrowserTabPartition('c');
		await Promise.all([A, B, C].map((partition) => service.prepare(partition)));
		expect(portOf(A)).not.toBe(portOf(B));
		expect(portOf(C)).toBe(portOf(A));
		expect(tunnels.r1).toHaveLength(1);
	});

	it('loads nothing for two agents whose ids make one partition but whose machines differ', async () => {
		agents = [remoteAgent('a/1', 'r1'), { id: 'a 1' }];
		const shared = getBrowserTabPartition('a/1');
		expect(getBrowserTabPartition('a 1')).toBe(shared);
		expect(await service.prepare(shared)).toMatchObject({ route: 'remote', state: 'down' });
		expect(proxyOf(shared).mode).toBe('fixed_servers');
		expect(tunnels).toEqual({});
	});

	it('moves an open tab when its agent is switched off, and drops what the other machine left', async () => {
		agents = [remoteAgent('a', 'r1')];
		await service.prepare(A);
		const session = sessions.get(A)!;
		session.clearCache.mockClear();

		agents = [remoteAgent('a', 'r1', { remoteBrowserTunnel: false })];
		// Between the save and the move, a new page may not attach to the old route.
		expect(service.attachProblem(A)).toMatch(/not in place/);
		await service.reconcile();

		expect(proxyOf(A)).toEqual({ mode: 'system' });
		expect(session.clearCache).toHaveBeenCalledOnce();
		expect(session.clearStorageData).toHaveBeenLastCalledWith({
			storages: ['serviceworkers', 'cachestorage'],
		});
		expect(onStatus).toHaveBeenLastCalledWith({ partition: A, status: { route: 'local' } });
		expect(service.attachProblem(A)).toBeNull();
		// Nobody loads through that machine now, so its connection does not wait to idle.
		expect(tunnels.r1[0].release).toHaveBeenCalledOnce();
	});

	it('keeps the tunnel another agent of that machine still loads through', async () => {
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r1')];
		await Promise.all([service.prepare(A), service.prepare(B)]);
		agents = [remoteAgent('a', 'r1', { remoteBrowserTunnel: false }), agents[1]];
		await service.reconcile();
		expect(tunnels.r1[0].release).not.toHaveBeenCalled();
	});

	it('moves a page main opened while the agent was local, once the agent is on a remote', async () => {
		agents = [{ id: 'a' }];
		// An offscreen page: no view of it asks for the new route.
		await service.open(A);
		agents = [remoteAgent('a', 'r1')];
		await service.reconcile();
		expect(closeHostPages).toHaveBeenCalledExactlyOnceWith(A);
		expect(proxyOf(A).mode).toBe('fixed_servers');
		expect(service.isTunneled(A)).toBe(true);
	});

	it('ends on the route the agent has when it changes while the first one is put in place', async () => {
		agents = [remoteAgent('a', 'r1')];
		await service.prepare(A);
		agents = [remoteAgent('a', 'r2')];
		sessions.get(A)!.setProxy.mockImplementationOnce(async () => {
			agents = [remoteAgent('a', 'r2', { remoteBrowserTunnel: false })];
		});
		expect(await service.prepare(A)).toEqual({ route: 'local' });
		expect(proxyOf(A)).toEqual({ mode: 'system' });
	});

	it('ends the tunnel when the tab asks for its new route before the change is noticed', async () => {
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r1')];
		await service.prepare(A);
		await service.prepare(B);
		agents = [remoteAgent('a', 'r1', { remoteBrowserTunnel: false }), remoteAgent('b', 'r1')];
		await service.prepare(A);
		await service.reconcile();
		expect(tunnels.r1[0].release).not.toHaveBeenCalled();
		agents = agents.map((agent) => ({ ...agent, remoteBrowserTunnel: false }));
		await service.prepare(B);
		expect(tunnels.r1[0].release).toHaveBeenCalledOnce();
	});

	it('refuses pages on a remote route whose last change did not finish, and does it again in full', async () => {
		agents = [remoteAgent('a', 'r1')];
		await service.prepare(A);
		// The proxy goes back to this computer, and then the clear fails.
		agents = [remoteAgent('a', 'r1', { remoteBrowserTunnel: false })];
		sessions.get(A)!.clearCache.mockRejectedValueOnce(new Error('disk'));
		await expect(service.prepare(A)).rejects.toThrow('disk');
		agents = [remoteAgent('a', 'r1')];
		expect(proxyOf(A)).toEqual({ mode: 'system' });
		expect(service.attachProblem(A)).toContain('not in place');

		await service.prepare(A);
		expect(proxyOf(A).mode).toBe('fixed_servers');
		expect(service.attachProblem(A)).toBeNull();
	});

	it('refuses pages while the route is being changed', async () => {
		agents = [remoteAgent('a', 'r1')];
		await service.prepare(A);
		agents = [remoteAgent('a', 'r1', { remoteBrowserTunnel: false })];
		let during: string | null = null;
		sessions.get(A)!.clearCache.mockImplementationOnce(async () => {
			agents = [remoteAgent('a', 'r1')];
			during = service.attachProblem(A);
		});
		await service.prepare(A);
		expect(during).toContain('not in place');
		expect(proxyOf(A).mode).toBe('fixed_servers');
		expect(service.attachProblem(A)).toBeNull();
	});

	it('has a tunnel even when another agent closed it while this route was put in place', async () => {
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r1')];
		await service.prepare(A);
		await service.prepare(B);
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r2')];
		await service.prepare(B);
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r1')];
		sessions.get(B)!.setProxy.mockImplementationOnce(async () => {
			// B looks like it is going elsewhere for a moment, just as A leaves the machine.
			agents = [{ id: 'a' }, remoteAgent('b', 'r2')];
			await service.prepare(A);
			agents = [{ id: 'a' }, remoteAgent('b', 'r1')];
		});
		await service.prepare(B);
		expect(tunnels.r1[0].release).toHaveBeenCalledOnce();
		expect(tunnels.r1).toHaveLength(2);
		expect(service.status(B)).toMatchObject({ route: 'remote', state: 'connecting' });
	});

	it('comes back by itself when a remote is switched off and on again', async () => {
		agents = [remoteAgent('a', 'r1')];
		await service.prepare(A);
		problems.r1 = 'Turned off.';
		await service.reconcile();
		expect(service.status(A)).toMatchObject({ state: 'down', error: 'Turned off.' });
		delete problems.r1;
		await service.reconcile();
		expect(tunnels.r1).toHaveLength(2);
		expect(service.status(A)).toMatchObject({ state: 'connecting' });
	});

	it('dials again when the remote is edited, on the same proxy port', async () => {
		agents = [remoteAgent('a', 'r1')];
		await service.prepare(A);
		const { proxyRules } = proxyOf(A);
		configKeys.r1 = '2';
		// What the old computer served is gone before the new one can be reached.
		sessions.get(A)!.clearStorageData.mockImplementation(async () => {
			expect(tunnels.r1).toHaveLength(1);
		});
		await service.reconcile();
		expect(sessions.get(A)!.clearCache).toHaveBeenCalledTimes(2);
		expect(tunnels.r1).toHaveLength(2);
		expect(tunnels.r1[0].release).toHaveBeenCalledOnce();
		expect(proxyOf(A)).toMatchObject({ mode: 'fixed_servers', proxyRules });
	});

	it('dials an edited remote only when every agent on it is clear of the old computer', async () => {
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r1')];
		await service.prepare(A);
		await service.prepare(B);
		configKeys.r1 = '2';
		// A is clear and B is not: B still holds a service worker of the old computer.
		sessions.get(B)!.clearCache.mockRejectedValueOnce(new Error('disk'));
		await expect(service.reconcile()).rejects.toThrow('disk');
		expect(service.attachProblem(A)).toBeNull();
		expect(service.attachProblem(B)).toContain('not in place');
		expect(tunnels.r1).toHaveLength(1);
		expect(service.status(A)).toMatchObject({ state: 'down' });

		// It goes on when B leaves the remote.
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r2')];
		await service.prepare(B);
		expect(tunnels.r1).toHaveLength(2);
	});

	it('clears the agent that blocks the shared tunnel when another one is retried', async () => {
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r1')];
		await service.prepare(A);
		await service.prepare(B);
		configKeys.r1 = '2';
		sessions.get(B)!.clearCache.mockRejectedValueOnce(new Error('disk'));
		await expect(service.reconcile()).rejects.toThrow('disk');
		expect(await service.retry(A)).toMatchObject({ state: 'connecting' });
		expect(tunnels.r1).toHaveLength(2);
		expect(service.attachProblem(B)).toBeNull();
	});

	it('reports a failed move as down, even when the new machine is reachable', async () => {
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r2')];
		await service.prepare(A);
		await service.prepare(B);
		tunnels.r2[0].become({ state: 'up' });
		agents = [remoteAgent('a', 'r2'), remoteAgent('b', 'r2')];
		sessions.get(A)!.clearCache.mockRejectedValueOnce(new Error('disk'));
		await expect(service.reconcile()).rejects.toThrow('disk');
		expect(onStatus).toHaveBeenLastCalledWith({
			partition: A,
			status: expect.objectContaining({ routeKey: 'remote:r2', state: 'down', error: 'disk' }),
		});
	});

	it('opens nothing here when the agent is removed while its page waits', async () => {
		agents = [remoteAgent('a', 'r1')];
		const opened = service.open(A);
		const refused = expect(opened).rejects.toThrow('was removed');
		await vi.waitFor(() => expect(tunnels.r1).toHaveLength(1), { interval: 5 });
		agents = [];
		await refused;
	});

	it('is down with the reason when the remote no longer exists', async () => {
		agents = [remoteAgent('a', 'gone')];
		expect(await service.open(A)).toMatchObject({ state: 'down', error: 'No such remote.' });
		expect(tunnels).toEqual({});
	});

	it('puts the new route in place when the agent moves while a page waits for the old one', async () => {
		agents = [remoteAgent('b', 'r2')];
		await service.prepare(B);
		tunnels.r2[0].become({ state: 'up' });
		agents = [remoteAgent('a', 'r1'), remoteAgent('b', 'r2')];
		const opened = service.open(A);
		await vi.waitFor(() => expect(tunnels.r1).toHaveLength(1), { interval: 5 });
		agents = [remoteAgent('a', 'r2'), remoteAgent('b', 'r2')];
		expect(await opened).toMatchObject({ routeKey: 'remote:r2', state: 'up' });
		expect(service.attachProblem(A)).toBeNull();
		expect(proxyOf(A).proxyRules).toBe(proxyOf(B).proxyRules);
	});

	it('waits for a page that cannot show a connecting state', async () => {
		agents = [remoteAgent('a', 'r1')];
		const opened = service.open(A);
		await vi.waitFor(() => expect(tunnels.r1).toHaveLength(1), { interval: 5 });
		tunnels.r1[0].become({ state: 'up' });
		expect(await opened).toMatchObject({ state: 'up' });
	});

	it('closes a tunnel no page uses, and opens it again for the next one', async () => {
		agents = [remoteAgent('a', 'r1')];
		await service.prepare(A);
		openPartitions.add(A);
		service.closeIdle(Date.now() + 5000);
		expect(tunnels.r1[0].release).not.toHaveBeenCalled();

		openPartitions.clear();
		service.closeIdle(Date.now() + 10_000);
		expect(tunnels.r1[0].release).toHaveBeenCalledOnce();
		expect(onStatus).toHaveBeenLastCalledWith({
			partition: A,
			status: expect.objectContaining({ state: 'down' }),
		});

		await service.prepare(A);
		expect(tunnels.r1).toHaveLength(2);
	});
});
