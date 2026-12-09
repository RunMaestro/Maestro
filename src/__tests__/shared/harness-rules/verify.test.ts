/**
 * @file verify.test.ts
 * @description verifyHarnessRulesPack: every check a downloaded pack must pass
 * before any of it is trusted, and the per-rule skips that leave the rest of a
 * pack in force. Signed with a keypair made in the test.
 */

import { describe, expect, it } from 'vitest';

import {
	HARNESS_RULES_MAX_PACK_BYTES,
	HARNESS_RULES_MAX_RULES,
	HARNESS_RULES_PUBLIC_KEYS,
} from '../../../shared/harness-rules/contract';
import {
	harnessRulesPublicKey,
	isHarnessRulesSignatureValid,
	verifyHarnessRulesPack,
} from '../../../shared/harness-rules/verify';
import {
	makeTestSigningKey,
	signRaw,
	signedPack,
	testRuleWire,
	TEST_EXPIRES_AT,
	TEST_ISSUED_AT,
	TEST_NOW,
} from './packFixture';

const key = makeTestSigningKey();
const otherKey = makeTestSigningKey();
const publicKeys = { t1: key.x, t2: null };

function verify(raw: string, sig: string, extra: { now?: number; minSerial?: number } = {}) {
	return verifyHarnessRulesPack(raw, sig, {
		now: extra.now ?? TEST_NOW,
		publicKeys,
		...(extra.minSerial !== undefined ? { minSerial: extra.minSerial } : {}),
	});
}

function reasonOf(verdict: ReturnType<typeof verify>): string {
	if (verdict.ok) throw new Error('expected the pack to be refused');
	return verdict.reason;
}

describe('verifyHarnessRulesPack: a valid pack', () => {
	it('is accepted with its rules compiled and its fields carried over', () => {
		const { raw, sig } = signedPack(key);
		const verdict = verify(raw, sig);
		expect(verdict.ok).toBe(true);
		if (!verdict.ok) return;
		expect(verdict.pack.serial).toBe(5);
		expect(verdict.pack.keyId).toBe('t1');
		expect(verdict.pack.issuedAt).toBe(TEST_ISSUED_AT);
		expect(verdict.pack.expiresAt).toBe(TEST_EXPIRES_AT);
		expect(verdict.pack.skipped).toEqual([]);
		expect(verdict.pack.rules).toHaveLength(1);
		const [rule] = verdict.pack.rules;
		expect(rule.id).toBe('pick-color');
		expect(rule.kind).toBe('select-dialog');
		expect(rule.origin).toBe('pack');
		expect(rule.shape.heading).toBeInstanceOf(RegExp);
		expect(rule.shape.heading.flags).toBe('i');
		expect(rule.shape.target.test(' 2. Blue')).toBe(true);
		expect(rule.shape.target.test(' 1. Red')).toBe(false);
		expect(rule.shape.option.test(' 1. Red')).toBe(true);
	});

	it('accepts a signature with surrounding whitespace (a .sig file ends in a newline)', () => {
		const { raw, sig } = signedPack(key);
		expect(verify(raw, `${sig}\n`).ok).toBe(true);
	});

	it('accepts an empty rule list', () => {
		const { raw, sig } = signedPack(key, { rules: [] });
		const verdict = verify(raw, sig);
		expect(verdict.ok && verdict.pack.rules).toEqual([]);
	});

	it('ignores unknown pack-level fields', () => {
		const { raw, sig } = signedPack(key, { futureField: { anything: true } });
		expect(verify(raw, sig).ok).toBe(true);
	});
});

