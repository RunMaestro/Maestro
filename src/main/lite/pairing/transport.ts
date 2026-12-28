import { request } from 'node:https';
import { request as httpRequest } from 'node:http';
import { tailnetDestination } from '../tailnet';
import { lanDestination } from '../lan';
import { connectionOrigin } from '../discovery/types';
import { isTokenlessRedirect } from '../../web-server/tokenless';
import { PAIR_PATH, type PairingTransport, type Route } from './protocol';
export interface PrivateRouteOptions {
	signal?: AbortSignal;
	nonPrivateError?: string;
	peerMismatchError?: string;
	onLanError?: (error: unknown) => never;
}

/**
 * Resolve and bind a direct private LAN or Tailscale route, verifying Tailscale peerId identity.
 * Returns undefined for non-direct (HTTPS) endpoints.
 */
export async function resolvePrivateRoute(
	route: Pick<Route, 'endpoint' | 'source' | 'peerId'>,
	options: PrivateRouteOptions = {}
): Promise<
	| Awaited<ReturnType<typeof lanDestination>>
	| Awaited<ReturnType<typeof tailnetDestination>>
	| undefined
> {
	if (!route.endpoint.startsWith('http:')) return undefined;
	if (route.source !== 'tailscale' && route.source !== 'lan') {
		throw new Error(
			options.nonPrivateError ?? 'Direct transport requires a private LAN or Tailscale host.'
		);
	}
	if (route.source === 'lan') {
		try {
			return await lanDestination(route.endpoint, options.signal);
		} catch (error) {
			if (options.onLanError) options.onLanError(error);
			throw error;
		}
	}
	const bound = await tailnetDestination(
		route.endpoint,
		options.signal ?? AbortSignal.timeout(5000)
	);
	if (bound.peerId !== route.peerId) {
		throw new Error(
			options.peerMismatchError ?? 'Tailscale node identity changed. Refresh and verify the host.'
		);
	}
	return bound;
}

/** Fixed routes, no redirects or ambient proxy. Direct mode binds its verified private interface. */
export function pairingTransport(route: Route, send?: typeof request): PairingTransport {
	const origin = connectionOrigin(route.endpoint);
	const direct = origin.startsWith('http:');
	if (direct && route.source !== 'tailscale' && route.source !== 'lan')
		throw new Error('Direct transport requires a private LAN or Tailscale host.');
	return {
		/** Revalidate private pairing destinations, preserving cancellation and reporting LAN binding failures as transport errors. */
		async call<T>(operation: string, payload: unknown, signal?: AbortSignal): Promise<T> {
			if (!/^[a-z]+$/.test(operation)) return Promise.reject(new Error('invalid-operation'));
			const data = JSON.stringify({ route, payload });
			if (Buffer.byteLength(data) > 16384) return Promise.reject(new Error('request-too-large'));
			const bound = await resolvePrivateRoute(
				{ endpoint: origin, source: route.source, peerId: route.peerId },
				{
					signal,
					onLanError: () => {
						throw new Error(signal?.aborted ? 'cancelled' : 'lan-connection-failed');
					},
				}
			);
			return new Promise((resolve, reject) => {
				const req = (send ?? (direct ? httpRequest : request))(
					origin + PAIR_PATH + '/' + operation,
					{
						...bound,
						method: 'POST',
						signal,
						rejectUnauthorized: true,
						headers: {
							'content-type': 'application/json',
							'content-length': Buffer.byteLength(data),
						},
					},
					(res) => {
						const chunks: Buffer[] = [];
						let size = 0;
						res.on('data', (chunk: Buffer) => {
							size += chunk.length;
							if (size > 32768) {
								req.destroy();
								reject(new Error('response-too-large'));
							} else chunks.push(chunk);
						});
						res.on('error', () => reject(new Error('connection-lost')));
						res.on('end', () => {
							if (res.statusCode === 403) {
								try {
									const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
										error?: unknown;
									};
									if (typeof body?.error === 'string' && body.error) {
										reject(new Error(body.error));
										return;
									}
								} catch {
									/* Non-JSON 403 falls through to authentication-required-use-manual. */
								}
							}
							if (isTokenlessRedirect(res.statusCode, res.headers?.location)) {
								reject(new Error('pairing-disabled'));
								return;
							}
							if (
								res.statusCode === 401 ||
								res.statusCode === 403 ||
								((res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400)
							) {
								reject(new Error('authentication-required-use-manual'));
								return;
							}
							try {
								const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
								if (res.statusCode !== 200)
									reject(
										new Error(typeof body.error === 'string' ? body.error : 'pairing-unavailable')
									);
								else resolve(body as T);
							} catch {
								reject(new Error('invalid-host-response'));
							}
						});
					}
				);
				const deadline = setTimeout(() => req.destroy(new Error('connection-timeout')), 5000);
				req.once('close', () => clearTimeout(deadline));
				req.on('error', () =>
					reject(
						new Error(
							signal?.aborted
								? 'cancelled'
								: direct
									? route.source === 'lan'
										? 'lan-connection-failed'
										: 'tailnet-connection-failed'
									: 'tls-or-connection-failed'
						)
					)
				);
				req.end(data);
			});
		},
	};
}
