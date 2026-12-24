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
 */

import type { PeerClient } from '../../../shared/maestro-lib/client/peer-connection';
import type { MaestroClient } from '../../../shared/maestro-lib/client/types';
import { isFederationRemote } from '../../../shared/federationRemote';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';
import { getPeerMirrorService } from '../../federation/auto-state';
import { getSshRemoteById } from '../../stores/getters';
import { logger } from '../../utils/logger';

const LOG_CONTEXT = '[MaestroPool]';
const IDLE_CLOSE_MS = 5 * 60_000;
/** One key: dials run one after another, whichever member they are for. */
const DIAL_QUEUE = 'dial';

interface PoolConnection {
	client: MaestroClient;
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

function armIdleClose(connection: PoolConnection): void {
	clearTimeout(connection.idleTimer);
	if (connection.users > 0) return;
	connection.idleTimer = setTimeout(() => connection.close(), IDLE_CLOSE_MS);
	connection.idleTimer.unref?.();
}

function keep(
	remoteId: string,
	opened: PeerClient,
	watch: (opened: PeerClient, onLost: () => void) => () => void
): PoolConnection {
	let closed = false;
	const connection: PoolConnection = {
		client: opened.client,
		users: 0,
		close: () => {
			if (closed) return;
			closed = true;
			clearTimeout(connection.idleTimer);
			unwatch();
			if (connections.get(remoteId) === connection) connections.delete(remoteId);
			opened.release().catch((error: unknown) => {
				logger.warn(`Could not close a pool connection cleanly: ${String(error)}`, LOG_CONTEXT);
			});
		},
	};
	const unwatch = watch(opened, () => connection.close());
	connections.set(remoteId, connection);
	armIdleClose(connection);
	return connection;
}

async function open(remoteId: string): Promise<PoolConnection> {
	const held = connections.get(remoteId);
	if (held) return held;
	const remote = getSshRemoteById(remoteId);
	if (!remote) throw new Error('Its SSH remote is no longer configured.');
	if (remote.enabled === false) throw new Error('Its SSH remote is switched off.');
	if (!isFederationRemote(remote)) {
		throw new Error(
			'Hosted agents are switched off for its SSH remote, so Maestro does not dial it.'
		);
	}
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
	return keep(remoteId, opened, watchPeerConnection);
}

/**
 * Run `work` with a client on the Maestro at `remoteId`, connecting first when
 * nothing is connected. Rejects when the machine cannot be reached.
 */
export async function withPoolClient<T>(
	remoteId: string,
	work: (client: MaestroClient) => Promise<T>
): Promise<T> {
	const mirrored = mirroredClient(remoteId);
	if (mirrored) return work(mirrored);
	const connection =
		connections.get(remoteId) ?? (await dials.enqueue(DIAL_QUEUE, () => open(remoteId)));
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
