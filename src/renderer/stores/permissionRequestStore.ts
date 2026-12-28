/**
 * permissionRequestStore - Zustand store for Claude Code standard-mode
 * permission prompts.
 *
 * When Claude Code runs in `standard` permission mode (API/print path), the
 * main-process relay forwards each tool-permission request here via
 * `window.maestro.process.onPermissionRequest`. The PermissionPrompt modal
 * renders the head of the queue; the user's decision is sent back through
 * `window.maestro.process.respondPermission`.
 *
 * Requests are queued (one prompt shown at a time) and answered FIFO.
 */

import { create } from 'zustand';

/** One selectable option within an AskUserQuestion question. */
export interface QuestionOptionUI {
	label: string;
	description?: string;
}

/** A single parsed AskUserQuestion question (mirrors the main-process shape). */
export interface ParsedQuestionUI {
	question: string;
	header?: string;
	options: QuestionOptionUI[];
	multiSelect: boolean;
}

export interface PermissionRequestUI {
	requestId: string;
	sessionId: string;
	tabId?: string;
	toolName: string;
	input: Record<string, unknown>;
	createdAt: number;
	/** 'question' for AskUserQuestion; absent for ordinary allow/deny requests. */
	kind?: 'question';
	/** Parsed questions; present only when `kind === 'question'`. */
	questions?: ParsedQuestionUI[];
}

export type PermissionDecision =
	| { behavior: 'allow'; updatedInput?: Record<string, unknown> }
	| { behavior: 'deny'; message: string };

interface PermissionRequestState {
	queue: PermissionRequestUI[];
	/** Requests a thread on screen is showing in its transcript (Studio). */
	inline: ReadonlySet<string>;
	/** The request a person just asked to see; its card takes the focus and clears this. */
	focusRequestId: string | null;
	setInline: (requestId: string, shown: boolean) => void;
	/** Drop closed native requests without sending another response. */
	retainPending: (requestIds: string[]) => void;
	/** Add a request to the queue (from the IPC listener). */
	enqueue: (request: PermissionRequestUI) => void;
	/** Answer a request: send the decision to main, then dequeue it. */
	respond: (requestId: string, decision: PermissionDecision) => void;
	/** Drop all requests for a session (e.g. when its process exits). */
	clearSession: (sessionId: string) => void;
}

/**
 * Send a decision to the main-process relay. Errors are swallowed (logged) so
 * an IPC rejection doesn't surface as an unhandled promise rejection - the
 * relay's ~300s auto-deny timeout is the backstop if a decision never lands.
 */
function sendDecision(requestId: string, decision: PermissionDecision): void {
	void window.maestro?.process?.respondPermission?.(requestId, decision)?.catch((err: unknown) => {
		console.error('[permissionRequestStore] respondPermission failed', requestId, err);
	});
}

export const usePermissionRequestStore = create<PermissionRequestState>((set) => ({
	queue: [],
	inline: new Set(),
	focusRequestId: null,
	setInline: (requestId, shown) =>
		set((state) => {
			const inline = new Set(state.inline);
			if (shown) inline.add(requestId);
			else inline.delete(requestId);
			return { inline };
		}),
	retainPending: (requestIds) =>
		set((state) => {
			const live = new Set(requestIds);
			const queue = state.queue.filter((r) => live.has(r.requestId));
			return queue.length === state.queue.length ? state : { queue };
		}),
	enqueue: (request) =>
		set((state) => {
			// Ignore duplicates (defensive against double-delivery).
			if (state.queue.some((r) => r.requestId === request.requestId)) {
				return state;
			}
			return { queue: [...state.queue, request] };
		}),
	respond: (requestId, decision) => {
		// Fire-and-forget to main; the relay resolves the awaiting bridge call.
		sendDecision(requestId, decision);
		set((state) => ({ queue: state.queue.filter((r) => r.requestId !== requestId) }));
	},
	clearSession: (sessionId) =>
		set((state) => {
			// Explicitly deny any queued requests for the exiting session so the
			// awaiting bridge call unblocks immediately, rather than waiting on the
			// main-side exit cleanup or the ~300s registry timeout. Denying an
			// already-resolved request is a harmless no-op in the registry.
			for (const r of state.queue) {
				if (r.sessionId === sessionId) {
					sendDecision(r.requestId, { behavior: 'deny', message: 'Agent exited.' });
				}
			}
			return { queue: state.queue.filter((r) => r.sessionId !== sessionId) };
		}),
}));
