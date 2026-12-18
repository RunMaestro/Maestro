import { networkInterfaces } from 'node:os';
import { readTailscaleStatus } from './discovery/tailscale';
import {
	directTailnetOrigin,
	isTailscaleRecord,
	parseEligibleTailscalePeer,
	parseTailscaleJson,
	tailnetIPv4,
} from './tailnet-origin';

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
	const raw = parseTailscaleJson(
		text,
		() => new Error('Tailscale status is too large.'),
		() =>
			Object.assign(
				new Error('Tailscale returned an unexpected response. Open Tailscale and try again.'),
				{ status: 'unavailable' as const }
			)
	);
	const status = isTailscaleRecord(raw) ? raw : undefined;
	const self = isTailscaleRecord(status?.Self) ? status.Self : undefined;
	const suffix = isTailscaleRecord(status?.CurrentTailnet)
		? status.CurrentTailnet.MagicDNSSuffix
		: undefined;
	const suffixLower = typeof suffix === 'string' ? suffix.toLowerCase() : undefined;
	const address = Array.isArray(self?.TailscaleIPs)
		? self.TailscaleIPs.find((ip): ip is string => typeof ip === 'string' && tailnetIPv4(ip))
		: undefined;
	if (
		status?.BackendState !== 'Running' ||
		self?.Online === false ||
		self?.Expired === true ||
		typeof self?.ID !== 'string' ||
		!self.ID ||
		typeof suffix !== 'string' ||
		!suffixLower ||
		!suffixLower.endsWith('.ts.net') ||
		!address
	)
		throw new Error('Open Tailscale and connect this device before enabling Maestro access.');
	const peers = new Set<string>([address]);
	const peerIds = new Map<string, string>([[address, self.ID]]);
	if (isTailscaleRecord(status.Peer)) {
		for (const rawPeer of Object.values(status.Peer)) {
			const peer = parseEligibleTailscalePeer(rawPeer, suffixLower);
			if (!peer) continue;
			for (const ip of peer.tailscaleIPs) {
				peers.add(ip);
				peerIds.set(ip, peer.id);
			}
		}
	}
	return { device: self.ID, address, tailnet: suffix, peers, peerIds, checkedAt: Date.now() };
}

function hasLocalInterface(address: string): boolean {
	return Object.values(networkInterfaces())
		.flat()
		.some((row) => row?.address === address);
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error('Connection canceled.'));
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			}
		);
	});
}

const TAILNET_CACHE_TTL_MS = 15_000;
let cacheGeneration = 0;
let cachedTailnet: { state: TailnetState; expiresAt: number } | undefined;
let inflightTailnet:
	| { promise: Promise<TailnetState>; generation: number; startedAt: number }
	| undefined;

/** Clear the cached Tailscale daemon snapshot so the next destination check reads fresh state. */
export function invalidateTailnetCache(): void {
	cacheGeneration++;
	cachedTailnet = undefined;
	inflightTailnet = undefined;
}

export async function readTailnet(signal: AbortSignal): Promise<TailnetState> {
	const generation = cacheGeneration;
	const state = parseTailnetState(await readTailscaleStatus(signal));
	if (!hasLocalInterface(state.address))
		throw new Error(
			'The Tailscale interface is unavailable. No ordinary-network fallback is allowed.'
		);
	if (generation === cacheGeneration) {
		cachedTailnet = { state, expiresAt: Date.now() + TAILNET_CACHE_TTL_MS };
	}
	return state;
}

async function readTailnetCached(
	signal: AbortSignal,
	options?: { forceRefresh?: boolean; minStartedAt?: number }
): Promise<TailnetState> {
	if (signal.aborted) throw new Error('Connection canceled.');
	const now = Date.now();
	const forceRefresh = options?.forceRefresh === true;
	const minStartedAt = options?.minStartedAt;
	if (!forceRefresh && cachedTailnet && now < cachedTailnet.expiresAt) {
		if (hasLocalInterface(cachedTailnet.state.address)) {
			return cachedTailnet.state;
		}
		cachedTailnet = undefined;
	}
	const generation = cacheGeneration;
	const canJoinInflight =
		inflightTailnet &&
		inflightTailnet.generation === generation &&
		(minStartedAt === undefined || inflightTailnet.startedAt >= minStartedAt);
	if (canJoinInflight) {
		return raceWithAbort(inflightTailnet!.promise, signal);
	}
	const startedAt = Date.now();
	const operation = readTailnet(AbortSignal.timeout(5000)).finally(() => {
		if (inflightTailnet?.promise === operation) inflightTailnet = undefined;
	});
	// Prevent unhandledRejection if all waiting callers abort before the shared read settles.
	operation.catch(() => {});
	inflightTailnet = { promise: operation, generation, startedAt };
	return raceWithAbort(operation, signal);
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
		// A peer that just came online may be absent from a slightly stale snapshot: re-read once
		// using a status read started after the missed snapshot was observed.
		state = await readTailnetCached(signal, { forceRefresh: true, minStartedAt: state.checkedAt });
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
