export type ManagedQueueHandoffReleaser = (
	sessionId: string,
	tabId: string,
	outcome: {
		failed: boolean;
		managedQueue: {
			dispatchId: string;
			generation: string;
			targetSessionIds: string[];
		};
	}
) => void | Promise<void>;

let releaseManagedQueueHandoff: ManagedQueueHandoffReleaser | null = null;

/**
 * Leaf registry decoupling `crossAgentConsultHold` from `crossAgentHandoff`
 * so neither creates a circular import through `useCrossAgentDispatch`.
 */
export function registerManagedQueueHandoffReleaser(releaser: ManagedQueueHandoffReleaser): void {
	releaseManagedQueueHandoff = releaser;
}

export function getManagedQueueHandoffReleaser(): ManagedQueueHandoffReleaser | null {
	return releaseManagedQueueHandoff;
}
