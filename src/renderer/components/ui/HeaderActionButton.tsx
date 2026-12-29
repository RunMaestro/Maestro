/**
 * HeaderActionButton - the labeled action button in a full-panel header.
 *
 * The "+ New Memory" / "+ New Session" / "Resume" class of button: an icon, a
 * short label, and an accent fill. It was hand-rolled in five files with the
 * same `px-3 py-1.5 rounded-lg text-sm font-medium` string, so they could only
 * ever drift apart.
 *
 * Sizing is deliberately one step below the header title rather than equal to
 * it. The copies used `text-sm`, which is exactly the title's size, so the
 * button read as heavy as the thing it sits next to and dominated a header it
 * is subordinate to. `text-xs` restores that hierarchy, and the icon drops to
 * match - an icon sized for the larger text looks oversized against the
 * smaller.
 *
 * Usage:
 * ```tsx
 * <HeaderActionButton theme={theme} onClick={handleCreate} icon={<Plus />}>
 *   New Memory
 * </HeaderActionButton>
 * ```
 *
 * The `ghost` variant is also the quiet toolbar button of the data previews
 * (Schema, Export, Log, Expand), and with `size="compact"` the action inside a
 * status line ("Full check", "Count all"), so none of them is a web-style
 * underlined link. A toggle passes `pressed`, which tints it with the accent
 * and sets `aria-pressed`.
 */

import React from 'react';
import type { Theme } from '../../types';

export interface HeaderActionButtonProps {
	theme: Theme;
	onClick: () => void;
	/** Icon element. Sized by this component, so pass it without size classes. */
	icon?: React.ReactNode;
	/** Button label. */
	children: React.ReactNode;
	/**
	 * `primary` fills with the accent color (the default - these buttons are the
	 * one affirmative action in their header). `ghost` is dim text with a hover
	 * wash, for a secondary action sitting beside a primary one.
	 */
	variant?: 'primary' | 'ghost';
	/**
	 * `compact` trims the padding and matches the `text-xs-plus` of a status
	 * line or summary strip, for an action that sits among text.
	 */
	size?: 'default' | 'compact';
	/** For a toggle: whether it is on. Sets `aria-pressed` and the accent tint. */
	pressed?: boolean;
	/**
	 * Draw only the icon on a phone, where the label would push the title out of
	 * the header. The label stays the button's accessible name. Needs an `icon`.
	 */
	iconOnlyOnPhone?: boolean;
	title?: string;
	ariaLabel?: string;
	disabled?: boolean;
	className?: string;
	testId?: string;
}

export function HeaderActionButton({
	theme,
	onClick,
	icon,
	children,
	variant = 'primary',
	size = 'default',
	pressed,
	iconOnlyOnPhone = false,
	title,
	ariaLabel,
	disabled,
	className,
	testId,
}: HeaderActionButtonProps): JSX.Element {
	const isPrimary = variant === 'primary';
	const compact = size === 'compact';
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			title={title}
			aria-label={ariaLabel}
			aria-pressed={pressed}
			data-testid={testId}
			className={`flex items-center font-medium whitespace-nowrap transition-colors shrink-0 disabled:opacity-50 disabled:cursor-not-allowed ${
				compact
					? 'gap-1 px-1.5 py-0.5 rounded text-xs-plus'
					: 'gap-1.5 px-2.5 py-1 rounded-lg text-xs'
			} ${isPrimary ? 'hover:opacity-80' : pressed ? '' : 'hover:bg-white/10'}${
				className ? ` ${className}` : ''
			}`}
			style={
				isPrimary
					? { backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }
					: pressed
						? { color: theme.colors.accentText, backgroundColor: `${theme.colors.accent}22` }
						: { color: theme.colors.textDim }
			}
		>
			{icon && (
				<span
					className={`shrink-0 ${compact ? '[&>svg]:w-3 [&>svg]:h-3' : '[&>svg]:w-3.5 [&>svg]:h-3.5'}`}
				>
					{icon}
				</span>
			)}
			{iconOnlyOnPhone && icon ? <span className="phone:sr-only">{children}</span> : children}
		</button>
	);
}
