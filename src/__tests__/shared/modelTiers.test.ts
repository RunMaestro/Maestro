/**
 * The tier/effort vocabulary is a contract between Auto Run documents and every
 * provider. A playbook written against `tier="high"` must keep meaning the same
 * thing, so these tests pin the mapping rather than merely exercising it.
 */

import { afterEach, describe, it, expect } from 'vitest';
import { noteEffortRejection, resetEffortRejections } from '../../shared/effortRejection';
import {
	TIER_LEVELS,
	asTierLevel,
	cheapResumeLadderEffort,
	cheapResumeTurnSettings,
	cheapTurnSettings,
	helperTurnChatModel,
	isLadderEffortValue,
	rejectedEffortForLevel,
	resolveEffortLevel,
	resolveTierModel,
	supportsEffortSelection,
	supportsTierSelection,
	tierNeedsOfferedModels,
	unofferedTierModel,
} from '../../shared/modelTiers';

describe('tier vocabulary', () => {
	it('is exactly low, medium, high', () => {
		expect(TIER_LEVELS).toEqual(['low', 'medium', 'high']);
	});

	it('narrows only real levels', () => {
		expect(asTierLevel('high')).toBe('high');
		expect(asTierLevel('max')).toBeUndefined();
		expect(asTierLevel('')).toBeUndefined();
		expect(asTierLevel(undefined)).toBeUndefined();
		expect(asTierLevel(2)).toBeUndefined();
	});
});

describe('effort ladders', () => {
	it('maps Maestro levels to ladder POSITIONS, not to same-named strings', () => {
		// Claude's ladder is low, medium, high, xhigh, max. "high" means the
		// ceiling of that ladder, so it resolves to `max`, and "medium" means the
		// middle rung, which is Claude's `high`. Identity mapping here would mean
		// a document asking for the most effort silently got the middle.
		expect(resolveEffortLevel('claude-code', 'low')).toBe('low');
		expect(resolveEffortLevel('claude-code', 'medium')).toBe('high');
		expect(resolveEffortLevel('claude-code', 'high')).toBe('max');
	});

	it("uses codex's real floor, which is low: no current model accepts minimal", () => {
		// `minimal` used to sit below `low`. Every model in Codex's catalogue
		// now rejects it with a 400 ("'minimal' is not supported with the
		// 'gpt-6-astra' model"), which killed every cheap turn with no output.
		expect(resolveEffortLevel('codex', 'low')).toBe('low');
		expect(resolveEffortLevel('codex', 'medium')).toBe('medium');
		expect(resolveEffortLevel('codex', 'high')).toBe('xhigh');
	});

	it('is the identity only where the provider ladder is exactly three rungs', () => {
		expect(resolveEffortLevel('factory-droid', 'low')).toBe('low');
		expect(resolveEffortLevel('factory-droid', 'medium')).toBe('medium');
		expect(resolveEffortLevel('factory-droid', 'high')).toBe('high');
	});

	it('reports no effort for a provider that has no effort knob', () => {
		// OpenCode exposes no effort/reasoning option at all, so an effort hint has
		// nothing to write. Undefined (inherit + warn), never a guessed value.
		expect(resolveEffortLevel('opencode', 'high')).toBeUndefined();
		expect(supportsEffortSelection('opencode')).toBe(false);
		expect(supportsEffortSelection('claude-code')).toBe(true);
	});
});

describe('model tiers', () => {
	it('uses Claude permanent aliases so a playbook does not rot', () => {
		expect(resolveTierModel('claude-code', 'low')).toBe('haiku');
		expect(resolveTierModel('claude-code', 'medium')).toBe('sonnet');
		expect(resolveTierModel('claude-code', 'high')).toBe('opus');
	});

	it('leaves discovery-driven providers unmapped rather than guessing', () => {
		// Codex/Copilot IDs churn per release and OpenCode runs whatever the user
		// configured. A shipped guess would rot into naming a model they cannot
		// run, so these resolve to the agent default and the caller warns.
		expect(resolveTierModel('codex', 'high')).toBeUndefined();
		expect(resolveTierModel('copilot-cli', 'high')).toBeUndefined();
		expect(resolveTierModel('opencode', 'high')).toBeUndefined();
		expect(supportsTierSelection('opencode')).toBe(false);
		expect(supportsTierSelection('claude-code')).toBe(true);
	});
});

