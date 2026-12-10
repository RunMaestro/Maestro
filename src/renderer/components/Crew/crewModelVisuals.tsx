/**
 * Shared declarative SVG provider visuals, confidence formatting, and metric
 * selectors for Crew Model Efficacy visualizations.
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (theme.colors.* + colorContrast.ts + crewTheme.tsx only).
 * - Zero raw HTML injection (strictly declarative React JSX).
 * - Zero color-only encoding (distinct geometric provider shapes + dash patterns + labels).
 */

import type { Theme } from '../../types';
import { formatCost } from '../../../shared/formatters';
import { formatDurationHuman } from '../../../shared/duration';
import type {
	CrewModelConfidenceTier,
	CrewModelRadarMetric,
	CrewModelWorkCell,
} from '../../../shared/crew/types';
import { getCrewPersonaColor, getCrewSemanticColor } from './crewTheme';

export type CrewModelProviderShape = 'circle' | 'diamond' | 'square' | 'triangle' | 'hex';

export interface CrewModelProviderVisual {
	id: string;
	label: string;
	shape: CrewModelProviderShape;
	color: string;
}

/** Distinct stroke dash patterns paired with overlay colors (zero color-only encoding). */
export const CREW_MODEL_OVERLAY_DASHES: readonly string[] = ['', '6 3', '2.5 2.5'];

/** 5-way metric switcher shared by Strengths & Weaknesses Radar and By Work Type Tracks. */
export const CREW_MODEL_RADAR_METRIC_OPTIONS: ReadonlyArray<{
	value: CrewModelRadarMetric;
	label: string;
}> = [
	{ value: 'composite', label: 'Efficacy' },
	{ value: 'passRate', label: 'Pass %' },
	{ value: 'firstPassRate', label: '1st-Pass' },
	{ value: 'speedScore', label: 'Speed' },
	{ value: 'valueScore', label: 'Value' },
];

/** Map a normalized provider identifier to a distinct geometric shape + theme/colorblind-safe color. */
export function getCrewProviderVisual(
	provider: string,
	theme: Theme,
	colorBlindMode: boolean
): CrewModelProviderVisual {
	const key = (provider || '').trim().toLowerCase();
	switch (key) {
		case 'anthropic':
			return {
				id: 'anthropic',
				label: 'Anthropic',
				shape: 'circle',
				color: getCrewPersonaColor(0, theme, colorBlindMode),
			};
		case 'openai':
			return {
				id: 'openai',
				label: 'OpenAI',
				shape: 'diamond',
				color: getCrewSemanticColor('success', theme, colorBlindMode),
			};
		case 'google':
			return {
				id: 'google',
				label: 'Google',
				shape: 'square',
				color: getCrewPersonaColor(1, theme, colorBlindMode),
			};
		case 'xai':
			return {
				id: 'xai',
				label: 'xAI',
				shape: 'triangle',
				color: getCrewSemanticColor('warning', theme, colorBlindMode),
			};
		case 'local':
			return {
				id: 'local',
				label: 'Local',
				shape: 'hex',
				color: getCrewPersonaColor(3, theme, colorBlindMode),
			};
		default:
			return {
				id: key || 'unknown',
				label: key ? key.toUpperCase() : 'Other',
				shape: 'circle',
				color: theme.colors.textDim,
			};
	}
}

/**
 * Resolve a distinct series color for a model index (0..N) that stays well-separated
 * across all Maestro themes and Wong/Okabe-Ito colorblind mode.
 */
export function getCrewModelSeriesColor(
	index: number,
	theme: Theme,
	colorBlindMode: boolean
): string {
	return getCrewPersonaColor(index, theme, colorBlindMode);
}

/**
 * Strictly declarative SVG shape primitive for plotting a provider marker inside
 * an existing `<svg>` canvas (Radar vertices, By Work Type tracks, Pareto scatter).
 */
