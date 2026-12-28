import { describe, expect, it } from 'vitest';

import {
	CODEX_CYBER_ACCESS_OPTIONS,
	codexCyberAccessArgs,
	codexCyberAccessLabel,
	codexDaybreakPatch,
	codexDaybreakPatchForModel,
	codexListedModels,
	codexModelStatus,
	codexModelsForProgram,
	codexModelSupportsDaybreak,
	describeCodexDaybreak,
	describeCodexModelIssue,
	describeCodexModelReroute,
	describeDaybreakRefusal,
	describeHiddenCodexModels,
	extractCodexCyberAccessFromArgs,
	filterModelsForCyberProgram,
	isCodexCyberAccessProgram,
	listCodexModelDaybreakSupport,
	parseCodexConfigDefaults,
	parseCodexCyberAccessInput,
	parseCodexModelAccess,
	type CodexAccountAccess,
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
		// The shape of an account NOT enrolled in Daybreak (the banaco cache).
		{
			slug: 'gpt-6-luna',
			visibility: 'list',
			available_access_programs: {
				cyber: ['standard'],
				daybreak_availability: 'enrollment_required',
			},
		},
		// An older cache entry with no access data at all.
		{ slug: 'gpt-legacy', visibility: 'list' },
	],
};

const catalog = (): CodexModelAccess[] => parseCodexModelAccess(CACHE)!;

const access = (
	daybreakDefault = false,
	defaultModel: string | null = null
): CodexAccountAccess => ({ models: catalog(), daybreakDefault, defaultModel });

describe('program values', () => {
	it('recognizes Standard, Blue and Red', () => {
		expect(isCodexCyberAccessProgram('standard')).toBe(true);
		expect(isCodexCyberAccessProgram('daybreak_blue')).toBe(true);
		expect(isCodexCyberAccessProgram('daybreak_red')).toBe(true);
		expect(isCodexCyberAccessProgram('daybreak_green')).toBe(false);
		expect(isCodexCyberAccessProgram(undefined)).toBe(false);
	});

	it('offers the Codex default first, then Standard, Blue and Red', () => {
		expect(CODEX_CYBER_ACCESS_OPTIONS.map((o) => o.value)).toEqual([
			'',
			'standard',
			'daybreak_blue',
			'daybreak_red',
		]);
	});

	it('labels unset and unknown values as the Codex default', () => {
		expect(codexCyberAccessLabel(null)).toBe('Codex default (config.toml)');
		expect(codexCyberAccessLabel('purple')).toBe('Codex default (config.toml)');
		expect(codexCyberAccessLabel('standard')).toBe('Standard (Daybreak off)');
		expect(codexCyberAccessLabel('daybreak_red')).toBe('Daybreak Red');
	});

	it.each([
		['', null],
		['default', null],
		['none', null],
		['clear', null],
		['off', 'standard'],
		['Standard', 'standard'],
		['daybreak-blue', 'daybreak_blue'],
		['BLUE', 'daybreak_blue'],
		['red', 'daybreak_red'],
	])('reads %j as %j', (input, expected) => {
		expect(parseCodexCyberAccessInput(input)).toBe(expected);
	});

	it('rejects anything else as undefined', () => {
		expect(parseCodexCyberAccessInput('purple')).toBeUndefined();
	});

	it('builds the Codex flag for every program, Standard included, and none when unset', () => {
		expect(codexCyberAccessArgs('standard')).toEqual(['--cyber-access-program', 'standard']);
		expect(codexCyberAccessArgs('daybreak_blue')).toEqual([
			'--cyber-access-program',
			'daybreak_blue',
		]);
		expect(codexCyberAccessArgs(null)).toEqual([]);
		expect(codexCyberAccessArgs('purple')).toEqual([]);
	});
});

describe('extractCodexCyberAccessFromArgs', () => {
	it('moves a legacy flag out of custom args', () => {
		expect(extractCodexCyberAccessFromArgs('--cyber-access-program daybreak_blue')).toEqual({
			program: 'daybreak_blue',
			rest: '',
			found: true,
		});
	});

	it('accepts the --flag=value form and Standard', () => {
		expect(extractCodexCyberAccessFromArgs('--search --cyber-access-program=standard -x')).toEqual({
			program: 'standard',
			rest: '--search -x',
			found: true,
		});
	});

	it('drops the flag but reports no program for a value Codex does not accept', () => {
		expect(extractCodexCyberAccessFromArgs('--cyber-access-program purple')).toEqual({
			program: null,
			rest: '',
			found: true,
		});
	});

	it('leaves args without the flag untouched', () => {
		expect(extractCodexCyberAccessFromArgs('--search')).toEqual({
			program: null,
			rest: '--search',
			found: false,
		});
	});
});

