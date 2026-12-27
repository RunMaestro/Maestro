/**
 * feedbackDraftStore - Tracks the Feedback modal's minimize/draft state so the
 * sidebar Feedback button can show a "draft in progress" indicator and the
 * modal can preserve work across minimize/restore.
 *
 * The modal stays mounted while minimized so all FeedbackChatView local state
 * (messages, attachments, input, conversation manager) is preserved.
 */

import { useCallback, useRef } from 'react';
import { create } from 'zustand';
import type { FeedbackDraftSaveOptions } from '../../shared/feedback';
import type { FeedbackMessage, FeedbackParsedResponse } from '../services/feedbackConversation';

export type FeedbackDraftCategory =
	| 'bug_report'
	| 'feature_request'
	| 'improvement'
	| 'general_feedback';

export interface FeedbackDraftAttachment {
	id: string;
	name: string;
	dataUrl: string;
	sizeBytes: number;
}

export interface FeedbackDraft {
	id: string;
	suggestedName: string;
	category: FeedbackDraftCategory;
	summary: string;
	confidence: number;
	agentType: string;
	messages: FeedbackMessage[];
	attachments: FeedbackDraftAttachment[];
	inputDraft: string;
	includeDebugPackage: boolean;
	createdAt: number;
	updatedAt: number;
	/** Parsed submit-ready response, persisted so a resumed draft stays submittable */
	lastResponse?: FeedbackParsedResponse | null;
}

interface FeedbackDraftState {
	/** Modal is minimized to the sidebar Feedback button (still mounted, hidden) */
	isMinimized: boolean;
	/** User has typed, attached, or exchanged at least one message */
	hasDraft: boolean;
	/** Persisted drafts, most-recently-updated first (drafts[0] is most recent) */
	drafts: FeedbackDraft[];
	/** A draft the user asked to resume; consumed by FeedbackChatView on mount */
	resumeDraftId: string | null;
	/** id of the draft the open editor maps to once it has been persisted */
	activeDraftId: string | null;
	/** Live in-memory snapshot of the open editor, published by FeedbackChatView */
	activeDraft: FeedbackDraft | null;
	/** Monotonic counter bumped on every `setActiveDraft` edit so restarts can detect mid-flight edits. */
	draftRevision: number;
	/** Last draft-save error, surfaced by the editor; null when the last save succeeded */
	saveError: string | null;
	/**
	 * The stored copy the open editor last resumed or wrote, with its stored
	 * `updatedAt`; null until the editor has read or written the disk. The
	 * editor holds unsaved changes when its live snapshot differs from this.
	 */
	persistedDraft: FeedbackDraft | null;
	/**
	 * A restart started in another window has paused this window's Feedback
	 * editor: its draft was checked, and must not change before the restart
	 * commits. Lifted by `releaseRestartPause`, or on its own when it runs out.
	 */
	restartPaused: boolean;
	/**
	 * A reply or image is on its way into the open editor's draft, so the draft
	 * will change with no one typing. FeedbackChatView publishes it together
	 * with the snapshot that holds that work's result, so a restart that sees
	 * it cleared also sees the result. A restart's pause stops typing, not this
	 * work, so a restart waits while it is set.
	 */
	draftWorkPending: boolean;
	setMinimized: (minimized: boolean) => void;
	setHasDraft: (hasDraft: boolean) => void;
	setActiveDraft: (draft: FeedbackDraft | null) => void;
	setDraftWorkPending: (pending: boolean) => void;
	/** Refresh the persisted drafts list from disk */
	loadDrafts: () => Promise<void>;
	/** Upsert a draft, refresh the list, and return its persisted id */
	saveDraft: (draft: FeedbackDraft, options?: FeedbackDraftSaveOptions) => Promise<string | null>;
	/**
	 * Persist the open editor for a restart or a quit; a no-op when it is empty.
	 * An editor with changes it has not written saves them; another window may
	 * hold the same draft, so the write is guarded by the stored copy this
	 * editor started from (see `FeedbackDraftSaveOptions.baseUpdatedAt`). An
	 * editor with nothing new leaves the stored copy as it is: that is this one,
	 * or newer text another window saved over it, and writing again could only
	 * put older text back. Its copy goes back only if the stored one is gone,
	 * dropped by the draft limit when another save added a draft (see
	 * `FeedbackDraftSaveOptions.ifMissing`). Resolves false when the write
	 * failed.
	 */
	saveActiveDraftForRestart: () => Promise<boolean>;
	/** Bind the editor to a draft it resumed from disk. */
	markResumed: (draft: FeedbackDraft) => void;
	/** Pause the Feedback editor for another window's restart, for at most `ms`. */
	pauseForRestart: (ms: number) => void;
	/** Lift the pause `pauseForRestart` set. */
	releaseRestartPause: () => void;
	/** Delete a draft by id and refresh the list */
	deleteDraft: (id: string) => Promise<void>;
	requestResume: (id: string) => void;
	clearResume: () => void;
	/** Clear ephemeral session state; the persisted drafts list is preserved */
	reset: () => void;
}