describe('Grok effort candidates and refusal memory', () => {
	afterEach(() => resetEffortRejections());

	it.each([
		{ level: 'low', value: 'minimal' },
		{ level: 'medium', value: 'medium' },
		{ level: 'high', value: 'max' },
	] as const)('keeps $level at $value across model menu changes', ({ level, value }) => {
		const menu = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
		expect(resolveEffortLevel('grok', level, menu)).toBe(value);
		expect(resolveEffortLevel('grok', level, [...menu].reverse())).toBe(value);
		expect(resolveEffortLevel('grok', level, ['future-rung', ...menu])).toBe(value);
		// Another model's narrower menu must not turn the hint into a nearby rung.
		expect(
			resolveEffortLevel(
				'grok',
				level,
				menu.filter((rung) => rung !== value)
			)
		).toBeUndefined();
		expect(resolveEffortLevel('grok', level, [value])).toBe(value);
		expect(resolveEffortLevel('grok', level)).toBeUndefined();
		expect(resolveTierModel('grok', level)).toBeUndefined();
		expect(supportsTierSelection('grok')).toBe(false);
		expect(supportsEffortSelection('grok')).toBe(true);
	});

	it.each([
		{ name: 'empty', menu: [], expected: [undefined, undefined, undefined] },
		{
			name: 'legacy',
			menu: ['xhigh', 'high', 'medium', 'low'],
			expected: [undefined, 'medium', undefined],
		},
		{
			name: 'selector IDs',
			menu: ['fast-choice', 'balanced-choice', 'deep-choice'],
			expected: [undefined, undefined, undefined],
		},
		{
			name: 'uppercase IDs',
			menu: ['MINIMAL', 'MEDIUM', 'MAX'],
			expected: [undefined, undefined, undefined],
		},
		{ name: 'none only', menu: ['none'], expected: [undefined, undefined, undefined] },
	])('does not infer wire values from a $name menu', ({ menu, expected }) => {
		expect(TIER_LEVELS.map((level) => resolveEffortLevel('grok', level, menu))).toEqual(expected);
	});

	it.each([
		{ level: 'low', value: 'minimal', remaining: [undefined, 'medium', 'max'] },
		{ level: 'medium', value: 'medium', remaining: ['minimal', undefined, 'max'] },
		{ level: 'high', value: 'max', remaining: ['minimal', 'medium', undefined] },
	] as const)(
		'reports a refused $level candidate without replacing it',
		({ level, value, remaining }) => {
			const menu = ['minimal', 'medium', 'max'];
			const rejection = {
				value: value.toUpperCase(),
				model: 'synthetic-refusing-model',
				supported: ['fast-choice', 'deep-choice'],
			};
			noteEffortRejection('grok', rejection);
			expect(rejectedEffortForLevel('grok', level)).toEqual(rejection);
			expect(TIER_LEVELS.map((rung) => resolveEffortLevel('grok', rung, menu))).toEqual(remaining);
			// Remembered refusal is provider-wide; a fresh menu cannot re-enable it.
			expect(resolveEffortLevel('grok', level, [value])).toBeUndefined();
			expect(isLadderEffortValue('grok', value)).toBe(true);
			expect(supportsEffortSelection('grok')).toBe(true);
			expect(resolveEffortLevel('claude-code', 'high')).toBe('max');
			expect(resolveEffortLevel('codex', 'medium')).toBe('medium');
			resetEffortRejections();
			expect(rejectedEffortForLevel('grok', level)).toBeUndefined();
			expect(resolveEffortLevel('grok', level, menu)).toBe(value);
		}
	);

	it.each([
		{ value: 'none', candidate: false },
		{ value: 'minimal', candidate: true },
		{ value: 'low', candidate: false },
		{ value: 'medium', candidate: true },
		{ value: 'high', candidate: false },
		{ value: 'xhigh', candidate: false },
		{ value: 'max', candidate: true },
		{ value: 'deep-choice', candidate: false },
	])('identifies whether $value belongs to the hint candidate set', ({ value, candidate }) => {
		expect(isLadderEffortValue('grok', value)).toBe(candidate);
		if (!candidate) {
			noteEffortRejection('grok', { value, supported: [] });
			const menu = ['minimal', 'medium', 'max'];
			expect(TIER_LEVELS.map((level) => resolveEffortLevel('grok', level, menu))).toEqual(menu);
			expect(TIER_LEVELS.map((level) => rejectedEffortForLevel('grok', level))).toEqual([
				undefined,
				undefined,
				undefined,
			]);
		}
	});
});

