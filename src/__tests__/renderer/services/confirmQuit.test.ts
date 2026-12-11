import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveSessionsAndConfirmQuit } from '../../../renderer/services/confirmQuit';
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
	const originalMaestro = window.maestro;

	beforeEach(() => {
		steps.length = 0;
		vi.clearAllMocks();
		window.maestro = {
			...originalMaestro,
			app: { ...originalMaestro?.app, confirmQuit },
		} as typeof window.maestro;
	});

	afterEach(() => {
		registerBatchedOutputFlush(null);
		registerSessionPersistenceFlush(null);
		window.maestro = originalMaestro;
	});

	it('lands held output, saves the sessions that include it, then confirms', async () => {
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

		expect(steps).toEqual(['output', 'save with the reply', 'confirm']);
	});

	it('still quits when the save fails, and reports it', async () => {
		const failure = new Error('disk full');
		registerSessionPersistenceFlush(() => Promise.reject(failure));

		await saveSessionsAndConfirmQuit();

		expect(captureException).toHaveBeenCalledWith(failure, expect.anything());
		expect(confirmQuit).toHaveBeenCalledTimes(1);
	});
});
