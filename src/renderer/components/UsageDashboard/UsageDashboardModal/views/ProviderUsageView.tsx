import { useCallback, useMemo, useState, type ComponentType } from 'react';
import type { Theme } from '../../../../types';
import { AntigravityPlanUsage } from '../../AntigravityPlanUsage';
import { ClaudePlanUsage } from '../../ClaudePlanUsage';
import { CodexPlanUsage } from '../../CodexPlanUsage';
import { buildQuotaSummary, mergeQuotaTotals, type QuotaTotals } from '../../footerSummary';
import type { PlanUsagePanelProps } from '../../quota/PlanUsagePanel';
import { QuotaRefreshButton } from '../../quota/quotaPrimitives';
import {
	useAllQuotaSourcesBusy,
	useAvailableQuotaSources,
	type QuotaProviderId,
	type QuotaSource,
} from '../../quota/quotaSources';
import { useQuotaRefreshAction } from '../../quota/useQuotaRefresh';
import { usePublishFooterSummary } from '../../useFooterSummary';
import { DashboardSection } from '../components';
import { DashboardTabPanel } from './DashboardTabPanel';

const SOURCE_PANELS: Record<QuotaProviderId, ComponentType<PlanUsagePanelProps>> = {
	'claude-code': ClaudePlanUsage,
	codex: CodexPlanUsage,
	antigravity: AntigravityPlanUsage,
};

interface ProviderUsageViewProps {
	theme: Theme;
	/** Open the Agents grid narrowed to one account of one provider. */
	onShowAccountAgents?: (toolType: string, accountKey: string) => void;
}

/** The Provider Usage tab: every source with a plan quota, one group each, A to Z. */
export function ProviderUsageView({ theme, onShowAccountAgents }: ProviderUsageViewProps) {
	const sources = useAvailableQuotaSources();
	const [totals, setTotals] = useState<Partial<Record<QuotaProviderId, QuotaTotals>>>({});
	const handleTotalsChange = useCallback(
		(providerId: QuotaProviderId, next: QuotaTotals) =>
			setTotals((prev) => ({ ...prev, [providerId]: next })),
		[]
	);
	usePublishFooterSummary(
		'provider-usage',
		buildQuotaSummary(
			mergeQuotaTotals(
				sources
					.map((source) => totals[source.toolType])
					.filter((entry): entry is QuotaTotals => entry !== undefined)
			)
		)
	);

	// Exactly one control answers Cmd/Ctrl+R: "Refresh all" when there are
	// several groups, the group's own button when there is only one.
	const single = sources.length === 1;

	return (
		<DashboardTabPanel viewMode="provider-usage">
			{sources.length > 1 && <RefreshAllBar sources={sources} theme={theme} />}
			{sources.map((source) => (
				<SourceGroup
					key={source.toolType}
					source={source}
					theme={theme}
					refreshHotkey={single}
					onTotalsChange={handleTotalsChange}
					onShowAccountAgents={onShowAccountAgents}
				/>
			))}
		</DashboardTabPanel>
	);
}

function RefreshAllBar({ sources, theme }: { sources: readonly QuotaSource[]; theme: Theme }) {
	const { isBusy, handleRefresh } = useQuotaRefreshAction({
		refreshing: useAllQuotaSourcesBusy(sources),
		doRefresh: async () => {
			await Promise.all(sources.map((source) => source.sample()));
		},
		refreshHotkey: true,
	});
	return (
		<div className="flex justify-end">
			<QuotaRefreshButton
				theme={theme}
				label="Refresh all"
				onRefresh={handleRefresh}
				isBusy={isBusy}
				testId="provider-usage-refresh-all"
				ariaLabel="Refresh usage for every provider"
				showHotkeyHint
			/>
		</div>
	);
}

interface SourceGroupProps {
	source: QuotaSource;
	theme: Theme;
	refreshHotkey: boolean;
	onTotalsChange: PlanUsagePanelProps['onTotalsChange'];
	onShowAccountAgents?: (toolType: string, accountKey: string) => void;
}

function SourceGroup({
	source,
	theme,
	refreshHotkey,
	onTotalsChange,
	onShowAccountAgents,
}: SourceGroupProps) {
	const { toolType, sectionId, label } = source;
	const Panel = SOURCE_PANELS[toolType];
	const showAccountAgents = useMemo(
		() =>
			onShowAccountAgents
				? (accountKey: string) => onShowAccountAgents(toolType, accountKey)
				: undefined,
		[onShowAccountAgents, toolType]
	);
	return (
		<DashboardSection sectionId={sectionId} chartName={`${label} Usage`}>
			<Panel
				theme={theme}
				refreshHotkey={refreshHotkey}
				onTotalsChange={onTotalsChange}
				onShowAccountAgents={showAccountAgents}
			/>
		</DashboardSection>
	);
}