describe('verifyHarnessRulesPack: the signature', () => {
	it('refuses a signature made by another key', () => {
		const { raw } = signedPack(key);
		expect(reasonOf(verify(raw, signRaw(raw, otherKey)))).toBe('bad signature');
	});

	it('refuses a signature over different bytes, even when the JSON is the same', () => {
		const { raw, sig } = signedPack(key);
		const reformatted = JSON.stringify(JSON.parse(raw));
		expect(reformatted).not.toBe(raw);
		expect(reasonOf(verify(reformatted, sig))).toBe('bad signature');
	});

	it('refuses a pack edited after signing', () => {
		const { raw, sig } = signedPack(key);
		const tampered = raw.replace('"serial": 5', '"serial": 6');
		expect(tampered).not.toBe(raw);
		expect(reasonOf(verify(tampered, sig))).toBe('bad signature');
	});

	it('refuses a signature that is not 64 bytes, or not a signature at all', () => {
		const { raw, sig } = signedPack(key);
		const short = Buffer.from(sig, 'base64').subarray(0, 63).toString('base64');
		expect(reasonOf(verify(raw, short))).toBe('bad signature');
		expect(reasonOf(verify(raw, ''))).toBe('bad signature');
		expect(reasonOf(verify(raw, '!!! not base64 !!!'))).toBe('bad signature');
	});
});

describe('verifyHarnessRulesPack: the keyId', () => {
	it('refuses a keyId with no key', () => {
		const { raw, sig } = signedPack(key, { keyId: 'k9' });
		expect(reasonOf(verify(raw, sig))).toBe('unknown keyId k9');
	});

	it('refuses a keyId whose slot is empty (null)', () => {
		const { raw, sig } = signedPack(key, { keyId: 't2' });
		expect(reasonOf(verify(raw, sig))).toBe('unknown keyId t2');
	});

	it.each(['__proto__', 'toString', 'constructor', 'hasOwnProperty', 'valueOf'])(
		'refuses the inherited property name %s as a keyId',
		(keyId) => {
			const { raw, sig } = signedPack(key, { keyId });
			expect(reasonOf(verify(raw, sig))).toBe(`unknown keyId ${keyId}`);
		}
	);

	it('refuses a keyId that is not a string', () => {
		const { raw, sig } = signedPack(key, { keyId: 1 });
		expect(reasonOf(verify(raw, sig))).toBe('unknown keyId 1');
	});

	it('refuses a pack signed by the right key but naming a different slot', () => {
		const both = { t1: key.x, t3: otherKey.x };
		const { raw, sig } = signedPack(key, { keyId: 't3' });
		const verdict = verifyHarnessRulesPack(raw, sig, { now: TEST_NOW, publicKeys: both });
		expect(reasonOf(verdict)).toBe('bad signature');
	});

	it('defaults to the compiled-in keys, which a test key never matches', () => {
		const { raw, sig } = signedPack(key, { keyId: 'k1' });
		expect(HARNESS_RULES_PUBLIC_KEYS.k1).toBeTruthy();
		const verdict = verifyHarnessRulesPack(raw, sig, { now: TEST_NOW });
		expect(reasonOf(verdict)).toBe('bad signature');
	});
});

describe('verifyHarnessRulesPack: serial and rollback', () => {
	it('refuses a serial lower than the highest applied (rollback)', () => {
		const { raw, sig } = signedPack(key, { serial: 5 });
		expect(reasonOf(verify(raw, sig, { minSerial: 6 }))).toBe('rollback: serial 5 is older than 6');
	});

	it('accepts a serial equal to the highest applied (the same pack again)', () => {
		const { raw, sig } = signedPack(key, { serial: 5 });
		expect(verify(raw, sig, { minSerial: 5 }).ok).toBe(true);
	});

	it('accepts a newer serial', () => {
		const { raw, sig } = signedPack(key, { serial: 7 });
		expect(verify(raw, sig, { minSerial: 5 }).ok).toBe(true);
	});

	it.each([1.5, 0, -1, '5', null, Number.MAX_SAFE_INTEGER + 2])(
		'refuses the serial %s',
		(serial) => {
			const { raw, sig } = signedPack(key, { serial });
			expect(reasonOf(verify(raw, sig))).toBe('bad serial');
		}
	);
});

