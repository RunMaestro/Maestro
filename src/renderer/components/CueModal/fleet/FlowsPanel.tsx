/**
 * Flows: every Cue pipeline read from its trigger down, grouped by the kind of
 * trigger. Left, the trigger in plain words and when it fires; middle, the
 * steps as an indented tree with their agents and how their last run went;
 * right, the step count, the last run and where it stopped.
 *
 * Nothing is hidden. Single-step rows of a group fold into one "+ N single-step"
 * row that expands in place, so the chains stand out and every pipeline still
 * has a home; the header counts add up with the rows. The tree never scrolls
 * sideways: long labels ellipsize and carry the full text on hover. Clicking a
 * step opens its pipeline on the Pipeline Graph tab.
 *
 * Data: `CueFleetSummary.flows` (`src/shared/cue/fleet-flows.ts`). Status there
 * reads the same last runs and failure streaks as Needs Attention.
 */

import { useMemo, useState } from 'react';
import {
	AlertTriangle,
	ArrowLeftRight,
	ChevronDown,
	ChevronRight,
	CornerDownRight,
	RotateCcw,
	Zap,
	type LucideIcon,
} from 'lucide-react';
import type { Theme } from '../../../types';
import {
	CUE_FLOW_GROUP_LABELS,
	CUE_FLOW_GROUP_ORDER,
	describeNextFire,
	type CueFleetFlows,
	type CueFlow,
	type CueFlowGroupKind,
	type CueFlowStep,
	type CueFlowStepStatus,
} from '../../../../shared/cue/fleet-flows';
import type { CueEventType } from '../../../../shared/cue/contracts';
import { formatCount } from '../../../../shared/formatters';
import { transparentize } from '../../../../shared/colorContrast';
import { EVENT_ICONS } from '../../CuePipelineEditor/cueEventConstants';
import { getSeriesColor } from '../../UsageDashboard/chartUtils';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { FilterableSelect } from '../../ui/FilterableSelect';
import { useSettingsStore } from '../../../stores/settingsStore';
import { MODAL_PRIORITIES } from '../../../constants/modalPriorities';
import { StatusDot } from '../StatusDot';
import { formatRelativeTime } from '../cueModalUtils';

type FlowFilter = 'all' | 'chains' | 'attention';

/** Value of the agent filter that keeps every agent. */
const ANY_AGENT = '';

/** Indent per level of the step tree, in px. */
const STEP_INDENT_PX = 18;

const GROUP_EVENT: Record<CueFlowGroupKind, CueEventType | null> = {
	schedule: 'time.scheduled',
	heartbeat: 'time.heartbeat',
	once: 'time.once',
	file: 'file.changed',
	github: 'github.pull_request',
	task: 'task.pending',
	webhook: 'webhook.received',
	presence: 'presence.return',
	startup: 'app.startup',
	cli: 'cli.trigger',
	plugin: 'plugin.event',
	autorun: 'autorun.completed',
	agent: 'agent.completed',
	orphan: null,
};

function iconFor(kind: CueFlowGroupKind, event?: CueEventType): LucideIcon {
	if (kind === 'orphan') return AlertTriangle;
	const e = event ?? GROUP_EVENT[kind];
	return e ? EVENT_ICONS[e] : Zap;
}

const ago = (ms: number) => formatRelativeTime(new Date(ms).toISOString());

/**
 * The line under a trigger: when it fires next, or when it last fired. With
 * no run history there is no last fire to tell, and no "never" either.
 */
function triggerWhen(flow: CueFlow, nowMs: number, historyKnown: boolean): string | undefined {
	if (flow.nextFireMs !== undefined) {
		return describeNextFire(flow.nextFireMs, nowMs);
	}
	if (flow.kind === 'orphan') return undefined;
	if (flow.lastRunMs !== undefined) return `last ${ago(flow.lastRunMs)}`;
	return historyKnown ? 'never fired' : undefined;
}

const STEP_STATUS_WORDS: Record<CueFlowStepStatus, string> = {
	ok: 'completed',
	failed: 'failed',
	running: 'running now',
	stopped: 'stopped before it finished',
	'not-reached': 'not reached by the newest pass',
	never: 'never ran',
	unknown: 'unknown',
};

