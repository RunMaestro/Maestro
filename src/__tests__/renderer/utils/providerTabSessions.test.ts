/**
 * Tests for the turn settings codified at send.
 *
 * Settings are codified when the user hits send (or queues): a turn runs, and
 * is labeled, with the provider, model, and effort in force at that moment,
 * whatever the user changes while it waits or works.
 *
 * The provider swap these used to sit beside moved to maestro-lib, and its
 * tests with it (`src/__tests__/shared/maestro-lib/agents/providerSwap.test.ts`).
 * This file only checks that the renderer's import site still reaches it.
 */

import { describe, it, expect } from 'vitest';
import {
	switchAgentProvider,
	switchTabProvider,
	resolveTurnProvider,
	updateProviderSlot,
	codifyTurnSettings,
	captureQueuedTurnSettings,
	codifyQueuedTurnSettings,
} from '../../../renderer/utils/providerTabSessions';
import * as providerSwap from '../../../shared/maestro-lib/agents/providerSwap';
import type { AITab, Session } from '../../../renderer/types';
import type { ToolType } from '../../../shared/types';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const makeTab = (overrides: Partial<AITab> = {}): AITab =>
	createMockAITab({ createdAt: 0, ...overrides });

const makeSession = (toolType: ToolType, overrides: Partial<Session> = {}): Session =>
	createMockSession({ toolType, ...overrides });

describe('provider swap re-exports', () => {
	it('are the library implementation, so renderer turn attribution and runtime parking cannot drift', () => {
		expect(switchAgentProvider).toBe(providerSwap.switchAgentProvider);
		expect(switchTabProvider).toBe(providerSwap.switchTabProvider);
		expect(resolveTurnProvider).toBe(providerSwap.resolveTurnProvider);
		expect(updateProviderSlot).toBe(providerSwap.updateProviderSlot);
	});

	it('parks an agent provider without dropping a tab', () => {
		const session = makeSession('claude-code', {
			customModel: 'opus',
			aiTabs: [makeTab({ agentSessionId: 'claude-abc' }), makeTab({ id: 'tab-2' })],
		});

		const { agent } = switchAgentProvider(session, 'codex');

		expect(agent.toolType).toBe('codex');
		expect(agent.aiTabs.map((tab) => tab.id)).toEqual(['tab-1', 'tab-2']);
		expect(agent.aiTabs[0].providerSessions?.['claude-code']?.agentSessionId).toBe('claude-abc');
		expect(agent.providerOverrides?.['claude-code']).toEqual({ customModel: 'opus' });
	});
});

describe('codifyTurnSettings', () => {
	it('freezes the provider, model, and effort a turn is sent with', () => {
		const tab = makeTab({ customModel: 'opus', customEffort: 'xhigh' });
		const session = makeSession('claude-code', { customModel: 'sonnet', customEffort: 'low' });

		expect(codifyTurnSettings(tab, session)).toEqual({
			turnProvider: 'claude-code',
			turnModel: 'opus',
			turnEffort: 'xhigh',
		});
	});

	it('falls back to the agent-level overrides when the tab has none', () => {
		const session = makeSession('codex', { customModel: 'gpt-5', customEffort: 'medium' });

		expect(codifyTurnSettings(makeTab(), session)).toEqual({
			turnProvider: 'codex',
			turnModel: 'gpt-5',
			turnEffort: 'medium',
		});
	});

	it('leaves model and effort undefined when the agent default applies', () => {
		// Undefined is meaningful: consumers render no pill rather than labeling
		// the turn with a model name nobody chose.
		expect(codifyTurnSettings(makeTab(), makeSession('claude-code'))).toEqual({
			turnProvider: 'claude-code',
			turnModel: undefined,
			turnEffort: undefined,
		});
	});
});

describe('the Cyber Access Program follows the model ladder', () => {
	const daybreakAgent = makeSession('codex', { cyberAccessProgram: 'daybreak_blue' });
	const offTab = makeTab({ customModel: 'gpt-6.3-astra', cyberAccessProgram: 'standard' });

	it('freezes the tab override over the agent setting', () => {
		expect(codifyTurnSettings(offTab, daybreakAgent).turnCyberAccessProgram).toBe('standard');
		expect(codifyTurnSettings(makeTab(), daybreakAgent).turnCyberAccessProgram).toBe(
			'daybreak_blue'
		);
		expect(codifyTurnSettings(makeTab(), makeSession('codex')).turnCyberAccessProgram).toBe(
			undefined
		);
	});

	it('runs a queued message under the program it was queued with', () => {
		const item = { turnSettings: captureQueuedTurnSettings(offTab, daybreakAgent) };
		// The user has since switched the tab back to Daybreak.
		const live = codifyQueuedTurnSettings(item, makeTab(), daybreakAgent);
		expect(live.turnModel).toBe('gpt-6.3-astra');
		expect(live.turnCyberAccessProgram).toBe('standard');
	});

	it('keeps "none was set" apart from an item an older build queued', () => {
		const item = { turnSettings: captureQueuedTurnSettings(makeTab(), makeSession('codex')) };
		expect(
			codifyQueuedTurnSettings(item, offTab, daybreakAgent).turnCyberAccessProgram
		).toBeUndefined();
		const older = { turnSettings: { model: 'gpt-6.3-astra' } };
		expect(codifyQueuedTurnSettings(older, offTab, daybreakAgent).turnCyberAccessProgram).toBe(
			'standard'
		);
	});

	it('parks the override with its provider and restores it', () => {
		const away = switchTabProvider(offTab, 'codex', 'claude-code');
		expect(away.cyberAccessProgram).toBeUndefined();
		expect(switchTabProvider(away, 'claude-code', 'codex').cyberAccessProgram).toBe('standard');
	});
});

