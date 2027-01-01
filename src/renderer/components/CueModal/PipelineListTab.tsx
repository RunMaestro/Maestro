/**
 * PipelineListTab - the reading view of Maestro Cue's pipelines.
 *
 * The Pipeline Graph tab answers "how is this wired?" by drawing it. This tab
 * answers the two questions the canvas is bad at: what does each pipeline
 * actually do, and is it working? One row per pipeline, collapsed to a
 * one-line overview plus a health verdict derived from config validation and
 * the recent run history; click a row to expand its triggers and steps in full.
 *
 * The collapse is load-bearing, not decoration. A pipeline like "Pedsidian"
 * groups 39 independent chains under one name, and listing all 39 node names
 * inline drowns the 16 other pipelines on the screen.
 *
 * Editing stays on the graph tab - the "Graph" action on each row jumps there
 * with that pipeline pre-selected. The list only renames a pipeline and
 * suspends or resumes it: one at a time, or every pipeline under an agent or a
 * Left Bar group when the rows are grouped. Suspension is the same disk write
 * as `maestro-cli cue suspend|resume`, and the grouping uses the same owner
 * rule (`src/shared/cue/pipeline-suspension.ts`), so "the pipelines of agent X"
 * is one set in both places.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	AlertTriangle,
	Bot,
	ChevronDown,
	ChevronRight,
	FileCode,
	GitFork,
	PauseCircle,
	Pencil,
	Play,
	PlayCircle,
	Search,
	Terminal,
	Trash2,
	X,
	Zap,
} from 'lucide-react';
import type { Group, Theme } from '../../types';
import type { CuePipeline, CueGraphSession } from '../../../shared/cue-pipeline-types';
import type { CueRunResult, CueSessionStatus } from '../../../shared/cue/contracts';
import {
	describePipeline,
	derivePipelineHealth,
	stripPipelinePrefix,
	type CueNodePrompts,
	type CuePipelineHealth,
	type CuePipelineHealthStatus,
} from '../../../shared/cue-pipeline-summary';
import {
	compareNewestPipelineFirst,
	summarizePipelineSuspension,
	type CuePipelineSuspension,
	type PipelineSuspensionAgent,
} from '../../../shared/cue/pipeline-suspension';
import { validatePipelines } from '../CuePipelineEditor/utils/pipelineValidation';
import { compareNamesIgnoringEmojis } from '../../../shared/emojiUtils';
import { SegmentedControl } from '../ui/SegmentedControl';
import { HoverTooltip } from '../ui/HoverTooltip';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { cueService } from '../../services/cue';
import { notifyToast } from '../../stores/notificationStore';
import { PipelineDot, StatusDot } from './StatusDot';
import { CueErrorBanner } from './CueErrorBanner';
import {
	AGENT_CUE_STATE_LABELS,
	agentCueState,
	agentRunNowPlan,
	formatDuration,
	formatRelativeTime,
} from './cueModalUtils';
import { useScrollIntoView } from '../../hooks/ui/useScrollIntoView';

export interface PipelineListTabProps {
	theme: Theme;
	pipelines: CuePipeline[];
	/** Raw graph data - supplies each subscription's on-disk enabled flag. */
	graphSessions: CueGraphSession[];
	/** Every agent, for the owner's Left Bar group. */
	agents: PipelineSuspensionAgent[];
	/** Left Bar groups, for the By group grouping. */
	groups: Group[];
	activeRuns: CueRunResult[];
	activityLog: CueRunResult[];
	loading: boolean;
	error: string | null;
	onRetry: () => void;
	/** Jump to the Pipeline Graph tab with this pipeline selected. */
	onViewInGraph: (pipelineId: string) => void;
	onTriggerSubscription: (subscriptionName: string) => void;
	/** Refetch graph data after a rename or a suspend lands on disk. */
	onPipelinesChanged: () => void;
	/**
	 * Every agent with a cue.yaml. Feeds the By agent headers, including agents
	 * that own no pipeline (a cue.yaml with nothing they run, or a shared one
	 * they do not own).
	 */
	cueAgents: CueSessionStatus[];
	/** Queued events per agent id. */
	queueStatus: Record<string, number>;
	/**
	 * Show this agent's section: set when Cue was opened from one agent's
	 * right-click menu. A new object per request, so asking twice re-applies.
	 */
	focusAgent?: { sessionId: string } | null;
	onEditYaml: (agent: CueSessionStatus) => void;
	onRemoveCue: (agent: CueSessionStatus) => void;
	/** Open the Pipeline Graph scoped to this agent's pipelines. */
	onViewAgentInGraph: (agent: CueSessionStatus) => void;
}

/** What a By agent header knows about its agent beyond the rows under it. */
interface AgentSectionInfo {
	status: CueSessionStatus;
	queued: number;
	runNow: ReturnType<typeof agentRunNowPlan>;
	focused: boolean;
}

type StatusFilter = 'all' | 'attention' | 'running' | 'quiet';
type SortMode = 'creation' | 'health' | 'name' | 'recent';
type GroupMode = 'none' | 'agent' | 'group';

/** Health sort weight - lower sorts first, so the rows that need a human come first. */
const HEALTH_RANK: Record<CuePipelineHealthStatus, number> = {
	invalid: 0,
	failing: 1,
	running: 2,
	idle: 3,
	disabled: 4,
	healthy: 5,
};

/** Stable empty set, so a row without an index entry doesn't get a new identity
 *  on every render. */
const EMPTY_NAMES: ReadonlySet<string> = new Set();

/**
 * Why an agent's section lists nothing. A section lists the pipelines the agent
 * OWNS, so an agent whose subscriptions sit in a pipeline another agent owns
 * still has an empty section. Only a count of zero says the file has nothing
 * active for it; the count leaves switched-off subscriptions out.
 */
function emptySectionText(
	status: Pick<CueSessionStatus, 'ownershipWarning' | 'subscriptionCount'>
): string {
	if (status.ownershipWarning) return 'Owns no pipeline: another agent owns this cue.yaml.';
	if (status.subscriptionCount > 0) {
		return 'Owns no pipeline: its subscriptions run in pipelines another agent owns.';
	}
	return 'Owns no pipeline: its cue.yaml has no active subscription for this agent.';
}

function healthColor(status: CuePipelineHealthStatus, theme: Theme): string {
	switch (status) {
		case 'running':
			return theme.colors.accent;
		case 'invalid':
			return theme.colors.warning;
		case 'failing':
			return theme.colors.error;
		case 'healthy':
			return theme.colors.success;
		default:
			return theme.colors.textDim;
	}
}

