/**
 * @file quickChatTurnSettings.test.ts
 * @description What a Quick Chat message runs at: fast unless the user picked
 * something else for that provider, and the agent's own where nothing resolves.
 */

import { describe, it, expect } from 'vitest';
import { resolveQuickChatTurnSettings } from '../../shared/quickChatTurnSettings';

const none = { models: {}, efforts: {} };

describe('resolveQuickChatTurnSettings', () => {
	it('runs fast by default: the light model at the lowest effort', () => {
		expect(resolveQuickChatTurnSettings('claude-code', none)).toEqual({
			model: 'haiku',
			effort: 'low',
		});
		expect(resolveQuickChatTurnSettings('codex', none)).toEqual({
			model: 'gpt-6-luna',
			effort: 'low',
		});
	});

	it("leaves the agent's own setting where the provider has no light one", () => {
		expect(resolveQuickChatTurnSettings('opencode', none).model).toBeUndefined();
	});

	it("uses the pick for that provider only, and 'agent' for the agent's own", () => {
		const settings = {
			models: { 'claude-code': 'sonnet', codex: 'agent' },
			efforts: { 'claude-code': 'agent' },
		};
		expect(resolveQuickChatTurnSettings('claude-code', settings)).toEqual({
			model: 'sonnet',
			effort: undefined,
		});
		expect(resolveQuickChatTurnSettings('codex', settings)).toEqual({
			model: undefined,
			effort: 'low',
		});
	});
});
