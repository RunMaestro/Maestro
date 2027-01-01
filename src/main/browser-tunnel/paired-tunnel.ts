/**
 * A browser tunnel to a host paired without SSH, over the connection its pairing already has.
 *
 * The pairing's transport says only that its address is known, not that the host answers. So the
 * tunnel holds one idle socket to the host's TCP route: open means up, closed means down, and a
 * missed ping closes it. See `src/shared/pairedTcp.ts` for the wire.
 */

import type { Duplex } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import WebSocket, { createWebSocketStream } from 'ws';
import type { PairedHostEndpoint } from '../../shared/maestro-lib/client/discovery';
import type { PeerTransportLease } from '../../shared/maestro-lib/client/peer-connection';
import {
	formatTcpTarget,
	TCP_DIAL_FAILED_CLOSE_CODE,
	TCP_NETWORK_OFF_CLOSE_CODE,
	TCP_REFUSED_CLOSE_CODE,
	TCP_TARGET_HEADER,
} from '../../shared/pairedTcp';
import { ADMISSION_HEADER, CONNECT_TCP_PATH } from '../lite/pairing/protocol';
import { BLOCKED_ADDRESS_CODE } from './address-filter';
import { serveSocks5, SOCKS_REPLY, SocksDialError } from './local-proxy';
import type { RemoteTunnel, RemoteTunnelStatus } from './remote-tunnel';

const OPEN_TIMEOUT_MS = 15_000;
const PING_MS = 15_000;
const BACKOFF_INITIAL_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

const DIAL_REPLIES: Record<string, number> = {
	ECONNREFUSED: SOCKS_REPLY.refused,
	EHOSTUNREACH: SOCKS_REPLY.hostUnreachable,
	ENETUNREACH: SOCKS_REPLY.hostUnreachable,
	ENOTFOUND: SOCKS_REPLY.hostUnreachable,
	ETIMEDOUT: SOCKS_REPLY.hostUnreachable,
	[BLOCKED_ADDRESS_CODE]: SOCKS_REPLY.notAllowed,
};

/** The host answered and its owner does not allow this computer its network. */
class NetworkOffError extends Error {
	constructor(machine: string) {
		super(
			`The owner of ${machine} has not allowed this computer to open web pages through its network. On ${machine}, open Remote Desktop Access, choose Manage access, and turn on network access for this computer.`
		);
	}
}

export interface PairedTunnelOptions {
	/** The host's name, for messages. */
	machine: string;
	backoffInitialMs?: number;
	pingMs?: number;
}

