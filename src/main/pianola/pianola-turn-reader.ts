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
import { MEMORY_CLI_PROVIDER_IDS } from '../../shared/pianola/memory';
import {
	describeTurn,
	parseTurnReading,
	TURN_READING_SCHEMA,
	type TurnReader,
} from '../../shared/pianola/turn/decide-turn';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { estimateTokenCount } from '../../shared/formatters';
import { resolveTierModel } from '../../shared/modelTiers';
import { isRecord } from '../../shared/typeGuards';
import { getPrompt } from '../prompt-manager';
import { logger } from '../utils/logger';
import { memoryCliInvocation, parseMemoryCliOutput, type MemoryCliInput } from './memory-cli';
import { runMemoryCli } from './memory-transport';

const LOG_CONTEXT = '[PianolaDriver]';
/** A cold local model needs a while to load. */
const READ_TIMEOUT_MS = 2 * 60_000;
const OUTPUT_TOKENS = 600;

/** Where Ollama listens on this device. */
const LOCAL_ENDPOINT = 'http://127.0.0.1:11434';

export const PIANOLA_READER_SETTING = 'pianolaReader';

/**
 * Which model reads finished turns: the strongest one of the provider Pianola's agent runs
 * on, its small one, or one on this device.
 */
export type PianolaReaderSetting =
	| { mode: 'strong' }
	| { mode: 'small' }
	| { mode: 'local'; model: string };

/** The stored choice. Anything unreadable is the default. */
export function readReaderSetting(raw: unknown): PianolaReaderSetting {
	if (isRecord(raw) && raw.mode === 'small') return { mode: 'small' };
	if (isRecord(raw) && raw.mode === 'local' && typeof raw.model === 'string' && raw.model.trim())
		return { mode: 'local', model: raw.model.trim().slice(0, 200) };
	return { mode: 'strong' };
}

export type PianolaReaderChoice =
	| {
			mode: 'cli';
			provider: MemoryCliProvider;
			model: string;
			path?: string;
			/** Asked instead when `model` was Maestro's pick and the account does not have it. */
			fallback?: string;
	  }
	| { mode: 'local'; endpoint: string; model: string };

const isCliProvider = (value: unknown): value is MemoryCliProvider =>
	(MEMORY_CLI_PROVIDER_IDS as readonly unknown[]).includes(value);

/** The Claude models for a turn over Oh My Pi, which reaches many vendors. */
const OMP_CLAUDE = { strong: 'anthropic/claude-opus-5-6', small: 'anthropic/claude-haiku-5-5' };

/**
 * The model of that size at the provider a chat already goes to, or undefined where
 * Maestro does not know it. Reading must never send a chat to another vendor.
 */
function modelOf(
	size: 'strong' | 'small',
	provider: MemoryCliProvider,
	own: string
): string | undefined {
	if (provider === 'omp') return own.startsWith('anthropic/') ? OMP_CLAUDE[size] : undefined;
	return resolveTierModel(provider, size === 'strong' ? 'high' : 'low');
}

/** The person's choice, or the strongest model of the provider Pianola's own agent runs on. */
export function resolveReaderChoice(
	setting: unknown,
	manager: { toolType?: string; customModel?: string; customPath?: string } | undefined
): PianolaReaderChoice | null {
	const chosen = readReaderSetting(setting);
	if (chosen.mode === 'local') return { ...chosen, endpoint: LOCAL_ENDPOINT };
	if (!isCliProvider(manager?.toolType)) return null;
	const own = manager.customModel ?? '';
	const picked = modelOf(chosen.mode, manager.toolType, own);
	return {
		mode: 'cli',
		provider: manager.toolType,
		model: picked ?? own,
		...(picked && picked !== own ? { fallback: own } : {}),
		...(manager.customPath ? { path: manager.customPath } : {}),
	};
}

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
	const url = new URL('/api/chat', choice.endpoint);
	if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
		throw new Error('A local model has to run on this device');
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		signal: AbortSignal.timeout(READ_TIMEOUT_MS),
		body: JSON.stringify({
			model: choice.model,
			stream: false,
			format: input.schema,
			options: { temperature: 0, num_predict: input.output },
			messages: [
				{ role: 'system', content: input.system },
				{ role: 'user', content: input.user },
			],
		}),
	});
	if (!response.ok) throw new Error(`The local model answered ${response.status}`);
	const body: unknown = await response.json();
	const message = isRecord(body) ? body.message : undefined;
	if (!isRecord(message) || typeof message.content !== 'string')
		throw new Error('The local model gave no answer');
	return { content: message.content, cost: 0 };
}

/** What reads turns, and what kept the last one from being read. */
export interface PianolaReaderState {
	/** "Claude Code (opus)" or "qwen3 on this device". Null when nothing can read. */
	name: string | null;
	setting: PianolaReaderSetting;
	problem?: string;
}

let lastProblem: string | undefined;

export function readerState(
	choice: PianolaReaderChoice | null,
	setting: PianolaReaderSetting
): PianolaReaderState {
	if (!choice) return { name: null, setting };
	const name =
		choice.mode === 'local'
			? `${choice.model} on this device`
			: `${getAgentDisplayName(choice.provider)}${choice.model ? ` (${choice.model})` : ''}`;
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
