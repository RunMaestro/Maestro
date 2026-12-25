/**
 * CueBlastRadiusCard - Shared presentational blast-radius preview card.
 *
 * Reused across Tier 2 `CuePolicyRiskModal`, Tier 3 `CuePolicyCriticalModal`,
 * `CueEscalationDrawer`, and Bundle Import Consent.
 *
 * Rules:
 * - Strictly reads colors from `ThemeColors` (zero hardcoded hexes).
 * - Cleanly omits empty/absent optional fields (never prints "N/A" or "-").
 * - Never truncates commands or quarantined excerpts without a 1-click expandable
 *   `<button aria-expanded aria-controls>` drawer.
 * - Uses `tabular-nums` for fan-out math, run counts, USD/token caps, and scores.
 */

import { useId, useState } from 'react';
import { ChevronDown, ChevronRight, Lock, ShieldAlert, Terminal } from 'lucide-react';
import type {
	CueBlastRadiusPreview,
	CuePermissionMode,
} from '../../../../shared/cue/policy-contracts';
import { formatCost, formatNumber } from '../../../../shared/formatters';
import type { Theme } from '../../../types';
import { formatSusFactorScore } from './policyUiHelpers';

export interface CueBlastRadiusSusFactorInfo {
	/** Which check stopped the event, as the card's heading. */
	screenLabel: string;
	/** Null when nothing could score the event. */
	score: number | null;
	threshold?: number;
	detectorSource?: string;
	snippet?: string;
}

export interface CueBlastRadiusCardProps {
	theme: Theme;
	blastRadius: CueBlastRadiusPreview;
	/** What the prompt-injection screen found, and the text it read. */
	susFactor?: CueBlastRadiusSusFactorInfo;
	/** Optional resolved IP/CIDR/origin for outbound webhook / SSRF review. */
	resolvedDestination?: string;
	/** Optional workspace roots impacted. */
	workspaces?: string[];
	/** Optional SSH remote hostnames impacted. */
	sshHosts?: string[];
	/** Optional enterprise managed ceiling lock banner. */
	managedCeiling?: {
		locked: boolean;
		reason?: string;
	};
	/** Compact density for slide-over drawer cards. */
	compact?: boolean;
	testId?: string;
}

const MAX_INLINE_PREVIEW_CHARS = 72;

function permissionModeLabel(mode: CuePermissionMode): string {
	switch (mode) {
		case 'full':
			return 'Full Access / Unattended';
		case 'standard':
			return 'Standard (Approval Prompts)';
		case 'readonly':
			return 'Read-Only Sandbox';
	}
}

interface ExpandableListRowProps {
	theme: Theme;
	label: string;
	items: string[];
	monospace?: boolean;
	compact?: boolean;
	testId?: string;
}