describe('captureQueuedTurnSettings', () => {
	it('freezes the model and effort in force when the item is queued', () => {
		const tab = makeTab({ customModel: 'opus', customEffort: 'xhigh' });
		const session = makeSession('claude-code', { customModel: 'sonnet', customEffort: 'low' });

		expect(captureQueuedTurnSettings(tab, session)).toEqual({
			model: 'opus',
			effort: 'xhigh',
		});
	});

	it('captures the agent default as an explicit pair of undefined fields', () => {
		// The OBJECT is the capture flag, so it must exist even when both values
		// are the agent's own default - otherwise dispatch falls back to the live
		// values and the item inherits a model the user picked afterwards.
		const captured = captureQueuedTurnSettings(makeTab(), makeSession('codex'));

		expect(captured).toEqual({
			model: undefined,
			effort: undefined,
			cyberAccessProgram: null,
		});
	});
});

describe('codifyQueuedTurnSettings', () => {
	it('uses destination settings for migrated queued items while keeping their saved settings intact', () => {
		const item = { id: 'queued', turnSettings: { model: 'haiku', effort: 'low' } };
		const session = makeSession('codex', {
			providerTranslationQueuedOrigins: { queued: 'claude-code' },
			customModel: 'gpt-6',
			customEffort: 'high',
		});
		expect(codifyQueuedTurnSettings(item, undefined, session)).toEqual({
			turnProvider: 'codex',
			turnModel: 'gpt-6',
			turnEffort: 'high',
		});
		expect(item.turnSettings.model).toBe('haiku');
	});
	it('runs a queued item under what it was queued with, not the live values', () => {
		const item = { turnSettings: { model: 'haiku', effort: 'low' } };
		// The user has since switched the tab to a big model.
		const tab = makeTab({ customModel: 'opus', customEffort: 'xhigh' });
		const session = makeSession('claude-code');

		expect(codifyQueuedTurnSettings(item, tab, session)).toEqual({
			turnProvider: 'claude-code',
			turnModel: 'haiku',
			turnEffort: 'low',
		});
	});

	it('keeps an item queued on the agent default on the default', () => {
		const item = { turnSettings: {} };
		const tab = makeTab({ customModel: 'opus', customEffort: 'xhigh' });

		expect(codifyQueuedTurnSettings(item, tab, makeSession('claude-code'))).toEqual({
			turnProvider: 'claude-code',
			turnModel: undefined,
			turnEffort: undefined,
		});
	});

	it('falls back to the live values for items queued before capture existed', () => {
		const tab = makeTab({ customModel: 'opus', customEffort: 'xhigh' });

		expect(codifyQueuedTurnSettings({}, tab, makeSession('claude-code'))).toEqual({
			turnProvider: 'claude-code',
			turnModel: 'opus',
			turnEffort: 'xhigh',
		});
	});

	it('always spawns on the live provider, which owns the resume token', () => {
		const item = { turnSettings: { model: 'haiku', effort: 'low' } };

		expect(codifyQueuedTurnSettings(item, makeTab(), makeSession('codex')).turnProvider).toBe(
			'codex'
		);
	});

	it('honors an override the user set while EDITING the queued message', () => {
		// The queued item was captured on haiku/low, then the user opened the
		// edit modal and switched it to opus/xhigh. The edit rewrites
		// turnSettings, so dispatch must spawn on the edited values - not the
		// original capture, and not the tab's live selection either.
		const edited = { turnSettings: { model: 'opus', effort: 'xhigh' } };
		const tab = makeTab({ customModel: 'sonnet', customEffort: 'medium' });

		expect(codifyQueuedTurnSettings(edited, tab, makeSession('claude-code'))).toEqual({
			turnProvider: 'claude-code',
			turnModel: 'opus',
			turnEffort: 'xhigh',
		});
	});

	it('sends an edited-back-to-default message on the agent default', () => {
		// Clearing a picker in the edit modal drops the field. That must mean
		// "use the agent default", not "fall back to the tab's current model".
		const cleared = { turnSettings: { effort: 'xhigh' } };
		const tab = makeTab({ customModel: 'sonnet', customEffort: 'medium' });

		expect(codifyQueuedTurnSettings(cleared, tab, makeSession('claude-code'))).toEqual({
			turnProvider: 'claude-code',
			turnModel: undefined,
			turnEffort: 'xhigh',
		});
	});
});
