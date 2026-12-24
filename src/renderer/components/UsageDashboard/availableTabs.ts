/**
 * Which tabs the Usage Dashboard offers right now.
 *
 * The dashboard draws from this, and `maestro-cli open usage-dashboard --tab`
 * checks it before opening. One rule, so the CLI never reports a tab the
 * dashboard then swaps for Overview.
 */

import { useAntigravityUsageStore } from '../../stores/antigravityUsageStore';
import { useClaudeUsageStore } from '../../stores/claudeUsageStore';
import { useCodexUsageStore } from '../../stores/codexUsageStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { UsageDashboardViewMode } from '../../types';
import {
	hasUsefulAnthropicQuotaDetails,
	hasUsefulAntigravityQuotaDetails,
	hasUsefulCodexQuotaDetails,
} from '../../../shared/usageQuota';
import { BASE_VIEW_MODE_TABS } from './UsageDashboardModal/constants';
import type { UsageDashboardTab } from './UsageDashboardModal/types';

export interface UsageDashboardTabAvailability {
	cueTabEnabled: boolean;
	hasAnthropicUsageDetails: boolean;
	hasCodexUsageDetails: boolean;
	hasAntigravityUsageDetails: boolean;
}

export function buildUsageDashboardTabs({
	cueTabEnabled,
	hasAnthropicUsageDetails,
	hasCodexUsageDetails,
	hasAntigravityUsageDetails,
}: UsageDashboardTabAvailability): UsageDashboardTab[] {
	const tabs: UsageDashboardTab[] = [];
	for (const tab of BASE_VIEW_MODE_TABS) {
		tabs.push(tab);
		if (tab.value === 'autorun' && cueTabEnabled) {
			tabs.push({ value: 'cue', label: 'Cue' });
		}
	}
	if (hasAnthropicUsageDetails) {
		tabs.push({ value: 'anthropic-usage', label: 'Anthropic Usage' });
	}
	if (hasCodexUsageDetails) {
		tabs.push({ value: 'codex-usage', label: 'OpenAI Usage' });
	}
	if (hasAntigravityUsageDetails) {
		tabs.push({ value: 'antigravity-usage', label: 'Antigravity Usage' });
	}
	return tabs;
}

/** Whether the dashboard, opened now, would offer `mode`. */
export function isUsageDashboardTabAvailable(mode: UsageDashboardViewMode): boolean {
	const { usageStats, maestroCue } = useSettingsStore.getState().encoreFeatures;
	return buildUsageDashboardTabs({
		cueTabEnabled: usageStats && maestroCue,
		hasAnthropicUsageDetails:
			usageStats &&
			Object.values(useClaudeUsageStore.getState().snapshots).some(hasUsefulAnthropicQuotaDetails),
		hasCodexUsageDetails:
			usageStats &&
			Object.values(useCodexUsageStore.getState().snapshots).some(hasUsefulCodexQuotaDetails),
		hasAntigravityUsageDetails:
			usageStats &&
			Object.values(useAntigravityUsageStore.getState().snapshots).some(
				hasUsefulAntigravityQuotaDetails
			),
	}).some((tab) => tab.value === mode);
}

/**
 * Load the saved plan readings a quota tab depends on. The stores fill on
 * demand, so before the first load a tab with readings on disk looks absent.
 */
export async function loadUsageDashboardTabData(mode: UsageDashboardViewMode): Promise<void> {
	const store =
		mode === 'anthropic-usage'
			? useClaudeUsageStore
			: mode === 'codex-usage'
				? useCodexUsageStore
				: mode === 'antigravity-usage'
					? useAntigravityUsageStore
					: null;
	if (store && !store.getState().loaded) await store.getState().refresh();
}
