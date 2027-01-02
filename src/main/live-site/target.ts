/** Which URLs the live-site proxy may reach: a port on this computer, and nothing else. */

import { lookup } from 'node:dns/promises';
import { BlockList, connect, isIP, type LookupFunction } from 'node:net';

const DNS_TIMEOUT_MS = 2_000;
const CONNECT_TIMEOUT_MS = 3_000;

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

interface LoopbackAddress {
	address: string;
	family: 4 | 6;
}

const LOCALHOST: LoopbackAddress[] = [
	{ address: '127.0.0.1', family: 4 },
	{ address: '::1', family: 6 },
];

export interface LiveSiteTarget {
	/** `scheme://host:port`, as the dev server knows itself. */
	origin: string;
	secure: boolean;
	/** The name to connect to and to send as TLS server name, without brackets. */
	hostname: string;
	/** The `Host` header. */
	host: string;
	port: number;
	/** The addresses checked when the site was opened. A later DNS answer cannot move them. */
	addresses: LoopbackAddress[];
}

function isLoopbackAddress(address: string): boolean {
	const family = isIP(address);
	return family !== 0 && loopback.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

async function loopbackAddresses(hostname: string): Promise<LoopbackAddress[] | null> {
	if (hostname === 'localhost' || hostname.endsWith('.localhost')) return LOCALHOST;
	// A server bound to every interface prints this address. It means loopback here.
	if (hostname === '0.0.0.0') return [LOCALHOST[0]];
	const family = isIP(hostname);
	if (family !== 0)
		return isLoopbackAddress(hostname)
			? [{ address: hostname, family: family === 4 ? 4 : 6 }]
			: null;
	// A custom name for this computer (a hosts-file entry, or public DNS that answers 127.0.0.1).
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const found = await Promise.race([
			lookup(hostname, { all: true }),
			new Promise<never[]>((resolve) => {
				timer = setTimeout(() => resolve([]), DNS_TIMEOUT_MS);
			}),
		]);
		if (found.length === 0 || !found.every(({ address }) => isLoopbackAddress(address)))
			return null;
		return found.map(({ address, family: f }) => ({ address, family: f === 6 ? 6 : 4 }));
	} catch {
		// A name that does not resolve is not on this computer.
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** The dev site behind a browser tab's URL, or null when it is not on this computer. */
export async function resolveLiveSiteTarget(url: string): Promise<LiveSiteTarget | null> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
	const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
	const addresses = await loopbackAddresses(hostname);
	if (!addresses) return null;
	const secure = parsed.protocol === 'https:';
	return {
		origin: parsed.origin,
		secure,
		hostname,
		host: parsed.host,
		port: parsed.port ? Number(parsed.port) : secure ? 443 : 80,
		addresses,
	};
}

/** Connection options that reach `target` at its checked addresses only. */
export function connectOptions(target: LiveSiteTarget): {
	host: string;
	port: number;
	lookup: LookupFunction;
	autoSelectFamily: boolean;
} {
	const { addresses, port } = target;
	return {
		// Node connects straight to an IP literal and calls `lookup` for a name.
		host: addresses.length === 1 ? addresses[0].address : target.hostname,
		port,
		autoSelectFamily: true,
		lookup: (_hostname, options, callback) => {
			if (options.all) callback(null, addresses);
			else callback(null, addresses[0].address, addresses[0].family);
		},
	};
}

/** Whether something accepts connections at `target`. */
export function isLiveSiteRunning(target: LiveSiteTarget): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(connectOptions(target));
		const settle = (running: boolean) => {
			socket.destroy();
			resolve(running);
		};
		socket.setTimeout(CONNECT_TIMEOUT_MS, () => settle(false));
		socket.once('connect', () => settle(true));
		socket.once('error', () => settle(false));
	});
}
