/**
 * The addresses a browser tunnel never opens: link-local ones, and the metadata services of cloud
 * machines. A web page picks the names its tab connects to, and it can point its own name at
 * 169.254.169.254 after it has loaded (DNS rebinding). The tab then reads the credentials of the
 * machine the tunnel ends on. Loopback and private networks stay open: reaching those is what the
 * tunnel is for, which is why this is not the stricter `plugins/net-egress-guard.ts`.
 */

import { lookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

// An IPv4 rule also matches the IPv4-mapped IPv6 form of its addresses (`::ffff:a9fe:a9fe`).
const blocked = new BlockList();
blocked.addSubnet('169.254.0.0', 16, 'ipv4');
blocked.addSubnet('fe80::', 10, 'ipv6');
// 169.254.0.0/16 inside the other IPv6 forms that carry an IPv4 address: the deprecated
// IPv4-compatible one, NAT64, and 6to4.
blocked.addSubnet('::a9fe:0', 112, 'ipv6');
blocked.addSubnet('64:ff9b::a9fe:0', 112, 'ipv6');
blocked.addSubnet('2002:a9fe::', 32, 'ipv6');
// Metadata services outside the link-local ranges: AWS (the instance, and EKS pod credentials),
// Google Cloud, Alibaba Cloud, and Azure's host endpoint.
blocked.addSubnet('fd00:ec2::', 32, 'ipv6');
blocked.addAddress('fd20:ce::254', 'ipv6');
blocked.addAddress('100.100.100.200', 'ipv4');
blocked.addAddress('168.63.129.16', 'ipv4');

/** Whether an IP address is off limits. Anything that is not an address is. */
export function isBlockedTunnelAddress(address: string): boolean {
	const ip = address.split('%')[0];
	const family = isIP(ip);
	return !family || blocked.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

/** The same for a host that may be a name, which says nothing until somebody resolves it. */
export function isBlockedTunnelHost(host: string): boolean {
	return isIP(host) !== 0 && isBlockedTunnelAddress(host);
}

/** The error code of a target that only has addresses off limits. */
export const BLOCKED_ADDRESS_CODE = 'EBLOCKED';

export type ResolveHost = (host: string) => Promise<LookupAddress[]>;

const resolveHost: ResolveHost = (host) =>
	new Promise((resolve, reject) => {
		lookup(host, { all: true }, (error, addresses) => (error ? reject(error) : resolve(addresses)));
	});

/**
 * Resolve a target once and answer a `lookup` that only knows the addresses that passed, for
 * `net.connect`: what it connects to is what was checked. Rejects with {@link BLOCKED_ADDRESS_CODE}
 * when none passed. One bad address among good ones is left out and not fatal: a `.local` name
 * usually has a link-local address next to its real one.
 */
export async function checkedLookup(
	host: string,
	resolve: ResolveHost = resolveHost
): Promise<LookupFunction> {
	// `net.connect` does not look up an address, so a literal is checked here as well.
	const found = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host);
	const allowed = found.filter(({ address }) => !isBlockedTunnelAddress(address));
	if (!allowed.length) {
		throw Object.assign(new Error(`${host} has no address a browser tunnel may open`), {
			code: BLOCKED_ADDRESS_CODE,
		});
	}
	return (_host, options, callback) => {
		if (options.all) callback(null, allowed);
		else callback(null, allowed[0].address, allowed[0].family);
	};
}