interface PipelineRow {
	pipeline: CuePipeline;
	health: CuePipelineHealth;
	description: ReturnType<typeof describePipeline>;
	/** Distinct subscription names the Run Now button fires. */
	triggerSubs: string[];
	/** Lowercased haystack for the search box. */
	haystack: string;
	/** Owner, owner's group, on/off state, and age; null when no member is on disk yet. */
	suspension: CuePipelineSuspension | null;
}

/** A run of rows under one agent or Left Bar group header. */
interface PipelineSection {
	key: string;
	label: string;
	rows: PipelineRow[];
}

/** Rows without an owner (or whose owner has no group) sort into this section, last. */
const UNFILED_SECTION_KEY = 'unfiled';

function groupRows(
	rows: PipelineRow[],
	mode: Exclude<GroupMode, 'none'>,
	groups: Group[],
	/** By agent only: agents to show a section for even with no row under them. */
	emptyAgents: ReadonlyArray<{ id: string; name: string }> = []
): PipelineSection[] {
	const groupLabel = new Map(
		groups.map((group) => [group.id, `${group.emoji ? `${group.emoji} ` : ''}${group.name}`])
	);
	const sections = new Map<string, PipelineSection>();
	for (const row of rows) {
		const s = row.suspension;
		const id = mode === 'agent' ? s?.ownerId : s?.groupId;
		const key = id ? `id:${id}` : UNFILED_SECTION_KEY;
		const label =
			mode === 'agent'
				? (s?.ownerName ?? 'No owning agent')
				: id
					? (groupLabel.get(id) ?? s?.groupName ?? id)
					: 'Ungrouped';
		const section = sections.get(key) ?? { key, label, rows: [] };
		section.rows.push(row);
		sections.set(key, section);
	}
	if (mode === 'agent') {
		for (const agent of emptyAgents) {
			const key = `id:${agent.id}`;
			if (!sections.has(key)) sections.set(key, { key, label: agent.name, rows: [] });
		}
	}
	return Array.from(sections.values()).sort((a, b) => {
		if (a.key === UNFILED_SECTION_KEY) return 1;
		if (b.key === UNFILED_SECTION_KEY) return -1;
		return compareNamesIgnoringEmojis(a.label, b.label);
	});
}

/** Toast wording for a suspend/resume of `names`. */
function suspendSubject(names: string[]): string {
	return names.length === 1 ? `"${names[0]}"` : `${names.length} pipelines`;
}

