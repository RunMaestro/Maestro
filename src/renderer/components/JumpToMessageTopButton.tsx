/**
 * JumpToMessageTopButton
 *
 * Bottom-left "jump to top of this message" affordance shared between the
 * AI terminal log items and the group chat message bubbles. Hides itself
 * when the target message is already fully visible within its scroll
 * container (the button would otherwise be a no-op) or when the message is
 * short - on anything under MIN_LINES the jump affordance is just visual
 * noise.
 */

import { useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowUp } from 'lucide-react';
import type { Theme } from '../types';
import { scrollMessageToTop } from '../utils/messageScrollNavigation';
import { formatShortcutKeys } from '../utils/shortcutFormatter';

/** Only surface the jump affordance once a message reaches this many lines. */
const MIN_LINES = 20;

interface JumpToMessageTopButtonProps {
	/** Ref to the scrolling viewport that contains the message. */
	scrollContainerRef: RefObject<HTMLElement | null>;
	/** Explicit ref to the message element. Preferred when available. */
	messageRef?: RefObject<HTMLElement | null>;
	/**
	 * Fallback CSS selector resolved via `closest()` from the button itself.
	 * Use when each message isn't a discrete component with its own ref.
	 */
	messageAncestorSelector?: string;
	theme: Theme;
}

export function JumpToMessageTopButton({
	scrollContainerRef,
	messageRef,
	messageAncestorSelector,
	theme,
}: JumpToMessageTopButtonProps) {
	const buttonRef = useRef<HTMLButtonElement>(null);
	const targetRef = useRef<HTMLElement | null>(null);
	const [visible, setVisible] = useState(false);

	// Resolve the message element and measure ONLY on hover/focus instead of
	// creating an IntersectionObserver + ResizeObserver + sync getComputedStyle()
	// per message at mount (which caused N forced synchronous layouts on every
	// agent switch).
	useEffect(() => {
		const target =
			messageRef?.current ??
			(messageAncestorSelector && buttonRef.current
				? buttonRef.current.closest<HTMLElement>(messageAncestorSelector)
				: null);
		targetRef.current = target;
		if (!target) return;

		const evaluate = () => {
			const container = scrollContainerRef.current;
			if (!container) {
				setVisible(false);
				return;
			}
			const style = getComputedStyle(target);
			let lineHeight = parseFloat(style.lineHeight);
			if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
				lineHeight = parseFloat(style.fontSize) * 1.2 || 16;
			}
			if (target.scrollHeight < lineHeight * MIN_LINES) {
				setVisible(false);
				return;
			}
			const tRect = target.getBoundingClientRect();
			const cRect = container.getBoundingClientRect();
			const fullyVisible = tRect.top >= cRect.top - 1 && tRect.bottom <= cRect.bottom + 1;
			setVisible(!fullyVisible);
		};

		target.addEventListener('mouseenter', evaluate, { passive: true });
		target.addEventListener('focusin', evaluate, { passive: true });
		return () => {
			target.removeEventListener('mouseenter', evaluate);
			target.removeEventListener('focusin', evaluate);
		};
	}, [messageRef, messageAncestorSelector, scrollContainerRef]);

	return (
		<button
			ref={buttonRef}
			type="button"
			onClick={() => {
				const container = scrollContainerRef.current;
				const target = targetRef.current;
				if (container && target) scrollMessageToTop(container, target);
			}}
			className="absolute bottom-2 left-2 p-1.5 rounded opacity-0 group-hover:opacity-50 hover:!opacity-100"
			data-message-footer-control
			style={{
				color: theme.colors.textDim,
				transition: 'opacity 0.15s ease-in-out',
				display: !visible ? 'none' : undefined,
			}}
			title={`Jump to top of this message (${formatShortcutKeys(['Shift', 'ArrowUp'])} for previous)`}
			aria-label="Jump to top of this message"
		>
			<ArrowUp className="w-3.5 h-3.5" />
		</button>
	);
}
