/**
 * The filters written from Auto Drive instructions: one file, keyed by a hash of
 * the text, and the one way to write one.
 *
 * The key is why a stale filter is never used. A filter is looked up by the text
 * it was written for, so changed instructions have none until the agent writes
 * it, whoever changed them and however (Edit Agent, the CLI, a group default, an
 * imported agent). Agents that share a text share its filter.
 *
 * The agent's own provider writes it on its cheap model, in the background, with
 * no tab and no tools. The Model Map has no say: the job is one short turn per
 * text, and the local models tried on it wrote no filter that passed. What comes
 * back is untrusted: `readAutoDriveFilter()` checks it here and again each time it
 * is read from disk. While there is no filter that passed, `compiled()` has none to give and
 * replies are sorted by the built-in signals.
 */

import { createHash } from 'crypto';
import path from 'path';

import {
	autoDriveFilterKeyText,
	formatAutoDriveFilterInput,
	readAutoDriveFilter,
	type AutoDriveFilterState,
	type CompiledAutoDriveFilter,
} from '../../shared/autoDriveFilter';
import type { HelperTurnLaunch } from '../../shared/helperTurnLaunch';
import { extractJsonObject } from '../../shared/jsonUtils';
import { safeExcerpt } from '../../shared/safeExcerpt';
import { ipcErrorMessage } from '../../shared/serializeError';
import { answerOnProvider, type ProviderAnswerDependencies } from '../local-models/provider-answer';
import { getPrompt } from '../prompt-manager';
import { getAppUserDataDir } from '../utils/app-user-data';
import { ConcurrencyLimiter } from '../utils/concurrency';
import { createJsonStoreFile } from '../utils/json-store-file';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';

const LOG_CONTEXT = '[AutoDrive]';

export const AUTO_DRIVE_FILTERS_FILE = 'auto-drive-filters.json';

/** Filters kept. Past it the oldest go; one still in use is only written again. */
const MAX_STORED_FILTERS = 200;

/** Answers asked for before a text is left without a filter. Each is shown the last one's problems. */
const MAX_ATTEMPTS = 3;

const ATTEMPT_TIMEOUT_MS = 3 * 60 * 1000;

/** Problems of one refused answer that are logged, and the most text of each that is shown. */
const MAX_LOGGED_PROBLEMS = 5;
const MAX_PROBLEM_LENGTH = 240;

/** After a failure, turns that end do not start another try for this long. The Regenerate button does. */
const RETRY_AFTER_MS = 60 * 60 * 1000;

interface StoredFilter {
	createdAt: number;
	/** Checked by `readAutoDriveFilter()` when it is used, never trusted as stored. */
	filter: object;
}

type FilterStore = Record<string, StoredFilter>;

export interface AutoDriveFilterWriteRequest {
	/** The agent whose provider writes it. */
	agentId: string;
	instructions: string;
	launch: HelperTurnLaunch;
	/** Write another even when this text has a filter. That one stays in use until the new one passes. */
	replace?: boolean;
}

export interface AutoDriveFilters {
	/** The filter to sort by, or null: none was written, or the stored one does not pass. */
	compiled: (instructions: string) => Promise<CompiledAutoDriveFilter | null>;
	state: (instructions: string) => Promise<AutoDriveFilterState>;
	/**
	 * Write the filter for a text that has none. Resolves when the try is over,
	 * and never rejects. A text already being written joins that try.
	 */
	write: (request: AutoDriveFilterWriteRequest, deps: ProviderAnswerDependencies) => Promise<void>;
	/** Told whenever `state()` may answer something new. */
	onChanged: (listener: () => void) => () => void;
}

function parseStore(value: unknown): FilterStore {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
	return Object.fromEntries(
		Object.entries(value as Record<string, Partial<StoredFilter> | null>).flatMap(([key, entry]) =>
			typeof entry?.createdAt === 'number' && typeof entry.filter === 'object' && entry.filter
				? [[key, { createdAt: entry.createdAt, filter: entry.filter }]]
				: []
		)
	);
}

function withFilter(store: FilterStore, key: string, entry: StoredFilter): FilterStore {
	const kept = Object.entries({ ...store, [key]: entry })
		.sort(([, a], [, b]) => b.createdAt - a.createdAt)
		.slice(0, MAX_STORED_FILTERS);
	return Object.fromEntries(kept);
}

/** A problem quotes replies a model wrote, so it is made safe to log and to show. */
const showProblem = (problem: string) => safeExcerpt(problem, MAX_PROBLEM_LENGTH, true).text;

