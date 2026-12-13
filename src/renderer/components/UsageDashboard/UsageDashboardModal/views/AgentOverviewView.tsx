import { AgentCountTrendChart } from '../../AgentCountTrendChart';
import { AgentUsageChart } from '../../AgentUsageChart';
import { SessionStats } from '../../SessionStats';
import { WorktreeAnalytics } from '../../WorktreeAnalytics';
import { DashboardSection } from '../components';
import { DashboardTabPanel } from './DashboardTabPanel';
import type { AgentOverviewViewProps } from './types';

export function AgentOverviewView({
	data,
	timeRange,
	theme,
	colorBlindMode,
	sessions,
}: AgentOverviewViewProps) {
	return (
		<DashboardTabPanel viewMode="agent-overview">
			<DashboardSection
				sectionId="session-stats"
				chartName="Agent Statistics"
				style={{ animationDelay: '0ms' }}
			>
				<SessionStats
					sessions={sessions}
					data={data}
					theme={theme}
					colorBlindMode={colorBlindMode}
				/>
			</DashboardSection>

			<DashboardSection
				sectionId="agent-count-trend"
				chartName="Agents Over Time"
				style={{ minHeight: '200px', animationDelay: '15ms' }}
			>
				<AgentCountTrendChart sessions={sessions} timeRange={timeRange} theme={theme} />
			</DashboardSection>

			{sessions.some((session) => !!session.parentSessionId) && (
				<DashboardSection
					sectionId="worktree-analytics"
					chartName="Worktree Analytics"
					style={{ animationDelay: '25ms' }}
				>
					<WorktreeAnalytics sessions={sessions} data={data} theme={theme} />
				</DashboardSection>
			)}

			<DashboardSection
				sectionId="agent-usage"
				chartName="Agent Usage"
				style={{ minHeight: '280px', animationDelay: '50ms' }}
			>
				<AgentUsageChart
					data={data}
					timeRange={timeRange}
					theme={theme}
					colorBlindMode={colorBlindMode}
					sessions={sessions}
				/>
			</DashboardSection>
		</DashboardTabPanel>
	);
}
