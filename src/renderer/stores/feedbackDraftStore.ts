/**
 * feedbackDraftStore - Tracks the Feedback modal's minimize/draft state so the
 * sidebar Feedback button can show a "draft in progress" indicator and the
 * modal can preserve work across minimize/restore.
 *
 * The modal stays mounted while minimized so all FeedbackChatView local state
 * (messages, attachments, input, conversation manager) is preserved.
 */

import { create } from 'zustand';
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
	setMinimized: (minimized: boolean) => void;
	setHasDraft: (hasDraft: boolean) => void;
	setActiveDraft: (draft: FeedbackDraft | null) => void;
	/** Refresh the persisted drafts list from disk */
	loadDrafts: () => Promise<void>;
	/** Upsert a draft, refresh the list, and return its persisted id */
	saveDraft: (draft: FeedbackDraft) => Promise<string | null>;
	/**
	 * Persist whatever the open editor currently holds. Called on the way out of
	 * the app so an unsaved draft survives a quit; a no-op when the editor is
	 * empty. Resolves to the persisted id, or null when there was nothing to save
	 * or the write failed.
	 */
	saveActiveDraft: () => Promise<string | null>;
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

export const useFeedbackDraftStore = create<FeedbackDraftState>((set, get) => ({
	isMinimized: false,
	hasDraft: false,
	drafts: [],
	resumeDraftId: null,
	activeDraftId: null,
	activeDraft: null,
	draftRevision: 0,
	saveError: null,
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
	loadDrafts: async () => {
		try {
			const { drafts } = await window.maestro.feedback.drafts.list();
			set({ drafts });
		} catch {
			// Leave the existing list in place if the read fails.
		}
	},
	saveDraft: async (draft) => {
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
		const run = async (target: FeedbackDraft): Promise<string | null> => {
			try {
				const { draft: saved } = await window.maestro.feedback.drafts.save(target);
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
	saveActiveDraft: async () => {
		const draft = get().activeDraft;
		if (!draft) return null;
		return get().saveDraft(draft);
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
		}));
	},
	requestResume: (id) => set({ resumeDraftId: id }),
	clearResume: () => set({ resumeDraftId: null }),
	reset: () => {
		editorGeneration += 1;
		// A first save still in flight belongs to the closed editor; a new draft
		// must mint its own id instead of reusing that one.
		pendingNewDraftSave = null;
		set((state) => ({
			isMinimized: false,
			hasDraft: false,
			activeDraft: null,
			draftRevision: state.draftRevision + 1,
			activeDraftId: null,
			resumeDraftId: null,
			saveError: null,
		}));
	},
}));
