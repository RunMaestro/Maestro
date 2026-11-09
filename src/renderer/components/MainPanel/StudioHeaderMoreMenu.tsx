import React, { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal, type LucideIcon } from 'lucide-react';
import type { Theme } from '../../types';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';

/** One header tool listed in the menu, named in words instead of by icon alone. */
export interface StudioHeaderMoreItem {
	id: string;
	label: string;
	icon: LucideIcon;
	/** Formatted shortcut, shown at the row's right edge. */
	hint?: string;
	onSelect: () => void;
}

interface StudioHeaderMoreMenuProps {
	theme: Theme;
	/** Only the tools whose header button would have shown; never empty. */
	items: StudioHeaderMoreItem[];
	/** Guided-tour anchor for the tool that now lives behind this button. */
	dataTour?: string;
}

const MENU_MIN_WIDTH = 220;
const VIEWPORT_MARGIN = 8;

/**
 * Studio only: the title row's "..." button and its menu of the secondary
 * header tools (Memory Viewer, Agent Sessions). Several look-alike unlabeled
 * icons crowd the row and read as ambiguous, so Studio names them in a menu
 * the way Claude Code and Codex do, keeping each one a click away.
 *
 * The button stays a direct child of the header's control row (the menu is
 * portalled out), so it joins the segmented `data-header-tool` group, and it
 * keeps `header-secondary-btn` so narrow headers drop it exactly as they drop
 * the buttons it replaces.
 */
export const StudioHeaderMoreMenu = memo(function StudioHeaderMoreMenu({
	theme,
	items,
	dataTour,
}: StudioHeaderMoreMenuProps) {
	const [open, setOpen] = useState(false);
	// The menu hangs from the button's right edge: the button sits near the
	// window's right end, so a left-anchored menu would run off the window.
	const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
	const btnRef = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);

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

	// Focus the first row when the menu opens so the arrow keys work at once.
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
			<button
				ref={btnRef}
				type="button"
				onClick={toggle}
				className="header-secondary-btn p-2 rounded hover:bg-white/5"
				data-header-tool="more"
				data-tour={dataTour}
				title="More tools"
				aria-label="More tools"
				aria-haspopup="menu"
				aria-expanded={open}
			>
				<MoreHorizontal className="w-4 h-4" style={{ color: theme.colors.textDim }} />
			</button>

			{open &&
				pos &&
				createPortal(
					<div
						ref={menuRef}
						role="menu"
						aria-label="More tools"
						data-studio-header-more-menu
						className="fixed z-50 rounded-lg py-1 outline-none"
						style={{
							top: pos.top,
							right: pos.right,
							...elevatedSurfaceStyle(theme),
							minWidth: MENU_MIN_WIDTH,
						}}
						onKeyDown={handleMenuKeyDown}
					>
						{items.map(({ id, label, icon: Icon, hint, onSelect }) => (
							<button
								key={id}
								type="button"
								role="menuitem"
								data-header-more-item={id}
								className="w-full flex items-center gap-2.5 px-3 py-1.5 text-xs text-left outline-none hover:bg-white/10 focus:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
								onClick={() => {
									setOpen(false);
									onSelect();
								}}
							>
								<Icon className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
								<span className="flex-1 whitespace-nowrap">{label}</span>
								{hint && (
									<span
										className="text-2xs whitespace-nowrap"
										style={{ color: theme.colors.textDim }}
									>
										{hint}
									</span>
								)}
							</button>
						))}
					</div>,
					document.body
				)}
		</>
	);
});