describe('cheap synopsis turn', () => {
	it('pins to the bottom of both ladders', () => {
		expect(cheapTurnSettings('claude-code')).toEqual({ model: 'haiku', effort: 'low' });
		expect(cheapTurnSettings('codex')).toEqual({ model: undefined, effort: 'low' });
	});

	it('yields all-undefined for a provider with neither axis mapped', () => {
		// Callers fall back to the agent's own config, so a synopsis still runs.
		expect(cheapTurnSettings('opencode')).toEqual({ model: undefined, effort: undefined });
	});
});

describe('cheap synopsis turn resumed on its session', () => {
	it('drops to the bottom of both ladders when the window does not shrink', () => {
		expect(cheapResumeTurnSettings('claude-code', { model: 'opus', effort: 'max' })).toEqual({
			model: 'haiku',
			effort: 'low',
		});
	});

	it('keeps the session model when the cheap one has a smaller context window', () => {
		// Resuming replays the transcript: what fit a 1M window cannot fit 200k.
		// Effort still drops, since that costs nothing to read.
		expect(cheapResumeTurnSettings('claude-code', { model: 'opus[1m]', effort: 'max' })).toEqual({
			model: 'opus[1m]',
			effort: 'low',
		});
	});

	it('inherits the session values on a provider with no cheap tier', () => {
		expect(cheapResumeTurnSettings('codex', { model: 'gpt-5-codex', effort: 'high' })).toEqual({
			model: 'gpt-5-codex',
			effort: 'low',
		});
		expect(cheapResumeTurnSettings('opencode', { model: 'm', effort: 'e' })).toEqual({
			model: 'm',
			effort: 'e',
		});
	});

	it('keeps the session model on Codex, whose resume writes into the tab thread', () => {
		// A Codex synopsis is not a leaf: a cheap model would append model-switch
		// instructions to the tab's own thread. This must hold even if Codex ever
		// gains a cheap tier row, so only effort drops.
		expect(cheapResumeTurnSettings('codex', { model: 'gpt-6.1-sol', effort: 'high' })).toEqual({
			model: 'gpt-6.1-sol',
			effort: 'low',
		});
		expect(cheapResumeTurnSettings('codex')).toEqual({ model: undefined, effort: 'low' });
	});

	it('keeps the session model on Antigravity, whose --conversation resume shares the tab thread', () => {
		// Antigravity has a cheap tier (Hydrogen), but a synopsis must not switch
		// the user's own conversation onto it; only effort drops.
		expect(
			cheapResumeTurnSettings('antigravity', { model: 'gemini-4-carbon', effort: 'high' })
		).toEqual({ model: 'gemini-4-carbon', effort: 'low' });
		expect(cheapResumeTurnSettings('antigravity')).toEqual({ model: undefined, effort: 'low' });
	});

	it('checks the resumed model, not the cheap tier, for an Antigravity refusal', () => {
		try {
			// Hydrogen refusing low must not stop a Carbon synopsis from dropping to low.
			noteEffortRejection('antigravity', {
				value: 'low',
				model: 'gemini-4-hydrogen',
				supported: ['high'],
			});
			expect(
				cheapResumeTurnSettings('antigravity', { model: 'gemini-4-carbon', effort: 'high' })
			).toEqual({ model: 'gemini-4-carbon', effort: 'low' });
			// The session's own model refusing low keeps its configured effort.
			noteEffortRejection('antigravity', {
				value: 'low',
				model: 'gemini-4-carbon',
				supported: ['high'],
			});
			expect(
				cheapResumeTurnSettings('antigravity', { model: 'gemini-4-carbon', effort: 'high' })
			).toEqual({ model: 'gemini-4-carbon', effort: 'high' });
		} finally {
			resetEffortRejections();
		}
	});

	it('works with nothing configured on the session', () => {
		expect(cheapResumeTurnSettings('claude-code')).toEqual({ model: 'haiku', effort: 'low' });
		expect(cheapResumeTurnSettings('opencode')).toEqual({ model: undefined, effort: undefined });
	});

	it('resolves cheapResumeLadderEffort against the session model for shared-thread providers', () => {
		try {
			expect(
				cheapResumeLadderEffort('antigravity', { model: 'gpt-oss-120b', effort: 'medium' })
			).toBe('low');
			expect(cheapResumeLadderEffort('claude-code', { model: 'opus', effort: 'max' })).toBe('low');

			noteEffortRejection('antigravity', {
				value: 'low',
				model: 'gpt-oss-120b',
				supported: ['medium'],
			});

			expect(
				cheapResumeLadderEffort('antigravity', { model: 'gpt-oss-120b', effort: 'medium' })
			).toBeUndefined();
			expect(cheapTurnSettings('antigravity').effort).toBe('low');
			expect(cheapResumeLadderEffort('claude-code', { model: 'opus', effort: 'max' })).toBe('low');
		} finally {
			resetEffortRejections();
		}
	});
});

