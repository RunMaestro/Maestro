import { describe, expect, it } from 'vitest';
import { getAgentDefinition } from '../../../main/agents/definitions';
import { applyAgentConfigOverrides } from '../../../main/utils/agent-args';
import type { OpenCodeEffortSupport } from '../../../shared/opencodeModelVariant';

const LEVELS: Record<string, string[]> = {
	'synthetic/ergo': ['low', 'high', 'max'],
	'ollama/gemma4': [],
};

const support = (form: OpenCodeEffortSupport['form']): OpenCodeEffortSupport => ({
	form,
	levelsFor: (model) => LEVELS[model.split('#')[0]],
});

const modelArg = (overrides: Parameters<typeof applyAgentConfigOverrides>[2]) => {
	const { args } = applyAgentConfigOverrides(getAgentDefinition('opencode'), ['run'], overrides);
	return args.slice(1);
};

describe('OpenCode effort on the command line', () => {
	const effortSupport = support('model');

	it('sends the picked level as the model variant on 2.x', () => {
		expect(
			modelArg({
				sessionCustomModel: 'synthetic/ergo',
				sessionCustomEffort: 'high',
				effortSupport,
			})
		).toEqual(['--model', 'synthetic/ergo#high']);
	});

	it('sends the picked level as its own flag on 1.x', () => {
		expect(
			modelArg({
				sessionCustomModel: 'synthetic/ergo#low',
				sessionCustomEffort: 'high',
				effortSupport: support('flag'),
			})
		).toEqual(['--model', 'synthetic/ergo', '--variant', 'high']);
	});

	it('uses the provider-level model and effort when the agent names none', () => {
		expect(
			modelArg({
				agentConfigValues: { model: 'synthetic/ergo', reasoningEffort: 'low' },
				effortSupport,
			})
		).toEqual(['--model', 'synthetic/ergo#low']);
	});

	it('replaces a variant typed into the model, and keeps it when no level is picked', () => {
		const sessionCustomModel = 'synthetic/ergo#low';
		expect(modelArg({ sessionCustomModel, sessionCustomEffort: 'max', effortSupport })).toEqual([
			'--model',
			'synthetic/ergo#max',
		]);
		expect(modelArg({ sessionCustomModel, effortSupport })).toEqual([
			'--model',
			'synthetic/ergo#low',
		]);
	});

	it.each(['model', 'flag'] as const)(
		'leaves off a level the chosen model does not list (%s form)',
		(form) => {
			for (const sessionCustomModel of ['ollama/gemma4', 'synthetic/unlisted']) {
				expect(
					modelArg({
						sessionCustomModel,
						sessionCustomEffort: 'high',
						effortSupport: support(form),
					})
				).toEqual(['--model', sessionCustomModel]);
			}
		}
	);

	it('leaves the level off when the version and levels are not known', () => {
		expect(modelArg({ sessionCustomModel: 'synthetic/ergo', sessionCustomEffort: 'high' })).toEqual(
			['--model', 'synthetic/ergo']
		);
	});

	it('adds nothing when no model is chosen', () => {
		expect(modelArg({ sessionCustomEffort: 'high', effortSupport })).toEqual([]);
	});

	it('drops a custom --variant only when it already sends one', () => {
		const overrides = {
			sessionCustomModel: 'synthetic/ergo',
			sessionCustomArgs: '--variant low --title x',
			effortSupport: support('flag'),
		};
		expect(modelArg({ ...overrides, sessionCustomEffort: 'max' })).toEqual([
			'--model',
			'synthetic/ergo',
			'--variant',
			'max',
			'--title',
			'x',
		]);
		expect(modelArg(overrides)).toEqual([
			'--model',
			'synthetic/ergo',
			'--variant',
			'low',
			'--title',
			'x',
		]);
	});
});
