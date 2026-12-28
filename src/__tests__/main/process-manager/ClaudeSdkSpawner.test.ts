import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeSdkSpawner } from '../../../main/process-manager/spawners/ClaudeSdkSpawner';
import { DataBufferManager } from '../../../main/process-manager/handlers/DataBufferManager';
import { initializeOutputParsers } from '../../../main/parsers';
import type { ManagedProcess, ProcessConfig } from '../../../main/process-manager/types';
import type { AgentError } from '../../../shared/types';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
const readClaudeTurnBaseline = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/claudeCostTracker', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/claudeCostTracker')>()),
	readClaudeTurnBaseline,
}));
const captureException = vi.hoisted(() => vi.fn());
vi.mock('../../../main/utils/sentry', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/utils/sentry')>()),
	captureException,
}));

const ANSWER = 'The release is blocked, so I am not routing another retry.';

/** What Claude Code 2.1.345 reports when auto mode could not check a tool call. */
const deniedResult = {
	type: 'result',
	subtype: 'success',
	is_error: true,
	result: ANSWER,
	stop_reason: 'end_turn',
	terminal_reason: 'completed',
	permission_denials: [{ tool_name: 'Bash', tool_use_id: 'tool-1', tool_input: {} }],
	queued_turn_count: 0,
	session_id: 'claude-session',
};

const deniedTool = {
	type: 'user',
	message: {
		role: 'user',
		content: [
			{
				type: 'tool_result',
				tool_use_id: 'tool-1',
				is_error: true,
				content: 'The server-side auto mode classifier gave no verdict for Bash',
			},
		],
	},
	parent_tool_use_id: null,
	session_id: 'claude-session',
};

const laterAnswer = {
	type: 'assistant',
	message: { role: 'assistant', content: [{ type: 'text', text: 'Still working' }] },
	parent_tool_use_id: null,
	session_id: 'claude-session',
};

/** Run one turn whose stream yields `messages`, then throws as the SDK does on exit 1. */
async function runTurn(messages: unknown[], thrown: Error) {
	vi.mocked(query).mockReturnValue({
		close: vi.fn(),
		async *[Symbol.asyncIterator]() {
			yield* messages;
			throw thrown;
		},
	} as never);
	const processes = new Map<string, ManagedProcess>();
	const emitter = new EventEmitter();
	const errors: AgentError[] = [];
	const data: string[] = [];
	emitter.on('agent-error', (_sessionId: string, error: AgentError) => errors.push(error));
	emitter.on('data', (_sessionId: string, text: string) => data.push(text));
	const exited = new Promise<number>((resolve) =>
		emitter.on('exit', (_sessionId: string, code: number) => resolve(code))
	);
	const config: ProcessConfig = {
		sessionId: 'claude-turn',
		toolType: 'claude-code',
		cwd: process.cwd(),
		command: 'claude',
		args: [],
		harnessControlMode: 'native',
		permissionMode: 'full',
		prompt: 'Continue',
	};
	new ClaudeSdkSpawner(processes, emitter, new DataBufferManager(processes, emitter), () => ({
		pid: -1,
		success: false,
	})).spawn(config);
	const exitCode = await exited;
	return { errors, exitCode, output: data.join('') };
}

const errorResult = (text: string) => new Error(`Claude Code returned an error result: ${text}`);