describe('verifyHarnessRulesPack: issue and expiry times', () => {
	it('refuses an expired pack, including at the exact expiry moment', () => {
		const { raw, sig } = signedPack(key);
		const expiresAt = Date.parse(TEST_EXPIRES_AT);
		expect(reasonOf(verify(raw, sig, { now: expiresAt }))).toBe(`expired at ${TEST_EXPIRES_AT}`);
		expect(reasonOf(verify(raw, sig, { now: expiresAt + 1 }))).toMatch(/^expired at /);
		expect(verify(raw, sig, { now: expiresAt - 1 }).ok).toBe(true);
	});

	it('refuses expiresAt equal to or before issuedAt', () => {
		const same = signedPack(key, { expiresAt: TEST_ISSUED_AT });
		expect(reasonOf(verify(same.raw, same.sig))).toBe('expiresAt is not after issuedAt');
		const before = signedPack(key, { expiresAt: '2026-11-01T00:00:00.000Z' });
		expect(reasonOf(verify(before.raw, before.sig))).toBe('expiresAt is not after issuedAt');
	});

	it('refuses times that are not dates', () => {
		const badIssued = signedPack(key, { issuedAt: 'yesterday-ish' });
		expect(reasonOf(verify(badIssued.raw, badIssued.sig))).toBe('bad issuedAt or expiresAt');
		const missingExpiry = signedPack(key, { expiresAt: undefined });
		expect(reasonOf(verify(missingExpiry.raw, missingExpiry.sig))).toBe(
			'bad issuedAt or expiresAt'
		);
	});
});

describe('verifyHarnessRulesPack: the envelope', () => {
	it('refuses another schema major', () => {
		const { raw, sig } = signedPack(key, { schema: 2 });
		expect(reasonOf(verify(raw, sig))).toBe('unsupported schema 2');
	});

	it('refuses a pack for another harness', () => {
		const { raw, sig } = signedPack(key, { harness: 'codex' });
		expect(reasonOf(verify(raw, sig))).toBe('wrong harness codex');
	});

	it('refuses text that is not JSON', () => {
		const raw = '{ not json';
		expect(reasonOf(verify(raw, signRaw(raw, key)))).toBe('pack is not JSON');
	});

	it.each(['[]', 'null', '"a string"', '42'])('refuses JSON that is not an object: %s', (raw) => {
		expect(reasonOf(verify(raw, signRaw(raw, key)))).toBe('pack is not an object');
	});

	it('refuses an oversize pack before parsing it', () => {
		const { raw, sig } = signedPack(key, {
			padding: 'x'.repeat(HARNESS_RULES_MAX_PACK_BYTES),
		});
		expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(HARNESS_RULES_MAX_PACK_BYTES);
		expect(reasonOf(verify(raw, sig))).toBe('pack too large');
	});

	it('counts bytes, not characters, against the size cap', () => {
		// Three bytes per character in UTF-8: far under the cap in characters.
		const chars = Math.ceil(HARNESS_RULES_MAX_PACK_BYTES / 3) + 10;
		const { raw, sig } = signedPack(key, { padding: '€'.repeat(chars) });
		expect(raw.length).toBeLessThan(HARNESS_RULES_MAX_PACK_BYTES);
		expect(reasonOf(verify(raw, sig))).toBe('pack too large');
	});

	it('refuses a rules field that is not a list', () => {
		const { raw, sig } = signedPack(key, { rules: { a: 1 } });
		expect(reasonOf(verify(raw, sig))).toBe('rules is not a list');
	});
});

