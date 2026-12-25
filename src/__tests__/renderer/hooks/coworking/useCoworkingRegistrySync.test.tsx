import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { useCoworkingRegistrySync } from '../../../../renderer/hooks/coworking/useCoworkingRegistrySync';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { createMockSession } from '../../../helpers';

describe('useCoworkingRegistrySync', () => {
	beforeEach(() => {
		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, coworking: false },
		}));
		useSessionStore.setState({ sessions: [] });
	});

	it('does not re-render its host component on session updates while coworking is disabled', () => {
		const onRender = vi.fn();
		function Host() {
			onRender();
			useCoworkingRegistrySync();
			return null;
		}

		render(<Host />);
		expect(onRender).toHaveBeenCalledTimes(1);

		act(() => {
			useSessionStore.setState({ sessions: [createMockSession({ id: 's-1' })] });
		});
		act(() => {
			useSessionStore.setState({ sessions: [createMockSession({ id: 's-1', name: 'Updated' })] });
		});

		expect(onRender).toHaveBeenCalledTimes(1);
	});
});