describe('parseCodexModelAccess', () => {
	it('reads each model access list, visibility and availability', () => {
		const sol = catalog().find((m) => m.slug === 'gpt-6-sol');
		expect(sol).toEqual({
			slug: 'gpt-6-sol',
			hidden: false,
			cyberPrograms: ['standard', 'daybreak_blue'],
			daybreakAvailability: 'available',
		});
		expect(catalog().find((m) => m.slug === 'gpt-reserve')?.hidden).toBe(true);
		expect(catalog().find((m) => m.slug === 'gpt-legacy')?.cyberPrograms).toEqual([]);
	});

	it('returns null for anything that is not a model cache', () => {
		expect(parseCodexModelAccess(null)).toBeNull();
		expect(parseCodexModelAccess({ models: 'x' })).toBeNull();
	});

	it('skips entries without a slug', () => {
		expect(parseCodexModelAccess({ models: [{ visibility: 'list' }, { slug: 'a' }] })).toHaveLength(
			1
		);
	});
});

describe('parseCodexConfigDefaults', () => {
	it('reads top-level daybreak, model and effort', () => {
		expect(
			parseCodexConfigDefaults(
				'model = "gpt-6-sol"\nmodel_reasoning_effort = "high"\ndaybreak = true\n'
			)
		).toEqual({ daybreakDefault: true, defaultModel: 'gpt-6-sol', defaultEffort: 'high' });
	});

	it('ignores keys under a table, which do not apply to a plain launch', () => {
		expect(
			parseCodexConfigDefaults('[profiles.cyber]\nmodel = "gpt-6-sol"\ndaybreak = true\n')
		).toEqual({ daybreakDefault: false, defaultModel: null, defaultEffort: null });
	});

	it('treats daybreak = false and a missing key as off', () => {
		expect(parseCodexConfigDefaults('daybreak = false').daybreakDefault).toBe(false);
		expect(parseCodexConfigDefaults('').daybreakDefault).toBe(false);
	});
});

describe('codexModelStatus', () => {
	it('is unknown without a catalog or a model, and missing for an unlisted model', () => {
		expect(codexModelStatus(null, 'gpt-6-sol', 'daybreak_blue')).toBe('unknown');
		expect(codexModelStatus(catalog(), '', 'daybreak_blue')).toBe('unknown');
		expect(codexModelStatus(catalog(), 'gpt-daybreak-blue-latest', null)).toBe('missing');
	});

	it('passes a listed program and a model with no access data', () => {
		expect(codexModelStatus(catalog(), 'gpt-6-sol', 'daybreak_blue')).toBe('compatible');
		expect(codexModelStatus(catalog(), 'gpt-6.3-astra', 'standard')).toBe('compatible');
		expect(codexModelStatus(catalog(), 'gpt-legacy', 'daybreak_red')).toBe('compatible');
	});

	it('fails a Daybreak program on an unavailable_for_model model (observed HTTP 403)', () => {
		expect(codexModelStatus(catalog(), 'gpt-6.3-astra', 'daybreak_blue')).toBe('incompatible');
		expect(codexModelStatus(catalog(), 'gpt-6.3-astra', 'daybreak_red')).toBe('incompatible');
	});

	it('flags a Daybreak program the account is not enrolled for', () => {
		expect(codexModelStatus(catalog(), 'gpt-6-luna', 'daybreak_blue')).toBe('not-enrolled');
		// Available for Blue, but this account lists no Red: the server refused Red (HTTP 400).
		expect(codexModelStatus(catalog(), 'gpt-6-sol', 'daybreak_red')).toBe('not-enrolled');
	});

	it('judges unset by config.toml: daybreak = true needs a Daybreak program', () => {
		expect(codexModelStatus(catalog(), 'gpt-6-luna', null, false)).toBe('compatible');
		expect(codexModelStatus(catalog(), 'gpt-6-luna', null, true)).toBe('incompatible');
		expect(codexModelStatus(catalog(), 'gpt-6.3-astra', null, true)).toBe('incompatible');
		expect(codexModelStatus(catalog(), 'gpt-6-sol', null, true)).toBe('compatible');
	});
});

