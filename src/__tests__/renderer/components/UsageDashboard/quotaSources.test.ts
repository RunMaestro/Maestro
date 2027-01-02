import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildUsageDashboardTabs } from '../../../../renderer/components/UsageDashboard/availableTabs';
import { mergeQuotaTotals } from '../../../../renderer/components/UsageDashboard/footerSummary';
import {
	hasAnyQuotaDetails,
	QUOTA_SOURCES,
} from '../../../../renderer/components/UsageDashboard/quota/quotaSources';
import { useAntigravityUsageStore } from '../../../../renderer/stores/antigravityUsageStore';
import { useClaudeUsageStore } from '../../../../renderer/stores/claudeUsageStore';
import { useCodexUsageStore } from '../../../../renderer/stores/codexUsageStore';
import { resolveUiSurface } from '../../../../shared/uiSurfaces';

const STORES = [useAntigravityUsageStore, useClaudeUsageStore, useCodexUsageStore];
const reset = () => STORES.forEach((store) => store.getState().__resetForTests());

describe('QUOTA_SOURCES', () => {
	beforeEach(reset);
	afterEach(reset);

	it('lists the sources alphabetically by name', () => {
		const labels = QUOTA_SOURCES.map((source) => source.label);
		expect(labels).toEqual(['Anthropic', 'Antigravity', 'OpenAI']);
	});

	it('reports a source only once it has a reading worth drawing', () => {
		expect(hasAnyQuotaDetails()).toBe(false);
		useAntigravityUsageStore.getState().setSnapshots({
			'/home/me/.gemini/antigravity-cli': {
				accountKey: '/home/me/.gemini/antigravity-cli',
				sampledAt: '2026-12-24T12:00:00.000Z',
				authState: 'authenticated',
				windows: [
					{
						id: 'gemini-weekly',
						label: 'Gemini (weekly)',
						percent: 26.1,
						resetsAt: '2026-12-29T12:00:00.000Z',
					},
				],
			},
		});
		const available = QUOTA_SOURCES.filter((source) => source.hasDetails());
		expect(available.map((source) => source.toolType)).toEqual(['antigravity']);
		expect(hasAnyQuotaDetails()).toBe(true);
	});

	it('wakes a subscriber when its store changes, and stops after unsubscribe', () => {
		const codex = QUOTA_SOURCES.find((source) => source.toolType === 'codex')!;
		const listener = vi.fn();
		const unsubscribe = codex.subscribe(listener);
		useCodexUsageStore.getState().setSnapshots({});
		expect(listener).toHaveBeenCalledOnce();
		unsubscribe();
		useCodexUsageStore.getState().setSnapshots({});
		expect(listener).toHaveBeenCalledOnce();
	});
});

describe('buildUsageDashboardTabs', () => {
	it('offers one Providers tab, and only with a reading', () => {
		const ids = (hasProviderUsage: boolean) =>
			buildUsageDashboardTabs({ cueTabEnabled: false, hasProviderUsage }).map((tab) => tab.value);
		expect(ids(false)).not.toContain('provider-usage');
		expect(ids(true).filter((id) => id.endsWith('-usage'))).toEqual(['provider-usage']);
	});

	it('puts Providers directly after Models', () => {
		const labels = buildUsageDashboardTabs({ cueTabEnabled: true, hasProviderUsage: true }).map(
			(tab) => tab.label
		);
		expect(labels[labels.indexOf('Models') + 1]).toBe('Providers');
	});

	it('lists the tabs in the order the CLI surface registry does', () => {
		const ids = buildUsageDashboardTabs({ cueTabEnabled: true, hasProviderUsage: true }).map(
			(tab) => tab.value
		);
		expect(resolveUiSurface('usage-dashboard')!.tabs!.map((tab) => tab.id)).toEqual(ids);
	});
});

describe('mergeQuotaTotals', () => {
	it('adds the counts and keeps the tightest window and the newest reading', () => {
		expect(
			mergeQuotaTotals([
				{ accounts: 3, agents: 31, needsLogin: 1, peakPercent: 40, sampledAtMs: 100 },
				{ accounts: 1, agents: 0, needsLogin: 0, peakPercent: null, sampledAtMs: null },
				{ accounts: 2, agents: 9, needsLogin: 1, peakPercent: 96, sampledAtMs: 50 },
			])
		).toEqual({ accounts: 6, agents: 40, needsLogin: 2, peakPercent: 96, sampledAtMs: 100 });
	});

	it('says nothing was sampled when nothing was', () => {
		expect(mergeQuotaTotals([])).toEqual({
			accounts: 0,
			agents: 0,
			needsLogin: 0,
			peakPercent: null,
			sampledAtMs: null,
		});
	});
});
