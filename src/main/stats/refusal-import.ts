/**
 * Imports refusals from before Maestro recorded them, out of the Claude Code
 * transcripts on this machine. Claude is the one provider that reports a refusal.
 *
 * Only a person starts it (the Refusals tab, `maestro-cli stats-refusals-import`);
 * nothing here runs on its own. Every file is read on the transcript worker pool, and
 * one worker is always left for the rest of the app.
 *
 * Only turns from before the record began are taken, so an import never competes with
 * a refusal recorded live and never enters a rate. All rows are written in one step at
 * the end: a cancelled or failed import adds nothing.
 */

import path from 'path';
import type { RefusedTranscriptTurn } from '../../shared/claudeRefusalScan';
import { startOfLocalDay } from '../../shared/localDay';
import { modelDeclinedEvent } from '../../shared/maestro-lib/stats/refusal-event-insert';
import {
	IDLE_REFUSAL_IMPORT,
	readRefusalImportDays,
	REFUSAL_IMPORT_MAX_DAYS,
	type RefusalImportState,
} from '../../shared/refusalImport';
import { errorText } from '../../shared/serializeError';
import type { RefusalEvent, RefusalSurface } from '../../shared/stats-types';
import type { HistoryEntryType } from '../../shared/types';
import { findCueRunOfTurn } from '../cue/cue-db';
import { getHistoryManager } from '../history-manager';
import {
	runTranscriptParse,
	transcriptParsePoolSize,
} from '../transcript-parse/transcript-parse-pool';
import { mapWithConcurrency } from '../utils/concurrency';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { listClaudeTranscripts } from './lifetime-usage/lifetime-usage-service';
import { announceRefusals } from './record-refusal';
import { getStatsDB } from './singleton';
import { isStatsCollectionEnabled, type StatsSettingsStore } from './utils';

const LOG_CONTEXT = '[RefusalImport]';
const DAY_MS = 86_400_000;
const AGENT_TYPE = 'claude-code';

const HISTORY_SURFACES: Record<HistoryEntryType, RefusalSurface> = {
	USER: 'chat',
	AUTO: 'auto-run',
	CUE: 'cue',
	AGENT: 'consult',
	RELAY: 'unknown',
};

type Where = Pick<RefusalEvent, 'sessionId' | 'surface' | 'runId'>;

let state: RefusalImportState = IDLE_REFUSAL_IMPORT;
let running: AbortController | null = null;

export function getRefusalImport(): RefusalImportState {
	return state;
}

/** Stop the running import, if there is one. The files being read finish first. */
export function cancelRefusalImport(): RefusalImportState {
	running?.abort();
	return state;
}

/**
 * Start an import of the last `requestedDays` days and return at once; {@link getRefusalImport}
 * says how it goes. Throws when it cannot start.
 */
export function startRefusalImport(
	requestedDays: unknown,
	settingsStore?: StatsSettingsStore
): RefusalImportState {
	const days = readRefusalImportDays(requestedDays);
	if (days === null) {
		throw new Error(`Days must be a whole number from 1 to ${REFUSAL_IMPORT_MAX_DAYS}`);
	}
	if (running) throw new Error('A refusal import is already running');
	if (!isStatsCollectionEnabled(settingsStore)) {
		throw new Error('Usage statistics are off, so nothing can be imported');
	}
	if (!getStatsDB().isReady()) throw new Error('The usage statistics database is not open');

	const controller = new AbortController();
	const startedAt = Date.now();
	running = controller;
	state = { ...IDLE_REFUSAL_IMPORT, status: 'running', days };
	void runImport(days, startedAt, controller.signal)
		.then((status) => ({ status }))
		.catch((error: unknown) => {
			void captureException(error, { operation: 'refusalImport' });
			return { status: 'failed' as const, error: errorText(error) };
		})
		.then((end) => {
			running = null;
			state = { ...state, ...end, durationMs: Date.now() - startedAt };
			logger.info(`Refusal import ${end.status}`, LOG_CONTEXT, { ...state });
			if (state.imported > 0) announceRefusals();
		});
	return state;
}

