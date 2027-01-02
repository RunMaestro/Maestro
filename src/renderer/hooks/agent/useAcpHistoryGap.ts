import { acpSnapshotKey, type CapabilityAgent } from '../../../shared/acp/capabilities';
import { acpHistoryGap, type AcpHistoryGap } from '../../../shared/acp/history';
import { useCapabilitySnapshotStore } from '../../stores/capabilitySnapshotStore';

/** Why this agent's earlier sessions cannot be listed. Follows what the agent reports. */
export function useAcpHistoryGap(
	agent: CapabilityAgent | null | undefined
): AcpHistoryGap | undefined {
	const snapshotKey = acpSnapshotKey(agent);
	const negotiated = useCapabilitySnapshotStore((s) =>
		snapshotKey ? s.capabilitySnapshots[snapshotKey]?.acp?.negotiated : undefined
	);
	return acpHistoryGap(agent, negotiated);
}
