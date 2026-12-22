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
import {
	useFeedbackDraftStore,
	type FeedbackDraft,
} from '../../../renderer/stores/feedbackDraftStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { captureException } from '../../../renderer/utils/sentry';
import { createMockSession } from '../../helpers/mockSession';
import { resetStore } from '../../helpers/resetStores';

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

	describe('open Feedback drafts', () => {
		/** Main forces the quit this long after `quitSavePending` (`QUIT_SAVE_TIMEOUT_MS`). */
		const MAIN_FORCES_QUIT_MS = 35_000;
		const drafts = {
			list: vi.fn(),
			save: vi.fn(),
			saveOpenForRestart: vi.fn(),
		};
		const makeDraft = (overrides: Partial<FeedbackDraft> = {}): FeedbackDraft => ({
			id: 'd1',
			suggestedName: 'Draft one',
			category: 'bug_report',
			summary: '',
			confidence: 0,
			agentType: 'claude-code',
			messages: [],
			attachments: [],
			inputDraft: '',
			includeDebugPackage: false,
			createdAt: 1,
			updatedAt: 1,
			...overrides,
		});

		beforeEach(() => {
			resetStore(useFeedbackDraftStore);
			useSessionStore.setState({ sessions: [] });
			registerSessionPersistenceFlush(async () => {
				steps.push('sessions');
			});
			drafts.list.mockResolvedValue({ drafts: [] });
			drafts.save.mockImplementation(async (draft: FeedbackDraft) => {
				steps.push(`own ${draft.inputDraft}`);
				return { draft: { ...draft, id: draft.id || 'minted' } };
			});
			drafts.saveOpenForRestart.mockImplementation(async () => {
				await Promise.resolve();
				steps.push('other windows');
				return { ok: true, revisions: {} };
			});
			window.maestro = {
				...window.maestro,
				feedback: { ...window.maestro.feedback, drafts },
			} as unknown as typeof window.maestro;
		});

		it('saves the draft in this window and in every other one before confirming', async () => {
			useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', inputDraft: 'mine' }));

			await saveSessionsAndConfirmQuit();

			expect(steps.slice(0, 2)).toEqual(['save-pending', 'sessions']);
			expect([...steps.slice(2, 4)].sort()).toEqual(['other windows', 'own mine']);
			expect(steps.slice(4)).toEqual(['confirm']);
			expect(captureException).not.toHaveBeenCalled();
		});

		it('asks the other windows when this one has no draft', async () => {
			await saveSessionsAndConfirmQuit();

			expect(steps).toEqual(['save-pending', 'sessions', 'other windows', 'confirm']);
			expect(drafts.save).not.toHaveBeenCalled();
		});

		it('saves what was typed while the sessions were being saved', async () => {
			const store = useFeedbackDraftStore.getState();
			store.setActiveDraft(makeDraft({ id: '', inputDraft: 'before' }));
			registerSessionPersistenceFlush(async () => {
				store.setActiveDraft(makeDraft({ id: '', inputDraft: 'before and after' }));
			});

			await saveSessionsAndConfirmQuit();

			expect(steps).toContain('own before and after');
			expect(steps).not.toContain('own before');
		});

		it('leaves the stored copy alone when this window holds nothing new', async () => {
			// Another window can have saved newer text into the same draft since.
			const store = useFeedbackDraftStore.getState();
			const stored = makeDraft({ inputDraft: 'older' });
			store.markResumed(stored);
			store.setActiveDraft(stored);

			await saveSessionsAndConfirmQuit();

			expect(drafts.save).toHaveBeenCalledTimes(1);
			expect(drafts.save).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1' }), {
				ifMissing: true,
			});
		});

		it.each([
			[
				'this window cannot save its draft',
				() => drafts.save.mockRejectedValue(new Error('disk full')),
			],
			[
				'another window cannot save its draft',
				() => drafts.saveOpenForRestart.mockResolvedValue({ ok: false, reason: 'save-failed' }),
			],
			[
				'the other windows cannot be asked',
				() => drafts.saveOpenForRestart.mockRejectedValue(new Error('no handler')),
			],
		])('still quits when %s, and reports it', async (_name, fail) => {
			useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', inputDraft: 'mine' }));
			fail();

			await saveSessionsAndConfirmQuit();

			expect(captureException).toHaveBeenCalledTimes(1);
			expect(confirmQuit).toHaveBeenCalledTimes(1);
		});

		it('quits before main forces it when the sessions and another window are both stuck', async () => {
			vi.useFakeTimers();
			try {
				useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', inputDraft: 'mine' }));
				registerSessionPersistenceFlush(() => new Promise(() => {}));
				drafts.saveOpenForRestart.mockReturnValue(new Promise(() => {}));
				const quit = saveSessionsAndConfirmQuit();

				await vi.advanceTimersByTimeAsync(QUIT_SAVE_MAX_MS);
				expect(steps).toContain('own mine');
				expect(confirmQuit).not.toHaveBeenCalled();

				await vi.advanceTimersByTimeAsync(MAIN_FORCES_QUIT_MS - QUIT_SAVE_MAX_MS - 1);
				expect(confirmQuit).toHaveBeenCalledTimes(1);
				await quit;
			} finally {
				vi.useRealTimers();
			}
		});
	});
});
