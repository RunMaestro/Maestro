import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useQuitWhenIdle } from '../../../renderer/hooks/useQuitWhenIdle';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import {
	isQueueHeldForQuit,
	useQuitWhenIdleStore,
} from '../../../renderer/stores/quitWhenIdleStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { Session } from '../../../renderer/types';
import { useRestartPendingStore } from '../../../renderer/stores/restartPendingStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { collectActiveOperations } from '../../../renderer/utils/collectActiveOperations';

vi.mock('../../../renderer/utils/collectActiveOperations', () => ({
	collectActiveOperations: vi.fn(),
}));

describe('useQuitWhenIdle', () => {
	const confirmQuit = vi.fn();
	const setQuitQueueHold = vi.fn();
	const originalMaestro = window.maestro;

	beforeEach(() => {
		vi.clearAllMocks();
		window.maestro = {
			...originalMaestro,
			app: { ...originalMaestro?.app, confirmQuit, setQuitQueueHold },
		} as typeof window.maestro;
	});

	afterEach(() => {
		registerSessionPersistenceFlush(null);
		useQuitWhenIdleStore.getState().cancel();
		useQuitWhenIdleStore.getState().setQuitting(false);
		useSessionStore.setState({ sessions: [] });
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

	it('keeps the queues held until the quit that held them is saved', async () => {
		vi.mocked(collectActiveOperations).mockResolvedValue({
			hasActiveOperations: false,
		} as Awaited<ReturnType<typeof collectActiveOperations>>);
		let finishSave: () => void = () => {};
		const save = vi.fn(() => new Promise<void>((resolve) => (finishSave = resolve)));
		registerSessionPersistenceFlush(save);

		useQuitWhenIdleStore.getState().arm({ holdQueue: true });
		renderHook(() => useQuitWhenIdle());

		await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(isQueueHeldForQuit()).toBe(true);
		// Another window's late cancel must not start a turn this quit would cut.
		useQuitWhenIdleStore.getState().applyQueueHold(false);
		expect(isQueueHeldForQuit()).toBe(true);

		finishSave();
		await vi.waitFor(() => expect(confirmQuit).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(isQueueHeldForQuit()).toBe(true);
	});

	it('waits for a consult the held turn asked for', async () => {
		vi.mocked(collectActiveOperations).mockResolvedValue({
			hasActiveOperations: false,
		} as Awaited<ReturnType<typeof collectActiveOperations>>);
		const waiting = { id: 'q1', tabId: 't1', awaitingConsult: {} };
		useSessionStore.setState({
			sessions: [{ id: 's1', executionQueue: [waiting] }] as unknown as Session[],
		});

		useQuitWhenIdleStore.getState().arm({ holdQueue: true });
		renderHook(() => useQuitWhenIdle());
		await vi.waitFor(() => expect(collectActiveOperations).toHaveBeenCalled(), { interval: 5 });
		await Promise.resolve();

		expect(useQuitWhenIdleStore.getState().armed).toBe(true);
		expect(confirmQuit).not.toHaveBeenCalled();
	});

	it('shares the hold with the other windows, and ends the quit when one of them cancels', () => {
		useQuitWhenIdleStore.getState().arm({ holdQueue: true });
		expect(setQuitQueueHold).toHaveBeenLastCalledWith(true);

		useQuitWhenIdleStore.getState().applyQueueHold(false);
		expect(useQuitWhenIdleStore.getState()).toMatchObject({ armed: false, queueHeld: false });
		// The window that asked still holds its queues until this release reaches it.
		expect(setQuitQueueHold).toHaveBeenLastCalledWith(false);
	});

	it('holds its queues again when it reloads while the held quit saves', async () => {
		window.maestro.app.getQuitQueueHold = vi.fn().mockResolvedValue(true);
		renderHook(() => useQuitWhenIdle());

		// A hold left over from a lost quit goes; main keeps one whose quit already saves.
		expect(setQuitQueueHold).toHaveBeenCalledWith(false);
		await vi.waitFor(() => expect(isQueueHeldForQuit()).toBe(true), { interval: 5 });
	});

	it('only asks the window that armed the quit when another window cancels', () => {
		const { applyQueueHold, cancel } = useQuitWhenIdleStore.getState();
		applyQueueHold(true);

		cancel();
		expect(setQuitQueueHold).toHaveBeenLastCalledWith(false);
		// The quit may be saving already: a queue released here would start a turn it cuts.
		expect(isQueueHeldForQuit()).toBe(true);

		applyQueueHold(false);
		expect(isQueueHeldForQuit()).toBe(false);
		expect(setQuitQueueHold).toHaveBeenCalledTimes(1);
	});

	it('releases the queues when Quit when idle replaces the held quit', () => {
		useQuitWhenIdleStore.getState().arm({ holdQueue: true });
		useQuitWhenIdleStore.getState().arm();
		expect(useQuitWhenIdleStore.getState()).toMatchObject({ armed: true, queueHeld: false });
		expect(setQuitQueueHold).toHaveBeenLastCalledWith(false);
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
