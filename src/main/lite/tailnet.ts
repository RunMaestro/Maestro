import { networkInterfaces } from 'node:os';
import { readTailscaleStatus } from './discovery/tailscale';
import { directTailnetOrigin, tailnetIPv4 } from './tailnet-origin';

export interface TailnetState {
	device: string;
	address: string;
	tailnet: string;
	peers: Set<string>;
	peerIds: Map<string, string>;
	checkedAt: number;
}
/** Read the local authenticated daemon, never a remote manifest, to authorize a destination/interface. */
export function parseTailnetState(text: string): TailnetState {
	if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('Tailscale status is too large.');
	const status = JSON.parse(text);
	const self = status?.Self,
		suffix = status?.CurrentTailnet?.MagicDNSSuffix;
	const address = self?.TailscaleIPs?.find(tailnetIPv4);
	if (
		status?.BackendState !== 'Running' ||
		self?.Online === false ||
		self?.Expired === true ||
		typeof self?.ID !== 'string' ||
		!self.ID ||
		typeof suffix !== 'string' ||
		!suffix.endsWith('.ts.net') ||
		!address
	)
		throw new Error('Open Tailscale and connect this device before enabling Maestro access.');
	const peers = new Set<string>([address]);
	const peerIds = new Map<string, string>([[address, self.ID]]);
	const suffixLower = suffix.toLowerCase();
	for (const peer of Object.values(status.Peer ?? {}) as Array<any>) {
		if (
			!peer ||
			peer.Online !== true ||
			peer.Expired === true ||
			peer.InNetworkMap === false ||
			typeof peer.ID !== 'string' ||
			!peer.ID ||
			typeof peer.DNSName !== 'string' ||
			!peer.DNSName.replace(/\.$/, '')
				.toLowerCase()
				.endsWith('.' + suffixLower)
		)
			continue;
		for (const ip of peer.TailscaleIPs ?? [])
			if (tailnetIPv4(ip)) {
				peers.add(ip);
				peerIds.set(ip, peer.ID);
			}
	}
	return { device: self.ID, address, tailnet: suffix, peers, peerIds, checkedAt: Date.now() };
}

const TAILNET_CACHE_TTL_MS = 15_000;
let cachedTailnet: { state: TailnetState; expiresAt: number } | undefined;
let inflightTailnet: Promise<TailnetState> | undefined;

/** Clear the cached Tailscale daemon snapshot so the next destination check reads fresh state. */
export function invalidateTailnetCache(): void {
	cachedTailnet = undefined;
}

export async function readTailnet(signal: AbortSignal): Promise<TailnetState> {
	const state = parseTailnetState(await readTailscaleStatus(signal));
	if (
		!Object.values(networkInterfaces())
			.flat()
			.some((row) => row?.address === state.address)
	)
		throw new Error(
			'The Tailscale interface is unavailable. No ordinary-network fallback is allowed.'
		);
	cachedTailnet = { state, expiresAt: Date.now() + TAILNET_CACHE_TTL_MS };
	return state;
}

async function readTailnetCached(signal: AbortSignal, forceRefresh = false): Promise<TailnetState> {
	const now = Date.now();
	if (!forceRefresh && cachedTailnet && now < cachedTailnet.expiresAt) {
		const cached = cachedTailnet.state;
		if (
			Object.values(networkInterfaces())
				.flat()
				.some((row) => row?.address === cached.address)
		) {
			return cached;
		}
		cachedTailnet = undefined;
	}
	if (inflightTailnet) {
		// Wait for the shared read while honoring this caller's abort signal.
		if (signal.aborted) throw new Error('Connection canceled.');
		return new Promise<TailnetState>((resolve, reject) => {
			const onAbort = () => reject(new Error('Connection canceled.'));
			signal.addEventListener('abort', onAbort, { once: true });
			inflightTailnet!.then(
				(state) => {
					signal.removeEventListener('abort', onAbort);
					resolve(state);
				},
				(error) => {
					signal.removeEventListener('abort', onAbort);
					reject(error);
				}
			);
		});
	}
	if (signal.aborted) throw new Error('Connection canceled.');
	const operation = readTailnet(AbortSignal.timeout(5000)).finally(() => {
		if (inflightTailnet === operation) inflightTailnet = undefined;
	});
	// Prevent unhandledRejection if all waiting callers abort before the shared read settles.
	operation.catch(() => {});
	inflightTailnet = operation;
	return new Promise<TailnetState>((resolve, reject) => {
		const onAbort = () => reject(new Error('Connection canceled.'));
		signal.addEventListener('abort', onAbort, { once: true });
		operation.then(
			(state) => {
				signal.removeEventListener('abort', onAbort);
				resolve(state);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			}
		);
	});
}

export async function tailnetDestination(
	origin: string,
	signal: AbortSignal
): Promise<{
	hostname: string;
	port: number;
	localAddress: string;
	device: string;
	tailnet: string;
	peerId: string;
}> {
	const url = new URL(directTailnetOrigin(origin));
	let state = await readTailnetCached(signal);
	if (!state.peers.has(url.hostname)) {
		// A peer that just came online may be absent from a slightly stale snapshot: re-read once.
		state = await readTailnetCached(signal, true);
	}
	if (!state.peers.has(url.hostname))
		throw new Error('This host is not an online peer in the current Tailscale network.');
	return {
		hostname: url.hostname,
		port: Number(url.port),
		localAddress: state.address,
		device: state.device,
		tailnet: state.tailnet,
		peerId: state.peerIds.get(url.hostname)!,
	};
}