describe('model lists', () => {
	it('offers only visible models that run under the setting', () => {
		expect(codexModelsForProgram(catalog(), 'daybreak_blue')).toEqual([
			'gpt-6-sol',
			'gpt-5.6-luna',
			'gpt-legacy',
		]);
		expect(codexModelsForProgram(catalog(), null, true)).toEqual([
			'gpt-6-sol',
			'gpt-5.6-luna',
			'gpt-legacy',
		]);
	});

	it('drops only models that cannot run, keeping the selected value and unknown models', () => {
		const models = ['gpt-6.3-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-unknown'];
		expect(filterModelsForCyberProgram(models, catalog(), 'daybreak_blue')).toEqual([
			'gpt-6-sol',
			'gpt-6-luna',
			'gpt-unknown',
		]);
		expect(
			filterModelsForCyberProgram(models, catalog(), 'daybreak_blue', 'gpt-6.3-astra')
		).toEqual(models);
		expect(filterModelsForCyberProgram(models, catalog(), null, undefined, true)).toEqual([
			'gpt-6-sol',
			'gpt-unknown',
		]);
	});

	it('returns the list unchanged when nothing would be left, or without a catalog', () => {
		expect(filterModelsForCyberProgram(['gpt-6.3-astra'], catalog(), 'daybreak_red')).toEqual([
			'gpt-6.3-astra',
		]);
		expect(filterModelsForCyberProgram(['a'], null, 'daybreak_blue')).toEqual(['a']);
	});
});

describe('describeHiddenCodexModels', () => {
	const listed = () => codexListedModels(catalog());

	it('names config.toml when daybreak = true hides models on an unset agent', () => {
		expect(describeHiddenCodexModels(listed(), catalog(), null, undefined, true)).toEqual({
			models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna'],
			note:
				"3 models hidden because Daybreak is on (daybreak = true in this agent's config.toml): " +
				'gpt-6.3-astra, gpt-6.2-sol, gpt-6-luna. Set Cyber Access to Standard to use them.',
		});
	});

	it("names the agent's own setting, whatever config.toml says", () => {
		for (const daybreakDefault of [false, true]) {
			const hidden = describeHiddenCodexModels(
				listed(),
				catalog(),
				'daybreak_blue',
				undefined,
				daybreakDefault
			);
			expect(hidden?.models).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol']);
			expect(hidden?.note).toContain("this agent's Cyber Access is Daybreak Blue");
			expect(hidden?.note).not.toContain('config.toml');
		}
	});

	it('uses the singular for one model and leaves out the selected one', () => {
		const hidden = describeHiddenCodexModels(listed(), catalog(), 'daybreak_blue', 'gpt-6.3-astra');
		expect(hidden?.models).toEqual(['gpt-6.2-sol']);
		expect(hidden?.note).toMatch(/^1 model hidden .* to use it\.$/);
	});

	it('does not send the user to Standard when Standard is what hides the model', () => {
		const models: CodexModelAccess[] = [
			{ slug: 'blue-only', hidden: false, cyberPrograms: ['daybreak_blue'] },
			{ slug: 'plain', hidden: false, cyberPrograms: ['standard'] },
		];
		const hidden = describeHiddenCodexModels(['blue-only', 'plain'], models, 'standard');
		expect(hidden?.models).toEqual(['blue-only']);
		expect(hidden?.note).toContain('Cyber Access is Standard');
		expect(hidden?.note).toContain('Change Cyber Access to use it.');
	});

	it('does not count a model Codex itself hides', () => {
		const models = catalog().map((m) => (m.slug === 'gpt-6.2-sol' ? { ...m, hidden: true } : m));
		const hidden = describeHiddenCodexModels(
			catalog().map((m) => m.slug),
			models,
			'daybreak_blue'
		);
		expect(hidden?.models).toEqual(['gpt-6.3-astra']);
	});

	it('is null when the filter drops nothing', () => {
		expect(describeHiddenCodexModels(listed(), catalog(), null)).toBeNull();
		expect(describeHiddenCodexModels(listed(), catalog(), 'standard', undefined, true)).toBeNull();
		expect(describeHiddenCodexModels(listed(), null, 'daybreak_blue')).toBeNull();
		// The filter returns the whole list when nothing would be left.
		expect(describeHiddenCodexModels(['gpt-6.3-astra'], catalog(), 'daybreak_blue')).toBeNull();
	});
});

