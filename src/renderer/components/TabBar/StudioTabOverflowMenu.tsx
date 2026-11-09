import React, { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Theme } from '../../types';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';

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
const VIEWPORT_MARGIN = 8;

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
	// The menu hangs from the button's right edge: the button sits at the
	// strip's right end, so a left-anchored menu would run off the window.
	const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
	const btnRef = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);

	const count = items.length;
	const label = count === 1 ? '1 more tab' : `${count} more tabs`;

	// Close on outside click.
	useEffect(() => {
		if (!open) return;
		const handler = (e: MouseEvent) => {
			const target = e.target as Node;
			if (btnRef.current?.contains(target)) return;
			if (menuRef.current?.contains(target)) return;
			setOpen(false);
		};
		document.addEventListener('mousedown', handler);
		return () => document.removeEventListener('mousedown', handler);
	}, [open]);

	// Keep the menu inside the window once its real size is known. A layout
	// effect, so the correction lands before paint.
	useLayoutEffect(() => {
		if (!open || !pos) return;
		const el = menuRef.current;
		if (!el) return;
		// Derived from the menu's width rather than its current left edge, so a
		// second pass computes the same value and the effect settles at once.
		const { width } = el.getBoundingClientRect();
		const maxRight = window.innerWidth - width - VIEWPORT_MARGIN;
		const right = Math.max(VIEWPORT_MARGIN, Math.min(pos.right, maxRight));
		if (right !== pos.right) setPos({ top: pos.top, right });
	}, [open, pos]);

	// Focus the first tab when the menu opens so the arrow keys work at once.
	useEffect(() => {
		if (!open) return;
		const frame = requestAnimationFrame(() => {
			menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
		});
		return () => cancelAnimationFrame(frame);
	}, [open]);

	const toggle = useCallback(() => {
		const btn = btnRef.current;
		if (!btn) return;
		const rect = btn.getBoundingClientRect();
		const viewportW = window.innerWidth || document.documentElement.clientWidth;
		setPos({ top: rect.bottom + 4, right: Math.max(VIEWPORT_MARGIN, viewportW - rect.right) });
		setOpen((wasOpen) => !wasOpen);
	}, []);

	const select = useCallback(
		(tabId: string) => {
			setOpen(false);
			onSelect(tabId);
		},
		[onSelect]
	);

	const handleMenuKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
		if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			setOpen(false);
			btnRef.current?.focus();
			return;
		}
		if (e.key === 'Tab') {
			setOpen(false);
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
	}, []);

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

			{open &&
				pos &&
				createPortal(
					<div
						ref={menuRef}
						role="menu"
						aria-label={label}
						data-studio-tab-overflow-menu
						className="fixed z-50 rounded-lg overflow-x-hidden overflow-y-auto py-1 outline-none"
						style={{
							top: pos.top,
							right: pos.right,
							...elevatedSurfaceStyle(theme),
							minWidth: MENU_MIN_WIDTH,
							maxWidth: 320,
							maxHeight: `calc(100vh - ${pos.top + VIEWPORT_MARGIN}px)`,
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
								onClick={() => select(item.id)}
							>
								<span className="truncate">{item.label}</span>
							</button>
						))}
					</div>,
					document.body
				)}
		</>
	);
});
