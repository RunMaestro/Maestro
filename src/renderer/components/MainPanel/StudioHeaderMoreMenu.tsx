import React, { memo, useCallback, useRef, useState } from 'react';
import { MoreHorizontal, type LucideIcon } from 'lucide-react';
import type { Theme } from '../../types';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { AnchoredMenuPopover } from '../ui/AnchoredMenuPopover';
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
					<AnchoredMenuPopover
						theme={theme}
						anchorRef={btnRef}
						onClose={close}
						ariaLabel="More tools"
						contentKey={items.length}
						minWidth={MENU_MIN_WIDTH}
						data-studio-header-more-menu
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
									close();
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
					</AnchoredMenuPopover>
				))}
		</>
	);
});
