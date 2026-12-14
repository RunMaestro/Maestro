import { AutoRunStats } from '../../AutoRunStats';
import { LongestAutoRunsTable } from '../../LongestAutoRunsTable';
import { PercentilesCard } from '../../PercentilesCard';
import { TasksByHourChart } from '../../TasksByHourChart';
import { WizardStats } from '../../WizardStats';
import { DashboardSection } from '../components';
import { DashboardTabPanel } from './DashboardTabPanel';
import type { AutoRunViewProps } from './types';

export function AutoRunView({ data, timeRange, theme }: AutoRunViewProps) {
	return (
		<DashboardTabPanel viewMode="autorun">
			<DashboardSection
				sectionId="autorun-stats"
				chartName="Auto Run Stats"
				style={{ animationDelay: '0ms' }}
			>
				<AutoRunStats timeRange={timeRange} theme={theme} />
			</DashboardSection>

			{/* Wizard: what the /wizard conversations cost and produced.
			    Sits right under the Auto Run totals because it is the
			    upstream half of the same story - the wizard writes the
			    documents Auto Run then executes. */}
			<DashboardSection
				sectionId="wizard-stats"
				chartName="Wizard Stats"
				style={{ animationDelay: '25ms' }}
			>
				<WizardStats timeRange={timeRange} theme={theme} />
			</DashboardSection>

			<DashboardSection
				sectionId="autorun-task-percentiles"
				chartName="Auto Run Agent Turn Duration Percentiles"
				style={{ animationDelay: '50ms' }}
			>
				{/* Per agent TURN (one invocation on a document), not per checkbox:
				    the tiles above count checkboxes, this reads auto_run_tasks. */}
				<PercentilesCard
					theme={theme}
					title="Agent Turn Duration Percentiles"
					unitLabel="agent turns"
					distribution={data.autoRunTaskDurationPercentiles}
				/>
			</DashboardSection>

			<DashboardSection
				sectionId="tasks-by-hour"
				chartName="Agent Turns by Time of Day"
				style={{ animationDelay: '100ms' }}
			>
				<TasksByHourChart timeRange={timeRange} theme={theme} />
			</DashboardSection>

			<DashboardSection
				sectionId="longest-autoruns"
				chartName="Longest Auto Runs"
				style={{ animationDelay: '200ms' }}
			>
				<LongestAutoRunsTable timeRange={timeRange} theme={theme} />
			</DashboardSection>
		</DashboardTabPanel>
	);
}
