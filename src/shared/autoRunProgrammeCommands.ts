/**
 * Wire shape for the `auto_run_programme_command` message: the CLI half of the
 * programme's "Save as image" (`maestro-cli autorun programme --output`) and of
 * its review queue (`--queue`, `--step`, `--dismiss`, `--dismiss-all`).
 *
 * The CLI reads History and builds the programme itself (`--json` needs no
 * app). Only the PNG needs the desktop: the CLI has no canvas, so it asks the
 * renderer that owns the agent to draw the run with the same
 * `renderAutoRunProgrammeImage()` the modal's button uses, and writes the bytes
 * it gets back. No dialog is involved on this path. The review queue lives in
 * the renderer too (`autoRunReviewStore`), so its read and its dismissals go
 * the same way.
 */

export const PROGRAMME_COMMAND_ACTIONS = [
	'render',
	'queue',
	'step',
	'dismiss',
	'dismiss-all',
] as const;

export const PROGRAMME_STEP_DIRECTIONS = ['next', 'prev'] as const;

export type ProgrammeCommandAction = (typeof PROGRAMME_COMMAND_ACTIONS)[number];

/**
 * One programme command, already validated.
 *
 * - `render`: draw one run's programme as a PNG.
 * - `queue`: read the review queue (the finished runs waiting to be reviewed).
 * - `step`: Prev / Next in the queue, as the modal's arrows do.
 * - `dismiss`: take one run out of the queue.
 * - `dismiss-all`: empty the queue, or with a `sessionId` take out every run
 *   of that agent (the modal's Dismiss all, which clears the agent on screen).
 *
 * A `sessionId` routes the request to the window that owns that agent; without
 * one it goes to the main window.
 */
export type ProgrammeCommandRequest =
	| {
			action: 'render';
			/** Agent that ran the Auto Run. */
			sessionId: string;
			/** The run's final History entry (`AutoRunProgramme.entryId`). */
			entryId: string;
	  }
	| { action: 'dismiss'; entryId: string; sessionId?: string }
	| {
			action: 'step';
			direction: (typeof PROGRAMME_STEP_DIRECTIONS)[number];
			sessionId?: undefined;
			entryId?: undefined;
	  }
	| { action: 'dismiss-all'; sessionId?: string; entryId?: undefined }
	| { action: 'queue'; sessionId?: undefined; entryId?: undefined };

/** One run in the review queue, as the CLI reads it. */
export interface ProgrammeQueueEntry {
	entryId: string;
	sessionId?: string;
	/** The agent's Left Bar name, when the app knows it. */
	agentName?: string;
	finishedAt: number;
	/** The programme's title, once the run's programme has been built. */
	title?: string;
	/** The review the modal shows (or would show) now. */
	current: boolean;
	/**
	 * The run's agent has a review waiting to open by itself, the next time the
	 * user is on that agent (its Left Bar row shows the unread dot).
	 */
	waiting?: boolean;
}

/** The review queue after a `queue`, `step`, `dismiss` or `dismiss-all`. */
export interface ProgrammeQueueSnapshot {
	/** Whether the programme modal is on screen. */
	open: boolean;
	/** "Auto Run 2 of 5" among the runs of the agent on screen, or `null` when the queue is empty. */
	counter: string | null;
	/** Oldest finish first. */
	reviews: ProgrammeQueueEntry[];
}

export interface ProgrammeCommandResult {
	success: boolean;
	/** `render`: the PNG as a `data:image/png;base64,` URL. */
	dataUrl?: string;
	/** `queue`, `step`, `dismiss`, `dismiss-all`: the queue as it is now. */
	queue?: ProgrammeQueueSnapshot;
	error?: string;
}

function trimmedId(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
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
	const sessionId = trimmedId(message.sessionId);
	const entryId = trimmedId(message.entryId);
	switch (action as ProgrammeCommandAction) {
		case 'render':
			if (!sessionId) return { ok: false, error: 'programme render requires a sessionId' };
			if (!entryId) return { ok: false, error: 'programme render requires an entryId' };
			return { ok: true, request: { action: 'render', sessionId, entryId } };
		case 'dismiss':
			if (!entryId) return { ok: false, error: 'programme dismiss requires an entryId' };
			return {
				ok: true,
				request: { action: 'dismiss', entryId, ...(sessionId ? { sessionId } : {}) },
			};
		case 'step': {
			const direction = message.direction;
			if (
				typeof direction !== 'string' ||
				!PROGRAMME_STEP_DIRECTIONS.includes(direction as 'next' | 'prev')
			) {
				return {
					ok: false,
					error: `programme step requires a direction: ${PROGRAMME_STEP_DIRECTIONS.join(' or ')}`,
				};
			}
			return { ok: true, request: { action: 'step', direction: direction as 'next' | 'prev' } };
		}
		case 'dismiss-all':
			return { ok: true, request: { action: 'dismiss-all', ...(sessionId ? { sessionId } : {}) } };
		case 'queue':
			return { ok: true, request: { action: 'queue' } };
	}
}

function isQueueSnapshot(value: unknown): value is ProgrammeQueueSnapshot {
	if (!value || typeof value !== 'object') return false;
	const candidate = value as Partial<ProgrammeQueueSnapshot>;
	return (
		typeof candidate.open === 'boolean' &&
		(candidate.counter === null || typeof candidate.counter === 'string') &&
		Array.isArray(candidate.reviews) &&
		candidate.reviews.every(
			(review) =>
				!!review &&
				typeof review.entryId === 'string' &&
				typeof review.finishedAt === 'number' &&
				typeof review.current === 'boolean'
		)
	);
}

/**
 * Narrow whatever came back over IPC to a result: a PNG data URL for `render`,
 * the queue for every other action, or an error.
 */
export function normalizeProgrammeCommandResult(
	raw: unknown,
	action: ProgrammeCommandAction = 'render'
): ProgrammeCommandResult {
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
	if (action !== 'render') {
		if (!isQueueSnapshot(candidate.queue)) {
			return { success: false, error: 'Maestro returned no review queue' };
		}
		return { success: true, queue: candidate.queue };
	}
	if (
		typeof candidate.dataUrl !== 'string' ||
		!candidate.dataUrl.startsWith('data:image/png;base64,')
	) {
		return { success: false, error: 'Maestro returned no image' };
	}
	return { success: true, dataUrl: candidate.dataUrl };
}
