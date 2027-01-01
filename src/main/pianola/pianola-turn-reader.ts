/**
 * The model that reads a finished turn for Pianola.
 *
 * One tool-less call per turn that is not a certain case, with the CLI and model the
 * person chose, or a model on this device. It runs in an empty temporary folder and
 * keeps no session. Without an answer there is no decision: the caller then does
 * what it does without a model.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type {
	MemoryCliProvider,
	MemoryCliProviderInfo,
	MemoryConfig,
} from '../../shared/pianola/memory';
import {
	askLocalEndpoint,
	DEFAULT_LOCAL_ENDPOINT,
	formatReaderName,
	hasInvalidLocalEndpoint,
	normalizeLocalEndpoint,
	PIANOLA_READER_SETTING,
	READER_PROBE_TIMEOUT_MS,
	readReaderSetting,
	resolveReaderChoice,
	shouldEscalateTieredReading,
	type PianolaReaderChoice,
	type PianolaReaderSetting,
	type PianolaReaderState,
	type PianolaReaderTestResult,
} from '../../shared/pianola/reader-setting';
import {
	describeTurn,
	parseTurnReading,
	TURN_READING_SCHEMA,
	type TurnReader,
} from '../../shared/pianola/turn/decide-turn';
import { onlyProse } from '../../shared/pianola/turn/turn-evidence';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { estimateTokenCount } from '../../shared/formatters';
import { getPrompt } from '../prompt-manager';
import { logger } from '../utils/logger';
import { memoryCliInvocation, parseMemoryCliOutput, type MemoryCliInput } from './memory-cli';
import { runMemoryCli } from './memory-cli-runner';

const LOG_CONTEXT = '[PianolaDriver]';
/** A cold local model needs a while to load. */
const READ_TIMEOUT_MS = 2 * 60_000;
const OUTPUT_TOKENS = 2048;

export {
	DEFAULT_LOCAL_ENDPOINT,
	hasInvalidLocalEndpoint,
	normalizeLocalEndpoint,
	PIANOLA_READER_SETTING,
	READER_PROBE_TIMEOUT_MS,
	readReaderSetting,
	resolveReaderChoice,
	type PianolaReaderChoice,
	type PianolaReaderSetting,
	type PianolaReaderState,
	type PianolaReaderTestResult,
};

export interface TurnReaderDeps {
	/** Read at every call: the person may change it, or the CLI may be gone. */
	choice: () => PianolaReaderChoice | null;
	discover: () => Promise<MemoryCliProviderInfo[]>;
	environment: (provider: MemoryCliProvider) => Record<string, string>;
}

/** A call that never answered was ended after two minutes. It is asked once more. */
class SilentReader extends Error {}
const isSilence = (error: unknown): boolean =>
	error instanceof SilentReader || (error instanceof Error && error.name === 'TimeoutError');

const DISCOVER_CACHE_TTL_MS = 60_000;
const discoverCache = new WeakMap<
	TurnReaderDeps['discover'],
	{ providers: MemoryCliProviderInfo[]; expiresAt: number }
>();

async function discoverCached(
	discover: TurnReaderDeps['discover']
): Promise<MemoryCliProviderInfo[]> {
	const now = Date.now();
	const cached = discoverCache.get(discover);
	if (cached && cached.expiresAt > now) return cached.providers;
	const providers = await discover();
	discoverCache.set(discover, { providers, expiresAt: now + DISCOVER_CACHE_TTL_MS });
	return providers;
}

