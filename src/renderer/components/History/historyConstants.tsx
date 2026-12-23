import React from 'react';
import { Bot, User, Zap, MessagesSquare } from 'lucide-react';
import type { Theme, HistoryEntryType } from '../../types';
import { CUE_COLOR } from '../../../shared/cue-pipeline-types';
import { AGENT_COLOR } from '../../../shared/crossAgentTypes';
import { readableTextOn, transparentize } from '../../../shared/colorContrast';

// Double checkmark SVG component for validated entries
export const DoubleCheck = ({
	className,
	style,
}: {
	className?: string;
	style?: React.CSSProperties;
}) => (
	<svg
		className={className}
		style={style}
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		strokeWidth="2.5"
		strokeLinecap="round"
		strokeLinejoin="round"
	>
		<polyline points="15 6 6 17 1 12" />
		<polyline points="23 6 14 17 11 14" />
	</svg>
);

// Lookback period options for the activity graph
export type LookbackPeriod = {
	label: string;
	hours: number | null; // null = all time
	bucketCount: number;
};

export const LOOKBACK_OPTIONS: LookbackPeriod[] = [
	{ label: '24 hours', hours: 24, bucketCount: 24 },
	{ label: '72 hours', hours: 72, bucketCount: 24 },
	{ label: '1 week', hours: 168, bucketCount: 28 },
	{ label: '2 weeks', hours: 336, bucketCount: 28 },
	{ label: '1 month', hours: 720, bucketCount: 30 },
	{ label: '6 months', hours: 4320, bucketCount: 24 },
	{ label: '1 year', hours: 8760, bucketCount: 24 },
	{ label: 'All time', hours: null, bucketCount: 24 },
];

// CUE_COLOR is imported above from shared/cue-pipeline-types and re-exported for History consumers
export { CUE_COLOR };

// AGENT_COLOR is defined in shared/crossAgentTypes (so the shared widget library
// can use it too) and re-exported here for History consumers, mirroring CUE_COLOR.
export { AGENT_COLOR };

/**
 * Tinted pill scheme from one hex color: faint fill, full-strength text, and a
 * border between the two. Every history type pill (AI and group chat) uses it.
 */
export const tintedPillColors = (color: string, surface?: string) => {
	const bg = surface ? transparentize(color, surface, 0x20 / 255) : color + '20';
	return {
		bg,
		text: surface ? readableTextOn(color, [bg]) : color,
		border: color + '40',
	};
};

// A row selection or hover must not change the contrast of its type label.
// Share the opaque fills across the filters, virtualized rows and detail modal.
const historyPills = new WeakMap<
	Theme['colors'],
	Record<HistoryEntryType, ReturnType<typeof tintedPillColors>>
>();

export const getPillColor = (type: HistoryEntryType, theme: Theme) => {
	const { colors } = theme;
	let pills = historyPills.get(colors);
	if (!pills) {
		const pill = (tint: string) => tintedPillColors(tint, colors.bgSidebar);
		const accent = pill(colors.accent);
		pills = {
			USER: accent,
			RELAY: accent,
			AUTO: pill(colors.warning),
			CUE: pill(CUE_COLOR),
			AGENT: pill(AGENT_COLOR),
		};
		historyPills.set(colors, pills);
	}
	return pills[type] ?? { bg: colors.bgActivity, text: colors.textDim, border: colors.border };
};

/** Get icon component for entry type */
export const getEntryIcon = (type: HistoryEntryType) => {
	switch (type) {
		case 'AUTO':
			return Bot;
		case 'USER':
			return User;
		case 'CUE':
			return Zap;
		case 'AGENT':
			return MessagesSquare;
		case 'RELAY':
			return MessagesSquare;
		default:
			return Bot;
	}
};

/**
 * Does this entry type carry a pass/fail outcome worth showing an indicator for?
 *
 * USER turns have no notion of success (the user just talked), so their
 * `success` field is meaningless. Everything the app DISPATCHES - an Auto Run
 * task, a Cue trigger, a consult proxied in from another agent - either
 * completed or it didn't, and a failed one must be visibly marked.
 */
export const hasRunOutcome = (type: HistoryEntryType): boolean =>
	type === 'AUTO' || type === 'CUE' || type === 'AGENT' || type === 'RELAY';

// Estimated row heights for virtualization. Used by the row virtualizer
// before measureElement reports the actual rendered size. If these
// underestimate, adjacent rows briefly overlap in the moment between the
// initial render and the ResizeObserver callback - pick values that match
// the worst-case rendered height for each variant so that any correction
// from measureElement only ever shrinks the row.
//
// Breakdown (Tailwind defaults): p-3 (12px × 2) + 1px border × 2
//   + header row (~20px) + mb-2 (8px)
//   + 3-line text-xs leading-relaxed summary (~60px, the line-clamp ceiling)
//   = ~116px base
// Footer adds: mt-2 (8) + pt-2 (8) + 1px border-t + content (~16px) = ~33px
// CUE "Triggered by:" subtitle adds: mt-1 (4) + ~14px = ~18px. A collapsed
// Cue group spends that SAME line on its run/failure tally, so it is charged
// the identical term - including when the row carries no `cueEventType`.
export const ESTIMATED_ROW_HEIGHT_BASE = 116;
export const ESTIMATED_ROW_HEIGHT_FOOTER = 33;
export const ESTIMATED_ROW_HEIGHT_CUE_SUBTITLE = 18;
export const ESTIMATED_ROW_HEIGHT = ESTIMATED_ROW_HEIGHT_BASE + ESTIMATED_ROW_HEIGHT_FOOTER; // 149
export const ESTIMATED_ROW_HEIGHT_SIMPLE = ESTIMATED_ROW_HEIGHT_BASE; // 116

/** Estimate a row's rendered height from the entry's content variant. */
export const estimateHistoryRowHeight = (entry: {
	type?: string;
	elapsedTimeMs?: number;
	usageStats?: { totalCostUsd?: number };
	achievementAction?: string;
	hostname?: string;
	userName?: string;
	cueEventType?: string;
	cueGroup?: { runCount: number };
}): number => {
	let height = ESTIMATED_ROW_HEIGHT_BASE;
	const hasFooter =
		entry.elapsedTimeMs !== undefined ||
		(entry.usageStats && (entry.usageStats.totalCostUsd ?? 0) > 0) ||
		!!entry.achievementAction ||
		!!entry.userName ||
		!!entry.hostname;
	if (hasFooter) height += ESTIMATED_ROW_HEIGHT_FOOTER;
	// The group's tally line and the "Triggered by:" subtitle are the same
	// single line, never both - a grouped row folds the trigger type into the
	// tally rather than adding a second line for it.
	if (entry.cueGroup || (entry.type === 'CUE' && entry.cueEventType)) {
		height += ESTIMATED_ROW_HEIGHT_CUE_SUBTITLE;
	}
	return height;
};