describe('verifyHarnessRulesPack: per-rule skips leave the rest of the pack in force', () => {
	function verifiedRules(rules: unknown[]) {
		const { raw, sig } = signedPack(key, { rules });
		const verdict = verify(raw, sig);
		if (!verdict.ok) throw new Error(`pack refused: ${verdict.reason}`);
		return verdict.pack;
	}

	it('skips a rule of an unknown kind and keeps the others', () => {
		const pack = verifiedRules([
			testRuleWire({ id: 'future', kind: 'type-into-dialog' }),
			testRuleWire({ id: 'kept' }),
		]);
		expect(pack.rules.map((r) => r.id)).toEqual(['kept']);
		expect(pack.skipped).toEqual([{ id: 'future', reason: 'unknown kind "type-into-dialog"' }]);
	});

	it('skips a rule whose pattern is longer than 512 characters, keeps one at exactly 512', () => {
		const pack = verifiedRules([
			testRuleWire({ id: 'too-long', heading: 'a'.repeat(513) }),
			testRuleWire({ id: 'at-limit', heading: 'a'.repeat(512) }),
		]);
		expect(pack.rules.map((r) => r.id)).toEqual(['at-limit']);
		expect(pack.skipped).toEqual([
			{ id: 'too-long', reason: 'heading: longer than 512 characters' },
		]);
	});

	it('skips a rule whose regex does not compile', () => {
		const pack = verifiedRules([
			testRuleWire({ id: 'broken', option: '(unclosed' }),
			testRuleWire({ id: 'kept' }),
		]);
		expect(pack.rules.map((r) => r.id)).toEqual(['kept']);
		expect(pack.skipped).toEqual([{ id: 'broken', reason: 'option: does not compile' }]);
	});

	it('skips a rule with a nested quantifier', () => {
		const pack = verifiedRules([testRuleWire({ id: 'redos', target: '^(a+)+$' })]);
		expect(pack.rules).toEqual([]);
		expect(pack.skipped).toEqual([{ id: 'redos', reason: 'target: nested quantifier' }]);
	});

	it.each([
		['g', 'flag "g" is not allowed'],
		['y', 'flag "y" is not allowed'],
		['ii', 'repeated flag'],
		[3, 'flags is not a string'],
	])('skips a rule with flags %j', (flags, reason) => {
		const pack = verifiedRules([testRuleWire({ id: 'flagged', flags })]);
		expect(pack.rules).toEqual([]);
		expect(pack.skipped).toEqual([{ id: 'flagged', reason }]);
	});

	it('ignores unknown fields on a rule', () => {
		const pack = verifiedRules([testRuleWire({ futureField: 'whatever', priority: 3 })]);
		expect(pack.skipped).toEqual([]);
		expect(pack.rules).toHaveLength(1);
		expect(pack.rules[0]).not.toHaveProperty('futureField');
	});

	it(`keeps the first ${HARNESS_RULES_MAX_RULES} rules and skips the rest`, () => {
		const total = HARNESS_RULES_MAX_RULES + 6;
		const pack = verifiedRules(
			Array.from({ length: total }, (_, i) => testRuleWire({ id: `rule-${i}` }))
		);
		expect(pack.rules).toHaveLength(HARNESS_RULES_MAX_RULES);
		expect(pack.rules[HARNESS_RULES_MAX_RULES - 1].id).toBe(`rule-${HARNESS_RULES_MAX_RULES - 1}`);
		expect(pack.skipped).toHaveLength(6);
		for (const skip of pack.skipped) {
			expect(skip).toEqual({ id: '?', reason: `past the ${HARNESS_RULES_MAX_RULES}-rule limit` });
		}
	});
});

describe('isHarnessRulesSignatureValid / harnessRulesPublicKey', () => {
	it('checks a signature against the JWK x of a key', () => {
		const raw = 'any bytes';
		expect(isHarnessRulesSignatureValid(raw, signRaw(raw, key), key.x)).toBe(true);
		expect(isHarnessRulesSignatureValid(raw, signRaw(raw, key), otherKey.x)).toBe(false);
	});

	it('returns false, never throws, for a key that is not an Ed25519 x', () => {
		const raw = 'any bytes';
		expect(isHarnessRulesSignatureValid(raw, signRaw(raw, key), 'not-a-key')).toBe(false);
	});

	it('builds an Ed25519 public key object', () => {
		expect(harnessRulesPublicKey(key.x).asymmetricKeyType).toBe('ed25519');
	});

	it('the compiled-in k1 slot is a well-formed Ed25519 key', () => {
		const k1 = HARNESS_RULES_PUBLIC_KEYS.k1;
		expect(typeof k1).toBe('string');
		expect(harnessRulesPublicKey(k1 as string).asymmetricKeyType).toBe('ed25519');
	});
});
