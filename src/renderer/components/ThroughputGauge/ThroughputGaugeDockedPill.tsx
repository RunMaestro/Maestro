/**
 * ThroughputGaugeDockedPill - the Throughput Gauge collapsed into the Left Bar
 * header, the way the minimized media player parks there.
 *
 * Docking (the minus button on the card, the palette, or `maestro-cli
 * throughput-gauge dock`) takes the floating card off screen and leaves this
 * pill in the header's indicator band. It is the third placement, between the
 * full card and hidden: the gauge is still there, it just stops covering the
 * workspace.
 *
 * - **Hover** peeks: a small card with the live reading, the peak, and the
 *   recent history as a sparkline, drawn by the same `ThroughputGaugeBody` the
 *   full card uses. The peek also carries the way out: float the card again,
 *   or close the gauge outright without turning the Encore Feature off.
 * - **Click** floats the full card again.
 *
 * The pill glows in the accent color while tokens are flowing, so a docked
 * gauge still says "something is streaming" without being hovered. It
 * subscribes only to that boolean; the peek, which needs every reading, exists
 * only while it is open, so an idle docked gauge costs no renders.
 *
 * No native `title`: the peek is the tooltip, and a second one would sit on it.
 *
 * Self-gating: it draws nothing unless the Encore Feature is on and the gauge
 * is docked, so callers place it unconditionally.
 */

import { memo, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Gauge, Maximize2, X } from 'lucide-react';

import { useAnchoredMenuPosition } from '../../hooks/ui/useAnchoredMenuPosition';
import { useHoverTooltip } from '../../hooks/ui/useHoverTooltip';
import { selectActiveSession, useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import {
	selectThroughputGaugeDocked,
	useThroughputGaugeStore,
} from '../../stores/throughputGaugeStore';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { GhostIconButton } from '../ui/GhostIconButton';
import { ThroughputGaugeBody } from './ThroughputGaugeBody';
import type { Theme } from '../../types';

/** The peek's size: room for the reading, the peak, and a readable sparkline. */
const PEEK_WIDTH = 240;
const PEEK_BODY_HEIGHT = 96;

/** Rest the pointer this long before the peek opens, so crossing the header does not pop it. */
const PEEK_OPEN_DELAY_MS = 150;
/** Grace to cross the gap between the pill and the peek. */
const PEEK_CLOSE_DELAY_MS = 200;

interface ThroughputGaugeDockedPillProps {
	theme: Theme;
}

export const ThroughputGaugeDockedPill = memo(function ThroughputGaugeDockedPill({
	theme,
}: ThroughputGaugeDockedPillProps) {
	const enabled = useSettingsStore((s) => s.encoreFeatures?.throughputGauge === true);
	const docked = useThroughputGaugeStore(selectThroughputGaugeDocked);
	if (!enabled || !docked) return null;
	return <DockedPill theme={theme} />;
});

function DockedPill({ theme }: ThroughputGaugeDockedPillProps) {
	const metric = useSettingsStore((s) => s.throughputGaugeSettings.metric);
	// A boolean, so a streaming agent re-renders the pill only when flow starts or stops.
	const flowing = useThroughputGaugeStore((s) => s.rates[metric] > 0);
	const show = useThroughputGaugeStore((s) => s.show);
	const pillRef = useRef<HTMLButtonElement>(null);
	const peek = useHoverTooltip(PEEK_CLOSE_DELAY_MS, PEEK_OPEN_DELAY_MS);

	const expand = () => {
		peek.close();
		show();
	};

	return (
		<>
			<button
				ref={pillRef}
				type="button"
				data-testid="throughput-gauge-docked-pill"
				data-flowing={flowing || undefined}
				onClick={expand}
				{...peek.triggerHandlers}
				className="flex items-center justify-center px-1.5 py-0.5 rounded border transition-colors hover:bg-white/10"
				style={{
					borderColor: theme.colors.border,
					color: flowing ? theme.colors.accent : theme.colors.textDim,
				}}
				aria-label="Throughput Gauge (docked). Click to float it."
			>
				<Gauge className="w-3 h-3 shrink-0" aria-hidden />
			</button>
			{peek.isOpen && (
				<DockedPeek
					theme={theme}
					anchorRef={pillRef}
					handlers={peek.contentHandlers}
					onExpand={expand}
					onClose={() => {
						peek.close();
						useThroughputGaugeStore.getState().hide();
					}}
				/>
			)}
		</>
	);
}

interface DockedPeekProps {
	theme: Theme;
	anchorRef: RefObject<HTMLElement | null>;
	handlers: { onMouseEnter: () => void; onMouseLeave: () => void };
	onExpand: () => void;
	onClose: () => void;
}

/** The hover card. Mounted only while open, so its reading subscriptions are too. */
function DockedPeek({ theme, anchorRef, handlers, onExpand, onClose }: DockedPeekProps) {
	const { metric, scope } = useSettingsStore((s) => s.throughputGaugeSettings);
	const rates = useThroughputGaugeStore((s) => s.rates);
	const peak = useThroughputGaugeStore((s) => s.peak);
	const history = useThroughputGaugeStore((s) => s.history);
	const activeAgentName = useSessionStore((s) =>
		scope === 'active' ? (selectActiveSession(s)?.name ?? null) : null
	);

	const peekRef = useRef<HTMLDivElement>(null);
	const { left, top, ready } = useAnchoredMenuPosition(peekRef, anchorRef, {
		gap: 6,
		placement: 'below',
		align: 'start',
	});

	return createPortal(
		<div
			ref={peekRef}
			{...handlers}
			data-testid="throughput-gauge-docked-peek"
			role="dialog"
			aria-label="Throughput Gauge"
			className="fixed z-50 rounded-lg flex flex-col select-none"
			style={{
				left,
				top,
				width: PEEK_WIDTH,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
			}}
		>
			<div className="flex items-center gap-1.5 pl-2.5 pr-1 pt-1">
				<Gauge
					className="w-3.5 h-3.5 shrink-0"
					style={{ color: theme.colors.accent }}
					aria-hidden
				/>
				<span
					className="text-xs font-medium truncate flex-1"
					style={{ color: theme.colors.textMain }}
				>
					Throughput
				</span>
				<GhostIconButton
					onClick={onExpand}
					title="Float the gauge"
					ariaLabel="Float the throughput gauge"
					color={theme.colors.textDim}
					testId="throughput-gauge-docked-expand"
				>
					<Maximize2 className="w-3.5 h-3.5" />
				</GhostIconButton>
				<GhostIconButton
					onClick={onClose}
					title="Close the gauge (keep the feature on)"
					ariaLabel="Close the throughput gauge"
					color={theme.colors.textDim}
					testId="throughput-gauge-docked-close"
				>
					<X className="w-3.5 h-3.5" />
				</GhostIconButton>
			</div>
			<div className="flex flex-col px-2 pb-2" style={{ height: PEEK_BODY_HEIGHT }}>
				<ThroughputGaugeBody
					theme={theme}
					metric={metric}
					scope={scope}
					layout="single"
					style="sparkline"
					rates={rates}
					peak={peak}
					history={history}
					activeAgentName={activeAgentName}
				/>
			</div>
		</div>,
		document.body
	);
}
