/**
 * The renderer's mirror of main's capability snapshots: what detection, spawn errors
 * and ACP handshakes last said about each agent.
 *
 * A small store of its own, so a capability check does not load the agent store with
 * the spawn, queue and retry code behind it.
 */

import { create } from 'zustand';
import type {
	AgentCapabilitiesSnapshot,
	AgentCapabilitiesSnapshotMap,
} from '../../shared/agentCapabilities';
import { buildSnapshotKey } from '../../shared/agentCapabilities';
import { setAcpRecordSource } from '../../shared/acp/capabilities';

export interface CapabilitySnapshotStore {
	/**
	 * Persisted capability snapshots mirrored from the main process. Key is `agentId`
	 * (local) or `agentId:remoteUuid` (SSH); one ACP agent has its own launch identity
	 * as the `agentId` (`acpSnapshotKey()`).
	 */
	capabilitySnapshots: AgentCapabilitiesSnapshotMap;
	/** True once `loadCapabilitySnapshots()` has fetched the initial map. */
	capabilitySnapshotsLoaded: boolean;

	/** Start the live subscription and fetch all persisted snapshots from main. */
	loadCapabilitySnapshots: () => Promise<void>;

	/** Look up a snapshot by agent id (and optional SSH remote uuid). */
	getCapabilitySnapshot: (
		agentId: string,
		remoteId?: string
	) => AgentCapabilitiesSnapshot | undefined;
}

/**
 * Holds the unsubscribe handle for the snapshot-updated IPC bridge so we don't register
 * multiple listeners if `loadCapabilitySnapshots()` runs more than once.
 */
let snapshotUnsubscribe: (() => void) | null = null;

export const useCapabilitySnapshotStore = create<CapabilitySnapshotStore>()((set, get) => ({
	capabilitySnapshots: {},
	capabilitySnapshotsLoaded: false,

	loadCapabilitySnapshots: async () => {
		// Subscribe before the fetch: a snapshot main writes while the fetch is on its way
		// would otherwise reach nobody.
		snapshotUnsubscribe?.();
		snapshotUnsubscribe = window.maestro.agents.onSnapshotUpdated((payload) => {
			const next = { ...get().capabilitySnapshots };
			if (payload.snapshot === null) {
				delete next[payload.key];
			} else {
				next[payload.key] = payload.snapshot;
			}
			set({ capabilitySnapshots: next });
		});

		// Always flip `loaded` true so the UI never gets stuck on "Loading…"
		// when the IPC call rejects (renderer disposal, main-process crash).
		// Errors still bubble up so Sentry / ErrorBoundary can record them.
		try {
			set({ capabilitySnapshots: await window.maestro.agents.getAllSnapshots() });
		} finally {
			set({ capabilitySnapshotsLoaded: true });
		}
	},

	getCapabilitySnapshot: (agentId, remoteId) => {
		// Delegate to the shared key builder so this never drifts from the
		// main-process snapshot store's key format.
		return get().capabilitySnapshots[buildSnapshotKey(agentId, remoteId)];
	},
}));

setAcpRecordSource(
	(snapshotKey) => useCapabilitySnapshotStore.getState().capabilitySnapshots[snapshotKey]?.acp
);
