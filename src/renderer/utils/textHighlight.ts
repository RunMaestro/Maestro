/**
 * Marking search matches in RENDERED text with the CSS Custom Highlight API.
 *
 * A highlight paints over DOM ranges and changes no markup, so it works on any
 * rendered surface (markdown, code blocks, a transcript) without that surface
 * knowing a search exists. The caller owns the `::highlight(<name>)` rule: the
 * registry is document-global, so each surface uses its own name and two
 * surfaces on screen together never clear each other's marks.
 *
 * A match is found inside ONE text node. Text that the renderer split across
 * elements (`**bold** text`) is not matched across the split; the find bars
 * have always worked this way.
 */

type HighlightRegistry = Map<string, unknown>;
type HighlightConstructor = new (...ranges: Range[]) => unknown;

/** The document's highlight registry, or null where the API does not exist (jsdom). */
function highlightRegistry(): HighlightRegistry | null {
	if (typeof CSS === 'undefined' || !('highlights' in CSS)) return null;
	return (CSS as unknown as { highlights: HighlightRegistry }).highlights;
}

/** True where `::highlight()` paints. False in jsdom and in old engines. */
export function supportsNamedHighlights(): boolean {
	return highlightRegistry() !== null;
}

/**
 * A Range for every match of `regex` in the text under `container`, in document
 * order. Zero-length matches are skipped. `maxRanges` stops the scan early on a
 * surface that only needs the first N.
 */
export function collectTextMatchRanges(
	container: Node,
	regex: RegExp,
	maxRanges = Number.POSITIVE_INFINITY
): Range[] {
	// `exec` on a non-global regex never advances, which would loop forever.
	const scan = regex.global ? regex : new RegExp(regex.source, `${regex.flags}g`);
	const ranges: Range[] = [];
	const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
	let textNode: Node | null = walker.nextNode();
	while (textNode !== null && ranges.length < maxRanges) {
		const text = textNode.textContent || '';
		if (text) {
			scan.lastIndex = 0;
			let m: RegExpExecArray | null = scan.exec(text);
			while (m !== null && ranges.length < maxRanges) {
				if (m[0].length === 0) {
					scan.lastIndex++;
				} else {
					const range = document.createRange();
					range.setStart(textNode, m.index);
					range.setEnd(textNode, m.index + m[0].length);
					ranges.push(range);
				}
				m = scan.exec(text);
			}
		}
		textNode = walker.nextNode();
	}
	return ranges;
}

/** Paint `ranges` under `::highlight(name)`. An empty list removes the highlight. */
export function setNamedHighlight(name: string, ranges: readonly Range[]): void {
	const registry = highlightRegistry();
	if (!registry) return;
	if (ranges.length === 0) {
		registry.delete(name);
		return;
	}
	const Highlight = (window as unknown as { Highlight: HighlightConstructor }).Highlight;
	registry.set(name, new Highlight(...ranges));
}

/** Remove the highlight registered under `name`, if any. */
export function clearNamedHighlight(name: string): void {
	highlightRegistry()?.delete(name);
}