async function runImport(
	days: number,
	now: number,
	signal: AbortSignal
): Promise<'done' | 'cancelled'> {
	const from = startOfLocalDay(now - days * DAY_MS);
	const recordedFrom = getStatsDB().getRefusalsSince() ?? now;
	// A file last written before the range holds no turn from inside it.
	const files = (await listClaudeTranscripts()).filter((file) => file.mtimeMs >= from);
	state = { ...state, totalFiles: files.length };

	const turns = new Map<string, RefusedTranscriptTurn & { providerSessionId: string }>();
	await mapWithConcurrency(files, Math.max(1, transcriptParsePoolSize() - 1), async (file) => {
		if (signal.aborted) return;
		let unreadable = 0;
		try {
			const found = await runTranscriptParse({ kind: 'claude-refusals', filePath: file.filePath });
			const providerSessionId = path.basename(file.filePath, '.jsonl');
			for (const turn of found) {
				if (turn.turnStartedAt < from || turn.turnStartedAt >= recordedFrom) continue;
				// A resumed session repeats the rows it came from.
				if (!turns.has(turn.promptId)) turns.set(turn.promptId, { ...turn, providerSessionId });
			}
		} catch (error) {
			// One bad file must not cost the rest; the count is reported.
			unreadable = 1;
			logger.warn('Could not read a transcript', LOG_CONTEXT, { error: errorText(error) });
		}
		state = {
			...state,
			doneFiles: state.doneFiles + 1,
			unreadableFiles: state.unreadableFiles + unreadable,
			found: turns.size,
		};
	});
	if (signal.aborted) return 'cancelled';

	const found = [...turns.values()];
	const whereIs = await findAgents([...new Set(found.map((turn) => turn.providerSessionId))]);
	if (signal.aborted) return 'cancelled';
	const events = found.map(({ providerSessionId, ...turn }) =>
		modelDeclinedEvent(
			{
				refusal: {
					model: turn.model,
					category: turn.category,
					eventId: `import-${turn.promptId}`,
				},
				recovered: turn.recovered,
				messageId: turn.messageId,
			},
			{
				...whereIs(providerSessionId, turn.turnStartedAt),
				agentType: AGENT_TYPE,
				turnStartedAt: turn.turnStartedAt,
			}
		)
	);
	state = { ...state, imported: getStatsDB().importRefusalEvents(events) };
	return 'done';
}

/**
 * Which agent ran each provider session, and on what surface: its History says, or
 * else the Cue run log. A session in neither (Claude run outside Maestro, or History
 * since cleared) keeps its refusal, with no agent.
 */
async function findAgents(
	sessionIds: readonly string[]
): Promise<(providerSessionId: string, turnStartedAt: number) => Where> {
	const bySession = new Map<string, Where>();
	const history = getHistoryManager();
	if (sessionIds.length > 0) {
		await mapWithConcurrency(
			await history.listSessionsWithHistory(),
			transcriptParsePoolSize(),
			async (agentId) => {
				const filePath = await history.getHistoryFilePath(agentId);
				if (!filePath) return;
				const types = await runTranscriptParse({
					kind: 'history-session-types',
					filePath,
					sessionIds,
				});
				for (const [id, type] of types) {
					bySession.set(id, { sessionId: agentId, surface: HISTORY_SURFACES[type] });
				}
			}
		);
	}
	return (providerSessionId, turnStartedAt) => {
		const known = bySession.get(providerSessionId);
		if (known && known.surface !== 'cue') return known;
		const run = findCueRunOfTurn(providerSessionId, turnStartedAt);
		if (run) return { sessionId: run.agentId, surface: 'cue', runId: run.runId };
		return known ?? { sessionId: '', surface: 'unknown' };
	};
}
