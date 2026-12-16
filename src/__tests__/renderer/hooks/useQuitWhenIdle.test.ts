import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useQuitWhenIdle } from '../../../renderer/hooks/useQuitWhenIdle';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import { useQuitWhenIdleStore } from '../../../renderer/stores/quitWhenIdleStore';
import { useRestartPendingStore } from '../../../renderer/stores/restartPendingStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { collectActiveOperations } from '../../../renderer/utils/collectActiveOperations';

vi.mock('../../../renderer/utils/collectActiveOperations', () => ({
	collectActiveOperations: vi.fn(),
}));

describe('useQuitWhenIdle', () => {
	const confirmQuit = vi.fn();
	const originalMaestro = window.maestro;

	beforeEach(() => {
		vi.clearAllMocks();
		window.maestro = {
			...originalMaestro,
			app: { ...originalMaestro?.app, confirmQuit },
		} as typeof window.maestro;
	});

	afterEach(() => {
		registerSessionPersistenceFlush(null);
		useQuitWhenIdleStore.getState().cancel();
		useQuitWhenIdleStore.getState().setQuitting(false);
		useRestartPendingStore.getState().clear();
		useNotificationStore.setState({ toasts: [] });
		window.maestro = originalMaestro;
	});

	it('saves the reply that made the app idle before it quits', async () => {
		vi.mocked(collectActiveOperations).mockResolvedValue({
			hasActiveOperations: false,
		} as Awaited<ReturnType<typeof collectActiveOperations>>);
		let finishSave: () => void = () => {};
		const save = vi.fn(() => new Promise<void>((resolve) => (finishSave = resolve)));
		registerSessionPersistenceFlush(save);

		useQuitWhenIdleStore.getState().arm();
		renderHook(() => useQuitWhenIdle());

		await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(confirmQuit).not.toHaveBeenCalled();

		finishSave();
		await vi.waitFor(() => expect(confirmQuit).toHaveBeenCalledTimes(1), { interval: 5 });
	});

	it('refuses a restart request with a toast while an idle quit is saving', async () => {
		vi.mocked(collectActiveOperations).mockResolvedValue({
			hasActiveOperations: false,
		} as Awaited<ReturnType<typeof collectActiveOperations>>);
		let finishSave: () => void = () => {};
		const save = vi.fn(() => new Promise<void>((resolve) => (finishSave = resolve)));
		registerSessionPersistenceFlush(save);

		useQuitWhenIdleStore.getState().arm();
		renderHook(() => useQuitWhenIdle());

		await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(useQuitWhenIdleStore.getState().quitting).toBe(true);

		// A restart requested while quitApp() is saving must be refused with a toast.
		useRestartPendingStore.getState().requestRestart('relaunch');
		expect(useRestartPendingStore.getState().mode).toBeNull();
		expect(useNotificationStore.getState().toasts.at(-1)?.title).toBe('Quit Already In Progress');

		finishSave();
		await vi.waitFor(() => expect(confirmQuit).toHaveBeenCalledTimes(1), { interval: 5 });
		await vi.waitFor(() => expect(useQuitWhenIdleStore.getState().quitting).toBe(false), {
			interval: 5,
		});
	});
});