async function askCli(
	choice: Extract<PianolaReaderChoice, { mode: 'cli' }>,
	input: MemoryCliInput,
	deps: TurnReaderDeps,
	timeoutMs = READ_TIMEOUT_MS
): Promise<{ content: string; cost?: number }> {
	const found = choice.path
		? { path: choice.path, model: '' }
		: (await discoverCached(deps.discover)).find((entry) => entry.id === choice.provider);
	if (!found) throw new Error(`${getAgentDisplayName(choice.provider)} is not installed`);
	const invocation = memoryCliInvocation(
		{
			mode: 'cli',
			cliProvider: choice.provider,
			cliPath: found.path,
			model: choice.model.trim() || found.model,
		} as MemoryConfig,
		input
	);
	const workspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'maestro-pianola-turn-'));
	const startedAt = Date.now();
	try {
		const result = await runMemoryCli(
			{
				...invocation,
				env: { ...deps.environment(choice.provider), ...invocation.env },
			},
			workspace,
			timeoutMs
		);
		if (result.exitCode !== 0 && Date.now() - startedAt >= timeoutMs)
			throw new SilentReader(`${getAgentDisplayName(choice.provider)} did not answer in time`);
		if (result.exitCode !== 0)
			throw new Error(`${getAgentDisplayName(choice.provider)} stopped with ${result.exitCode}`);
		const { content, costUsd } = parseMemoryCliOutput(choice.provider, result.stdout, input);
		return { content, ...(costUsd === undefined ? {} : { cost: costUsd }) };
	} finally {
		await fs.promises.rm(workspace, { recursive: true, force: true }).catch(() => undefined);
	}
}

async function askLocal(
	choice: Extract<PianolaReaderChoice, { mode: 'local' }>,
	input: MemoryCliInput,
	timeoutMs = READ_TIMEOUT_MS
): Promise<{ content: string; cost: number }> {
	return askLocalEndpoint(choice.endpoint, choice.model, input, timeoutMs);
}

let lastProblem: string | undefined;

export function clearReaderProblem(): void {
	lastProblem = undefined;
}

export function readerState(
	choice: PianolaReaderChoice | null,
	setting: PianolaReaderSetting
): PianolaReaderState {
	const name = formatReaderName(choice);
	if (!name) return { name: null, setting };
	return { name, setting, ...(lastProblem ? { problem: lastProblem } : {}) };
}

/** Ask the chosen model one question without tools. Null when it could not be asked. */
export async function askReader(
	deps: TurnReaderDeps,
	system: string,
	user: string,
	schema: Record<string, unknown>,
	options?: {
		timeoutMs?: number;
		retryOnSilence?: boolean;
		choiceOverride?: PianolaReaderChoice;
	}
): Promise<{ content: string; cost?: number } | null> {
	const choice = options?.choiceOverride ?? deps.choice();
	if (!choice) return null;
	const timeoutMs = options?.timeoutMs ?? READ_TIMEOUT_MS;
	const retryOnSilence = options?.retryOnSilence ?? true;
	const input: MemoryCliInput = {
		system,
		user,
		tokens: estimateTokenCount(system + user),
		output: OUTPUT_TOKENS,
		schema,
	};
	const ask = (): Promise<{ content: string; cost?: number }> =>
		choice.mode === 'local'
			? askLocal(choice, input, timeoutMs)
			: askCli(choice, input, deps, timeoutMs).catch((error: unknown) => {
					if (choice.fallback === undefined || isSilence(error)) throw error;
					return askCli({ ...choice, model: choice.fallback }, input, deps, timeoutMs);
				});
	const startedAt = Date.now();
	try {
		const answer = await ask().catch((error: unknown) => {
			if (!retryOnSilence || !isSilence(error)) throw error;
			return ask();
		});
		lastProblem = undefined;
		logger.info('Model answered', LOG_CONTEXT, { ms: Date.now() - startedAt });
		return answer;
	} catch (error) {
		// Never the text of the chat: only what went wrong with the call.
		lastProblem = error instanceof Error ? error.message : 'It could not be asked';
		logger.warn('Turn not read', LOG_CONTEXT, {
			ms: Date.now() - startedAt,
			reason: error instanceof Error ? error.message : 'unknown',
		});
		return null;
	}
}

