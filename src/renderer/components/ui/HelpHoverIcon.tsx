/**
 * HelpHoverIcon - a small `?` icon that explains a surface on hover or focus.
 *
 * The home for "how this works" text that would otherwise sit permanently in a
 * footer or under a heading and cost a line of space on every open. The
 * explanation is one hover away, wrapped to a readable width, and portaled so
 * no `overflow: hidden` ancestor clips it.
 *
 * Built on `HoverTooltip` (positioning, viewport clamping, elevated surface)
 * and `GhostIconButton` (icon centering, hover pill). Keyboard users reach it
 * too: tabbing onto the icon opens the tooltip, and the button points
 * `aria-describedby` at it so a screen reader reads the text.
 *
 * Usage:
 * ```tsx
 * <HelpHoverIcon theme={theme} ariaLabel="How the queue works" label="Drag to reorder..." />
 * ```
 */

import { useId, type ReactNode } from 'react';
import { HelpCircle, type LucideIcon } from 'lucide-react';
import type { Theme } from '../../types';
import { HoverTooltip } from './HoverTooltip';
import { GhostIconButton } from './GhostIconButton';

export interface HelpHoverIconProps {
	theme: Theme;
	/** The explanation. Plain text or rich content (`<strong>`, `<br />`). */
	label: ReactNode;
	/** Accessible name for the icon button, e.g. "How the queue works". */
	ariaLabel: string;
	/** Wrap width of the tooltip in pixels. */
	maxWidth?: number;
	/** Icon size class. Defaults to `w-4 h-4`. */
	iconClassName?: string;
	/** Icon color. Defaults to `theme.colors.textDim`. */
	color?: string;
	/** Icon. Defaults to `HelpCircle`. */
	icon?: LucideIcon;
	/** Padding utility for the button. Defaults to `p-1`. */
	padding?: string;
	testId?: string;
}

export function HelpHoverIcon({
	theme,
	label,
	ariaLabel,
	maxWidth = 360,
	iconClassName = 'w-4 h-4',
	color,
	icon: Icon = HelpCircle,
	padding = 'p-1',
	testId,
}: HelpHoverIconProps) {
	const tooltipId = useId();
	return (
		<HoverTooltip label={label} theme={theme} maxWidth={maxWidth} openOnFocus tooltipId={tooltipId}>
			<GhostIconButton
				ariaLabel={ariaLabel}
				ariaDescribedBy={tooltipId}
				color={color ?? theme.colors.textDim}
				padding={padding}
				testId={testId}
				// A help icon has nothing to do on click; keep the click from reaching
				// a row or header handler underneath it.
				stopPropagation
			>
				<Icon className={iconClassName} aria-hidden="true" />
			</GhostIconButton>
		</HoverTooltip>
	);
}

export default HelpHoverIcon;
