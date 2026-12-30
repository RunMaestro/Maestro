import { describe, expect, it } from 'vitest';
import { getAgentDefinition } from '../../../main/agents/definitions';
import { applyAgentConfigOverrides } from '../../../main/utils/agent-args';

const modelArg = (overrides: Parameters<typeof applyAgentConfigOverrides>[2]) => {
	const { args } = applyAgentConfigOverrides(getAgentDefinition('opencode'), ['run'], overrides);
	return args.slice(1);
};

describe('OpenCode effort on the command line', () => {
	it('sends the picked level as the model variant', () => {
		expect(modelArg({ sessionCustomModel: 'synthetic/ergo', sessionCustomEffort: 'high' })).toEqual(
			['--model', 'synthetic/ergo#high']
		);
	});

	it('uses the provider-level model when the agent names none', () => {
		expect(
			modelArg({ agentConfigValues: { model: 'synthetic/ergo' }, sessionCustomEffort: 'low' })
		).toEqual(['--model', 'synthetic/ergo#low']);
	});

	it('replaces a variant typed into the model, and keeps it when no level is picked', () => {
		const sessionCustomModel = 'synthetic/ergo#low';
		expect(modelArg({ sessionCustomModel, sessionCustomEffort: 'max' })).toEqual([
			'--model',
			'synthetic/ergo#max',
		]);
		expect(modelArg({ sessionCustomModel })).toEqual(['--model', 'synthetic/ergo#low']);
	});

	it('adds nothing when no model is chosen', () => {
		expect(modelArg({ sessionCustomEffort: 'high' })).toEqual([]);
	});
});
