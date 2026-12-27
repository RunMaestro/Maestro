/**
 * The History of this machine's hosted agents, for Director's Notes.
 *
 * An agent moved to a Federation host records its turns there, so its file here stops at the move.
 * This reads the rest from the host through the peer mirror, as the History panel does. The reads
 * run side by side on one time budget, so a slow or dead host holds a caller up for at most
 * {@link HOSTED_HISTORY_BUDGET_MS}. An agent whose host did not answer keeps its last good read, or
 * only what this machine recorded when there is none.
 */

import { getPeerMirrorService } from '../federation/auto-state';
import { readLiftedTo, type LiftedToPointer } from '../../shared/maestro-lib/agents/lift-pointer';
import type { HistoryEntry } from '../../shared/types';
import { hostedPeerAddress } from './hosted-agent-turn';
import { logger } from './logger';

const LOG_CONTEXT = '[DirectorNotes:HostedHistory]';

/** How long the hosts together may hold up one Director's Notes read. */
export const HOSTED_HISTORY_BUDGET_MS = 3000;

export interface HostedAgentHistory {
	/** Id and Left Bar name of the local record that points at the host. */
	agentId: string;
	agentName?: string;
	/** The agent's own entries on its host, under the local id. */
	entries: HistoryEntry[];
	/** Entries other machines wrote into the History of the agent's project on the host. */
	shared: HistoryEntry[];
	peer: string;
}

/** The last good read of each hosted agent, by local agent id and where it was hosted. */
const lastReads = new Map<string, HistoryEntry[]>();

const readKey = (agentId: string, pointer: LiftedToPointer) =>
	[agentId, pointer.peer, pointer.agentId].join('\u0000');

/** Drop every kept read. Tests only. */
export function resetHostedHistoryCache(): void {
	lastReads.clear();
}

function hostedRecordsIn(records: readonly Record<string, unknown>[]) {
	return records.flatMap((record) => {
		const pointer = readLiftedTo(record.liftedTo);
		return pointer && typeof record.id === 'string' && record.id
			? [
					{
						id: record.id,
						name: typeof record.name === 'string' ? record.name : undefined,
						pointer,
						key: readKey(record.id, pointer),
					},
				]
			: [];
	});
}

/** Whether any of `records` is hosted: a cache over this machine's files cannot see its turns. */
export function hasHostedAgents(records: readonly Record<string, unknown>[]): boolean {
	return hostedRecordsIn(records).length > 0;
}

/** What the hosts recorded for the hosted agents in `records`. Never throws. */
export async function collectHostedHistory(
	records: readonly Record<string, unknown>[]
): Promise<HostedAgentHistory[]> {
	const hosted = hostedRecordsIn(records);
	const keys = new Set(hosted.map((agent) => agent.key));
	for (const key of lastReads.keys()) if (!keys.has(key)) lastReads.delete(key);
	const service = hosted.length > 0 ? getPeerMirrorService() : null;
	if (service) {
		const reads = Promise.all(
			hosted.map(async ({ key, pointer }) => {
				try {
					const entries = await service.history(hostedPeerAddress(pointer), pointer.agentId);
					lastReads.set(key, entries);
				} catch (error) {
					// Expected while a host is off or asleep.
					logger.debug(`No History from "${pointer.peer}"`, LOG_CONTEXT, { error: String(error) });
				}
			})
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const budget = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, HOSTED_HISTORY_BUDGET_MS);
		});
		await Promise.race([reads, budget]);
		clearTimeout(timer);
	}
	return hosted.flatMap(({ id, name, pointer, key }) => {
		const read = lastReads.get(key);
		if (!read) return [];
		const own = read.filter((entry) => entry.sessionId === pointer.agentId);
		return [
			{
				agentId: id,
				agentName: name,
				entries: own.map((entry) => ({ ...entry, sessionId: id })),
				shared: read.filter((entry) => entry.sessionId !== pointer.agentId && entry.hostname),
				peer: pointer.peer,
			},
		];
	});
}
