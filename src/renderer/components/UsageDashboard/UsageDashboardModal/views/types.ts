import type { StatsAggregation, StatsTimeRange } from '../../../../../shared/stats-types';
import type { Group, Session, Theme } from '../../../../types';
import type { CueSourceTotals } from '../../SourceDistributionChart';
import type { DelegationDay, DelegationTotals } from '../../../../../shared/delegation';
import type { UsageDashboardLayout } from '../types';

export interface DashboardViewBaseProps {
	theme: Theme;
}

export interface StatsViewProps extends DashboardViewBaseProps {
	data: StatsAggregation;
	timeRange: StatsTimeRange;
	colorBlindMode: boolean;
}

export interface OverviewViewProps extends StatsViewProps {
	sessions: Session[];
	/** For the Agents card's shown / hidden split (hidden-group rule). */
	groups: Group[];
	layout: UsageDashboardLayout;
	cueSourceTotals: CueSourceTotals | null;
	/** Interactive vs autonomous split for the SELECTED range. */
	delegationTotals: DelegationTotals | null;
	/** The same split over all retained history - the delegation score is lifetime. */
	lifetimeDelegation: DelegationTotals | null;
}

export interface AgentOverviewViewProps extends StatsViewProps {
	sessions: Session[];
}

export interface AgentsBaseViewProps extends DashboardViewBaseProps {
	data: StatsAggregation;
	sessions: Session[];
}

export interface ActivityViewProps extends StatsViewProps {
	/** Per-day interactive vs delegated series for the selected range. */
	delegationByDay: DelegationDay[];
	/** First local day Cue statistics cover, or null when unknown or Cue is off. */
	cueStatsSince?: string | null;
}

export interface AutoRunViewProps extends DashboardViewBaseProps {
	data: StatsAggregation;
	timeRange: StatsTimeRange;
	layout: UsageDashboardLayout;
}