describe('Grok cheap turns require advertised wire-value evidence', () => {
	it.each([
		{ name: 'absent', menu: undefined, floor: undefined },
		{ name: 'empty', menu: [], floor: undefined },
		{ name: 'legacy without minimal', menu: ['low', 'medium', 'high'], floor: undefined },
		{ name: 'selector IDs only', menu: ['fast-choice', 'deep-choice'], floor: undefined },
		{ name: 'none only', menu: ['none'], floor: undefined },
		{ name: 'ordered', menu: ['minimal', 'medium', 'max'], floor: 'minimal' },
		{ name: 'reordered', menu: ['max', 'minimal', 'medium'], floor: 'minimal' },
		{
			name: 'extended',
			menu: ['none', 'ultra', 'max', 'high', 'medium', 'low', 'minimal'],
			floor: 'minimal',
		},
	])('uses only the exact floor with a $name menu', ({ menu, floor }) => {
		expect(cheapTurnSettings('grok', menu)).toEqual({ model: undefined, effort: floor });
		const current = { model: 'synthetic-grok-model', effort: 'high' };
		expect(cheapResumeTurnSettings('grok', current, menu)).toEqual({
			model: 'synthetic-grok-model',
			effort: floor ?? 'high',
		});
		expect(current).toEqual({ model: 'synthetic-grok-model', effort: 'high' });
	});

	it('keeps unspecified resume settings unspecified when the floor is unavailable', () => {
		expect(cheapResumeTurnSettings('grok')).toEqual({ model: undefined, effort: undefined });
		expect(cheapResumeTurnSettings('grok', {}, ['low', 'max'])).toEqual({
			model: undefined,
			effort: undefined,
		});
	});

	describe('remembered floor refusal', () => {
		afterEach(() => {
			resetEffortRejections();
		});

		it('withholds a refused floor despite a new advertised menu, preserving explicit values', () => {
			const menu = ['minimal', 'medium', 'max'];
			expect(cheapTurnSettings('grok', menu).effort).toBe('minimal');
			noteEffortRejection('grok', {
				value: 'MINIMAL',
				model: 'synthetic-grok-model',
				supported: ['medium', 'max'],
			});
			expect(cheapTurnSettings('grok', menu)).toEqual({
				model: undefined,
				effort: undefined,
			});
			// A hint cannot rewrite the configured effort, including the refused value.
			for (const effort of ['high', 'MINIMAL']) {
				expect(
					cheapResumeTurnSettings('grok', { model: 'another-grok-model', effort }, menu)
				).toEqual({ model: 'another-grok-model', effort });
			}
			expect(resolveEffortLevel('grok', 'medium', menu)).toBe('medium');
			expect(cheapTurnSettings('codex', menu)).toEqual({ model: undefined, effort: 'low' });
		});
	});
});

describe('optional effort menus leave ordinary cheap turns unchanged', () => {
	it.each([
		{ provider: 'claude-code', model: 'haiku', effort: 'low' },
		{ provider: 'codex', model: undefined, effort: 'low' },
		{ provider: 'factory-droid', model: 'claude-haiku-4-5-20251001', effort: 'low' },
		{ provider: 'opencode', model: undefined, effort: undefined },
	] as const)(
		'preserves $provider defaults with unrelated menus',
		({ provider, model, effort }) => {
			for (const menu of [[], ['none', 'minimal', 'max']]) {
				expect(cheapTurnSettings(provider, menu)).toEqual({ model, effort });
				expect(
					cheapResumeTurnSettings(
						provider,
						{ model: 'configured-model', effort: 'configured-effort' },
						menu
					)
				).toEqual({
					model: model ?? 'configured-model',
					effort: effort ?? 'configured-effort',
				});
			}
		}
	);

	it('preserves the larger resumed context window even when an empty menu is passed', () => {
		expect(
			cheapResumeTurnSettings('claude-code', { model: 'opus[1m]', effort: 'max' }, [])
		).toEqual({ model: 'opus[1m]', effort: 'low' });
	});
});

