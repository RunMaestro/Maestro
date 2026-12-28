/**
 * CrewProgressBar - Concise per-task progress bar with actionable Fault Diagnostics &
 * Resolution drawer, live 3-gate board-audit buttons, accurate elapsed timer, and
 * expandable slice breakdown.
 *
 * Hipster UX invariants:
 * - Zero dead-end FAULT badges: clicking `FAULT` or any failed gate pill opens an inline
 *   diagnostics drawer explaining the exact cause, affected slices, and 1-click actions
 *   (`Stage Fix in Agent`, `Copy Fix Prompt`, `Inspect Board Stream`, `Focus Slice`).
 * - Concise, low-noise header: hides empty `-- tok` / `--` cost placeholders and hides
 *   all-unknown gate pills until at least one gate evaluates.
 * - Accurate elapsed clock: converts ms -> whole seconds before `formatElapsedTimeColon`.
 * - Turn-cap alerts read from the FlashMob board show under the gates, one line per worker
 *   that ran out of turns.
 */

import { useMemo, useState } from 'react';
import {
	AlertTriangle,
	ChevronDown,
	ChevronRight,
	Copy,
	FileText,
	ShieldCheck,
	Wrench,
	X,
} from 'lucide-react';
import type { Theme } from '../../types';
import type { CrewGraphModel, CrewGraphNode, CrewTaskSession } from '../../../shared/crew/types';
import { describeCrewTurnCapAlert } from '../../../shared/crew/constants';
import { formatCost, formatTokensCompact } from '../../../shared/formatters';
import {
	SimpleDataTable,
	toggleSimpleTableSort,
	type SimpleTableColumn,
	type SimpleTableSort,
} from '../FilePreview/shared/SimpleDataTable';
import { formatElapsedDurationMs } from './crewLiveActivity';
import {
	CrewGateLedgerIcon,
	CrewStatusIcon,
	getCrewNodeStatusVisual,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	getGateAuditVisual,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewFaultDiagnostic {
	id: string;
	title: string;
	cause: string;
	remediation: string;
	nodeIds: string[];
	fixPromptLine: string;
}

export interface CrewProgressBarProps {
	theme: Theme;
	colorBlindMode: boolean;
	task: CrewTaskSession;
	graph: CrewGraphModel | null;
	onSelectNode?: (nodeId: string) => void;
	/** Stage a concrete fix prompt into the owning Maestro agent session and focus it. */
	onStageFixPrompt?: (prompt: string) => void;
	/** Copy the diagnostic fix prompt to clipboard. */
	onCopyFixPrompt?: (prompt: string) => void;
	/** Expand and jump to the Live Board & Handoff Stream (optionally filtered to failures). */
	onInspectBoardStream?: () => void;
	/** Whether an owning Maestro session is available to receive a staged fix prompt. */
	canStageFixInAgent?: boolean;
}

type SliceTableSortKey = 'owner' | 'status' | 'review' | 'paths' | 'progress';

const SLICE_TABLE_COLUMNS: readonly SimpleTableColumn[] = [
	{ key: 'owner', label: 'Slice / Owner' },
	{ key: 'status', label: 'Status' },
	{ key: 'review', label: 'Review' },
	{ key: 'paths', label: 'Owned Paths' },
	{ key: 'progress', label: 'Progress', align: 'right' },
];

const MAX_OWNERSHIP_SCAN_OWNERS = 64;
const MAX_OWNERSHIP_SCAN_PATHS_PER_OWNER = 64;
const MAX_OWNERSHIP_COLLISIONS = 3;

function normalizePathPrefix(p: string): string {
	return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
}

/**
 * Find up to `MAX_OWNERSHIP_COLLISIONS` ownership overlaps using a bounded
 * `Map<string, CrewGraphNode[]>` prefix index instead of O(N^2 * M^2) nested loops (I9).
 */
function findBoundedOwnershipCollisions(
	nodes: readonly CrewGraphNode[]
): Array<{ a: CrewGraphNode; b: CrewGraphNode; path: string }> {
	const claims: Array<{ owner: CrewGraphNode; norm: string; raw: string }> = [];
	let scannedOwners = 0;
	for (const node of nodes) {
		if (node.ownedPaths.length === 0) continue;
		if (scannedOwners >= MAX_OWNERSHIP_SCAN_OWNERS) break;
		scannedOwners += 1;
		const seenForOwner = new Set<string>();
		let scannedPaths = 0;
		for (const rawPath of node.ownedPaths) {
			if (scannedPaths >= MAX_OWNERSHIP_SCAN_PATHS_PER_OWNER) break;
			scannedPaths += 1;
			const norm = normalizePathPrefix(rawPath);
			if (!norm || seenForOwner.has(norm)) continue;
			seenForOwner.add(norm);
			claims.push({ owner: node, norm, raw: rawPath });
		}
	}

	// Sort shortest path first so ancestor prefixes are always indexed before descendants.
	claims.sort((a, b) => a.norm.length - b.norm.length);

	const pathIndex = new Map<string, CrewGraphNode[]>();
	const collisions: Array<{ a: CrewGraphNode; b: CrewGraphNode; path: string }> = [];
	const seenPairs = new Set<string>();

	for (const claim of claims) {
		if (collisions.length >= MAX_OWNERSHIP_COLLISIONS) break;

		// Walk exact path and every ancestor directory prefix against the index.
		let cursor = claim.norm;
		while (cursor && collisions.length < MAX_OWNERSHIP_COLLISIONS) {
			const existingOwners = pathIndex.get(cursor);
			if (existingOwners) {
				for (const other of existingOwners) {
					if (other.id === claim.owner.id) continue;
					const pairKey =
						other.id < claim.owner.id
							? `${other.id}::${claim.owner.id}::${cursor}`
							: `${claim.owner.id}::${other.id}::${cursor}`;
					if (seenPairs.has(pairKey)) continue;
					seenPairs.add(pairKey);
					collisions.push({ a: other, b: claim.owner, path: claim.raw });
					if (collisions.length >= MAX_OWNERSHIP_COLLISIONS) break;
				}
			}
			const slashIdx = cursor.lastIndexOf('/');
			cursor = slashIdx > 0 ? cursor.slice(0, slashIdx) : '';
		}

		const bucket = pathIndex.get(claim.norm);
		if (bucket) {
			if (bucket.length < MAX_OWNERSHIP_COLLISIONS + 1) bucket.push(claim.owner);
		} else {
			pathIndex.set(claim.norm, [claim.owner]);
		}
	}

	return collisions;
}

/**
 * Inspect `task` and `graph` to produce concrete, human-readable diagnostics for every
 * failing board audit gate and every failed/blocked/changes-requested slice node.
 */
export function diagnoseTaskFaults(
	task: CrewTaskSession,
	graph: CrewGraphModel | null
): CrewFaultDiagnostic[] {
	const matchedGraph = graph && graph.taskId === task.taskId ? graph : null;
	const gates = matchedGraph?.boardAuditGates ?? task.boardAuditGates;
	const nodes = matchedGraph?.nodes ?? [];
	const faults: CrewFaultDiagnostic[] = [];
	const boardPath = task.flashmobSlug
		? `.crew/flashmob/${task.flashmobSlug}/board.md`
		: 'the FlashMob board.md';

	// 1. Disjoint Ownership failure
	if (gates.disjointOwnership === 'fail') {
		const collisions = findBoundedOwnershipCollisions(nodes);
		const culpritIds = Array.from(new Set(collisions.flatMap((c) => [c.a.id, c.b.id])));
		const detail =
			collisions.length > 0
				? collisions
						.map((c) => `${c.a.displayName} & ${c.b.displayName} both claim "${c.path}"`)
						.join('; ')
				: `Two or more worker slices in ${boardPath} declare overlapping owned file paths.`;
		faults.push({
			id: 'gate-disjoint',
			title: 'Disjoint Ownership Failed',
			cause: detail,
			remediation:
				'Re-slice ownedPaths so each file/directory belongs to exactly one writer slice.',
			nodeIds: culpritIds,
			fixPromptLine: `Fix Disjoint Ownership gate in ${boardPath}: ${detail}. Assign non-overlapping ownedPaths to each slice.`,
		});
	}

	// 2. 1:4 Verified failure
	if (gates.verified1to4 === 'fail') {
		const workers = nodes.filter((n) => n.ownedPaths.length > 0 && n.checksHandles.length === 0);
		const verifiers = nodes.filter((n) => n.checksHandles.length > 0);
		const covered = new Set<string>();
		const overloaded: CrewGraphNode[] = [];
		const selfChecking: CrewGraphNode[] = [];

		for (const v of verifiers) {
			const unique = new Set(v.checksHandles.map((h) => h.toLowerCase()));
			if (unique.size > 4 || unique.size < 1) overloaded.push(v);
			if (unique.has(v.id.toLowerCase()) || unique.has(v.displayName.toLowerCase())) {
				selfChecking.push(v);
			}
			for (const h of unique) covered.add(h);
		}
		const uncovered = workers.filter(
			(w) => !covered.has(w.id.toLowerCase()) && !covered.has(w.displayName.toLowerCase())
		);

		const reasons: string[] = [];
		if (uncovered.length > 0) {
			reasons.push(`Uncovered workers: ${uncovered.map((w) => w.displayName).join(', ')}`);
		}
		if (selfChecking.length > 0) {
			reasons.push(
				`Self-verification forbidden: ${selfChecking.map((v) => v.displayName).join(', ')}`
			);
		}
		if (overloaded.length > 0) {
			reasons.push(`Verifier fan-out > 4: ${overloaded.map((v) => v.displayName).join(', ')}`);
		}
		if (reasons.length === 0) {
			reasons.push(
				`Worker slices in ${boardPath} do not have an independent verifier covering 1..4 workers.`
			);
		}
		const culpritIds = Array.from(
			new Set([...uncovered, ...selfChecking, ...overloaded].map((n) => n.id))
		);
		faults.push({
			id: 'gate-verified',
			title: '1:4 Verification Gate Failed',
			cause: reasons.join('. '),
			remediation:
				'Assign an independent verifier (checking 1 to 4 workers, never themselves) for every writer slice.',
			nodeIds: culpritIds,
			fixPromptLine: `Fix 1:4 Verified gate in ${boardPath}: ${reasons.join('; ')}. Ensure every worker is covered by an independent verifier (1..4 workers each).`,
		});
	}

	// 3. Idempotent Board failure
	if (gates.idempotentBoard === 'fail') {
		faults.push({
			id: 'gate-idempotent',
			title: 'Idempotent Board Gate Failed',
			cause: `${boardPath} has a missing/invalid board header, duplicate or out-of-order post numbers, or an unclosed post block.`,
			remediation:
				'Inspect the board posts, close any truncated post block, and restore sequential post numbering.',
			nodeIds: [],
			fixPromptLine: `Fix Idempotent Board gate in ${boardPath}: verify the board header, close any unclosed post blocks, and ensure sequential unique post numbers.`,
		});
	}

	// 4. Individual failed / blocked / changes-requested slice nodes
	const problemNodes = nodes.filter(
		(n) => n.status === 'failed' || n.status === 'blocked' || n.status === 'changes_requested'
	);
	for (const node of problemNodes) {
		const label =
			node.status === 'blocked'
				? 'Blocked'
				: node.status === 'failed'
					? 'Failed'
					: 'Changes Requested';
		faults.push({
			id: `node-${node.id}`,
			title: `${node.displayName} (${label})`,
			cause: `Slice "${node.displayName}" (${node.role}, Wave ${node.waveNumber}) is in state "${label}" after review round ${node.reviewRounds}/${node.maxReviewRounds}.`,
			remediation:
				node.status === 'blocked'
					? 'Inspect the blocking pushback or board post and unblock this slice.'
					: 'Address the reviewer findings on this slice and re-run verification.',
			nodeIds: [node.id],
			fixPromptLine: `Resolve ${label.toLowerCase()} slice "${node.displayName}" (${node.role}) in ${boardPath} and re-verify.`,
		});
	}

	return faults;
}

export function buildFaultFixPrompt(
	task: CrewTaskSession,
	faults: readonly CrewFaultDiagnostic[]
): string {
	const header = task.flashmobSlug
		? `Please diagnose and resolve the Crew faults on "${task.title}" (.crew/flashmob/${task.flashmobSlug}/board.md):`
		: `Please diagnose and resolve the Crew faults on "${task.title}":`;
	const lines = faults.map((f, idx) => `${idx + 1}. ${f.fixPromptLine}`);
	return `${header}\n\n${lines.join('\n')}\n\nAfter fixing, confirm all 3 board audit gates (Disjoint Ownership, 1:4 Verified, Idempotent Board) pass.`;
}

export function CrewProgressBar({
	theme,
	colorBlindMode,
	task,
	graph,
	onSelectNode,
	onStageFixPrompt,
	onCopyFixPrompt,
	onInspectBoardStream,
	canStageFixInAgent = false,
}: CrewProgressBarProps) {
	const [expanded, setExpanded] = useState(false);
	const [faultDrawerOpen, setFaultDrawerOpen] = useState(false);
	const [sliceSort, setSliceSort] = useState<SimpleTableSort<SliceTableSortKey> | null>(null);

	const matchedGraph = graph && graph.taskId === task.taskId ? graph : null;
	const segments = matchedGraph?.segments ?? [];
	const gates = matchedGraph?.boardAuditGates ?? task.boardAuditGates;
	const nodes = matchedGraph?.nodes ?? [];
	const totalTokens = task.tokensInput + task.tokensOutput;
	const elapsedLabel = formatElapsedDurationMs(task.startedAtMs, task.endedAtMs ?? Date.now());
	const overallPct = Math.max(
		0,
		Math.min(100, Math.round(matchedGraph?.overallProgressPct ?? task.progressPct))
	);

	const faults = useMemo(() => diagnoseTaskFaults(task, matchedGraph), [task, matchedGraph]);
	const hasFaults = task.gateLedgerBadge === 'FAULT' || faults.length > 0;
	const fixPrompt = useMemo(
		() => (faults.length > 0 ? buildFaultFixPrompt(task, faults) : ''),
		[task, faults]
	);

	const gatePills = [
		{
			id: 'disjoint',
			label: 'Disjoint',
			fullLabel: 'Disjoint Ownership',
			state: gates.disjointOwnership,
		},
		{ id: 'verified', label: '1:4 Verified', fullLabel: '1:4 Verified', state: gates.verified1to4 },
		{
			id: 'idempotent',
			label: 'Board Format',
			fullLabel: 'Idempotent Board',
			state: gates.idempotentBoard,
		},
	];
	const hasAnyEvaluatedGate = gatePills.some((g) => g.state !== 'unknown');

	const totalWeight = segments.reduce((sum, seg) => sum + Math.max(1, seg.weight), 0) || 1;
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const turnCapAlerts = task.turnCapAlerts ?? [];
	const badgeColor =
		task.gateLedgerBadge === 'BULLETPROOF'
			? getCrewSemanticColor('success', theme, colorBlindMode)
			: task.gateLedgerBadge === 'FAULT'
				? errorColor
				: getCrewSemanticColor('dim', theme, colorBlindMode);
	const badgeText =
		task.gateLedgerBadge === 'BULLETPROOF'
			? getCrewSemanticTextColor('success', theme, colorBlindMode)
			: task.gateLedgerBadge === 'FAULT'
				? errorText
				: getCrewSemanticTextColor('dim', theme, colorBlindMode);

	const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

	const sortedNodes = useMemo(() => {
		if (!sliceSort) return nodes;
		const isDescending = sliceSort.direction === 'desc';
		return [...nodes].sort((a, b) => {
			let diff = 0;
			if (sliceSort.column === 'owner') diff = a.displayName.localeCompare(b.displayName);
			else if (sliceSort.column === 'status') diff = a.status.localeCompare(b.status);
			else if (sliceSort.column === 'review') diff = a.reviewRounds - b.reviewRounds;
			else if (sliceSort.column === 'paths')
				diff = (a.ownedPaths[0] ?? '').localeCompare(b.ownedPaths[0] ?? '');
			else diff = a.progressPct - b.progressPct;
			return isDescending ? -diff : diff;
		});
	}, [nodes, sliceSort]);

	return (
		<section
			aria-label="Task progress"
			className="rounded-lg border p-3 space-y-2"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: hasFaults ? errorColor : theme.colors.border,
			}}
			data-testid="crew-progress-bar"
		>
			{/* Top row: task title, active phase, clickable FAULT / seal badge, concise telemetry */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="min-w-0 flex items-center gap-2">
					<span
						className="text-xs font-semibold truncate"
						style={{ color: theme.colors.textMain }}
						title={task.title}
					>
						{task.title}
					</span>
					{matchedGraph?.activePhaseLabel && (
						<span
							className="text-2xs px-1.5 py-0.5 rounded border shrink-0"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
						>
							{matchedGraph.activePhaseLabel}
						</span>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
					{hasFaults ? (
						<button
							type="button"
							onClick={() => setFaultDrawerOpen((prev) => !prev)}
							aria-expanded={faultDrawerOpen}
							className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-semibold cursor-pointer"
							style={{
								borderColor: errorColor,
								color: errorText,
								backgroundColor: theme.colors.bgMain,
							}}
							title="Click to inspect faults and resolve them"
							data-testid="crew-gate-ledger-badge"
						>
							<CrewGateLedgerIcon
								badge="FAULT"
								theme={theme}
								colorBlindMode={colorBlindMode}
								className="w-3 h-3"
							/>
							<span>FAULT{faults.length > 0 ? ` (${faults.length})` : ''} · Inspect &amp; Fix</span>
							{faultDrawerOpen ? (
								<ChevronDown className="w-3 h-3" aria-hidden="true" />
							) : (
								<ChevronRight className="w-3 h-3" aria-hidden="true" />
							)}
						</button>
					) : (
						<span
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs font-semibold"
							style={{
								borderColor: badgeColor,
								color: badgeText,
								backgroundColor: theme.colors.bgMain,
							}}
							title="Breach & Gate Ledger verification seal"
							data-testid="crew-gate-ledger-badge"
						>
							<CrewGateLedgerIcon
								badge={task.gateLedgerBadge}
								theme={theme}
								colorBlindMode={colorBlindMode}
								className="w-3 h-3"
							/>
							{task.gateLedgerBadge}
						</span>
					)}

					{elapsedLabel && (
						<span style={{ color: theme.colors.textDim }} title="Elapsed time">
							{elapsedLabel}
						</span>
					)}
					{totalTokens > 0 && (
						<span style={{ color: theme.colors.textDim }} title="Total tokens">
							{formatTokensCompact(totalTokens)} tok
						</span>
					)}
					{task.costUsd !== null && (
						<span style={{ color: theme.colors.textDim }} title="Estimated cost">
							{formatCost(task.costUsd)}
						</span>
					)}
					<span className="font-semibold" style={{ color: theme.colors.textMain }}>
						{overallPct}%
					</span>
					{(segments.length > 0 || nodes.length > 0) && (
						<button
							type="button"
							onClick={() => setExpanded((prev) => !prev)}
							aria-expanded={expanded}
							className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs transition-colors"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-progress-expand-toggle"
						>
							{expanded ? (
								<ChevronDown className="w-3 h-3" aria-hidden="true" />
							) : (
								<ChevronRight className="w-3 h-3" aria-hidden="true" />
							)}
							Slices ({segments.length || nodes.length})
						</button>
					)}
				</div>
			</div>

			{/* Segmented progress track */}
			<div
				className="flex h-2 w-full rounded overflow-hidden gap-0.5"
				style={{ backgroundColor: theme.colors.bgMain }}
				role="progressbar"
				aria-valuenow={overallPct}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-label={`Task progress ${overallPct}%`}
			>
				{segments.length > 0 ? (
					segments.map((seg) => {
						const visual = getCrewNodeStatusVisual(seg.status, theme, colorBlindMode);
						const widthPct = (Math.max(1, seg.weight) / totalWeight) * 100;
						const fillColor = seg.status === 'queued' ? theme.colors.bgActivity : visual.color;
						return (
							<button
								key={seg.nodeId}
								type="button"
								onClick={() => onSelectNode?.(seg.nodeId)}
								className="h-full transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-1"
								style={{
									width: `${widthPct}%`,
									backgroundColor: fillColor,
									opacity: seg.status === 'queued' ? 0.55 : 0.9,
									outlineColor: theme.colors.accent,
								}}
								title={`${seg.label}: ${visual.label} (${Math.round(seg.completionPct)}%)`}
								aria-label={`${seg.label}: ${visual.label}, ${Math.round(seg.completionPct)}%`}
							/>
						);
					})
				) : (
					<div
						className="h-full transition-all"
						style={{
							width: `${overallPct}%`,
							backgroundColor: getCrewSemanticColor('accent', theme, colorBlindMode),
						}}
					/>
				)}
			</div>

			{/* Board Audit Gates: shown only once evaluated, with failed gates interactive */}
			{hasAnyEvaluatedGate && (
				<div className="flex flex-wrap items-center gap-1.5" data-testid="crew-board-audit-gates">
					<span
						className="inline-flex items-center gap-1 text-2xs font-medium"
						style={{ color: theme.colors.textDim }}
					>
						<ShieldCheck className="w-3 h-3" aria-hidden="true" />
						Gates:
					</span>
					{gatePills.map((gate) => {
						const visual = getGateAuditVisual(gate.state, theme, colorBlindMode);
						const isFailed = gate.state === 'fail';
						if (isFailed) {
							return (
								<button
									key={gate.id}
									type="button"
									onClick={() => setFaultDrawerOpen(true)}
									className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-medium cursor-pointer"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: visual.color,
										color: visual.color,
									}}
									title={`${gate.fullLabel} failed - click to inspect and resolve`}
									data-testid={`crew-gate-pill-${gate.id}`}
								>
									<CrewStatusIcon tone={visual.tone} color={visual.color} className="w-2.5 h-2.5" />
									<span>{gate.label}</span>
									<span>· Fix</span>
								</button>
							);
						}
						return (
							<span
								key={gate.id}
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: visual.color,
								}}
								title={`${gate.fullLabel}: ${visual.label}`}
								data-testid={`crew-gate-pill-${gate.id}`}
							>
								<CrewStatusIcon tone={visual.tone} color={visual.color} className="w-2.5 h-2.5" />
								<span>{gate.label}</span>
							</span>
						);
					})}
				</div>
			)}

			{/* Workers that ran out of turns, read from the FlashMob board */}
			{turnCapAlerts.length > 0 && (
				<div
					className="flex flex-col gap-0.5 text-2xs"
					role="status"
					data-testid="crew-turn-cap-alerts"
				>
					<span
						className="inline-flex items-center gap-1 font-medium"
						style={{ color: warningText }}
					>
						<AlertTriangle className="w-3 h-3" aria-hidden="true" />
						Turn cap reached ({turnCapAlerts.length})
					</span>
					{turnCapAlerts.map((alert) => (
						<span
							key={`${alert.handle}#${alert.postNumber}`}
							className="pl-4 truncate"
							style={{ color: theme.colors.textDim }}
							title={sanitizeBoardDisplayText(alert.message)}
						>
							{sanitizeBoardDisplayText(describeCrewTurnCapAlert(alert))}
						</span>
					))}
				</div>
			)}

			{/* Actionable Fault Diagnostics & Resolution Drawer */}
			{faultDrawerOpen && hasFaults && (
				<div
					className="rounded-md border p-3 space-y-2.5"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: errorColor,
					}}
					data-testid="crew-fault-drawer"
				>
					<div className="flex items-center justify-between gap-2">
						<div
							className="inline-flex items-center gap-1.5 text-xs font-semibold"
							style={{ color: errorText }}
						>
							<AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
							<span>
								{faults.length} Fault{faults.length === 1 ? '' : 's'} Detected - Inspect &amp;
								Resolve
							</span>
						</div>
						<button
							type="button"
							onClick={() => setFaultDrawerOpen(false)}
							aria-label="Close fault diagnostics"
							className="p-0.5 rounded"
							style={{ color: theme.colors.textDim }}
						>
							<X className="w-3.5 h-3.5" aria-hidden="true" />
						</button>
					</div>

					<ul className="space-y-2">
						{faults.map((fault) => (
							<li
								key={fault.id}
								className="rounded border p-2 text-xs space-y-1"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
								}}
								data-testid={`crew-fault-item-${fault.id}`}
							>
								<div className="font-semibold" style={{ color: theme.colors.textMain }}>
									{fault.title}
								</div>
								<div className="text-2xs" style={{ color: theme.colors.textMain }}>
									{fault.cause}
								</div>
								<div className="text-2xs" style={{ color: theme.colors.textDim }}>
									Fix: {fault.remediation}
								</div>
								{fault.nodeIds.length > 0 && onSelectNode && (
									<div className="flex flex-wrap gap-1 pt-0.5">
										{fault.nodeIds.map((nid) => {
											const node = nodesById.get(nid);
											return (
												<button
													key={nid}
													type="button"
													onClick={() => onSelectNode(nid)}
													className="px-2 py-0.5 rounded border text-2xs font-medium"
													style={{
														backgroundColor: theme.colors.bgActivity,
														borderColor: theme.colors.border,
														color: accentText,
													}}
													data-testid={`crew-fault-focus-${nid}`}
												>
													Focus {node?.displayName ?? nid}
												</button>
											);
										})}
									</div>
								)}
							</li>
						))}
					</ul>

					{/* 1-Click Resolution Actions */}
					<div className="flex flex-wrap items-center gap-2 pt-1">
						{canStageFixInAgent && onStageFixPrompt && fixPrompt && (
							<button
								type="button"
								onClick={() => onStageFixPrompt(fixPrompt)}
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-2xs font-semibold"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
								data-testid="crew-fault-stage-fix-btn"
							>
								<Wrench className="w-3 h-3" aria-hidden="true" />
								Ask Agent to Fix
							</button>
						)}
						{onCopyFixPrompt && fixPrompt && (
							<button
								type="button"
								onClick={() => onCopyFixPrompt(fixPrompt)}
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-2xs font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-fault-copy-fix-btn"
							>
								<Copy className="w-3 h-3" aria-hidden="true" />
								Copy Fix Prompt
							</button>
						)}
						{onInspectBoardStream && (
							<button
								type="button"
								onClick={() => onInspectBoardStream()}
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-2xs font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-fault-inspect-board-btn"
							>
								<FileText className="w-3 h-3" aria-hidden="true" />
								Inspect Board Stream
							</button>
						)}
					</div>
				</div>
			)}

			{/* Inline slice expansion drawer (zero dead-end truncations) */}
			{expanded && (
				<div
					className="rounded border overflow-x-auto text-xs tabular-nums"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-progress-slice-drawer"
					onKeyDown={(e) => {
						if (
							(e.key !== 'Enter' && e.key !== ' ') ||
							(e.target as HTMLElement).tagName === 'BUTTON'
						) {
							return;
						}
						const tr = (e.target as HTMLElement).closest('tbody tr');
						const nid = tr?.querySelector<HTMLElement>('[data-crew-node-id]')?.dataset.crewNodeId;
						if (nid) {
							e.preventDefault();
							onSelectNode?.(nid);
						}
					}}
				>
					{sortedNodes.length === 0 ? (
						<div className="p-3 text-xs" style={{ color: theme.colors.textDim }}>
							No slice assignments recorded on this task yet.
						</div>
					) : (
						<SimpleDataTable
							theme={theme}
							columns={SLICE_TABLE_COLUMNS}
							rows={sortedNodes}
							getRowKey={(node) => node.id}
							sort={
								sliceSort ? { columnKey: sliceSort.column, direction: sliceSort.direction } : null
							}
							onSortClick={(colKey) =>
								setSliceSort((prev) => toggleSimpleTableSort(prev, colKey as SliceTableSortKey))
							}
							rowCursor="pointer"
							onRowClick={(node) => onSelectNode?.(node.id)}
							getCellStyle={(_node, col) =>
								col.key === 'review' || col.key === 'paths'
									? { color: theme.colors.textDim }
									: undefined
							}
							renderCell={(node, col) => {
								switch (col.key) {
									case 'owner':
										return (
											<button
												type="button"
												data-crew-node-id={node.id}
												onClick={(e) => {
													e.stopPropagation();
													onSelectNode?.(node.id);
												}}
												className="card-button text-left focus-visible:outline-2 focus-visible:outline-offset-2"
												style={{ outlineColor: theme.colors.accent }}
											>
												<div className="font-medium" style={{ color: theme.colors.textMain }}>
													{node.displayName}
												</div>
												<div className="text-2xs" style={{ color: theme.colors.textDim }}>
													{node.role}
												</div>
											</button>
										);
									case 'status': {
										const visual = getCrewNodeStatusVisual(node.status, theme, colorBlindMode);
										return (
											<span
												className="inline-flex items-center gap-1 text-2xs font-medium"
												style={{ color: visual.color }}
											>
												<CrewStatusIcon tone={visual.tone} color={visual.color} />
												{visual.label}
											</span>
										);
									}
									case 'review':
										return (
											<span className="text-2xs">
												R{node.reviewRounds}/{node.maxReviewRounds}
											</span>
										);
									case 'paths':
										return (
											<span className="font-mono text-2xs">
												{node.ownedPaths.length > 0
													? `${node.ownedPaths.slice(0, 2).join(', ')}${node.ownedPaths.length > 2 ? ` (+${node.ownedPaths.length - 2} more)` : ''}`
													: '--'}
											</span>
										);
									default:
										return <span className="font-medium">{Math.round(node.progressPct)}%</span>;
								}
							}}
						/>
					)}
				</div>
			)}
		</section>
	);
}
