import { describe, expect, it } from 'vitest';

import {
	CODEX_CYBER_ACCESS_OPTIONS,
	codexCyberAccessArgs,
	codexCyberAccessLabel,
	codexModelStatus,
	codexModelsForProgram,
	describeCodexModelIssue,
	extractCodexCyberAccessFromArgs,
	filterModelsForCyberProgram,
	isCodexCyberAccessProgram,
	parseCodexCyberAccessInput,
	parseCodexModelAccess,
	type CodexModelAccess,
} from '../../shared/codexCyberAccess';

/**
 * A trimmed copy of a real `models_cache.json` (codex-cli 0.177.4, 2026-12-15):
 * Daybreak Blue on the 6 and 5.6 lines and the hidden reserve model, not on
 * the 6.x astra/sol line. No model on this account accepts Daybreak Red.
 */
const CACHE = {
	fetched_at: '2026-12-15T10:00:00Z',
	models: [
		{
			slug: 'gpt-6.3-astra',
			visibility: 'list',
			available_access_programs: {
				cyber: ['standard'],
				daybreak_availability: 'unavailable_for_model',
			},
		},
		{
			slug: 'gpt-6.2-sol',
			visibility: 'list',
			available_access_programs: {
				cyber: ['standard'],
				daybreak_availability: 'unavailable_for_model',
			},
		},
		{
			slug: 'gpt-reserve',
			visibility: 'hide',
			available_access_programs: {
				cyber: ['standard', 'daybreak_blue'],
				daybreak_availability: 'available',
			},
		},
		{
			slug: 'gpt-6-sol',
			visibility: 'list',
			available_access_programs: {
				cyber: ['standard', 'daybreak_blue'],
				daybreak_availability: 'available',
			},
		},
		{
			slug: 'gpt-5.6-luna',
			visibility: 'list',
			available_access_programs: {
				cyber: ['standard', 'daybreak_blue'],
				daybreak_availability: 'available',
			},
		},
		// An older cache entry with no access data at all.
		{ slug: 'gpt-legacy', visibility: 'list' },
	],
};

const catalog = (): CodexModelAccess[] => parseCodexModelAccess(CACHE)!;

describe('program values', () => {
	it('recognizes only the programs Maestro offers', () => {
		expect(isCodexCyberAccessProgram('daybreak_blue')).toBe(true);
		expect(isCodexCyberAccessProgram('daybreak_red')).toBe(true);
		expect(isCodexCyberAccessProgram('standard')).toBe(false);
		expect(isCodexCyberAccessProgram('')).toBe(false);
		expect(isCodexCyberAccessProgram(undefined)).toBe(false);
	});

	it('offers Off first, then Blue and Red', () => {
		expect(CODEX_CYBER_ACCESS_OPTIONS.map((o) => o.label)).toEqual([
			'Off',
			'Daybreak Blue',
			'Daybreak Red',
		]);
		expect(CODEX_CYBER_ACCESS_OPTIONS[0].value).toBe('');
	});

	it('labels unset and unknown values as Off', () => {
		expect(codexCyberAccessLabel('daybreak_blue')).toBe('Daybreak Blue');
		expect(codexCyberAccessLabel(undefined)).toBe('Off');
		expect(codexCyberAccessLabel(null)).toBe('Off');
		expect(codexCyberAccessLabel('bogus')).toBe('Off');
	});

	it.each([
		['daybreak_blue', 'daybreak_blue'],
		['Daybreak-Blue', 'daybreak_blue'],
		['blue', 'daybreak_blue'],
		['daybreak_red', 'daybreak_red'],
		['red', 'daybreak_red'],
		['off', null],
		['none', null],
		['standard', null],
		['', null],
	])('parses CLI input %j', (input, expected) => {
		expect(parseCodexCyberAccessInput(input)).toBe(expected);
	});

	it('rejects anything else as undefined', () => {
		expect(parseCodexCyberAccessInput('daybreak_green')).toBeUndefined();
		expect(parseCodexCyberAccessInput('yes')).toBeUndefined();
	});

	it('builds the Codex flag only for a real program', () => {
		expect(codexCyberAccessArgs('daybreak_red')).toEqual([
			'--cyber-access-program',
			'daybreak_red',
		]);
		expect(codexCyberAccessArgs(undefined)).toEqual([]);
		expect(codexCyberAccessArgs('standard')).toEqual([]);
	});
});

describe('extractCodexCyberAccessFromArgs', () => {
	it('moves a legacy flag out of custom args', () => {
		expect(
			extractCodexCyberAccessFromArgs('--foo 1 --cyber-access-program daybreak_blue --bar')
		).toEqual({ program: 'daybreak_blue', rest: '--foo 1 --bar', found: true });
	});

	it('accepts the --flag=value form', () => {
		expect(extractCodexCyberAccessFromArgs('--cyber-access-program=daybreak_red')).toEqual({
			program: 'daybreak_red',
			rest: '',
			found: true,
		});
	});

	it('drops the flag but reports no program for a value Maestro does not offer', () => {
		expect(extractCodexCyberAccessFromArgs('--cyber-access-program standard -x')).toEqual({
			program: null,
			rest: '-x',
			found: true,
		});
	});

	it('leaves args without the flag untouched', () => {
		expect(extractCodexCyberAccessFromArgs('--foo bar')).toEqual({
			program: null,
			rest: '--foo bar',
			found: false,
		});
	});
});

