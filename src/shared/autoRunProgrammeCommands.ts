/**
 * Wire shape for the `auto_run_programme_command` message: the CLI half of the
 * programme's "Save as image" (`maestro-cli autorun programme --output`).
 *
 * The CLI reads History and builds the programme itself (`--json` needs no
 * app). Only the PNG needs the desktop: the CLI has no canvas, so it asks the
 * renderer that owns the agent to draw the run with the same
 * `renderAutoRunProgrammeImage()` the modal's button uses, and writes the bytes
 * it gets back. No dialog is involved on this path.
 */

export const PROGRAMME_COMMAND_ACTIONS = ['render'] as const;

export type ProgrammeCommandAction = (typeof PROGRAMME_COMMAND_ACTIONS)[number];

/** One programme command, already validated. */
export interface ProgrammeCommandRequest {
	action: ProgrammeCommandAction;
	/** Agent that ran the Auto Run. */
	sessionId: string;
	/** The run's final History entry (`AutoRunProgramme.entryId`). */
	entryId: string;
}

export interface ProgrammeCommandResult {
	success: boolean;
	/** `render`: the PNG as a `data:image/png;base64,` URL. */
	dataUrl?: string;
	error?: string;
}

/** Validate a raw bridge message into a request. */
export function parseProgrammeCommandRequest(
	message: Record<string, unknown>
): { ok: true; request: ProgrammeCommandRequest } | { ok: false; error: string } {
	const action = message.action;
	if (
		typeof action !== 'string' ||
		!PROGRAMME_COMMAND_ACTIONS.includes(action as ProgrammeCommandAction)
	) {
		return {
			ok: false,
			error: `Invalid or missing programme action. Must be one of: ${PROGRAMME_COMMAND_ACTIONS.join(', ')}`,
		};
	}
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId.trim() : '';
	if (!sessionId) return { ok: false, error: `programme ${action} requires a sessionId` };
	const entryId = typeof message.entryId === 'string' ? message.entryId.trim() : '';
	if (!entryId) return { ok: false, error: `programme ${action} requires an entryId` };
	return {
		ok: true,
		request: { action: action as ProgrammeCommandAction, sessionId, entryId },
	};
}

/** Narrow whatever came back over IPC to a result; a PNG data URL or an error. */
export function normalizeProgrammeCommandResult(raw: unknown): ProgrammeCommandResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid programme response' };
	}
	const candidate = raw as Partial<ProgrammeCommandResult>;
	if (candidate.success !== true) {
		return {
			success: false,
			error: typeof candidate.error === 'string' ? candidate.error : 'Programme command failed',
		};
	}
	if (
		typeof candidate.dataUrl !== 'string' ||
		!candidate.dataUrl.startsWith('data:image/png;base64,')
	) {
		return { success: false, error: 'Maestro returned no image' };
	}
	return { success: true, dataUrl: candidate.dataUrl };
}
