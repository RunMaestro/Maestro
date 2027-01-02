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
	remotesChanged: new Set<() => void>(),
	/** What a forward Federation already held was dialed with; else the remote as it is. */
	oldForward: undefined as Record<string, unknown> | undefined,
}));

vi.mock('../../../../main/stores/getters', () => ({
	getSshRemoteById: (id: string) => state.remote && { ...state.remote, id },
	getSettingsStore: () => ({
		onDidChange: (_key: string, listener: () => void) => {
			state.remotesChanged.add(listener);
			return () => state.remotesChanged.delete(listener);
		},
	}),
}));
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
	getSshForwardManager: () => ({
		acquire: vi.fn(),
		dialedRemote: () => state.oldForward ?? state.remote,
	}),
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
	state.oldForward = undefined;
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

	it.each([
		['switched off', { enabled: false }, /switched off/],
		['opted out of hosted agents', { federation: false }, /Hosted agents are switched off/],
	])('never reuses a connection to a remote since %s', async (_name, change, message) => {
		await use();
		state.remote = { ...state.remote, ...change };
		await expect(use()).rejects.toThrow(message);
		expect(state.release).toHaveBeenCalledOnce();
		expect(state.connect).toHaveBeenCalledOnce();
	});

	it('dials the new host once the remote points somewhere else', async () => {
		await use();
		state.remote = { ...state.remote, host: 'other.local' };
		await use();
		expect(state.release).toHaveBeenCalledOnce();
		expect(state.connect.mock.calls[1][1]).toMatchObject({ host: 'other.local' });
	});

	it('cuts off a running job when its remote changes, and ignores other edits', async () => {
		let finish = () => {};
		const job = withPoolClient('r1', () => new Promise<void>((resolve) => (finish = resolve)));
		const failed = expect(job).rejects.toThrow(/changed while the job ran/);
		// The connection watches the remote, and so does the job on it.
		await vi.waitFor(() => expect(state.remotesChanged.size).toBe(2), { interval: 5 });
		state.remote = { ...state.remote, name: 'renamed' };
		for (const changed of [...state.remotesChanged]) changed();
		expect(state.release).not.toHaveBeenCalled();
		state.remote = undefined;
		for (const changed of [...state.remotesChanged]) changed();
		expect(state.release).toHaveBeenCalledOnce();
		await failed;
		expect(state.remotesChanged.size).toBe(0);
		finish();
	});

	it('sends nothing over a Federation connection that still goes to the old address', async () => {
		state.mirror = { isRemoteConnected: () => true, hostClient: () => ({ client: {} }) };
		state.oldForward = state.remote;
		state.remote = { ...state.remote, host: 'other.local' };
		const work = vi.fn();
		await expect(withPoolClient('r1', work)).rejects.toThrow(/previous address/);
		expect(work).not.toHaveBeenCalled();
	});

	it('sends nothing when its own dial rides a forward that still goes to the old address', async () => {
		state.oldForward = { ...state.remote, host: 'old.local' };
		const work = vi.fn();
		await expect(withPoolClient('r1', work)).rejects.toThrow(/previous address/);
		expect(work).not.toHaveBeenCalled();
		// Once the forward starts again, the next job dials afresh and runs.
		state.oldForward = undefined;
		await expect(use()).resolves.toBe(CLIENT);
		expect(state.connect).toHaveBeenCalledTimes(2);
	});

	it('cuts off a job on a borrowed connection when its remote changes', async () => {
		state.mirror = { isRemoteConnected: () => true, hostClient: () => ({ client: {} }) };
		// The connection stays open for Federation, so the job itself has to be called off.
		const calledOff = vi.fn();
		const job = withPoolClient('r1', (_client, moved) => {
			return new Promise((_resolve, reject) => {
				moved.addEventListener('abort', () => {
					calledOff();
					reject(new Error('cancelled'));
				});
			});
		});
		const failed = expect(job).rejects.toThrow(/changed while the job ran/);
		await vi.waitFor(() => expect(state.remotesChanged.size).toBe(1), { interval: 5 });
		state.remote = { ...state.remote, username: 'someone-else' };
		for (const changed of [...state.remotesChanged]) changed();
		await failed;
		expect(calledOff).toHaveBeenCalledOnce();
	});

	it('does not borrow a Federation connection to a remote that is switched off', async () => {
		const hostClient = vi.fn(() => ({ client: {} }));
		state.mirror = { isRemoteConnected: () => true, hostClient };
		state.remote = { ...state.remote, enabled: false };
		await expect(use()).rejects.toThrow(/switched off/);
		expect(hostClient).not.toHaveBeenCalled();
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
