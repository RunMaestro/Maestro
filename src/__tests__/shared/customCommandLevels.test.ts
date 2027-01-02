import { describe, it, expect } from 'vitest';
import {
	builtInCommandLevels,
	commandLevelsOf,
	effectiveCommandLevels,
	hasCommandLevels,
	resolveCommandTurnSettings,
} from '../../shared/customCommandLevels';
import { resolveEffortLevel, resolveTierModel } from '../../shared/modelTiers';

describe('built-in command levels', () => {
	it('runs /commit light, a spec command deep, and an unlisted pack command at the standard level', () => {
		expect(builtInCommandLevels('commit')).toEqual({ tier: 'low', effort: 'low' });
		expect(builtInCommandLevels('speckit-specify')).toEqual({ tier: 'high', effort: 'high' });
		expect(builtInCommandLevels('bmad-dev-story')).toEqual({ tier: 'medium', effort: 'medium' });
	});

	it("gives a user's own command no level", () => {
		expect(builtInCommandLevels('custom-deploy-123')).toEqual({});
	});

	it('lets every axis the saved entry sets win, and fills only the absent ones', () => {
		expect(effectiveCommandLevels('commit', { effort: 'default' })).toEqual({
			tier: 'low',
			effort: 'default',
		});
		expect(effectiveCommandLevels('commit', { tier: 'high', effort: 'medium' })).toEqual({
			tier: 'high',
			effort: 'medium',
		});
		expect(effectiveCommandLevels(undefined, { tier: 'medium' })).toEqual({ tier: 'medium' });
	});

	it('drops a stored value that is not a level', () => {
		expect(commandLevelsOf({ tier: 'hgih', effort: 42 })).toEqual({});
		expect(effectiveCommandLevels('commit', { tier: 'hgih' })).toEqual({
			tier: 'low',
			effort: 'low',
		});
	});
});

describe('resolveCommandTurnSettings', () => {
	it('asks for nothing when both axes are absent or Agent', () => {
		expect(hasCommandLevels({ tier: 'default', effort: 'default' })).toBe(false);
		expect(
			resolveCommandTurnSettings('claude-code', { tier: 'default' }, 'opus', 'high')
		).toBeNull();
		expect(resolveCommandTurnSettings('claude-code', undefined, 'opus', 'high')).toBeNull();
	});

	it("maps the tier and effort through the provider's table", () => {
		const resolved = resolveCommandTurnSettings(
			'claude-code',
			{ tier: 'low', effort: 'high' },
			'opus',
			'low'
		);
		expect(resolved?.model).toBe(resolveTierModel('claude-code', 'low'));
		expect(resolved?.effort).toBe(resolveEffortLevel('claude-code', 'high'));
		expect(resolved?.refusal).toBeUndefined();
	});

	it("keeps the agent's model when only effort is set, and never defers to the word auto", () => {
		expect(
			resolveCommandTurnSettings('claude-code', { effort: 'low' }, 'opus', 'high')?.model
		).toBe('opus');
		expect(
			resolveCommandTurnSettings('claude-code', { effort: 'low' }, 'auto', 'high')?.model
		).toBeUndefined();
	});

	it("follows the agent's own tier target over the built-in table", () => {
		const resolved = resolveCommandTurnSettings('claude-code', { tier: 'low' }, 'opus', undefined, {
			tierTargets: { low: { type: 'provider-model', model: 'my-pinned-model' } },
		});
		expect(resolved?.model).toBe('my-pinned-model');
		expect(resolved?.tierSource).toBe('agent');
	});
});