// Tracks the in-flight save of a brand-new (unsaved) draft so concurrent first
// saves reuse the minted id instead of each creating a duplicate draft row.
let pendingNewDraftSave: Promise<string | null> | null = null;

// The latest save still running, whoever asked for it. A quit or restart save waits for it: both
// would start from the same stored copy, and main keeps the second one as another draft.
let latestSave: Promise<string | null> | null = null;

// Lifts a restart pause that no release reached (the restarting window went
// away mid-attempt), so the editor never stays paused for good.
let restartPauseTimer: ReturnType<typeof setTimeout> | null = null;

// Bumped by reset(), which runs whenever the editor closes or is replaced. A save
// that started for one editor must not stamp its id onto the next: that editor's
// next save would then overwrite the earlier draft's row. A Restart When Idle
// watcher can start such a save with no one at the keyboard.
let editorGeneration = 0;

/**
 * Whether two live snapshots hold the same user content. The editor rebuilds
 * the snapshot whenever its saved id changes, with fresh timestamps, so `id`,
 * `createdAt` and `updatedAt` are ignored. Arrays and the last response are
 * compared by reference: the editor keeps them stable until they change.
 */
function sameDraftContent(a: FeedbackDraft | null, b: FeedbackDraft | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.suggestedName === b.suggestedName &&
		a.category === b.category &&
		a.summary === b.summary &&
		a.confidence === b.confidence &&
		a.agentType === b.agentType &&
		a.messages === b.messages &&
		a.attachments === b.attachments &&
		a.inputDraft === b.inputDraft &&
		a.includeDebugPackage === b.includeDebugPackage &&
		a.lastResponse === b.lastResponse
	);
}

/**
 * Whether the editor's snapshot holds what the stored copy it resumed or wrote
 * holds. Only the editor's own state counts: the conversation, images, input
 * box, debug-package choice, confidence and last AI reply. The editor resumes
 * those from the stored copy as they are, keeping the stored arrays, so a
 * resume it has not changed matches. The name, category and summary are worked
 * out from that state, and main cleans the stored name differently, so they
 * are left out; so is the provider, which the editor picks again on resume.
 */
function matchesStoredDraft(editor: FeedbackDraft, stored: FeedbackDraft | null): boolean {
	if (!stored) return false;
	return (
		editor.messages === stored.messages &&
		editor.attachments === stored.attachments &&
		editor.inputDraft === stored.inputDraft &&
		editor.includeDebugPackage === stored.includeDebugPackage &&
		editor.confidence === stored.confidence &&
		// A draft stored before this field existed has none; the editor holds null.
		(editor.lastResponse ?? null) === (stored.lastResponse ?? null)
	);
}

/**
 * Whether the open editor holds anything it has not written to disk: content
 * that differs from the copy it last resumed or saved.
 */
export function hasUnsavedFeedbackDraft(
	state: Pick<FeedbackDraftState, 'activeDraft' | 'persistedDraft'>
): boolean {
	return state.activeDraft !== null && !matchesStoredDraft(state.activeDraft, state.persistedDraft);
}

/**
 * The id of the stored draft the open editor holds, or null when it holds no
 * draft or has not read or written one yet. A restart confirms this draft is
 * still stored before it commits.
 */
