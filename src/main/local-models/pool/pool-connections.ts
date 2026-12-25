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
 * No job outlives the user's word for its machine. Each use compares the SSH
 * remote with what the forward dialed, since an edited remote keeps its running
 * forward until the next start. A remote that points elsewhere, or is switched
 * off or removed, fails the job on it and closes the pool's connection at once.
 */

import type { PeerClient } from '../../../shared/maestro-lib/client/peer-connection';
import type { MaestroClient } from '../../../shared/maestro-lib/client/types';
import { isFederationRemote } from '../../../shared/federationRemote';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';
import { sameSshTarget } from '../../../shared/sshConnection';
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
	dialed: SshRemoteConfig;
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

/** Whether a connection dialed with `dialed` still goes where the user's SSH remote says. */
function isCurrent(remoteId: string, dialed: SshRemoteConfig): boolean {
	const remote = getSshRemoteById(remoteId);
	return (
		remote !== undefined &&
		remote.enabled !== false &&
		isFederationRemote(remote) &&
		sameSshTarget(remote, dialed)
	);
}

/** Calls `listener` once the member's SSH remote no longer matches `dialed`. */
function whenMoved(remoteId: string, dialed: SshRemoteConfig, listener: () => void): () => void {
	return getSettingsStore().onDidChange('sshRemotes', () => {
		if (!isCurrent(remoteId, dialed)) listener();
	});
}

/**
 * Run `work` on a connection, failing it at once when its SSH remote changes under it.
 * `work` gets a signal for that, to call off what it started at the old address.
 */
async function whileCurrent<T>(
	remoteId: string,
	dialed: SshRemoteConfig | undefined,
	work: (moved: AbortSignal) => Promise<T>
): Promise<T> {
	if (!dialed || !isCurrent(remoteId, dialed)) {
		throw new Error(
			'Maestro still holds a connection to its previous address. Try again once it reconnects.'
		);
	}
	let unwatch = () => {};
	const calledOff = new AbortController();
	const moved = new Promise<never>((_resolve, reject) => {
		unwatch = whenMoved(remoteId, dialed, () => {
			// In this order: the caller hears that the remote moved, not that it cancelled.
			reject(new Error('Its SSH remote changed while the job ran.'));
			calledOff.abort();
		});
	});
	try {
		return await Promise.race([work(calledOff.signal), moved]);
	} finally {
		unwatch();
	}
}

const loadForwards = async () =>
	(await import('../../../shared/maestro-lib/client/ssh-forward')).getSshForwardManager();

/** The open connection to a member, closing it instead when its SSH remote changed. */
function heldConnection(remoteId: string): PoolConnection | undefined {
	const held = connections.get(remoteId);
	if (!held || isCurrent(remoteId, held.dialed)) return held;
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
	remoteId: string,
	dialed: SshRemoteConfig,
	opened: PeerClient,
	watch: (opened: PeerClient, onLost: () => void) => () => void
): PoolConnection {
	let closed = false;
	const connection: PoolConnection = {
		client: opened.client,
		dialed,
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
	const unwatchRemotes = whenMoved(remoteId, dialed, () => connection.close());
	connections.set(remoteId, connection);
	armIdleClose(connection);
	return connection;
}

async function open(remoteId: string): Promise<PoolConnection> {
	const held = heldConnection(remoteId);
	if (held) return held;
	const remote = allowedRemote(remoteId);
	const [{ connectPeerClient, watchPeerConnection }, forwards, ws] = await Promise.all([
		import('../../../shared/maestro-lib/client/peer-connection'),
		loadForwards(),
		import('../../../shared/maestro-lib/client/ws-client'),
	]);
	const opened = await connectPeerClient(remote.name || remote.host, remote, {
		acquireForward: (target) => forwards.acquire(target),
		createClient: (endpoint) => ws.createWsMaestroClient({ endpoint }),
	});
	// The forward is shared: when Federation already held it, it may still run to an old address.
	return keep(remoteId, forwards.dialedRemote(remoteId) ?? remote, opened, watchPeerConnection);
}

/**
 * Run `work` with a client on the Maestro at `remoteId`, connecting first when
 * nothing is connected. Rejects when the machine cannot be reached, or when its SSH
 * remote moves meanwhile; `moved` then tells `work` to stop what it started there.
 */
export async function withPoolClient<T>(
	remoteId: string,
	work: (client: MaestroClient, moved: AbortSignal) => Promise<T>
): Promise<T> {
	const held = heldConnection(remoteId);
	allowedRemote(remoteId);
	const mirrored = mirroredClient(remoteId);
	if (mirrored) {
		const dialed = (await loadForwards()).dialedRemote(remoteId);
		return whileCurrent(remoteId, dialed, (moved) => work(mirrored, moved));
	}
	const connection = held ?? (await dials.enqueue(DIAL_QUEUE, () => open(remoteId)));
	connection.users += 1;
	clearTimeout(connection.idleTimer);
	try {
		return await whileCurrent(remoteId, connection.dialed, (moved) =>
			work(connection.client, moved)
		);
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