/** The dot for a step: green ok, red failed, yellow running, grey for the rest. */
const STEP_DOT: Record<CueFlowStepStatus, 'active' | 'failing' | 'paused' | 'none'> = {
	ok: 'active',
	failed: 'failing',
	running: 'paused',
	stopped: 'none',
	'not-reached': 'none',
	never: 'none',
	unknown: 'none',
};

function countPipelines(flows: readonly CueFlow[]): number {
	return new Set(flows.flatMap((f) => f.pipelineNames)).size;
}

const plural = (n: number, word: string) => `${formatCount(n)} ${word}${n === 1 ? '' : 's'}`;

export interface FlowsPanelProps {
	theme: Theme;
	flows: CueFleetFlows;
	/** Clock the relative times read against; defaults to now. */
	nowMs?: number;
	/**
	 * False when run history could not be read: no "never ran" or "never
	 * fired", since there is nothing to judge by. Defaults to true.
	 */
	historyAvailable?: boolean;
	onOpenPipeline: (pipelineName: string) => void;
}

export function FlowsPanel({
	theme,
	flows,
	nowMs,
	historyAvailable = true,
	onOpenPipeline,
}: FlowsPanelProps) {
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
	const [filter, setFilter] = useState<FlowFilter>('all');
	const [pickedAgent, setAgentFilter] = useState<string>(ANY_AGENT);
	const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<CueFlowGroupKind>>(
		() => new Set()
	);
	const now = nowMs ?? Date.now();

	// One color per agent, stable for the whole panel: series order by name.
	const agents = useMemo(() => {
		const names = new Map<string, string>();
		const visit = (step: CueFlowStep) => {
			step.agentIds.forEach((id, i) => names.set(id, step.agentNames[i] ?? id));
			step.children.forEach(visit);
		};
		flows.flows.forEach((f) => f.steps.forEach(visit));
		return Array.from(names, ([id, name]) => ({ id, name })).sort((a, b) =>
			a.name.localeCompare(b.name)
		);
	}, [flows]);
	// An agent picked before its last flow went away filters nothing in: read
	// it as "any", so a stale pick can never hide every row.
	const agentFilter = agents.some((a) => a.id === pickedAgent) ? pickedAgent : ANY_AGENT;
	const agentColor = useMemo(() => {
		const colors = new Map<string, string>();
		agents.forEach((a, i) => colors.set(a.id, getSeriesColor(i, theme, colorBlindMode)));
		return colors;
	}, [agents, theme, colorBlindMode]);

	const visible = useMemo(
		() =>
			flows.flows.filter(
				(f) =>
					(filter === 'all' ||
						(filter === 'chains' && f.stepCount > 1) ||
						(filter === 'attention' && f.needsAttention)) &&
					(agentFilter === ANY_AGENT || f.agentIds.includes(agentFilter))
			),
		[flows, filter, agentFilter]
	);
	const groups = useMemo(
		() =>
			CUE_FLOW_GROUP_ORDER.map((kind) => ({
				kind,
				flows: visible.filter((f) => f.kind === kind),
			})).filter((g) => g.flows.length > 0),
		[visible]
	);

	const toggleGroup = (kind: CueFlowGroupKind) =>
		setExpandedGroups((prev) => {
			const next = new Set(prev);
			if (next.has(kind)) next.delete(kind);
			else next.add(kind);
			return next;
		});

	const pill = 'px-2 py-0.5 rounded-full text-2xs font-semibold tabular-nums';
	const pillStyle = { backgroundColor: theme.colors.bgMain, color: theme.colors.textDim };

	return (
		<section
			className="rounded-lg px-4 py-3 min-w-0"
			style={{ backgroundColor: theme.colors.bgActivity }}
			data-testid="cue-fleet-flows"
		>
			<div className="flex flex-wrap items-center gap-2 mb-1">
				<h3
					className="text-xs font-bold uppercase tracking-wider"
					style={{ color: theme.colors.textDim }}
				>
					Flows
				</h3>
				<span className={pill} style={pillStyle} data-testid="cue-flows-total">
					{plural(flows.totalPipelines, 'pipeline')}
				</span>
				<span className={pill} style={pillStyle} data-testid="cue-flows-chains">
					{formatCount(flows.chainPipelines)} chain
				</span>
				<span className="flex-1" />
				<SegmentedControl
					value={filter}
					onChange={setFilter}
					options={[
						{ value: 'all', label: 'All' },
						{ value: 'chains', label: 'Chains only' },
						{ value: 'attention', label: 'Needs attention' },
					]}
					theme={theme}
					ariaLabel="Which flows to show"
					testId="cue-flows-filter"
				/>
				{agents.length > 1 && (
					<FilterableSelect
						theme={theme}
						options={[
							{ value: ANY_AGENT, label: 'any' },
							...agents.map((a) => ({ value: a.id, label: a.name })),
						]}
						value={agentFilter}
						onChange={setAgentFilter}
						prefix="Agent"
						filterPlaceholder="Filter agents..."
						ariaLabel="Show the flows one agent takes part in"
						testId="cue-flows-agent"
						layerPriority={MODAL_PRIORITIES.CUE_PIPELINE_SELECTOR}
					/>
				)}
			</div>
			<p className="text-xs mb-3" style={{ color: theme.colors.textDim }}>
				What starts each pipeline, and everything that runs after it: the trigger, then each step
				and the agent that runs it.
			</p>

			{flows.flows.length === 0 ? (
				<div className="text-xs py-4" style={{ color: theme.colors.textDim }}>
					No pipelines yet.
				</div>
			) : groups.length === 0 ? (
				<div className="text-xs py-4" style={{ color: theme.colors.textDim }}>
					No flow matches this filter.
				</div>
			) : (
				<div className="space-y-3">
					{groups.map((group) => {
						const Icon = iconFor(group.kind);
						const singles = group.flows.filter((f) => f.stepCount === 1);
						// Fold single steps only when there are several of them: one row
						// folded into "+ 1" hides it behind a click for nothing. Orphans
						// never fold: they are the rows to look at.
						const foldable = group.kind !== 'orphan' && singles.length > 1;
						const fold = foldable && !expandedGroups.has(group.kind);
						const rows = fold ? group.flows.filter((f) => f.stepCount > 1) : group.flows;
						return (
							<div key={group.kind} data-testid="cue-flow-group" data-kind={group.kind}>
								<div
									className="flex items-center gap-1.5 pb-1.5 mb-1 text-xs"
									style={{ borderBottom: `1px solid ${theme.colors.border}` }}
								>
									<Icon
										className="w-3.5 h-3.5"
										style={{
											color: group.kind === 'orphan' ? theme.colors.warning : theme.colors.textDim,
										}}
									/>
									<span className="font-semibold" style={{ color: theme.colors.textMain }}>
										{CUE_FLOW_GROUP_LABELS[group.kind]}
									</span>
									<span style={{ color: theme.colors.textDim }}>
										· {plural(countPipelines(group.flows), 'pipeline')}
									</span>
								</div>
								{rows.map((flow) => (
									<FlowRow
										key={flow.id}
										flow={flow}
										theme={theme}
										nowMs={now}
										historyKnown={historyAvailable}
										agentColor={agentColor}
										onOpenPipeline={onOpenPipeline}
									/>
								))}
								{foldable && (
									<button
										type="button"
										onClick={() => toggleGroup(group.kind)}
										className="flex items-center gap-1.5 w-full py-1.5 text-xs text-left hover:opacity-80"
										style={{ color: theme.colors.textDim }}
										aria-expanded={!fold}
										data-testid="cue-flow-singles-toggle"
									>
										{fold ? (
											<ChevronRight className="w-3.5 h-3.5" />
										) : (
											<ChevronDown className="w-3.5 h-3.5" />
										)}
										<span style={{ color: theme.colors.textMain }}>
											{fold ? '+ ' : ''}
											{formatCount(singles.length)} single-step{' '}
											{group.kind === 'schedule' ? 'schedules' : 'pipelines'}
										</span>
										<span>· {fold ? 'expand' : 'collapse'}</span>
									</button>
								)}
							</div>
						);
					})}
				</div>
			)}

			<FlowsLegend theme={theme} />
		</section>
	);
}

