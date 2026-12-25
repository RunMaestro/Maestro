/**
 * @file rules.test.ts
 * @description Harness rules: parsing one rule off the wire, the
 * nested-quantifier guard, version matching, merging downloaded rules over the
 * built-ins, the loose heading form, and the built-in rules themselves.
 */

import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import {
	BUILT_IN_HARNESS_RULE_WIRES,
	BUILT_IN_HARNESS_RULES,
	builtInHarnessRule,
} from '../../../shared/harness-rules/builtInRules';
import {
	hasNestedQuantifier,
	looseHeadingRegex,
	mergeHarnessRules,
	parseHarnessRule,
	patternProblem,
	ruleAppliesTo,
	type HarnessDialogRule,
	type HarnessRuleVersions,
} from '../../../shared/harness-rules/rules';
import { testRuleWire } from './packFixture';

function packRule(overrides: Record<string, unknown> = {}): HarnessDialogRule {
	const parsed = parseHarnessRule(testRuleWire(overrides), 'pack');
	if ('skip' in parsed) throw new Error(`fixture rule skipped: ${parsed.skip.reason}`);
	return parsed.rule;
}

function skipReason(raw: unknown): string {
	const parsed = parseHarnessRule(raw, 'pack');
	if ('rule' in parsed) throw new Error('expected the rule to be skipped');
	return parsed.skip.reason;
}

describe('parseHarnessRule', () => {
	it('compiles heading, option and target with the rule flags', () => {
		const rule = packRule();
		expect(rule.id).toBe('pick-color');
		expect(rule.origin).toBe('pack');
		expect(rule.shape.heading.source).toBe(testRuleWire().heading);
		expect(rule.shape.option.flags).toBe('i');
		expect(rule.shape.target.test(' › 2. blue')).toBe(true);
	});

	it('keeps the origin it was given', () => {
		const parsed = parseHarnessRule(testRuleWire(), 'built-in');
		expect('rule' in parsed && parsed.rule.origin).toBe('built-in');
	});

	it('a dismiss-dialog with no target answers with its option pattern', () => {
		const wire = testRuleWire({ kind: 'dismiss-dialog', target: undefined });
		const parsed = parseHarnessRule(wire, 'pack');
		expect('rule' in parsed).toBe(true);
		if (!('rule' in parsed)) return;
		expect(parsed.rule.kind).toBe('dismiss-dialog');
		expect(parsed.rule.shape.target.source).toBe(wire.option);
		expect(parsed.rule.shape.target.flags).toBe(parsed.rule.shape.option.flags);
	});

	it('a dismiss-dialog with a target keeps its own target', () => {
		const wire = testRuleWire({ kind: 'dismiss-dialog' });
		const parsed = parseHarnessRule(wire, 'pack');
		expect('rule' in parsed && parsed.rule.shape.target.source).toBe(wire.target);
	});

	it('a select-dialog requires a target', () => {
		expect(skipReason(testRuleWire({ target: undefined }))).toBe('target: missing');
		expect(skipReason(testRuleWire({ target: '' }))).toBe('target: missing');
	});

	it('requires heading and option', () => {
		expect(skipReason(testRuleWire({ heading: undefined }))).toBe('heading: missing');
		expect(skipReason(testRuleWire({ option: 7 }))).toBe('option: missing');
	});

	it.each([
		['Upper-Case', 'uppercase'],
		['-leading-dash', 'a leading dash'],
		['has space', 'a space'],
		['a'.repeat(65), '65 characters'],
		['', 'an empty string'],
	])('skips the id %j (%s)', (id) => {
		expect(skipReason(testRuleWire({ id }))).toBe('bad id');
	});

	it('accepts an id of 64 characters with dots, dashes and underscores', () => {
		const id = `a.b-c_${'d'.repeat(58)}`;
		expect(id).toHaveLength(64);
		expect(packRule({ id }).id).toBe(id);
	});

	it('names a rule with no string id "?"', () => {
		const parsed = parseHarnessRule(testRuleWire({ id: 42 }), 'pack');
		expect(parsed).toEqual({ skip: { id: '?', reason: 'bad id' } });
	});

	it.each([[null], ['rule'], [3], [[testRuleWire()]]])('skips %j: not an object', (raw) => {
		expect(parseHarnessRule(raw, 'pack')).toEqual({ skip: { id: '?', reason: 'not an object' } });
	});

	it('skips an unknown or missing kind', () => {
		expect(skipReason(testRuleWire({ kind: 'type-into-dialog' }))).toBe(
			'unknown kind "type-into-dialog"'
		);
		expect(skipReason(testRuleWire({ kind: undefined }))).toBe('unknown kind undefined');
	});

	it('skips a bad claude range, minMaestro, maxMaestro, or replaces', () => {
		expect(skipReason(testRuleWire({ claude: 'not a range' }))).toBe('bad claude range');
		expect(skipReason(testRuleWire({ minMaestro: 'soon' }))).toBe('bad minMaestro');
		expect(skipReason(testRuleWire({ maxMaestro: 'later' }))).toBe('bad maxMaestro');
		expect(skipReason(testRuleWire({ replaces: 'Not An Id' }))).toBe('bad replaces');
	});

	it('carries valid version bounds and replaces, and drops empty ones', () => {
		const rule = packRule({
			claude: '>=2.1.326 <2.2.0',
			minMaestro: '1.1.4',
			maxMaestro: '1.2.0-RC',
			replaces: 'add-dir',
		});
		expect(rule).toMatchObject({
			claude: '>=2.1.326 <2.2.0',
			minMaestro: '1.1.4',
			maxMaestro: '1.2.0-RC',
			replaces: 'add-dir',
		});
		const bare = packRule({ claude: '', minMaestro: '', replaces: '' });
		expect(bare).not.toHaveProperty('claude');
		expect(bare).not.toHaveProperty('minMaestro');
		expect(bare).not.toHaveProperty('replaces');
	});

	it('does not copy unknown fields onto the rule', () => {
		const rule = packRule({ note: 'why', extra: 1 });
		expect(Object.keys(rule).sort()).toEqual(['id', 'kind', 'origin', 'shape']);
	});
});

