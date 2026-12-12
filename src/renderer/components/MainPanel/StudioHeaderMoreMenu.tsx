import React, { memo, useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal, type LucideIcon } from 'lucide-react';
import type { Theme } from '../../types';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { useAnchoredMenuPosition } from '../../hooks/ui/useAnchoredMenuPosition';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { PhoneBottomSheet } from '../ui/PhoneBottomSheet';

/** One header tool listed in the menu, named in words instead of by icon alone. */
export interface StudioHeaderMoreItem {
	id: string;
	label: string;
	/** Optional short subtitle shown on phone bottom sheet rows. */
	description?: string;
	icon: LucideIcon;
	/** Formatted shortcut, shown at the row's right edge. */
	hint?: string;
	onSelect: () => void;
}

interface StudioHeaderMoreMenuProps {
	theme: Theme;
	/** Only the tools whose header button would have shown; never empty. */
	items: StudioHeaderMoreItem[];
	/** Optional subtitle shown in the phone bottom sheet header (e.g. session name). */
	subtitle?: string;
	/** Guided-tour anchor for the tool that now lives behind this button. */
	dataTour?: string;
}

const MENU_MIN_WIDTH = 220;

interface HeaderMorePopoverProps {
	theme: Theme;
	items: StudioHeaderMoreItem[];
	anchorRef: RefObject<HTMLButtonElement | null>;
	onClose: () => void;
}

function HeaderMorePopover({ theme, items, anchorRef, onClose }: HeaderMorePopoverProps) {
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

	// Focus the first row when the menu opens so the arrow keys work at once.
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
			aria-label="More tools"
			data-studio-header-more-menu
			className="fixed z-50 rounded-lg overflow-y-auto py-1 outline-none"
			style={{
				left,
				top,
				maxHeight,
				opacity: ready ? 1 : 0,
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
					className="w-full flex items-center gap-2.5 px-3 py-1.5 text-xs text-left outline-none hover:bg-[var(--bg-hover-wash)] focus:bg-[var(--bg-hover-wash)] transition-colors"
					style={{ color: theme.colors.textMain }}
					onClick={() => {
						onClose();
						onSelect();
					}}
				>
					<Icon className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
					<span className="flex-1 whitespace-nowrap">{label}</span>
					{hint && (
						<span className="text-2xs whitespace-nowrap" style={{ color: theme.colors.textDim }}>
							{hint}
						</span>
					)}
				</button>
			))}
		</div>,
		document.body
	);
}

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
	subtitle,
	dataTour,
}: StudioHeaderMoreMenuProps) {
	const [open, setOpen] = useState(false);
	const isPhone = usePhoneLayout();
	const btnRef = useRef<HTMLButtonElement>(null);
	const close = useCallback(() => setOpen(false), []);
	const toggle = useCallback(() => setOpen((wasOpen) => !wasOpen), []);

	return (
		<>
			<button
				ref={btnRef}
				type="button"
				onClick={toggle}
				className="inline-flex items-center justify-center p-2 rounded hover:bg-[var(--bg-hover-wash)] shrink-0"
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
				(isPhone ? (
					<PhoneBottomSheet
						open={open}
						onClose={close}
						theme={theme}
						ariaLabel="Agent Actions"
						title="Agent Actions"
						subtitle={subtitle}
						scrimArmMs={0}
						maxHeight="72dvh"
						testId="studio-header-more-sheet"
					>
						<div className="px-3 py-2 flex flex-col gap-0.5" role="menu">
							{items.map(({ id, label, description, icon: Icon, onSelect }) => (
								<button
									key={id}
									type="button"
									role="menuitem"
									data-header-more-item={id}
									className="w-full min-h-[50px] flex items-center gap-3 px-3 py-2 rounded-xl text-left outline-none active:bg-[var(--studio-active,var(--bg-hover-wash))] transition-colors"
									style={{ color: theme.colors.textMain }}
									onClick={() => {
										close();
										onSelect();
									}}
								>
									<Icon className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
									<div className="flex-1 min-w-0">
										<div className="text-sm font-medium leading-snug truncate">{label}</div>
										{description && (
											<div className="text-xs opacity-65 truncate">{description}</div>
										)}
									</div>
								</button>
							))}
						</div>
					</PhoneBottomSheet>
				) : (
					<HeaderMorePopover theme={theme} items={items} anchorRef={btnRef} onClose={close} />
				))}
		</>
	);
});
