/**
 * The one Tab trap. `<Modal>` calls it from its own keydown handler, and
 * `LayerStackProvider` calls it for every other `focusTrap: 'strict'` layer that
 * hands `useModalLayer` its `containerRef`.
 */

const FOCUSABLE_SELECTOR = [
	'button:not(:disabled)',
	'[href]',
	'input:not(:disabled):not([type="hidden"])',
	'select:not(:disabled)',
	'textarea:not(:disabled)',
	'summary',
	'[contenteditable="true"]',
	'[tabindex]',
]
	.map((selector) => `${selector}:not([tabindex="-1"])`)
	.join(', ');

/** What Tab can reach inside `container`, in document order. */
export function focusableElementsIn(container: HTMLElement): HTMLElement[] {
	return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
		(element) =>
			!element.closest('[aria-hidden="true"], [inert]') &&
			// jsdom has no layout, so it has no checkVisibility either.
			(element.checkVisibility?.({ visibilityProperty: true }) ?? true)
	);
}

type TabKeyEvent = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>;

/**
 * Keep a Tab press inside `container`: wrap at either end, and pull focus in when
 * it is somewhere else. Anywhere in between, the browser moves focus itself.
 *
 * Position decides the wrap rather than "is this the first element", because
 * focus often starts on the dialog's own `tabIndex={-1}` card, and Shift+Tab from
 * there would otherwise walk out of the front.
 */
export function trapTabKey(event: TabKeyEvent, container: HTMLElement): void {
	if (event.key !== 'Tab') return;
	const focusables = focusableElementsIn(container);
	const active = document.activeElement;
	if (active && container.contains(active)) {
		const ahead = event.shiftKey
			? Node.DOCUMENT_POSITION_PRECEDING
			: Node.DOCUMENT_POSITION_FOLLOWING;
		const hasNext = focusables.some(
			(element) => (active.compareDocumentPosition(element) & ahead) !== 0
		);
		if (hasNext) return;
	}
	event.preventDefault();
	(event.shiftKey ? focusables[focusables.length - 1] : focusables[0])?.focus();
}