function ExpandableListRow({
	theme,
	label,
	items,
	monospace = true,
	compact = false,
	testId,
}: ExpandableListRowProps) {
	const [expanded, setExpanded] = useState(false);
	const panelId = useId();

	if (items.length === 0) return null;

	const first = items[0];
	const needsExpand = items.length > 1 || first.length > MAX_INLINE_PREVIEW_CHARS;

	if (!needsExpand) {
		return (
			<div className="flex flex-col gap-0.5" data-testid={testId}>
				<span className="text-xs-plus font-medium" style={{ color: theme.colors.textDim }}>
					{label}
				</span>
				<span
					className={`${monospace ? 'font-mono' : ''} text-xs break-all`}
					style={{ color: theme.colors.textMain }}
				>
					{first}
				</span>
			</div>
		);
	}

	const preview =
		first.length > MAX_INLINE_PREVIEW_CHARS
			? `${first.slice(0, MAX_INLINE_PREVIEW_CHARS)}...`
			: first;

	return (
		<div className="flex flex-col gap-1" data-testid={testId}>
			<button
				type="button"
				aria-expanded={expanded}
				aria-controls={panelId}
				onClick={() => setExpanded((prev) => !prev)}
				className="flex items-center justify-between gap-2 text-left rounded px-1 -mx-1 py-0.5 hover:bg-white/5 transition-colors cursor-pointer"
				style={{ color: theme.colors.textDim }}
			>
				<span className="flex items-center gap-1 text-xs-plus font-medium">
					{expanded ? (
						<ChevronDown className="w-3.5 h-3.5 shrink-0" />
					) : (
						<ChevronRight className="w-3.5 h-3.5 shrink-0" />
					)}
					{label}
					{items.length > 1 && (
						<span className="tabular-nums" style={{ color: theme.colors.textMain }}>
							({items.length})
						</span>
					)}
				</span>
				{!expanded && (
					<span
						className={`${monospace ? 'font-mono' : ''} text-xs-plus truncate max-w-[60%]`}
						style={{ color: theme.colors.textMain }}
						title={first}
					>
						{preview}
					</span>
				)}
			</button>
			{expanded && (
				<ul
					id={panelId}
					className={`space-y-1 pl-4 ${compact ? 'max-h-28' : 'max-h-40'} overflow-y-auto`}
				>
					{items.map((item, index) => (
						<li
							key={`${index}-${item.slice(0, 24)}`}
							className={`${monospace ? 'font-mono' : ''} text-xs break-all rounded px-2 py-1 border`}
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
						>
							{item}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

export function CueBlastRadiusCard({
	theme,
	blastRadius,
	susFactor,
	resolvedDestination,
	workspaces,
	sshHosts,
	managedCeiling,
	compact = false,
	testId = 'cue-blast-radius-card',
}: CueBlastRadiusCardProps) {
	const [snippetExpanded, setSnippetExpanded] = useState(false);
	const snippetPanelId = useId();

	const hasFanoutMath =
		blastRadius.estimatedMaxParallelRuns !== undefined ||
		blastRadius.estimatedMaxChainRuns !== undefined;
	const hasBudgetMath =
		blastRadius.estimatedMaxDailyUsd !== undefined ||
		blastRadius.estimatedMaxDailyTokens !== undefined;
	const hasDestinations =
		(blastRadius.externalDestinations && blastRadius.externalDestinations.length > 0) ||
		Boolean(resolvedDestination);

	const fanoutParts: string[] = [];
	if (blastRadius.estimatedMaxParallelRuns !== undefined) {
		fanoutParts.push(
			`${blastRadius.estimatedMaxParallelRuns} parallel ${blastRadius.estimatedMaxParallelRuns === 1 ? 'target' : 'targets'}`
		);
	}
	if (blastRadius.estimatedMaxChainRuns !== undefined) {
		fanoutParts.push(`up to ${blastRadius.estimatedMaxChainRuns} chain runs`);
	}

	const budgetParts: string[] = [];
	if (blastRadius.estimatedMaxDailyUsd !== undefined) {
		budgetParts.push(`${formatCost(blastRadius.estimatedMaxDailyUsd)}/day`);
	}
	if (blastRadius.estimatedMaxDailyTokens !== undefined) {
		budgetParts.push(`${formatNumber(blastRadius.estimatedMaxDailyTokens)} tokens/day`);
	}

	const destinations = [
		...(blastRadius.externalDestinations ?? []),
		...(resolvedDestination &&
		!(blastRadius.externalDestinations ?? []).includes(resolvedDestination)
			? [resolvedDestination]
			: []),
	];

	return (
		<div
			className={`rounded-lg border ${compact ? 'p-3 space-y-2' : 'p-3.5 space-y-2.5'}`}
			style={{
				backgroundColor: theme.colors.bgActivity,
				borderColor: theme.colors.border,
			}}
			data-testid={testId}
		>
			<div className="flex items-center justify-between gap-2">
				<span
					className="text-xs-plus font-semibold uppercase tracking-wide flex items-center gap-1.5"
					style={{ color: theme.colors.textDim }}
				>
					<Terminal className="w-3.5 h-3.5 shrink-0" />
					Blast-Radius Preview
				</span>
				{blastRadius.permissionMode && (
					<span
						className="text-xs-plus font-semibold px-2 py-0.5 rounded border"
						style={
							blastRadius.permissionMode === 'full'
								? {
										backgroundColor: `${theme.colors.error}15`,
										borderColor: `${theme.colors.error}60`,
										color: theme.colors.error,
									}
								: blastRadius.permissionMode === 'readonly'
									? {
											backgroundColor: `${theme.colors.success}15`,
											borderColor: `${theme.colors.success}50`,
											color: theme.colors.success,
										}
									: {
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}
						}
						data-testid="blast-radius-permission-mode"
					>
						{permissionModeLabel(blastRadius.permissionMode)}
					</span>
				)}
			</div>

			{blastRadius.summary && (
				<p className="text-xs leading-relaxed" style={{ color: theme.colors.textMain }}>
					{blastRadius.summary}
				</p>
			)}

			{managedCeiling?.locked && (
				<div
					className="flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs"
					style={{
						backgroundColor: `${theme.colors.error}15`,
						borderColor: `${theme.colors.error}60`,
						color: theme.colors.error,
					}}
					data-testid="blast-radius-enterprise-lock"
				>
					<Lock className="w-3.5 h-3.5 shrink-0 mt-0.5" />
					<div>
						<div className="font-semibold">Blocked by organization policy</div>
						{managedCeiling.reason && (
							<div className="mt-0.5 opacity-90">{managedCeiling.reason}</div>
						)}
					</div>
				</div>
			)}

			<div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs">
				{blastRadius.triggerSource && (
					<div className="flex flex-col gap-0.5">
						<span className="text-xs-plus font-medium" style={{ color: theme.colors.textDim }}>
							Entry Point / Trigger
						</span>
						<span className="font-mono break-all" style={{ color: theme.colors.textMain }}>
							{blastRadius.triggerSource}
						</span>
					</div>
				)}

				{blastRadius.affectedAgents.length > 0 && (
					<div className="flex flex-col gap-0.5">
						<span className="text-xs-plus font-medium" style={{ color: theme.colors.textDim }}>
							Affected Agents
						</span>
						<span className="font-mono break-all" style={{ color: theme.colors.textMain }}>
							{blastRadius.affectedAgents.join(', ')}
						</span>
					</div>
				)}

				{blastRadius.affectedSubscriptions.length > 0 && (
					<div className="flex flex-col gap-0.5">
						<span className="text-xs-plus font-medium" style={{ color: theme.colors.textDim }}>
							Subscriptions
						</span>
						<span className="font-mono break-all" style={{ color: theme.colors.textMain }}>
							{blastRadius.affectedSubscriptions.join(', ')}
						</span>
					</div>
				)}

				{workspaces && workspaces.length > 0 && (
					<div className="flex flex-col gap-0.5">
						<span className="text-xs-plus font-medium" style={{ color: theme.colors.textDim }}>
							Workspaces
						</span>
						<span className="font-mono break-all" style={{ color: theme.colors.textMain }}>
							{workspaces.join(', ')}
						</span>
					</div>
				)}

				{sshHosts && sshHosts.length > 0 && (
					<div className="flex flex-col gap-0.5">
						<span className="text-xs-plus font-medium" style={{ color: theme.colors.textDim }}>
							SSH Remote Hosts
						</span>
						<span className="font-mono break-all" style={{ color: theme.colors.textMain }}>
							{sshHosts.join(', ')}
						</span>
					</div>
				)}

				{hasFanoutMath && (
					<div className="flex flex-col gap-0.5">
						<span className="text-xs-plus font-medium" style={{ color: theme.colors.textDim }}>
							Fan-Out / Chain Amplification
						</span>
						<span
							className="font-mono tabular-nums"
							style={{ color: theme.colors.warning }}
							data-testid="blast-radius-fanout"
						>
							{fanoutParts.join(' · ')}
						</span>
					</div>
				)}

				{hasBudgetMath && (
					<div className="flex flex-col gap-0.5">
						<span className="text-xs-plus font-medium" style={{ color: theme.colors.textDim }}>
							Estimated Daily Cap
						</span>
						<span
							className="font-mono tabular-nums"
							style={{ color: theme.colors.textMain }}
							data-testid="blast-radius-budget"
						>
							{budgetParts.join(' · ')}
						</span>
					</div>
				)}
			</div>

			{hasDestinations && (
				<ExpandableListRow
					theme={theme}
					label="Resolved Destination / Origin"
					items={destinations}
					compact={compact}
					testId="blast-radius-destinations"
				/>
			)}

			{blastRadius.shellCommands && blastRadius.shellCommands.length > 0 && (
				<ExpandableListRow
					theme={theme}
					label="Shell Commands"
					items={blastRadius.shellCommands}
					compact={compact}
					testId="blast-radius-shell-commands"
				/>
			)}

			{blastRadius.mcpServers && blastRadius.mcpServers.length > 0 && (
				<ExpandableListRow
					theme={theme}
					label="MCP Servers (.mcp.json)"
					items={blastRadius.mcpServers}
					compact={compact}
					testId="blast-radius-mcp-servers"
				/>
			)}

			{blastRadius.executables && blastRadius.executables.length > 0 && (
				<ExpandableListRow
					theme={theme}
					label="Executable Files"
					items={blastRadius.executables}
					compact={compact}
					testId="blast-radius-executables"
				/>
			)}

			{blastRadius.pausedTriggers && blastRadius.pausedTriggers.length > 0 && (
				<ExpandableListRow
					theme={theme}
					label="Triggers Starting Paused"
					items={blastRadius.pausedTriggers}
					monospace={false}
					compact={compact}
					testId="blast-radius-paused-triggers"
				/>
			)}

			{susFactor && (
				<div
					className="rounded-md border p-2.5 space-y-1.5"
					style={{
						backgroundColor: `${theme.colors.warning}15`,
						borderColor: `${theme.colors.warning}60`,
					}}
					data-testid="blast-radius-susfactor"
				>
					<div className="flex items-center justify-between gap-2 text-xs">
						<span
							className="font-semibold flex items-center gap-1.5"
							style={{ color: theme.colors.warning }}
						>
							<ShieldAlert className="w-3.5 h-3.5 shrink-0" />
							{susFactor.screenLabel}
						</span>
						<span
							className="font-mono font-semibold tabular-nums"
							style={{ color: theme.colors.warning }}
						>
							{formatSusFactorScore(susFactor.score)}
							{susFactor.detectorSource ? ` · ${susFactor.detectorSource}` : ''}
						</span>
					</div>
					{susFactor.snippet && (
						<div>
							<button
								type="button"
								aria-expanded={snippetExpanded}
								aria-controls={snippetPanelId}
								onClick={() => setSnippetExpanded((prev) => !prev)}
								className="flex items-center gap-1 text-xs-plus font-medium cursor-pointer hover:underline"
								style={{ color: theme.colors.textMain }}
							>
								{snippetExpanded ? (
									<ChevronDown className="w-3.5 h-3.5 shrink-0" />
								) : (
									<ChevronRight className="w-3.5 h-3.5 shrink-0" />
								)}
								{snippetExpanded ? 'Hide the text' : 'Read the text'}
							</button>
							{snippetExpanded ? (
								<pre
									id={snippetPanelId}
									className="mt-1.5 p-2 rounded border text-xs-plus font-mono whitespace-pre-wrap break-words max-h-40 overflow-y-auto"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									{susFactor.snippet}
								</pre>
							) : (
								<div
									className="mt-1 text-xs-plus font-mono truncate"
									style={{ color: theme.colors.textDim }}
									title={susFactor.snippet}
								>
									{susFactor.snippet}
								</div>
							)}
						</div>
					)}
				</div>
			)}
		</div>
	);
}