describe('hasNestedQuantifier', () => {
	it.each([
		'(a+)+',
		'(a*)*',
		'(a+)*',
		'(?:ab+)+',
		'(?:\\s*x)*',
		'(a{2,})+',
		'(a+){2,5}',
		'((a+))+',
		'([a-z]+)+',
		'x(?:y|z+)*w',
	])('%s is nested', (source) => {
		expect(hasNestedQuantifier(source)).toBe(true);
	});

	it.each([
		'(a)+',
		'a+b+',
		'[a+]+',
		'(a+)?',
		'(a+)',
		'(a+)(b)+',
		'(\\+)+',
		'(\\(a+)',
		'([+*])+',
		'(?:[^)]+)',
		'^[\\s│]*Pick\\s+a\\s+color',
	])('%s is not nested', (source) => {
		expect(hasNestedQuantifier(source)).toBe(false);
	});

	it('reads a `{` that is not a quantifier as a literal', () => {
		expect(hasNestedQuantifier('(a{)+')).toBe(false);
	});

	it('every built-in pattern passes', () => {
		for (const wire of BUILT_IN_HARNESS_RULE_WIRES) {
			for (const source of [wire.heading, wire.option, wire.target]) {
				expect(hasNestedQuantifier(source as string)).toBe(false);
			}
		}
	});
});

describe('patternProblem', () => {
	it('names each refusal', () => {
		expect(patternProblem(undefined)).toBe('missing');
		expect(patternProblem('')).toBe('missing');
		expect(patternProblem('a'.repeat(513))).toBe('longer than 512 characters');
		expect(patternProblem('(a+)+')).toBe('nested quantifier');
		expect(patternProblem('^\\s*ok$')).toBeNull();
	});
});

