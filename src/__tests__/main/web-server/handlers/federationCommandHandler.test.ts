// Covers the federation_command WebSocket message behind `maestro-cli federation peers|reconnect`.
// It must reach the ONE PeerMirrorService the desktop's `federation:*` IPC reads, refuse a browser
// socket before touching it (reconnect dials SSH), and answer the feature's own "turned off"
// message while Federation is off (no service exists then).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebSocket } from 'ws';
import type { MirrorPeerSummary } from '../../../../shared/maestro-lib/client/peer-mirror';

vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getPluginManager: () => null,
	getActivePluginManager: () => null,
	isPluginsFeatureEnabled: () => false,
}));

const PEERS: MirrorPeerSummary[] = [
	{
		peerId: 'buildbox',
		remoteId: 'remote-1',
		name: 'buildbox',
		connection: 'connected',
		agentCount: 3,
	},
	{
		peerId: 'gpu',
		remoteId: 'remote-2',
		name: 'gpu',
		connection: 'host-down',
		error: 'No host is running on gpu.',
		agentCount: 0,
	},
];

const service = {
	peers: vi.fn(() => PEERS),
	reconnect: vi.fn(async (peerId: string) =>
		peerId === 'buildbox'
			? { ok: true, peer: PEERS[0] }
			: { ok: false, error: 'No host is running on gpu.', peer: PEERS[1] }
	),
};
const running = vi.hoisted(() => ({ on: true }));
const auto = vi.hoisted(() => ({
	snapshot: vi.fn(() => ({ autoMove: true, running: false, remotes: [], agents: [] })),
	runNow: vi.fn(async () => ({
		autoMove: true,
		running: false,
		lastPassAt: 5,
		remotes: [],
		agents: [],
	})),
}));
const hosted = vi.hoisted(() => ({
	request: vi.fn(async (_request: unknown) => ({ success: true, conflicts: [] })),
}));
vi.mock('../../../../main/federation/federation-window', () => ({
	requestFederationWindow: hosted.request,
}));
const comeHome = vi.hoisted(() => ({ report: null as unknown }));
const idle = vi.hoisted(() => ({ autoMove: false, running: false, remotes: [], agents: [] }));
vi.mock('../../../../main/federation', () => ({
	getPeerMirrorService: () => (running.on ? service : null),
	autoFederationSnapshot: () => (running.on ? auto.snapshot() : idle),
	runAutoFederationNow: async () => (running.on ? auto.runNow() : idle),
	getComeHomeRunner: () => ({ lastReport: () => comeHome.report }),
}));

import { WebSocketMessageHandler } from '../../../../main/web-server/handlers/messageHandlers';
import type { WebClient } from '../../../../main/web-server/handlers/messageHandlers';

function client(cli: boolean): WebClient {
	return {
		socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebClient['socket'],
		id: cli ? 'cli-1' : 'browser-1',
		connectedAt: 0,
		...(cli ? { cli: true } : {}),
	};
}

