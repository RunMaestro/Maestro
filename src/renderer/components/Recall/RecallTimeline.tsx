/**
 * Search's time strip: when the matches happened, as stacked bars (you, the
 * agent, tab names) across the modal, with a brush that narrows the results to
 * a window. Drag across the strip to pick a window, drag its edges to resize
 * it, drag inside it to move it, click a bar to pick that bar alone, and
 * double-click or the X to clear it. The bars ignore the window, so what lies
 * outside it stays visible to drag back to.
 */
import { memo, useCallback, useRef, useState, type MouseEvent } from 'react';
import { X } from 'lucide-react';
import type { Theme } from '../../types';
import { formatCalendarDay } from '../../../shared/formatters';
import { toLocalYmd } from '../../../shared/localDay';
import {
	timelineFraction,
	timelineWindowBetween,
	type RecallTimeWindow,
	type RecallTimelineModel,
} from './recallTimelineBins';

/** A press that moves less than this (px) is a click, not a drag. */
const CLICK_SLOP_PX = 3;
/** How close (px) to a window edge a press grabs that edge. */
const EDGE_GRAB_PX = 6;

type DragMode =
	| { kind: 'create'; anchor: number }
	| { kind: 'move'; offset: number; width: number }
	| { kind: 'left'; fixed: number }
	| { kind: 'right'; fixed: number };

interface DragState {
	mode: DragMode;
	startX: number;
	moved: boolean;
	/** The window being drawn, as strip fractions. */
	from: number;
	to: number;
}

export function formatRecallWindow(window: RecallTimeWindow): string {
	const from = formatCalendarDay(toLocalYmd(window.since));
	const to = formatCalendarDay(toLocalYmd(window.until));
	return from === to ? from : `${from} - ${to}`;
}

