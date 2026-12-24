/**
 * AntigravityPlanUsage - the Antigravity Usage tab: plan quota per model group.
 *
 * agy keeps one login per computer, so the shared `PlanUsagePanel` draws one
 * account row here, with a five-hour and a weekly bar for each model group.
 */

import { memo } from 'react';
import type { AntigravityUsageSnapshot } from '../../../shared/antigravityUsage';
import { useAntigravityUsageStore } from '../../stores/antigravityUsageStore';
import {
	PlanUsagePanel,
	type PlanUsageConfig,
	type PlanUsagePanelProps,
} from './quota/PlanUsagePanel';
import { quotaAuthStateNeedsLogin } from './quota/useQuotaAccountLogin';

const ANTIGRAVITY_PLAN_CONFIG: PlanUsageConfig<AntigravityUsageSnapshot> = {
	providerId: 'antigravity',
	footerTab: 'antigravity-usage',
	testIdPrefix: 'antigravity-plan',
	providerLabel: 'Antigravity',
	heading: 'Antigravity Plan Usage',
	accountDirPrefix: 'antigravity-cli',
	useSnapshots: () => useAntigravityUsageStore((s) => s.snapshots),
	useBusy: () => useAntigravityUsageStore((s) => s.refreshing || s.sampling),
	sample: () => useAntigravityUsageStore.getState().sample(),
	fetchAgentEnvVars: () => window.maestro.agents.getCustomEnvVars('antigravity'),
	// One fixed account: the snapshot and the agents already name it.
	fetchAccountKeys: () => undefined,
	windows: (snapshot) =>
		snapshot.windows.map(({ id, label, percent, resetsAt }) => ({
			key: id,
			label,
			percent,
			resetsAt,
		})),
	authNotice: (snapshot) =>
		snapshot.authState === 'authenticated'
			? null
			: (snapshot.error ?? 'Antigravity quota is unavailable.'),
	authState: (snapshot) => snapshot.authState,
	loginFixes: (snapshot) => quotaAuthStateNeedsLogin(snapshot.authState),
};

export const AntigravityPlanUsage = memo(function AntigravityPlanUsage(props: PlanUsagePanelProps) {
	return <PlanUsagePanel config={ANTIGRAVITY_PLAN_CONFIG} {...props} />;
});