describe('describeCodexModelIssue', () => {
	it('warns about a model missing from the account list (retired alias)', () => {
		expect(describeCodexModelIssue(access(), 'gpt-daybreak-blue-latest', 'daybreak_blue')).toMatch(
			/not in this account's Codex model list\. It may be retired/
		);
	});

	it('names the 403 and the way out for an explicit program the model refuses', () => {
		const msg = describeCodexModelIssue(access(), 'gpt-6.3-astra', 'daybreak_blue');
		expect(msg).toMatch(/does not support Daybreak Blue/);
		expect(msg).toMatch(/HTTP 403/);
		expect(msg).toMatch(/Set Cyber Access to Standard/);
		expect(msg).toMatch(/gpt-6-sol, gpt-5\.6-luna/);
	});

	it('names config.toml when daybreak = true makes Codex refuse the model', () => {
		const msg = describeCodexModelIssue(access(true), 'gpt-6-luna', null);
		expect(msg).toMatch(/daybreak = true/);
		expect(msg).toMatch(/Daybreak is unavailable for model gpt-6-luna/);
		expect(msg).toMatch(/Set Cyber Access to Standard/);
	});

	it('warns softly when the account is not enrolled', () => {
		const msg = describeCodexModelIssue(access(), 'gpt-6-luna', 'daybreak_blue');
		expect(msg).toMatch(/not enrolled in Daybreak Blue/);
		expect(msg).toMatch(/chatgpt\.com\/admin\/status-and-access/);
	});

	it("judges an unpinned agent on config.toml's model", () => {
		expect(describeCodexModelIssue(access(true, 'gpt-6-luna'), '', null)).toMatch(
			/config\.toml's default model gpt-6-luna/
		);
		expect(describeCodexModelIssue(access(true, 'gpt-6-sol'), '', null)).toBeNull();
	});

	it('is silent for Standard, a compatible model, or no data', () => {
		expect(describeCodexModelIssue(access(true), 'gpt-6-luna', 'standard')).toBeNull();
		expect(describeCodexModelIssue(access(), 'gpt-6-sol', 'daybreak_blue')).toBeNull();
		expect(describeCodexModelIssue(null, 'gpt-6-sol', 'daybreak_blue')).toBeNull();
		expect(
			describeCodexModelIssue(
				{ models: null, daybreakDefault: true, defaultModel: null, defaultEffort: null },
				'x',
				null
			)
		).toBeNull();
	});
});

describe('describeCodexModelReroute', () => {
	it('words the exec form and the app-server camelCase reason', () => {
		expect(
			describeCodexModelReroute('model rerouted: gpt-6-sol -> gpt-6-luna (HighRiskCyberActivity)')
		).toBe(
			'Codex switched this turn from gpt-6-sol to gpt-6-luna because the request was flagged as high-risk cyber activity.'
		);
		expect(describeCodexModelReroute('model rerouted: a -> b (trustedAccessForCyber)')).toMatch(
			/Trusted Access for Cyber/
		);
	});

	it('ignores any other text', () => {
		expect(describeCodexModelReroute('`reasoning` is ignored.')).toBeNull();
	});
});

