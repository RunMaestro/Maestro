/**
 * The messages waiting on a host with no desktop, on disk, so a restart does not lose them.
 *
 * The whole file is rewritten (temp file and rename) after each queue change; changes made while a
 * write runs go out together in the next one. It holds what `RuntimeTurns` keeps of a message: the
 * text, image refs, and the choices it was sent with. Never an environment or a credential. A
 * message with an image that is not a ref into the image store is not saved: its bytes do not
 * belong in this file, and a message without its image is another message.
 *
 * A write that fails is logged and tried again at the next change: the message still waits in
 * memory, so it still runs unless the host stops first.
 */

import * as fs from 'fs/promises';
import * as path from 'path';

import type { RetryStrategy } from '../../retryClassification';
import { errorText } from '../../serializeError';
import { isSessionImageRef } from '../../sessionImageRefs';
import { isRecord } from '../../typeGuards';
import { logger } from '../host';
import { atomicWriteFile } from '../store/atomic-write';
import { parseStoreJson } from '../store/corrupt-store';
import { quarantineStoreFile } from '../store/io';
import type { QueueItem } from '../turns/queue';
import type { DataDirVerdict } from './data-dir-lock';

const LOG_CONTEXT = '[WaitingTurns]';

/** In the user data directory, never the synced one: the messages wait on this machine. */
export const WAITING_TURNS_FILENAME = 'maestro-host-queue.json';

/** The most the file holds. Messages past it wait in memory only, and the log says so. */
export const MAX_WAITING_TURNS_CHARS = 16 * 1024 * 1024;

/** A failed turn's automatic retry, as the host holds it (`turn-retries.ts`). */
export interface TurnRetry {
	tabId: string;
	/** The queue item it sends again. */
	itemId: string;
	/** Names its card in the transcript (`LogEntryRecord.retryOutageId`). */
	outageId: string;
	strategy: RetryStrategy;
	scope: 'tab' | 'agent';
	/** 0-indexed count of the next resend. */
	attempt: number;
	/** The first failure, epoch ms. */
	startedAt: number;
	nextRetryAt: number;
}

export interface SavedWaitingTurn<T extends QueueItem> {
	item: T;
	/** Its turn was being started: whether the provider got it is not known. */
	starting?: true;
	retry?: TurnRetry;
}

export interface WaitingTurnsStore<T extends QueueItem> {
	/** What the last host left, by agent. A file that cannot be read is moved aside, never written over. */
	load(): Promise<Map<string, SavedWaitingTurn<T>[]>>;
	/** Keep an agent's unstarted turns (none: forget the agent). Settles once they are on disk, or the write failed. */
	save(agentId: string, turns: ReadonlyArray<SavedWaitingTurn<T>>): Promise<void>;
	/** Settles when no write is left. */
	settled(): Promise<void>;
}

function parseRetry(raw: unknown): TurnRetry | undefined {
	if (!isRecord(raw)) return undefined;
	const { tabId, itemId, outageId, strategy, scope, attempt, startedAt, nextRetryAt } = raw;
	if (typeof tabId !== 'string' || typeof itemId !== 'string' || typeof outageId !== 'string') {
		return undefined;
	}
	if (strategy !== 'availability' && strategy !== 'token-exhaustion') return undefined;
	if (![attempt, startedAt, nextRetryAt].every(Number.isFinite)) return undefined;
	return {
		tabId,
		itemId,
		outageId,
		strategy,
		scope: scope === 'tab' ? 'tab' : 'agent',
		attempt: attempt as number,
		startedAt: startedAt as number,
		nextRetryAt: nextRetryAt as number,
	};
}

