import { isValidAgentId } from './agentIds';
import type { ToolType } from './types';
/**
 * toastClickAction - the canonical "what happens when a toast is clicked" type.
 *
 * A toast can be fired from the renderer, from Cue in the main process, from
 * the CLI over the WebSocket bridge, or from the web interface. Only the first
 * of those can attach a function callback, so every other producer describes
 * the click intent as DATA and the renderer dispatches on `kind`.
 *
 * This shape used to be copy-pasted in five places (notificationStore,
 * web-server/types, preload/process, global.d.ts, cue-notify-bridge), which
 * meant adding a kind meant finding all five. It lives here now; those modules
 * alias this type. The renderer's dispatcher is
 * `renderer/services/toastClickActions.ts` - keep the two in step when adding
 * a kind, and extend `parseToastClickAction()` below so external callers get a
 * clear error instead of a toast that silently does nothing when clicked.
 */

import { CUE_MODAL_TABS, type CueSurfaceTabId } from './uiSurfaces';

/**
 * Data-driven click intent for a toast. Every variant that targets a surface
 * inside an agent carries `sessionId`, because a tab is only addressable
 * through its owning agent.
 *
 *   jump-session  - switch to the agent, optionally to one of its AI tabs
 *   open-file     - switch to the agent and open a file in its File Preview pane
 *   open-terminal - switch to the agent and focus one of its terminal tabs
 *   open-browser  - focus an existing in-app browser tab, or open `url` in a new one
 *   open-url      - open a URL in the system browser (no agent involved)
 *   open-sketch   - switch to the agent and show a Sketch Book in a tab there
 *                   (`name` labels a new tab; the sketch's own tab is reused)
 *   undo-group-publish - put back the settings a Group Settings publish wrote
 *                        over. `publishId` names the snapshot the publish kept
 *                        (`renderer/services/groupDefaultsPublish.ts`).
 *   open-surface  - open an in-app surface (e.g. Cue modal on a specific tab / escalation)
 *   open-autorun-programme - open a finished Auto Run's printed programme (History entry id)
 *   copy-text     - copy `text` to the clipboard (no navigation)
 *   reveal-path   - show `path` in the OS file manager (Finder / Explorer)
 */
export type ToastClickAction =
	| { kind: 'review-translation'; sessionId: string; tabId: string; provider: ToolType }
	| { kind: 'jump-session'; sessionId: string; tabId?: string }
	| { kind: 'open-file'; sessionId: string; path: string }
	| {
			kind: 'open-terminal';
			sessionId: string;
			/**
			 * Terminal tab id, or its display name. Omitted means "the agent's
			 * active terminal tab, or its only one" - the same resolution the CLI's
			 * `send-terminal --tab` uses (see `resolveTerminalTab`).
			 */
			tabRef?: string;
	  }
	| {
			kind: 'open-browser';
			sessionId: string;
			/** Existing browser tab to focus. Wins over `url` when the tab still exists. */
			tabId?: string;
			/**
			 * URL to open in a NEW in-app browser tab when `tabId` is absent or the
			 * tab it names is gone. At least one of `tabId` / `url` must be set.
			 */
			url?: string;
	  }
	| { kind: 'open-url'; url: string }
	| { kind: 'undo-group-publish'; publishId: string }
	| { kind: 'open-surface'; surface: 'cue'; tab?: CueSurfaceTabId; escalationId?: string }
	| { kind: 'open-autorun-programme'; sessionId: string; entryId: string }
	| { kind: 'open-sketch'; sessionId: string; sketchId: string; name?: string }
	| { kind: 'copy-text'; text: string }
	| { kind: 'reveal-path'; path: string };

/**
 * A labeled button on a toast, beside its message: "Copy path", "Reveal". Data,
 * like `clickAction`, so it survives the notification history and the IPC
 * bridge, and runs through the same dispatcher.
 */
export interface ToastActionButton {
	label: string;
	action: ToastClickAction;
}

/** Every valid `kind`, for validation messages and CLI help. */
export const TOAST_CLICK_ACTION_KINDS = [
	'review-translation',
	'jump-session',
	'open-file',
	'open-terminal',
	'open-browser',
	'open-url',
	'open-sketch',
	'undo-group-publish',
	'open-surface',
	'open-autorun-programme',
	'copy-text',
	'reveal-path',
] as const;

const VALID_CUE_TABS = new Set<string>(CUE_MODAL_TABS.map((t) => t.id));

export type ToastClickActionKind = (typeof TOAST_CLICK_ACTION_KINDS)[number];

