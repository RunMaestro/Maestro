import { memo, useCallback, useRef, useState } from 'react';
import type { Theme } from '../../types';
import { AnchoredMenuPopover } from '../ui/AnchoredMenuPopover';

/** One tab that does not fit in the strip, named the way its chip names it. */
export interface StudioTabOverflowItem {
	id: string;
	label: string;
	unread: boolean;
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

/**
 * Studio only: the hidden-tab count beside the new-tab "+" and its menu of the tabs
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
	const unreadCount = items.filter((item) => item.unread).length;
	const hasUnread = unreadCount > 0;
	const label = `${count} more ${count === 1 ? 'tab' : 'tabs'}${hasUnread ? ', including unread' : ''}`;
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
					{hasUnread && <span data-tab-unread className="rounded-full" aria-hidden="true" />}
					{count} hidden{unreadCount > 0 && `, ${unreadCount} unread`}
				</button>
			</div>

			{open && (
				<AnchoredMenuPopover
					theme={theme}
					anchorRef={btnRef}
					onClose={close}
					ariaLabel={label}
					contentKey={items.length}
					minWidth={MENU_MIN_WIDTH}
					maxWidth={320}
					className="overflow-x-hidden"
					data-studio-tab-overflow-menu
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
								close();
								onSelect(item.id);
							}}
						>
							{/* The dot's slot stays when a tab is read, so names share one edge. */}
							<span className="w-2 shrink-0 flex items-center">
								{item.unread && (
									<span data-tab-unread className="rounded-full" aria-hidden="true" />
								)}
							</span>
							<span className="truncate flex-1">{item.label}</span>
							{item.unread && <span data-studio-default-note>Unread</span>}
						</button>
					))}
				</AnchoredMenuPopover>
			)}
		</>
	);
});
