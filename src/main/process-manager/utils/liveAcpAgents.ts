/**
 * `acp` agent processes that no turn in `ProcessManager` stands for: one that answered and is
 * still ending, and one that only answers a question about its history or connection. Quitting
 * the app must stop these too.
 */

import type { TurnHandle } from '../../../shared/maestro-lib/run/start-turn';

const live = new Set<() => void>();

/** Remember how to stop this process at once, until it has ended. */
export function trackAcpAgent({ done }: Pick<TurnHandle, 'done'>, stopNow: () => void): void {
	live.add(stopNow);
	void done.then(() => live.delete(stopNow));
}

export function stopLiveAcpAgents(): void {
	for (const stopNow of live) stopNow();
	live.clear();
}
