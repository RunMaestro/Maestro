import React, { memo } from 'react';
import type { MutableRefObject } from 'react';
import type { Theme } from '../../../types';
import { highlightSlashCommand } from '../../../utils/search';
import type { SlashCommand } from '../types';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';

interface SlashCommandPopoverProps {
	isOpen: boolean;
	commands: SlashCommand[];
	inputValueLower: string;
	selectedIndex: number;
	itemRefs: MutableRefObject<(HTMLButtonElement | null)[]>;
	theme: Theme;
	setInputValue: (value: string) => void;
	setSlashCommandOpen: (open: boolean) => void;
	setSelectedSlashCommandIndex: (index: number) => void;
	inputRef: React.RefObject<HTMLTextAreaElement>;
}

export const SlashCommandPopover = memo(function SlashCommandPopover({
	isOpen,
	commands,
	inputValueLower,
	selectedIndex,
	itemRefs,
	theme,
	setInputValue,
	setSlashCommandOpen,
	setSelectedSlashCommandIndex,
	inputRef,
}: SlashCommandPopoverProps) {
	if (!isOpen || commands.length === 0) {
		return null;
	}

	return (
		<div
			className="absolute bottom-full left-3 right-3 sm:left-4 sm:right-4 mb-1.5 rounded-lg overflow-hidden z-50 select-none"
			style={elevatedSurfaceStyle(theme)}
		>
			<div
				className="overflow-y-auto max-h-[max(96px,min(18rem,calc(var(--maestro-viewport-height,100dvh)-var(--maestro-top-inset,0px)-230px)))] sm:max-h-96 scrollbar-thin"
				style={{ overscrollBehavior: 'contain' }}
			>
				{commands.map((cmd, idx) => (
					<button
						type="button"
						key={cmd.command}
						ref={(el) => (itemRefs.current[idx] = el)}
						className={`w-full px-3 min-h-[44px] sm:min-h-0 py-2 sm:py-1.5 text-left transition-colors ${
							idx === selectedIndex ? 'font-semibold' : ''
						}`}
						style={{
							backgroundColor: idx === selectedIndex ? theme.colors.accent : 'transparent',
							color: idx === selectedIndex ? theme.colors.bgMain : theme.colors.textMain,
						}}
						onClick={() => {
							// A single click ACCEPTS, the way every other composer popover
							// behaves (`AtMentionPopover`, `CommandHistoryPopover`,
							// `TabCompletionPopover`). This used to only move the highlight
							// and leave acceptance to a double-click, which a touch screen
							// cannot produce: on a phone the menu opened, every tap did
							// nothing visible, and there was no keyboard to press Enter on.
							// The trailing space matches what Tab/Enter writes in
							// `useInputKeyDown`, so a tapped command and a typed one leave
							// the caret in the same place.
							setSelectedSlashCommandIndex(idx);
							setInputValue(cmd.command + ' ');
							setSlashCommandOpen(false);
							inputRef.current?.focus();
						}}
						onMouseEnter={() => setSelectedSlashCommandIndex(idx)}
					>
						<div className="font-mono text-sm leading-tight">
							{highlightSlashCommand(cmd.command, inputValueLower.replace(/^\//, ''))}
						</div>
						<div className="text-xs-plus opacity-70 leading-tight">{cmd.description}</div>
					</button>
				))}
			</div>
		</div>
	);
});