describe('ruleAppliesTo', () => {
	const versions = (claudeVersion: string | null, maestroVersion: string | null = null) => ({
		claudeVersion,
		maestroVersion,
	});

	it('a rule with no range or bounds applies everywhere, even to unknown versions', () => {
		expect(ruleAppliesTo(packRule(), versions(null, null))).toBe(true);
	});

	it('matches a claude range', () => {
		const rule = packRule({ claude: '>=2.1.326' });
		expect(ruleAppliesTo(rule, versions('2.1.326'))).toBe(true);
		expect(ruleAppliesTo(rule, versions('2.1.400'))).toBe(true);
		expect(ruleAppliesTo(rule, versions('2.1.325'))).toBe(false);
	});

	it('cleans a claude version before comparing', () => {
		const rule = packRule({ claude: '>=2.1.326' });
		expect(ruleAppliesTo(rule, versions('v2.1.330'))).toBe(true);
		expect(ruleAppliesTo(rule, versions(' 2.1.330 '))).toBe(true);
	});

	it('includes claude prereleases in a range', () => {
		const rule = packRule({ claude: '>=2.1.326 <2.2.0' });
		expect(ruleAppliesTo(rule, versions('2.1.330-beta.1'))).toBe(true);
		// A prerelease of the lower bound sorts below it.
		expect(ruleAppliesTo(rule, versions('2.1.326-beta.1'))).toBe(false);
		// And a prerelease of the upper bound sorts below that bound, so it is in.
		expect(ruleAppliesTo(rule, versions('2.2.0-alpha.0'))).toBe(true);
		expect(ruleAppliesTo(rule, versions('2.2.0'))).toBe(false);
	});

	it('a claude range does not apply to an unknown or unparsable claude version', () => {
		const rule = packRule({ claude: '>=2.1.326' });
		expect(ruleAppliesTo(rule, versions(null))).toBe(false);
		expect(ruleAppliesTo(rule, versions('garbage'))).toBe(false);
	});

	it('reads a Maestro prerelease as its release for minMaestro and maxMaestro', () => {
		const min = packRule({ minMaestro: '1.1.4' });
		expect(ruleAppliesTo(min, versions(null, '1.1.4-RC'))).toBe(true);
		expect(ruleAppliesTo(min, versions(null, '1.1.3'))).toBe(false);
		expect(ruleAppliesTo(min, versions(null, '1.1.3-RC'))).toBe(false);
		expect(ruleAppliesTo(min, versions(null, '1.2.0'))).toBe(true);

		const max = packRule({ maxMaestro: '1.1.4' });
		expect(ruleAppliesTo(max, versions(null, '1.1.4-RC'))).toBe(true);
		expect(ruleAppliesTo(max, versions(null, '1.1.4'))).toBe(true);
		expect(ruleAppliesTo(max, versions(null, '1.1.5-RC'))).toBe(false);

		const bounds = packRule({ minMaestro: '1.1.0-RC', maxMaestro: '1.1.9' });
		expect(ruleAppliesTo(bounds, versions(null, '1.1.0'))).toBe(true);
		expect(ruleAppliesTo(bounds, versions(null, '1.0.9'))).toBe(false);
	});

	it('a Maestro bound does not apply to an unknown Maestro version', () => {
		expect(ruleAppliesTo(packRule({ minMaestro: '1.0.0' }), versions('2.1.330', null))).toBe(false);
		expect(ruleAppliesTo(packRule({ maxMaestro: '9.0.0' }), versions('2.1.330', null))).toBe(false);
	});

	it('needs both the claude range and the Maestro bounds to match', () => {
		const rule = packRule({ claude: '>=2.1.326', minMaestro: '1.1.4' });
		expect(ruleAppliesTo(rule, versions('2.1.330', '1.1.4'))).toBe(true);
		expect(ruleAppliesTo(rule, versions('2.1.300', '1.1.4'))).toBe(false);
		expect(ruleAppliesTo(rule, versions('2.1.330', '1.1.3'))).toBe(false);
	});
});

