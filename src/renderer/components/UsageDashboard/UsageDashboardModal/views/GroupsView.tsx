import type { GroupLike, GroupStatRollup } from '../../../../../shared/statsGroupRollup';
import { GroupOverviewCards } from '../../GroupOverviewCards';
import { DashboardSection } from '../components';
import { DashboardTabPanel } from './DashboardTabPanel';
import type { AgentsBaseViewProps } from './types';

interface GroupsViewProps extends AgentsBaseViewProps {
	/** Left Bar groups, in their stored order. */
	groups: GroupLike[];
	/** Group whose detail modal is open, so its tile renders selected. */
	activeGroupId: string | null;
	/** Open a group's per-agent breakdown modal. */
	onSelectGroup: (rollup: GroupStatRollup) => void;
}

export function GroupsView({
	data,
	theme,
	sessions,
	groups,
	activeGroupId,
	onSelectGroup,
}: GroupsViewProps) {
	return (
		<DashboardTabPanel viewMode="groups">
			<DashboardSection
				sectionId="group-overview-cards"
				chartName="Group Overview"
				style={{ animationDelay: '0ms' }}
			>
				<GroupOverviewCards
					groups={groups}
					sessions={sessions}
					data={data}
					theme={theme}
					activeGroupId={activeGroupId}
					onSelectGroup={onSelectGroup}
				/>
			</DashboardSection>
		</DashboardTabPanel>
	);
}
