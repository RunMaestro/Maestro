import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetStore } from '../../helpers/resetStores';
import {
	hasUnsavedFeedbackDraft,
	heldStoredDraftId,
	useFeedbackDraftStore,
	type FeedbackDraft,
} from '../../../renderer/stores/feedbackDraftStore';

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

describe('feedbackDraftStore', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetStore(useFeedbackDraftStore);
		window.maestro.feedback.drafts.list.mockResolvedValue({ drafts: [] });
		window.maestro.feedback.drafts.save.mockImplementation((draft: FeedbackDraft) =>
			Promise.resolve({ draft })
		);
		window.maestro.feedback.drafts.delete.mockResolvedValue({});
	});

	it('counts a content change as an edit but not a re-serialize that only stamps the saved id', () => {
		const store = useFeedbackDraftStore.getState();
		const messages: FeedbackDraft['messages'] = [];
		const attachments: FeedbackDraft['attachments'] = [];
		store.setActiveDraft(makeDraft({ id: '', messages, attachments, inputDraft: 'hello' }));
		const afterFirst = useFeedbackDraftStore.getState().draftRevision;

		// The editor rebuilds the snapshot after the first save stamps the id,
		// with fresh timestamps and the same content: not an edit.
		store.setActiveDraft(
			makeDraft({
				id: 'saved-1',
				messages,
				attachments,
				inputDraft: 'hello',
				createdAt: 2,
				updatedAt: 2,
			})
		);
		expect(useFeedbackDraftStore.getState().draftRevision).toBe(afterFirst);

		// Typing is an edit.
		store.setActiveDraft(
			makeDraft({ id: 'saved-1', messages, attachments, inputDraft: 'hello there' })
		);
		expect(useFeedbackDraftStore.getState().draftRevision).toBe(afterFirst + 1);

		// Clearing the editor is an edit too.
		store.setActiveDraft(null);
		expect(useFeedbackDraftStore.getState().draftRevision).toBe(afterFirst + 2);
	});

	it('loadDrafts populates the drafts list from the IPC bridge', async () => {
		const draft = makeDraft();
		window.maestro.feedback.drafts.list.mockResolvedValue({ drafts: [draft] });

		await useFeedbackDraftStore.getState().loadDrafts();

		expect(window.maestro.feedback.drafts.list).toHaveBeenCalled();
		expect(useFeedbackDraftStore.getState().drafts).toEqual([draft]);
	});

	it('saveDraft persists, refreshes the list, and tracks the active id', async () => {
		const draft = makeDraft({ id: 'saved-1' });
		window.maestro.feedback.drafts.save.mockResolvedValue({ draft });
		window.maestro.feedback.drafts.list.mockResolvedValue({ drafts: [draft] });

		const id = await useFeedbackDraftStore.getState().saveDraft(draft);

		expect(window.maestro.feedback.drafts.save).toHaveBeenCalledWith(draft);
		expect(window.maestro.feedback.drafts.list).toHaveBeenCalled();
		expect(id).toBe('saved-1');
		expect(useFeedbackDraftStore.getState().activeDraftId).toBe('saved-1');
		expect(useFeedbackDraftStore.getState().drafts).toEqual([draft]);
	});

	it('deleteDraft removes via IPC, refreshes, and clears a matching active id', async () => {
		useFeedbackDraftStore.setState({ activeDraftId: 'd1' });
		window.maestro.feedback.drafts.list.mockResolvedValue({ drafts: [] });

		await useFeedbackDraftStore.getState().deleteDraft('d1');

		expect(window.maestro.feedback.drafts.delete).toHaveBeenCalledWith('d1');
		expect(window.maestro.feedback.drafts.list).toHaveBeenCalled();
		expect(useFeedbackDraftStore.getState().drafts).toEqual([]);
		expect(useFeedbackDraftStore.getState().activeDraftId).toBeNull();
	});

	it('reset clears the ephemeral session flags but preserves the persisted drafts', () => {
		const drafts = [makeDraft()];
		useFeedbackDraftStore.setState({
			isMinimized: true,
			hasDraft: true,
			drafts,
			activeDraftId: 'd1',
			activeDraft: drafts[0],
			resumeDraftId: 'd1',
		});

		useFeedbackDraftStore.getState().reset();

		const state = useFeedbackDraftStore.getState();
		expect(state.isMinimized).toBe(false);
		expect(state.hasDraft).toBe(false);
		expect(state.activeDraftId).toBeNull();
		expect(state.activeDraft).toBeNull();
		expect(state.resumeDraftId).toBeNull();
		// The persisted drafts list must survive a reset so it stays resumable.
		expect(state.drafts).toEqual(drafts);
	});

	it('saveActiveDraftForRestart writes out whatever the open editor holds', async () => {
		const snapshot = makeDraft({ id: '', inputDraft: 'half-written report' });
		useFeedbackDraftStore.setState({ activeDraft: snapshot });
		window.maestro.feedback.drafts.save.mockResolvedValue({ draft: makeDraft({ id: 'quit-1' }) });

		const saved = await useFeedbackDraftStore.getState().saveActiveDraftForRestart();

		expect(saved).toBe(true);
		expect(useFeedbackDraftStore.getState().activeDraftId).toBe('quit-1');
		expect(window.maestro.feedback.drafts.save).toHaveBeenCalledWith(
			expect.objectContaining({ inputDraft: 'half-written report' })
		);
	});

	it('saveActiveDraftForRestart waits for a save already running, then builds on what it stored', async () => {
		const stored = makeDraft({ updatedAt: 1 });
		const store = useFeedbackDraftStore.getState();
		store.setActiveDraft(stored);
		store.markResumed(stored);
		store.setActiveDraft(makeDraft({ inputDraft: 'typed' }));
		const save = window.maestro.feedback.drafts.save;
		let land = () => {};
		save.mockImplementationOnce(async (draft: FeedbackDraft) => {
			await new Promise<void>((resolve) => (land = resolve));
			return { draft: { ...draft, updatedAt: 2 } };
		});

		const manual = store.saveDraft(makeDraft({ inputDraft: 'typed' }));
		store.setActiveDraft(makeDraft({ inputDraft: 'typed more' }));
		const quitSave = store.saveActiveDraftForRestart();
		expect(save).toHaveBeenCalledTimes(1);
		land();
		await Promise.all([manual, quitSave]);

		// The first save's stamp is the base: with the older one, main would keep a second draft.
		expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ inputDraft: 'typed more' }), {
			baseUpdatedAt: 2,
		});
	});

	it('saveActiveDraftForRestart also waits for a save queued behind the first one', async () => {
		const store = useFeedbackDraftStore.getState();
		const save = window.maestro.feedback.drafts.save;
		const land: Array<() => void> = [];
		let stamp = 0;
		save.mockImplementation(async (draft: FeedbackDraft) => {
			await new Promise<void>((resolve) => land.push(resolve));
			return { draft: { ...draft, id: draft.id || 'minted', updatedAt: ++stamp } };
		});
		store.setActiveDraft(makeDraft({ id: '', inputDraft: 'a' }));
		const saves = [store.saveDraft(makeDraft({ id: '', inputDraft: 'a' }))];
		// Minimize: this one waits for the first save's id before it writes.
		saves.push(store.saveDraft(makeDraft({ id: '', inputDraft: 'b' })));
		store.setActiveDraft(makeDraft({ id: '', inputDraft: 'c' }));
		const quitSave = store.saveActiveDraftForRestart();

		for (const text of ['a', 'b', 'c']) {
			await vi.waitFor(() => expect(land).toHaveLength(1), { interval: 1 });
			expect(save.mock.lastCall?.[0].inputDraft).toBe(text);
			land.pop()!();
		}
		await Promise.all([...saves, quitSave]);

		expect(save).toHaveBeenCalledTimes(3);
		expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'minted' }), {
			baseUpdatedAt: 2,
		});
	});

	it('saveActiveDraftForRestart is a no-op when the editor is empty', async () => {
		useFeedbackDraftStore.setState({ activeDraft: null });

		const saved = await useFeedbackDraftStore.getState().saveActiveDraftForRestart();

		expect(saved).toBe(true);
		expect(window.maestro.feedback.drafts.save).not.toHaveBeenCalled();
	});

	it('saveDraft surfaces a failure as null and records a saveError', async () => {
		window.maestro.feedback.drafts.save.mockRejectedValue(new Error('disk full'));

		const id = await useFeedbackDraftStore.getState().saveDraft(makeDraft());

		expect(id).toBeNull();
		expect(useFeedbackDraftStore.getState().saveError).toBeTruthy();
	});

	it('saveDraft patches the live snapshot id so later saves upsert instead of duplicating', async () => {
		const snapshot = makeDraft({ id: '' });
		useFeedbackDraftStore.setState({ activeDraft: snapshot, saveError: 'stale error' });
		window.maestro.feedback.drafts.save.mockResolvedValue({ draft: makeDraft({ id: 'minted-1' }) });

		const id = await useFeedbackDraftStore.getState().saveDraft(snapshot);

		expect(id).toBe('minted-1');
		const state = useFeedbackDraftStore.getState();
		expect(state.activeDraftId).toBe('minted-1');
		expect(state.activeDraft?.id).toBe('minted-1');
		expect(state.saveError).toBeNull();
	});

	it('does not stamp a save that finishes after the editor closed onto the next editor', async () => {
		let finishSave!: (value: { draft: FeedbackDraft }) => void;
		window.maestro.feedback.drafts.save.mockImplementationOnce(
			() => new Promise((resolve) => (finishSave = resolve))
		);
		useFeedbackDraftStore.setState({ activeDraft: makeDraft({ id: 'A', inputDraft: 'first' }) });

		// A restart watcher saves the open draft; the user closes the editor and
		// starts a new one before that save returns.
		const saving = useFeedbackDraftStore.getState().saveActiveDraftForRestart();
		useFeedbackDraftStore.getState().reset();
		useFeedbackDraftStore
			.getState()
			.setActiveDraft(makeDraft({ id: '', inputDraft: 'second', suggestedName: 'New' }));
		finishSave({ draft: makeDraft({ id: 'A', inputDraft: 'first' }) });

		expect(await saving).toBe(true);
		const state = useFeedbackDraftStore.getState();
		expect(state.activeDraftId).toBeNull();
		expect(state.activeDraft?.id).toBe('');
	});

	it('gives a new editor its own draft row instead of reusing a closed editor in-flight id', async () => {
		let finishFirst!: (value: { draft: FeedbackDraft }) => void;
		window.maestro.feedback.drafts.save
			.mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
			.mockImplementationOnce(async (incoming: FeedbackDraft) => ({
				draft: { ...incoming, id: incoming.id || 'minted-new' },
			}));

		const oldSave = useFeedbackDraftStore.getState().saveDraft(makeDraft({ id: '' }));
		useFeedbackDraftStore.getState().reset();
		const newSave = useFeedbackDraftStore
			.getState()
			.saveDraft(makeDraft({ id: '', inputDraft: 'new editor' }));
		finishFirst({ draft: makeDraft({ id: 'minted-old' }) });

		expect(await newSave).toBe('minted-new');
		expect(await oldSave).toBe('minted-old');
		expect(window.maestro.feedback.drafts.save).toHaveBeenLastCalledWith(
			expect.objectContaining({ id: '', inputDraft: 'new editor' })
		);
		expect(useFeedbackDraftStore.getState().activeDraftId).toBe('minted-new');
	});

	it('dedupes concurrent first-saves of a new draft into a single draft row', async () => {
		// Mirror the main-process handler: an empty id mints a fresh UUID per
		// call, while an existing id upserts the matching row in place.
		const persisted: FeedbackDraft[] = [];
		let mintCounter = 0;
		window.maestro.feedback.drafts.save.mockImplementation(async (incoming: FeedbackDraft) => {
			const id = incoming.id || `minted-${++mintCounter}`;
			const existing = persisted.findIndex((d) => d.id === id);
			const saved = { ...incoming, id };
			if (existing >= 0) persisted[existing] = saved;
			else persisted.push(saved);
			return { draft: saved };
		});
		window.maestro.feedback.drafts.list.mockImplementation(async () => ({
			drafts: [...persisted],
		}));

		// Both saves fire before the first resolves, so both serialize an empty id.
		const { saveDraft } = useFeedbackDraftStore.getState();
		const newDraft = makeDraft({ id: '' });
		const [id1, id2] = await Promise.all([saveDraft(newDraft), saveDraft(newDraft)]);

		// Exactly one row is created and both calls resolve to the same minted id.
		expect(mintCounter).toBe(1);
		expect(persisted).toHaveLength(1);
		expect(id1).toBe('minted-1');
		expect(id2).toBe('minted-1');
		expect(useFeedbackDraftStore.getState().activeDraftId).toBe('minted-1');
	});

	it('increments draftRevision on reset() so closing, reopening, and editing never reuses an earlier revision', () => {
		const store = useFeedbackDraftStore.getState();
		store.setActiveDraft(makeDraft({ id: 'd1', summary: 'draft A' }));
		const revA = useFeedbackDraftStore.getState().draftRevision;

		// Closing the editor calls reset(); reopening and typing once must yield a strictly newer revision.
		useFeedbackDraftStore.getState().reset();
		expect(useFeedbackDraftStore.getState().draftRevision).toBeGreaterThan(revA);

		useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', summary: 'draft B' }));
		expect(useFeedbackDraftStore.getState().draftRevision).toBeGreaterThan(revA);
	});

	describe('restart save and pause', () => {
		const unsaved = () => hasUnsavedFeedbackDraft(useFeedbackDraftStore.getState());
		/** A draft resumed from disk, and the editor's first publish of it. */
		const resume = (overrides: Partial<FeedbackDraft> = {}) => {
			const stored = makeDraft({ id: 'd1', inputDraft: 'first', updatedAt: 50, ...overrides });
			const store = useFeedbackDraftStore.getState();
			store.markResumed(stored);
			// The editor seeds its state from the stored arrays, so its snapshot
			// shares them; the first publish has no id yet and fresh stamps.
			store.setActiveDraft({ ...stored, id: '', createdAt: 9, updatedAt: 9 });
			return stored;
		};

		afterEach(() => {
			useFeedbackDraftStore.getState().releaseRestartPause();
			vi.useRealTimers();
		});

		it('counts a resumed draft as saved until the editor changes it', () => {
			const stored = resume();
			expect(useFeedbackDraftStore.getState().activeDraftId).toBe('d1');
			expect(unsaved()).toBe(false);

			useFeedbackDraftStore.getState().setActiveDraft({ ...stored, inputDraft: 'first edit' });
			expect(unsaved()).toBe(true);
		});

		it('judges a resumed draft by what the editor holds, not by fields it works out', () => {
			const stored = resume({
				suggestedName: 'Stored name',
				category: 'bug_report',
				summary: 'Stored summary',
				agentType: 'codex',
			});
			// The editor works out its own name, category and summary, and picks
			// a provider again; none of that is an edit.
			useFeedbackDraftStore.getState().setActiveDraft({
				...stored,
				suggestedName: 'first',
				category: 'general_feedback',
				summary: '',
				agentType: 'claude-code',
			});
			expect(unsaved()).toBe(false);

			useFeedbackDraftStore.getState().setActiveDraft({ ...stored, confidence: 80 });
			expect(unsaved()).toBe(true);
		});

		it('counts a draft as saved once it is written, and unsaved after the next edit', async () => {
			const store = useFeedbackDraftStore.getState();
			store.setActiveDraft(makeDraft({ id: '', inputDraft: 'new' }));
			expect(unsaved()).toBe(true);

			await store.saveActiveDraftForRestart();
			expect(unsaved()).toBe(false);

			const current = useFeedbackDraftStore.getState().activeDraft!;
			store.setActiveDraft({ ...current, inputDraft: 'new and more' });
			expect(unsaved()).toBe(true);
		});

		it('only checks the stored copy for a restart when the editor holds nothing new', async () => {
			// Writing the resumed copy again could put older text over a newer
			// save from another window that holds the same draft, so main is asked
			// to write it only if the stored copy is gone.
			resume();
			window.maestro.feedback.drafts.save.mockImplementation((draft: FeedbackDraft) =>
				Promise.resolve({
					draft: { ...draft, inputDraft: 'newer text from another window', updatedAt: 70 },
					kept: true,
				})
			);

			await expect(useFeedbackDraftStore.getState().saveActiveDraftForRestart()).resolves.toBe(
				true
			);
			expect(window.maestro.feedback.drafts.save).toHaveBeenCalledWith(
				expect.objectContaining({ id: 'd1', inputDraft: 'first' }),
				{ ifMissing: true }
			);
			// Nothing was written, so the copy this editor started from is still
			// its base: not the other window's newer text, and not a reload.
			const state = useFeedbackDraftStore.getState();
			expect(state.persistedDraft).toEqual(expect.objectContaining({ id: 'd1', updatedAt: 50 }));
			expect(window.maestro.feedback.drafts.list).not.toHaveBeenCalled();
			expect(unsaved()).toBe(false);

			// So a later edit still meets the other window's text as a conflict
			// and is saved beside it, never over it.
			useFeedbackDraftStore
				.getState()
				.setActiveDraft({ ...state.activeDraft!, inputDraft: 'edit' });
			window.maestro.feedback.drafts.save.mockImplementation((draft: FeedbackDraft) =>
				Promise.resolve({ draft })
			);
			await useFeedbackDraftStore.getState().saveActiveDraftForRestart();
			expect(window.maestro.feedback.drafts.save).toHaveBeenLastCalledWith(
				expect.objectContaining({ id: 'd1', inputDraft: 'edit' }),
				{ baseUpdatedAt: 50 }
			);
		});

		it('takes the stored copy as its own when a restart puts back a draft the limit dropped', async () => {
			resume();
			window.maestro.feedback.drafts.save.mockImplementation((draft: FeedbackDraft) =>
				Promise.resolve({ draft: { ...draft, updatedAt: 90 } })
			);

			await expect(useFeedbackDraftStore.getState().saveActiveDraftForRestart()).resolves.toBe(
				true
			);

			expect(useFeedbackDraftStore.getState().persistedDraft).toEqual(
				expect.objectContaining({ id: 'd1', updatedAt: 90 })
			);
			expect(unsaved()).toBe(false);
		});

		it('reports a restart check of an unchanged draft that failed', async () => {
			resume();
			window.maestro.feedback.drafts.save.mockRejectedValue(new Error('limit'));

			await expect(useFeedbackDraftStore.getState().saveActiveDraftForRestart()).resolves.toBe(
				false
			);
		});

		it('names the stored draft the editor holds, for the restart check', () => {
			const held = () => heldStoredDraftId(useFeedbackDraftStore.getState());
			expect(held()).toBeNull();

			useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', inputDraft: 'new' }));
			expect(held()).toBeNull();

			useFeedbackDraftStore.getState().reset();
			resume();
			expect(held()).toBe('d1');

			// An editor that holds nothing holds no draft, whatever it last stored.
			useFeedbackDraftStore.getState().setActiveDraft(null);
			expect(held()).toBeNull();
		});

		it('clears pending draft work when the editor closes', () => {
			useFeedbackDraftStore.getState().setDraftWorkPending(true);
			expect(useFeedbackDraftStore.getState().draftWorkPending).toBe(true);

			useFeedbackDraftStore.getState().reset();
			expect(useFeedbackDraftStore.getState().draftWorkPending).toBe(false);
		});

		it('guards a restart save with the stored copy the editor started from', async () => {
			const stored = resume();
			useFeedbackDraftStore.getState().setActiveDraft({ ...stored, inputDraft: 'edited' });

			await expect(useFeedbackDraftStore.getState().saveActiveDraftForRestart()).resolves.toBe(
				true
			);

			expect(window.maestro.feedback.drafts.save).toHaveBeenCalledWith(
				expect.objectContaining({ id: 'd1', inputDraft: 'edited' }),
				{ baseUpdatedAt: 50 }
			);
			expect(unsaved()).toBe(false);
		});

		it('follows the new draft when main kept the stored one and saved this one beside it', async () => {
			const stored = resume();
			useFeedbackDraftStore.getState().setActiveDraft({ ...stored, inputDraft: 'edited' });
			window.maestro.feedback.drafts.save.mockImplementation((draft: FeedbackDraft) =>
				Promise.resolve({ draft: { ...draft, id: 'beside-1', updatedAt: 77 } })
			);

			await useFeedbackDraftStore.getState().saveActiveDraftForRestart();

			expect(useFeedbackDraftStore.getState().activeDraftId).toBe('beside-1');
			expect(useFeedbackDraftStore.getState().persistedDraft?.updatedAt).toBe(77);
			expect(unsaved()).toBe(false);

			// The next restart save goes to the new draft, guarded by its own stamp.
			const current = useFeedbackDraftStore.getState().activeDraft!;
			useFeedbackDraftStore.getState().setActiveDraft({ ...current, inputDraft: 'edited more' });
			await useFeedbackDraftStore.getState().saveActiveDraftForRestart();
			expect(window.maestro.feedback.drafts.save).toHaveBeenLastCalledWith(
				expect.objectContaining({ id: 'beside-1', inputDraft: 'edited more' }),
				{ baseUpdatedAt: 77 }
			);
		});

		it('saves a draft that was never written without a guard', async () => {
			useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', inputDraft: 'new' }));

			await useFeedbackDraftStore.getState().saveActiveDraftForRestart();

			expect(window.maestro.feedback.drafts.save).toHaveBeenCalledTimes(1);
			expect(window.maestro.feedback.drafts.save.mock.calls[0]).toHaveLength(1);
		});

		it('reports a restart save that failed', async () => {
			useFeedbackDraftStore.getState().setActiveDraft(makeDraft({ id: '', inputDraft: 'new' }));
			window.maestro.feedback.drafts.save.mockRejectedValue(new Error('disk full'));

			await expect(useFeedbackDraftStore.getState().saveActiveDraftForRestart()).resolves.toBe(
				false
			);
			expect(useFeedbackDraftStore.getState().saveError).not.toBeNull();
			expect(unsaved()).toBe(true);
		});

		it('forgets the stored copy of a draft that is deleted', async () => {
			resume();

			await useFeedbackDraftStore.getState().deleteDraft('d1');

			expect(useFeedbackDraftStore.getState().persistedDraft).toBeNull();
			expect(unsaved()).toBe(true);
		});

		it('pauses the editor until the pause is released', () => {
			useFeedbackDraftStore.getState().pauseForRestart(30_000);
			expect(useFeedbackDraftStore.getState().restartPaused).toBe(true);

			useFeedbackDraftStore.getState().releaseRestartPause();
			expect(useFeedbackDraftStore.getState().restartPaused).toBe(false);
		});

		it('lifts a pause no release reached once it runs out, counted from the latest pause', () => {
			vi.useFakeTimers();
			const store = useFeedbackDraftStore.getState();
			store.pauseForRestart(1_000);
			vi.advanceTimersByTime(600);
			store.pauseForRestart(1_000);
			vi.advanceTimersByTime(600);
			expect(useFeedbackDraftStore.getState().restartPaused).toBe(true);

			vi.advanceTimersByTime(400);
			expect(useFeedbackDraftStore.getState().restartPaused).toBe(false);
		});

		it('keeps the pause when the editor closes, so the next editor opens paused', () => {
			useFeedbackDraftStore.getState().pauseForRestart(30_000);

			useFeedbackDraftStore.getState().reset();

			expect(useFeedbackDraftStore.getState().restartPaused).toBe(true);
			expect(useFeedbackDraftStore.getState().persistedDraft).toBeNull();
		});
	});
});
