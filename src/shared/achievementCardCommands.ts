/**
 * Wire shape for the `achievement_card_command` message: the CLI half of About
 * Maestro's "Share Your Card" (`maestro-cli achievement-card`).
 *
 * The card is drawn on a canvas, which only a renderer has, so the CLI asks
 * the desktop to draw it with the same `renderAchievementShareImage()` the
 * About preview, Copy to Clipboard and Save as Image use.
 *
 * - `render`: answer with the PNG; the CLI writes the bytes (`--output`).
 * - `copy`: draw it and put it on the clipboard, as Copy to Clipboard does.
 *
 * `background` picks the painting the card is drawn on; without it the desktop
 * uses the one last chosen in the preview. The result names the one it used.
 */

import {
	isAchievementCardBackgroundId,
	resolveAchievementCardBackground,
	type AchievementCardBackgroundId,
} from './achievementCardBackgrounds';

export const ACHIEVEMENT_CARD_ACTIONS = ['render', 'copy'] as const;

export type AchievementCardAction = (typeof ACHIEVEMENT_CARD_ACTIONS)[number];

export interface AchievementCardCommandRequest {
	action: AchievementCardAction;
	/** The painting to draw on; absent: the one last chosen in the preview. */
	background?: AchievementCardBackgroundId;
}

export interface AchievementCardCommandResult {
	success: boolean;
	/** The PNG as a `data:image/png;base64,` URL (both actions). */
	dataUrl?: string;
	/** The file name Save as Image offers (`maestro-achievement-level-<n>.png`). */
	fileName?: string;
	/** `copy`: the image is on the clipboard. */
	copied?: boolean;
	/** The painting the card was drawn on. */
	background?: AchievementCardBackgroundId;
	error?: string;
}

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

/** Validate a raw bridge message into a request. */
export function parseAchievementCardCommandRequest(
	message: Record<string, unknown>
): { ok: true; request: AchievementCardCommandRequest } | { ok: false; error: string } {
	const action = message.action;
	if (
		typeof action !== 'string' ||
		!ACHIEVEMENT_CARD_ACTIONS.includes(action as AchievementCardAction)
	) {
		return {
			ok: false,
			error: `Invalid or missing achievement card action. Must be one of: ${ACHIEVEMENT_CARD_ACTIONS.join(', ')}`,
		};
	}
	if (message.background === undefined) {
		return { ok: true, request: { action: action as AchievementCardAction } };
	}
	const background =
		typeof message.background === 'string'
			? resolveAchievementCardBackground(message.background)
			: null;
	if (!background) {
		return { ok: false, error: 'Unknown achievement card background' };
	}
	return { ok: true, request: { action: action as AchievementCardAction, background } };
}

/** Narrow whatever came back over IPC to a result: a PNG data URL or an error. */
export function normalizeAchievementCardCommandResult(raw: unknown): AchievementCardCommandResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid achievement card response' };
	}
	const candidate = raw as Partial<AchievementCardCommandResult>;
	if (candidate.success !== true) {
		return {
			success: false,
			error:
				typeof candidate.error === 'string' ? candidate.error : 'Achievement card command failed',
		};
	}
	if (typeof candidate.dataUrl !== 'string' || !candidate.dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
		return { success: false, error: 'Maestro returned no image' };
	}
	return {
		success: true,
		dataUrl: candidate.dataUrl,
		...(typeof candidate.fileName === 'string' ? { fileName: candidate.fileName } : {}),
		...(candidate.copied === true ? { copied: true } : {}),
		...(isAchievementCardBackgroundId(candidate.background)
			? { background: candidate.background }
			: {}),
	};
}