describe('ClaudeSdkSpawner results flagged as errors', () => {
	beforeAll(() => initializeOutputParsers());
	beforeEach(() => {
		captureException.mockClear();
		readClaudeTurnBaseline.mockReset();
	});

	it('finishes cleanly when the model answered after a denied tool call', async () => {
		const turn = await runTurn([deniedTool, deniedResult], errorResult(ANSWER));

		expect(turn.errors).toEqual([]);
		expect(turn.exitCode).toBe(0);
		expect(turn.output).toContain(ANSWER);
		expect(captureException).not.toHaveBeenCalled();
	});

	it.each([
		[
			'an API failure, even after a denied tool call',
			[
				deniedTool,
				{
					...deniedResult,
					result: 'API Error: 404 model not found',
					stop_reason: 'stop_sequence',
					terminal_reason: 'api_error',
					api_error_status: 404,
				},
			],
		],
		[
			'an error subtype',
			[
				{
					...deniedResult,
					subtype: 'error_during_execution',
					result: undefined,
					errors: ['boom'],
				},
			],
		],
		['a flagged result with no denied tool call', [{ ...deniedResult, permission_denials: [] }]],
		['a turn that never produced a result', [deniedTool]],
		['a crash in a later turn', [deniedTool, deniedResult, laterAnswer]],
		['a crash with a queued turn left to run', [{ ...deniedResult, queued_turn_count: 1 }]],
	])('still reports %s', async (_name, messages) => {
		const turn = await runTurn(messages, errorResult('boom'));

		expect(turn.errors).toHaveLength(1);
		expect(turn.exitCode).toBe(1);
	});

	it('reports the plan-limit notice claude exited on, not a transport crash', async () => {
		const limitNotice = {
			type: 'assistant',
			message: {
				role: 'assistant',
				model: '<synthetic>',
				content: [
					{ type: 'text', text: "You've hit your weekly limit · resets 1am (America/New_York)" },
				],
			},
			parent_tool_use_id: null,
			session_id: 'claude-session',
		};
		const turn = await runTurn([limitNotice], new Error('Claude Code process exited with code 1'));

		expect(turn.errors).toHaveLength(1);
		expect(turn.errors[0].type).toBe('rate_limited');
		expect(turn.errors[0].message).toContain('weekly limit');
		expect(turn.exitCode).toBe(1);
		expect(captureException).not.toHaveBeenCalled();
	});

	it('primes the resumed session cost baseline so resumed turns bill only their own delta', async () => {
		readClaudeTurnBaseline.mockReturnValue({
			totalCostUSD: 1.5,
			modelUsage: {
				'claude-sonnet-4': {
					inputTokens: 1000,
					outputTokens: 200,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					costUSD: 1.5,
				},
			},
		});
		const resumedResult = {
			type: 'result',
			subtype: 'success',
			is_error: false,
			result: 'Resumed answer',
			total_cost_usd: 1.75,
			usage: {
				input_tokens: 100,
				output_tokens: 50,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			},
			modelUsage: {
				'claude-sonnet-4': {
					inputTokens: 1100,
					outputTokens: 250,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					costUSD: 1.75,
				},
			},
			session_id: 'prior-session',
			queued_turn_count: 0,
		};
		vi.mocked(query).mockReturnValue({
			close: vi.fn(),
			async *[Symbol.asyncIterator]() {
				yield resumedResult;
			},
		} as never);

		const processes = new Map<string, ManagedProcess>();
		const emitter = new EventEmitter();
		const usages: Array<{ totalCostUsd?: number }> = [];
		emitter.on('usage', (_sessionId: string, usage: { totalCostUsd?: number }) =>
			usages.push(usage)
		);
		const exited = new Promise<number>((resolve) =>
			emitter.on('exit', (_sessionId: string, code: number) => resolve(code))
		);

		new ClaudeSdkSpawner(processes, emitter, new DataBufferManager(processes, emitter), () => ({
			pid: -1,
			success: false,
		})).spawn({
			sessionId: 'claude-resume-turn',
			toolType: 'claude-code',
			cwd: process.cwd(),
			command: 'claude',
			args: [],
			agentSessionId: 'prior-session',
			harnessControlMode: 'native',
			permissionMode: 'full',
			prompt: 'Follow up',
		});

		expect(await exited).toBe(0);
		expect(readClaudeTurnBaseline).toHaveBeenCalledWith(
			expect.objectContaining({ resumeSessionId: 'prior-session', cwd: process.cwd() })
		);
		expect(usages).toHaveLength(1);
		expect(usages[0].totalCostUsd).toBeCloseTo(0.25, 6);
	});
});
