import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useQuitWhenIdle } from '../../../renderer/hooks/useQuitWhenIdle';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import { useQuitWhenIdleStore } from '../../../renderer/stores/quitWhenIdleStore';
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
});
