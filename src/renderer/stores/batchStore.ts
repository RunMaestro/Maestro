/**
 * batchStore - Zustand store for batch/Auto Run state management
 *
 * Consolidates state from two sources:
 * - AutoRunContext: document list, tree, loading state, task counts
 * - useBatchProcessor: batch run states (via reducer), custom prompts
 *
 * The batch reducer logic is reused directly - dispatchBatch applies the
 * existing batchReducer function to the current state. Hooks retain their
 * async orchestration; this store owns the state layer only.
 *
 * Can be used outside React via getBatchState().
 */

import { create } from 'zustand';
import { resolve } from './utils';
import type { BatchRunState } from '../types';
import type { AutoRunTreeNode } from '../hooks/batch/useAutoRunHandlers';
import { batchReducer, type BatchAction } from '../hooks/batch/batchReducer';
import type { AutoRunDocumentListTruncation } from '../../shared/autoRunDocumentLimit';

// ============================================================================
// Types
// ============================================================================

/**
 * Task count entry - tracks completed vs total tasks for a document.
 * Moved from AutoRunContext.
 */
export interface TaskCountEntry {
	completed: number;
	total: number;
}

/** Batch run states keyed by session ID */
export type BatchState = Record<string, BatchRunState>;

// ============================================================================
// Store interface
// ============================================================================

export interface BatchStoreState {
	// --- AutoRun document state ---
	documentList: string[];
	documentTree: AutoRunTreeNode[];
	isLoadingDocuments: boolean;
	documentTaskCounts: Map<string, TaskCountEntry>;
	/**
	 * Set when the Auto Run folder holds more documents than one listing carries
	 * (`MAX_AUTO_RUN_DOCUMENTS`), so the panel can say so. Null otherwise.
	 */
	documentListTruncation: AutoRunDocumentListTruncation | null;

	// --- Batch run state ---
	batchRunStates: BatchState;
	customPrompts: Record<string, string>;
}

export interface BatchStoreActions {
	// --- AutoRun document actions ---
	setDocumentList: (v: string[] | ((prev: string[]) => string[])) => void;
	setDocumentTree: (
		v: AutoRunTreeNode[] | ((prev: AutoRunTreeNode[]) => AutoRunTreeNode[])
	) => void;
	setIsLoadingDocuments: (v: boolean | ((prev: boolean) => boolean)) => void;
	setDocumentTaskCounts: (
		v:
			| Map<string, TaskCountEntry>
			| ((prev: Map<string, TaskCountEntry>) => Map<string, TaskCountEntry>)
	) => void;
	/**
	 * Update task count for a single document. A document with no tasks has no
	 * entry, the same as after a full count pass, so `total === 0` removes it.
	 */
	updateTaskCount: (filename: string, completed: number, total: number) => void;
	setDocumentListTruncation: (v: AutoRunDocumentListTruncation | null) => void;
	/** Reset documentList, documentTree, documentTaskCounts, and documentListTruncation */
	clearDocumentList: () => void;

	// --- Batch run actions ---
	/** Apply a batch action via the existing batchReducer */
	dispatchBatch: (action: BatchAction) => void;
	/** Direct setter for bulk updates (e.g., from debounced flush) */
	setBatchRunStates: (v: BatchState | ((prev: BatchState) => BatchState)) => void;
	/** Set custom prompt for a session */
	setCustomPrompt: (sessionId: string, prompt: string) => void;
	/** Clear all custom prompts */
	clearCustomPrompts: () => void;
}

export type BatchStore = BatchStoreState & BatchStoreActions;

// ============================================================================
// Helpers
// ============================================================================

