/**
 * The certificate of the web interface's HTTPS listener: made once, kept in
 * userData, and used again on every start.
 *
 * It must stay the same for as long as it can. A device that accepted or
 * installed it asks again when it changes, so it is replaced only when it is
 * about to expire or does not name an address devices reach this machine at.
 * A replacement keeps the earlier addresses, so moving between two networks
 * does not replace it each time.
 */

import { createPrivateKey, X509Certificate } from 'crypto';
import { readFileSync } from 'fs';
import { hostname, networkInterfaces } from 'os';
import { isIPv4 } from 'net';
import path from 'path';
import { atomicWriteFileSync } from '../../shared/crossProcessLock';
import { tailnetIPv4 } from '../lite/tailnet-origin';
import type { TlsCredentials } from '../utils/forwarding-listener';
import { logger } from '../utils/logger';
import { createSelfSignedCertificate } from '../utils/self-signed-cert';

const LOG_CONTEXT = 'WebHttps';
const CERTIFICATE_FILE = 'web-https-cert.pem';
const KEY_FILE = 'web-https-key.pem';

/** Apple refuses a certificate over 825 days, even one the user trusts. */
const VALID_DAYS = 820;
const RENEW_BEFORE_MS = 30 * 86_400_000;
/** Earlier addresses a replacement keeps. */
const MAX_KEPT_ADDRESSES = 16;

export interface WebCertificate extends TlsCredentials {
	/** SHA-256, colon-separated hex. */
	fingerprint: string;
	/** The certificate file (never the key). */
	path: string;
}

function hostNames(): string[] {
	const name = hostname().toLowerCase();
	const short = name.split('.')[0];
	const names = ['localhost', `${short}.local`, name];
	return [...new Set(names)].filter((host) => /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host));
}

/** Tailscale addresses, which devices use although they are not the advertised one. */
function tailnetAddresses(): string[] {
	return Object.values(networkInterfaces())
		.flatMap((addresses) => addresses ?? [])
		.map(({ address }) => address)
		.filter(tailnetIPv4);
}

function readStored(certificatePath: string, keyPath: string): TlsCredentials | null {
	try {
		const cert = readFileSync(certificatePath, 'utf8');
		const key = readFileSync(keyPath, 'utf8');
		return new X509Certificate(cert).checkPrivateKey(createPrivateKey(key)) ? { key, cert } : null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			logger.warn(`Replacing an unreadable HTTPS certificate: ${String(error)}`, LOG_CONTEXT);
		}
		return null;
	}
}

function certificateAddresses(certificate: X509Certificate): string[] {
	return [...(certificate.subjectAltName ?? '').matchAll(/IP Address:([\d.]+)/g)].map(
		(match) => match[1]
	);
}

/**
 * The certificate to serve while this machine is advertised at
 * `advertisedAddress`, kept in `dir` (userData). Throws when it cannot be saved: one that changes at every
 * start would make every device ask again.
 */
export function loadWebCertificate(advertisedAddress: string, dir: string): WebCertificate {
	const certificatePath = path.join(dir, CERTIFICATE_FILE);
	const keyPath = path.join(dir, KEY_FILE);
	const needed = ['127.0.0.1', advertisedAddress, ...tailnetAddresses()].filter(isIPv4);

	let credentials = readStored(certificatePath, keyPath);
	const stored = credentials ? new X509Certificate(credentials.cert) : null;
	const covered = stored ? certificateAddresses(stored) : [];
	const expired = !stored || Date.parse(stored.validTo) - Date.now() < RENEW_BEFORE_MS;
	if (!credentials || expired || needed.some((address) => !covered.includes(address))) {
		credentials = createSelfSignedCertificate({
			commonName: `Maestro (${hostname()})`.slice(0, 64),
			dnsNames: hostNames(),
			ipAddresses: [...new Set([...needed, ...covered.slice(0, MAX_KEPT_ADDRESSES)])],
			validDays: VALID_DAYS,
		});
		// The key first: a crash in between leaves a pair that does not match, which
		// the next start replaces.
		atomicWriteFileSync(keyPath, credentials.key, { mode: 0o600 });
		atomicWriteFileSync(certificatePath, credentials.cert, { mode: 0o644 });
		logger.info('Made a new HTTPS certificate; devices must accept it again', LOG_CONTEXT);
	}
	return {
		...credentials,
		fingerprint: new X509Certificate(credentials.cert).fingerprint256,
		path: certificatePath,
	};
}