export function PipelineListTab({
	theme,
	pipelines,
	graphSessions,
	agents,
	groups,
	activeRuns,
	activityLog,
	loading,
	error,
	onRetry,
	onViewInGraph,
	onTriggerSubscription,
	onPipelinesChanged,
	cueAgents,
	queueStatus,
	focusAgent,
	onEditYaml,
	onRemoveCue,
	onViewAgentInGraph,
}: PipelineListTabProps) {
	const [query, setQuery] = useState('');
	const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
	const [sortMode, setSortMode] = useState<SortMode>('creation');
	// Opened for one agent: start grouped by agent, so its section is there to land on.
	const [groupMode, setGroupMode] = useState<GroupMode>(() => (focusAgent ? 'agent' : 'none'));

	// A focus request lands on the agent's section: grouped by agent, with no
	// search or filter that could hide it. Keyed on the request object, which is
	// new on every request, so asking twice for one agent still works.
	useEffect(() => {
		if (!focusAgent) return;
		setGroupMode('agent');
		setStatusFilter('all');
		setQuery('');
	}, [focusAgent]);
	// Pipelines with a suspend/resume write in flight, so their buttons cannot
	// be clicked twice while the first write is still landing.
	const [pendingNames, setPendingNames] = useState<ReadonlySet<string>>(() => new Set());
	// Which rows are expanded. A Set of ids (not a single id) because comparing
	// two pipelines side by side is the common reason to expand at all.
	const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());

	// At most one row is being renamed at a time - a rename is a short,
	// committed interaction, unlike expansion which is a comparison aid.
	const [renamingId, setRenamingId] = useState<string | null>(null);

	const toggleExpanded = useCallback((pipelineId: string) => {
		setExpandedIds((prev) => {
			const next = new Set(prev);
			if (!next.delete(pipelineId)) next.add(pipelineId);
			return next;
		});
	}, []);

	const cancelRename = useCallback(() => setRenamingId(null), []);

	// While a rename is open it owns Escape: the key cancels the rename rather
	// than closing the whole Cue modal. The layer stack handles Escape on a
	// capture-phase window listener, so a keydown handler on the input could
	// never win - this has to be a real layer that outranks CUE_MODAL. Same
	// mechanism the Scheduled Tasks filter box uses.
	useModalLayer(MODAL_PRIORITIES.CUE_PIPELINE_RENAME, undefined, cancelRename, {
		enabled: renamingId !== null,
		// An inline field, not an overlay: it must not dim the modal, trap focus,
		// or block the rest of the list from being clicked.
		focusTrap: 'none',
		blocksLowerLayers: false,
		capturesFocus: false,
	});

	const commitRename = useCallback(
		async (oldName: string, newName: string) => {
			// Close the editor first: the rename round-trips to disk and then to a
			// graph-data refetch, and leaving a live input over a row that is about
			// to be replaced makes the field appear to hang.
			setRenamingId(null);
			try {
				const result = await cueService.renamePipeline(oldName, newName);
				if (!result.renamed) {
					notifyToast({
						type: 'error',
						title: `Could not rename "${oldName}"`,
						message: result.reason ?? 'The pipeline was not changed.',
					});
					return;
				}
				// Warnings mean the YAML rename DID land but something adjacent did
				// not (a root that could not be read, lost node positions). Report
				// them without calling the rename a failure.
				if (result.warnings.length > 0) {
					notifyToast({
						type: 'warning',
						title: `Renamed to "${newName}" with warnings`,
						message: result.warnings.join('; '),
					});
				} else {
					notifyToast({
						type: 'success',
						title: `Renamed to "${newName}"`,
						message: `Updated ${result.subscriptionsUpdated} subscription${
							result.subscriptionsUpdated === 1 ? '' : 's'
						} across ${result.filesWritten.length} file${
							result.filesWritten.length === 1 ? '' : 's'
						}.`,
					});
				}
				onPipelinesChanged();
			} catch (err) {
				notifyToast({
					type: 'error',
					title: `Could not rename "${oldName}"`,
					message: err instanceof Error ? err.message : 'The pipeline was not changed.',
				});
			}
		},
		[onPipelinesChanged]
	);

	const setPipelinesEnabled = useCallback(
		async (names: string[], enabled: boolean) => {
			if (names.length === 0) return;
			const verb = enabled ? 'Resumed' : 'Suspended';
			const subject = suspendSubject(names);
			setPendingNames((prev) => new Set([...prev, ...names]));
			try {
				const result = await cueService.setPipelinesEnabled(names, enabled);
				if (result.warnings.length > 0) {
					notifyToast({
						type: 'warning',
						title: `${verb} ${subject} with warnings`,
						message: result.warnings.join('; '),
					});
				} else if (result.subscriptionsUpdated === 0) {
					notifyToast({
						type: 'info',
						title: `${subject} already ${enabled ? 'running' : 'suspended'}`,
						message: 'Nothing on disk needed to change.',
					});
				} else {
					notifyToast({
						type: 'success',
						title: `${verb} ${subject}`,
						message: `Switched ${enabled ? 'on' : 'off'} ${result.subscriptionsUpdated} subscription${
							result.subscriptionsUpdated === 1 ? '' : 's'
						} in ${result.rootsWritten.length} cue.yaml file${
							result.rootsWritten.length === 1 ? '' : 's'
						}.`,
					});
				}
				onPipelinesChanged();
			} catch (err) {
				notifyToast({
					type: 'error',
					title: `Could not ${enabled ? 'resume' : 'suspend'} ${subject}`,
					message: err instanceof Error ? err.message : 'No pipeline was changed.',
				});
			} finally {
				setPendingNames((prev) => {
					const next = new Set(prev);
					for (const name of names) next.delete(name);
					return next;
				});
			}
		},
		[onPipelinesChanged]
	);

	// Per-pipeline set of every OTHER pipeline's name, lowercased, so the rename
	// editor can reject a duplicate before it reaches disk. Built once for the
	// whole list rather than per keystroke - the set only changes when the
	// pipelines do. Excluding the row's own name is what lets a user re-type the
	// name they already have (or change only its casing) without a false clash.
	const nameIndex = useMemo(() => {
		const map = new Map<string, ReadonlySet<string>>();
		for (const pipeline of pipelines) {
			map.set(
				pipeline.id,
				new Set(
					pipelines.filter((p) => p.id !== pipeline.id).map((p) => p.name.trim().toLowerCase())
				)
			);
		}
		return map;
	}, [pipelines]);

	// On-disk enabled flag per subscription. A pipeline whose every trigger is
	// switched off in cue.yaml is reported as disabled rather than idle - "it
	// never runs" and "it is turned off" are different problems.
	const subscriptionEnabled = useMemo(() => {
		const map = new Map<string, boolean>();
		for (const gs of graphSessions) {
			for (const sub of gs.subscriptions) {
				map.set(sub.name, sub.enabled);
			}
		}
		return map;
	}, [graphSessions]);

	// Owner, owner's group, and on/off state per pipeline name - the same
	// summary `maestro-cli cue pipelines` prints.
	const suspensionByName = useMemo(
		() =>
			new Map(
				summarizePipelineSuspension(graphSessions, agents, groups).map((entry) => [
					entry.name,
					entry,
				])
			),
		[graphSessions, agents, groups]
	);

	const rows = useMemo<PipelineRow[]>(() => {
		return pipelines.map((pipeline) => {
			// Validate one pipeline at a time so each row owns exactly its own
			// errors - validatePipelines returns a flat list across all inputs.
			const configErrors = validatePipelines([pipeline]).map((e) =>
				stripPipelinePrefix(e, pipeline.name)
			);
			const description = describePipeline(pipeline);
			const triggerSubs = Array.from(
				new Set(
					description.triggers
						.map((t) => t.subscriptionName)
						.filter((name): name is string => !!name)
				)
			);
			const known = triggerSubs.filter((name) => subscriptionEnabled.has(name));
			const disabled = known.length > 0 && known.every((name) => !subscriptionEnabled.get(name));
			const health = derivePipelineHealth(pipeline, {
				activeRuns,
				activityLog,
				configErrors,
				disabled,
			});
			// Prompt text is part of the haystack: in a fan-out pipeline the agent
			// names are all identical, so the prompt is the only searchable thing
			// that tells one step from another. Only the STEP prompts are added -
			// every trigger prompt rides an edge into some step, so including both
			// would just index the same text twice.
			const haystack = [
				pipeline.name,
				description.flow,
				health.label,
				...description.triggers.map((t) => `${t.label} ${t.summary}`),
				...description.steps.map((s) => `${s.label} ${s.detail} ${s.prompts.prompts.join(' ')}`),
			]
				.join(' ')
				.toLowerCase();
			const suspension = suspensionByName.get(pipeline.name) ?? null;
			return { pipeline, health, description, triggerSubs, haystack, suspension };
		});
	}, [pipelines, subscriptionEnabled, suspensionByName, activeRuns, activityLog]);

	const visibleRows = useMemo(() => {
		const needle = query.trim().toLowerCase();
		const filtered = rows.filter((row) => {
			if (needle && !row.haystack.includes(needle)) return false;
			switch (statusFilter) {
				case 'attention':
					return row.health.status === 'invalid' || row.health.status === 'failing';
				case 'running':
					return row.health.status === 'running';
				case 'quiet':
					return row.health.status === 'idle' || row.health.status === 'disabled';
				default:
					return true;
			}
		});
		const byName = (a: PipelineRow, b: PipelineRow) =>
			compareNamesIgnoringEmojis(a.pipeline.name, b.pipeline.name);
		return [...filtered].sort((a, b) => {
			if (sortMode === 'name') return byName(a, b);
			if (sortMode === 'creation') {
				const age = ({ pipeline, suspension }: PipelineRow) => ({
					name: pipeline.name,
					firstSeenAt: suspension?.firstSeenAt ?? null,
				});
				return compareNewestPipelineFirst(age(a), age(b));
			}
			if (sortMode === 'recent') {
				// Never-run pipelines sink to the bottom rather than sorting as
				// "epoch", which would put them above everything that has run.
				const at = a.health.lastRun ? new Date(a.health.lastRun.endedAt).getTime() : -Infinity;
				const bt = b.health.lastRun ? new Date(b.health.lastRun.endedAt).getTime() : -Infinity;
				return bt - at || byName(a, b);
			}
			return HEALTH_RANK[a.health.status] - HEALTH_RANK[b.health.status] || byName(a, b);
		});
	}, [rows, query, statusFilter, sortMode]);

	// Agents with no pipeline under them only appear in the unfiltered view:
	// with a search or filter on, an empty section matches nothing.
	const unfiltered = query.trim() === '' && statusFilter === 'all';
	const sections = useMemo<PipelineSection[] | null>(() => {
		if (groupMode === 'none') return null;
		const emptyAgents = unfiltered
			? cueAgents.map((a) => ({ id: a.sessionId, name: a.sessionName }))
			: [];
		return groupRows(visibleRows, groupMode, groups, emptyAgents);
	}, [visibleRows, groupMode, groups, unfiltered, cueAgents]);

	const agentInfoFor = (sectionKey: string): AgentSectionInfo | undefined => {
		if (groupMode !== 'agent' || !sectionKey.startsWith('id:')) return undefined;
		const sessionId = sectionKey.slice(3);
		const status = cueAgents.find((a) => a.sessionId === sessionId);
		if (!status) return undefined;
		return {
			status,
			queued: queueStatus[sessionId] ?? 0,
			runNow: agentRunNowPlan(
				graphSessions.find((gs) => gs.sessionId === sessionId),
				status.enabled
			),
			focused: focusAgent?.sessionId === sessionId,
		};
	};

	// Bring the focused agent's section into view. `nearest` (inside the hook)
	// so a section already on screen does not jump; keyed on the request object
	// so asking for the same agent again re-scrolls after the user moved away.
	const focusedSectionIndex =
		groupMode === 'agent' && focusAgent && sections
			? sections.findIndex((s) => s.key === `id:${focusAgent.sessionId}`)
			: -1;
	// Off while the loading view stands in for the list: the sections have no
	// elements yet, and once they render nothing else would change to re-run it.
	const showingLoadingView = loading && pipelines.length === 0;
	const sectionRefs = useScrollIntoView<HTMLElement>(
		focusedSectionIndex >= 0 && !showingLoadingView,
		focusedSectionIndex,
		sections?.length ?? 0,
		'auto',
		focusAgent
	);

	const renderRow = (row: PipelineRow) => (
		<PipelineListRow
			key={row.pipeline.id}
			row={row}
			theme={theme}
			expanded={expandedIds.has(row.pipeline.id)}
			renaming={renamingId === row.pipeline.id}
			suspendPending={pendingNames.has(row.pipeline.name)}
			takenNames={nameIndex.get(row.pipeline.id) ?? EMPTY_NAMES}
			onToggleExpanded={toggleExpanded}
			onStartRename={setRenamingId}
			onCancelRename={cancelRename}
			onCommitRename={commitRename}
			onSetEnabled={setPipelinesEnabled}
			onViewInGraph={onViewInGraph}
			onTriggerSubscription={onTriggerSubscription}
		/>
	);

	if (showingLoadingView) {
		return (
			<div className="flex-1 text-center py-12 text-sm" style={{ color: theme.colors.textDim }}>
				Loading pipelines...
			</div>
		);
	}

	return (
		<div className="flex-1 min-h-0 flex flex-col px-5 py-4">
			{error && <CueErrorBanner theme={theme} message={error} onRetry={onRetry} className="mb-3" />}

			{/* Toolbar */}
			<div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
				<h3
					className="text-xs font-bold uppercase tracking-wider"
					style={{ color: theme.colors.textDim }}
				>
					Pipelines
					{pipelines.length > 0 && (
						<span
							className="ml-2 font-normal normal-case tracking-normal"
							style={{ color: theme.colors.textDim, opacity: 0.7 }}
						>
							{visibleRows.length === pipelines.length
								? `${pipelines.length}`
								: `${visibleRows.length} of ${pipelines.length}`}
						</span>
					)}
				</h3>
				<div className="flex items-center gap-2 flex-wrap">
					<div
						className="flex items-center gap-1.5 px-2 py-1 rounded"
						style={{ backgroundColor: theme.colors.bgActivity, minWidth: 200 }}
					>
						<Search className="w-3 h-3 flex-shrink-0" style={{ color: theme.colors.textDim }} />
						<input
							type="text"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							placeholder="Search pipelines..."
							className="flex-1 min-w-0 bg-transparent outline-none text-xs"
							style={{ color: theme.colors.textMain }}
							disabled={pipelines.length === 0}
						/>
						{query && (
							<button
								onClick={() => setQuery('')}
								className="flex-shrink-0 opacity-60 hover:opacity-100"
								style={{ color: theme.colors.textDim }}
								aria-label="Clear search"
							>
								<X className="w-3 h-3" />
							</button>
						)}
					</div>
					<SegmentedControl
						value={statusFilter}
						onChange={setStatusFilter}
						options={[
							{ value: 'all', label: 'All' },
							{
								value: 'attention',
								label: 'Attention',
								title: 'Broken config or a failing last run',
							},
							{ value: 'running', label: 'Running' },
							{
								value: 'quiet',
								label: 'Quiet',
								title: 'Disabled, or nothing in the recent window',
							},
						]}
						theme={theme}
						ariaLabel="Filter pipelines by health"
						testId="pipeline-list-filter"
					/>
					<SegmentedControl
						value={sortMode}
						onChange={setSortMode}
						options={[
							{ value: 'creation', label: 'Creation', title: 'Most recently created first' },
							{ value: 'health', label: 'Health', title: 'Worst first' },
							{ value: 'name', label: 'Name' },
							{ value: 'recent', label: 'Last run' },
						]}
						theme={theme}
						ariaLabel="Sort pipelines"
						testId="pipeline-list-sort"
					/>
					<SegmentedControl
						value={groupMode}
						onChange={setGroupMode}
						options={[
							{ value: 'none', label: 'Flat' },
							{
								value: 'agent',
								label: 'By agent',
								title: 'Group under the agent that owns each pipeline',
							},
							{
								value: 'group',
								label: 'By group',
								title: "Group under the owning agent's Left Bar group",
							},
						]}
						theme={theme}
						ariaLabel="Group pipelines"
						testId="pipeline-list-group"
					/>
				</div>
			</div>

			{/* Body */}
			<div className="flex-1 min-h-0 overflow-y-auto space-y-2 select-text">
				{pipelines.length === 0 && !sections?.length ? (
					<div className="text-sm py-8 text-center" style={{ color: theme.colors.textDim }}>
						No pipelines yet. Build one on the Pipeline Graph tab.
					</div>
				) : visibleRows.length === 0 && !sections?.length ? (
					<div className="text-xs py-8 text-center" style={{ color: theme.colors.textDim }}>
						No pipelines match the current search and filter.
					</div>
				) : sections ? (
					sections.map((section, index) => (
						<PipelineSectionBlock
							key={section.key}
							section={section}
							theme={theme}
							pendingNames={pendingNames}
							onSetEnabled={setPipelinesEnabled}
							agent={agentInfoFor(section.key)}
							sectionRef={(el) => {
								sectionRefs.current[index] = el;
							}}
							onTriggerSubscription={onTriggerSubscription}
							onEditYaml={onEditYaml}
							onRemoveCue={onRemoveCue}
							onViewAgentInGraph={onViewAgentInGraph}
						>
							{section.rows.map(renderRow)}
						</PipelineSectionBlock>
					))
				) : (
					visibleRows.map(renderRow)
				)}
			</div>
		</div>
	);
}

