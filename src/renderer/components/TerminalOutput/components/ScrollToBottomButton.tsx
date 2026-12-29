import { ArrowDown } from 'lucide-react';
import type { Theme } from '../../../types';

interface ScrollToBottomButtonProps {
	theme: Theme;
	userMessageAlignment: 'left' | 'right';
	isAutoScrollActive: boolean;
	hasNewMessages: boolean;
	newMessageCount: number;
	onClick: () => void;
}

export function ScrollToBottomButton({
	theme,
	isAutoScrollActive,
	hasNewMessages,
	newMessageCount,
	onClick,
}: ScrollToBottomButtonProps) {
	const showCount = newMessageCount > 0 && !isAutoScrollActive;
	const isHighlighted = isAutoScrollActive || hasNewMessages;

	return (
		<button
			onClick={onClick}
			className={`absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center justify-center gap-1.5 ${showCount ? 'px-3 py-2' : 'w-9 h-9'} rounded-full shadow-lg transition-all hover:scale-105 z-20 outline-none`}
			style={{
				backgroundColor: isHighlighted
					? theme.colors.accent
					: theme.mode === 'light'
						? theme.colors.bgSidebar
						: `color-mix(in srgb, ${theme.colors.bgSidebar} 88%, transparent)`,
				backdropFilter: theme.mode === 'light' ? undefined : 'blur(10px)',
				color: isHighlighted ? theme.colors.accentForeground : theme.colors.textMain,
				border: `1px solid ${isHighlighted ? 'transparent' : theme.colors.border}`,
				animation:
					hasNewMessages && !isAutoScrollActive
						? 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite'
						: undefined,
			}}
			title={
				hasNewMessages ? 'New messages (click to pin to bottom)' : 'Scroll to bottom (click to pin)'
			}
		>
			<ArrowDown className="w-4 h-4" />
			{showCount && (
				<span className="text-xs font-bold">{newMessageCount > 99 ? '99+' : newMessageCount}</span>
			)}
		</button>
	);
}
