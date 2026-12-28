import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toggleRelaunchWhenIdle } from '../../../../renderer/components/QuickActionsModal/QuickActionsModal';
import { useRestartPendingStore } from '../../../../renderer/stores/restartPendingStore';

describe('toggleRelaunchWhenIdle', () => {
	const originalMaestro = window.maestro;
	const notifyToast = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		useRestartPendingStore.getState().clear();
	});

	afterEach(() => {
		useRestartPendingStore.getState().clear();
		window.maestro = originalMaestro;
	});

	it('drops a stale canRelaunch result when update mode was armed while pending', async () => {
		let resolveCheck!: (value: { success: boolean; error?: string }) => void;
		const canRelaunch = vi.fn(
			() =>
				new Promise<{ success: boolean; error?: string }>((resolve) => {
					resolveCheck = resolve;
				})
		);
		window.maestro = {
			...originalMaestro,
			app: { ...originalMaestro?.app, canRelaunch },
		} as typeof window.maestro;

		toggleRelaunchWhenIdle(notifyToast);
		expect(canRelaunch).toHaveBeenCalledTimes(1);

		useRestartPendingStore.getState().requestRestart('update', { downloadKind: 'update' });
		resolveCheck({ success: true });
		await Promise.resolve();
		await Promise.resolve();

		expect(useRestartPendingStore.getState().mode).toBe('update');
		expect(notifyToast).not.toHaveBeenCalled();
	});

	it('drops a stale canRelaunch refusal if another request was armed and cancelled', async () => {
		let resolveCheck!: (value: { success: boolean; error?: string }) => void;
		const canRelaunch = vi.fn(
			() =>
				new Promise<{ success: boolean; error?: string }>((resolve) => {
					resolveCheck = resolve;
				})
		);
		window.maestro = {
			...originalMaestro,
			app: { ...originalMaestro?.app, canRelaunch },
		} as typeof window.maestro;

		toggleRelaunchWhenIdle(notifyToast);
		useRestartPendingStore.getState().requestRestart('update');
		useRestartPendingStore.getState().cancel();

		resolveCheck({ success: false, error: 'Not packaged' });
		await Promise.resolve();
		await Promise.resolve();

		expect(useRestartPendingStore.getState().mode).toBeNull();
		expect(notifyToast).not.toHaveBeenCalled();
	});
});