describe('a ladder value the provider has refused', () => {
	// The ladders are a snapshot of each provider's catalogue. Codex retired
	// `minimal` and answered it with a 400, which killed every cheap turn with
	// no output. A refusal noted in this process takes the value out of
	// circulation instead of letting the next turn fail the same way.
	const refusal = { value: 'low', model: 'gpt-6-astra', supported: ['medium', 'high'] };

	afterEach(() => {
		resetEffortRejections();
	});

	it('resolves to undefined, meaning inherit the agent own effort', () => {
		expect(resolveEffortLevel('codex', 'low')).toBe('low');
		noteEffortRejection('codex', refusal);
		expect(resolveEffortLevel('codex', 'low')).toBeUndefined();
		expect(cheapTurnSettings('codex')).toEqual({ model: undefined, effort: undefined });
	});

	it('leaves the other levels and the other providers alone', () => {
		noteEffortRejection('codex', refusal);
		expect(resolveEffortLevel('codex', 'medium')).toBe('medium');
		expect(resolveEffortLevel('codex', 'high')).toBe('xhigh');
		// Claude maps `low` to the same string, but it is Codex that said no.
		expect(resolveEffortLevel('claude-code', 'low')).toBe('low');
	});

	it('takes out every level that maps to the refused value', () => {
		// Claude's `medium` is `high`; a refusal of `high` must not leave it live.
		noteEffortRejection('claude-code', { value: 'high', supported: [] });
		expect(resolveEffortLevel('claude-code', 'medium')).toBeUndefined();
		expect(resolveEffortLevel('claude-code', 'high')).toBe('max');
	});

	it('still reports the provider as having an effort setting', () => {
		noteEffortRejection('codex', refusal);
		expect(supportsEffortSelection('codex')).toBe(true);
	});

	it('hands the refusal to callers that explain an unmapped level', () => {
		expect(rejectedEffortForLevel('codex', 'low')).toBeUndefined();
		noteEffortRejection('codex', refusal);
		expect(rejectedEffortForLevel('codex', 'low')).toEqual(refusal);
		expect(rejectedEffortForLevel('codex', 'medium')).toBeUndefined();
		expect(rejectedEffortForLevel('opencode', 'low')).toBeUndefined();
	});

	it('ignores a refusal of a value no ladder hands out', () => {
		// `ultra` is something a user picked on a tab, not a ladder rung.
		noteEffortRejection('codex', { value: 'ultra', supported: [] });
		expect(resolveEffortLevel('codex', 'low')).toBe('low');
		expect(resolveEffortLevel('codex', 'high')).toBe('xhigh');
	});
});

describe('isLadderEffortValue', () => {
	it('is true only for a value a ladder hands out for that provider', () => {
		expect(isLadderEffortValue('codex', 'low')).toBe(true);
		expect(isLadderEffortValue('codex', 'xhigh')).toBe(true);
		// Offered in the Codex dropdown, never chosen by Maestro.
		expect(isLadderEffortValue('codex', 'ultra')).toBe(false);
		expect(isLadderEffortValue('codex', 'minimal')).toBe(false);
		expect(isLadderEffortValue('claude-code', 'max')).toBe(true);
	});

	it('is false for a provider with no ladder, or one it has never heard of', () => {
		expect(isLadderEffortValue('opencode', 'low')).toBe(false);
		expect(isLadderEffortValue('not-a-provider', 'low')).toBe(false);
	});
});

