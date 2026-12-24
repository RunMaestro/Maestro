import { useMemo, type ComponentType } from 'react';
import type { Theme, UsageDashboardViewMode as ViewMode } from '../../../../types';
import { AntigravityPlanUsage } from '../../AntigravityPlanUsage';
import { ClaudePlanUsage } from '../../ClaudePlanUsage';
import { CodexPlanUsage } from '../../CodexPlanUsage';
import type { PlanUsagePanelProps } from '../../quota/PlanUsagePanel';
import { DashboardSection } from '../components';
import type { SectionId } from '../sections';
import { DashboardTabPanel } from './DashboardTabPanel';

/** The dashboard tabs this view draws, one per provider with a plan quota. */
export type QuotaViewMode = 'anthropic-usage' | 'codex-usage' | 'antigravity-usage';

export function isQuotaViewMode(mode: ViewMode): mode is QuotaViewMode {
	return mode in PROVIDER_CONFIG;
}

interface ProviderQuotaUsageViewProps {
	viewMode: QuotaViewMode;
	theme: Theme;
	/**
	 * Open the Agents grid narrowed to one account. Curried with this view's own
	 * provider id, since a quota row only ever names an account within it.
	 */
	onShowAccountAgents?: (toolType: string, accountKey: string) => void;
}

/**
 * Only providers with a native plan-quota contract get a view. Grok (and every
 * other provider) is deliberately absent: its quota is unavailable, which is
 * shown by having no tab rather than a panel reading zero or unlimited.
 */
const PROVIDER_CONFIG: Record<
	QuotaViewMode,
	{
		sectionId: SectionId;
		chartName: string;
		/** Agent `toolType` these quota rows describe, for the account filter. */
		toolType: string;
		Component: ComponentType<PlanUsagePanelProps>;
	}
> = {
	'anthropic-usage': {
		sectionId: 'anthropic-usage',
		chartName: 'Anthropic Usage',
		toolType: 'claude-code',
		Component: ClaudePlanUsage,
	},
	'codex-usage': {
		sectionId: 'codex-usage',
		chartName: 'OpenAI Usage',
		toolType: 'codex',
		Component: CodexPlanUsage,
	},
	'antigravity-usage': {
		sectionId: 'antigravity-usage',
		chartName: 'Antigravity Usage',
		toolType: 'antigravity',
		Component: AntigravityPlanUsage,
	},
};

export function ProviderQuotaUsageView({
	viewMode,
	theme,
	onShowAccountAgents,
}: ProviderQuotaUsageViewProps) {
	const { sectionId, chartName, toolType, Component } = PROVIDER_CONFIG[viewMode];
	const showAccountAgents = useMemo(
		() =>
			onShowAccountAgents
				? (accountKey: string) => onShowAccountAgents(toolType, accountKey)
				: undefined,
		[onShowAccountAgents, toolType]
	);

	return (
		<DashboardTabPanel viewMode={viewMode}>
			<DashboardSection sectionId={sectionId} chartName={chartName}>
				{/*
				 * `refreshHotkey` claims Cmd/Ctrl+R for this panel's Refresh. It is
				 * opt-in rather than automatic because only the panel the user is
				 * LOOKING at may answer the chord, and this view renders exactly one
				 * provider at a time - which is what makes the claim unambiguous here.
				 */}
				<Component theme={theme} refreshHotkey onShowAccountAgents={showAccountAgents} />
			</DashboardSection>
		</DashboardTabPanel>
	);
}
