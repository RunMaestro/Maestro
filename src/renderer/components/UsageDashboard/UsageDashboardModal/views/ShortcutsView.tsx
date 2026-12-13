import type { StatsTimeRange } from '../../../../../shared/stats-types';
import type { Theme } from '../../../../types';
import { KeyboardStats } from '../../KeyboardStats';
import { DashboardSection } from '../components';
import { DashboardTabPanel } from './DashboardTabPanel';

interface ShortcutsViewProps {
	timeRange: StatsTimeRange;
	theme: Theme;
}

export function ShortcutsView({ timeRange, theme }: ShortcutsViewProps) {
	return (
		<DashboardTabPanel viewMode="shortcuts">
			<DashboardSection sectionId="keyboard-stats" chartName="Keyboard Shortcuts" theme={theme}>
				<KeyboardStats timeRange={timeRange} theme={theme} />
			</DashboardSection>
		</DashboardTabPanel>
	);
}
