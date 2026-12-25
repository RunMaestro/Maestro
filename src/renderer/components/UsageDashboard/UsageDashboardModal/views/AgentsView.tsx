import type { GroupLike } from '../../../../../shared/statsGroupRollup';
import type { Session } from '../../../../types';
import { AgentOverviewCards } from '../../AgentOverviewCards';
import { DashboardSection } from '../components';
import { DashboardTabPanel } from './DashboardTabPanel';
import type { AgentsBaseViewProps } from './types';

interface AgentsViewProps extends AgentsBaseViewProps {
	onShowAgentDetails: (session: Session) => void;
	/** Left Bar groups, used to populate the grid's own group filter dropdown. */
	groups?: GroupLike[];
	/**
	 * Provider-account filter. Owned by the modal rather than by the grid so the
	 * Provider Usage "N agents" chips can select an account and land the user here
	 * already narrowed to it.
	 */
	profileFilter?: string;
	onProfileFilterChange?: (value: string) => void;
}

export function AgentsView({
	data,
	theme,
	sessions,
	onShowAgentDetails,
	groups,
	profileFilter,
	onProfileFilterChange,
}: AgentsViewProps) {
	const hasAgents = sessions.some((session) => session.toolType !== 'terminal');

	return (
		<DashboardTabPanel viewMode="agents">
			<DashboardSection
				sectionId="agent-overview-cards"
				chartName={hasAgents ? 'Agents' : undefined}
				style={{ animationDelay: '0ms' }}
			>
				{hasAgents ? (
					<AgentOverviewCards
						sessions={sessions}
						data={data}
						theme={theme}
						onShowAgentDetails={onShowAgentDetails}
						groups={groups}
						profileFilter={profileFilter}
						onProfileFilterChange={onProfileFilterChange}
					/>
				) : (
					<div
						className="p-6 rounded-lg text-center text-sm"
						style={{
							backgroundColor: theme.colors.bgMain,
							color: theme.colors.textDim,
						}}
					>
						No agents
					</div>
				)}
			</DashboardSection>
		</DashboardTabPanel>
	);
}
