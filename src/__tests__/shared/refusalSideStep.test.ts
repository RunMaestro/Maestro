/**
 * Tests for shared/refusalSideStep - where a refused message is asked again, and
 * whether a turn would be side-stepped at all. The renderer and main both ask, and
 * must agree: main turns Claude Code's own fallback off by this answer.
 */

import { describe, expect, it } from 'vitest';
import type { ModelMapSlot } from '../../shared/local-models/model-map';
import { QWEN3_1_7B_ID } from '../../shared/local-models/model-catalog';
import { MODEL_SERVER_ENDPOINT_ID } from '../../shared/local-models/model-server';
import {
	REFUSAL_SIDE_STEP_SETTING_KEY,
	parseRefusalChain,
	planRefusalSideStep,
	refusalContextMisfit,
	refusalTargetContextWindow,
	wouldSideStepRefusal,
} from '../../shared/refusalSideStep';

const list = (...models: ModelMapSlot[]) => models;

/** What the first model that can take the turn runs on. */
function firstTarget(...args: Parameters<typeof planRefusalSideStep>) {
	const plan = planRefusalSideStep(...args);
	return plan.ok ? plan.candidates[0].target : plan;
}

const CLAUDE_OPUS = { provider: 'claude-code', model: 'opus' };

describe('planRefusalSideStep', () => {
	it('asks the provider and model the slot names', () => {
		expect(
			firstTarget(
				list({ type: 'provider', agentId: 'claude-code', modelId: 'sonnet' }),
				CLAUDE_OPUS
			)
		).toEqual({ provider: 'claude-code', model: 'sonnet', runOn: { type: 'provider' } });
		expect(firstTarget(list({ type: 'provider', agentId: 'codex' }), CLAUDE_OPUS)).toEqual({
			provider: 'codex',
			runOn: { type: 'provider' },
		});
	});

	it("runs a bare model in the tab's own harness", () => {
		expect(firstTarget(list({ type: 'local', modelId: QWEN3_1_7B_ID }), CLAUDE_OPUS)).toEqual({
			provider: 'claude-code',
			runOn: {
				type: 'source',
				endpointId: MODEL_SERVER_ENDPOINT_ID,
				model: QWEN3_1_7B_ID,
				contextTokens: expect.any(Number),
			},
		});
	});

	it('offers every model that can take the turn, in the order of the list', () => {
		const opus = { type: 'provider', agentId: 'claude-code', modelId: 'opus' } as const;
		const sonnet = { ...opus, modelId: 'sonnet' };
		const codex = { type: 'provider', agentId: 'codex' } as const;
		const plan = planRefusalSideStep([codex, opus, sonnet], CLAUDE_OPUS);
		expect(plan.ok && plan.candidates.map(({ slot }) => slot)).toEqual([codex, sonnet]);

		const asked = ['provider:codex'];
		const next = planRefusalSideStep([codex, opus, sonnet], CLAUDE_OPUS, { asked });
		expect(next.ok && next.candidates.map(({ slot }) => slot)).toEqual([sonnet]);
		expect(planRefusalSideStep([codex], CLAUDE_OPUS, { asked })).toMatchObject({
			ok: false,
			reason: 'all-asked',
		});
	});

	it('launches an endpoint model at the window its server reports', () => {
		const slot = { type: 'endpoint', endpointId: 'ep', model: 'big:cloud' } as const;
		const windowOf = (reported?: number) => {
			const plan = planRefusalSideStep(list(slot), CLAUDE_OPUS, { reportedWindow: () => reported });
			return plan.ok && refusalTargetContextWindow(plan.candidates[0].target);
		};
		expect(windowOf()).toBe(40_960);
		expect(windowOf(1_048_576)).toBe(1_048_576);
	});

	it('does nothing until a Refusal model is picked', () => {
		expect(planRefusalSideStep([], CLAUDE_OPUS)).toMatchObject({
			ok: false,
			reason: 'not-set',
		});
	});

	it('never asks the model that refused, whatever the case of its name', () => {
		const slot = list({ type: 'provider', agentId: 'claude-code', modelId: 'Opus' });
		expect(planRefusalSideStep(slot, CLAUDE_OPUS)).toMatchObject({
			ok: false,
			reason: 'same-model',
		});
	});

	it("never trusts the turn's own provider to have a different default model", () => {
		const slot = list({ type: 'provider', agentId: 'claude-code' });
		for (const model of ['opus', 'haiku']) {
			expect(planRefusalSideStep(slot, { provider: 'claude-code', model })).toMatchObject({
				ok: false,
				reason: 'same-model',
				message: expect.stringMatching(/Claude Code's default model/),
			});
		}
		// On a model source the turn never ran on the provider's default.
		const runOn = { type: 'source', endpointId: 'ep', model: 'big:cloud' } as const;
		expect(planRefusalSideStep(slot, { ...CLAUDE_OPUS, runOn }).ok).toBe(true);
	});

	it.each([
		['opus', { reportedModel: 'claude-opus-5-6' }, false],
		['opus[1m]', { reportedModel: 'claude-opus-5-6' }, false],
		['claude-opus-5-6', { reportedModel: 'claude-opus-5-6' }, false],
		['claude-opus-5-6', { model: 'opus', reportedModel: 'claude-opus-5-6' }, false],
		['opus[1m]', { model: 'opus' }, false],
		['sonnet', { reportedModel: 'claude-opus-5-6' }, true],
		['claude-opus-5-5', { reportedModel: 'claude-opus-5-6' }, true],
		// An older Opus picked by name is not the one the alias points at.
		['opus', { model: 'claude-opus-5-5', reportedModel: 'claude-opus-5-5' }, true],
	])('asking %s after a turn on %o: %s', (modelId, turn, ok) => {
		const slot = list({ type: 'provider', agentId: 'claude-code', modelId });
		expect(planRefusalSideStep(slot, { provider: 'claude-code', ...turn }).ok).toBe(ok);
	});

	it('refuses a harness that cannot run on a model source, and an unknown agent', () => {
		expect(
			planRefusalSideStep(list({ type: 'local', modelId: QWEN3_1_7B_ID }), { provider: 'grokk' })
		).toMatchObject({ ok: false, reason: 'unsupported' });
		expect(
			planRefusalSideStep(list({ type: 'provider', agentId: 'retired' }), CLAUDE_OPUS)
		).toMatchObject({
			ok: false,
			reason: 'unsupported',
			message: expect.stringMatching(/retired/),
		});
	});
});

describe('wouldSideStepRefusal', () => {
	const reader = (settings: Record<string, unknown>) => (key: string) => settings[key];
	const modelMap = { refusal: { type: 'provider', agentId: 'claude-code', modelId: 'sonnet' } };

	it('needs the switch on and a model to ask', () => {
		const on = { [REFUSAL_SIDE_STEP_SETTING_KEY]: true };
		expect(wouldSideStepRefusal(reader({ ...on, modelMap }), CLAUDE_OPUS)).toBe(true);
		expect(wouldSideStepRefusal(reader({ modelMap }), CLAUDE_OPUS)).toBe(false);
		expect(wouldSideStepRefusal(reader(on), CLAUDE_OPUS)).toBe(false);
	});

	it('reads the stored model source of the launch, and is false for a malformed one', () => {
		const settings = reader({ [REFUSAL_SIDE_STEP_SETTING_KEY]: true, modelMap });
		const on = (runOn: unknown) => wouldSideStepRefusal(settings, { ...CLAUDE_OPUS, runOn });
		expect(on({ type: 'source', endpointId: 'ep-1', model: 'sonnet' })).toBe(true);
		expect(on({ type: 'source' })).toBe(false);
	});

	it('is true for a re-ask only while another model could take it', () => {
		const models = [modelMap.refusal, { type: 'provider', agentId: 'codex' }];
		const read = reader({
			[REFUSAL_SIDE_STEP_SETTING_KEY]: true,
			modelMap: { refusal: models },
		});
		const reask = { provider: 'claude-code', model: 'sonnet' };
		const chain = (asked: string[]) => parseRefusalChain({ turn: CLAUDE_OPUS, asked });
		expect(wouldSideStepRefusal(read, reask, chain(['provider:claude-code:sonnet']))).toBe(true);
		expect(
			wouldSideStepRefusal(read, reask, chain(['provider:codex', 'provider:claude-code:sonnet']))
		).toBe(false);
	});

	it('is false for a turn that already runs on the only Refusal model', () => {
		expect(
			wouldSideStepRefusal(reader({ [REFUSAL_SIDE_STEP_SETTING_KEY]: true, modelMap }), {
				provider: 'claude-code',
				model: 'sonnet',
			})
		).toBe(false);
	});
});

describe('refusalContextMisfit', () => {
	it('passes when there is no reading or no window to compare with', () => {
		expect(refusalContextMisfit(null, 40_960)).toBeNull();
		expect(refusalContextMisfit({ tokens: 0, window: 200_000 }, 40_960)).toBeNull();
		expect(refusalContextMisfit({ tokens: 150_000, window: 200_000 }, 0)).toBeNull();
	});

	it("keeps half the Refusal model's window free for the re-asked turn", () => {
		expect(refusalContextMisfit({ tokens: 20_480 }, 40_960)).toBeNull();
		expect(refusalContextMisfit({ tokens: 20_481 }, 40_960)).toMatch(/40K window/);
	});
});

describe('refusalTargetContextWindow', () => {
	it('is the size a model source is launched at', () => {
		expect(
			refusalTargetContextWindow({
				provider: 'claude-code',
				runOn: { type: 'source', endpointId: 'ollama', model: 'm', contextTokens: 65_536 },
			})
		).toBe(65_536);
	});

	it("is the provider's window for a provider slot, from its capability snapshot", () => {
		expect(
			refusalTargetContextWindow({ provider: 'codex', runOn: { type: 'provider' } }, {
				contextWindow: 272_000,
			} as never)
		).toBe(272_000);
	});
});
