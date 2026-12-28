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
	readReaderSetting,
	resolveReaderChoice,
	type PianolaReaderChoice,
	type PianolaReaderSetting,
	type PianolaReaderState,
} from '../../shared/pianola/reader-setting';
import {
	describeTurn,
	parseTurnReading,
	TURN_READING_SCHEMA,
	type TurnReader,
} from '../../shared/pianola/turn/decide-turn';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { estimateTokenCount } from '../../shared/formatters';
import { getPrompt } from '../prompt-manager';
import { logger } from '../utils/logger';
import { memoryCliInvocation, parseMemoryCliOutput, type MemoryCliInput } from './memory-cli';
import { runMemoryCli } from './memory-transport';

const LOG_CONTEXT = '[PianolaDriver]';
/** A cold local model needs a while to load. */
const READ_TIMEOUT_MS = 2 * 60_000;
const OUTPUT_TOKENS = 900;

export {
	DEFAULT_LOCAL_ENDPOINT,
	hasInvalidLocalEndpoint,
	normalizeLocalEndpoint,
	PIANOLA_READER_SETTING,
	readReaderSetting,
	resolveReaderChoice,
	type PianolaReaderChoice,
	type PianolaReaderSetting,
	type PianolaReaderState,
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

async function askCli(
	choice: Extract<PianolaReaderChoice, { mode: 'cli' }>,
	input: MemoryCliInput,
	deps: TurnReaderDeps
): Promise<{ content: string; cost?: number }> {
	const found = choice.path
		? { path: choice.path, model: '' }
		: (await deps.discover()).find((entry) => entry.id === choice.provider);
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
			READ_TIMEOUT_MS
		);
		if (result.exitCode !== 0 && Date.now() - startedAt >= READ_TIMEOUT_MS)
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
	input: MemoryCliInput
): Promise<{ content: string; cost: number }> {
	return askLocalEndpoint(choice.endpoint, choice.model, input, READ_TIMEOUT_MS);
}

let lastProblem: string | undefined;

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
	schema: Record<string, unknown>
): Promise<{ content: string; cost?: number } | null> {
	const choice = deps.choice();
	if (!choice) return null;
	const input: MemoryCliInput = {
		system,
		user,
		tokens: estimateTokenCount(system + user),
		output: OUTPUT_TOKENS,
		schema,
	};
	const ask = (): Promise<{ content: string; cost?: number }> =>
		choice.mode === 'local'
			? askLocal(choice, input)
			: askCli(choice, input, deps).catch((error: unknown) => {
					if (choice.fallback === undefined || isSilence(error)) throw error;
					return askCli({ ...choice, model: choice.fallback }, input, deps);
				});
	const startedAt = Date.now();
	try {
		const answer = await ask().catch((error: unknown) => {
			if (!isSilence(error)) throw error;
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
		const answer = await askReader(
			deps,
			getPrompt('pianola-turn'),
			describeTurn(turn, brief),
			TURN_READING_SCHEMA
		);
		if (!answer) return null;
		const reading = parseTurnReading(answer.content);
		logger.info(reading ? 'Turn read' : 'Turn read, no clear decision', LOG_CONTEXT, {
			outcome: reading?.outcome,
		});
		return reading && answer.cost !== undefined ? { ...reading, cost: answer.cost } : reading;
	};
}
