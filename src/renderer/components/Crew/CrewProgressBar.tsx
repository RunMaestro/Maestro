/**
 * CrewProgressBar - Segmented per-task progress bar with inline slice drawer,
 * live 3-gate board-audit health pills, elapsed wall-clock, token burn, and
 * Breach & Gate Ledger seal badge.
 */

import { useState } from 'react';
import { ChevronDown, ChevronRight, ShieldCheck } from 'lucide-react';
import type { Theme } from '../../types';
import type { CrewGraphModel, CrewTaskSession } from '../../../shared/crew/types';
import {
	formatCost,
	formatElapsedTimeColon,
	formatTokensCompact,
} from '../../../shared/formatters';
import {
	CrewGateLedgerIcon,
	CrewStatusIcon,
	getCrewNodeStatusVisual,
	getCrewSemanticColor,
	getGateAuditVisual,
} from './crewTheme';

export interface CrewProgressBarProps {
	theme: Theme;
	colorBlindMode: boolean;
	task: CrewTaskSession;
	graph: CrewGraphModel | null;
	onSelectNode?: (nodeId: string) => void;
}

export function CrewProgressBar({
	theme,
	colorBlindMode,
	task,
	graph,
	onSelectNode,
}: CrewProgressBarProps) {
	const [expanded, setExpanded] = useState(false);

	const segments = graph?.segments ?? [];
	const gates = graph?.boardAuditGates ?? task.boardAuditGates;
	const nodes = graph?.nodes ?? [];
	const totalTokens = task.tokensInput + task.tokensOutput;
	const elapsedMs = Math.max(0, (task.endedAtMs ?? Date.now()) - task.startedAtMs);
	const overallPct = Math.max(
		0,
		Math.min(100, Math.round(graph?.overallProgressPct ?? task.progressPct))
	);

	const gatePills = [
		{ id: 'disjoint', label: 'Disjoint Ownership', state: gates.disjointOwnership },
		{ id: 'verified', label: '1:4 Verified', state: gates.verified1to4 },
		{ id: 'idempotent', label: 'Idempotent Board', state: gates.idempotentBoard },
	];

	const totalWeight = segments.reduce((sum, seg) => sum + Math.max(1, seg.weight), 0) || 1;
	const badgeColor =
		task.gateLedgerBadge === 'BULLETPROOF'
			? getCrewSemanticColor('success', theme, colorBlindMode)
			: task.gateLedgerBadge === 'FAULT'
				? getCrewSemanticColor('error', theme, colorBlindMode)
				: getCrewSemanticColor('dim', theme, colorBlindMode);

	return (
		<section
			aria-label="Task progress"
			className="rounded-lg border p-3 space-y-2.5"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-progress-bar"
		>
			{/* Top row: task title, active phase, telemetry, ledger badge */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="min-w-0 flex items-center gap-2">
					<span
						className="text-xs font-semibold truncate"
						style={{ color: theme.colors.textMain }}
						title={task.title}
					>
						{task.title}
					</span>
					{graph?.activePhaseLabel && (
						<span
							className="text-2xs px-1.5 py-0.5 rounded border shrink-0"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
						>
							{graph.activePhaseLabel}
						</span>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
					<span
						className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs font-semibold"
						style={{
							borderColor: badgeColor,
							color: badgeColor,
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
					<span style={{ color: theme.colors.textDim }} title="Elapsed time">
						{formatElapsedTimeColon(elapsedMs)}
					</span>
					<span style={{ color: theme.colors.textDim }} title="Total tokens">
						{totalTokens > 0 ? `${formatTokensCompact(totalTokens)} tok` : '-- tok'}
					</span>
					<span style={{ color: theme.colors.textDim }} title="Estimated cost">
						{task.costUsd !== null ? formatCost(task.costUsd) : '--'}
					</span>
					<span className="font-semibold" style={{ color: theme.colors.textMain }}>
						{overallPct}%
					</span>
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
						Details ({segments.length || nodes.length})
					</button>
				</div>
			</div>

			{/* Segmented progress track */}
			<div
				className="flex h-2.5 w-full rounded overflow-hidden gap-0.5"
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
								className="h-full transition-opacity hover:opacity-90 focus-visible:outline-none"
								style={{
									width: `${widthPct}%`,
									backgroundColor: fillColor,
									opacity: seg.status === 'queued' ? 0.55 : 0.9,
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

			{/* Live 3-gate board-audit health pills */}
			<div className="flex flex-wrap items-center gap-2" data-testid="crew-board-audit-gates">
				<span
					className="inline-flex items-center gap-1 text-2xs font-medium"
					style={{ color: theme.colors.textDim }}
				>
					<ShieldCheck className="w-3 h-3" aria-hidden="true" />
					Board Gates:
				</span>
				{gatePills.map((gate) => {
					const visual = getGateAuditVisual(gate.state, theme, colorBlindMode);
					return (
						<span
							key={gate.id}
							className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
								color: visual.color,
							}}
							data-testid={`crew-gate-pill-${gate.id}`}
						>
							<CrewStatusIcon tone={visual.tone} color={visual.color} className="w-2.5 h-2.5" />
							<span>{gate.label}</span>
							<span className="opacity-75">({visual.label})</span>
						</span>
					);
				})}
			</div>

			{/* Inline slice expansion drawer (zero dead-end truncations) */}
			{expanded && (
				<div
					className="rounded border overflow-x-auto"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-progress-slice-drawer"
				>
					{nodes.length === 0 ? (
						<div className="p-3 text-xs" style={{ color: theme.colors.textDim }}>
							No slice assignments recorded on this task yet.
						</div>
					) : (
						<table className="w-full text-left border-collapse text-xs">
							<thead>
								<tr
									className="border-b"
									style={{
										borderColor: theme.colors.border,
										backgroundColor: theme.colors.bgSidebar,
									}}
								>
									<th className="py-1.5 px-2 font-medium" style={{ color: theme.colors.textDim }}>
										Slice / Owner
									</th>
									<th className="py-1.5 px-2 font-medium" style={{ color: theme.colors.textDim }}>
										Status
									</th>
									<th className="py-1.5 px-2 font-medium" style={{ color: theme.colors.textDim }}>
										Review
									</th>
									<th className="py-1.5 px-2 font-medium" style={{ color: theme.colors.textDim }}>
										Owned Paths
									</th>
									<th
										className="py-1.5 px-2 font-medium text-right"
										style={{ color: theme.colors.textDim }}
									>
										Progress
									</th>
								</tr>
							</thead>
							<tbody>
								{nodes.map((node) => {
									const visual = getCrewNodeStatusVisual(node.status, theme, colorBlindMode);
									return (
										<tr
											key={node.id}
											className="border-b last:border-b-0 cursor-pointer hover:opacity-95"
											style={{ borderColor: theme.colors.border }}
											onClick={() => onSelectNode?.(node.id)}
										>
											<td className="py-1.5 px-2">
												<div className="font-medium" style={{ color: theme.colors.textMain }}>
													{node.displayName}
												</div>
												<div className="text-2xs" style={{ color: theme.colors.textDim }}>
													{node.role}
												</div>
											</td>
											<td className="py-1.5 px-2">
												<span
													className="inline-flex items-center gap-1 text-2xs font-medium"
													style={{ color: visual.color }}
												>
													<CrewStatusIcon tone={visual.tone} color={visual.color} />
													{visual.label}
												</span>
											</td>
											<td
												className="py-1.5 px-2 tabular-nums text-2xs"
												style={{ color: theme.colors.textDim }}
											>
												R{node.reviewRounds}/{node.maxReviewRounds}
											</td>
											<td className="py-1.5 px-2">
												<div
													className="text-2xs font-mono break-all"
													style={{ color: theme.colors.textDim }}
												>
													{node.ownedPaths.length > 0
														? node.ownedPaths.join(', ')
														: node.checksHandles.length > 0
															? `Checks: ${node.checksHandles.join(', ')}`
															: 'Coordinator / read-only'}
												</div>
											</td>
											<td
												className="py-1.5 px-2 text-right tabular-nums font-medium"
												style={{ color: theme.colors.textMain }}
											>
												{Math.round(node.progressPct)}%
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					)}
				</div>
			)}
		</section>
	);
}