/**
 * Inline rename field. Its own component so the draft text lives here and dies
 * with the editor - keeping it in the parent means every keystroke re-renders
 * (and re-derives the health of) every pipeline in the list.
 *
 * Enter commits, Escape cancels, blur commits. Duplicate and empty names are
 * rejected before the IPC call rather than after: the backend would refuse
 * anyway, and catching it here keeps the field open with the bad text still in
 * it instead of bouncing the user back to a row that silently did not change.
 */
function PipelineNameEditor({
	theme,
	initialName,
	takenNames,
	onCommit,
	onCancel,
}: {
	theme: Theme;
	initialName: string;
	/** Every OTHER pipeline's name, lowercased. */
	takenNames: ReadonlySet<string>;
	onCommit: (name: string) => void;
	onCancel: () => void;
}) {
	const [draft, setDraft] = useState(initialName);
	const trimmed = draft.trim();
	const error =
		trimmed.length === 0
			? 'A pipeline needs a name'
			: takenNames.has(trimmed.toLowerCase()) && trimmed !== initialName
				? 'Another pipeline already has that name'
				: null;

	// Set the instant this editor is being torn down, so a blur fired on the way
	// out cannot commit. Escape cancels from the LAYER STACK, which unmounts this
	// component while its input still holds focus, and a blur-commit racing that
	// teardown would save the very rename Escape was pressed to abandon.
	//
	// Defensive: React does not fire `onBlur` for an element removed while
	// focused, so no test drives this branch (one that tried passed with the
	// guard deleted, which is worse than no test). Kept because it is one
	// comparison and the failure it prevents is silent and destructive.
	const closingRef = useRef(false);

	const cancel = () => {
		closingRef.current = true;
		onCancel();
	};

	const commit = () => {
		if (closingRef.current) return;
		// An unchanged name is a no-op, not an error - it is what pressing Enter
		// without typing should do.
		if (trimmed === initialName) return cancel();
		if (error) return;
		closingRef.current = true;
		onCommit(trimmed);
	};

	return (
		<span className="flex items-center gap-1.5 min-w-0 flex-1" onClick={(e) => e.stopPropagation()}>
			<input
				autoFocus
				value={draft}
				onChange={(e) => setDraft(e.target.value)}
				onKeyDown={(e) => {
					// Stop every key here: the row is a button, so Space and Enter
					// would otherwise toggle it while the user is typing.
					//
					// Escape is NOT handled here on purpose. The layer stack claims it
					// on a capture-phase window listener, so this handler never sees
					// it; the cancel comes from the CUE_PIPELINE_RENAME layer that
					// PipelineListTab registers while a rename is open. A local
					// Escape branch here would be dead code that reads as the source
					// of the behavior.
					e.stopPropagation();
					if (e.key === 'Enter') {
						e.preventDefault();
						commit();
					}
				}}
				// Blur-commits rather than blur-cancels: clicking away from a field
				// you have just typed into reads as "keep it", and Escape is right
				// there for the other intent.
				onBlur={commit}
				className="text-sm font-semibold bg-transparent outline-none rounded px-1 py-0.5 min-w-0 flex-1"
				style={{
					color: theme.colors.textMain,
					border: `1px solid ${error ? theme.colors.error : theme.colors.accent}`,
				}}
				aria-label="Pipeline name"
				aria-invalid={error ? true : undefined}
				data-testid="pipeline-rename-input"
			/>
			{error && (
				<span className="text-2xs flex-shrink-0" style={{ color: theme.colors.error }}>
					{error}
				</span>
			)}
		</span>
	);
}

