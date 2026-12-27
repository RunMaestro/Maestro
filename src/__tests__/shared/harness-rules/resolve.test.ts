/**
 * @file resolve.test.ts
 * @description resolveHarnessRules: the rules one maestro-p run answers with.
 * A missing, invalid or expired pack leaves the built-ins alone in force; a
 * valid one merges over them. Also parseClaudeVersion.
 */

import { describe, expect, it, vi } from 'vitest';

import { BUILT_IN_HARNESS_RULES } from '../../../shared/harness-rules/builtInRules';
import {
	parseClaudeVersion,
	resolveHarnessRules,
	type ResolveHarnessRulesInput,
} from '../../../shared/harness-rules/resolve';
import {
	makeTestSigningKey,
	signedPack,
	testRuleWire,
	TEST_EXPIRES_AT,
	TEST_NOW,
} from './packFixture';

const key = makeTestSigningKey();
const otherKey = makeTestSigningKey();
const builtInIds = BUILT_IN_HARNESS_RULES.map((r) => r.id);

function input(overrides: Partial<ResolveHarnessRulesInput> = {}): ResolveHarnessRulesInput {
	return {
		source: null,
		claudeVersion: vi.fn(() => '2.1.330'),
		maestroVersion: '1.1.4-RC',
		now: TEST_NOW,
		publicKeys: { t1: key.x },
		...overrides,
	};
}

