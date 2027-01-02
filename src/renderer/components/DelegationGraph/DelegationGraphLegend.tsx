/**
 * DelegationGraphLegend - what the lines, badges and borders on the
 * Delegation Graph mean, and how much of each is on screen.
 *
 * Every sample is drawn from the table the canvas itself draws from
 * (`DELEGATION_EDGE_LINES`, `delegationEdgeWidth`, `DelegationEdgeBadge`,
 * `AGENT_DELEGATION_NODE_BORDER_STYLE`), so the legend cannot show a line or a
 * border the graph does not use.
 *
 * The dash and the badge say what an edge ALLOWS. Its width says how much
 * travelled along it in the traffic window, so the width samples are drawn
 * from traffic counts and not from a kind.
 *
 * It also ties two vocabularies together. The Peers tab of an agent's settings
 * writes the two bits as `R` and `W`; an edge writes them as `C` and `D`.
 */

import { memo } from 'react';
import { Plus, Unplug, X } from 'lucide-react';
import { KeycapHint } from '../ui/Keycap';
import type { Theme } from '../../types';
import {
	DELEGATION_TRAFFIC_WINDOW_DAYS,
	describeDelegationGraphStats,
	type DelegationGraphStats,
} from '../../../shared/delegationGraph';
import {
	DELEGATION_EDGE_KIND_LABELS,
	DELEGATION_EDGE_LINES,
	DelegationEdgeBadge,
	delegationEdgeColor,
	delegationEdgeOpacity,
	delegationEdgeWidth,
	type DelegationEdgeKind,
} from './edges/DelegationEdge';
import {
	AGENT_DELEGATION_NODE_BORDER_STYLE,
	AGENT_DELEGATION_SPILL_OPACITY,
	type AgentDelegationNodeState,
} from './nodes/AgentDelegationNode';

export interface DelegationGraphLegendProps {
	theme: Theme;
	stats: DelegationGraphStats;
	onClose: () => void;
	mode?: 'view' | 'edit';
	onCycleLayout?: () => void;
	onFit?: () => void;
	onToggleScroll?: () => void;
	onIncreaseSpacing?: () => void;
	onDecreaseSpacing?: () => void;
}

/**
 * Without badges (View draws none) a `both` edge is a solid line like `delegate`,
 * so View lists the two lines it can tell apart and Edit lists all three.
 */
const EDGE_KINDS: Record<'view' | 'edit', readonly DelegationEdgeKind[]> = {
	view: ['consult', 'delegate'],
	edit: ['consult', 'delegate', 'both'],
};

/** The access samples are drawn at the width of one hand-off. */
const KIND_SAMPLE_TRAFFIC = { consults: 0, delegations: 1 };

/** The width samples: none, a few, and enough to reach the widest line. */
const TRAFFIC_SAMPLES: ReadonlyArray<{ count: number; label: string }> = [
	{ count: 0, label: 'Faded hairline: nothing went this way' },
	{ count: 4, label: 'A few consults or delegations' },
	{ count: 49, label: 'Many: 49 or more draws the widest' },
];

const NODE_STATES: ReadonlyArray<{ state: AgentDelegationNodeState; label: string }> = [
	{ state: 'in-scope', label: 'In this scope' },
	{ state: 'spill', label: 'Outside it, reached by an edge' },
	{ state: 'isolated', label: 'No peers in either direction' },
	{ state: 'placed', label: 'Outside it, added by you, no edge yet' },
];

const SAMPLE_WIDTH = 34;
const SAMPLE_HEIGHT = 10;

function EdgeSample({
	kind,
	theme,
	faint,
	count = KIND_SAMPLE_TRAFFIC.delegations,
}: {
	kind: DelegationEdgeKind;
	theme: Theme;
	faint?: boolean;
	/** The hand-offs the sample's width stands for. */
	count?: number;
}) {
	const line = DELEGATION_EDGE_LINES[kind];
	const width = delegationEdgeWidth({ consults: 0, delegations: count });
	return (
		<svg
			width={SAMPLE_WIDTH}
			height={SAMPLE_HEIGHT}
			aria-hidden="true"
			style={{ flexShrink: 0, opacity: faint ? delegationEdgeOpacity('group') : 1 }}
		>
			<line
				x1={0}
				y1={SAMPLE_HEIGHT / 2}
				x2={SAMPLE_WIDTH}
				y2={SAMPLE_HEIGHT / 2}
				stroke={delegationEdgeColor(theme)}
				strokeWidth={width}
				strokeDasharray={line.dash}
			/>
		</svg>
	);
}

function NodeSample({ state, theme }: { state: AgentDelegationNodeState; theme: Theme }) {
	const { colors } = theme;
	return (
		<span
			aria-hidden="true"
			style={{
				width: SAMPLE_WIDTH,
				height: 16,
				flexShrink: 0,
				display: 'inline-flex',
				alignItems: 'center',
				justifyContent: 'center',
				borderRadius: 4,
				borderWidth: 2,
				borderStyle: AGENT_DELEGATION_NODE_BORDER_STYLE[state],
				borderColor: state === 'isolated' ? colors.warning : colors.border,
				backgroundColor: colors.bgMain,
				color: state === 'placed' ? colors.textDim : colors.warning,
				opacity: state === 'spill' ? AGENT_DELEGATION_SPILL_OPACITY : 1,
			}}
		>
			{state === 'isolated' && <Unplug size={9} />}
			{state === 'placed' && <Plus size={9} />}
		</span>
	);
}

