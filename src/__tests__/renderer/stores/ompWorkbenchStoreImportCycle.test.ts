/**
 * ompWorkbenchStore and sessionStore import each other. When the cycle evaluates
 * ompWorkbenchStore first, sessionStore's export is still in its temporal dead
 * zone, and reading it throws. Loading the store then must not throw (it blocked
 * the renderer at boot), and the first action that adds state must still attach
 * the prune subscription once the export is ready.
 */

import { describe, it, expect, vi } from 'vitest';

describe('ompWorkbenchStore import cycle', () => {
	it('loads while sessionStore is uninitialized, and subscribes once it is', async () => {
		const subscribe = vi.fn();
		let ready = false;
		vi.doMock('../../../renderer/stores/sessionStore', () => ({
			get useSessionStore() {
				if (!ready)
					throw new ReferenceError("Cannot access 'useSessionStore' before initialization");
				return { subscribe, getState: () => ({ sessions: [] }) };
			},
		}));
		const { useOmpWorkbenchStore } = await import('../../../renderer/stores/ompWorkbenchStore');
		expect(subscribe).not.toHaveBeenCalled();
		ready = true;
		useOmpWorkbenchStore.getState().setTodoOverride('agent-1:tab-1', []);
		useOmpWorkbenchStore.getState().setTodoOverride('agent-1:tab-1', []);
		expect(subscribe).toHaveBeenCalledTimes(1);
		vi.doUnmock('../../../renderer/stores/sessionStore');
	});
});
