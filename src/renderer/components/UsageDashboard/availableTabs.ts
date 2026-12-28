/**
 * Which tabs the Usage Dashboard offers right now.
 *
 * The dashboard draws from this, and `maestro-cli open usage-dashboard --tab`
 * checks it before opening. One rule, so the CLI never reports a tab the
 * dashboard then swaps for Overview.
 */

import { useSettingsStore } from '../../stores/settingsStore';
import type { UsageDashboardViewMode } from '../../types';
import { hasAnyQuotaDetails, QUOTA_SOURCES } from './quota/quotaSources';
import { BASE_VIEW_MODE_TABS } from './UsageDashboardModal/constants';
import type { UsageDashboardTab } from './UsageDashboardModal/types';

export interface UsageDashboardTabAvailability {
	cueTabEnabled: boolean;
	/** Whether any provider has a plan-quota reading to draw. */
	hasProviderUsage: boolean;
}

export function buildUsageDashboardTabs({
	cueTabEnabled,
	hasProviderUsage,
}: UsageDashboardTabAvailability): UsageDashboardTab[] {
	const tabs: UsageDashboardTab[] = [];
	for (const tab of BASE_VIEW_MODE_TABS) {
		tabs.push(tab);
		if (tab.value === 'models' && hasProviderUsage) {
			tabs.push({ value: 'provider-usage', label: 'Providers' });
		}
		if (tab.value === 'autorun' && cueTabEnabled) {
			tabs.push({ value: 'cue', label: 'Cue' });
		}
	}
	return tabs;
}

/** Whether the dashboard, opened now, would offer `mode`. */
export function isUsageDashboardTabAvailable(mode: UsageDashboardViewMode): boolean {
	const { usageStats, maestroCue } = useSettingsStore.getState().encoreFeatures;
	return buildUsageDashboardTabs({
		cueTabEnabled: usageStats && maestroCue,
		hasProviderUsage: usageStats && hasAnyQuotaDetails(),
	}).some((tab) => tab.value === mode);
}

/**
 * Load the saved plan readings the Providers tab depends on. The stores fill on
 * demand, so before the first load a tab with readings on disk looks absent.
 */
export async function loadUsageDashboardTabData(mode: UsageDashboardViewMode): Promise<void> {
	if (mode !== 'provider-usage') return;
	await Promise.all(
		QUOTA_SOURCES.filter((source) => !source.isLoaded()).map((source) => source.load())
	);
}