describe('parseCodexModelAccess', () => {
	it('reads each model access list, visibility and availability', () => {
		const models = catalog();
		expect(models.find((m) => m.slug === 'gpt-reserve')).toEqual({
			slug: 'gpt-reserve',
			hidden: true,
			cyberPrograms: ['standard', 'daybreak_blue'],
			daybreakAvailability: 'available',
		});
		expect(models.find((m) => m.slug === 'gpt-legacy')).toEqual({
			slug: 'gpt-legacy',
			hidden: false,
			cyberPrograms: [],
		});
	});

	it('returns null for anything that is not a model cache', () => {
		expect(parseCodexModelAccess(null)).toBeNull();
		expect(parseCodexModelAccess({})).toBeNull();
		expect(parseCodexModelAccess({ models: 'nope' })).toBeNull();
	});

	it('skips entries without a slug', () => {
		expect(parseCodexModelAccess({ models: [{}, { slug: '' }, { slug: 'a' }] })).toHaveLength(1);
	});
});

describe('model compatibility', () => {
	it('classifies listed, missing and unknown models', () => {
		const models = catalog();
		expect(codexModelStatus(models, 'gpt-6-sol', 'daybreak_blue')).toBe('compatible');
		expect(codexModelStatus(models, 'gpt-6.3-astra', 'daybreak_blue')).toBe('incompatible');
		expect(codexModelStatus(models, 'gpt-6-sol', 'daybreak_red')).toBe('incompatible');
		expect(codexModelStatus(models, 'gpt-daybreak-blue-latest', 'daybreak_blue')).toBe('missing');
		expect(codexModelStatus(models, 'gpt-6.3-astra', null)).toBe('compatible');
		expect(codexModelStatus(null, 'gpt-6-sol', 'daybreak_blue')).toBe('unknown');
		expect(codexModelStatus(models, '', 'daybreak_blue')).toBe('unknown');
	});

	it('offers only visible models that accept the program', () => {
		expect(codexModelsForProgram(catalog(), 'daybreak_blue')).toEqual([
			'gpt-6-sol',
			'gpt-5.6-luna',
		]);
		expect(codexModelsForProgram(catalog(), 'daybreak_red')).toEqual([]);
	});

	it('filters a picker list, keeping the selected value', () => {
		const list = ['gpt-6.3-astra', 'gpt-6-sol', 'gpt-5.6-luna'];
		expect(filterModelsForCyberProgram(list, catalog(), 'daybreak_blue')).toEqual([
			'gpt-6-sol',
			'gpt-5.6-luna',
		]);
		expect(filterModelsForCyberProgram(list, catalog(), 'daybreak_blue', 'gpt-6.3-astra')).toEqual(
			list
		);
	});

	it('leaves a picker list alone without a program or a catalog', () => {
		const list = ['gpt-6.3-astra', 'gpt-6-sol'];
		expect(filterModelsForCyberProgram(list, catalog(), null)).toEqual(list);
		expect(filterModelsForCyberProgram(list, null, 'daybreak_blue')).toEqual(list);
	});
});

describe('describeCodexModelIssue', () => {
	it('warns about a model missing from the account list (retired alias), with or without Daybreak', () => {
		for (const program of [null, 'daybreak_blue'] as const) {
			expect(describeCodexModelIssue(catalog(), 'gpt-daybreak-blue-latest', program)).toMatch(
				/not in this account's Codex model list/
			);
		}
	});

	it('warns about an incompatible model and names the ones that work', () => {
		const warning = describeCodexModelIssue(catalog(), 'gpt-6.3-astra', 'daybreak_blue');
		expect(warning).toMatch(/does not support Daybreak Blue/);
		expect(warning).toMatch(/gpt-6-sol, gpt-5.6-luna/);
		expect(warning).not.toMatch(/gpt-reserve/);
	});

	it('says when no model on the account accepts the program', () => {
		expect(describeCodexModelIssue(catalog(), 'gpt-6-sol', 'daybreak_red')).toMatch(
			/No model on this account supports Daybreak Red/
		);
	});

	it('warns when Daybreak is on but no model is pinned', () => {
		expect(describeCodexModelIssue(catalog(), '', 'daybreak_blue')).toMatch(/No model is pinned/);
	});

	it('stays quiet for a compatible model, no program, or no catalog', () => {
		expect(describeCodexModelIssue(catalog(), 'gpt-6-sol', 'daybreak_blue')).toBeNull();
		expect(describeCodexModelIssue(catalog(), 'gpt-6.3-astra', null)).toBeNull();
		expect(describeCodexModelIssue(catalog(), '', null)).toBeNull();
		expect(describeCodexModelIssue(null, 'gpt-daybreak-blue-latest', 'daybreak_blue')).toBeNull();
	});
});
