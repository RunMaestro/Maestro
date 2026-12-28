/** How long a request waits for a user decision before auto-denying (ms). */
export const RELAY_DECISION_TIMEOUT_MS = 300_000;

/** Metadata-only view of the permission relay registry, never tool inputs or tokens. */
export interface PendingPermissionSnapshot {
	version: number;
	processIds: string[];
	/** Native UI reconciliation only; no question bodies or tokens. */
	requestIds?: string[];
}