/**
 * One agent or Left Bar group, with Suspend all / Resume all for the rows
 * shown under it. "Shown" is deliberate: with a search or a filter active the
 * buttons act on what the user can see, never on rows hidden from them.
 */
function PipelineSectionBlock({
	section,
	theme,
	pendingNames,
	onSetEnabled,
	agent,
	sectionRef,
	onTriggerSubscription,
	onEditYaml,
	onRemoveCue,
	onViewAgentInGraph,
	children,
}: {
	section: PipelineSection;
	theme: Theme;
	pendingNames: ReadonlySet<string>;
	onSetEnabled: (names: string[], enabled: boolean) => void;
	/** Set on a By agent section whose agent has a cue.yaml. */
	agent?: AgentSectionInfo;
	sectionRef?: React.Ref<HTMLElement>;
	onTriggerSubscription: (subscriptionName: string) => void;
	onEditYaml: (agent: CueSessionStatus) => void;
	onRemoveCue: (agent: CueSessionStatus) => void;
	onViewAgentInGraph: (agent: CueSessionStatus) => void;
	children: React.ReactNode;
}) {
	const focused = agent?.focused ?? false;

	// Only pipelines with members on disk can be switched; an unsaved one has
	// nothing to flip.
	const toSuspend: string[] = [];
	const toResume: string[] = [];
	let busy = false;
	for (const row of section.rows) {
		if (!row.suspension) continue;
		if (row.suspension.state !== 'suspended') toSuspend.push(row.pipeline.name);
		if (row.suspension.state !== 'active') toResume.push(row.pipeline.name);
		if (pendingNames.has(row.pipeline.name)) busy = true;
	}
	const count = section.rows.length;
	const plural = (n: number) => `${n} pipeline${n === 1 ? '' : 's'}`;
	const actionClass =
		'flex items-center gap-1 whitespace-nowrap shrink-0 px-2 py-0.5 rounded text-xs hover:opacity-80 transition-opacity disabled:opacity-40 disabled:cursor-default';

	return (
		<section
			ref={sectionRef}
			className="space-y-2 rounded-md"
			style={
				focused
					? {
							backgroundColor: `${theme.colors.accent}1a`,
							boxShadow: `0 0 0 6px ${theme.colors.accent}1a`,
						}
					: undefined
			}
			data-testid={`pipeline-section-${section.key}`}
			data-focused={focused || undefined}
		>
			<div className="flex items-center gap-2 pt-1 flex-wrap">
				{agent?.status.ownershipWarning && (
					<span
						role="img"
						tabIndex={0}
						title={agent.status.ownershipWarning}
						aria-label={agent.status.ownershipWarning}
						className="inline-flex focus:outline-none focus-visible:ring-1 focus-visible:ring-current rounded"
						data-testid="pipeline-section-ownership-warning"
					>
						<AlertTriangle
							className="w-3.5 h-3.5 flex-shrink-0"
							style={{ color: theme.colors.error }}
							aria-hidden="true"
						/>
					</span>
				)}
				<h4
					className="text-xs font-bold uppercase tracking-wider truncate"
					style={{ color: theme.colors.textMain }}
					title={section.label}
				>
					{section.label}
				</h4>
				<span className="text-xs flex-shrink-0" style={{ color: theme.colors.textDim }}>
					{plural(count)}
				</span>
				{agent && <AgentStateBadge agent={agent} theme={theme} />}
				<span className="flex-1" />
				{toResume.length > 0 && (
					<button
						onClick={() => onSetEnabled(toResume, true)}
						disabled={busy}
						className={actionClass}
						style={{ color: theme.colors.success }}
						title={`Switch every subscription of ${plural(toResume.length)} back on`}
					>
						<PlayCircle className="w-3 h-3" />
						Resume all
					</button>
				)}
				{toSuspend.length > 0 && (
					<button
						onClick={() => onSetEnabled(toSuspend, false)}
						disabled={busy}
						className={actionClass}
						style={{ color: theme.colors.warning }}
						title={`Switch off every subscription of ${plural(toSuspend.length)}`}
					>
						<PauseCircle className="w-3 h-3" />
						Suspend all
					</button>
				)}
				{agent && (
					<AgentActions
						agent={agent}
						theme={theme}
						className={actionClass}
						onTriggerSubscription={onTriggerSubscription}
						onEditYaml={onEditYaml}
						onRemoveCue={onRemoveCue}
						onViewAgentInGraph={onViewAgentInGraph}
					/>
				)}
			</div>
			{count === 0 && agent && (
				<div className="text-xs pl-1 pb-1" style={{ color: theme.colors.textDim }}>
					{emptySectionText(agent.status)}
				</div>
			)}
			{children}
		</section>
	);
}