export function createTurnReader(deps: TurnReaderDeps): TurnReader {
	return async (turn, brief) => {
		const system = getPrompt('pianola-turn');
		const user = describeTurn(turn, brief);
		const choice = deps.choice();
		let totalCost: number | undefined;
		const canTryFast =
			choice?.mode === 'cli' &&
			!!choice.fastModel &&
			!turn.observedHigh &&
			!turn.stopped &&
			!brief.proposed &&
			(turn.looked?.unclear.length ?? 0) === 0 &&
			(turn.looked?.shown.length ?? 0) === 0;
		if (canTryFast) {
			// Keep the fast pass fast-only so a fast-model failure falls through cleanly
			// to the single strong-reader pass below instead of invoking the strong model twice.
			const fastChoice: Extract<PianolaReaderChoice, { mode: 'cli' }> = {
				...choice,
				model: choice.fastModel!,
				fastModel: undefined,
				fallback: undefined,
			};
			const fastAnswer = await askReader(deps, system, user, TURN_READING_SCHEMA, {
				choiceOverride: fastChoice,
			});
			if (fastAnswer) {
				if (fastAnswer.cost !== undefined) totalCost = (totalCost ?? 0) + fastAnswer.cost;
				const fastReading = parseTurnReading(fastAnswer.content);
				const editedCode = brief.evidence.files.length > 0 && !onlyProse(brief.evidence.files);
				if (
					!shouldEscalateTieredReading(fastReading, { proven: brief.evidence.proven, editedCode })
				) {
					logger.info('Turn read (fast tier)', LOG_CONTEXT, {
						outcome: fastReading!.outcome,
					});
					return totalCost !== undefined ? { ...fastReading!, cost: totalCost } : fastReading!;
				}
				logger.info('Escalating tiered turn read to strong model', LOG_CONTEXT, {
					fastOutcome: fastReading?.outcome ?? 'unparsed',
				});
			}
		}
		const answer = await askReader(deps, system, user, TURN_READING_SCHEMA);
		if (!answer) return null;
		if (answer.cost !== undefined) totalCost = (totalCost ?? 0) + answer.cost;
		const reading = parseTurnReading(answer.content);
		logger.info(reading ? 'Turn read' : 'Turn read, no clear decision', LOG_CONTEXT, {
			outcome: reading?.outcome,
		});
		return reading && totalCost !== undefined ? { ...reading, cost: totalCost } : reading;
	};
}

const READER_PROBE_SYSTEM =
	'You are verifying a Maestro turn-reader connection. Return one JSON object matching the schema with outcome "done", reason "Reader check passed.", empty strings for unused string fields, empty parts array, repairable false, and repeats false.';
const READER_PROBE_USER = JSON.stringify({
	person: { requests: ['Ping check'] },
	agent: { reply: 'Done.' },
});

/** Run a single tool-less health probe against the currently configured turn reader. */
export async function testTurnReader(deps: TurnReaderDeps): Promise<PianolaReaderTestResult> {
	const choice = deps.choice();
	const readerName = formatReaderName(choice);
	if (!choice || !readerName) {
		return {
			ok: false,
			readerName: null,
			latencyMs: 0,
			error: "Pianola's agent runs on a CLI that cannot read turns.",
		};
	}
	const startedAt = Date.now();
	const answer = await askReader(
		deps,
		READER_PROBE_SYSTEM,
		READER_PROBE_USER,
		TURN_READING_SCHEMA,
		{ timeoutMs: READER_PROBE_TIMEOUT_MS, retryOnSilence: false }
	);
	const latencyMs = Date.now() - startedAt;
	if (!answer) {
		return {
			ok: false,
			readerName,
			latencyMs,
			error: lastProblem ?? `${readerName} did not respond.`,
		};
	}
	const parsed = parseTurnReading(answer.content);
	if (!parsed) {
		return {
			ok: false,
			readerName,
			latencyMs,
			error: `${readerName} responded, but did not return valid turn-reading JSON.`,
		};
	}
	return { ok: true, readerName, latencyMs };
}