describe('mergeHarnessRules', () => {
	const versions: HarnessRuleVersions = { claudeVersion: '2.1.330', maestroVersion: '1.1.4' };
	const builtInIds = BUILT_IN_HARNESS_RULES.map((r) => r.id);

	it('with nothing downloaded, the built-ins alone, in order', () => {
		const merged = mergeHarnessRules(BUILT_IN_HARNESS_RULES, [], versions);
		expect(merged.rules.map((r) => r.id)).toEqual(builtInIds);
		expect(merged.applied).toEqual([]);
		expect(merged.skipped).toEqual([]);
	});

	it('does not mutate the built-in list it was given', () => {
		const builtIns = [...BUILT_IN_HARNESS_RULES];
		mergeHarnessRules(builtIns, [packRule({ replaces: 'add-dir' })], versions);
		expect(builtIns.map((r) => r.id)).toEqual(builtInIds);
	});

	it('adds a new rule after the built-ins', () => {
		const merged = mergeHarnessRules(BUILT_IN_HARNESS_RULES, [packRule()], versions);
		expect(merged.rules.map((r) => r.id)).toEqual([...builtInIds, 'pick-color']);
		expect(merged.applied).toEqual(['pick-color']);
	});

	it('a replacing rule takes the built-in place, in place', () => {
		const replacer = packRule({ id: 'add-dir-v2', replaces: 'add-dir' });
		const merged = mergeHarnessRules(BUILT_IN_HARNESS_RULES, [replacer], versions);
		const at = builtInIds.indexOf('add-dir');
		expect(merged.rules).toHaveLength(BUILT_IN_HARNESS_RULES.length);
		expect(merged.rules[at]).toBe(replacer);
		expect(merged.rules.map((r) => r.id)).not.toContain('add-dir');
		expect(merged.applied).toEqual(['add-dir-v2']);
	});

	it('a replacing rule may keep the built-in id', () => {
		const replacer = packRule({ id: 'add-dir', replaces: 'add-dir' });
		const merged = mergeHarnessRules(BUILT_IN_HARNESS_RULES, [replacer], versions);
		expect(merged.rules.filter((r) => r.id === 'add-dir')).toEqual([replacer]);
		expect(merged.applied).toEqual(['add-dir']);
	});

	it('a second replace of the same built-in is skipped; the first wins', () => {
		const first = packRule({ id: 'add-dir-v2', replaces: 'add-dir' });
		const second = packRule({ id: 'add-dir-v3', replaces: 'add-dir' });
		const merged = mergeHarnessRules(BUILT_IN_HARNESS_RULES, [first, second], versions);
		expect(merged.rules[builtInIds.indexOf('add-dir')]).toBe(first);
		expect(merged.rules.map((r) => r.id)).not.toContain('add-dir-v3');
		expect(merged.applied).toEqual(['add-dir-v2']);
		expect(merged.skipped).toEqual([{ id: 'add-dir-v3', reason: 'add-dir already replaced' }]);
	});

	it('a replacing rule may not take an id another rule already holds', () => {
		const merged = mergeHarnessRules(
			BUILT_IN_HARNESS_RULES,
			[packRule({ id: 'account-switch', replaces: 'add-dir' })],
			versions
		);
		expect(merged.rules.map((r) => r.id)).toEqual(builtInIds);
		expect(merged.applied).toEqual([]);
		expect(merged.skipped).toEqual([{ id: 'account-switch', reason: 'duplicate id' }]);
	});

	it('a replace of an unknown built-in is skipped', () => {
		const merged = mergeHarnessRules(
			BUILT_IN_HARNESS_RULES,
			[packRule({ id: 'x', replaces: 'no-such-rule' })],
			versions
		);
		expect(merged.rules.map((r) => r.id)).toEqual(builtInIds);
		expect(merged.skipped).toEqual([{ id: 'x', reason: 'replaces unknown built-in no-such-rule' }]);
	});

	it('a replace cannot target an earlier downloaded rule', () => {
		const added = packRule({ id: 'pick-color' });
		const replacer = packRule({ id: 'pick-color-v2', replaces: 'pick-color' });
		const merged = mergeHarnessRules(BUILT_IN_HARNESS_RULES, [added, replacer], versions);
		expect(merged.rules.map((r) => r.id)).toEqual([...builtInIds, 'pick-color']);
		expect(merged.skipped).toEqual([
			{ id: 'pick-color-v2', reason: 'replaces unknown built-in pick-color' },
		]);
	});

	it('skips a downloaded rule that reuses a built-in id without replacing it', () => {
		const merged = mergeHarnessRules(
			BUILT_IN_HARNESS_RULES,
			[packRule({ id: 'account-switch' })],
			versions
		);
		expect(merged.rules).toEqual([...BUILT_IN_HARNESS_RULES]);
		expect(merged.skipped).toEqual([{ id: 'account-switch', reason: 'duplicate id' }]);
		expect(merged.applied).toEqual([]);
	});

	it('skips the second of two downloaded rules with one id', () => {
		const first = packRule({ id: 'dup' });
		const second = packRule({ id: 'dup', heading: '^\\s*Other' });
		const merged = mergeHarnessRules(BUILT_IN_HARNESS_RULES, [first, second], versions);
		expect(merged.rules.at(-1)).toBe(first);
		expect(merged.applied).toEqual(['dup']);
		expect(merged.skipped).toEqual([{ id: 'dup', reason: 'duplicate id' }]);
	});

	it('skips a rule for another Claude Code or Maestro version, before any replace', () => {
		const merged = mergeHarnessRules(
			BUILT_IN_HARNESS_RULES,
			[
				packRule({ id: 'old-claude', claude: '<2.1.0', replaces: 'add-dir' }),
				packRule({ id: 'new-maestro', minMaestro: '9.0.0' }),
				packRule({ id: 'fits', claude: '^2.1.0' }),
			],
			versions
		);
		expect(merged.rules.map((r) => r.id)).toEqual([...builtInIds, 'fits']);
		expect(merged.applied).toEqual(['fits']);
		expect(merged.skipped).toEqual([
			{ id: 'old-claude', reason: 'not for this Claude Code or Maestro version' },
			{ id: 'new-maestro', reason: 'not for this Claude Code or Maestro version' },
		]);
	});
});