/** The rows saved for one agent. A row that is not a message is left out. */
export function parseSavedRows<T extends QueueItem>(
	rows: readonly unknown[],
	parseItem: (raw: Record<string, unknown>) => T | undefined
): SavedWaitingTurn<T>[] {
	return rows.flatMap((row): SavedWaitingTurn<T>[] => {
		const item = isRecord(row) && isRecord(row.item) ? parseItem(row.item) : undefined;
		if (!item) return [];
		const retry = parseRetry((row as Record<string, unknown>).retry);
		return [
			{
				item,
				...((row as Record<string, unknown>).starting === true ? { starting: true as const } : {}),
				...(retry?.itemId === item.id ? { retry } : {}),
			},
		];
	});
}

export function createWaitingTurnsStore<T extends QueueItem>(options: {
	userDataDir: string;
	fence(): DataDirVerdict;
	/** Read one saved item back, or undefined when it is not one. */
	parseItem(raw: Record<string, unknown>): T | undefined;
}): WaitingTurnsStore<T> {
	const file = path.join(options.userDataDir, WAITING_TURNS_FILENAME);
	const agents = new Map<string, ReadonlyArray<SavedWaitingTurn<T>>>();
	/** What the file holds, as far as this process knows; undefined: there is no file. */
	let written: string | undefined;
	/** The file is there but could not be read: it is left as it is, never written over. */
	let unreadable = false;
	let dirty = false;
	let writing: Promise<void> | undefined;

	function serialize(): string | undefined {
		let room = MAX_WAITING_TURNS_CHARS;
		let left = 0;
		const kept: string[] = [];
		for (const [agentId, turns] of agents) {
			const lines: string[] = [];
			for (const turn of turns) {
				const { images } = turn.item as { images?: readonly string[] };
				if (images?.some((image) => !isSessionImageRef(image))) {
					left += 1;
					continue;
				}
				const line = JSON.stringify(turn);
				if (line.length > room) {
					left += 1;
					continue;
				}
				room -= line.length;
				lines.push(line);
			}
			if (lines.length > 0) kept.push(`${JSON.stringify(agentId)}:[\n${lines.join(',\n')}\n]`);
		}
		if (left > 0) {
			logger.warn(`${left} waiting message(s) are held in memory only, not on disk`, LOG_CONTEXT);
		}
		if (kept.length === 0 && written === undefined) return undefined;
		return `{"version":1,"agents":{\n${kept.join(',\n')}\n}}`;
	}

	async function writeAll(): Promise<void> {
		// The changes of one step (a turn ends, the next starts) go out in one write.
		await Promise.resolve();
		while (dirty) {
			dirty = false;
			try {
				const text = serialize();
				if (text === undefined || text === written || unreadable || !options.fence().ok) continue;
				await atomicWriteFile(file, text, { mode: 0o600, durable: true });
				written = text;
			} catch (error) {
				logger.warn(`The waiting messages were not saved: ${errorText(error)}`, LOG_CONTEXT);
			}
		}
		// In the same step as the last look, so a change made from now on starts a write of its own.
		writing = undefined;
	}

	return {
		async load() {
			const loaded = new Map<string, SavedWaitingTurn<T>[]>();
			let text: string;
			try {
				text = await fs.readFile(file, 'utf-8');
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return loaded;
				unreadable = true;
				throw error;
			}
			const parsed = parseStoreJson(text);
			const saved = parsed.ok && isRecord(parsed.value) ? parsed.value.agents : undefined;
			if (!isRecord(saved)) {
				const aside = await quarantineStoreFile(file);
				logger.warn(`The waiting messages could not be read. Kept as ${aside}`, LOG_CONTEXT);
				return loaded;
			}
			written = text;
			for (const [agentId, rows] of Object.entries(saved)) {
				if (!Array.isArray(rows)) continue;
				const turns = parseSavedRows(rows, options.parseItem);
				loaded.set(agentId, turns);
				agents.set(agentId, turns);
			}
			return loaded;
		},
		save(agentId, turns) {
			if (turns.length > 0) agents.set(agentId, turns);
			else agents.delete(agentId);
			dirty = true;
			writing ??= writeAll();
			return writing;
		},
		settled: () => writing ?? Promise.resolve(),
	};
}