describe('the Daybreak switch', () => {
	const control = (
		settings: Parameters<typeof describeCodexDaybreak>[1] = {},
		daybreakDefault = true,
		defaultModel: string | null = 'gpt-6-sol'
	) => describeCodexDaybreak(access(daybreakDefault, defaultModel), settings)!;

	it('reads On from the effective program, then from config.toml', () => {
		expect(control().on).toBe(true);
		expect(control({ program: 'standard' }).on).toBe(false);
		expect(control({}, false).on).toBe(false);
		expect(control({ program: 'daybreak_blue' }, false).on).toBe(true);
	});

	it('lists every model the account offers, whatever the switch says', () => {
		const listed = codexListedModels(catalog());
		expect(control().models).toEqual(listed);
		expect(control({ program: 'standard' }).models).toEqual(listed);
		expect(listed).toContain('gpt-6.3-astra');
	});

	it('marks the models that support Daybreak, with the switch on or off', () => {
		for (const program of [null, 'standard', 'daybreak_blue'] as const) {
			expect(codexModelSupportsDaybreak(control({ program }), 'gpt-6-sol')).toBe(true);
			expect(codexModelSupportsDaybreak(control({ program }), 'gpt-6.3-astra')).toBe(false);
		}
		expect(codexModelSupportsDaybreak(control(), 'gpt-unknown')).toBeUndefined();
	});

	it('judges the default row on the inherited model, then config.toml', () => {
		expect(codexModelSupportsDaybreak(control(), '')).toBe(true);
		expect(codexModelSupportsDaybreak(control({ inheritedModel: 'gpt-6.3-astra' }), '')).toBe(
			false
		);
	});

	it('writes Standard for Off, and clears the override for On when the agent asks for Daybreak', () => {
		expect(codexDaybreakPatch(control(), false)).toEqual({ cyberAccessProgram: 'standard' });
		expect(codexDaybreakPatch(control(), true)).toEqual({ cyberAccessProgram: undefined });
		expect(codexDaybreakPatch(control({ agentProgram: 'daybreak_blue' }, false), true)).toEqual({
			cyberAccessProgram: undefined,
		});
	});

	it('writes Daybreak Blue for On when the agent does not ask for Daybreak', () => {
		const blue = { cyberAccessProgram: 'daybreak_blue' };
		expect(codexDaybreakPatch(control({}, false), true)).toEqual(blue);
		// The agent turned it off over a config.toml that turns it on.
		expect(
			codexDaybreakPatch(control({ program: 'standard', agentProgram: 'standard' }), true)
		).toEqual(blue);
	});

	it('turns Daybreak off for a model without it, and never on', () => {
		expect(codexDaybreakPatchForModel(control(), 'gpt-6.3-astra')).toEqual({
			cyberAccessProgram: 'standard',
		});
		expect(codexDaybreakPatchForModel(control(), 'gpt-6-sol')).toBeNull();
		expect(codexDaybreakPatchForModel(control(), 'gpt-unknown')).toBeNull();
		expect(codexDaybreakPatchForModel(control({ program: 'standard' }), 'gpt-6-sol')).toBeNull();
		expect(codexDaybreakPatchForModel(null, 'gpt-6.3-astra')).toBeNull();
	});

	it('refuses On for a model without Daybreak and names the ones that work', () => {
		const off = control({ program: 'standard' });
		const refusal = describeDaybreakRefusal(off, 'gpt-6.3-astra');
		expect(refusal).toContain('gpt-6.3-astra does not support Daybreak');
		expect(refusal).toContain('gpt-6-sol');
		expect(refusal).not.toContain('gpt-6.2-sol');
		expect(refusal).not.toContain('gpt-reserve');
		expect(describeDaybreakRefusal(off, 'gpt-6-sol')).toBeNull();
		expect(describeDaybreakRefusal(control({}, false, null), '')).toContain('No model is set');
	});

	it('does not call a Blue-only model compatible for an agent on Daybreak Red', () => {
		const red = control({ program: 'daybreak_red', agentProgram: 'daybreak_red' });
		expect(red.on).toBe(true);
		expect(codexModelSupportsDaybreak(red, 'gpt-6-sol')).toBe(false);
	});

	it('is absent without a models cache or without a Daybreak model', () => {
		expect(describeCodexDaybreak(null, {})).toBeNull();
		expect(
			describeCodexDaybreak(
				{ models: null, daybreakDefault: true, defaultModel: null, defaultEffort: null },
				{}
			)
		).toBeNull();
		const plain = catalog().filter((m) => m.slug === 'gpt-6.3-astra');
		expect(
			describeCodexDaybreak(
				{ models: plain, daybreakDefault: true, defaultModel: null, defaultEffort: null },
				{}
			)
		).toBeNull();
	});
});

describe('listCodexModelDaybreakSupport', () => {
	it('reports each listed model with its programs', () => {
		const list = listCodexModelDaybreakSupport(access())!;
		expect(list.map((m) => m.model)).toEqual(codexListedModels(catalog()));
		expect(list).toContainEqual({
			model: 'gpt-6.3-astra',
			daybreak: false,
			programs: ['standard'],
		});
		expect(list).toContainEqual({
			model: 'gpt-6-sol',
			daybreak: true,
			programs: ['standard', 'daybreak_blue'],
		});
	});

	it('is null without a cache', () => {
		expect(listCodexModelDaybreakSupport(null)).toBeNull();
	});
});
