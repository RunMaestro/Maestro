/**
 * Where a scrolled-up transcript was left, as the row the reader was looking at
 * and how far into it, instead of an absolute `scrollTop`.
 *
 * An absolute offset cannot survive a remount. Transcript rows carry
 * `content-visibility: auto` with an `auto` intrinsic size, so a row that was
 * ever drawn keeps its real height while a freshly mounted one is laid out at
 * the estimate (`contain-intrinsic-size`). A long conversation the user watched
 * stream in is therefore several times taller while it is on screen than the
 * same rows are right after a tab switch or a restart, and the saved offset
 * lands in a different part of the conversation. A row id plus an offset into
 * that row means the same thing in both layouts.
 */

/** The row a scrolled-up transcript was left on. */
export interface TranscriptScrollAnchor {
	/** `data-log-id` of the first row whose box reaches the viewport top. */
	logId: string;
	/** Pixels of that row above the viewport top (0 = row top at the viewport top). */
	offset: number;
}

const ROW_SELECTOR = '[data-log-id]';

/** True for a value that has the shape of a stored anchor. */
export function isTranscriptScrollAnchor(value: unknown): value is TranscriptScrollAnchor {
	if (!value || typeof value !== 'object') return false;
	const candidate = value as Partial<TranscriptScrollAnchor>;
	return (
		typeof candidate.logId === 'string' &&
		candidate.logId.length > 0 &&
		typeof candidate.offset === 'number' &&
		Number.isFinite(candidate.offset) &&
		candidate.offset >= 0
	);
}

/**
 * The row at the top of the viewport, or undefined when no row is laid out
 * there. Rows folded away (zero height) are skipped: they cannot be scrolled to.
 */
export function captureTranscriptScrollAnchor(
	container: HTMLElement
): TranscriptScrollAnchor | undefined {
	const viewportTop = container.getBoundingClientRect().top;
	for (const row of container.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
		const rect = row.getBoundingClientRect();
		if (rect.height <= 0 || rect.bottom <= viewportTop) continue;
		const logId = row.getAttribute('data-log-id');
		if (!logId) continue;
		return { logId, offset: Math.max(0, Math.round(viewportTop - rect.top)) };
	}
	return undefined;
}

function findRow(container: HTMLElement, logId: string): HTMLElement | undefined {
	for (const row of container.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
		if (row.getAttribute('data-log-id') === logId) return row;
	}
	return undefined;
}

export type AnchorAlignment = 'missing' | 'pending' | 'reached';

/**
 * Move the scroll offset one step toward the anchor.
 *
 * - `missing`: the row is not mounted, so the caller falls back to the offset.
 * - `pending`: the row is still at its estimated height, shorter than the
 *   saved offset. The row is parked just inside the viewport so it gets drawn
 *   at its real height, and the next call (on the resize that follows) lands
 *   the full offset. Scrolling the whole offset now would park the row above
 *   the viewport, where `content-visibility: auto` never draws it.
 * - `reached`: the row sits at the saved offset.
 */
export function alignToTranscriptScrollAnchor(
	container: HTMLElement,
	anchor: TranscriptScrollAnchor
): AnchorAlignment {
	const row = findRow(container, anchor.logId);
	if (!row) return 'missing';
	const rect = row.getBoundingClientRect();
	const reachable = rect.height > anchor.offset;
	const offset = reachable ? anchor.offset : Math.max(0, rect.height - 1);
	const delta = rect.top - container.getBoundingClientRect().top + offset;
	if (Math.abs(delta) > 1) container.scrollTop += delta;
	if (!reachable) return 'pending';
	const landed = row.getBoundingClientRect().top - container.getBoundingClientRect().top;
	return Math.abs(landed + anchor.offset) <= 1 ? 'reached' : 'pending';
}