describe('looseHeadingRegex', () => {
	it('drops the leading anchor', () => {
		const loose = looseHeadingRegex(/^Pick a color/);
		expect(loose.source.startsWith('^')).toBe(false);
		expect(loose.test('noise before Pick a color')).toBe(true);
	});

	it('tolerates whitespace collapsed out of the stripped output', () => {
		const loose = looseHeadingRegex(/^[\s│]*Pick\s+a color now/i);
		expect(loose.test('Pickacolornow')).toBe(true);
		expect(loose.test('xxPICKACOLORNOWyy')).toBe(true);
		expect(loose.test('Pick   a  color now')).toBe(true);
		expect(loose.test('Pick a colour now')).toBe(false);
	});

	it('loosens the built-in headings the same way', () => {
		const trust = looseHeadingRegex(builtInHarnessRule('workspace-trust').shape.heading);
		expect(trust.test('\u001b[2KQuicksafetycheck')).toBe(true);
		const addDir = looseHeadingRegex(builtInHarnessRule('add-dir').shape.heading);
		expect(addDir.test('Addinganewdirectory:')).toBe(true);
		const account = looseHeadingRegex(builtInHarnessRule('account-switch').shape.heading);
		expect(account.test('Thissessionbelongstoanotheraccount')).toBe(true);
	});

	it('keeps an escaped space as written', () => {
		const loose = looseHeadingRegex(new RegExp(String.raw`^a\ b`));
		expect(loose.test('a b')).toBe(true);
		expect(loose.test('ab')).toBe(false);
	});

	it('drops the m flag and keeps the others', () => {
		expect(looseHeadingRegex(/^x y/im).flags).toBe('i');
		expect(looseHeadingRegex(/^x y/su).flags).toBe('su');
	});
});

