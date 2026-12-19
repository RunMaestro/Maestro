import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useAutoInstallUpdates } from '../../../../renderer/hooks/ui/useAutoInstallUpdates';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useBatchStore } from '../../../../renderer/stores/batchStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { createMockSession } from '../../../helpers/mockSession';

/**
 * The hook restarts the app on its own, so the tests pin when it must NOT:
 * the setting off, an interactive turn in flight, and a rollback download.
 */

type Status = { status: string; info?: { version: string } };

let statusListener: ((status: Status) => void) | null = null;
const updates = {
	install: vi.fn(),
	getStatus: vi.fn(),
	onStatus: vi.fn((cb: (status: Status) => void) => {
		statusListener = cb;
		return () => {
			statusListener = null;
		};
	}),
};

function enable(enabled = true): void {
	useSettingsStore.setState({
		settingsLoaded: true,
		autoInstallUpdates: enabled,
		autoInstallUpdatesMaxWaitHours: 6,
		encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, maestroCue: false },
	});
}

beforeEach(() => {
	vi.stubGlobal('__APP_VERSION__', '1.0.0');
	statusListener = null;
	updates.install.mockReset().mockResolvedValue(undefined);
	updates.getStatus
		.mockReset()
		.mockResolvedValue({ status: 'downloaded', info: { version: '1.1.0' } });
	updates.onStatus.mockClear();
	Object.assign(window.maestro, { updates });
	useBatchStore.setState({ batchRunStates: {} });
	useSessionStore.setState({ sessions: [] });
	enable();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('useAutoInstallUpdates', () => {
	it('restarts into a downloaded update when nothing is running', async () => {
		renderHook(() => useAutoInstallUpdates());
		await waitFor(() => expect(updates.install).toHaveBeenCalledTimes(1));
	});

	it('does nothing while the setting is off', async () => {
		enable(false);
		renderHook(() => useAutoInstallUpdates());
		await act(async () => {});
		expect(updates.getStatus).not.toHaveBeenCalled();
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('never installs a downloaded rollback', async () => {
		updates.getStatus.mockResolvedValue({ status: 'downloaded', info: { version: '0.9.0' } });
		renderHook(() => useAutoInstallUpdates());
		await act(async () => {});
		expect(updates.install).not.toHaveBeenCalled();
	});

	it('waits for an interactive turn, then restarts once it ends', async () => {
		useSessionStore.setState({ sessions: [createMockSession({ id: 'a', state: 'busy' })] });
		const { rerender } = renderHook(() => useAutoInstallUpdates());
		await act(async () => {});
		expect(updates.install).not.toHaveBeenCalled();

		act(() => {
			useSessionStore.setState({ sessions: [createMockSession({ id: 'a', state: 'idle' })] });
		});
		rerender();
		await waitFor(() => expect(updates.install).toHaveBeenCalledTimes(1));
	});

	it('arms when a download finishes after mount', async () => {
		updates.getStatus.mockResolvedValue({ status: 'downloading' });
		renderHook(() => useAutoInstallUpdates());
		await act(async () => {});
		expect(updates.install).not.toHaveBeenCalled();

		act(() => statusListener?.({ status: 'downloaded', info: { version: '1.1.0' } }));
		await waitFor(() => expect(updates.install).toHaveBeenCalledTimes(1));
	});

	it('resets restartingRef after a late install error so a later downloaded update installs', async () => {
		updates.getStatus.mockResolvedValue({ status: 'downloaded', info: { version: '1.1.0' } });
		renderHook(() => useAutoInstallUpdates());
		await waitFor(() => expect(updates.install).toHaveBeenCalledTimes(1));

		// Late asynchronous installer error arrives after updates.install() returned accepted: true.
		act(() => statusListener?.({ status: 'error' }));
		await act(async () => {});

		// A later downloaded update must be able to install instead of staying stuck.
		act(() => statusListener?.({ status: 'downloaded', info: { version: '1.2.0' } }));
		await waitFor(() => expect(updates.install).toHaveBeenCalledTimes(2));
	});
});
