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
