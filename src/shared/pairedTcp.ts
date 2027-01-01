/**
 * The wire of a TCP connection carried over a Federation pairing, read by both ends.
 *
 * A paired host has no SSH to tunnel through, so its browser tabs reach its network over the
 * connection the pairing already made: one WebSocket per TCP connection, on
 * `/.well-known/maestro/connect/tcp` (`src/main/web-server/routes/pairedTcpRoute.ts` serves it,
 * `src/main/browser-tunnel/paired-tunnel.ts` dials it).
 *
 * The target travels in a header, not in the URL, so no access log along the way records it. The
 * host answers with one text frame once it is connected, and every frame after that is bytes. A
 * socket with no target carries nothing: the client holds it open to know the host is there.
 */

export const TCP_TARGET_HEADER = 'x-maestro-tcp-target';
/** The first frame of an accepted connection. */
export const TCP_OPEN_FRAME = 'open';

/** Close code: this device's pairing does not include Federation, or was revoked. */
export const TCP_REFUSED_CLOSE_CODE = 4403;
/** Close code: paired for Federation, and the host's owner does not allow this device the network. */
export const TCP_NETWORK_OFF_CLOSE_CODE = 4405;
/** Close code: the host could not connect to the target. The reason is the error code. */
export const TCP_DIAL_FAILED_CLOSE_CODE = 4502;

export interface TcpTarget {
	host: string;
	port: number;
}

export function formatTcpTarget({ host, port }: TcpTarget): string {
	return `${host.includes(':') ? `[${host}]` : host}:${port}`;
}

/** Undefined for anything that is not one host and one port. */
export function parseTcpTarget(value: string): TcpTarget | undefined {
	const match = /^(?:\[([0-9a-f:.]+)\]|([^\s:/\\[\]@]{1,255})):(\d{1,5})$/i.exec(value);
	if (!match) return undefined;
	const port = Number(match[3]);
	if (port < 1 || port > 65535) return undefined;
	return { host: match[1] ?? match[2], port };
}
