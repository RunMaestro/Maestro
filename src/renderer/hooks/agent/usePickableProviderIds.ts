import { useMemo } from 'react';
import type { AgentId } from '../../../shared/agentIds';
import { PICKABLE_AGENT_IDS } from '../../../shared/agentMetadata';
import { enabledProviderIds } from '../../../shared/providerEncoreGate';
import { useSettingsStore } from '../../stores/settingsStore';

/**
 * The providers a picker may offer now, in picker order: `PICKABLE_AGENT_IDS`
 * without those a switched-off Encore Feature gates. Detection filters its own
 * results in the main process; this covers a picker that lists the registry
 * itself, or that reads a detection result from before the feature was toggled.
 */
export function usePickableProviderIds(): AgentId[] {
	const encoreFeatures = useSettingsStore((s) => s.encoreFeatures);
	return useMemo(() => enabledProviderIds(PICKABLE_AGENT_IDS, encoreFeatures), [encoreFeatures]);
}
