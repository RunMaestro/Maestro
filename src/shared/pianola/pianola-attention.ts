/**
 * What the person closed on the page, and when they were last here. PURE. It holds
 * no text from a chat, only keys.
 */

import { isRecord } from '../typeGuards';

export interface PianolaAttention {
	/** Epoch ms by key: a chat's question that no decision log could close. */
	dismissed: Record<string, number>;
	/** When the person last used Maestro. Null until that was seen once. */
	seenAt: number | null;
}

export type PianolaAttentionChange =
	| { dismiss: string }
	| { dismissMany: string[] }
	| { undismiss: string[] }
	| { seenAt: number };

export const NO_ATTENTION: PianolaAttention = { dismissed: {}, seenAt: null };

const MAX_KEY_CHARS = 500;
/** The oldest go first. By then the chat has long moved on. */
const MAX_DISMISSED = 500;

const isKey = (value: unknown): value is string =>
	typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY_CHARS;
const isTime = (value: unknown): value is number =>
	Number.isSafeInteger(value) && Number(value) >= 0;

/** Read stored attention. What cannot be read is forgotten, which only shows more. */
export function readPianolaAttention(raw: unknown): PianolaAttention {
	if (!isRecord(raw)) return NO_ATTENTION;
	const dismissed = Object.entries(isRecord(raw.dismissed) ? raw.dismissed : {}).filter(
		(entry): entry is [string, number] => isKey(entry[0]) && isTime(entry[1])
	);
	return {
		dismissed: Object.fromEntries(dismissed.sort(([, a], [, b]) => b - a).slice(0, MAX_DISMISSED)),
		seenAt: isTime(raw.seenAt) ? raw.seenAt : null,
	};
}

export function readPianolaAttentionChange(raw: unknown): PianolaAttentionChange | null {
	if (!isRecord(raw)) return null;
	if (isKey(raw.dismiss)) return { dismiss: raw.dismiss };
	if (Array.isArray(raw.dismissMany)) {
		const keys = raw.dismissMany.filter(isKey).slice(0, MAX_DISMISSED);
		return keys.length > 0 ? { dismissMany: keys } : null;
	}
	if (Array.isArray(raw.undismiss)) {
		const keys = raw.undismiss.filter(isKey).slice(0, MAX_DISMISSED);
		return keys.length > 0 ? { undismiss: keys } : null;
	}
	return isTime(raw.seenAt) ? { seenAt: raw.seenAt } : null;
}

export function applyPianolaAttention(
	state: PianolaAttention,
	change: PianolaAttentionChange,
	now: number
): PianolaAttention {
	if ('seenAt' in change) {
		return { ...state, seenAt: Math.min(now, Math.max(state.seenAt ?? 0, change.seenAt)) };
	}
	if ('undismiss' in change) {
		const remove = new Set(change.undismiss);
		const kept = Object.fromEntries(
			Object.entries(state.dismissed).filter(([key]) => !remove.has(key))
		);
		return readPianolaAttention({
			...state,
			dismissed: kept,
		});
	}
	if ('dismissMany' in change) {
		const added = Object.fromEntries(change.dismissMany.map((key) => [key, now]));
		return readPianolaAttention({
			...state,
			dismissed: { ...state.dismissed, ...added },
		});
	}
	return readPianolaAttention({
		...state,
		dismissed: { ...state.dismissed, [change.dismiss]: now },
	});
}
