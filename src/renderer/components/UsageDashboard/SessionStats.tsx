/**
 * SessionStats
 *
 * The "Agent Statistics" section of the Agent Overview tab: the shape of the
 * live agent list. Total agents (with how many ran a query in the selected
 * range), agents in Git repos versus plain folders, Local versus Remote and
 * Hosted (the mode pill's words), and a bar per provider.
 *
 * Everything here describes the agents that exist NOW, except the "active"
 * footnote, which is the one number that moves with the range picker.
 */

import { memo, useMemo } from 'react';
import { Monitor, GitBranch, Folder, Laptop } from 'lucide-react';
import type { Theme, Session, ToolType } from '../../types';
import type { StatsAggregation } from '../../../shared/stats-types';
import { countActiveAgents } from '../../../shared/statsActiveAgents';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { useSettingsStore } from '../../stores/settingsStore';
import { AGENT_MODE_LABELS, agentModeKind } from '../../utils/agentModeLabels';
import { formatNumber } from '../../../shared/formatters';
import { StatCardGrid, type StatCardDatum } from '../widgets';
import { isParentAgent, getSeriesColor } from './chartUtils';
import { ChartCard, HorizontalBarList, type HorizontalBarItem } from './primitives';

interface SessionStatsProps {
	/** Array of all sessions */
	sessions: Session[];
	/** Current theme for styling */
	theme: Theme;
	/** Enable colorblind-friendly colors */
	colorBlindMode?: boolean;
	/**
	 * Aggregated stats for the dashboard's selected range. Only used to report
	 * how many agents actually ran something in that range - omit it and the
	 * Total Agents card simply drops the "N active" footnote.
	 */
	data?: StatsAggregation;
}

export const SessionStats = memo(function SessionStats({
	sessions,
	theme,
	colorBlindMode = false,
	data,
}: SessionStatsProps) {
	// Terminal sessions are not agents anywhere on the dashboard.
	const agentSessions = useMemo(
		() => sessions.filter((s) => s.toolType !== 'terminal'),
		[sessions]
	);

	// A lifted record counts as Hosted only while hosted agents are on, as its mode pill shows it.
	const hostingOn = useSettingsStore((s) => s.federationHostedAgents === true);

	const stats = useMemo(() => {
		const byProvider: Record<string, number> = {};
		let gitRepos = 0;
		let plainFolders = 0;
		const byMode = { local: 0, remote: 0, hosted: 0 };
		let bookmarked = 0;
		let worktreeParents = 0;

		for (const session of agentSessions) {
			byProvider[session.toolType] = (byProvider[session.toolType] || 0) + 1;
			if (session.isGitRepo) gitRepos++;
			else plainFolders++;
			byMode[agentModeKind(session, hostingOn)]++;
			if (session.bookmarked) bookmarked++;
			if (isParentAgent(session, agentSessions)) worktreeParents++;
		}

		return {
			total: agentSessions.length,
			byProvider,
			gitRepos,
			plainFolders,
			byMode,
			bookmarked,
			worktreeParents,
		};
	}, [agentSessions, hostingOn]);

	// Agents that recorded work inside the dashboard's selected range. This
	// moves with the range picker, unlike every other number on this card.
	const activeAgentCount = useMemo(
		() => (data ? countActiveAgents(agentSessions, data.bySessionByDay) : null),
		[agentSessions, data]
	);

	const cards = useMemo((): StatCardDatum[] => {
		const totalCaption = [
			activeAgentCount !== null ? `${formatNumber(activeAgentCount)} active in range` : null,
			stats.bookmarked > 0 ? `${formatNumber(stats.bookmarked)} bookmarked` : null,
		]
			.filter(Boolean)
			.join(' · ');
		return [
			{
				label: 'Total Agents',
				value: stats.total,
				icon: Monitor,
				caption: totalCaption || undefined,
			},
			{
				label: 'Agents in Git Repos',
				value: stats.gitRepos,
				icon: GitBranch,
				caption:
					stats.worktreeParents > 0
						? `${formatNumber(stats.worktreeParents)} with worktrees`
						: undefined,
			},
			{ label: 'Agents in Plain Folders', value: stats.plainFolders, icon: Folder },
			{
				label: `${AGENT_MODE_LABELS.local} Agents`,
				value: stats.byMode.local,
				icon: Laptop,
				caption:
					(['remote', 'hosted'] as const)
						.filter((kind) => stats.byMode[kind] > 0)
						.map((kind) => `${formatNumber(stats.byMode[kind])} ${AGENT_MODE_LABELS[kind]}`)
						.join(' · ') || undefined,
			},
		];
	}, [stats, activeAgentCount]);

	// Busiest provider first. Each row is a PROVIDER, so it is labeled with the
	// provider's name - never one agent's name, even when only one agent uses it.
	const providerItems = useMemo<HorizontalBarItem[]>(
		() =>
			Object.entries(stats.byProvider)
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.map(([provider, count], index) => {
					const displayName = getAgentDisplayName(provider);
					return {
						key: provider as ToolType,
						label: displayName,
						value: count,
						color: getSeriesColor(index, theme, colorBlindMode),
						showSwatch: true,
						valueLabel: formatNumber(count),
						rowTitle: `${displayName}: ${count} ${count === 1 ? 'agent' : 'agents'}`,
					};
				}),
		[stats.byProvider, theme, colorBlindMode]
	);

	return (
		<ChartCard
			theme={theme}
			title="Agent Statistics"
			headingStyle={{ animation: 'card-enter 0.4s ease both' }}
			headerClassName="flex flex-wrap items-center justify-between gap-2 mb-4"
			empty={agentSessions.length === 0}
			emptyMessage="No agents registered"
			emptyHeight={96}
		>
			<div className="mb-6" data-testid="session-stats-cards">
				<StatCardGrid theme={theme} cards={cards} minColumnWidth={180} />
			</div>

			<div className="space-y-3">
				<h4
					className="text-xs font-medium uppercase tracking-wider"
					style={{ color: theme.colors.textDim }}
				>
					Agents by Provider
				</h4>
				<HorizontalBarList
					items={providerItems}
					theme={theme}
					maxValue={Math.max(stats.total, 1)}
					minBarWidthPct={2}
					barHeight={24}
					barOpacity={0.85}
					trackColor={`${theme.colors.border}30`}
					labelClassName="text-sm min-w-0"
					labelTestId="bar-chart-label"
					valueClassName="w-12 text-xs text-right tabular-nums"
					valueStyle={{ color: theme.colors.textDim }}
				/>
			</div>
		</ChartCard>
	);
});

export default SessionStats;
