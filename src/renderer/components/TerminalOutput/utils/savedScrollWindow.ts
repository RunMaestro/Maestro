import { safeLocalStorage, safeStorageGet, safeStorageSet } from '../../../utils/safeLocalStorage';
import { isTranscriptScrollAnchor, type TranscriptScrollAnchor } from './transcriptScrollAnchor';

/**
 * What a scrolled-up conversation needs to reopen where it was left: how many
 * of its newest entries the progressive render window had mounted (a tail
 * count, which survives trimming on restart where a raw startIndex would not),
 * and the row the reader was on.
 *
 * The two live in one record because they only mean something together: the
 * restored window must mount the anchor row for the restore to find it.
 *
 * Each conversation uses its own localStorage key so multiple windows never
 * overwrite each other's records, while steady-state tabs (at bottom) leave no
 * key behind.
 */
export interface SavedScrollWindow {
	tail: number;
	anchor?: TranscriptScrollAnchor;
}

const MAX_SAVED_SCROLL_WINDOWS = 200;
// Kept from when the record held only the window start, so records saved
// before the anchor existed are still read back.
const STORAGE_PREFIX = 'maestro:transcriptScrollWindowStart:';

const byConversation = new Map<string, SavedScrollWindow>();

/** Parse a stored record: JSON, or the bare tail count written before anchors. */
export function parseSavedScrollWindow(raw: string): SavedScrollWindow | undefined {
	if (/^\d+$/.test(raw)) {
		const tail = Number.parseInt(raw, 10);
		return tail > 0 ? { tail } : undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== 'object') return undefined;
	const { tail, anchor } = parsed as { tail?: unknown; anchor?: unknown };
	if (typeof tail !== 'number' || !Number.isInteger(tail) || tail <= 0) return undefined;
	return isTranscriptScrollAnchor(anchor) ? { tail, anchor } : { tail };
}

export function readSavedScrollWindow(conversationKey: string): SavedScrollWindow | undefined {
	const cached = byConversation.get(conversationKey);
	if (cached !== undefined) return cached;
	const raw = safeStorageGet(`${STORAGE_PREFIX}${conversationKey}`);
	if (raw === null) return undefined;
	const parsed = parseSavedScrollWindow(raw);
	if (parsed) byConversation.set(conversationKey, parsed);
	return parsed;
}

/** True once the conversation has a record (it was left scrolled up). */
export function hasSavedScrollWindow(conversationKey: string): boolean {
	return byConversation.has(conversationKey);
}

/**
 * Record the window size and, when given, the row the reader is on. Omitting
 * `anchor` keeps the one already recorded: a history prepend above the
 * viewport changes the window but not the row being read.
 */
export function recordSavedScrollWindow(
	conversationKey: string,
	tailCount: number,
	anchor?: TranscriptScrollAnchor
): void {
	const prev = byConversation.get(conversationKey);
	// Delete first so the re-insert moves the key to the newest end of the LRU.
	byConversation.delete(conversationKey);
	const next: SavedScrollWindow = { tail: Math.max(1, tailCount) };
	const nextAnchor = anchor ?? prev?.anchor;
	if (nextAnchor) next.anchor = nextAnchor;
	byConversation.set(conversationKey, next);
	if (byConversation.size > MAX_SAVED_SCROLL_WINDOWS) {
		const oldestKey = byConversation.keys().next().value;
		if (oldestKey !== undefined) {
			byConversation.delete(oldestKey);
			try {
				safeLocalStorage()?.removeItem(`${STORAGE_PREFIX}${oldestKey}`);
			} catch {
				// Storage blocked: the in-memory map is already trimmed.
			}
		}
	}
	const changed =
		prev?.tail !== next.tail ||
		prev?.anchor?.logId !== next.anchor?.logId ||
		prev?.anchor?.offset !== next.anchor?.offset;
	// Non-fatal on failure: the in-memory map still covers same-session switches.
	if (changed) safeStorageSet(`${STORAGE_PREFIX}${conversationKey}`, JSON.stringify(next));
}

export function clearSavedScrollWindow(conversationKey: string): void {
	byConversation.delete(conversationKey);
	try {
		safeLocalStorage()?.removeItem(`${STORAGE_PREFIX}${conversationKey}`);
	} catch {
		// Storage blocked: nothing persisted to clear.
	}
}

/** Test seam: forget the in-memory records (localStorage is left alone). */
export function resetSavedScrollWindowsForTests(): void {
	byConversation.clear();
}
