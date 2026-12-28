/**
 * CollapsedPanelRail - the handle a collapsed side panel leaves behind.
 *
 * A panel that folds away must leave something obvious in its place, or the
 * user has no way to know it can come back. This is that something: an open
 * icon over the panel's name, set vertically so the rail stays slim. The whole
 * button is the hit target, not only the icon.
 *
 * The host owns the rail's width and border, because one rail can hold several
 * collapsed panels stacked (see PluginPanelSlot). Pass `fill` when it holds one
 * panel, so the button takes the full height.
 */

import { PanelRightOpen } from 'lucide-react';
import type { Theme } from '../../types';

/** Width of the rail, as a Tailwind class, so every collapsed panel matches. */
export const COLLAPSED_PANEL_RAIL_WIDTH = 'w-9';

interface CollapsedPanelRailProps {
	theme: Theme;
	/** The panel's name, drawn vertically. */
	label: string;
	onExpand: () => void;
	/** Tooltip. Defaults to `Show {label}`. */
	title?: string;
	/** Accessible name. Defaults to the tooltip. */
	ariaLabel?: string;
	/** Take the full height of the rail (a rail with one panel in it). */
	fill?: boolean;
}

export function CollapsedPanelRail({
	theme,
	label,
	onExpand,
	title = `Show ${label}`,
	ariaLabel = title,
	fill = false,
}: CollapsedPanelRailProps) {
	return (
		<button
			type="button"
			onClick={onExpand}
			className={`flex flex-col items-center gap-1.5 py-2 w-full select-none transition-colors hover:bg-white/5 ${fill ? 'h-full' : ''}`}
			style={{ color: theme.colors.textMain }}
			title={title}
			aria-label={ariaLabel}
			aria-expanded={false}
		>
			<PanelRightOpen className="w-4 h-4 shrink-0" style={{ color: theme.colors.accent }} />
			<span
				className="text-2xs whitespace-nowrap rotate-180"
				style={{ writingMode: 'vertical-rl' }}
			>
				{label}
			</span>
		</button>
	);
}