/** Filters kept in `filePath`. The app's own are `getAutoDriveFilters()`. */
export function createAutoDriveFilters(filePath: () => string): AutoDriveFilters {
	const file = createJsonStoreFile<FilterStore>({
		filePath,
		empty: () => ({}),
		parse: parseStore,
		logContext: LOG_CONTEXT,
	});
	/** What reading each stored filter gave, so a turn does not compile it again. */
	const readings = new WeakMap<object, CompiledAutoDriveFilter | null>();
	const running = new Map<string, Promise<void>>();
	const failures = new Map<string, { at: number; reason: string }>();
	const listeners = new Set<() => void>();
	const writers = new ConcurrencyLimiter(2);

	const keyOf = (instructions: string) =>
		createHash('sha256').update(autoDriveFilterKeyText(instructions)).digest('hex');
	const changed = () => listeners.forEach((listener) => listener());

	/** The stored entry and its reading. A file that cannot be read has no filters in it. */
	async function lookUp(key: string) {
		let entry: StoredFilter | undefined;
		try {
			entry = await file.read((store) => store[key]);
		} catch (error) {
			void captureException(error, { extra: { operation: 'auto-drive-filter-read' } });
		}
		if (!entry) return null;
		let compiled = readings.get(entry.filter);
		if (compiled === undefined) {
			const reading = readAutoDriveFilter(entry.filter);
			if (!reading.ok) {
				logger.warn('Stored filter refused', LOG_CONTEXT, { problems: reading.problems.length });
			}
			compiled = reading.ok ? reading : null;
			readings.set(entry.filter, compiled);
		}
		return compiled && { createdAt: entry.createdAt, compiled };
	}

	/** Ask until an answer passes. Resolves the reason when none did. */
	async function writeOne(
		key: string,
		{ agentId, instructions, launch }: AutoDriveFilterWriteRequest,
		deps: ProviderAnswerDependencies
	): Promise<string | null> {
		let refused: Parameters<typeof formatAutoDriveFilterInput>[1];
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			const input = formatAutoDriveFilterInput(instructions, refused);
			const answer = await answerOnProvider(
				{
					prompt: `${getPrompt('auto-drive-filter')}\n\n${input}`,
					timeoutMs: ATTEMPT_TIMEOUT_MS,
					agentId,
					launch,
					launchFeature: 'auto-drive',
				},
				deps
			);
			if (!answer.ok) return answer.reason;

			const reading = readAutoDriveFilter(extractJsonObject(answer.response));
			if (reading.ok) {
				const { filter } = reading;
				await file.update((store) => ({
					store: withFilter(store, key, { createdAt: Date.now(), filter }),
					result: undefined,
				}));
				logger.info('Filter written', LOG_CONTEXT, {
					agentId,
					attempt,
					patterns: filter.patterns.map(({ id }) => id),
				});
				return null;
			}
			logger.warn('Filter refused', LOG_CONTEXT, {
				agentId,
				attempt,
				problems: reading.problems.length,
				first: reading.problems.slice(0, MAX_LOGGED_PROBLEMS).map(showProblem),
			});
			refused = { answer: answer.response, problems: reading.problems };
		}
		const last = refused ? ` The last try: ${showProblem(refused.problems[0])}` : '';
		return `The model's patterns did not pass their checks in ${MAX_ATTEMPTS} tries.${last}`;
	}

	async function write(
		key: string,
		request: AutoDriveFilterWriteRequest,
		deps: ProviderAnswerDependencies
	): Promise<void> {
		changed();
		let reason: string | null;
		try {
			reason = await writers.run(() => writeOne(key, request, deps));
		} catch (error) {
			void captureException(error, { extra: { operation: 'auto-drive-filter-write' } });
			reason = ipcErrorMessage(error);
		}
		if (reason) {
			failures.set(key, { at: Date.now(), reason });
			logger.warn('No filter written', LOG_CONTEXT, { agentId: request.agentId, reason });
		} else {
			failures.delete(key);
		}
		running.delete(key);
		changed();
	}

	return {
		compiled: async (instructions) => (await lookUp(keyOf(instructions)))?.compiled ?? null,

		state: async (instructions) => {
			const key = keyOf(instructions);
			const found = await lookUp(key);
			const problem = failures.get(key)?.reason;
			return {
				writing: running.has(key),
				...(found ? { filter: found.compiled.filter, createdAt: found.createdAt } : {}),
				...(problem ? { problem } : {}),
			};
		},

		write: async (request, deps) => {
			const key = keyOf(request.instructions);
			if (!request.replace) {
				const failed = failures.get(key);
				if (failed && Date.now() - failed.at < RETRY_AFTER_MS) return;
				if (!running.has(key) && (await lookUp(key))) return;
			}
			// Checked with nothing awaited before it is set, so one text has one writer.
			const current = running.get(key) ?? write(key, request, deps);
			running.set(key, current);
			await current;
		},

		onChanged: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

let filters: AutoDriveFilters | null = null;

export function getAutoDriveFilters(): AutoDriveFilters {
	filters ??= createAutoDriveFilters(() => path.join(getAppUserDataDir(), AUTO_DRIVE_FILTERS_FILE));
	return filters;
}
