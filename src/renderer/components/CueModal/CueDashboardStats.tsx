/**
 * CueDashboardStats - Top-of-dashboard stat cards: pipelines, total executions
 * (lifetime), average runtime over the recent activity log, agents in pipelines.
 */

import { Activity, Clock, GitFork, Users } from 'lucide-react';
import type { Theme } from '../../types';
import { formatElapsedTime, formatNumber } from '../../../shared/formatters';
import { StatCard } from '../widgets/output/StatCard';

/** GitHub-stars style: lower-case suffix (1k, 1.1k, 10.3k). */
function formatCompactCount(n: number): string {
	return formatNumber(n).replace('K', 'k');
}

interface CueDashboardStatsProps {
	theme: Theme;
	pipelineCount: number;
	executionCount: number;
	/** Average run duration (ms) across the loaded activity log; null when no completed runs. */
	averageRuntimeMs: number | null;
	agentCount: number;
}

export function CueDashboardStats({
	theme,
	pipelineCount,
	executionCount,
	averageRuntimeMs,
	agentCount,
}: CueDashboardStatsProps) {
	return (
		<div className="grid grid-cols-2 md:grid-cols-4 gap-3">
			<StatCard
				theme={theme}
				label="Pipelines"
				value={pipelineCount}
				displayValue={formatCompactCount(pipelineCount)}
				icon={GitFork}
			/>
			<StatCard
				theme={theme}
				label="Total Executions"
				value={executionCount}
				displayValue={formatCompactCount(executionCount)}
				icon={Activity}
			/>
			<StatCard
				theme={theme}
				label="Average Runtime"
				value={averageRuntimeMs ?? 0}
				displayValue={averageRuntimeMs === null ? '-' : formatElapsedTime(averageRuntimeMs)}
				icon={Clock}
			/>
			<StatCard
				theme={theme}
				label="Agents"
				value={agentCount}
				displayValue={formatCompactCount(agentCount)}
				icon={Users}
			/>
		</div>
	);
}
