/**
 * Turns the HTML a DataviewJS block was last rendered as (kept by main in the render cache) back into DOM,
 * for a `paint` message (see "The render cache" in docs/agent-guides/DATAVIEW.md).
 *
 * This is the only place the guest parses an HTML string. The string is trusted only because main accepts a
 * cache write from the desktop renderer alone; the guest's own `render.done` produced it.
 */

/** Marks the container whose output was painted from the cache rather than rendered by a run. */
export const PAINTED_ATTRIBUTE = 'data-dataview-painted';

/** A container holding `html`, marked as painted. The caller places it in the block. */
export function paintedContainer(doc: Document, html: string): HTMLElement {
	const container = doc.createElement('div');
	container.setAttribute(PAINTED_ATTRIBUTE, '');
	container.innerHTML = html;
	return container;
}
