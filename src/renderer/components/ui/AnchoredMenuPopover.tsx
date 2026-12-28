import React, { useCallback, useEffect, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { Theme } from '../../types';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { nextMenuRow } from '../../utils/menuFocus';
import { useEventListener } from '../../hooks/utils/useEventListener';
import {
	useAnchoredMenuPosition,
	type AnchoredMenuAlign,
	type AnchoredMenuPlacement,
} from '../../hooks/ui/useAnchoredMenuPosition';

export interface AnchoredMenuPopoverProps extends Omit<
	React.HTMLAttributes<HTMLDivElement>,
	'role' | 'onKeyDown'
> {
	theme: Theme;
	anchorRef: RefObject<HTMLElement | null>;
	onClose: () => void;
	ariaLabel: string;
	/** Remeasure anchor and menu when caller's item count or layout changes. */
	contentKey?: unknown;
	gap?: number;
	placement?: AnchoredMenuPlacement;
	align?: AnchoredMenuAlign;
	/** See `AnchoredMenuOptions.clearOf`. */
	clearOf?: string;
	minWidth?: number | string;
	maxWidth?: number | string;
	children: React.ReactNode;
}

/**
 * Portalled menu popover anchored to a trigger element.
 * Handles viewport-clamped positioning, outside-mousedown dismissal,
 * initial focus on the first `[role="menuitem"]`, full keyboard navigation
 * (Escape, Tab, ArrowUp, ArrowDown, Home, End), and elevated surface styling.
 */
export function AnchoredMenuPopover({
	theme,
	anchorRef,
	onClose,
	ariaLabel,
	contentKey,
	gap = 4,
	placement = 'below',
	align = 'end',
	clearOf,
	minWidth,
	maxWidth,
	className,
	style,
	children,
	...rest
}: AnchoredMenuPopoverProps) {
	const menuRef = useRef<HTMLDivElement>(null);
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(menuRef, anchorRef, {
		gap,
		placement,
		align,
		contentKey,
		clearOf,
	});

	useEventListener(
		'mousedown',
		(e) => {
			const target = e.target as Node;
			if (anchorRef.current?.contains(target)) return;
			if (menuRef.current?.contains(target)) return;
			onClose();
		},
		{ target: document }
	);

	// Focus the first row when the menu opens so the arrow keys work at once.
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
		});
		return () => cancelAnimationFrame(frame);
	}, []);

	const handleMenuKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLDivElement>) => {
			if (e.key === 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				onClose();
				anchorRef.current?.focus();
				return;
			}
			if (e.key === 'Tab') {
				onClose();
				return;
			}
			const rows = Array.from(
				menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []
			);
			const next = nextMenuRow(
				e.key,
				rows.indexOf(document.activeElement as HTMLElement),
				rows.length
			);
			if (next < 0) return;
			e.preventDefault();
			rows[next].focus();
		},
		[anchorRef, onClose]
	);

	return createPortal(
		<div
			{...rest}
			ref={menuRef}
			role="menu"
			aria-label={ariaLabel}
			className={`fixed z-50 rounded-lg overflow-y-auto py-1 outline-none ${className ?? ''}`.trim()}
			style={{
				left,
				top,
				maxHeight,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
				...(minWidth !== undefined ? { minWidth } : {}),
				...(maxWidth !== undefined ? { maxWidth } : {}),
				...style,
			}}
			onKeyDown={handleMenuKeyDown}
		>
			{children}
		</div>,
		document.body
	);
}
