/**
 * How the pool reaches a member: Federation's connection when there is one, its
 * own otherwise, kept while in use and closed after five quiet minutes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	remote: undefined as Record<string, unknown> | undefined,
	mirror: null as unknown,
	connect: vi.fn(),
	release: vi.fn(async () => {}),
	lost: undefined as (() => void) | undefined,
}));

vi.mock('../../../../main/stores/getters', () => ({ getSshRemoteById: () => state.remote }));
vi.mock('../../../../main/federation/auto-state', () => ({
	getPeerMirrorService: () => state.mirror,
}));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../../shared/maestro-lib/client/peer-connection', () => ({
	connectPeerClient: state.connect,
	watchPeerConnection: (_opened: unknown, onLost: () => void) => {
		state.lost = onLost;
		return () => {};
	},
}));
vi.mock('../../../../shared/maestro-lib/client/ssh-forward', () => ({
	getSshForwardManager: () => ({ acquire: vi.fn() }),
}));
vi.mock('../../../../shared/maestro-lib/client/ws-client', () => ({
	createWsMaestroClient: vi.fn(),
}));

import {
	closePoolConnections,
	withPoolClient,
} from '../../../../main/local-models/pool/pool-connections';

const CLIENT = { name: 'pool client' };
const use = (remoteId = 'r1') => withPoolClient(remoteId, async (client) => client);

beforeEach(() => {
	vi.useFakeTimers();
	state.remote = { id: 'r1', name: 'studio', host: 'studio.local', enabled: true };
	state.mirror = null;
	state.connect.mockReset().mockImplementation(async () => ({
		client: CLIENT,
		release: state.release,
	}));
	state.release.mockClear();
});

afterEach(() => {
	closePoolConnections();
	vi.useRealTimers();
});

describe('withPoolClient', () => {
	it('borrows the connection Federation already has', async () => {
		const mirrored = { name: 'mirrored' };
		state.mirror = { isRemoteConnected: () => true, hostClient: () => ({ client: mirrored }) };
		await expect(use()).resolves.toBe(mirrored);
		expect(state.connect).not.toHaveBeenCalled();
	});

	it('dials once for calls that arrive together, then closes when it goes quiet', async () => {
		await expect(Promise.all([use(), use()])).resolves.toEqual([CLIENT, CLIENT]);
		expect(state.connect).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(state.release).toHaveBeenCalledOnce();
		await use();
		expect(state.connect).toHaveBeenCalledTimes(2);
	});

	it('keeps a connection open for as long as a job uses it', async () => {
		let finish = () => {};
		const job = withPoolClient('r1', () => new Promise<void>((resolve) => (finish = resolve)));
		await vi.advanceTimersByTimeAsync(20 * 60_000);
		expect(state.release).not.toHaveBeenCalled();
		finish();
		await job;
	});

	it('dials again after a connection is lost', async () => {
		await use();
		state.lost?.();
		expect(state.release).toHaveBeenCalledOnce();
		await use();
		expect(state.connect).toHaveBeenCalledTimes(2);
	});

	it.each([
		['is gone', undefined, /no longer configured/],
		['is switched off', { id: 'r1', enabled: false }, /switched off/],
	])('refuses to dial a remote that %s', async (_name, remote, message) => {
		state.remote = remote;
		await expect(use()).rejects.toThrow(message);
		expect(state.connect).not.toHaveBeenCalled();
	});

	it('closes the connections of machines no longer in the pool, and keeps the rest', async () => {
		await use('r1');
		await use('r2');
		closePoolConnections(['r2']);
		expect(state.release).toHaveBeenCalledOnce();
		await use('r2');
		expect(state.connect).toHaveBeenCalledTimes(2);
	});
});