export function CrewModelProviderShapeMark({
	shape,
	cx,
	cy,
	r,
	fill,
	fillOpacity = 1,
	stroke,
	strokeWidth = 0,
	strokeDasharray,
}: {
	shape: CrewModelProviderShape;
	cx: number;
	cy: number;
	r: number;
	fill: string;
	fillOpacity?: number;
	stroke?: string;
	strokeWidth?: number;
	strokeDasharray?: string;
}) {
	if (shape === 'diamond') {
		const pts = `${cx.toFixed(1)},${(cy - r).toFixed(1)} ${(cx + r).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(cy + r).toFixed(1)} ${(cx - r).toFixed(1)},${cy.toFixed(1)}`;
		return (
			<polygon
				points={pts}
				fill={fill}
				fillOpacity={fillOpacity}
				stroke={stroke}
				strokeWidth={strokeWidth}
				strokeDasharray={strokeDasharray}
				data-provider-shape="diamond"
			/>
		);
	}
	if (shape === 'square') {
		return (
			<rect
				x={(cx - r * 0.85).toFixed(1)}
				y={(cy - r * 0.85).toFixed(1)}
				width={(r * 1.7).toFixed(1)}
				height={(r * 1.7).toFixed(1)}
				rx={1.6}
				fill={fill}
				fillOpacity={fillOpacity}
				stroke={stroke}
				strokeWidth={strokeWidth}
				strokeDasharray={strokeDasharray}
				data-provider-shape="square"
			/>
		);
	}
	if (shape === 'triangle') {
		const pts = `${cx.toFixed(1)},${(cy - r).toFixed(1)} ${(cx + r).toFixed(1)},${(cy + r * 0.85).toFixed(1)} ${(cx - r).toFixed(1)},${(cy + r * 0.85).toFixed(1)}`;
		return (
			<polygon
				points={pts}
				fill={fill}
				fillOpacity={fillOpacity}
				stroke={stroke}
				strokeWidth={strokeWidth}
				strokeDasharray={strokeDasharray}
				data-provider-shape="triangle"
			/>
		);
	}
	if (shape === 'hex') {
		const pts = Array.from({ length: 6 }, (_, i) => {
			const angle = (Math.PI / 3) * i - Math.PI / 6;
			return `${(cx + r * Math.cos(angle)).toFixed(1)},${(cy + r * Math.sin(angle)).toFixed(1)}`;
		}).join(' ');
		return (
			<polygon
				points={pts}
				fill={fill}
				fillOpacity={fillOpacity}
				stroke={stroke}
				strokeWidth={strokeWidth}
				strokeDasharray={strokeDasharray}
				data-provider-shape="hex"
			/>
		);
	}
	return (
		<circle
			cx={cx.toFixed(1)}
			cy={cy.toFixed(1)}
			r={r}
			fill={fill}
			fillOpacity={fillOpacity}
			stroke={stroke}
			strokeWidth={strokeWidth}
			strokeDasharray={strokeDasharray}
			data-provider-shape="circle"
		/>
	);
}

/** Strictly declarative geometric SVG provider glyph (zero color-only encoding). */
export function CrewModelProviderGlyph({
	provider,
	theme,
	colorBlindMode,
	size = 12,
	colorOverride,
	className = 'shrink-0 inline-block align-middle',
}: {
	provider: string;
	theme: Theme;
	colorBlindMode: boolean;
	size?: number;
	colorOverride?: string;
	className?: string;
}) {
	const visual = getCrewProviderVisual(provider, theme, colorBlindMode);
	const fill = colorOverride ?? visual.color;
	const c = size / 2;
	const r = size * 0.4;

	return (
		<svg
			width={size}
			height={size}
			viewBox={`0 0 ${size} ${size}`}
			aria-hidden="true"
			className={className}
			data-provider-shape={visual.shape}
		>
			<CrewModelProviderShapeMark shape={visual.shape} cx={c} cy={c} r={r} fill={fill} />
		</svg>
	);
}

export function formatConfidenceLabel(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return 'No data';
	if (n <= 2) return `Early n=${n}`;
	if (n <= 4) return `Developing n=${n}`;
	return `Ranked n=${n}`;
}

export function getConfidenceBorderStyle(
	tier: CrewModelConfidenceTier
): 'dashed' | 'dotted' | 'solid' {
	if (tier === 'early') return 'dashed';
	if (tier === 'developing') return 'dotted';
	return 'solid';
}

export function formatModelSpeed(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return '--';
	return formatDurationHuman(ms);
}

export function formatModelCost(usd: number | null): string {
	if (usd === null || !Number.isFinite(usd)) return '--';
	return formatCost(usd);
}

/** Read a 0..100 normalized score from a `CrewModelWorkCell` for the selected radar/track metric. */
export function getCellMetricValue(cell: CrewModelWorkCell, metric: CrewModelRadarMetric): number {
	switch (metric) {
		case 'passRate':
			return Math.round(cell.passRate);
		case 'firstPassRate':
			return Math.round(cell.firstPassRate);
		case 'speedScore':
			return cell.speedScore;
		case 'valueScore':
			return cell.valueScore;
		case 'composite':
		default:
			return cell.composite;
	}
}

/** Concise plain-language cause tag explaining why a cell trails fleet or needs caution. */
export function formatCellWeaknessReason(cell: CrewModelWorkCell): string {
	if (cell.timeouts > 0) {
		return `${cell.timeouts} timeout${cell.timeouts > 1 ? 's' : ''}`;
	}
	if (cell.passes === 0) {
		return `0/${cell.n} pass`;
	}
	if (cell.avgRetries >= 0.6) {
		return `${cell.avgRetries.toFixed(1)} ret/run`;
	}
	if (cell.avgRejections >= 0.8) {
		return `${cell.avgRejections.toFixed(1)} rej/run`;
	}
	if (cell.medianMs >= 240_000) {
		return `Slow (${formatModelSpeed(cell.medianMs)})`;
	}
	return `${Math.round(cell.passRate)}% pass`;
}