describe('Antigravity tiers and effort', () => {
	it('maps tiers to the Gemini 4 model Google positions for that use, by base name', () => {
		// Hydrogen: fast everyday execution. Neon: depth and efficiency. Carbon:
		// the hardest long-horizon work. Base names, so effort stays its own axis.
		expect(resolveTierModel('antigravity', 'low')).toBe('gemini-4-hydrogen');
		expect(resolveTierModel('antigravity', 'medium')).toBe('gemini-4-neon');
		expect(resolveTierModel('antigravity', 'high')).toBe('gemini-4-carbon');
		expect(supportsTierSelection('antigravity')).toBe(true);
	});

	// Captured agy 1.5.16 `agy models` on an account without Neon or Carbon; agy
	// refused both as "not recognized as a known model".
	const offered = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'claude-sonnet-4-6', 'gpt-oss-120b'];

	it('withholds a tier model the account does not offer', () => {
		expect(resolveTierModel('antigravity', 'low', offered)).toBe('gemini-4-hydrogen');
		expect(resolveTierModel('antigravity', 'medium', offered)).toBeUndefined();
		expect(unofferedTierModel('antigravity', 'high', offered)).toBe('gemini-4-carbon');
		// Suffixed ids in the catalogue still count as the base model.
		expect(resolveTierModel('antigravity', 'medium', ['gemini-4-neon-high'])).toBe('gemini-4-neon');
	});

	it('treats a missing catalogue, or a provider whose list is not exact, as no evidence', () => {
		expect(resolveTierModel('antigravity', 'high', [])).toBe('gemini-4-carbon');
		expect(resolveTierModel('antigravity', 'high', undefined)).toBe('gemini-4-carbon');
		// Claude's discovered list holds aliases, not the pinned dated ids.
		expect(resolveTierModel('claude-code', 'high', ['opus', 'sonnet'])).toBe(
			resolveTierModel('claude-code', 'high')
		);
		expect(tierNeedsOfferedModels('antigravity', 'high')).toBe(true);
		expect(tierNeedsOfferedModels('antigravity', 'default')).toBe(false);
		expect(tierNeedsOfferedModels('claude-code', 'high')).toBe(false);
	});

	it('maps effort levels to rungs every tier model accepts', () => {
		// Carbon stops at high, so the ladder does too; xhigh is Neon/Hydrogen only.
		expect(resolveEffortLevel('antigravity', 'low')).toBe('low');
		expect(resolveEffortLevel('antigravity', 'medium')).toBe('medium');
		expect(resolveEffortLevel('antigravity', 'high')).toBe('high');
		expect(supportsEffortSelection('antigravity')).toBe(true);
	});

	it('runs cheap turns on Hydrogen at low effort', () => {
		expect(cheapTurnSettings('antigravity')).toEqual({ model: 'gemini-4-hydrogen', effort: 'low' });
	});

	it('keeps a ladder value available after another model refused it', () => {
		// gpt-oss-120b accepts only medium. Its refusal of high must not withdraw
		// high from the Gemini models that accept it.
		noteEffortRejection('antigravity', {
			value: 'high',
			model: 'gpt-oss-120b',
			supported: ['medium'],
		});
		expect(resolveEffortLevel('antigravity', 'high', undefined, 'gemini-4-neon')).toBe('high');
		resetEffortRejections();
	});

	it('withdraws a level only for the model that refused it, suffixed or not', () => {
		noteEffortRejection('antigravity', {
			value: 'high',
			model: 'gpt-oss-120b',
			supported: ['medium'],
		});
		expect(resolveEffortLevel('antigravity', 'high', undefined, 'gpt-oss-120b')).toBeUndefined();
		expect(
			resolveEffortLevel('antigravity', 'high', undefined, 'gpt-oss-120b-medium')
		).toBeUndefined();
		expect(rejectedEffortForLevel('antigravity', 'high', 'gpt-oss-120b')?.supported).toEqual([
			'medium',
		]);
		expect(rejectedEffortForLevel('antigravity', 'high', 'gemini-4-neon')).toBeUndefined();
		resetEffortRejections();
	});
});

describe('helperTurnChatModel', () => {
	const own = { agentType: 'codex', effectiveAgentType: 'codex', utilityModelId: null };

	it("inherits the chat model on the agent's own provider", () => {
		expect(helperTurnChatModel({ ...own, chatModel: ' gpt-5.5 ' })).toBe('gpt-5.5');
	});

	it('inherits nothing when the agent has no chat model', () => {
		expect(helperTurnChatModel({ ...own, chatModel: undefined })).toBeUndefined();
		expect(helperTurnChatModel({ ...own, chatModel: '   ' })).toBeUndefined();
	});

	it('never hands the chat model to a utility agent of another provider', () => {
		expect(
			helperTurnChatModel({ ...own, effectiveAgentType: 'claude-code', chatModel: 'gpt-5.5' })
		).toBeUndefined();
	});

	it('never overrides a utility model the user chose', () => {
		expect(
			helperTurnChatModel({ ...own, utilityModelId: 'gpt-5-mini', chatModel: 'gpt-5.5' })
		).toBe(undefined);
	});
});
