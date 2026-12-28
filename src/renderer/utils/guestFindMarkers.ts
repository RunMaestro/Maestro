/**
 * Guest-page scripts behind the browser tab's find-hit scrollbar ticks.
 *
 * A browser tab finds with Chromium's own `findInPage`, which reports a count
 * and the active hit but no positions, and on macOS paints no tickmarks of its
 * own on an overlay scrollbar. The tab reads the positions from the page
 * instead: `buildGuestFindPositionsScript()` runs in the guest through
 * `executeJavaScript` and returns where each hit sits, so the host can draw the
 * same `<SearchScrollMarkers>` every other find draws, over the guest's
 * scrollbar. Both scripts only read the page (and scroll it, for a tick click);
 * the query is embedded as a JSON string literal, never as code.
 */

/** What the guest reports back. Fractions are in document order. */
export interface GuestFindPositions {
	/** Each hit's place as a fraction (0-1) of the document's scroll height. */
	fractions: number[];
	/** Whether the document scrolls at all (no scrollbar, no ticks). */
	overflows: boolean;
	/** The guest scrollbar's width as a share of the guest viewport width. */
	scrollbarShare: number;
}

/** Hits beyond this are not placed: the ruler is already solid long before it. */
export const GUEST_FIND_MAX_POSITIONS = 2000;

/**
 * Script that finds every case-insensitive occurrence of `query` in the page's
 * rendered text and returns a `GuestFindPositions`. Text in `<script>`,
 * `<style>` and `<noscript>`, and text that renders no box, is skipped, which
 * is what Chromium's find skips too.
 */
export function buildGuestFindPositionsScript(query: string): string {
	return `(() => {
	const needle = ${JSON.stringify(query.toLowerCase())};
	const max = ${GUEST_FIND_MAX_POSITIONS};
	const root = document.scrollingElement || document.documentElement;
	const height = root ? root.scrollHeight : 0;
	const viewport = window.innerHeight;
	const out = { fractions: [], overflows: height > viewport + 1, scrollbarShare: 0 };
	if (window.innerWidth > 0 && document.documentElement) {
		out.scrollbarShare = Math.max(0, window.innerWidth - document.documentElement.clientWidth) / window.innerWidth;
	}
	if (!needle || !document.body || !(height > 0)) return out;
	const skip = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
		acceptNode: (node) =>
			node.parentElement && skip[node.parentElement.tagName]
				? NodeFilter.FILTER_REJECT
				: NodeFilter.FILTER_ACCEPT,
	});
	const range = document.createRange();
	const originTop = -window.scrollY;
	let node;
	while ((node = walker.nextNode()) && out.fractions.length < max) {
		const text = (node.nodeValue || '').toLowerCase();
		let at = text.indexOf(needle);
		while (at !== -1 && out.fractions.length < max) {
			range.setStart(node, at);
			range.setEnd(node, at + needle.length);
			const rect = range.getBoundingClientRect();
			if (rect.height > 0) {
				out.fractions.push(Math.min(1, Math.max(0, (rect.top - originTop) / height)));
			}
			at = text.indexOf(needle, at + needle.length);
		}
	}
	return out;
})()`;
}

/** Script that scrolls the guest so the point at `fraction` of its height is centered. */
export function buildGuestScrollToFractionScript(fraction: number): string {
	const safe = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
	return `(() => {
	const root = document.scrollingElement || document.documentElement;
	if (!root) return;
	window.scrollTo({ top: Math.max(0, ${safe} * root.scrollHeight - window.innerHeight / 2), behavior: 'smooth' });
})()`;
}

/** Narrow an untrusted `executeJavaScript` result to `GuestFindPositions`, or null. */
export function parseGuestFindPositions(value: unknown): GuestFindPositions | null {
	if (!value || typeof value !== 'object') return null;
	const raw = value as Record<string, unknown>;
	if (!Array.isArray(raw.fractions)) return null;
	const fractions = raw.fractions
		.slice(0, GUEST_FIND_MAX_POSITIONS)
		.filter((f): f is number => typeof f === 'number' && Number.isFinite(f))
		.map((f) => Math.min(1, Math.max(0, f)));
	const share =
		typeof raw.scrollbarShare === 'number' && Number.isFinite(raw.scrollbarShare)
			? Math.min(0.2, Math.max(0, raw.scrollbarShare))
			: 0;
	return { fractions, overflows: raw.overflows === true, scrollbarShare: share };
}
