import type { CSSProperties, ReactNode } from 'react';
import { ErrorBoundary } from './ErrorBoundary';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import { SIDE_PANEL_WIDTH_CSS_VAR } from '../utils/sidePanelWidth';

type SidePanelSide = 'left' | 'right';

/**
 * The frame of a side panel, without the panel. SessionList and RightPanel each draw
 * their own width and drawer attributes, so both vanish with a panel that fails to
 * render; the drawer rules in index.css read these attributes.
 */
function SidePanelFallbackFrame({ side, children }: { side: SidePanelSide; children: ReactNode }) {
	const left = side === 'left';
	const width = useSettingsStore((s) => (left ? s.leftSidebarWidth : s.rightPanelWidth));
	const open = useUIStore((s) => (left ? s.leftSidebarOpen : s.rightPanelOpen));
	const hidden = useUIStore((s) => left && s.leftSidebarHidden);
	const closedRight = !left && !open;

	return (
		<div
			data-panel={side}
			{...(left
				? { 'data-collapsed': String(!open), 'data-hidden': String(hidden) }
				: { 'data-open': String(open) })}
			className={`flex flex-col shrink-0 relative maestro-side-panel maestro-side-panel--${side} ${left ? 'border-r z-20' : 'border-l'} ${closedRight ? 'w-0 overflow-hidden opacity-0' : ''}`}
			style={
				{
					// A collapsed Left Bar keeps its open width here: the 64px rail cannot
					// show the error or its buttons.
					width: closedRight ? '0' : `${width}px`,
					[SIDE_PANEL_WIDTH_CSS_VAR]: `${width}px`,
					borderColor: 'var(--border, #374151)',
				} as CSSProperties
			}
		>
			{children}
		</div>
	);
}

/** Keeps a side panel that fails to render inside its own bounds in the app shell. */
export function SidePanelErrorBoundary({
	side,
	children,
}: {
	side: SidePanelSide;
	children: ReactNode;
}) {
	return (
		<ErrorBoundary
			compact
			fallbackFrame={(fallback) => (
				<SidePanelFallbackFrame side={side}>{fallback}</SidePanelFallbackFrame>
			)}
		>
			{children}
		</ErrorBoundary>
	);
}