function shallowArrayEqual<T>(a: readonly T[], b: readonly T[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

// ============================================================================
// Selectors
// ============================================================================

/** True if any session has an active (running) batch */
export function selectHasAnyActiveBatch(s: BatchStoreState): boolean {
	return Object.values(s.batchRunStates).some((state) => state.isRunning);
}

/**
 * True when this agent's Auto Run entry is a read-only MIRROR of a run owned by
 * a different Maestro client (see `useAutoRunStateMirror`). The run loop and the
 * refs its controls poke live in the owning client, so every mutator bails on a
 * mirrored entry and every control that calls one renders disabled.
 *
 * Reads the store directly so it works outside React, where the control actions
 * run. `useIsMirroredBatchRun` is the subscribing form for components.
 */
export function isMirroredBatchRun(sessionId: string): boolean {
	return useBatchStore.getState().batchRunStates[sessionId]?.mirrored === true;
}

/**
 * True when this agent's Auto Run is running and was already asked to stop. A further stop or
 * abort on it is a force-end (`killBatchRun`), which is what ends a run whose turn never settles.
 */
export function isAutoRunAlreadyStopping(sessionId: string): boolean {
	const state = useBatchStore.getState().batchRunStates[sessionId];
	return state?.isRunning === true && state.isStopping === true;
}

/**
 * True while this agent's Auto Run is paused on an agent error. A HITL gate
 * pauses through the same state but is a planned stop for the user, not an
 * error. Read it BEFORE the pause is resolved: ending the run clears the error.
 */
export function isAutoRunPausedOnAgentError(sessionId: string): boolean {
	const state = useBatchStore.getState().batchRunStates[sessionId];
	return (
		state?.errorPaused === true && state.error !== undefined && state.error.type !== 'hitl_gate'
	);
}

/** Agents whose Auto Run was ended (Stop, Abort, Kill) while paused on an agent error. */
const runsEndedOnAgentError = new Set<string>();

/**
 * Call when a run is being ended, BEFORE the pause is cleared (`SET_STOPPING`
 * and `COMPLETE_BATCH` both drop the error): records that the run ended on an
 * agent error, so its end still reads as `failed` once the runner finishes the
 * task in flight. Returns whether it did.
 */
export function noteAutoRunEndingOnAgentError(sessionId: string): boolean {
	const paused = isAutoRunPausedOnAgentError(sessionId);
	if (paused) runsEndedOnAgentError.add(sessionId);
	return paused;
}

/**
 * Whether the run that is finishing ended on an agent error: it was ended from
 * the pause (`noteAutoRunEndingOnAgentError()`), or it ran out with the error
 * still standing. Read once, at the run's end, before `COMPLETE_BATCH`; the
 * record is dropped with the read.
 */
export function takeAutoRunEndedOnAgentError(sessionId: string): boolean {
	const ended = runsEndedOnAgentError.delete(sessionId);
	return ended || isAutoRunPausedOnAgentError(sessionId);
}

/** List of session IDs with active batches */
export function selectActiveBatchSessionIds(s: BatchStoreState): string[] {
	return Object.entries(s.batchRunStates)
		.filter(([, state]) => state.isRunning && !state.errorPaused)
		.map(([sessionId]) => sessionId);
}

// ============================================================================
// Store
// ============================================================================

export const useBatchStore = create<BatchStore>()((set) => ({
	// --- State ---
	documentList: [],
	documentTree: [],
	isLoadingDocuments: false,
	documentTaskCounts: new Map(),
	documentListTruncation: null,
	batchRunStates: {},
	customPrompts: {},

	// --- AutoRun document actions ---
	setDocumentList: (v) =>
		set((s) => {
			const next = resolve(v, s.documentList);
			// Skip update when content is unchanged - prevents reference churn from
			// SSH polling (every 3s the loader replaces the array with a fresh
			// reference, retriggering downstream effects like BatchRunnerModal's
			// task-count loader). See useAutoRunDocumentLoader runRemotePoll.
			if (shallowArrayEqual(next, s.documentList)) return {};
			return { documentList: next };
		}),
	setDocumentTree: (v) => set((s) => ({ documentTree: resolve(v, s.documentTree) })),
	setIsLoadingDocuments: (v) =>
		set((s) => ({ isLoadingDocuments: resolve(v, s.isLoadingDocuments) })),
	setDocumentTaskCounts: (v) =>
		set((s) => ({ documentTaskCounts: resolve(v, s.documentTaskCounts) })),

	updateTaskCount: (filename, completed, total) =>
		set((s) => {
			const existing = s.documentTaskCounts.get(filename);
			if (total === 0) {
				if (!existing) return {};
				const next = new Map(s.documentTaskCounts);
				next.delete(filename);
				return { documentTaskCounts: next };
			}
			if (existing && existing.completed === completed && existing.total === total) {
				return {};
			}
			const next = new Map(s.documentTaskCounts);
			next.set(filename, { completed, total });
			return { documentTaskCounts: next };
		}),

	setDocumentListTruncation: (v) =>
		set((s) => {
			const prev = s.documentListTruncation;
			if (prev === v) return {};
			if (prev && v && prev.totalFound === v.totalFound && prev.shown === v.shown) return {};
			return { documentListTruncation: v };
		}),

	clearDocumentList: () =>
		set({
			documentList: [],
			documentTree: [],
			documentTaskCounts: new Map(),
			documentListTruncation: null,
		}),

	// --- Batch run actions ---
	dispatchBatch: (action) =>
		set((s) => ({
			batchRunStates: batchReducer(s.batchRunStates, action),
		})),

	setBatchRunStates: (v) => set((s) => ({ batchRunStates: resolve(v, s.batchRunStates) })),

	setCustomPrompt: (sessionId, prompt) =>
		set((s) => ({
			customPrompts: { ...s.customPrompts, [sessionId]: prompt },
		})),

	clearCustomPrompts: () => set({ customPrompts: {} }),
}));

// ============================================================================
// Non-React access
// ============================================================================

/**
 * Get current batch state snapshot.
 * Use outside React (services, orchestrators, IPC handlers).
 */
export function getBatchState() {
	return useBatchStore.getState();
}
