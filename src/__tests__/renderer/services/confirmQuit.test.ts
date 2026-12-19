import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	QUIT_SAVE_MAX_MS,
	flushSessionsBeforeQuit,
	saveSessionsAndConfirmQuit,
} from '../../../renderer/services/confirmQuit';
import {
	registerBatchedOutputFlush,
	registerSessionPersistenceFlush,
} from '../../../renderer/services/sessionPersistenceFlush';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { captureException } from '../../../renderer/utils/sentry';
import { createMockSession } from '../../helpers/mockSession';

vi.mock('../../../renderer/utils/sentry', () => ({ captureException: vi.fn() }));

describe('saveSessionsAndConfirmQuit', () => {
	const steps: string[] = [];
	const confirmQuit = vi.fn(() => steps.push('confirm'));
	const quitSavePending = vi.fn(() => steps.push('save-pending'));
	const originalMaestro = window.maestro;

	beforeEach(() => {
		steps.length = 0;
		vi.clearAllMocks();
		window.maestro = {
			...originalMaestro,
			app: { ...originalMaestro?.app, confirmQuit, quitSavePending },
		} as typeof window.maestro;
	});

	afterEach(() => {
		registerBatchedOutputFlush(null);
		registerSessionPersistenceFlush(null);
		window.maestro = originalMaestro;
	});

	it('tells main to wait, saves the sessions with any held output, then confirms', async () => {
		const before = createMockSession({ id: 'agent-1', name: 'before the reply' });
		const after = { ...before, name: 'with the reply' };
		useSessionStore.setState({ sessions: [before] });
		registerBatchedOutputFlush(() => {
			steps.push('output');
			useSessionStore.setState({ sessions: [after] });
		});
		registerSessionPersistenceFlush(async (sessions) => {
			await Promise.resolve();
			steps.push(`save ${sessions?.[0].name}`);
		});

		await saveSessionsAndConfirmQuit();

		expect(steps).toEqual(['save-pending', 'output', 'save with the reply', 'confirm']);
	});

	it('still quits when the save fails, and reports it', async () => {
		const failure = new Error('disk full');
		registerSessionPersistenceFlush(() => Promise.reject(failure));

		await saveSessionsAndConfirmQuit();

		expect(captureException).toHaveBeenCalledWith(failure, expect.anything());
		expect(confirmQuit).toHaveBeenCalledTimes(1);
	});

	it('still quits when the save resolves false, and reports it', async () => {
		registerSessionPersistenceFlush(() => Promise.resolve(false));

		await saveSessionsAndConfirmQuit();

		expect(captureException).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'Session save failed before quit' }),
			expect.anything()
		);
		expect(confirmQuit).toHaveBeenCalledTimes(1);
	});

	it('waits for a slow save, but not for one that never finishes', async () => {
		vi.useFakeTimers();
		try {
			registerSessionPersistenceFlush(() => new Promise(() => {}));
			const quit = saveSessionsAndConfirmQuit();

			await vi.advanceTimersByTimeAsync(QUIT_SAVE_MAX_MS - 1);
			expect(confirmQuit).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(1);
			await quit;
			expect(captureException).toHaveBeenCalledTimes(1);
			expect(confirmQuit).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('returns ok: false from flushSessionsBeforeQuit on failure while explicit quit stays fail-open', async () => {
		const failure = new Error('disk full');
		registerSessionPersistenceFlush(() => Promise.reject(failure));

		const flushResult = await flushSessionsBeforeQuit();
		expect(flushResult).toEqual({ ok: false, error: failure });

		await saveSessionsAndConfirmQuit();
		expect(confirmQuit).toHaveBeenCalledTimes(1);
	});
});
