import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useAgentServedModelListener } from '../../../../../renderer/hooks/agent/internal/useAgentServedModelListener';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { createMockSession } from '../../../../helpers/mockSession';
import { createMockAITab } from '../../../../helpers/mockTab';
import type { AutoTurnStamp } from '../../../../../shared/autoTurn';

let onServedModelHandler: ((sessionId: string, model: string) => void) | undefined;
const mockUnsubscribe = vi.fn();

const mockProcess = {
	onServedModel: vi.fn((handler: (sessionId: string, model: string) => void) => {
		onServedModelHandler = handler;
		return mockUnsubscribe;
	}),
};

const KEPT: AutoTurnStamp = {
	status: 'routed',
	route: { tier: 'high', effort: 'low', engine: 'Embedding router', calibrated: false },
	hold: {},
};

beforeEach(() => {
	vi.clearAllMocks();
	onServedModelHandler = undefined;
	useSessionStore.setState({
		sessions: [],
		groups: [],
		activeSessionId: '',
		initialLoadComplete: false,
		removedWorktreePaths: new Set(),
	});
	(window as any).maestro = { ...((window as any).maestro || {}), process: mockProcess };
});

describe('useAgentServedModelListener', () => {
	it('registers one listener on mount and unsubscribes on unmount', () => {
		const { unmount } = renderHook(() => useAgentServedModelListener());
		expect(mockProcess.onServedModel).toHaveBeenCalledTimes(1);
		unmount();
		expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
	});

	it("records the model on the addressed tab's Auto stamp and its turn's entries", () => {
		const tab = createMockAITab({
			id: 'tab-1',
			turnAuto: KEPT,
			logs: [{ id: 'reply', timestamp: 1, source: 'stdout', text: 'hi', turnAuto: KEPT }],
		});
		useSessionStore.setState({ sessions: [createMockSession({ id: 'sess-1', aiTabs: [tab] })] });

		renderHook(() => useAgentServedModelListener());
		onServedModelHandler!('sess-1-ai-tab-1', 'gpt-6.1-sol');

		const updated = useSessionStore.getState().sessions[0].aiTabs[0];
		expect(updated.turnAuto).toEqual({ ...KEPT, servedModel: 'gpt-6.1-sol' });
		expect(updated.logs[0].turnAuto).toBe(updated.turnAuto);
	});

	it('writes nothing for a turn not sent on Auto, a tabless id, or an unknown agent', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		useSessionStore.setState({ sessions: [createMockSession({ id: 'sess-1', aiTabs: [tab] })] });
		const setSessionsSpy = vi.spyOn(useSessionStore.getState(), 'setSessions');

		renderHook(() => useAgentServedModelListener());
		onServedModelHandler!('sess-1-ai-tab-1', 'gpt-6.1-sol');
		onServedModelHandler!('sess-1', 'gpt-6.1-sol');
		onServedModelHandler!('missing-ai-tab-1', 'gpt-6.1-sol');

		expect(setSessionsSpy).not.toHaveBeenCalled();
	});
});