interface FlowRowProps {
	flow: CueFlow;
	theme: Theme;
	nowMs: number;
	historyKnown: boolean;
	agentColor: ReadonlyMap<string, string>;
	onOpenPipeline: (pipelineName: string) => void;
}

function FlowRow({ flow, theme, nowMs, historyKnown, agentColor, onOpenPipeline }: FlowRowProps) {
	const Icon = iconFor(flow.kind, flow.event);
	const when = triggerWhen(flow, nowMs, historyKnown);
	const dim = theme.colors.textDim;
	const failedStep = flow.failedAtStep;
	return (
		<div
			className="grid gap-3 py-2 text-xs"
			style={{
				gridTemplateColumns: 'minmax(9rem, 15rem) minmax(0, 1fr) auto',
				borderBottom: `1px solid ${transparentize(theme.colors.border, theme.colors.bgActivity, 0.5)}`,
				opacity: flow.enabled ? 1 : 0.55,
			}}
			data-testid="cue-flow-row"
			data-kind={flow.kind}
			data-pipelines={flow.pipelineNames.join('\n')}
		>
			<div className="flex items-start gap-2 min-w-0">
				<span
					className="flex-shrink-0 flex items-center justify-center w-6 h-6 rounded"
					style={{
						backgroundColor:
							flow.kind === 'orphan' ? `${theme.colors.error}22` : theme.colors.bgMain,
					}}
				>
					<Icon
						className="w-3.5 h-3.5"
						style={{ color: flow.kind === 'orphan' ? theme.colors.error : dim }}
					/>
				</span>
				<div className="min-w-0">
					<div
						className="truncate font-medium"
						style={{ color: theme.colors.textMain }}
						title={flow.trigger}
					>
						{flow.trigger}
					</div>
					{flow.triggerDetail && (
						<div className="truncate" style={{ color: dim }} title={flow.triggerDetail}>
							{flow.triggerDetail}
						</div>
					)}
					{when && (
						<div className="truncate" style={{ color: dim }}>
							{when}
						</div>
					)}
				</div>
			</div>

			<div className="min-w-0 space-y-1">
				{flow.steps.map((step) => (
					<StepTree
						key={step.key}
						step={step}
						depth={0}
						theme={theme}
						agentColor={agentColor}
						onOpenPipeline={onOpenPipeline}
					/>
				))}
			</div>

			<div className="text-right whitespace-nowrap space-y-0.5" style={{ color: dim }}>
				<div className="font-semibold" style={{ color: theme.colors.textMain }}>
					{flow.kind === 'orphan' ? 'orphan' : plural(flow.stepCount, 'step')}
				</div>
				<div>
					{!flow.enabled
						? 'off'
						: flow.lastRunMs !== undefined
							? `last run ${ago(flow.lastRunMs)}`
							: historyKnown
								? 'never ran'
								: 'run history unavailable'}
				</div>
				{failedStep !== undefined && flow.stepCount > 1 && (
					<div style={{ color: theme.colors.error }}>failed at step {failedStep}</div>
				)}
			</div>
		</div>
	);
}