function lastResponse(c: WebClient): Record<string, unknown> {
	const calls = (c.socket.send as ReturnType<typeof vi.fn>).mock.calls;
	return JSON.parse(calls[calls.length - 1][0] as string);
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('federation_command handler', () => {
	let handler: WebSocketMessageHandler;

	async function send(c: WebClient, payload: Record<string, unknown>) {
		handler.handleMessage(c, { type: 'federation_command', requestId: 'q', ...payload } as never);
		await flush();
		return lastResponse(c);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		running.on = true;
		comeHome.report = null;
		handler = new WebSocketMessageHandler();
		handler.setCallbacks({} as never);
	});

	it('refuses a browser (non-CLI) client without touching the service', async () => {
		const browser = client(false);
		expect(await send(browser, { action: 'reconnect', peer: 'buildbox' })).toMatchObject({
			type: 'federation_command_result',
			success: false,
			requestId: 'q',
		});
		expect(service.peers).not.toHaveBeenCalled();
		expect(service.reconnect).not.toHaveBeenCalled();
	});

	it.each(['collapse-station', 'expand-station'] as const)(
		'forwards an explicit CLI subgroup %s by its exact host group ID and validates the target',
		async (action) => {
			const request = { action: `${action}-group`, remoteId: 'remote-1', group: 'group-1' };
			expect(await send(client(false), request)).toMatchObject({ success: false });
			expect(await send(client(true), { ...request, group: '' })).toMatchObject({ success: false });
			expect(await send(client(true), { ...request, group: 123 })).toMatchObject({
				success: false,
			});
			expect(
				await send(client(true), { action: request.action, remoteId: request.remoteId })
			).toMatchObject({ success: false });
			expect(await send(client(true), { ...request, action: 'unlink-station' })).toMatchObject({
				success: false,
			});
			expect(await send(client(true), { ...request, action })).toMatchObject({ success: false });
			expect(hosted.request).not.toHaveBeenCalled();
			expect(await send(client(true), request)).toMatchObject({ success: true });
			expect(hosted.request).toHaveBeenCalledWith({ ...request, action });
			const rootRequest = { action, remoteId: request.remoteId };
			expect(await send(client(true), rootRequest)).toMatchObject({ success: true });
			expect(hosted.request).toHaveBeenLastCalledWith(rootRequest);
		}
	);

	it('lists the peers the service mirrors', async () => {
		expect(await send(client(true), { action: 'peers' })).toEqual({
			type: 'federation_command_result',
			success: true,
			peers: PEERS,
			requestId: 'q',
			timestamp: expect.any(Number),
		});
	});

	it('only lets the CLI change local links and allows unlinking with Federation off', async () => {
		running.on = false;
		const request = { action: 'unlink-station', remoteId: 'remote-2' };
		expect(await send(client(false), request)).toMatchObject({ success: false });
		expect(await send(client(true), { action: 'unlink-station' })).toMatchObject({
			success: false,
			error: 'Name the station by its SSH remote ID',
		});
		expect(hosted.request).not.toHaveBeenCalled();
		expect(await send(client(true), request)).toMatchObject({ success: true });
		expect(hosted.request).toHaveBeenCalledWith(request);
		expect(service.reconnect).not.toHaveBeenCalled();
	});

	it('resolves the peer ref, then reconnects through the service', async () => {
		expect(await send(client(true), { action: 'reconnect', peer: 'BUILDBOX' })).toMatchObject({
			success: true,
			peer: PEERS[0],
		});
		expect(service.reconnect).toHaveBeenCalledWith('buildbox');

		expect(await send(client(true), { action: 'reconnect', peer: 'remote-2' })).toMatchObject({
			success: false,
			error: 'No host is running on gpu.',
			peer: PEERS[1],
		});
		expect(service.reconnect).toHaveBeenLastCalledWith('gpu');
	});

	it('refuses an unknown or missing peer without reconnecting', async () => {
		expect(await send(client(true), { action: 'reconnect', peer: 'nope' })).toMatchObject({
			success: false,
			error: 'Not a mirrored peer: nope',
		});
		expect(await send(client(true), { action: 'reconnect' })).toMatchObject({
			success: false,
			error: 'Name the peer to reconnect',
		});
		expect(service.reconnect).not.toHaveBeenCalled();
	});

	it('refuses an unknown action', async () => {
		expect(await send(client(true), { action: 'lift' })).toMatchObject({
			success: false,
			error: 'Unknown federation action: lift',
		});
	});

	it('answers the automatic Federation snapshot, and runs a pass for auto-run', async () => {
		expect(await send(client(true), { action: 'auto-status' })).toMatchObject({
			success: true,
			auto: { autoMove: true, agents: [] },
		});
		expect(await send(client(true), { action: 'auto-run' })).toMatchObject({
			success: true,
			auto: { lastPassAt: 5 },
		});
		expect(auto.runNow).toHaveBeenCalledTimes(1);
	});

	it('answers federation auto with hosting off, with what the come-home job did', async () => {
		running.on = false;
		const report = {
			startedAt: 1,
			finishedAt: 2,
			agents: [{ id: 'a1', name: 'Docs', from: 'box:h1', result: 'online', notices: [] }],
		};
		comeHome.report = report;
		expect(await send(client(true), { action: 'auto-status' })).toMatchObject({
			success: true,
			auto: { autoMove: false, remotes: [], agents: [], comeHome: report },
		});
		// Run Now with hosting off dials nothing: the idle snapshot, with the same report.
		expect(await send(client(true), { action: 'auto-run' })).toMatchObject({
			success: true,
			auto: { ...idle, comeHome: report },
		});
		expect(auto.runNow).not.toHaveBeenCalled();

		running.on = true;
		expect(await send(client(true), { action: 'auto-status' })).toMatchObject({
			success: true,
			auto: { autoMove: true, comeHome: report },
		});
		comeHome.report = null;
	});

	it('answers the idle automatic Federation snapshot while it does not run (hosted agents off)', async () => {
		running.on = false;
		expect(await send(client(true), { action: 'auto-status' })).toMatchObject({
			success: true,
			auto: idle,
		});
		expect(await send(client(true), { action: 'auto-run' })).toMatchObject({
			success: true,
			auto: idle,
		});
		expect(auto.runNow).not.toHaveBeenCalled();
	});

	it('answers the not-running message while no service runs', async () => {
		running.on = false;
		const reply = await send(client(true), { action: 'peers' });
		expect(reply).toMatchObject({ success: false });
		expect(String(reply.error)).toContain('Federation is not running yet');
	});

	it('asks the settings sync window for the conflicts', async () => {
		expect(await send(client(true), { action: 'conflicts' })).toMatchObject({
			success: true,
			conflicts: [],
		});
		expect(hosted.request).toHaveBeenCalledWith({ action: 'list' });
	});

	it('settles a conflict, and refuses one with no agent, field, or side', async () => {
		await send(client(true), {
			action: 'resolve-conflict',
			agent: 'buildbox:a1',
			field: 'nudgeMessage',
			take: 'value',
			value: ' merged ',
		});
		expect(hosted.request).toHaveBeenCalledWith({
			action: 'resolve',
			agent: 'buildbox:a1',
			field: 'nudgeMessage',
			resolution: { take: 'value', value: 'merged' },
		});
		hosted.request.mockClear();
		expect(
			await send(client(true), { action: 'resolve-conflict', field: 'x', take: 'host' })
		).toMatchObject({ success: false, error: 'Name the hosted agent (peer:agent)' });
		expect(
			await send(client(true), { action: 'resolve-conflict', agent: 'a', field: 'x', take: 'both' })
		).toMatchObject({ success: false });
		expect(hosted.request).not.toHaveBeenCalled();
	});

	it('asks the window for the host agents the Left Bar can show', async () => {
		await send(client(true), { action: 'hosted-agents' });
		expect(hosted.request).toHaveBeenCalledWith({ action: 'hosted-agents' });
	});

	it('adds a host agent through the window, passing only the fields given', async () => {
		hosted.request.mockClear();
		await send(client(true), {
			action: 'add-agent',
			agent: ' buildbox:a1 ',
			group: ' Work ',
			name: '',
			background: true,
		});
		expect(hosted.request).toHaveBeenCalledWith({
			action: 'add-agent',
			agent: 'buildbox:a1',
			group: 'Work',
			background: true,
		});
		hosted.request.mockClear();
		expect(await send(client(true), { action: 'add-agent' })).toMatchObject({
			success: false,
			error: 'Name the host agent to add (peer:agent)',
		});
		expect(hosted.request).not.toHaveBeenCalled();
	});
});
