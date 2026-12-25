/**
 * antigravityUsageStore - renderer-side mirror of the Antigravity quota
 * snapshot. Main runs `agy usage`; the renderer only pulls the result.
 */

import type { AntigravityUsageSnapshot } from '../../shared/antigravityUsage';
import { createQuotaSnapshotStore } from './quotaSnapshotStore';

export const useAntigravityUsageStore = createQuotaSnapshotStore<AntigravityUsageSnapshot>({
	fetchSnapshots: () => window.maestro.agents.getAntigravityUsageSnapshots(),
	sampleOnMain: () => window.maestro.agents.refreshAntigravityUsageSnapshots(),
});
