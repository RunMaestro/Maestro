import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCoworkingRegistrySync } from '../../../../renderer/hooks/coworking/useCoworkingRegistrySync';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { createMockSession } from '../../../helpers/mockSession';

const setCoworking = (coworking: boolean) =>
	useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, coworking } }));

describe('useCoworkingRegistrySync', () => {
	const bridge = {
		syncSessionTerminals: vi.fn().mockResolvedValue(undefined),
		syncSessionBrowsers: vi.fn().mockResolvedValue(undefined),
		removeSession: vi.fn().mockResolvedValue(undefined),
	};
	let previousBridge: unknown;

	beforeEach(() => {
		vi.clearAllMocks();
		previousBridge = window.maestro.coworking;
		Object.assign(window.maestro, { coworking: bridge });
		useSessionStore.setState({ sessions: [createMockSession({ id: 'a' })] });
	});
	afterEach(() => {
		setCoworking(false);
		Object.assign(window.maestro, { coworking: previousBridge });
	});

	/** Counts how often the component that owns the hook (MainPanel) has to render. */
	function renderCounted() {
		let renders = 0;
		renderHook(() => {
			renders++;
			useCoworkingRegistrySync();
		});
		return () => renders;
	}

	it('does not render its owner on agent updates while Coworking is off', () => {
		setCoworking(false);
		const renders = renderCounted();
		const before = renders();
		for (let i = 0; i < 5; i++) {
			act(() => useSessionStore.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x })) })));
		}
		expect(renders()).toBe(before);
	});

	it('sends the agents of the moment when it is turned on, and removes them when turned off', async () => {
		setCoworking(false);
		renderCounted();
		act(() => useSessionStore.setState({ sessions: [createMockSession({ id: 'b' })] }));
		act(() => setCoworking(true));
		await waitFor(
			() => expect(bridge.syncSessionTerminals.mock.calls.map(([id]) => id)).toEqual(['b']),
			{ interval: 5 }
		);
		act(() => setCoworking(false));
		await waitFor(() => expect(bridge.removeSession).toHaveBeenCalledWith('b'), { interval: 5 });
	});
});