export const DelegationGraphLegend = memo(function DelegationGraphLegend({
	theme,
	stats,
	onClose,
	mode = 'edit',
	onCycleLayout,
	onFit,
	onToggleScroll,
	onIncreaseSpacing,
	onDecreaseSpacing,
}: DelegationGraphLegendProps) {
	const { colors } = theme;
	const heading = { color: colors.textDim };
	const text = { color: colors.textMain };

	return (
		<div
			data-testid="delegation-graph-legend"
			role="region"
			aria-label="Legend"
			className="absolute top-2 left-2 rounded-lg shadow-lg text-xs select-text max-h-[calc(100%-1rem)] overflow-y-auto"
			style={{
				width: 250,
				zIndex: 5,
				backgroundColor: `${colors.bgActivity}f5`,
				border: `1px solid ${colors.border}`,
			}}
		>
			<div
				className="flex items-center justify-between px-3 py-2 border-b"
				style={{ borderColor: colors.border }}
			>
				<span className="font-medium" style={text}>
					Legend
				</span>
				<button
					type="button"
					onClick={onClose}
					className="p-0.5 rounded hover:bg-white/10"
					style={heading}
					title="Hide the legend"
					aria-label="Hide the legend"
				>
					<X className="w-3.5 h-3.5" />
				</button>
			</div>

			<div className="px-3 py-2 space-y-3">
				<section>
					<h4 className="font-medium mb-1.5" style={heading}>
						An arrow: who may reach whom
					</h4>
					<ul className="space-y-1.5">
						{EDGE_KINDS[mode].map((kind) => (
							<li key={kind} className="flex items-center gap-2" data-edge-kind={kind}>
								<EdgeSample kind={kind} theme={theme} />
								{mode === 'edit' && <DelegationEdgeBadge kind={kind} theme={theme} />}
								<span style={text}>{DELEGATION_EDGE_KIND_LABELS[kind]}</span>
							</li>
						))}
						<li className="flex items-center gap-2">
							<EdgeSample kind="delegate" theme={theme} faint />
							<span style={text}>Fainter: from a group, worktree or all-agents grant</span>
						</li>
					</ul>
					<p className="mt-1.5" style={heading}>
						<b>C</b> is consult, the <b>R</b> box on an agent&apos;s Peers tab. <b>D</b> is
						delegate, the <b>W</b> box. Two arrows between a pair mean each can reach the other.
					</p>
				</section>

				<section data-testid="delegation-graph-legend-traffic">
					<h4 className="font-medium mb-1.5" style={heading}>
						Its width: how much went that way
					</h4>
					<ul className="space-y-1.5">
						{TRAFFIC_SAMPLES.map(({ count, label }) => (
							<li key={count} className="flex items-center gap-2" data-traffic-count={count}>
								<EdgeSample kind="delegate" theme={theme} count={count} />
								<span style={text}>{label}</span>
							</li>
						))}
					</ul>
					<p className="mt-1.5" style={heading}>
						Consults and delegations together, last {DELEGATION_TRAFFIC_WINDOW_DAYS} days. Each
						direction is its own line.
						{mode === 'edit' && ' Hover a badge for the counts.'}
					</p>
				</section>

				{mode === 'edit' ? (
					<section>
						<h4 className="font-medium mb-1.5" style={heading}>
							An agent
						</h4>
						<ul className="space-y-1.5">
							{NODE_STATES.map(({ state, label }) => (
								<li key={state} className="flex items-center gap-2" data-node-state={state}>
									<NodeSample state={state} theme={theme} />
									<span style={text}>{label}</span>
								</li>
							))}
						</ul>
					</section>
				) : (
					<p style={heading}>
						Lobes groups agents by their links. Select an agent to inspect its relationships.
						Double-click an agent to show its connected cluster; Show all agents returns to the
						fleet.
					</p>
				)}

				<section aria-label="Keyboard shortcuts">
					<h4 className="font-medium mb-1.5" style={heading}>
						Keyboard shortcuts
					</h4>
					<KeycapHint theme={theme} keys={['L']} label="Cycle layout" onClick={onCycleLayout} />
					<KeycapHint theme={theme} keys={['F']} label="Fit graph" onClick={onFit} />
					<KeycapHint
						theme={theme}
						keys={['S']}
						label="Switch scroll mode"
						onClick={onToggleScroll}
					/>
					<KeycapHint theme={theme} keys={['+']} label="More spacing" onClick={onIncreaseSpacing} />
					<KeycapHint theme={theme} keys={['-']} label="Less spacing" onClick={onDecreaseSpacing} />
					<KeycapHint theme={theme} keys={['O']} label="Open agent Peers" />
					<KeycapHint theme={theme} keys={['Space']} label="Show connected cluster" />
					{mode === 'view' && (
						<KeycapHint theme={theme} keys={['↑', '↓', '←', '→']} label="Select agent" />
					)}
				</section>
				<section data-testid="delegation-graph-stats" style={heading}>
					{describeDelegationGraphStats(stats).map((line) => (
						<div key={line}>{line}</div>
					))}
				</section>
			</div>
		</div>
	);
});
