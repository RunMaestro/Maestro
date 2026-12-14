import { isIP } from 'node:net';

/** Primary direct-tailnet port for production Maestro. */
export const TAILNET_PORT = 56036;
/** Preferred direct-tailnet port for dev Maestro so prod and dev coexist without port or identity conflicts. */
export const TAILNET_DEV_PORT = 56037;
/** Explicit bounded port pool for simultaneous Maestro instances on the same host. */
export const TAILNET_PORTS = [56036, 56037, 56038, 56039] as const;

export function isTailnetPort(port: number): boolean {
	return Number.isInteger(port) && (TAILNET_PORTS as readonly number[]).includes(port);
}

export function tailnetIPv4(value: unknown): value is string {
	if (typeof value !== 'string' || isIP(value) !== 4) return false;
	const [a, b] = value.split('.').map(Number);
	return a === 100 && b >= 64 && b <= 127;
}
export const TAILSCALE_MAX_BYTES = 2 * 1024 * 1024;

export function isTailscaleRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Bounded JSON parser shared by Tailscale discovery and tailnet authorization.
 * Rejects payloads over TAILSCALE_MAX_BYTES before JSON.parse.
 */
export function parseTailscaleJson(
	json: string,
	onTooLarge: () => Error,
	onInvalid: (error: unknown) => Error
): unknown {
	if (Buffer.byteLength(json) > TAILSCALE_MAX_BYTES) throw onTooLarge();
	try {
		return JSON.parse(json);
	} catch (error) {
		throw onInvalid(error);
	}
}

export interface EligibleTailscalePeer {
	id: string;
	dnsName: string;
	tailscaleIPs: string[];
}

/**
 * Validate an online, non-expired, in-network-map peer belonging to the active tailnet suffix.
 * Shared between discovery peer enumeration and tailnet connection authorization.
 */
export function parseEligibleTailscalePeer(
	peer: unknown,
	suffixLower: string
): EligibleTailscalePeer | undefined {
	if (
		!isTailscaleRecord(peer) ||
		peer.Online !== true ||
		peer.Expired === true ||
		peer.InNetworkMap === false ||
		typeof peer.ID !== 'string' ||
		!peer.ID ||
		typeof peer.DNSName !== 'string'
	) {
		return undefined;
	}
	const normalizedDns = peer.DNSName.replace(/\.$/, '').toLowerCase();
	if (!normalizedDns.endsWith('.' + suffixLower)) return undefined;
	const tailscaleIPs = Array.isArray(peer.TailscaleIPs)
		? peer.TailscaleIPs.filter((ip): ip is string => typeof ip === 'string' && tailnetIPv4(ip))
		: [];
	return { id: peer.ID, dnsName: peer.DNSName, tailscaleIPs };
}

export function directTailnetOrigin(value: unknown): string {
	if (typeof value !== 'string' || value.length > 256)
		throw new Error('Invalid direct Tailscale endpoint.');
	const url = new URL(value);
	const port = Number(url.port);
	if (
		url.protocol !== 'http:' ||
		!tailnetIPv4(url.hostname) ||
		!url.port ||
		!isTailnetPort(port) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== '/'
	)
		throw new Error('Direct access requires a Tailscale IP on a Maestro port (56036-56039).');
	return url.origin;
}
