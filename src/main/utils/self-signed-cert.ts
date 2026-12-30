/**
 * Self-signed TLS certificates, made with Node's own crypto.
 *
 * Node can make keys and signatures and can read an X.509 certificate, but it
 * cannot write one, and `openssl` is not on every machine (Windows has none).
 * So this file holds the one missing piece: the DER layout of a certificate.
 * No key or signature math happens here.
 *
 * The certificate is its own root (`CA:TRUE`), because iOS and Android only let
 * a user trust a certificate that is one. To keep that safe, it carries a
 * critical name constraint that lists exactly the names it is for: whoever
 * steals the key can pose as this machine and as nothing else.
 */

import { generateKeyPairSync, randomBytes, sign } from 'crypto';
import { isIP, isIPv4 } from 'net';

export interface SelfSignedCertificateOptions {
	/** Shown as the certificate's name in browsers and trust settings. */
	commonName: string;
	/** Host names the certificate is for. */
	dnsNames: readonly string[];
	/** IPv4 addresses the certificate is for. */
	ipAddresses: readonly string[];
	/** How long it is valid. Apple rejects a user-trusted certificate over 825 days. */
	validDays: number;
	now?: Date;
}

export interface PemCertificate {
	/** PKCS#8 private key, PEM. */
	key: string;
	/** Certificate, PEM. */
	cert: string;
}

const DAY_MS = 86_400_000;
/** Clocks differ between devices: start a little in the past. */
const NOT_BEFORE_SKEW_MS = DAY_MS;

const OID = {
	commonName: '2.5.4.3',
	ecdsaWithSha256: '1.2.840.10045.4.3.2',
	basicConstraints: '2.5.29.19',
	keyUsage: '2.5.29.15',
	extendedKeyUsage: '2.5.29.37',
	serverAuth: '1.3.6.1.5.5.7.3.1',
	subjectAltName: '2.5.29.17',
	nameConstraints: '2.5.29.30',
} as const;

// GeneralName tags (RFC 5280), context-specific.
const TAG_DNS_NAME = 0x82;
const TAG_IP_ADDRESS = 0x87;

/** One DER value: tag, length, contents. */
function der(tag: number, ...contents: Buffer[]): Buffer {
	const body = Buffer.concat(contents);
	if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
	const length: number[] = [];
	for (let rest = body.length; rest > 0; rest >>= 8) length.unshift(rest & 0xff);
	return Buffer.concat([Buffer.from([tag, 0x80 | length.length, ...length]), body]);
}

const sequence = (...items: Buffer[]) => der(0x30, ...items);
const set = (...items: Buffer[]) => der(0x31, ...items);
const octets = (body: Buffer) => der(0x04, body);
/** A bit string whose last byte has `unused` padding bits. */
const bits = (body: Buffer, unused = 0) => der(0x03, Buffer.from([unused]), body);
const TRUE = der(0x01, Buffer.from([0xff]));

function oid(dotted: string): Buffer {
	const [first, second, ...rest] = dotted.split('.').map(Number);
	const bytes: number[] = [];
	for (const part of [first * 40 + second, ...rest]) {
		const septets = [part & 0x7f];
		for (let value = part >> 7; value > 0; value >>= 7) septets.unshift((value & 0x7f) | 0x80);
		bytes.push(...septets);
	}
	return der(0x06, Buffer.from(bytes));
}

/** UTCTime, which RFC 5280 requires for every date before 2050. */
function utcTime(date: Date): Buffer {
	const digits = date.toISOString().replace(/\D/g, '');
	return der(0x17, Buffer.from(`${digits.slice(2, 14)}Z`, 'ascii'));
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
	return sequence(oid(id), ...(critical ? [TRUE] : []), octets(value));
}

const ipv4Bytes = (address: string) => Buffer.from(address.split('.').map(Number));

/** Make an EC P-256 key and a certificate for it that is valid for the given names only. */
export function createSelfSignedCertificate(options: SelfSignedCertificateOptions): PemCertificate {
	const { commonName, dnsNames, ipAddresses, validDays, now = new Date() } = options;
	for (const address of ipAddresses) {
		if (!isIPv4(address)) throw new Error(`Not an IPv4 address: ${address}`);
	}
	for (const name of dnsNames) {
		if (!/^[a-z0-9.-]+$/i.test(name) || isIP(name)) throw new Error(`Not a host name: ${name}`);
	}

	const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
	const algorithm = sequence(oid(OID.ecdsaWithSha256));
	const name = sequence(
		set(sequence(oid(OID.commonName), der(0x0c, Buffer.from(commonName, 'utf8'))))
	);

	const dns = dnsNames.map((host) => der(TAG_DNS_NAME, Buffer.from(host, 'ascii')));
	const ips = ipAddresses.map(ipv4Bytes);
	const onlyThisHost = Buffer.from([255, 255, 255, 255]);

	const extensions = sequence(
		extension(OID.basicConstraints, true, sequence(TRUE, der(0x02, Buffer.from([0])))),
		// digitalSignature (bit 0) and keyCertSign (bit 5).
		extension(OID.keyUsage, true, bits(Buffer.from([0x84]), 2)),
		extension(OID.extendedKeyUsage, false, sequence(oid(OID.serverAuth))),
		extension(
			OID.subjectAltName,
			false,
			sequence(...dns, ...ips.map((ip) => der(TAG_IP_ADDRESS, ip)))
		),
		extension(
			OID.nameConstraints,
			true,
			sequence(
				der(
					0xa0,
					...dns.map((host) => sequence(host)),
					...ips.map((ip) => sequence(der(TAG_IP_ADDRESS, ip, onlyThisHost)))
				)
			)
		)
	);

	// 16 random bytes; the top bits make it positive and never zero.
	const serial = randomBytes(16);
	serial[0] = (serial[0] & 0x7f) | 0x40;

	const tbs = sequence(
		der(0xa0, der(0x02, Buffer.from([2]))), // version 3
		der(0x02, serial),
		algorithm,
		name,
		sequence(
			utcTime(new Date(now.getTime() - NOT_BEFORE_SKEW_MS)),
			utcTime(new Date(now.getTime() + validDays * DAY_MS))
		),
		name,
		publicKey.export({ type: 'spki', format: 'der' }),
		der(0xa3, extensions)
	);

	const certificate = sequence(tbs, algorithm, bits(sign('sha256', tbs, privateKey)));
	const base64 = certificate.toString('base64').replace(/.{1,64}/g, '$&\n');
	return {
		key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
		cert: `-----BEGIN CERTIFICATE-----\n${base64}-----END CERTIFICATE-----\n`,
	};
}