describe('built-in rules', () => {
	it('every built-in wire parses with no skip', () => {
		for (const wire of BUILT_IN_HARNESS_RULE_WIRES) {
			const parsed = parseHarnessRule(wire, 'built-in');
			expect('skip' in parsed ? parsed.skip : null).toBeNull();
		}
	});

	it('are in the order the driver tries them', () => {
		expect(BUILT_IN_HARNESS_RULE_WIRES.map((w) => w.id)).toEqual([
			'workspace-trust',
			'add-dir',
			'account-switch',
			'account-switch-copy',
			'lsp-recommendation',
			'resume-full-session',
		]);
		expect(BUILT_IN_HARNESS_RULES.map((r) => r.id)).toEqual([
			'workspace-trust',
			'add-dir',
			'account-switch',
			'account-switch-copy',
			'lsp-recommendation',
			'resume-full-session',
		]);
	});

	it('are select-dialogs of built-in origin with no version bounds', () => {
		for (const rule of BUILT_IN_HARNESS_RULES) {
			expect(rule.kind).toBe('select-dialog');
			expect(rule.origin).toBe('built-in');
			expect(rule).not.toHaveProperty('claude');
			expect(rule).not.toHaveProperty('replaces');
		}
	});

	it('anchor every heading, option and target at the start of a row', () => {
		for (const rule of BUILT_IN_HARNESS_RULES) {
			expect(rule.shape.heading.source.startsWith('^')).toBe(true);
			expect(rule.shape.option.source.startsWith('^')).toBe(true);
			expect(rule.shape.target.source.startsWith('^')).toBe(true);
		}
	});

	it('builtInHarnessRule finds each one by id', () => {
		for (const rule of BUILT_IN_HARNESS_RULES) {
			expect(builtInHarnessRule(rule.id)).toBe(rule);
		}
	});

	it('builtInHarnessRule throws on an unknown id', () => {
		expect(() => builtInHarnessRule('no-such-rule')).toThrow(
			'No built-in harness rule no-such-rule'
		);
	});

	it('the account-switch target is the option that continues on the new account', () => {
		const rule = builtInHarnessRule('account-switch');
		expect(rule.shape.target.test(' ❯ 3. Copy to work@example.com and continue')).toBe(true);
		expect(rule.shape.option.test('   1. Exit Claude Code')).toBe(true);
		expect(rule.shape.target.test('   1. Exit Claude Code')).toBe(false);
	});

	it('the account-switch-copy target continues, never goes back', () => {
		const rule = builtInHarnessRule('account-switch-copy');
		expect(rule.shape.heading.test('  Copy this session to work@example.com?')).toBe(true);
		expect(rule.shape.target.test('    Continue')).toBe(true);
		expect(rule.shape.option.test('  ❯ Go Back')).toBe(true);
		expect(rule.shape.target.test('  ❯ Go Back')).toBe(false);
	});

	it('the lsp-recommendation target installs and disables nothing', () => {
		const rule = builtInHarnessRule('lsp-recommendation');
		expect(rule.shape.heading.test('  LSP plugin recommendation')).toBe(true);
		expect(rule.shape.target.test('  ❯ 1. Not now')).toBe(true);
		for (const other of [
			'    2. Yes, install',
			'    3. Never for this plugin',
			'    4. Disable all LSP recommendations',
		]) {
			expect(rule.shape.option.test(other)).toBe(true);
			expect(rule.shape.target.test(other)).toBe(false);
		}
	});

	it('the resume-full-session target keeps the whole conversation and the prompt', () => {
		const rule = builtInHarnessRule('resume-full-session');
		for (const heading of [
			'  This session is 2h 40m old and 340.9k tokens.',
			'  This session is 95m old and 120k tokens.',
			'  This session is 3d 4h old and 1.2M tokens.',
			'  This session is 2 days old and 340,900 tokens.',
		]) {
			expect(rule.shape.heading.test(heading)).toBe(true);
		}
		expect(rule.shape.heading.test('⏺ This session is 2h old and 340.9k tokens.')).toBe(false);
		for (const target of [
			'    2. Resume full session as-is',
			'  ❯ 2. Resume full session as-is',
			'  ❯ 2. Resume full session as-is (uses more of your limits)',
		]) {
			expect(rule.shape.target.test(target)).toBe(true);
			expect(rule.shape.option.test(target)).toBe(true);
		}
		for (const other of [
			'  ❯ 1. Resume from summary (instant, recommended)',
			'    1. Resume from summary (recommended)',
			"    3. Don't ask again",
			'    3. Don’t ask again',
		]) {
			expect(rule.shape.option.test(other)).toBe(true);
			expect(rule.shape.target.test(other)).toBe(false);
		}
	});

	it('share no id with the published pack rules, which the publisher would refuse', () => {
		const source = JSON.parse(
			fs.readFileSync(
				path.join(__dirname, '../../../../scripts/harness-rules/rules.source.json'),
				'utf8'
			)
		) as { rules: Array<{ id: string }> };
		const builtIn = BUILT_IN_HARNESS_RULES.map((r) => r.id);
		expect(source.rules.map((r) => r.id).filter((id) => builtIn.includes(id))).toEqual([]);
	});

	it('the add-dir target is the option that adds the directory', () => {
		const rule = builtInHarnessRule('add-dir');
		expect(rule.shape.target.test(' ❯ 1. Yes, add it')).toBe(true);
		expect(rule.shape.option.test('   2. No, start without it')).toBe(true);
		expect(rule.shape.target.test('   2. No, start without it')).toBe(false);
	});
});
