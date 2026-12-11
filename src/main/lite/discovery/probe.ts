import { LITE_MIN_SETUP_REVISION, type Candidate } from '../../../shared/lite-discovery';
import { request } from 'node:https';
import { request as httpRequest } from 'node:http';
import { tailnetDestination } from '../tailnet';
import { lanDestination } from '../lan';
import { candidate, DISCOVERY_PATH, DISCOVERY_PROTOCOL, DISCOVERY_VERSION } from './types';
import { PROTOCOL, SCOPE, CONNECT_PATH, CONNECTION_CAPABILITIES } from '../pairing/protocol';

export type ServiceProbe = (row: Candidate, signal: AbortSignal) => Promise<Candidate>;

/** Advertisements are hints. Only a compatible service response makes a row pairable. */
export function validateManifest(row: Candidate, value: unknown): Candidate {
	const manifest = value as Record<string, unknown> | null;
	const pairing = manifest?.pairing as Record<string, unknown> | undefined;
	if (
		!manifest ||
		manifest.protocol !== DISCOVERY_PROTOCOL ||
		manifest.version !== DISCOVERY_VERSION ||
		typeof manifest.appVersion !== 'string' ||
		!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(manifest.appVersion) ||
		pairing?.protocol !== PROTOCOL ||
		pairing.scope !== SCOPE ||
		!Array.isArray(manifest.capabilities) ||
		!manifest.capabilities.includes(SCOPE)
	)
		return {
			...row,
			availability: 'incompatible',
			detail: 'This service does not support this version of Maestro temporary pairing.',
		};
	let identity: Candidate;
	try {
		identity = candidate(
			manifest.instanceId,
			manifest.name,
			row.endpoint,
			row.source,
			row.expiresAt
		);
	} catch {
		return {
			...row,
			availability: 'incompatible',
			detail: 'The host returned invalid discovery metadata.',
		};
	}
	if (row.identityHint && identity.id !== row.identityHint)
		return {
			...row,
			availability: 'incompatible',
			detail:
				'Host identity differs from its advertisement or invitation. Request a fresh invitation.',
		};
	if (
		typeof manifest.setupRevision !== 'number' ||
		!Number.isInteger(manifest.setupRevision) ||
		manifest.setupRevision < LITE_MIN_SETUP_REVISION
	)
		return {
			...identity,
			key: row.key,
			version: manifest.appVersion,
			availability: 'incompatible',
			detail:
				'This host uses an older Maestro pairing protocol that is no longer supported by Lite. Update the host, then enable discovery again.',
		};
	const connection = manifest.connection as Record<string, unknown> | undefined;
	if (
		connection?.path !== CONNECT_PATH ||
		connection.authentication !== 'device-pairing' ||
		connection.admission !== 'device' ||
		!Array.isArray(connection.capabilities) ||
		!CONNECTION_CAPABILITIES.every((c) => (connection.capabilities as unknown[]).includes(c))
	)
		return {
			...identity,
			key: row.key,
			availability: 'incompatible',
			detail: 'Update this host and Lite together to enable an authorized connection.',
		};

	if (pairing.enabled !== true)
		return {
			...identity,
			key: row.key,
			version: manifest.appVersion,
			availability: 'pairing-disabled',
			detail: 'Ask the host operator to enable attended Lite pairing.',
		};
	return {
		...identity,
		key: row.key,
		peerId: row.peerId,
		availability: 'ready',
		version: manifest.appVersion,
		connection: {
			path: CONNECT_PATH,
			authentication: 'device-pairing',
			admission: 'device',
			capabilities: [...CONNECTION_CAPABILITIES],
		},
		detail: 'Select to connect. New devices pair once using a temporary code and host approval.',
	};
}
/** Fixed manifest path. Direct connections bind their explicitly selected LAN or Tailscale interface. */
export async function probeService(
	row: Candidate,
	signal: AbortSignal,
	send?: typeof request
): Promise<Candidate> {
	const direct = row.endpoint.startsWith('http:');
	let bound = {};
	try {
		if (direct && row.source !== 'tailscale' && row.source !== 'lan')
			throw new Error('Not a private network host');
		if (direct) {
			if (row.source === 'lan') bound = await lanDestination(row.endpoint, signal);
			else {
				const route = await tailnetDestination(row.endpoint, signal);
				if (route.peerId !== row.peerId) throw new Error('Tailscale node changed');
				bound = route;
			}
		}
	} catch {
		return {
			...row,
			availability: 'unreachable',
			detail:
				row.source === 'lan'
					? 'This host is not on an active private local network. Connect both computers to the same LAN.'
					: 'This host is not reachable through the current Tailscale interface.',
		};
	}
	const { promise, resolve } = Promise.withResolvers<Candidate>();
	let settled = false;
	let timer: NodeJS.Timeout | undefined;
	const finish = (result: Candidate) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		resolve(result);
	};
	const unavailable = (detail: string) => finish({ ...row, availability: 'unreachable', detail });
	try {
		const req = (send ?? (direct ? httpRequest : request))(
			row.endpoint + DISCOVERY_PATH,
			{
				...bound,
				method: 'GET',
				rejectUnauthorized: true,
				signal,
				headers: { accept: 'application/json' },
			},
			(res) => {
				const status = res.statusCode ?? 0;
				if (status !== 200) {
					if (status === 403 && res.headers?.['content-type']?.includes('application/json')) {
						// Distinguish private-route/Tailscale peer-list lag from Web Login/Access 403s.
						const errChunks: Buffer[] = [];
						let errSize = 0;
						let settled403 = false;
						const finalize403 = () => {
							if (settled403) return;
							settled403 = true;
							clearTimeout(bodyTimer);
							res.destroy();
							req.destroy();
							try {
								const body = JSON.parse(Buffer.concat(errChunks).toString('utf8')) as {
									error?: unknown;
								};
								if (body?.error === 'private-route-required') {
									finish({
										...row,
										availability: 'unreachable',
										detail:
											'Host did not recognize this private route yet (Tailscale peer list may still be refreshing). Try searching again in a moment.',
									});
									return;
								}
							} catch {
								/* Fall through to auth-required classification. */
							}
							finish({
								...row,
								availability: 'auth-required',
								detail:
									'Existing Web Login or Access authorization is required. Use a saved or manual connection; PIN cannot bypass it.',
							});
						};
						const bodyTimer = setTimeout(finalize403, 500);
						res.on('data', (chunk: Buffer) => {
							errSize += chunk.length;
							if (errSize <= 4096) errChunks.push(chunk);
							else finalize403();
						});
						res.on('end', finalize403);
						res.on('error', finalize403);
						return;
					}
					const auth = status === 401 || status === 403 || (status >= 300 && status < 400);
					finish({
						...row,
						availability: auth
							? 'auth-required'
							: status === 404
								? 'pairing-disabled'
								: 'unreachable',
						detail: auth
							? 'Existing Web Login or Access authorization is required. Use a saved or manual connection; PIN cannot bypass it.'
							: status === 404
								? 'No attended Maestro pairing service is available at this endpoint.'
								: 'The advertised service is currently unavailable.',
					});
					res.destroy();
					return;
				}
				const chunks: Buffer[] = [];
				let size = 0;
				res.on('data', (chunk: Buffer) => {
					size += chunk.length;
					if (size > 16384) {
						unavailable('Discovery response exceeded the size limit.');
						res.destroy();
					} else chunks.push(chunk);
				});
				res.on('error', () => unavailable('The discovery response was interrupted.'));
				res.on('aborted', () => unavailable('The discovery response was interrupted.'));
				res.on('end', () => {
					if (settled) return;
					try {
						finish(validateManifest(row, JSON.parse(Buffer.concat(chunks).toString('utf8'))));
					} catch {
						finish({
							...row,
							availability: 'incompatible',
							detail: 'This endpoint did not return a Maestro discovery manifest.',
						});
					}
				});
			}
		);
		req.on('error', (error: NodeJS.ErrnoException) => {
			const denied = error.code === 'EACCES' || error.code === 'EPERM';
			unavailable(
				denied
					? 'Network access was denied. No permission or firewall settings were changed.'
					: 'Host unreachable or TLS verification failed. No insecure fallback was attempted.'
			);
		});
		if (!settled)
			timer = setTimeout(() => {
				unavailable('The advertised host did not respond in time.');
				req.destroy();
			}, 4000);
		req.end();
	} catch {
		unavailable('The advertised service could not be reached securely.');
	}
	return promise;
}
