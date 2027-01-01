/**
 * Wire shape for the `draft_command` message - the CLI half of the Draft
 * Messages review modal (Cmd+K -> "Review All Draft Messages").
 *
 * A draft is an AI tab's unsent composer text, with any staged images and
 * Design Mode chips. The modal lists them across agents and lets the user edit,
 * delete, or send them; `maestro-cli drafts` reaches the same four verbs. This
 * module lives in `shared/` because all three processes need it: the CLI builds
 * the request, the main process validates it on the way through, and the
 * renderer - which owns every draft - answers it.
 *
 * One message with an `action` rather than four, for the reason the snooze
 * bridge gives: four parallel callbacks, IPC channels and renderer handlers
 * would be four chances to drift from the click path each mirrors.
 */

import {
	parseStationAttachmentRequest,
	type StationAttachmentRequest,
	type StationAttachmentResult,
} from './stationChatAttachments';

/** The verbs a draft command can carry. */
export const DRAFT_COMMAND_ACTIONS = ['list', 'edit', 'send', 'delete', 'attach'] as const;

export type DraftCommandAction = (typeof DRAFT_COMMAND_ACTIONS)[number];

/** Narrow an unknown value to a draft action. */
export function isDraftCommandAction(value: unknown): value is DraftCommandAction {
	return typeof value === 'string' && DRAFT_COMMAND_ACTIONS.includes(value as DraftCommandAction);
}

/** One draft command, already validated. */
export type DraftCommandRequest =
	| {
			action: 'attach';
			sessionId: string;
			attachment: StationAttachmentRequest;
			all?: never;
			tabIds?: never;
	  }
	| DraftCommandBody;

export interface DraftCommandBody {
	action: Exclude<DraftCommandAction, 'attach'>;
	/**
	 * The agent the request is about. Optional filter on `list`; on a write it
	 * scopes the request to that agent's tabs, which is also what routes it to
	 * the window holding that agent.
	 */
	sessionId?: string;
	/** `edit` / `send` / `delete`: the AI tabs whose drafts to act on. */
	tabIds?: string[];
	/**
	 * `send` / `delete`: act on every listed draft (of `sessionId`'s agent when
	 * it is set). The CLI's equivalent of the modal's Select All, and the only
	 * way to reach "everything" - an empty `tabIds` means nothing, never all.
	 */
	all?: boolean;
	/** `edit` only: the draft's new text. An empty string is a real value. */
	text?: string;
}

/**
 * One draft, flattened for the wire. The staged images and chips are counted,
 * not carried: they are data URLs, and a list of ten drafts would otherwise put
 * megabytes on a socket to answer "what is waiting to be sent?".
 */
export interface DraftMessageSummary {
	agentId: string;
	agentName: string;
	tabId: string;
	tabName: string;
	text: string;
	imageCount: number;
	designPickCount: number;
	/**
	 * The agent is busy or already has work queued, so a send joins the queue
	 * behind it rather than starting at once.
	 */
	waits: boolean;
}

/** What the renderer answers a draft command with. */
export interface DraftCommandResult {
	success: boolean;
	error?: string;
	/**
	 * `list`: every sendable draft. `send` / `delete`: the drafts the command
	 * acted on, as they were just before it did. `edit`: the draft as it now is.
	 */
	drafts?: DraftMessageSummary[];
	/** Requested tab ids that hold no sendable draft (nothing done for them). */
	missing?: string[];
	attachment?: StationAttachmentResult;
}

/**
 * Narrow whatever the renderer sent back to a result. A malformed answer (a
 * browser client left open across an update) becomes a failed command rather
 * than a `success: undefined` the CLI would report as done.
 */
export function normalizeDraftCommandResult(raw: unknown): DraftCommandResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid draft response' };
	}
	const candidate = raw as Partial<DraftCommandResult>;
	if (candidate.success !== true) {
		return {
			success: false,
			error: typeof candidate.error === 'string' ? candidate.error : 'Draft command failed',
			...(candidate.attachment ? { attachment: candidate.attachment } : {}),
		};
	}
	return {
		success: true,
		...(Array.isArray(candidate.drafts) ? { drafts: candidate.drafts } : {}),
		...(candidate.attachment ? { attachment: candidate.attachment } : {}),
		...(Array.isArray(candidate.missing) ? { missing: candidate.missing } : {}),
	};
}

/**
 * Validate a raw `draft_command` message.
 *
 * Runs in the main process, between a CLI that can be any version and the
 * renderer. A write must say what it acts on: `send` / `delete` take tab ids or
 * an explicit `all`, so a request that lost its ids on the way can never turn
 * into "send everything".
 *
 * @returns The validated request, or a message naming what is missing.
 */
export function parseDraftCommandRequest(
	message: Record<string, unknown>
): { ok: true; request: DraftCommandRequest } | { ok: false; error: string } {
	const action = message.action;
	if (!isDraftCommandAction(action)) {
		return {
			ok: false,
			error: `Invalid or missing draft action. Must be one of: ${DRAFT_COMMAND_ACTIONS.join(', ')}`,
		};
	}

	if (action === 'attach') {
		try {
			const attachment = parseStationAttachmentRequest(message.attachment);
			if (message.sessionId !== attachment.sessionId) {
				return { ok: false, error: 'The attachment target must match the requested agent.' };
			}
			if (!attachment.placement)
				return { ok: false, error: 'Choose temporary or project placement.' };
			return { ok: true, request: { action, sessionId: attachment.sessionId, attachment } };
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : 'Invalid attachment request',
			};
		}
	}

	const sessionId = typeof message.sessionId === 'string' ? message.sessionId.trim() : '';
	const tabIds = Array.isArray(message.tabIds)
		? [
				...new Set(
					message.tabIds
						.filter((id): id is string => typeof id === 'string')
						.map((id) => id.trim())
						.filter(Boolean)
				),
			]
		: [];
	const all = message.all === true;

	if (action === 'edit') {
		if (tabIds.length !== 1) return { ok: false, error: 'draft edit requires exactly one tab id' };
		if (typeof message.text !== 'string') {
			return { ok: false, error: 'draft edit requires the new text' };
		}
	}
	if ((action === 'send' || action === 'delete') && !all && tabIds.length === 0) {
		return { ok: false, error: `draft ${action} requires tab ids or all` };
	}

	return {
		ok: true,
		request: {
			action,
			...(sessionId ? { sessionId } : {}),
			...(tabIds.length > 0 ? { tabIds } : {}),
			...(all && action !== 'list' && action !== 'edit' ? { all: true } : {}),
			...(action === 'edit' ? { text: message.text as string } : {}),
		},
	};
}
