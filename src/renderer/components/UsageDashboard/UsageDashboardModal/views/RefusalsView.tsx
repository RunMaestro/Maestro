import type { StatsTimeRange } from '../../../../../shared/stats-types';
import type { Theme } from '../../../../types';
import { RefusalsPanel } from '../../RefusalsPanel';
import { DashboardSection } from '../components';
import { DashboardTabPanel } from './DashboardTabPanel';

interface RefusalsViewProps {
	timeRange: StatsTimeRange;
	theme: Theme;
}

export function RefusalsView({ timeRange, theme }: RefusalsViewProps) {
	return (
		<DashboardTabPanel viewMode="refusals">
			<DashboardSection sectionId="refusal-stats" chartName="Refusals" theme={theme}>
				<RefusalsPanel timeRange={timeRange} theme={theme} />
			</DashboardSection>
		</DashboardTabPanel>
	);
}