/** Read a non-empty string field, or undefined when absent/blank/not a string. */
function str(raw: Record<string, unknown>, key: string): string | undefined {
	const value = raw[key];
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Validate an untrusted click-action payload (CLI / web / plugin).
 *
 * Returns `{}` when `raw` is absent (no click action is a valid toast),
 * `{ action }` on success, and `{ error }` with a human-readable reason when
 * the shape is wrong. Callers surface the error rather than dropping it, so a
 * malformed action never becomes a toast whose click does nothing.
 */
export function parseToastClickAction(raw: unknown): {
	action?: ToastClickAction;
	error?: string;
} {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== 'object') return { error: 'clickAction must be an object' };
	const obj = raw as Record<string, unknown>;
	const kind = obj.kind;

	switch (kind) {
		case 'review-translation': {
			const sessionId = str(obj, 'sessionId');
			const tabId = str(obj, 'tabId');
			const provider = str(obj, 'provider');
			if (!sessionId || !tabId || !provider || !isValidAgentId(provider))
				return {
					error:
						"clickAction kind 'review-translation' requires sessionId, tabId and a valid provider",
				};
			return { action: { kind, sessionId, tabId, provider } };
		}
		case 'jump-session': {
			const sessionId = str(obj, 'sessionId');
			if (!sessionId) return { error: "clickAction kind 'jump-session' requires sessionId" };
			return { action: { kind, sessionId, tabId: str(obj, 'tabId') } };
		}
		case 'open-file': {
			const sessionId = str(obj, 'sessionId');
			if (!sessionId) return { error: "clickAction kind 'open-file' requires sessionId" };
			const path = str(obj, 'path');
			if (!path) return { error: "clickAction kind 'open-file' requires path" };
			return { action: { kind, sessionId, path } };
		}
		case 'open-terminal': {
			const sessionId = str(obj, 'sessionId');
			if (!sessionId) return { error: "clickAction kind 'open-terminal' requires sessionId" };
			return { action: { kind, sessionId, tabRef: str(obj, 'tabRef') } };
		}
		case 'open-browser': {
			const sessionId = str(obj, 'sessionId');
			if (!sessionId) return { error: "clickAction kind 'open-browser' requires sessionId" };
			const tabId = str(obj, 'tabId');
			const url = str(obj, 'url');
			if (!tabId && !url) {
				return { error: "clickAction kind 'open-browser' requires tabId or url" };
			}
			return { action: { kind, sessionId, tabId, url } };
		}
		case 'open-url': {
			const url = str(obj, 'url');
			if (!url) return { error: "clickAction kind 'open-url' requires url" };
			return { action: { kind, url } };
		}
		case 'open-sketch': {
			const sessionId = str(obj, 'sessionId');
			const sketchId = str(obj, 'sketchId');
			if (!sessionId || !sketchId) {
				return { error: "clickAction kind 'open-sketch' requires sessionId and sketchId" };
			}
			const name = str(obj, 'name');
			return { action: { kind, sessionId, sketchId, ...(name ? { name } : {}) } };
		}
		case 'undo-group-publish': {
			const publishId = str(obj, 'publishId');
			if (!publishId) {
				return { error: "clickAction kind 'undo-group-publish' requires publishId" };
			}
			return { action: { kind, publishId } };
		}
		case 'open-surface': {
			const surface = str(obj, 'surface');
			if (surface !== 'cue') {
				return { error: "clickAction kind 'open-surface' requires surface 'cue'" };
			}
			const rawTab = obj.tab;
			let tab: CueSurfaceTabId | undefined;
			if (rawTab !== undefined && rawTab !== null && rawTab !== '') {
				if (typeof rawTab !== 'string' || !VALID_CUE_TABS.has(rawTab)) {
					return {
						error: `clickAction kind 'open-surface' has invalid tab '${String(rawTab)}' for surface 'cue'`,
					};
				}
				tab = rawTab as CueSurfaceTabId;
			}
			return {
				action: {
					kind,
					surface: 'cue',
					tab,
					escalationId: str(obj, 'escalationId'),
				},
			};
		}
		case 'open-autorun-programme': {
			const sessionId = str(obj, 'sessionId');
			const entryId = str(obj, 'entryId');
			if (!sessionId || !entryId) {
				return {
					error: "clickAction kind 'open-autorun-programme' requires sessionId and entryId",
				};
			}
			return { action: { kind, sessionId, entryId } };
		}
		case 'copy-text': {
			const text = str(obj, 'text');
			if (!text) return { error: "clickAction kind 'copy-text' requires text" };
			return { action: { kind, text } };
		}
		case 'reveal-path': {
			const path = str(obj, 'path');
			if (!path) return { error: "clickAction kind 'reveal-path' requires path" };
			return { action: { kind, path } };
		}
		default:
			return {
				error: `Invalid clickAction kind: ${String(kind)}. Must be one of: ${TOAST_CLICK_ACTION_KINDS.join(', ')}`,
			};
	}
}

/**
 * Validate an untrusted list of toast buttons. Returns `{}` when absent, and an
 * error naming the first bad entry otherwise, the same contract as
 * {@link parseToastClickAction}.
 */
export function parseToastActionButtons(raw: unknown): {
	actions?: ToastActionButton[];
	error?: string;
} {
	if (raw === undefined || raw === null) return {};
	if (!Array.isArray(raw)) return { error: 'actions must be an array' };
	const actions: ToastActionButton[] = [];
	for (const entry of raw) {
		const obj = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null;
		const label = obj ? str(obj, 'label') : undefined;
		if (!obj || !label) return { error: 'each toast action needs a label' };
		const parsed = parseToastClickAction(obj.action);
		if (parsed.error) return { error: parsed.error };
		if (!parsed.action) return { error: `toast action '${label}' needs an action` };
		actions.push({ label, action: parsed.action });
	}
	return { actions };
}
