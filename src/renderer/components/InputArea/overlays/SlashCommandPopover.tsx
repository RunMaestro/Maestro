import React, { memo } from 'react';
import type { MutableRefObject } from 'react';
import type { Theme } from '../../../types';
import { highlightSlashCommand } from '../../../utils/search';
import type { SlashCommand } from '../types';
import { ComposerPopoverFrame } from './ComposerPopoverFrame';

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
		<ComposerPopoverFrame
			theme={theme}
			className="left-3 right-3 sm:left-4 sm:right-4 mb-1.5 z-50 select-none"
			listClassName="overflow-y-auto max-h-[max(96px,min(18rem,calc(var(--maestro-viewport-height,100dvh)-var(--maestro-top-inset,0px)-230px)))] sm:max-h-96 scrollbar-thin"
			listStyle={{ overscrollBehavior: 'contain' }}
		>
			{commands.map((cmd, idx) => (
				<button
					type="button"
					key={cmd.command}
					ref={(el) => (itemRefs.current[idx] = el)}
					className={`card-button w-full px-3 min-h-[44px] sm:min-h-0 py-2 sm:py-1.5 text-left transition-colors ${
						idx === selectedIndex ? 'font-semibold' : ''
					}`}
					style={{
						backgroundColor: idx === selectedIndex ? theme.colors.accent : 'transparent',
						color: idx === selectedIndex ? theme.colors.accentForeground : theme.colors.textMain,
					}}
					onClick={() => {
						// A single click ACCEPTS, the way every other composer popover
						// behaves (`AtMentionPopover`, `CommandHistoryPopover`,
						// `TabCompletionPopover`). The trailing space matches what
						// Tab/Enter writes in `useInputKeyDown`, so a tapped command
						// and a typed one leave the caret in the same place.
						setSelectedSlashCommandIndex(idx);
						setInputValue(cmd.command + ' ');
						setSlashCommandOpen(false);
						inputRef.current?.focus();
					}}
					data-menu-selected={idx === selectedIndex || undefined}
					onMouseEnter={() => setSelectedSlashCommandIndex(idx)}
				>
					<div className="font-mono text-sm leading-tight">
						{highlightSlashCommand(cmd.command, inputValueLower.replace(/^\//, ''))}
					</div>
					<div className="text-xs-plus opacity-70 leading-tight">{cmd.description}</div>
				</button>
			))}
		</ComposerPopoverFrame>
	);
});