describe('resolveHarnessRules', () => {
	it('with no pack, the built-ins alone, serial null, no problem, no version asked', () => {
		const claudeVersion = vi.fn(() => '2.1.330');
		const resolved = resolveHarnessRules(input({ claudeVersion }));
		expect(resolved.rules.map((r) => r.id)).toEqual(builtInIds);
		expect(resolved.serial).toBeNull();
		expect(resolved.applied).toEqual([]);
		expect(resolved.skipped).toEqual([]);
		expect(resolved).not.toHaveProperty('problem');
		expect(claudeVersion).not.toHaveBeenCalled();
	});

	it('returns a fresh list the caller may change', () => {
		const resolved = resolveHarnessRules(input());
		expect(resolved.rules).not.toBe(BUILT_IN_HARNESS_RULES);
	});

	it('a pack with a bad signature falls back to the built-ins with a problem', () => {
		const { raw } = signedPack(key);
		const { sig } = signedPack(otherKey);
		const claudeVersion = vi.fn(() => '2.1.330');
		const resolved = resolveHarnessRules(input({ source: { raw, sig }, claudeVersion }));
		expect(resolved.rules.map((r) => r.id)).toEqual(builtInIds);
		expect(resolved.serial).toBeNull();
		expect(resolved.problem).toBe('bad signature');
		expect(claudeVersion).not.toHaveBeenCalled();
	});

	it('an expired pack falls back to the built-ins with a problem', () => {
		const source = signedPack(key);
		const resolved = resolveHarnessRules(
			input({ source, now: Date.parse(TEST_EXPIRES_AT) + 1000 })
		);
		expect(resolved.rules.map((r) => r.id)).toEqual(builtInIds);
		expect(resolved.serial).toBeNull();
		expect(resolved.problem).toBe(`expired at ${TEST_EXPIRES_AT}`);
	});

	it('a pack that is not JSON falls back with a problem', () => {
		const resolved = resolveHarnessRules(input({ source: { raw: 'nope', sig: 'nope' } }));
		expect(resolved.rules.map((r) => r.id)).toEqual(builtInIds);
		expect(resolved.problem).toBe('pack is not JSON');
	});

	it('a pack signed with a key this build does not hold falls back', () => {
		const source = signedPack(key, { keyId: 'k1' });
		const resolved = resolveHarnessRules(input({ source, publicKeys: undefined }));
		expect(resolved.serial).toBeNull();
		expect(resolved.problem).toBe('bad signature');
	});

	it('a valid pack merges over the built-ins and reports its serial', () => {
		const source = signedPack(key, {
			serial: 12,
			rules: [testRuleWire(), testRuleWire({ id: 'add-dir-v2', replaces: 'add-dir' })],
		});
		const resolved = resolveHarnessRules(input({ source }));
		expect(resolved.problem).toBeUndefined();
		expect(resolved.serial).toBe(12);
		expect(resolved.applied).toEqual(['pick-color', 'add-dir-v2']);
		expect(resolved.rules.map((r) => r.id)).toEqual([
			'workspace-trust',
			'add-dir-v2',
			'account-switch',
			'account-switch-copy',
			'lsp-recommendation',
			'resume-full-session',
			'pick-color',
		]);
		expect(resolved.rules.find((r) => r.id === 'pick-color')?.origin).toBe('pack');
	});

	it('does not ask claude its version when no rule has a claude range', () => {
		const claudeVersion = vi.fn(() => '2.1.330');
		const source = signedPack(key, { rules: [testRuleWire({ minMaestro: '1.0.0' })] });
		const resolved = resolveHarnessRules(input({ source, claudeVersion }));
		expect(claudeVersion).not.toHaveBeenCalled();
		expect(resolved.applied).toEqual(['pick-color']);
	});

	it('asks claude its version once when a rule has a claude range, and matches against it', () => {
		const claudeVersion = vi.fn(() => '2.1.330');
		const source = signedPack(key, {
			rules: [
				testRuleWire({ id: 'fits', claude: '>=2.1.326' }),
				testRuleWire({ id: 'too-old', claude: '<2.1.0' }),
			],
		});
		const resolved = resolveHarnessRules(input({ source, claudeVersion }));
		expect(claudeVersion).toHaveBeenCalledTimes(1);
		expect(resolved.applied).toEqual(['fits']);
		expect(resolved.skipped).toEqual([
			{ id: 'too-old', reason: 'not for this Claude Code or Maestro version' },
		]);
	});

	it('a claude-ranged rule does not apply when the version is unknown', () => {
		const source = signedPack(key, { rules: [testRuleWire({ claude: '>=2.1.0' })] });
		const resolved = resolveHarnessRules(input({ source, claudeVersion: () => null }));
		expect(resolved.applied).toEqual([]);
		expect(resolved.serial).toBe(5);
		expect(resolved.rules.map((r) => r.id)).toEqual(builtInIds);
	});

	it('matches Maestro bounds against the given Maestro version', () => {
		const source = signedPack(key, {
			rules: [
				testRuleWire({ id: 'rc-ok', minMaestro: '1.1.4' }),
				testRuleWire({ id: 'future', minMaestro: '1.2.0' }),
			],
		});
		const resolved = resolveHarnessRules(input({ source, maestroVersion: '1.1.4-RC' }));
		expect(resolved.applied).toEqual(['rc-ok']);
	});

	it('reports the pack skips first, then the merge skips', () => {
		const source = signedPack(key, {
			rules: [
				testRuleWire({ id: 'account-switch' }),
				testRuleWire({ id: 'future', kind: 'type-into-dialog' }),
			],
		});
		const resolved = resolveHarnessRules(input({ source }));
		expect(resolved.skipped).toEqual([
			{ id: 'future', reason: 'unknown kind "type-into-dialog"' },
			{ id: 'account-switch', reason: 'duplicate id' },
		]);
		expect(resolved.serial).toBe(5);
	});
});

describe('parseClaudeVersion', () => {
	it.each([
		['2.1.326 (Claude Code)', '2.1.326'],
		['2.1.326', '2.1.326'],
		['claude 2.1.330-beta.1 (Claude Code)', '2.1.330-beta.1'],
		['/home/u/.local/share/claude/versions/2.1.400', '2.1.400'],
		['10.20.30+build.7', '10.20.30+build.7'],
	])('reads %j as %j', (output, version) => {
		expect(parseClaudeVersion(output)).toBe(version);
	});

	it.each(['', 'Claude Code', '2.1', 'version two'])('reads %j as null', (output) => {
		expect(parseClaudeVersion(output)).toBeNull();
	});
});