export function heldStoredDraftId(
	state: Pick<FeedbackDraftState, 'activeDraft' | 'persistedDraft'>
): string | null {
	return state.activeDraft ? (state.persistedDraft?.id ?? null) : null;
}

export const useFeedbackDraftStore = create<FeedbackDraftState>((set, get) => ({
	isMinimized: false,
	hasDraft: false,
	drafts: [],
	resumeDraftId: null,
	activeDraftId: null,
	activeDraft: null,
	draftRevision: 0,
	saveError: null,
	persistedDraft: null,
	restartPaused: false,
	draftWorkPending: false,
	setMinimized: (minimized) => set({ isMinimized: minimized }),
	setHasDraft: (hasDraft) => set({ hasDraft }),
	setActiveDraft: (draft) =>
		set((state) => ({
			activeDraft: draft,
			// A re-serialize that only stamps the saved id or new timestamps is
			// not an edit, so it must not look like one to the restart check.
			draftRevision: sameDraftContent(state.activeDraft, draft)
				? state.draftRevision
				: state.draftRevision + 1,
		})),
	setDraftWorkPending: (pending) => set({ draftWorkPending: pending }),
	loadDrafts: async () => {
		try {
			const { drafts } = await window.maestro.feedback.drafts.list();
			set({ drafts });
		} catch {
			// Leave the existing list in place if the read fails.
		}
	},
	saveDraft: async (draft, options) => {
		// A brand-new draft (no persisted id yet) can be saved from several
		// paths at once - the Save Draft button plus minimize/Save & Close -
		// before the first save resolves and patches the active id. Each such
		// call would otherwise reach the IPC handler with an empty id, which
		// mints a fresh UUID per call and creates a DUPLICATE row. Serialize
		// new-draft saves: the first mints the id; a concurrent save reuses it
		// to upsert the same row instead of creating another.
		// Read once, before any await: a reuse of the minted id below must still
		// count as a save for the editor that was open when this call began.
		const generation = editorGeneration;
		const write = async (target: FeedbackDraft): Promise<string | null> => {
			try {
				const { draft: saved, kept } = options
					? await window.maestro.feedback.drafts.save(target, options)
					: await window.maestro.feedback.drafts.save(target);
				// An `ifMissing` save found the draft still stored and wrote nothing:
				// the stored copy this editor started from is still its base.
				if (kept) {
					if (generation === editorGeneration) set({ saveError: null });
					return saved.id;
				}
				await get().loadDrafts();
				// The editor this save belonged to is gone: the draft is on disk, but
				// the editor open now is a different one.
				if (generation !== editorGeneration) return saved.id;
				set((state) => ({
					activeDraftId: saved.id,
					// Patch the live snapshot's id too, so a later save/minimize without
					// an intervening edit upserts this draft instead of duplicating it.
					activeDraft: state.activeDraft
						? { ...state.activeDraft, id: saved.id }
						: state.activeDraft,
					// What is on disk now: the editor's own content (so an unchanged
					// snapshot still compares equal) under the stored id and stamp.
					persistedDraft: { ...target, id: saved.id, updatedAt: saved.updatedAt },
					saveError: null,
				}));
				return saved.id;
			} catch {
				// Surface the failure so callers do NOT report success or close the
				// modal while the draft only lives in memory.
				if (generation === editorGeneration) {
					set({ saveError: 'Could not save your draft. Your changes are still here; try again.' });
				}
				return null;
			}
		};
		const run = async (target: FeedbackDraft): Promise<string | null> => {
			const save = write(target);
			latestSave = save;
			try {
				return await save;
			} finally {
				if (latestSave === save) latestSave = null;
			}
		};
		const isNewDraft = !draft.id;
		if (isNewDraft && pendingNewDraftSave) {
			const mintedId = await pendingNewDraftSave;
			if (mintedId) {
				return run({ ...draft, id: mintedId });
			}
			// The in-flight first save failed; fall through and retry as new.
		}
		if (!isNewDraft) {
			return run(draft);
		}
		const pending = run(draft);
		pendingNewDraftSave = pending;
		try {
			return await pending;
		} finally {
			if (pendingNewDraftSave === pending) pendingNewDraftSave = null;
		}
	},
	saveActiveDraftForRestart: async () => {
		while (latestSave) await latestSave;
		const state = get();
		if (!state.activeDraft) return true;
		const stored = state.persistedDraft;
		if (stored && !hasUnsavedFeedbackDraft(state)) {
			const keptId = await get().saveDraft(
				{ ...state.activeDraft, id: stored.id },
				{ ifMissing: true }
			);
			return keptId !== null;
		}
		const id = state.activeDraft.id || state.activeDraftId || '';
		const base = id && state.persistedDraft?.id === id ? state.persistedDraft.updatedAt : undefined;
		const savedId = await get().saveDraft(
			{ ...state.activeDraft, id },
			base === undefined ? undefined : { baseUpdatedAt: base }
		);
		return savedId !== null;
	},
	markResumed: (draft) => set({ activeDraftId: draft.id, persistedDraft: draft }),
	pauseForRestart: (ms) => {
		if (restartPauseTimer) clearTimeout(restartPauseTimer);
		restartPauseTimer = setTimeout(() => {
			restartPauseTimer = null;
			set({ restartPaused: false });
		}, ms);
		set({ restartPaused: true });
	},
	releaseRestartPause: () => {
		if (restartPauseTimer) clearTimeout(restartPauseTimer);
		restartPauseTimer = null;
		set({ restartPaused: false });
	},
	deleteDraft: async (id) => {
		try {
			await window.maestro.feedback.drafts.delete(id);
		} catch {
			// Refresh below regardless so the list reflects reality.
		}
		await get().loadDrafts();
		set((state) => ({
			activeDraftId: state.activeDraftId === id ? null : state.activeDraftId,
			persistedDraft: state.persistedDraft?.id === id ? null : state.persistedDraft,
		}));
	},
	requestResume: (id) => set({ resumeDraftId: id }),
	clearResume: () => set({ resumeDraftId: null }),
	reset: () => {
		editorGeneration += 1;
		// A first save still in flight belongs to the closed editor; a new draft
		// must mint its own id instead of reusing that one, and must not wait for it.
		pendingNewDraftSave = null;
		latestSave = null;
		set((state) => ({
			isMinimized: false,
			hasDraft: false,
			activeDraft: null,
			draftRevision: state.draftRevision + 1,
			activeDraftId: null,
			resumeDraftId: null,
			saveError: null,
			persistedDraft: null,
			// The closed editor's work can no longer reach a draft.
			draftWorkPending: false,
			// `restartPaused` stays: the pause belongs to the window, so an editor
			// opened while it holds is paused too.
		}));
	},
}));

