// Shared fixtures for the Harness Rules tests: a throwaway Ed25519 keypair made
// in the test, a pack builder, and a signer. Never the publisher's real key.

import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

export interface TestSigningKey {
	privateKey: KeyObject;
	/** The base64url `x` of the public key's JWK, as the contract stores it. */
	x: string;
}

export function makeTestSigningKey(): TestSigningKey {
	const { privateKey, publicKey } = generateKeyPairSync('ed25519');
	const jwk = publicKey.export({ format: 'jwk' }) as { x?: string };
	if (!jwk.x) throw new Error('Ed25519 JWK has no x');
	return { privateKey, x: jwk.x };
}

/** base64 Ed25519 signature over the UTF-8 bytes of `raw`. */
export function signRaw(raw: string, key: TestSigningKey): string {
	return sign(null, Buffer.from(raw, 'utf8'), key.privateKey).toString('base64');
}

/** A neutral dialog rule, nothing Claude actually shows. */
export function testRuleWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: 'pick-color',
		kind: 'select-dialog',
		heading: String.raw`^[\s│]*Pick\s+a\s+color`,
		option: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?(?:Red|Blue)[\s│]*$`,
		target: String.raw`^[\s│]*(?:[›❯]\s*)?(?:\d+\.\s*)?Blue[\s│]*$`,
		flags: 'i',
		...overrides,
	};
}

export const TEST_ISSUED_AT = '2026-12-01T00:00:00.000Z';
export const TEST_EXPIRES_AT = '2027-01-01T00:00:00.000Z';
/** A moment between TEST_ISSUED_AT and TEST_EXPIRES_AT. */
export const TEST_NOW = Date.parse('2026-12-08T00:00:00.000Z');

export function testPack(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		schema: 1,
		harness: 'claude-code',
		serial: 5,
		issuedAt: TEST_ISSUED_AT,
		expiresAt: TEST_EXPIRES_AT,
		keyId: 't1',
		rules: [testRuleWire()],
		...overrides,
	};
}

/** A pack's raw text and a signature over exactly that text. */
export function signedPack(
	key: TestSigningKey,
	overrides: Record<string, unknown> = {}
): { raw: string; sig: string } {
	const raw = JSON.stringify(testPack(overrides), null, 2);
	return { raw, sig: signRaw(raw, key) };
}