/** "Active", "Failing: name (3x)", "Paused" or "No Config", plus the queue depth. */
function AgentStateBadge({ agent, theme }: { agent: AgentSectionInfo; theme: Theme }) {
	const state = agentCueState(agent.status);
	const failing = state === 'failing' ? (agent.status.failingSubscriptions ?? []) : [];
	return (
		<span
			className="flex items-center gap-1.5 text-xs min-w-0"
			data-testid="pipeline-section-agent-state"
			title={
				failing.length > 0
					? failing
							.map((f) => `${f.subscriptionName}: ${f.consecutiveFailures} failed in a row`)
							.join('\n')
					: undefined
			}
		>
			<StatusDot status={state} theme={theme} />
			<span
				className="truncate"
				style={{ color: state === 'failing' ? theme.colors.error : theme.colors.textDim }}
			>
				{state === 'failing'
					? `Failing: ${failing.map((f) => `${f.subscriptionName} (${f.consecutiveFailures}x)`).join(', ')}`
					: AGENT_CUE_STATE_LABELS[state]}
			</span>
			{agent.queued > 0 && (
				<span className="flex-shrink-0" style={{ color: theme.colors.textDim }}>
					· {agent.queued} queued
				</span>
			)}
		</span>
	);
}

/** Run Now for the whole agent, Edit YAML, the agent-scoped graph, and Remove cue.yaml. */
function AgentActions({
	agent,
	theme,
	className,
	onTriggerSubscription,
	onEditYaml,
	onRemoveCue,
	onViewAgentInGraph,
}: {
	agent: AgentSectionInfo;
	theme: Theme;
	className: string;
	onTriggerSubscription: (subscriptionName: string) => void;
	onEditYaml: (agent: CueSessionStatus) => void;
	onRemoveCue: (agent: CueSessionStatus) => void;
	onViewAgentInGraph: (agent: CueSessionStatus) => void;
}) {
	const { status, runNow } = agent;
	return (
		<>
			{runNow && (
				<button
					onClick={() => runNow.subscriptionNames.forEach((name) => onTriggerSubscription(name))}
					className={className}
					style={{ color: theme.colors.success }}
					title={runNow.tooltip}
					data-testid="pipeline-section-run-now"
				>
					<Play className="w-3 h-3" />
					Run Now
				</button>
			)}
			<button
				onClick={() => onEditYaml(status)}
				className={className}
				style={{ color: theme.colors.textDim }}
				title="Edit cue.yaml"
				data-testid="pipeline-section-edit-yaml"
			>
				<FileCode className="w-3 h-3" />
				Edit YAML
			</button>
			<button
				onClick={() => onViewAgentInGraph(status)}
				className={className}
				style={{ color: theme.colors.textDim }}
				title="Open this agent's pipelines on the Pipeline Graph tab"
				data-testid="pipeline-section-graph"
			>
				<GitFork className="w-3 h-3" />
				Graph
			</button>
			<button
				onClick={() => onRemoveCue(status)}
				className={className}
				style={{ color: theme.colors.error }}
				title="Remove cue.yaml"
				aria-label="Remove cue.yaml"
				data-testid="pipeline-section-remove-cue"
			>
				<Trash2 className="w-3 h-3" />
			</button>
		</>
	);
}

