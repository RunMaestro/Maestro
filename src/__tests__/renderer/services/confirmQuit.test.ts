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
			checkOpenForRestart: vi.fn(),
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
			// Closes the editor, so a save an earlier test left stuck does not hold this one.
			useFeedbackDraftStore.getState().reset();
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
			drafts.checkOpenForRestart.mockReset().mockResolvedValue('unchanged');
			window.maestro = {
				...window.maestro,
				feedback: { ...window.maestro.feedback, drafts },
			} as unknown as typeof window.maestro;
		});

		afterEach(() => {
			useFeedbackDraftStore.getState().releaseRestartPause();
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

		describe('at the saved-draft limit', () => {
			const LIMIT = 30;
			/** Drafts no window has open, newest first, to fill the list up to the limit. */
			const closed = (count: number) => Array.from({ length: count }, (_, i) => `closed-${i}`);
			let stored: string[];
			/** The stored drafts the other windows hold with nothing new in them. */
			let othersHold: string[];
			let othersNew: string[];

			/** What main does: newest first, and the oldest past the limit are dropped. */
			const put = (id: string) => {
				stored = [id, ...stored.filter((other) => other !== id)].slice(0, LIMIT);
			};

			beforeEach(() => {
				othersHold = [];
				othersNew = [];
				drafts.save.mockImplementation(
					async (draft: FeedbackDraft, options?: { ifMissing?: boolean }) => {
						if (options?.ifMissing && stored.includes(draft.id)) return { draft, kept: true };
						put(draft.id);
						return { draft };
					}
				);
				drafts.saveOpenForRestart.mockImplementation(async () => {
					await Promise.resolve();
					for (const id of othersNew.splice(0)) {
						put(id);
						othersHold.push(id);
					}
					for (const id of othersHold) if (!stored.includes(id)) put(id);
					return { ok: true, revisions: {} };
				});
				drafts.checkOpenForRestart.mockImplementation(
					async (_revisions: unknown, ownDraftId: string | null) =>
						[...othersHold, ...(ownDraftId ? [ownDraftId] : [])].every((id) => stored.includes(id))
							? 'unchanged'
							: 'missing'
				);
			});

			const holdUnchanged = (id: string) => {
				const store = useFeedbackDraftStore.getState();
				const draft = makeDraft({ id });
				store.markResumed(draft);
				store.setActiveDraft(draft);
			};

			it("puts this window's draft back when another window's save drops it", async () => {
				stored = [...closed(29), 'mine'];
				othersNew = ['new'];
				holdUnchanged('mine');

				await saveSessionsAndConfirmQuit();

				expect(stored).toEqual(expect.arrayContaining(['mine', 'new']));
				expect(captureException).not.toHaveBeenCalled();
				expect(confirmQuit).toHaveBeenCalledTimes(1);
			});

			it('keeps going when putting one draft back drops another that is open', async () => {
				stored = [...closed(28), 'theirs', 'mine'];
				othersHold = ['theirs'];
				othersNew = ['new'];
				holdUnchanged('mine');

				await saveSessionsAndConfirmQuit();

				expect(stored).toHaveLength(LIMIT);
				expect(stored).toEqual(expect.arrayContaining(['mine', 'new', 'theirs']));
				expect(captureException).not.toHaveBeenCalled();
			});

			it('keeps every draft when each one put back drops the next', async () => {
				stored = [...closed(26), 'mine', 'theirs-1', 'theirs-2', 'theirs-3'];
				othersHold = ['theirs-1', 'theirs-2', 'theirs-3'];
				othersNew = ['new'];
				holdUnchanged('mine');

				await saveSessionsAndConfirmQuit();

				expect(stored).toEqual(
					expect.arrayContaining(['mine', 'new', 'theirs-1', 'theirs-2', 'theirs-3'])
				);
				expect(captureException).not.toHaveBeenCalled();
			});

			it('keeps every draft when the open ones fill the whole list', async () => {
				// The most rounds a list that fits can take: each puts back one draft.
				othersHold = Array.from({ length: LIMIT - 2 }, (_, i) => `theirs-${i}`);
				stored = [...closed(1), 'mine', ...othersHold];
				const open = ['mine', 'new', ...othersHold];
				othersNew = ['new'];
				holdUnchanged('mine');

				await saveSessionsAndConfirmQuit();

				expect([...stored].sort()).toEqual([...open].sort());
				expect(captureException).not.toHaveBeenCalled();
			});

			it('still quits, and reports it, when more drafts are open than can be stored', async () => {
				othersHold = Array.from({ length: 29 }, (_, i) => `theirs-${i}`);
				stored = [...othersHold, 'mine'];
				othersNew = ['new'];
				holdUnchanged('mine');

				await saveSessionsAndConfirmQuit();

				expect(drafts.saveOpenForRestart).toHaveBeenCalledTimes(LIMIT);
				expect(captureException).toHaveBeenCalledTimes(1);
				expect(confirmQuit).toHaveBeenCalledTimes(1);
			});
		});

		describe('text typed while the quit waits for the other windows', () => {
			const type = (inputDraft: string) => {
				const { activeDraft, setActiveDraft } = useFeedbackDraftStore.getState();
				setActiveDraft({ ...activeDraft!, inputDraft });
			};

			it('is saved once they answer', async () => {
				useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', inputDraft: 'one' }));
				drafts.saveOpenForRestart.mockImplementationOnce(async () => {
					await vi.waitFor(() => expect(steps).toContain('own one'), { interval: 1 });
					type('one two');
					return { ok: true, revisions: {} };
				});

				await saveSessionsAndConfirmQuit();

				expect(steps.filter((step) => step.startsWith('own'))).toEqual(['own one', 'own one two']);
				expect(steps.at(-1)).toBe('confirm');
				expect(drafts.save).toHaveBeenLastCalledWith(
					expect.objectContaining({ id: 'minted' }),
					expect.objectContaining({ baseUpdatedAt: expect.any(Number) })
				);
				expect(captureException).not.toHaveBeenCalled();
			});

			it.each([
				['never answers', () => new Promise(() => {})],
				['cannot save', async () => ({ ok: false, reason: 'save-failed' })],
			])('is saved when another window %s', async (_name, answer) => {
				vi.useFakeTimers();
				try {
					useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', inputDraft: 'one' }));
					drafts.saveOpenForRestart.mockImplementation(async () => {
						await new Promise((resolve) => setTimeout(resolve, 5));
						type('one two');
						return answer();
					});
					const quit = saveSessionsAndConfirmQuit();

					await vi.advanceTimersByTimeAsync(4_000);
					await quit;

					expect(steps.slice(-2)).toEqual(['own one two', 'confirm']);
					expect(captureException).toHaveBeenCalledTimes(1);
				} finally {
					vi.useRealTimers();
				}
			});
		});

		describe('once the time for the other windows is up', () => {
			const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
			const type = (inputDraft: string) => {
				const { activeDraft, setActiveDraft } = useFeedbackDraftStore.getState();
				setActiveDraft({ ...activeDraft!, inputDraft });
			};
			/** What main does: a save whose base is no longer the stored stamp becomes a second draft. */
			let rows: Map<string, { text: string; updatedAt: number }>;
			let saveTakes: number[];

			beforeEach(() => {
				vi.useFakeTimers();
				rows = new Map([['d1', { text: 'stored', updatedAt: 1 }]]);
				saveTakes = [];
				drafts.save.mockImplementation(
					async (
						draft: FeedbackDraft,
						options?: { ifMissing?: boolean; baseUpdatedAt?: number }
					) => {
						await after(saveTakes.shift() ?? 0);
						const row = rows.get(draft.id);
						if (options?.ifMissing && row) return { draft: { ...draft, ...row }, kept: true };
						const id = row && row.updatedAt !== options?.baseUpdatedAt ? 'duplicate' : draft.id;
						const updatedAt = (row?.updatedAt ?? 0) + 1;
						rows.set(id, { text: draft.inputDraft, updatedAt });
						return { draft: { ...draft, id, updatedAt } };
					}
				);
				const stored = makeDraft({ inputDraft: 'stored' });
				useFeedbackDraftStore.getState().markResumed(stored);
				useFeedbackDraftStore.getState().setActiveDraft(stored);
			});

			afterEach(() => {
				vi.useRealTimers();
			});

			it('stores the draft once when the other window answers during the last save', async () => {
				type('one');
				drafts.saveOpenForRestart.mockImplementation(async () => {
					await after(3_100);
					return { ok: true, revisions: {} };
				});
				saveTakes = [0, 400];
				const quit = saveSessionsAndConfirmQuit();
				await vi.advanceTimersByTimeAsync(1_000);
				type('one two');

				await vi.advanceTimersByTimeAsync(9_000);
				await quit;

				expect([...rows]).toEqual([['d1', expect.objectContaining({ text: 'one two' })]]);
				// Nor does the loop that ran out of time ask the other windows again.
				expect(drafts.saveOpenForRestart).toHaveBeenCalledTimes(1);
			});

			it('stores the draft once when its first save is still running', async () => {
				type('one');
				saveTakes = [3_300];

				const quit = saveSessionsAndConfirmQuit();
				await vi.advanceTimersByTimeAsync(10_000);
				await quit;

				expect([...rows]).toEqual([['d1', expect.objectContaining({ text: 'one' })]]);
				expect(confirmQuit).toHaveBeenCalledTimes(1);
			});

			it('takes no typing from the last save until the app has exited', async () => {
				const paused = () => useFeedbackDraftStore.getState().restartPaused;
				const pausedAtSave: boolean[] = [];
				const save = drafts.save.getMockImplementation()!;
				drafts.save.mockImplementation((...args: Parameters<typeof save>) => {
					pausedAtSave.push(paused());
					return save(...args);
				});
				type('one');
				drafts.saveOpenForRestart.mockReturnValue(new Promise(() => {}));
				const quit = saveSessionsAndConfirmQuit();
				await vi.advanceTimersByTimeAsync(2_999);
				// Still open for typing while a later save will pick it up.
				expect(paused()).toBe(false);

				await vi.advanceTimersByTimeAsync(10);
				await quit;
				expect(pausedAtSave).toEqual([false, true]);

				// Main exits within 8 seconds, remote writes included.
				await vi.advanceTimersByTimeAsync(8_000);
				expect(paused()).toBe(true);
			});
		});

		it('takes no typing once every draft is confirmed stored', async () => {
			let pausedAtConfirm: boolean | undefined;
			confirmQuit.mockImplementationOnce(() => {
				pausedAtConfirm = useFeedbackDraftStore.getState().restartPaused;
				return steps.push('confirm');
			});
			useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', inputDraft: 'mine' }));

			await saveSessionsAndConfirmQuit();

			expect(pausedAtConfirm).toBe(true);
		});

		it("quits within 4 seconds when this window's save is stuck too", async () => {
			vi.useFakeTimers();
			try {
				useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ inputDraft: 'mine' }));
				drafts.save.mockReturnValue(new Promise(() => {}));
				drafts.saveOpenForRestart.mockReturnValue(new Promise(() => {}));
				const quit = saveSessionsAndConfirmQuit();

				await vi.advanceTimersByTimeAsync(4_000);

				expect(confirmQuit).toHaveBeenCalledTimes(1);
				expect(captureException).toHaveBeenCalledTimes(1);
				await quit;
			} finally {
				vi.useRealTimers();
			}
		});

		it("lets the other windows finish when this window's save fails", async () => {
			useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', inputDraft: 'mine' }));
			drafts.save.mockRejectedValue(new Error('disk full'));
			let answer = () => {};
			drafts.saveOpenForRestart.mockImplementation(async () => {
				await new Promise<void>((resolve) => (answer = resolve));
				steps.push('other windows');
				return { ok: true, revisions: {} };
			});

			const quit = saveSessionsAndConfirmQuit();
			// This window's save has failed; the other windows are still at work.
			await vi.waitFor(() => expect(useFeedbackDraftStore.getState().saveError).not.toBeNull(), {
				interval: 1,
			});
			expect(confirmQuit).not.toHaveBeenCalled();
			answer();
			await quit;

			expect(steps.slice(-2)).toEqual(['other windows', 'confirm']);
			expect(captureException).toHaveBeenCalledTimes(1);
		});

		it('does not wait for a reply still on its way into a draft', async () => {
			drafts.checkOpenForRestart.mockResolvedValue('busy');

			await saveSessionsAndConfirmQuit();

			expect(captureException).not.toHaveBeenCalled();
			expect(confirmQuit).toHaveBeenCalledTimes(1);
		});

		it('saves again when a reply lands in a draft just after its save', async () => {
			drafts.checkOpenForRestart.mockResolvedValueOnce('busy');

			await saveSessionsAndConfirmQuit();

			expect(drafts.saveOpenForRestart).toHaveBeenCalledTimes(2);
		});

		it('saves again when a draft changed after its save', async () => {
			drafts.checkOpenForRestart.mockResolvedValueOnce('changed');

			await saveSessionsAndConfirmQuit();

			expect(drafts.saveOpenForRestart).toHaveBeenCalledTimes(2);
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
			[
				'the other windows cannot be checked',
				() => drafts.checkOpenForRestart.mockRejectedValue(new Error('no handler')),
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