interface StepTreeProps {
	step: CueFlowStep;
	depth: number;
	theme: Theme;
	agentColor: ReadonlyMap<string, string>;
	onOpenPipeline: (pipelineName: string) => void;
}

function StepTree({ step, depth, theme, agentColor, onOpenPipeline }: StepTreeProps) {
	const dim = theme.colors.textDim;
	const title = [
		`${step.pipelineName} / ${step.subscriptionName}`,
		step.detail,
		`Runs on ${step.agentNames.join(', ') || 'no agent'}`,
		`Last run: ${STEP_STATUS_WORDS[step.status]}`,
		step.enabled ? undefined : 'Switched off',
	]
		.filter(Boolean)
		.join('\n');
	return (
		<>
			{/* Wraps rather than shrinking the label away: several agent chips or
			    badges move to the next line, so the step name always shows. */}
			<div
				className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0"
				style={{ paddingLeft: depth * STEP_INDENT_PX, opacity: step.enabled ? 1 : 0.5 }}
				data-testid="cue-flow-step"
				data-status={step.status}
				data-step={step.number}
			>
				{depth > 0 && (
					<CornerDownRight className="w-3.5 h-3.5 flex-shrink-0" style={{ color: dim }} />
				)}
				<StatusDot status={STEP_DOT[step.status]} theme={theme} />
				{step.agentIds.map((id, i) => (
					<AgentChip
						key={id}
						name={step.agentNames[i] ?? id}
						color={agentColor.get(id) ?? theme.colors.accent}
						theme={theme}
					/>
				))}
				<button
					type="button"
					onClick={() => onOpenPipeline(step.pipelineName)}
					className="flex items-baseline gap-1 min-w-0 text-left hover:underline"
					title={`${title}\n\nOpen on the Pipeline Graph tab`}
				>
					<span className="truncate flex-shrink" style={{ color: theme.colors.textMain }}>
						{step.label}
					</span>
					{step.detail && (
						<span className="truncate flex-shrink-[2]" style={{ color: dim }}>
							· "{step.detail}"
						</span>
					)}
				</button>
				{!step.enabled && (
					<span className="flex-shrink-0 uppercase text-2xs font-semibold" style={{ color: dim }}>
						off
					</span>
				)}
				{step.status === 'failed' && (
					<span className="flex-shrink-0" style={{ color: theme.colors.error }}>
						· failed {plural(step.consecutiveFailures, 'run')}
					</span>
				)}
				{step.status === 'running' && (
					<span className="flex-shrink-0" style={{ color: theme.colors.warning }}>
						· running
					</span>
				)}
				{step.status === 'stopped' && (
					<span className="flex-shrink-0" style={{ color: dim }}>
						· stopped before it finished
					</span>
				)}
				{step.handsOff && (
					<span
						className="flex items-center gap-1 flex-shrink-0"
						style={{ color: theme.colors.warning }}
						title="Runs on a different agent than the step above it"
					>
						<ArrowLeftRight className="w-3 h-3" />
						hands off to another agent
					</span>
				)}
				{step.loopsBackTo.length > 0 && (
					<span
						className="flex items-center gap-1 min-w-0"
						style={{ color: theme.colors.error }}
						title={`Starts ${step.loopsBackTo.join(', ')} again. The engine stops a chain at its maximum depth.`}
					>
						<RotateCcw className="w-3 h-3 flex-shrink-0" />
						<span className="truncate">back to {step.loopsBackTo.join(', ')}</span>
					</span>
				)}
				{step.alsoAfter.length > 0 && (
					<span
						className="truncate min-w-0"
						style={{ color: dim }}
						title={`${step.fanIn ? 'Also waits for' : 'Also runs after'} ${step.alsoAfter.join(', ')}`}
					>
						· {step.fanIn ? 'also waits for' : 'also runs after'} {step.alsoAfter.join(', ')}
					</span>
				)}
			</div>
			{step.children.map((child) => (
				<StepTree
					key={child.key}
					step={child}
					depth={depth + 1}
					theme={theme}
					agentColor={agentColor}
					onOpenPipeline={onOpenPipeline}
				/>
			))}
		</>
	);
}

