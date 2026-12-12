// Harness rules: verify a downloaded pack before any of it is trusted. The
// signature covers the exact bytes of rules.json, so the bytes are checked
// before a single field is acted on. See docs/agent-guides/HARNESS-RULES.md.

import { createPublicKey, verify as verifySignature, type KeyObject } from 'crypto';

import {
	HARNESS_RULES_HARNESS,
	HARNESS_RULES_MAX_PACK_BYTES,
	HARNESS_RULES_MAX_RULES,
	HARNESS_RULES_PUBLIC_KEYS,
	HARNESS_RULES_SCHEMA,
} from './contract';
import { parseHarnessRule, type HarnessDialogRule, type HarnessRuleSkip } from './rules';

/** A pack that passed every check, with its rules compiled. */
export interface VerifiedHarnessRulesPack {
	serial: number;
	issuedAt: string;
	expiresAt: string;
	keyId: string;
	rules: HarnessDialogRule[];
	/** Rules of the pack this build skipped, and why. */
	skipped: HarnessRuleSkip[];
}

export type HarnessRulesPackVerdict =
	| { ok: true; pack: VerifiedHarnessRulesPack }
	| { ok: false; reason: string };

export interface VerifyHarnessRulesOptions {
	now: number;
	/** Public keys by keyId (defaults to the ones compiled into the app). */
	publicKeys?: Readonly<Record<string, string | null>>;
	/** The highest serial applied so far: a lower one is a rollback. */
	minSerial?: number;
}

/** An Ed25519 public key from the base64url `x` of its JWK. */
export function harnessRulesPublicKey(x: string): KeyObject {
	return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
}

/** Whether `signatureB64` is `keyX`'s Ed25519 signature over `raw` (UTF-8). */
export function isHarnessRulesSignatureValid(
	raw: string,
	signatureB64: string,
	keyX: string
): boolean {
	try {
		const signature = Buffer.from(signatureB64.trim(), 'base64');
		if (signature.length !== 64) return false;
		return verifySignature(null, Buffer.from(raw, 'utf8'), harnessRulesPublicKey(keyX), signature);
	} catch {
		return false;
	}
}

function isIsoTime(value: unknown): value is string {
	return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

/**
 * Verify `raw` (rules.json as served) against `signatureB64`: size, JSON,
 * schema, harness, a known keyId, the signature, serial anti-rollback, and
 * expiry. Then compile its rules, skipping any rule this build cannot use
 * without refusing the pack.
 */
export function verifyHarnessRulesPack(
	raw: string,
	signatureB64: string,
	options: VerifyHarnessRulesOptions
): HarnessRulesPackVerdict {
	const fail = (reason: string): HarnessRulesPackVerdict => ({ ok: false, reason });
	if (Buffer.byteLength(raw, 'utf8') > HARNESS_RULES_MAX_PACK_BYTES) return fail('pack too large');
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return fail('pack is not JSON');
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
		return fail('pack is not an object');
	const pack = parsed as Record<string, unknown>;
	if (pack.schema !== HARNESS_RULES_SCHEMA)
		return fail(`unsupported schema ${String(pack.schema)}`);
	if (pack.harness !== HARNESS_RULES_HARNESS) return fail(`wrong harness ${String(pack.harness)}`);

	const keys = options.publicKeys ?? HARNESS_RULES_PUBLIC_KEYS;
	const keyId = pack.keyId;
	const keyX =
		typeof keyId === 'string' && Object.prototype.hasOwnProperty.call(keys, keyId)
			? keys[keyId]
			: null;
	if (typeof keyId !== 'string' || !keyX) return fail(`unknown keyId ${String(keyId)}`);
	if (!isHarnessRulesSignatureValid(raw, signatureB64, keyX)) return fail('bad signature');

	const serial = pack.serial;
	if (typeof serial !== 'number' || !Number.isSafeInteger(serial) || serial < 1) {
		return fail('bad serial');
	}
	if (options.minSerial !== undefined && serial < options.minSerial) {
		return fail(`rollback: serial ${serial} is older than ${options.minSerial}`);
	}
	if (!isIsoTime(pack.issuedAt) || !isIsoTime(pack.expiresAt))
		return fail('bad issuedAt or expiresAt');
	const expiresAt = Date.parse(pack.expiresAt);
	if (expiresAt <= Date.parse(pack.issuedAt)) return fail('expiresAt is not after issuedAt');
	if (options.now >= expiresAt) return fail(`expired at ${pack.expiresAt}`);
	if (!Array.isArray(pack.rules)) return fail('rules is not a list');

	const rules: HarnessDialogRule[] = [];
	const skipped: HarnessRuleSkip[] = [];
	pack.rules.forEach((raw, index) => {
		if (index >= HARNESS_RULES_MAX_RULES) {
			skipped.push({ id: '?', reason: `past the ${HARNESS_RULES_MAX_RULES}-rule limit` });
			return;
		}
		const one = parseHarnessRule(raw, 'pack');
		if ('rule' in one) rules.push(one.rule);
		else skipped.push(one.skip);
	});
	return {
		ok: true,
		pack: {
			serial,
			issuedAt: pack.issuedAt,
			expiresAt: pack.expiresAt,
			keyId,
			rules,
			skipped,
		},
	};
}
