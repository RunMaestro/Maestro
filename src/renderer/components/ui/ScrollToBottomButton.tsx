/**
 * ScrollToBottomButton - the floating "back to the latest" pill of a chat.
 *
 * Shown while the reader is scrolled up in a conversation. It pulses in the
 * accent color once something new arrives below them, with a count of the new
 * messages when the surface knows it, and a click jumps back to the bottom and
 * follows the conversation again. The AI Terminal and Quick Chat both draw it.
 */

import { ArrowDown } from 'lucide-react';
import type { Theme } from '../../types';

/**
 * Where the pill sits. `left` / `right` float it over a bottom corner of the
 * nearest positioned ancestor; `inline` leaves the positioning to the caller
 * (a wrapper that also carries a tooltip).
 */
export type ScrollToBottomPlacement = 'left' | 'right' | 'inline';

interface ScrollToBottomButtonProps {
	theme: Theme;
	placement: ScrollToBottomPlacement;
	/** Whether the surface is following its output (the pill then reads as "pinned"). */
	isAutoScrollActive?: boolean;
	hasNewMessages: boolean;
	newMessageCount: number;
	onClick: () => void;
	/**
	 * Show the explanation as a native `title`. Off for a caller that wraps the
	 * pill in its own tooltip, so the two do not stack.
	 */
	nativeTitle?: boolean;
}

const PLACEMENT_CLASSES: Record<ScrollToBottomPlacement, string> = {
	left: 'absolute bottom-4 left-6',
	right: 'absolute bottom-4 right-6',
	inline: '',
};

export function scrollToBottomLabel(hasNewMessages: boolean): string {
	return hasNewMessages
		? 'New messages (click to pin to bottom)'
		: 'Scroll to bottom (click to pin)';
}

export function ScrollToBottomButton({
	theme,
	placement,
	isAutoScrollActive = false,
	hasNewMessages,
	newMessageCount,
	onClick,
	nativeTitle = true,
}: ScrollToBottomButtonProps) {
	const highlighted = isAutoScrollActive || hasNewMessages;
	const label = scrollToBottomLabel(hasNewMessages);
	return (
		<button
			type="button"
			onClick={onClick}
			// Styling hook only (studio.css): Studio centers it above the composer.
			data-scroll-to-bottom
			aria-label={label}
			className={`${PLACEMENT_CLASSES[placement]} flex items-center gap-2 px-3 py-2 rounded-full shadow-lg transition-all hover:scale-105 z-20 outline-none`}
			style={{
				backgroundColor: highlighted ? theme.colors.accent : theme.colors.bgSidebar,
				color: highlighted ? theme.colors.accentForeground : theme.colors.textDim,
				border: `1px solid ${highlighted ? 'transparent' : theme.colors.border}`,
				animation:
					hasNewMessages && !isAutoScrollActive
						? 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite'
						: undefined,
			}}
			title={nativeTitle ? label : undefined}
		>
			<ArrowDown className="w-4 h-4" />
			{newMessageCount > 0 && !isAutoScrollActive && (
				<span className="text-xs font-bold">{newMessageCount > 99 ? '99+' : newMessageCount}</span>
			)}
		</button>
	);
}