/**
 * Whether a restart started in another window has paused this window's
 * Feedback draft. Every action that saves, deletes, switches or closes the
 * draft checks it, because Escape, a backdrop click or a reply to an earlier
 * click reach those actions without passing through an `inert` element.
 */
export function isRestartPaused(): boolean {
	return useFeedbackDraftStore.getState().restartPaused;
}

/**
 * A callback ref that keeps its element `inert` while the restart pause holds.
 * The attribute is set from the store subscription, in the same call as the
 * pause, so no click or keystroke lands between the restart's check and a
 * React render. An element that mounts during the pause starts inert.
 *
 * The ref alone subscribes and unsubscribes (React hands it `null` when the
 * element goes). An effect cleanup must not: StrictMode runs it on its trial
 * unmount without attaching the ref again, which would drop the subscription.
 */
export function useRestartPauseInert<T extends HTMLElement>(): (element: T | null) => void {
	const unsubscribe = useRef<(() => void) | null>(null);
	return useCallback((element: T | null) => {
		unsubscribe.current?.();
		unsubscribe.current = null;
		if (!element) return;
		const apply = (paused: boolean) => element.toggleAttribute('inert', paused);
		apply(useFeedbackDraftStore.getState().restartPaused);
		unsubscribe.current = useFeedbackDraftStore.subscribe((state) => apply(state.restartPaused));
	}, []);
}
