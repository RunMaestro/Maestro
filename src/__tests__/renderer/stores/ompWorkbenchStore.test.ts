import { describe, it, expect, beforeEach } from 'vitest';
import {
	useOmpWorkbenchStore,
	externalSyncTabKey,
} from '../../../renderer/stores/ompWorkbenchStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers/mockSession';

describe('ompWorkbenchStore session deletion pruning', () => {
	beforeEach(() => {
		useOmpWorkbenchStore.getState().clearAll();
		useOmpWorkbenchStore.setState({ todoOverridesByTab: {}, externalSyncByTab: {}, sessions: {} });
		useSessionStore.setState({ sessions: [], activeSessionId: '' } as any);
	});

	it('prunes deleted session keys from sessions, externalSyncByTab, and todoOverridesByTab on removal', () => {
		const s1 = createMockSession({ id: 'agent-1' });
		const s2 = createMockSession({ id: 'agent-2' });
		useSessionStore.getState().setSessions([s1, s2]);

		// Seed runtime, external sync, and todo overrides for both agents
		useOmpWorkbenchStore.getState().applyEvent({
			kind: 'warm_state',
			sessionId: 'agent-1-ai-tab-1',
			tabId: 'tab-1',
			warm: true,
			timestamp: 1,
		} as any);
		useOmpWorkbenchStore.getState().applyEvent({
			kind: 'warm_state',
			sessionId: 'agent-2-ai-tab-2',
			tabId: 'tab-2',
			warm: true,
			timestamp: 1,
		} as any);
		useOmpWorkbenchStore
			.getState()
			.setTodoOverride(externalSyncTabKey('agent-1', 'tab-1'), [
				{ id: 'todo-1', content: 'Task', status: 'pending' } as any,
			]);
		useOmpWorkbenchStore
			.getState()
			.setTodoOverride(externalSyncTabKey('agent-2', 'tab-2'), [
				{ id: 'todo-2', content: 'Keep', status: 'pending' } as any,
			]);
		useOmpWorkbenchStore
			.getState()
			.recordSessionSyncCheck(
				externalSyncTabKey('agent-1', 'tab-1'),
				'ext-1',
				{ found: true, fingerprint: 'fp-1', modifiedAt: 100, sizeBytes: 10 },
				true
			);
		useOmpWorkbenchStore
			.getState()
			.recordSessionSyncCheck(
				externalSyncTabKey('agent-2', 'tab-2'),
				'ext-2',
				{ found: true, fingerprint: 'fp-2', modifiedAt: 100, sizeBytes: 10 },
				true
			);

		// Remove agent-1 via removeSession
		useSessionStore.getState().removeSession('agent-1');

		const state = useOmpWorkbenchStore.getState();
		expect(state.sessions['agent-1-ai-tab-1']).toBeUndefined();
		expect(state.sessions['agent-2-ai-tab-2']).toBeDefined();
		expect(state.todoOverridesByTab[externalSyncTabKey('agent-1', 'tab-1')]).toBeUndefined();
		expect(state.todoOverridesByTab[externalSyncTabKey('agent-2', 'tab-2')]).toBeDefined();
		expect(state.externalSyncByTab[externalSyncTabKey('agent-1', 'tab-1')]).toBeUndefined();
		expect(state.externalSyncByTab[externalSyncTabKey('agent-2', 'tab-2')]).toBeDefined();

		// Remove agent-2 via setSessions filter (direct array replacement path)
		useSessionStore.getState().setSessions((prev) => prev.filter((s) => s.id !== 'agent-2'));
		const afterAll = useOmpWorkbenchStore.getState();
		expect(Object.keys(afterAll.sessions)).toHaveLength(0);
		expect(Object.keys(afterAll.todoOverridesByTab)).toHaveLength(0);
		expect(Object.keys(afterAll.externalSyncByTab)).toHaveLength(0);
	});
});
