import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgentUsageListener } from '../../../../../renderer/hooks/agent/internal/useAgentUsageListener';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { prepareSessionForPersistence } from '../../../../../renderer/hooks/utils/useDebouncedPersistence';
import {
	codifyQueuedTurnSettings,
	codifyTurnSettings,
	switchTabProvider,
} from '../../../../../renderer/utils/providerTabSessions';
import {
	resolveModelEffort,
	shownModelEffort,
} from '../../../../../renderer/hooks/agent/useAgentModelEffortOptions';
import { createMockAITab } from '../../../../helpers/mockTab';
import { createMockSession } from '../../../../helpers/mockSession';
import { resetStore } from '../../../../helpers/resetStores';
import type { BatchedUpdater } from '../../../../../renderer/hooks/agent/internal/types';

const originalProcess = window.maestro.process;
let reportModel: (sessionId: string, model: string) => void;
const unsubscribeModel = vi.fn();
const batched: BatchedUpdater = {
	appendLog: vi.fn(),
	markDelivered: vi.fn(),
	markUnread: vi.fn(),
	updateUsage: vi.fn(),
	updateContextUsage: vi.fn(),
	updateCycleBytes: vi.fn(),
	updateCycleTokens: vi.fn(),
};

beforeEach(() => {
	resetStore(useSessionStore);
	vi.clearAllMocks();
	window.maestro.process = {
		...originalProcess,
		onUsage: vi.fn(() => vi.fn()),
		onModelReported: vi.fn((handler) => {
			reportModel = handler;
			return unsubscribeModel;
		}),
	};
});

afterEach(() => {
	window.maestro.process = originalProcess;
});

describe('reported model tab lifecycle', () => {
	it('records only the addressed tab and persists the report without configuring a model', () => {
		const session = createMockSession({
			id: 'agent',
			aiTabs: [createMockAITab({ id: 'first' }), createMockAITab({ id: 'second' })],
		});
		useSessionStore.setState({ sessions: [session] });
		const { unmount } = renderHook(() =>
			useAgentUsageListener({ batchedUpdater: batched, contextWarningYellowThreshold: 80 })
		);
		act(() => reportModel('agent-ai-second', 'claude-opus-4-5-20251101'));
		const updated = useSessionStore.getState().sessions[0];
		expect(updated.aiTabs[0].lastReportedModel).toBeUndefined();
		expect(updated.aiTabs[1].lastReportedModel).toBe('claude-opus-4-5-20251101');
		expect(updated.aiTabs[1].customModel).toBeUndefined();
		expect(batched.updateUsage).not.toHaveBeenCalled();
		const restored = JSON.parse(JSON.stringify(prepareSessionForPersistence(updated)));
		expect(restored.aiTabs[1].lastReportedModel).toBe('claude-opus-4-5-20251101');
		act(() => reportModel('agent-ai-second', 'claude-opus-4-5-20251101'));
		expect(useSessionStore.getState().sessions[0]).toBe(updated);
		unmount();
		expect(unsubscribeModel).toHaveBeenCalledOnce();
	});

	it('overwrites the report on a later model event, never on a synopsis or orphan event', () => {
		const session = createMockSession({ id: 'agent', aiTabs: [createMockAITab({ id: 'tab' })] });
		useSessionStore.setState({ sessions: [session] });
		renderHook(() =>
			useAgentUsageListener({ batchedUpdater: batched, contextWarningYellowThreshold: 80 })
		);
		act(() => {
			reportModel('agent-ai-tab', 'claude-sonnet-4-5');
			reportModel('agent-ai-tab', 'claude-opus-4-5');
			reportModel('agent-synopsis-123', 'haiku');
			reportModel('agent-ai-gone', 'unknown');
			reportModel('missing-ai-tab', 'unknown');
		});
		expect(useSessionStore.getState().sessions[0].aiTabs[0].lastReportedModel).toBe(
			'claude-opus-4-5'
		);
	});

	it('parks reports across provider switches and attributes late output to the turn provider', () => {
		const tab = createMockAITab({
			id: 'tab',
			turnProvider: 'claude-code',
			lastReportedModel: 'claude-sonnet-4-5',
		});
		const switched = switchTabProvider(tab, 'claude-code', 'codex');
		expect(switched.lastReportedModel).toBeUndefined();
		const session = createMockSession({ id: 'agent', toolType: 'codex', aiTabs: [switched] });
		useSessionStore.setState({ sessions: [session] });
		renderHook(() =>
			useAgentUsageListener({ batchedUpdater: batched, contextWarningYellowThreshold: 80 })
		);
		act(() => reportModel('agent-ai-tab', 'claude-opus-4-5'));
		const updated = useSessionStore.getState().sessions[0].aiTabs[0];
		expect(updated.lastReportedModel).toBeUndefined();
		expect(updated.providerSessions?.['claude-code']?.lastReportedModel).toBe('claude-opus-4-5');
		expect(switchTabProvider(updated, 'codex', 'claude-code').lastReportedModel).toBe(
			'claude-opus-4-5'
		);
	});

	it('clears a previous report when either a direct or queued turn starts', () => {
		const tab = createMockAITab({ lastReportedModel: 'claude-opus-4-5' });
		const session = createMockSession();
		expect({ ...tab, ...codifyTurnSettings(tab, session) }.lastReportedModel).toBeUndefined();
		expect(
			{ ...tab, ...codifyQueuedTurnSettings({ turnSettings: {} }, tab, session) }.lastReportedModel
		).toBeUndefined();
	});

	it('retains the configured tab > agent > provider default model and effort ladder', () => {
		const defaults = { defaultModel: 'provider-model', defaultEffort: 'medium' };
		const session = createMockSession({ customModel: 'agent-model', customEffort: 'high' });
		const tab = createMockAITab({ customModel: 'tab-model', customEffort: 'low' });
		expect(resolveModelEffort(tab, session, defaults)).toEqual({
			model: 'tab-model',
			effort: 'low',
		});
		expect(resolveModelEffort(undefined, session, defaults)).toEqual({
			model: 'agent-model',
			effort: 'high',
		});
		expect(resolveModelEffort(undefined, undefined, defaults)).toEqual({
			model: 'provider-model',
			effort: 'medium',
		});
	});

	it('shows an effort stored inside an Antigravity model id as the effort', () => {
		const stored = { model: 'gemini-4-neon-high', effort: '' };
		expect(shownModelEffort('antigravity', stored)).toEqual({
			model: 'gemini-4-neon',
			effort: 'high',
		});
		expect(shownModelEffort('antigravity', { ...stored, effort: 'low' })).toEqual({
			model: 'gemini-4-neon',
			effort: 'low',
		});
		expect(shownModelEffort('antigravity', { model: '', effort: '' })).toEqual({
			model: '',
			effort: '',
		});
		// Another provider's id may end in an effort word that is part of its name.
		expect(shownModelEffort('opencode', stored)).toBe(stored);
	});
});
