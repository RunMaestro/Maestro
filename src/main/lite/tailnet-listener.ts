import type { FastifyInstance } from 'fastify';
import { isTailnetPort, TAILNET_PORT, tailnetIPv4 } from './tailnet-origin';
import { isLanPort, LAN_PORT, lanInterface } from './lan';
import { openForwardingListener } from '../utils/forwarding-listener';

/** Reuses production Fastify routes on a private interface when the normal server uses another port. */
export async function listenTailnet(
	server: FastifyInstance,
	address: string,
	port = TAILNET_PORT
): Promise<() => Promise<void>> {
	if (!tailnetIPv4(address)) throw new Error('A current Tailscale interface is required.');
	if (!isTailnetPort(port)) throw new Error('Direct Tailscale listener requires a Maestro port.');
	return listenDirect(server, address, port);
}
/** Reuse an existing LAN-port server without owning its shutdown, or open a listener on the selected interface. */
export async function listenLan(
	server: FastifyInstance,
	address: string,
	port = LAN_PORT
): Promise<() => Promise<void>> {
	if (!lanInterface(address)) throw new Error('Choose an eligible private LAN interface.');
	if (!isLanPort(port)) throw new Error('Direct LAN listener requires a Maestro port.');
	const bound = server.server.address();
	if (
		bound &&
		typeof bound === 'object' &&
		bound.port === port &&
		['0.0.0.0', '::', address].includes(bound.address)
	)
		return async () => {};
	return listenDirect(server, address, port);
}
/** Route only Maestro's well-known subtree; the returned idempotent stop closes this listener and its sockets. */
async function listenDirect(
	server: FastifyInstance,
	address: string,
	port: number
): Promise<() => Promise<void>> {
	const listener = await openForwardingListener(server, {
		address,
		port,
		accepts: (req) => !!req.url && req.url.startsWith('/.well-known/maestro/'),
		label: 'Private Lite',
		logContext: 'LiteListener',
		operation: 'lite-listener:error',
	});
	return listener.stop;
}