function PipelineListRow({
	row,
	theme,
	expanded,
	renaming,
	suspendPending,
	takenNames,
	onToggleExpanded,
	onStartRename,
	onCancelRename,
	onCommitRename,
	onSetEnabled,
	onViewInGraph,
	onTriggerSubscription,
}: {
	row: PipelineRow;
	theme: Theme;
	expanded: boolean;
	renaming: boolean;
	suspendPending: boolean;
	takenNames: ReadonlySet<string>;
	onToggleExpanded: (pipelineId: string) => void;
	onStartRename: (pipelineId: string) => void;
	onCancelRename: () => void;
	onCommitRename: (oldName: string, newName: string) => void;
	onSetEnabled: (names: string[], enabled: boolean) => void;
	onViewInGraph: (pipelineId: string) => void;
	onTriggerSubscription: (subscriptionName: string) => void;
}) {
	const { pipeline, health, description, triggerSubs, suspension } = row;
	// Resume when every member is off; Suspend otherwise (a partly-off pipeline
	// is still running, so the useful action is to finish switching it off).
	const resumable = suspension?.state === 'suspended';
	const badgeColor = healthColor(health.status, theme);
	// "Run now" at the row level only when there is exactly ONE subscription to
	// fire. With several triggers the button is ambiguous (which event is being
	// simulated? they can carry entirely different prompts) and dangerous - a
	// 39-trigger pipeline would dispatch 39 agent runs on one click. Multi-
	// trigger pipelines get a per-trigger Run in the expanded panel instead.
	const singleRunSub = triggerSubs.length === 1 ? triggerSubs[0] : null;

	return (
		<div
			className="rounded-md"
			style={{
				backgroundColor: theme.colors.bgActivity,
				border: `1px solid ${health.status === 'invalid' || health.status === 'failing' ? `${badgeColor}55` : theme.colors.border}`,
			}}
			data-testid={`pipeline-list-row-${pipeline.id}`}
		>
			{/* Summary. The whole block is the expand target, so the click area
			    matches what the user reads rather than a 12px chevron. */}
			<div
				role="button"
				tabIndex={0}
				aria-expanded={expanded}
				aria-label={`${pipeline.name} details`}
				onClick={() => onToggleExpanded(pipeline.id)}
				onKeyDown={(e) => {
					if (e.key !== 'Enter' && e.key !== ' ') return;
					e.preventDefault();
					onToggleExpanded(pipeline.id);
				}}
				className="px-3 py-2.5 cursor-pointer outline-none focus-visible:ring-1"
				style={{ ...({ '--tw-ring-color': theme.colors.accent } as React.CSSProperties) }}
			>
				{/* Heading: name, health badge, actions. On a phone the actions drop to
				    their own row; on one line they left the name no width at all. */}
				<div className="flex items-center gap-2 phone:flex-wrap">
					{expanded ? (
						<ChevronDown
							className="w-3.5 h-3.5 flex-shrink-0"
							style={{ color: theme.colors.textDim }}
						/>
					) : (
						<ChevronRight
							className="w-3.5 h-3.5 flex-shrink-0"
							style={{ color: theme.colors.textDim }}
						/>
					)}
					<PipelineDot color={pipeline.color} name={pipeline.name} />
					{renaming ? (
						<PipelineNameEditor
							theme={theme}
							initialName={pipeline.name}
							takenNames={takenNames}
							onCancel={onCancelRename}
							onCommit={(name) => onCommitRename(pipeline.name, name)}
						/>
					) : (
						<>
							<span
								className="text-sm font-semibold truncate phone:flex-1"
								style={{ color: theme.colors.textMain }}
								title={pipeline.name}
							>
								{pipeline.name}
							</span>
							<button
								onClick={(e) => {
									e.stopPropagation();
									onStartRename(pipeline.id);
								}}
								className="p-0.5 rounded hover:opacity-100 opacity-50 transition-opacity flex-shrink-0"
								style={{ color: theme.colors.textDim }}
								title={`Rename "${pipeline.name}"`}
								aria-label={`Rename ${pipeline.name}`}
							>
								<Pencil className="w-3 h-3" />
							</button>
						</>
					)}
					<span
						className="px-1.5 py-0.5 rounded text-2xs font-bold uppercase tracking-wide flex-shrink-0"
						style={{ backgroundColor: `${badgeColor}20`, color: badgeColor }}
					>
						{health.label}
					</span>
					<span className="flex-1 phone:hidden" />
					<div className="flex items-center gap-2 shrink-0 phone:basis-full phone:justify-end">
						{suspension && (
							<button
								onClick={(e) => {
									e.stopPropagation();
									onSetEnabled([pipeline.name], resumable);
								}}
								disabled={suspendPending}
								className="flex items-center gap-1 px-2 py-1 rounded text-xs whitespace-nowrap hover:opacity-80 transition-opacity disabled:opacity-40 disabled:cursor-default"
								style={{ color: resumable ? theme.colors.success : theme.colors.textDim }}
								title={
									resumable
										? `Switch every subscription of "${pipeline.name}" back on`
										: suspension.state === 'partial'
											? `Switch off the ${suspension.enabledCount} of ${suspension.subscriptionCount} subscriptions still on`
											: `Switch off every subscription of "${pipeline.name}" without deleting it`
								}
							>
								{resumable ? (
									<PlayCircle className="w-3 h-3" />
								) : (
									<PauseCircle className="w-3 h-3" />
								)}
								{resumable ? 'Resume' : 'Suspend'}
							</button>
						)}
						{singleRunSub && (
							<button
								onClick={(e) => {
									e.stopPropagation();
									onTriggerSubscription(singleRunSub);
								}}
								className="flex items-center gap-1 px-2 py-1 rounded text-xs whitespace-nowrap hover:opacity-80 transition-opacity"
								style={{ color: theme.colors.textDim }}
								title={`Run "${singleRunSub}" now`}
							>
								<Play className="w-3 h-3" />
								Run now
							</button>
						)}
						<button
							onClick={(e) => {
								e.stopPropagation();
								onViewInGraph(pipeline.id);
							}}
							className="flex items-center gap-1 px-2 py-1 rounded text-xs whitespace-nowrap hover:opacity-80 transition-opacity"
							style={{ color: theme.colors.textDim }}
							title="Open this pipeline on the Pipeline Graph tab"
						>
							<GitFork className="w-3 h-3" />
							Graph
						</button>
					</div>
				</div>

				{/* What it does, at a glance */}
				<div
					className="text-xs mt-1.5 break-words"
					style={{ color: theme.colors.textMain, opacity: 0.85 }}
				>
					{description.headline}
				</div>

				{/* How it is doing */}
				<div
					className="text-xs-plus mt-1 flex items-center gap-1.5 flex-wrap"
					style={{ color: theme.colors.textDim }}
				>
					<span style={{ color: badgeColor }}>{health.detail}</span>
					{health.lastRun && (
						<>
							<span>·</span>
							<span title={new Date(health.lastRun.endedAt).toLocaleString()}>
								Last run {formatRelativeTime(health.lastRun.endedAt)} in{' '}
								{formatDuration(health.lastRun.durationMs)}
							</span>
						</>
					)}
					{health.recentRunCount > 0 && (
						<>
							<span>·</span>
							<span>
								{health.recentRunCount} recent run{health.recentRunCount === 1 ? '' : 's'}
								{health.recentFailureCount > 0 ? `, ${health.recentFailureCount} failed` : ''}
							</span>
						</>
					)}
					<span>·</span>
					<span>
						{description.steps.length} step{description.steps.length === 1 ? '' : 's'}
					</span>
				</div>

				{/* Config problems, verbatim. Shown collapsed too - a broken
				    pipeline should not need a click to admit it. */}
				{health.issues.length > 0 && (
					<ul className="mt-1.5 space-y-0.5">
						{health.issues.map((issue, i) => (
							<li
								key={i}
								className="text-xs-plus flex items-start gap-1.5"
								style={{ color: theme.colors.warning }}
							>
								<AlertTriangle className="w-3 h-3 flex-shrink-0 mt-[1px]" />
								<span className="break-words">{issue}</span>
							</li>
						))}
					</ul>
				)}
			</div>

			{expanded && (
				<div
					className="px-3 pb-3 pt-1 grid gap-4 sm:grid-cols-2"
					style={{ borderTop: `1px solid ${theme.colors.border}` }}
					data-testid={`pipeline-list-detail-${pipeline.id}`}
				>
					<DetailColumn
						title={`Triggers (${description.triggers.length})`}
						theme={theme}
						empty="No triggers configured"
					>
						{description.triggers.map((t, i) => (
							<li key={i} className="flex items-baseline gap-1.5">
								<Zap
									className="w-3 h-3 flex-shrink-0 translate-y-[1px]"
									style={{ color: theme.colors.accent }}
								/>
								{/* min-w-0 is load-bearing: without it this flex child
								    refuses to shrink below its content and the clipped
								    prompt line stretches the row instead of ellipsising. */}
								<span
									className="flex-1 min-w-0 break-words"
									style={{ color: theme.colors.textMain }}
								>
									{t.label}
									{t.summary && <span style={{ color: theme.colors.textDim }}> · {t.summary}</span>}
									{t.subscriptionName && (
										<span
											className="block text-2xs font-mono break-all"
											style={{ color: theme.colors.textDim, opacity: 0.7 }}
										>
											{t.subscriptionName}
										</span>
									)}
									{/* No prompt line here on purpose. A trigger's outgoing edge
									    and its target's incoming edge are the SAME edge, so
									    rendering it in both columns prints every prompt twice.
									    It belongs on the step - that is the row it disambiguates,
									    and a fan-out trigger has one prompt per target rather
									    than one of its own. `t.prompts` stays on the summary for
									    callers that describe a trigger on its own. */}
								</span>
								{/* Per-trigger Run replaces the row-level button on
								    multi-trigger pipelines - each trigger is its own
								    subscription with its own prompt. */}
								{!singleRunSub && t.subscriptionName && (
									<button
										onClick={() => onTriggerSubscription(t.subscriptionName!)}
										className="flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs hover:opacity-80 transition-opacity flex-shrink-0"
										style={{ color: theme.colors.textDim }}
										title={`Run "${t.subscriptionName}" now`}
									>
										<Play className="w-2.5 h-2.5" />
										Run
									</button>
								)}
							</li>
						))}
					</DetailColumn>

					<DetailColumn
						title={`Steps (${description.steps.length})`}
						theme={theme}
						empty="No agents or commands"
					>
						{description.steps.map((s, i) => {
							const Icon =
								s.kind === 'agent' ? Bot : s.kind === 'command' ? Terminal : AlertTriangle;
							const color = s.kind === 'error' ? theme.colors.error : theme.colors.textDim;
							return (
								<li key={i} className="flex items-baseline gap-1.5">
									<Icon className="w-3 h-3 flex-shrink-0 translate-y-[1px]" style={{ color }} />
									{/* min-w-0: see the trigger column above. */}
									<span
										className="flex-1 min-w-0 break-words"
										style={{ color: theme.colors.textMain }}
									>
										{s.label}
										{s.detail && (
											<span
												className="block text-2xs font-mono break-all"
												style={{ color, opacity: 0.7 }}
											>
												{s.detail}
											</span>
										)}
										<PromptLine prompts={s.prompts} theme={theme} />
									</span>
								</li>
							);
						})}
					</DetailColumn>
				</div>
			)}
		</div>
	);
}

