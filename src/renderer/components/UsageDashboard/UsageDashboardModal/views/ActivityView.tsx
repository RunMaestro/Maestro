import { useSettingsStore } from '../../../../stores/settingsStore';
import { ActivityHeatmap } from '../../ActivityHeatmap';
import { AutoDriveStats } from '../../AutoDriveStats';
import { DelegationTrendChart } from '../../DelegationTrendChart';
import { DurationTrendsChart } from '../../DurationTrendsChart';
import { PianolaStats } from '../../PianolaStats';
import { PromptCadenceStats } from '../../PromptCadenceStats';
import { DashboardSection } from '../components';
import { DashboardTabPanel } from './DashboardTabPanel';
import type { ActivityViewProps } from './types';

export function ActivityView({
	data,
	timeRange,
	theme,
	colorBlindMode,
	delegationByDay,
	cueStatsSince,
}: ActivityViewProps) {
	const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures.pianola);
	return (
		<DashboardTabPanel viewMode="activity">
			<DashboardSection
				sectionId="prompt-cadence"
				chartName="Prompts"
				style={{ animationDelay: '0ms' }}
			>
				<PromptCadenceStats cadence={data.prompts} theme={theme} />
			</DashboardSection>

			<DashboardSection
				sectionId="delegation-trend"
				chartName="Interactive vs Delegated"
				style={{ minHeight: '280px', animationDelay: '0ms' }}
			>
				<DelegationTrendChart
					days={delegationByDay}
					dayWindow={data.window}
					cueStatsSince={cueStatsSince}
					theme={theme}
					colorBlindMode={colorBlindMode}
				/>
			</DashboardSection>

			{pianolaEnabled && (
				<DashboardSection sectionId="pianola" chartName="Pianola" style={{ animationDelay: '0ms' }}>
					<PianolaStats timeRange={timeRange} theme={theme} />
				</DashboardSection>
			)}

			<DashboardSection
				sectionId="auto-drive"
				chartName="Auto Drive"
				style={{ animationDelay: '0ms' }}
			>
				<AutoDriveStats timeRange={timeRange} theme={theme} />
			</DashboardSection>

			<DashboardSection
				sectionId="activity-heatmap"
				chartName="Activity Heatmap"
				style={{ minHeight: '300px', animationDelay: '0ms' }}
			>
				<ActivityHeatmap data={data} theme={theme} colorBlindMode={colorBlindMode} />
			</DashboardSection>

			<DashboardSection
				sectionId="duration-trends"
				chartName="Duration Trends"
				style={{ minHeight: '280px', animationDelay: '50ms' }}
			>
				<DurationTrendsChart data={data} theme={theme} colorBlindMode={colorBlindMode} />
			</DashboardSection>
		</DashboardTabPanel>
	);
}
