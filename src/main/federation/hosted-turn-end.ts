/**
 * What this computer does when a hosted agent's chat turn ends. The turn ran on the agent's
 * Federation host, so no process exits here: the peer mirror's turn events stand in for the exit a
 * local or SSH agent's turn has (`process-listeners/exit-listener.ts`, `useAgentExitListener.ts`).
 *
 * - Cue: `agent.completed` subscriptions on the agent fire.
 * - Usage Dashboard: the turn is recorded as one query.
 *
 * **One turn, one computer.** Several computers can hold the same hosted agent, and each hears
 * every turn. Both effects happen on the computer the message was SENT from (`sentFrom` of the
 * turn's user entry), which is where an SSH agent's turn would have exited. A turn sent from
 * another computer, or typed on the host itself, is that computer's. A host too old to name the
 * sender cannot tell them apart: Cue then fires here (a missed chain is worse than a second one),
 * and no query is recorded.
 *
 * **One turn, one time.** Only an outcome that closes a turn this feed saw open counts, so a
 * repeated outcome does nothing. A turn whose events were lost (`gap`) is dropped: its outcome
 * never comes.
 *
 * Runs this computer starts on the host outside a tab (Cue runs, plugins, group chat) send no turn
 * events, so a Cue run cannot set itself off here.
 */

import { findLiftedAgent } from '../../shared/maestro-lib/agents/lift-pointer';
import type { MirrorPush, MirroredPeerAddress } from '../../shared/maestro-lib/client/peer-mirror';
import { normalizeOriginHost } from '../../shared/maestro-lib/client/types';
import type { LogEntryRecord } from '../../shared/maestro-lib/store/transcript';
import type { QueryEvent } from '../../shared/stats-types';
import {
	drainTurnUsage,
	recordTurnUsage,
	turnUsageStatsFields,
} from '../../shared/turnUsageLedger';
import type { AgentCompletionData } from '../cue/cue-types';
import { cueStatusForTurn } from '../cue/cue-turn-status';
import { buildProcessSessionId } from '../dispatch-callbacks/dispatch-callback-registry';

/** The fields of a stored agent the feed reads. */
export interface HostedTurnAgent {
	id: string;
	liftedTo?: unknown;
	toolType?: string;
	projectRoot?: string;
	cwd?: string;
	parentSessionId?: string;
}

export interface HostedTurnEndDeps {
	/** This computer's name, as it stamps the messages it sends (`os.hostname()`). */
	thisComputer: string;
	readAgents(): readonly HostedTurnAgent[];
	/**
	 * The `sentFrom` of the tab's newest user entry on the host. Asked only for a turn whose message
	 * this computer did not hear (the link came up while it ran).
	 */
	readLastSender(
		peer: MirroredPeerAddress,
		agentId: string,
		tabId: string
	): Promise<string | undefined>;
	/** The Cue engine, or null while Cue is switched off. */
	cue(): {
		hasCompletionSubscribers(agentId: string): boolean;
		notifyAgentCompleted(agentId: string, data: AgentCompletionData): void;
	} | null;
	recordQuery(event: Omit<QueryEvent, 'id'>): void;
}

/** The computer that sent the newest user message of a transcript, when its host names it. */
export function lastSenderIn(entries: readonly LogEntryRecord[] | undefined): string | undefined {
	return entries?.findLast((entry) => entry.source === 'user')?.sentFrom;
}

interface TabTurn {
	/** The open turn, from its `started` to its `outcome`. */
	open?: { startedAt: number; sender?: string; sawUser: boolean; answered: boolean };
	/** The sender of a message whose turn has not started yet. */
	nextSender?: string;
	/** True when a `user` event arrived for the next turn (even if `sentFrom` was absent). */
	nextSawUser?: boolean;
	/** The sender of the last turn: a retry the host starts itself carries no new message. */
	lastSender?: string;
}

export interface HostedTurnEndFeed {
	/** Take one mirror push. `remoteId` is the SSH remote the peer is reached on, when known. */
	take(push: MirrorPush, remoteId?: string): Promise<void>;
}

export function createHostedTurnEndFeed(deps: HostedTurnEndDeps): HostedTurnEndFeed {
	const tabs = new Map<string, TabTurn>();
	const thisComputer = normalizeOriginHost(deps.thisComputer);

	return {
		async take(push, remoteId) {
			if (push.event.type !== 'turn') return;
			const { agentId, tabId, event } = push.event;
			const local = findLiftedAgent(deps.readAgents(), push.peerId, agentId, remoteId);
			if (!local) return;
			const processId = buildProcessSessionId(local.id, tabId);
			let tab = tabs.get(processId);
			if (!tab) tabs.set(processId, (tab = {}));

			switch (event.kind) {
				case 'user': {
					const sender = normalizeOriginHost(event.entry.sentFrom);
					// A send from here opens the turn before the host echoes its message. A later message
					// inside the turn is a steer, and does not change whose turn it is.
					if (!tab.open) {
						tab.nextSender = sender;
						tab.nextSawUser = true;
					} else if (!tab.open.sawUser) {
						tab.open.sender = sender;
						tab.open.sawUser = true;
					}
					return;
				}
				case 'started':
					drainTurnUsage(processId);
					tab.open = {
						startedAt: event.at,
						sender: tab.nextSender,
						sawUser: tab.nextSawUser === true,
						answered: false,
					};
					tab.nextSender = undefined;
					tab.nextSawUser = undefined;
					return;
				case 'text':
					if (tab.open) tab.open.answered = true;
					return;
				case 'thinking':
					if (tab.open && event.answer) tab.open.answered = true;
					return;
				case 'usage':
					if (tab.open) recordTurnUsage(processId, event.usage);
					return;
				case 'gap':
					drainTurnUsage(processId);
					tabs.delete(processId);
					return;
				case 'outcome':
					break;
				default:
					return;
			}

			const turn = tab.open;
			if (!turn) return;
			tab.open = undefined;
			// Taken before any wait: the tab's next turn may start while the host is asked.
			const usage = drainTurnUsage(processId);
			// Reuse `tab.lastSender` only when no `user` event arrived (a host-initiated retry or
			// a turn already running on reconnect), never when a new `user` event arrived unnamed.
			let sender = turn.sawUser ? turn.sender : (turn.sender ?? tab.lastSender);
			if (!sender && !turn.sawUser) {
				const address = remoteId ? { remoteId } : push.peerId;
				// A host that cannot be read names nobody, as an older host does.
				sender = normalizeOriginHost(
					await deps.readLastSender(address, agentId, tabId).catch(() => undefined)
				);
			}
			tab.lastSender = sender;
			if (sender && sender !== thisComputer) return;

			const cue = deps.cue();
			if (cue?.hasCompletionSubscribers(local.id)) {
				cue.notifyAgentCompleted(local.id, {
					sourceProcessId: processId,
					sourceTabId: tabId,
					status: cueStatusForTurn({
						outcome: event.outcome,
						exitCode: event.exitCode,
						answerCaptured: turn.answered || event.outcome === 'completed-with-warning',
						// The host already read the signal into the outcome.
						killedBySignal: false,
					}),
					exitCode: event.exitCode,
				});
			}
			if (!sender) return;
			deps.recordQuery({
				sessionId: local.id,
				agentType: local.toolType ?? 'unknown',
				source: 'user',
				startTime: turn.startedAt,
				duration: Math.max(0, event.at - turn.startedAt),
				projectPath: local.projectRoot || local.cwd,
				tabId,
				isRemote: true,
				isWorktree: !!local.parentSessionId,
				...turnUsageStatsFields(usage),
			});
		},
	};
}