function AgentChip({ name, color, theme }: { name: string; color: string; theme: Theme }) {
	return (
		<span
			className="flex-shrink-0 max-w-[9rem] truncate px-1.5 py-px rounded text-2xs font-semibold"
			style={{
				backgroundColor: transparentize(color, theme.colors.bgActivity, 0.25),
				border: `1px solid ${transparentize(color, theme.colors.bgActivity, 0.6)}`,
				color: theme.colors.textMain,
			}}
			title={name}
			data-testid="cue-flow-agent-chip"
		>
			{name}
		</span>
	);
}

function FlowsLegend({ theme }: { theme: Theme }) {
	const dim = theme.colors.textDim;
	return (
		<div
			className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-3 pt-2 text-2xs"
			style={{ borderTop: `1px solid ${theme.colors.border}`, color: dim }}
			data-testid="cue-flows-legend"
		>
			<span className="flex items-center gap-1">
				<StatusDot status="active" theme={theme} /> last run ok
			</span>
			<span className="flex items-center gap-1">
				<StatusDot status="failing" theme={theme} /> last run failed
			</span>
			<span className="flex items-center gap-1">
				<StatusDot status="paused" theme={theme} /> running now
			</span>
			<span className="flex items-center gap-1">
				<StatusDot status="none" theme={theme} /> not reached yet, never ran or stopped
			</span>
			<span className="flex items-center gap-1">
				<CornerDownRight className="w-3 h-3" /> runs when the step above finishes
			</span>
			<span className="flex items-center gap-1" style={{ color: theme.colors.warning }}>
				<ArrowLeftRight className="w-3 h-3" /> crosses to another agent
			</span>
			<span className="flex items-center gap-1" style={{ color: theme.colors.error }}>
				<RotateCcw className="w-3 h-3" /> loops back
			</span>
		</div>
	);
}