export function pairedRemoteTunnel(
	transport: PeerTransportLease,
	options: PairedTunnelOptions
): RemoteTunnel {
	const { machine } = options;
	const backoffInitialMs = options.backoffInitialMs ?? BACKOFF_INITIAL_MS;
	const pingMs = options.pingMs ?? PING_MS;
	const listeners = new Set<() => void>();
	const sockets = new Set<WebSocket>();
	let current: RemoteTunnelStatus = { state: 'connecting' };
	let attempts = 0;
	let retryTimer: NodeJS.Timeout | undefined;
	let released = false;

	const setStatus = (status: RemoteTunnelStatus) => {
		current = status;
		for (const listener of [...listeners]) listener();
	};

	/**
	 * One socket to the host's TCP route, handed to `opened` inside the host's first frame: a
	 * server's own first bytes can be right behind it, and a later reader would miss them.
	 */
	const openSocket = <T>(
		endpoint: PairedHostEndpoint,
		opened: (socket: WebSocket) => T,
		target?: string
	): Promise<T> =>
		new Promise((resolve, reject) => {
			const url = new URL(endpoint.wsUrl);
			url.pathname = CONNECT_TCP_PATH;
			url.search = '';
			const socket = new WebSocket(url, {
				perMessageDeflate: false,
				handshakeTimeout: OPEN_TIMEOUT_MS,
				headers: {
					[ADMISSION_HEADER]: endpoint.credential,
					...(endpoint.hostHeader ? { Host: endpoint.hostHeader } : {}),
					...(target ? { [TCP_TARGET_HEADER]: target } : {}),
				},
			});
			sockets.add(socket);
			const timer = setTimeout(() => {
				socket.terminate();
				reject(new Error(`${machine} did not answer.`));
			}, OPEN_TIMEOUT_MS);
			timer.unref?.();
			socket.once('unexpected-response', (_request, response: IncomingMessage) => {
				reject(new Error(refusalMessage(machine, response.statusCode)));
				response.resume();
				socket.terminate();
			});
			socket.on('error', (error: NodeJS.ErrnoException) =>
				reject(new Error(`${machine} did not answer (${error.code ?? error.message}).`))
			);
			socket.once('close', (code, reason) => {
				clearTimeout(timer);
				sockets.delete(socket);
				if (code === TCP_DIAL_FAILED_CLOSE_CODE) {
					const why = reason.toString();
					reject(new SocksDialError(why, DIAL_REPLIES[why] ?? SOCKS_REPLY.failed));
				} else if (code === TCP_NETWORK_OFF_CLOSE_CODE) {
					reject(new NetworkOffError(machine));
				} else if (code === TCP_REFUSED_CLOSE_CODE) {
					reject(new Error(refusalMessage(machine, 403)));
				} else {
					reject(new Error(`${machine} closed the connection.`));
				}
			});
			socket.once('message', () => {
				clearTimeout(timer);
				resolve(opened(socket));
			});
		});

	const down = (error: Error) => {
		if (released) return;
		for (const socket of sockets) socket.terminate();
		const delay = Math.min(BACKOFF_MAX_MS, backoffInitialMs * 2 ** attempts++);
		clearTimeout(retryTimer);
		retryTimer = setTimeout(() => void hold(), delay);
		retryTimer.unref?.();
		setStatus({
			state: 'down',
			error: error.message,
			...(error instanceof NetworkOffError ? { refused: true } : {}),
		});
	};

	/** Hold the idle socket. The generation drops an attempt that a newer one replaced. */
	let generation = 0;
	const hold = async (): Promise<void> => {
		const mine = ++generation;
		const stale = () => released || mine !== generation;
		clearTimeout(retryTimer);
		const state = transport.state();
		// The transport has its own backoff, and calls `sync` when it moves.
		if (state.status !== 'up') return;
		try {
			const socket = await openSocket(state.endpoint as PairedHostEndpoint, (opened) => opened);
			if (stale()) {
				socket.terminate();
				return;
			}
			attempts = 0;
			let alive = true;
			socket.on('pong', () => (alive = true));
			const ping = setInterval(() => {
				if (!alive) socket.terminate();
				alive = false;
				if (socket.readyState === WebSocket.OPEN) socket.ping();
			}, pingMs);
			ping.unref?.();
			socket.once('close', (code) => {
				clearInterval(ping);
				if (stale()) return;
				if (code === TCP_NETWORK_OFF_CLOSE_CODE) down(new NetworkOffError(machine));
				else if (code === TCP_REFUSED_CLOSE_CODE) down(new Error(refusalMessage(machine, 403)));
				else down(new Error(`The connection to ${machine} dropped.`));
			});
			setStatus({ state: 'up' });
		} catch (error) {
			if (!stale()) down(error instanceof Error ? error : new Error(String(error)));
		}
	};

	const sync = () => {
		const state = transport.state();
		if (state.status === 'up') {
			void hold();
			return;
		}
		generation++;
		clearTimeout(retryTimer);
		for (const socket of sockets) socket.terminate();
		setStatus(
			state.status === 'down'
				? { state: 'down', error: state.error.message }
				: { state: 'connecting' }
		);
	};
	const stopListening = transport.onChange(sync);
	sync();

	const dial = async (host: string, port: number): Promise<Duplex> => {
		const state = transport.state();
		if (current.state !== 'up' || state.status !== 'up') throw new Error('The tunnel is down.');
		return openSocket(
			state.endpoint as PairedHostEndpoint,
			(socket) => createWebSocketStream(socket),
			formatTcpTarget({ host, port })
		);
	};

	return {
		status: () => current,
		onChange: (listener) => {
			listeners.add(listener);
		},
		handle: (client) => {
			if (current.state === 'up') serveSocks5(client, dial);
			else client.destroy();
		},
		retry: () => {
			if (current.state === 'up') return;
			attempts = 0;
			if (transport.state().status === 'up') {
				setStatus({ state: 'connecting' });
				void hold();
			} else {
				transport.restart();
			}
		},
		release: async () => {
			if (released) return;
			released = true;
			generation++;
			clearTimeout(retryTimer);
			listeners.clear();
			stopListening();
			for (const socket of sockets) socket.terminate();
			await transport.release();
		},
	};
}

function refusalMessage(machine: string, statusCode: number | undefined): string {
	if (statusCode === 403) {
		return `${machine} refused this computer. Pair the two again from Settings to reconnect.`;
	}
	if (statusCode === 503) return `${machine} is refreshing its connection.`;
	return `Maestro on ${machine} is too old to carry browser tabs. Update it, or turn off the browser tunnel for this agent.`;
}
