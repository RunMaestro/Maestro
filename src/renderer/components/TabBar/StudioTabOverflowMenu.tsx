import React, { memo, useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { Theme } from '../../types';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { useAnchoredMenuPosition } from '../../hooks/ui/useAnchoredMenuPosition';

/** One tab that does not fit in the strip, named the way its chip names it. */
export interface StudioTabOverflowItem {
	id: string;
	label: string;
}

interface StudioTabOverflowMenuProps {
	theme: Theme;
	/** Tabs not fully visible in the strip's scroll viewport, in strip order. */
	items: StudioTabOverflowItem[];
	/** Width of the sticky "+" group; the button pins just left of it. */
	stickyRight: number;
	/** Activates the tab, the same as clicking its chip. */
	onSelect: (tabId: string) => void;
}

const MENU_MIN_WIDTH = 200;

interface TabOverflowPopoverProps {
	theme: Theme;
	items: StudioTabOverflowItem[];
	label: string;
	anchorRef: RefObject<HTMLButtonElement | null>;
	onClose: () => void;
	onSelect: (tabId: string) => void;
}

function TabOverflowPopover({
	theme,
	items,
	label,
	anchorRef,
	onClose,
	onSelect,
}: TabOverflowPopoverProps) {
	const menuRef = useRef<HTMLDivElement>(null);
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(menuRef, anchorRef, {
		gap: 4,
		placement: 'below',
		align: 'end',
		contentKey: items.length,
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

	// Focus the first tab when the menu opens so the arrow keys work at once.
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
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
				menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []
			);
			if (rows.length === 0) return;
			const current = rows.indexOf(document.activeElement as HTMLButtonElement);
			let next = -1;
			if (e.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % rows.length;
			else if (e.key === 'ArrowUp') next = current <= 0 ? rows.length - 1 : current - 1;
			else if (e.key === 'Home') next = 0;
			else if (e.key === 'End') next = rows.length - 1;
			if (next < 0) return;
			e.preventDefault();
			rows[next].focus();
		},
		[anchorRef, onClose]
	);

	return createPortal(
		<div
			ref={menuRef}
			role="menu"
			aria-label={label}
			data-studio-tab-overflow-menu
			className="fixed z-50 rounded-lg overflow-x-hidden overflow-y-auto py-1 outline-none"
			style={{
				left,
				top,
				maxHeight,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
				minWidth: MENU_MIN_WIDTH,
				maxWidth: 320,
			}}
			onKeyDown={handleMenuKeyDown}
		>
			{items.map((item) => (
				<button
					key={item.id}
					type="button"
					role="menuitem"
					className="flex items-center w-full px-3 py-1.5 text-sm text-left outline-none hover:bg-white/10 focus:bg-white/10 transition-colors"
					style={{ color: theme.colors.textMain }}
					title={item.label}
					onClick={() => {
						onClose();
						onSelect(item.id);
					}}
				>
					<span className="truncate">{item.label}</span>
				</button>
			))}
		</div>,
		document.body
	);
}

/**
 * Studio only: the "+N" button beside the new-tab "+" and its menu of the tabs
 * the strip cannot show. Without it a tab past the strip's edge is only
 * reachable by scrolling a strip that has no scrollbar, so it is effectively
 * undiscoverable (Claude Code and Codex expose the same menu).
 */
export const StudioTabOverflowMenu = memo(function StudioTabOverflowMenu({
	theme,
	items,
	stickyRight,
	onSelect,
}: StudioTabOverflowMenuProps) {
	const [open, setOpen] = useState(false);
	const btnRef = useRef<HTMLButtonElement>(null);

	const count = items.length;
	const label = count === 1 ? '1 more tab' : `${count} more tabs`;
	const close = useCallback(() => setOpen(false), []);
	const toggle = useCallback(() => setOpen((wasOpen) => !wasOpen), []);

	return (
		<>
			{/* Sticky like the "+" group beside it, so the count stays in reach while
			    the tabs scroll underneath. */}
			<div
				data-studio-tab-overflow
				className="sticky flex items-center shrink-0 self-stretch pl-1"
				style={{ right: stickyRight, zIndex: 5, backgroundColor: theme.colors.bgSidebar }}
			>
				<button
					ref={btnRef}
					type="button"
					onClick={toggle}
					className="flex items-center justify-center h-6 px-1.5 rounded text-xs font-medium transition-colors"
					style={{ color: theme.colors.textDim }}
					title={label}
					aria-label={label}
					aria-haspopup="menu"
					aria-expanded={open}
				>
					+{count}
				</button>
			</div>

			{open && (
				<TabOverflowPopover
					theme={theme}
					items={items}
					label={label}
					anchorRef={btnRef}
					onClose={close}
					onSelect={onSelect}
				/>
			)}
		</>
	);
});