/**
 * How much of a prompt the hover card will show. Prompts routinely run to
 * hundreds of lines; past this the card stops being a peek and becomes a
 * document viewer, which is what the graph's config panel is for.
 */
const PROMPT_TOOLTIP_MAX_CHARS = 1200;

/**
 * The prompt attached to a trigger or step: one clipped line inline, the full
 * text on hover.
 *
 * This is often the only thing distinguishing two rows - a fan-out pipeline
 * renders the same agent name six times, and only the prompt says which job is
 * which. The inline line is clipped by CSS rather than cut to a word count, so
 * it fits exactly as many words as the column is actually wide.
 */
function PromptLine({ prompts, theme }: { prompts: CueNodePrompts; theme: Theme }) {
	if (prompts.count === 0) return null;

	const full = prompts.prompts[0];
	const truncated =
		full.length > PROMPT_TOOLTIP_MAX_CHARS ? `${full.slice(0, PROMPT_TOOLTIP_MAX_CHARS)}…` : full;
	// A prompt that is already one short line needs no hover card repeating it;
	// one that wraps or has newlines does, because the inline view loses both.
	const isSingleLine = !full.includes('\n');

	return (
		<span className="flex items-baseline gap-1 min-w-0">
			<HoverTooltip
				theme={theme}
				maxWidth={520}
				onlyWhenTruncated={isSingleLine}
				triggerClassName="truncate min-w-0 flex-1"
				label={
					<span className="whitespace-pre-wrap break-words">
						{truncated}
						{prompts.count > 1 && (
							<span className="block mt-1.5 opacity-70">
								+{prompts.count - 1} more prompt{prompts.count - 1 === 1 ? '' : 's'} feed this
							</span>
						)}
					</span>
				}
			>
				<span
					className="block truncate text-2xs italic"
					style={{ color: theme.colors.textDim, opacity: 0.85 }}
				>
					{prompts.preview}
				</span>
			</HoverTooltip>
			{prompts.count > 1 && (
				<span
					className="text-3xs font-bold flex-shrink-0 px-1 rounded"
					style={{ backgroundColor: `${theme.colors.textDim}25`, color: theme.colors.textDim }}
					title={`${prompts.count} different prompts feed this`}
				>
					×{prompts.count}
				</span>
			)}
		</span>
	);
}

/** One labeled column inside an expanded row. */
function DetailColumn({
	title,
	theme,
	empty,
	children,
}: {
	title: string;
	theme: Theme;
	empty: string;
	children: React.ReactNode[];
}) {
	return (
		<div>
			<div
				className="text-2xs font-bold uppercase tracking-wider mb-1"
				style={{ color: theme.colors.textDim }}
			>
				{title}
			</div>
			{children.length === 0 ? (
				<div className="text-xs-plus" style={{ color: theme.colors.textDim, opacity: 0.7 }}>
					{empty}
				</div>
			) : (
				<ul className="space-y-1 text-xs-plus">{children}</ul>
			)}
		</div>
	);
}