export const RecallTimeline = memo(function RecallTimeline({
	model,
	window,
	onChange,
	readout,
	theme,
	inline = false,
	width,
	onControlMouseDown,
}: {
	model: RecallTimelineModel | null;
	window: RecallTimeWindow | null;
	onChange: (window: RecallTimeWindow | null) => void;
	/** Counts for the readout, e.g. "42 messages · 3 tabs". */
	readout: string;
	theme: Theme;
	/** Render beside the search box (aligned over the preview column) instead of stacked below it. */
	inline?: boolean;
	/** Fixed width matching the preview column when `inline` is true. */
	width?: number;
	/** Keeps the caret in the search box when controls here are pressed. */
	onControlMouseDown?: (e: MouseEvent) => void;
}) {
	const stripRef = useRef<HTMLDivElement>(null);
	const [drag, setDrag] = useState<DragState | null>(null);

	const fractionAt = useCallback((clientX: number) => {
		const rect = stripRef.current?.getBoundingClientRect();
		if (!rect || rect.width === 0) return 0;
		return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
	}, []);

	const windowFractions =
		model && window
			? { from: timelineFraction(model, window.since), to: timelineFraction(model, window.until) }
			: null;
	const shown = drag ? { from: drag.from, to: drag.to } : windowFractions;

	const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!model || (e.button ?? 0) !== 0) return;
		const width = stripRef.current?.getBoundingClientRect().width ?? 0;
		const f = fractionAt(e.clientX);
		const grab = width > 0 ? EDGE_GRAB_PX / width : 0;
		let mode: DragMode = { kind: 'create', anchor: f };
		let from = f;
		let to = f;
		if (windowFractions) {
			const { from: wFrom, to: wTo } = windowFractions;
			if (Math.abs(f - wFrom) <= grab) mode = { kind: 'left', fixed: wTo };
			else if (Math.abs(f - wTo) <= grab) mode = { kind: 'right', fixed: wFrom };
			else if (f > wFrom && f < wTo) mode = { kind: 'move', offset: f - wFrom, width: wTo - wFrom };
			if (mode.kind !== 'create') {
				from = wFrom;
				to = wTo;
			}
		}
		e.currentTarget.setPointerCapture?.(e.pointerId);
		setDrag({ mode, startX: e.clientX, moved: false, from, to });
	};

	const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!drag) return;
		const f = fractionAt(e.clientX);
		const moved = drag.moved || Math.abs(e.clientX - drag.startX) > CLICK_SLOP_PX;
		const { mode } = drag;
		let { from, to } = drag;
		switch (mode.kind) {
			case 'create':
				from = Math.min(mode.anchor, f);
				to = Math.max(mode.anchor, f);
				break;
			case 'move':
				from = Math.max(0, Math.min(1 - mode.width, f - mode.offset));
				to = from + mode.width;
				break;
			case 'left':
			case 'right':
				from = Math.min(mode.fixed, f);
				to = Math.max(mode.fixed, f);
				break;
		}
		setDrag({ ...drag, moved, from, to });
	};

	const onPointerUp = () => {
		if (!drag || !model) return;
		setDrag(null);
		if (!drag.moved) {
			// A click on the strip picks the bar under it; inside the window it keeps it.
			if (drag.mode.kind === 'create') {
				onChange(timelineWindowBetween(model, drag.mode.anchor, drag.mode.anchor));
			}
			return;
		}
		onChange(timelineWindowBetween(model, drag.from, drag.to));
	};

	const dim = theme.colors.textDim;
	const first = model?.bins[0];
	const last = model?.bins[model.bins.length - 1];
	const draftWindow =
		drag && drag.moved && model ? timelineWindowBetween(model, drag.from, drag.to) : null;
	const labelWindow = draftWindow ?? window;

	return (
		<div
			className={
				inline
					? 'px-3 py-1.5 border-l shrink-0 select-none flex flex-col justify-center'
					: 'px-3 pt-2 pb-1.5 border-b select-none'
			}
			style={{ borderColor: theme.colors.border, width: inline ? width : undefined }}
			onMouseDown={onControlMouseDown}
			data-testid="recall-timeline"
			data-layout={inline ? 'inline' : 'stacked'}
		>
			<div
				ref={stripRef}
				className={`relative ${inline ? 'h-7' : 'h-10'} cursor-crosshair touch-none`}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerUp}
				onPointerCancel={() => setDrag(null)}
				onDoubleClick={() => onChange(null)}
				role="slider"
				aria-label="Time window"
				aria-valuetext={labelWindow ? formatRecallWindow(labelWindow) : 'All time'}
				data-testid="recall-timeline-strip"
			>
				{model ? (
					<div className="absolute inset-0 flex items-end gap-px">
						{model.bins.map((bin) => {
							const height = model.max > 0 ? (bin.total / model.max) * 100 : 0;
							const label = `${formatCalendarDay(toLocalYmd(bin.start))}: ${bin.total}`;
							return (
								<div
									key={bin.start}
									className="flex-1 min-w-0 flex flex-col-reverse rounded-t-sm overflow-hidden"
									style={{ height: `${height}%` }}
									title={label}
								>
									{bin.user > 0 && (
										<div style={{ flexGrow: bin.user, backgroundColor: theme.colors.accent }} />
									)}
									{bin.agent > 0 && (
										<div style={{ flexGrow: bin.agent, backgroundColor: dim, opacity: 0.7 }} />
									)}
									{bin.tab > 0 && (
										<div style={{ flexGrow: bin.tab, backgroundColor: theme.colors.warning }} />
									)}
								</div>
							);
						})}
					</div>
				) : (
					<div
						className="absolute inset-0"
						style={{ borderBottom: `1px dashed ${theme.colors.border}` }}
					/>
				)}
				{shown && (
					<>
						<div
							className="absolute inset-y-0 left-0 pointer-events-none"
							style={{
								width: `${shown.from * 100}%`,
								backgroundColor: theme.colors.bgMain,
								opacity: 0.6,
							}}
						/>
						<div
							className="absolute inset-y-0 right-0 pointer-events-none"
							style={{
								width: `${(1 - shown.to) * 100}%`,
								backgroundColor: theme.colors.bgMain,
								opacity: 0.6,
							}}
						/>
						<div
							className="absolute inset-y-0 pointer-events-none border-x-2 rounded-sm"
							style={{
								left: `${shown.from * 100}%`,
								width: `${(shown.to - shown.from) * 100}%`,
								borderColor: theme.colors.accent,
								backgroundColor: theme.colors.accentDim,
								opacity: 0.5,
							}}
							data-testid="recall-timeline-window"
						/>
					</>
				)}
			</div>
			<div className="mt-1 flex items-center gap-2 text-2xs" style={{ color: dim }}>
				<span className="shrink-0">{first ? formatCalendarDay(toLocalYmd(first.start)) : ''}</span>
				<span className="flex-1 min-w-0 text-center truncate" data-testid="recall-timeline-readout">
					{labelWindow ? (
						<span style={{ color: theme.colors.textMain }}>{formatRecallWindow(labelWindow)}</span>
					) : (
						'All time'
					)}
					{!inline && readout ? ` · ${readout}` : ''}
					{!labelWindow && model ? ' · drag to narrow' : ''}
				</span>
				{window && (
					<button
						type="button"
						onClick={() => onChange(null)}
						className="shrink-0 p-0.5 rounded hover:bg-white/10"
						title="Clear the time window"
						aria-label="Clear the time window"
						data-testid="recall-timeline-clear"
					>
						<X className="w-3 h-3" />
					</button>
				)}
				<span className="shrink-0">{last ? formatCalendarDay(toLocalYmd(last.start)) : ''}</span>
			</div>
		</div>
	);
});
