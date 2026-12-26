/**
 * ComposerPopoverFrame - Shared floating overlay frame and selectable row
 * primitive for InputArea composer popovers (`AtMentionPopover`,
 * `TabCompletionPopover`, `CommandHistoryPopover`, `SlashCommandPopover`).
 */

import React, { useState, type ReactNode } from 'react';
import type { Theme } from '../../../types';
import { useEventListener } from '../../../hooks/utils/useEventListener';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';

export interface ComposerPopoverFrameProps {
	theme: Theme;
	/** Positioning / sizing classes appended to `absolute bottom-full rounded-lg overflow-hidden`. */
	className?: string;
	/** Scroll container classes. Defaults to `'overflow-y-auto max-h-56 scrollbar-thin'`. */
	listClassName?: string;
	/** Optional inline styles for the scroll container (e.g. `overscrollBehavior: 'contain'`). */
	listStyle?: React.CSSProperties;
	/** Optional header rendered above the scrollable list (tabs, title, filter input). */
	header?: ReactNode;
	/** Optional line under the scrollable list, always in view. */
	footer?: ReactNode;
	children: ReactNode;
}

export function ComposerPopoverFrame({
	theme,
	className = 'left-0 right-0 mb-2 max-h-64',
	listClassName = 'overflow-y-auto max-h-56 scrollbar-thin',
	listStyle,
	header,
	footer,
	children,
}: ComposerPopoverFrameProps) {
	// A menu that opens under a resting pointer must not take its selection from
	// it. Studio ignores the pointer (studio.css) until it really moves, or until a
	// tap or click, which need not move first.
	const [pointerIdle, setPointerIdle] = useState(true);
	useEventListener('pointermove', () => setPointerIdle(false), { enabled: pointerIdle });
	useEventListener('pointerdown', () => setPointerIdle(false), { enabled: pointerIdle });
	return (
		<div
			className={`absolute bottom-full rounded-lg overflow-hidden ${className}`}
			style={elevatedSurfaceStyle(theme)}
			data-composer-popover
			data-pointer-idle={pointerIdle || undefined}
		>
			{header}
			<div className={listClassName} style={listStyle}>
				{children}
			</div>
			{footer}
		</div>
	);
}

export interface ComposerPopoverRowProps {
	theme: Theme;
	isSelected: boolean;
	buttonRef?: React.Ref<HTMLButtonElement>;
	onClick: () => void;
	onMouseEnter?: () => void;
	className?: string;
	style?: React.CSSProperties;
	children: ReactNode;
}

export function ComposerPopoverRow({
	theme,
	isSelected,
	buttonRef,
	onClick,
	onMouseEnter,
	className = 'px-3 py-2 text-sm font-mono flex items-center gap-2',
	style,
	children,
}: ComposerPopoverRowProps) {
	return (
		<button
			type="button"
			ref={buttonRef}
			className={`w-full text-left ${className} ${isSelected ? 'ring-1 ring-inset' : ''}`}
			style={
				{
					backgroundColor: isSelected ? theme.colors.bgActivity : 'transparent',
					'--tw-ring-color': theme.colors.accent,
					color: theme.colors.textMain,
					...style,
				} as React.CSSProperties
			}
			onClick={onClick}
			onMouseEnter={onMouseEnter}
		>
			{children}
		</button>
	);
}
