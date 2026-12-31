/**
 * Messages a headless host left waiting, taken up by the desktop that opens after it.
 *
 * A host with no desktop keeps its queue in `maestro-host-queue.json`; the desktop keeps each
 * agent's in the agent record. The host reads its own file back when it starts again, so without
 * this a message sent while the host handed over would wait in a file the desktop never opens.
 *
 * Runs once, after the desktop took the data directory and before any window reads the agents.
 * The records reach the disk before the file goes, and an item already in the agent's queue is not
 * added twice, so a crash in between loses nothing and repeats nothing.
 */

import * as fs from 'fs';
import * as path from 'path';

import { parseSavedItem, type TurnItem } from '../../shared/maestro-lib/runtime/turn-item';
import {
	parseSavedRows,
	WAITING_TURNS_FILENAME,
	type SavedWaitingTurn,
} from '../../shared/maestro-lib/runtime/waiting-turns-store';
import { parseStoreJson } from '../../shared/maestro-lib/store/corrupt-store';
import { transcriptOf } from '../../shared/maestro-lib/store/transcript';
import { resolveSlashCommand, type TurnCommand } from '../../shared/maestro-lib/turns/prompt';
import { isRecord } from '../../shared/typeGuards';
import type { StoredSession } from './types';

/** The desktop's queue item (`QueuedItem` in the renderer), as far as a host's message fills it. */
type DesktopQueueItem = Record<string, unknown> & { id: string; tabId: string };

export interface HostQueueImportDeps {
	userDataDir: string;
	readSessions(): StoredSession[];
	/** Write the records and return once they are on disk. */
	writeSessions(sessions: StoredSession[]): void;
	/** The user's own slash commands: the desktop queues one as a command, not as text. */
	customCommands: readonly TurnCommand[];
	log(level: 'info' | 'warn', message: string): void;
}

function toDesktopItem(
	{ item, starting }: SavedWaitingTurn<TurnItem>,
	session: StoredSession,
	customCommands: readonly TurnCommand[],
	/** The entry the message already has in the transcript, when this is a resend of it. */
	entryId: string | undefined
): DesktopQueueItem {
	const command = resolveSlashCommand(item.text, customCommands);
	return {
		id: item.id,
		timestamp: item.queuedAt,
		tabId: item.tabId,
		...(command
			? {
					type: 'command',
					command: command.command,
					commandArgs: command.args,
					commandDescription: command.description,
				}
			: { type: 'message', text: item.text }),
		...(item.images?.length ? { images: item.images } : {}),
		readOnlyMode: item.readOnly === true,
		...(item.overrides?.readOnly !== undefined ? { turnReadOnly: item.overrides.readOnly } : {}),
		...(item.overrides?.saveToHistory !== undefined
			? { turnSaveToHistory: item.overrides.saveToHistory }
			: {}),
		...(item.forceParallel ? { forceParallel: true } : {}),
		// A message whose turn was starting may have reached the provider: held for the user to send.
		...(item.paused || starting ? { paused: true } : {}),
		...(entryId ? { entryId } : {}),
		...(item.originHost ? { originHost: item.originHost } : {}),
		...(item.agentContext ? { agentContext: item.agentContext } : {}),
		...(item.agentNotes ? { agentNotes: item.agentNotes } : {}),
		...(item.automated ? { automated: true } : {}),
		// The host planned no mention from this text, so running it here must not start one.
		mentionsDisabled: true,
		// A model name means nothing to another provider (`TurnItem.settingsProvider`).
		...(item.settingsProvider === session.toolType ? { turnSettings: item.turnSettings } : {}),
	};
}

/** Add the host's waiting messages to the agents' own queues. Returns how many were added. */
export function mergeHostQueue(
	sessions: readonly StoredSession[],
	waiting: ReadonlyMap<string, readonly SavedWaitingTurn<TurnItem>[]>,
	customCommands: readonly TurnCommand[]
): { sessions: StoredSession[]; added: number; dropped: number } {
	let added = 0;
	let dropped = 0;
	const known = new Set<string>();
	const next = sessions.map((session) => {
		const turns = waiting.get(session.id);
		if (!turns?.length) return session;
		known.add(session.id);
		const queue = (Array.isArray(session.executionQueue) ? session.executionQueue : []) as Array<{
			id?: unknown;
		}>;
		const queued = new Set(queue.map((item) => item.id));
		const tabs = (Array.isArray(session.aiTabs) ? session.aiTabs : []) as Array<
			{ id: string } & Record<string, unknown>
		>;
		const items: DesktopQueueItem[] = [];
		for (const turn of turns) {
			if (queued.has(turn.item.id)) continue;
			const tab = tabs.find((candidate) => candidate.id === turn.item.tabId);
			if (!tab) {
				dropped += 1;
				continue;
			}
			const written = transcriptOf(tab).find((entry) => entry.queuedItemId === turn.item.id);
			// Its turn began, whatever became of it: never a second time, unless a retry put it back.
			if (written && !turn.item.resend) continue;
			items.push(toDesktopItem(turn, session, customCommands, written?.id ?? turn.item.entryId));
		}
		if (items.length === 0) return session;
		added += items.length;
		return { ...session, executionQueue: [...queue, ...items] } as StoredSession;
	});
	for (const [agentId, turns] of waiting) if (!known.has(agentId)) dropped += turns.length;
	return { sessions: next, added, dropped };
}

/** Take up what the last headless host left waiting. Never throws: the app must open regardless. */
export function importHostQueue(deps: HostQueueImportDeps): void {
	const file = path.join(deps.userDataDir, WAITING_TURNS_FILENAME);
	try {
		let text: string;
		try {
			text = fs.readFileSync(file, 'utf-8');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
			throw error;
		}
		const parsed = parseStoreJson(text);
		const agents = parsed.ok && isRecord(parsed.value) ? parsed.value.agents : undefined;
		if (!isRecord(agents)) {
			// The next host moves a damaged file aside (`createWaitingTurnsStore`).
			deps.log('warn', `The messages a headless host left waiting could not be read: ${file}`);
			return;
		}
		const waiting = new Map(
			Object.entries(agents).flatMap(([agentId, rows]) =>
				Array.isArray(rows) && rows.length > 0
					? [[agentId, parseSavedRows(rows, parseSavedItem)] as const]
					: []
			)
		);
		if (waiting.size > 0) {
			const merged = mergeHostQueue(deps.readSessions(), waiting, deps.customCommands);
			if (merged.added > 0) deps.writeSessions(merged.sessions);
			deps.log(
				merged.dropped > 0 ? 'warn' : 'info',
				`Took up ${merged.added} message(s) a headless host left waiting` +
					(merged.dropped > 0 ? `; ${merged.dropped} had no agent or tab left to run in` : '')
			);
		}
		fs.unlinkSync(file);
	} catch (error) {
		deps.log(
			'warn',
			`The messages a headless host left waiting were not taken up: ${error instanceof Error ? error.message : String(error)}`
		);
	}
}
