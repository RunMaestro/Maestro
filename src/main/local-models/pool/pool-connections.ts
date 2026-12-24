/**
 * The connections the Maestro Pool uses to reach its members.
 *
 * Federation's live connection is borrowed when it has one. Otherwise the pool
 * opens its own: adding a machine to the pool is the user's word that Maestro
 * may connect to it, so the pool works with hosted agents off. It rides the
 * shared SSH forward, so a member never gets a second ssh.
 *
 * A connection opens on first use, one machine at a time (tunnelled remotes fail
 * under concurrent dials), and closes after five quiet minutes. With no member
 * asked, nothing runs, and the SSH and WebSocket client code is not even loaded.
 *
 * A connection never outlives the user's word for it: each use checks the SSH
 * remote again, and a remote that is edited, switched off or removed closes its
 * connection at once, with whatever job is on it.
 */

import type { PeerClient } from '../../../shared/maestro-lib/client/peer-connection';
import type { MaestroClient } from '../../../shared/maestro-lib/client/types';
import { isFederationRemote } from '../../../shared/federationRemote';
import { canonicalJson } from '../../../shared/canonicalJson';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';
import type { SshRemoteConfig } from '../../../shared/types';
import { getPeerMirrorService } from '../../federation/auto-state';
import { getSettingsStore, getSshRemoteById } from '../../stores/getters';
import { logger } from '../../utils/logger';

const LOG_CONTEXT = '[MaestroPool]';
const IDLE_CLOSE_MS = 5 * 60_000;
/** One key: dials run one after another, whichever member they are for. */
const DIAL_QUEUE = 'dial';

interface PoolConnection {
	client: MaestroClient;
	/** The SSH remote as it was dialed, to tell when the user changed it. */
	dialed: string;
	/** Jobs using it now. A connection in use never closes for being idle. */
	users: number;
	idleTimer?: ReturnType<typeof setTimeout>;
	close(): void;
}

const connections = new Map<string, PoolConnection>();
const dials = createKeyedWriteQueue();

function mirroredClient(remoteId: string): MaestroClient | null {
	const mirror = getPeerMirrorService();
	return mirror?.isRemoteConnected(remoteId) ? mirror.hostClient(remoteId).client : null;
}

/** The SSH remote of a member, when Maestro may connect to it. Throws the reason otherwise. */
function allowedRemote(remoteId: string): SshRemoteConfig {
	const remote = getSshRemoteById(remoteId);
	if (!remote) throw new Error('Its SSH remote is no longer configured.');
	if (remote.enabled === false) throw new Error('Its SSH remote is switched off.');
	if (!isFederationRemote(remote)) {
		throw new Error(
			'Hosted agents are switched off for its SSH remote, so Maestro does not dial it.'
		);
	}
	return remote;
}

/** Whether a connection still goes where the user's SSH remote says. */
function isCurrent(remoteId: string, connection: PoolConnection): boolean {
	const remote = getSshRemoteById(remoteId);
	return remote !== undefined && canonicalJson(remote) === connection.dialed;
}

/** The open connection to a member, closing it instead when its SSH remote changed. */
function heldConnection(remoteId: string): PoolConnection | undefined {
	const held = connections.get(remoteId);
	if (!held || isCurrent(remoteId, held)) return held;
	held.close();
	return undefined;
}

function armIdleClose(connection: PoolConnection): void {
	clearTimeout(connection.idleTimer);
	if (connection.users > 0) return;
	connection.idleTimer = setTimeout(() => connection.close(), IDLE_CLOSE_MS);
	connection.idleTimer.unref?.();
}

function keep(
	remote: SshRemoteConfig,
	opened: PeerClient,
	watch: (opened: PeerClient, onLost: () => void) => () => void
): PoolConnection {
	const remoteId = remote.id;
	let closed = false;
	const connection: PoolConnection = {
		client: opened.client,
		dialed: canonicalJson(remote),
		users: 0,
		close: () => {
			if (closed) return;
			closed = true;
			clearTimeout(connection.idleTimer);
			unwatch();
			unwatchRemotes();
			if (connections.get(remoteId) === connection) connections.delete(remoteId);
			opened.release().catch((error: unknown) => {
				logger.warn(`Could not close a pool connection cleanly: ${String(error)}`, LOG_CONTEXT);
			});
		},
	};
	const unwatch = watch(opened, () => connection.close());
	const unwatchRemotes = getSettingsStore().onDidChange('sshRemotes', () => {
		if (!isCurrent(remoteId, connection)) connection.close();
	});
	connections.set(remoteId, connection);
	armIdleClose(connection);
	return connection;
}

async function open(remoteId: string): Promise<PoolConnection> {
	const held = heldConnection(remoteId);
	if (held) return held;
	const remote = allowedRemote(remoteId);
	const [{ connectPeerClient, watchPeerConnection }, { getSshForwardManager }, ws] =
		await Promise.all([
			import('../../../shared/maestro-lib/client/peer-connection'),
			import('../../../shared/maestro-lib/client/ssh-forward'),
			import('../../../shared/maestro-lib/client/ws-client'),
		]);
	const opened = await connectPeerClient(remote.name || remote.host, remote, {
		acquireForward: (target) => getSshForwardManager().acquire(target),
		createClient: (endpoint) => ws.createWsMaestroClient({ endpoint }),
	});
	const connection = keep(remote, opened, watchPeerConnection);
	if (!isCurrent(remoteId, connection)) {
		connection.close();
		throw new Error('Its SSH remote changed while Maestro was connecting.');
	}
	return connection;
}

/**
 * Run `work` with a client on the Maestro at `remoteId`, connecting first when
 * nothing is connected. Rejects when the machine cannot be reached.
 */
export async function withPoolClient<T>(
	remoteId: string,
	work: (client: MaestroClient) => Promise<T>
): Promise<T> {
	const held = heldConnection(remoteId);
	allowedRemote(remoteId);
	const mirrored = mirroredClient(remoteId);
	if (mirrored) return work(mirrored);
	const connection = held ?? (await dials.enqueue(DIAL_QUEUE, () => open(remoteId)));
	connection.users += 1;
	clearTimeout(connection.idleTimer);
	try {
		return await work(connection.client);
	} finally {
		connection.users -= 1;
		if (connections.get(remoteId) === connection) armIdleClose(connection);
	}
}

/** Close every connection the pool opened (quit, or a member removed). */
export function closePoolConnections(keepRemoteIds: readonly string[] = []): void {
	for (const [remoteId, connection] of [...connections]) {
		if (!keepRemoteIds.includes(remoteId)) connection.close();
	}
}
