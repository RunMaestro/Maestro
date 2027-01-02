import { describe, it, expect, beforeAll } from 'vitest';
import {
	AntigravityOutputParser,
	storedResultSummary,
} from '../../../shared/maestro-lib/parsers/antigravity-output-parser';
import { MAX_PERSISTED_TOOL_OUTPUT_CHARS } from '../../../shared/toolOutput';
import { initializeOutputParsers } from '../../../main/parsers';
import { classifyRetryableError } from '../../../shared/retryClassification';
import { parseEffortRejection } from '../../../shared/effortRejection';

beforeAll(() => {
	// detectErrorFromParsed / detectErrorFromExit consult the error-pattern registry.
	initializeOutputParsers();
});

describe('AntigravityOutputParser', () => {
	it('parses the init event without inventing a conversation id', () => {
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'init',
			init: {
				cwd: '/tmp/project',
				tools: ['read_file', 'run_command'],
				permission_mode: 'always-proceed',
				model: 'gemini-3.6-flash-high',
			},
		});

		expect(event).toEqual(
			expect.objectContaining({
				type: 'init',
				raw: expect.objectContaining({ cwd: '/tmp/project' }),
			})
		);
		// The documented init payload carries no conversation_id.
		expect(event && parser.extractSessionId(event)).toBeNull();
	});

	it('keeps a top-level conversation id on init so an immediate failure stays resumable', () => {
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'init',
			conversation_id: 'conv-early',
			init: { cwd: '/tmp/project' },
		});

		expect(event && parser.extractSessionId(event)).toBe('conv-early');
	});

	it('emits assistant text deltas as partial text carrying the conversation id', () => {
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'step_update',
			step_update: {
				conversation_id: '055a398f-db14-4c5f-abbb-1bf03f8120a7',
				step_index: 2,
				state: 'ACTIVE',
				step_type: 'agent_response',
				text_delta: 'Hello',
			},
		});

		expect(event).toEqual(
			expect.objectContaining({
				type: 'text',
				text: 'Hello',
				isPartial: true,
				sessionId: '055a398f-db14-4c5f-abbb-1bf03f8120a7',
			})
		);
	});

	it('maps tool steps to tool_use with the tool name and lifecycle state', () => {
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'step_update',
			step_update: {
				conversation_id: 'conv-1',
				step_index: 3,
				state: 'DONE',
				step_type: 'tool',
				tool_name: 'run_command',
				tool_info: { name: 'run_command', parameters: { cmd: 'ls' }, output: 'a\nb' },
			},
		});

		expect(event).toEqual(
			expect.objectContaining({
				type: 'tool_use',
				toolName: 'run_command',
				// Qualified with conversation_id: step_index restarts at 0 per
				// conversation, and the renderer keys tool entries on this id across
				// the whole tab, so a bare index merges two runs into one badge.
				toolCallId: 'conv-1:3',
				// toolState is an OBJECT the badge reads `status` off, never the raw
				// lifecycle word: handing over 'DONE' left every badge status-less,
				// input-less and output-less (issue #1485).
				toolState: { status: 'completed', input: { cmd: 'ls' }, output: 'a\nb' },
				sessionId: 'conv-1',
			})
		);
	});

	it('caps oversized tool output before it enters the renderer session', () => {
		const parser = new AntigravityOutputParser();
		const event = parser.parseJsonObject({
			event: 'step_update',
			step_update: {
				conversation_id: 'conv-1',
				step_index: 4,
				state: 'DONE',
				step_type: 'tool',
				tool_name: 'run_command',
				tool_info: { output: 'x'.repeat(50_000) },
			},
		});

		const output = event?.toolState?.output as string;
		expect(output.length).toBeLessThan(MAX_PERSISTED_TOOL_OUTPUT_CHARS + 100);
		expect(output).toContain('[tool output truncated');
	});

	it('reports an ACTIVE tool step as running with its input and no output yet', () => {
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'step_update',
			step_update: {
				conversation_id: 'conv-1',
				step_index: 4,
				state: 'ACTIVE',
				step_type: 'tool',
				tool_info: { name: 'run_command', parameters: { cmd: 'pwd' } },
			},
		});

		expect(event?.toolState).toEqual({ status: 'running', input: { cmd: 'pwd' } });
	});

	it('reports a settled tool step carrying an error as failed, not completed', () => {
		// A failed tool reported as completed makes a turn look like it did work
		// it never did.
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'step_update',
			step_update: {
				conversation_id: 'conv-1',
				step_index: 5,
				state: 'DONE',
				step_type: 'tool',
				tool_info: { name: 'read_file', error: { type: 'ENOENT', message: 'no such file' } },
			},
		});

		expect(event?.toolState).toEqual({ status: 'failed', output: 'no such file' });
	});

	it('leaves an unrecognized lifecycle word running rather than settling the badge', () => {
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'step_update',
			step_update: {
				conversation_id: 'conv-1',
				step_index: 6,
				state: 'PENDING_APPROVAL',
				step_type: 'tool',
				tool_name: 'run_command',
			},
		});

		expect((event?.toolState as { status?: string }).status).toBe('running');
	});

	it('treats bookkeeping steps as non-user-facing system events', () => {
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'step_update',
			step_update: { conversation_id: 'conv-1', step_type: 'checkpoint', state: 'DONE' },
		});

		expect(event).toEqual(expect.objectContaining({ type: 'system', sessionId: 'conv-1' }));
	});

	it('parses the terminal result envelope and normalizes snake_case usage', () => {
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'result',
			result: {
				conversation_id: 'conv-9',
				status: 'SUCCESS',
				response: 'All done.',
				duration_seconds: 12.5,
				num_turns: 1,
				usage: {
					input_tokens: 1200,
					output_tokens: 300,
					thinking_tokens: 80,
					cache_read_tokens: 500,
					total_tokens: 2080,
				},
			},
		});

		expect(event).toEqual(
			expect.objectContaining({
				type: 'result',
				text: 'All done.',
				sessionId: 'conv-9',
			})
		);
		expect(event && parser.isResultMessage(event)).toBe(true);
		expect(event && parser.extractUsage(event)).toEqual({
			inputTokens: 1200,
			outputTokens: 300,
			cacheReadTokens: 500,
			reasoningTokens: 80,
		});
	});

	describe('final answer', () => {
		const say = (
			parser: AntigravityOutputParser,
			step_index: number,
			text_delta: string,
			conversation_id = 'conv-bg'
		) =>
			parser.parseJsonObject({
				event: 'step_update',
				step_update: {
					conversation_id,
					step_index,
					state: 'DONE',
					step_type: 'agent_response',
					text_delta,
				},
			});
		const finish = (parser: AntigravityOutputParser, response: string) =>
			parser.parseJsonObject({
				event: 'result',
				result: { conversation_id: 'conv-bg', status: 'SUCCESS', response },
			});

		// Shape captured from agy 1.6.7 waiting on two background tasks in one turn.
		it('drops the status notes agy joins ahead of the answer', () => {
			const parser = new AntigravityOutputParser();
			say(parser, 3, 'Started ONE, waiting.\n');
			say(parser, 7, 'ONE finished, TWO is running.\n');
			say(parser, 9, 'FINAL ');
			say(parser, 9, 'both done');
			say(parser, 9, '\n');
			const response = 'Started ONE, waiting.\nONE finished, TWO is running.\nFINAL both done\n';

			expect(finish(parser, response)?.text).toBe('FINAL both done');
			// The same result line can be parsed more than once.
			expect(finish(parser, response)?.text).toBe('FINAL both done');
		});

		it('keeps the indentation an answer opens with', () => {
			const parser = new AntigravityOutputParser();
			say(parser, 3, 'Waiting.\n');
			say(parser, 5, '    const a = 1;\n');

			expect(finish(parser, 'Waiting.\n    const a = 1;\n')?.text).toBe('    const a = 1;');
		});

		it('forgets old conversations instead of keeping every answer', () => {
			const parser = new AntigravityOutputParser();
			say(parser, 3, 'Waiting.\n');
			say(parser, 5, 'Done.\n');
			for (let i = 0; i < 40; i += 1) say(parser, 1, 'Other.', `conv-${i}`);

			expect(finish(parser, 'Waiting.\nDone.\n')?.text).toBe('Waiting.\nDone.\n');
		});

		it('keeps the whole response when it does not end with the last streamed step', () => {
			const parser = new AntigravityOutputParser();
			say(parser, 3, 'An answer from an earlier turn.');

			expect(finish(parser, 'A reply that never streamed.')?.text).toBe(
				'A reply that never streamed.'
			);
		});
	});

	it('counts a turn once: the steps sum to the result, and only the result reports it', () => {
		const parser = new AntigravityOutputParser();
		// Captured from a live `agy` 1.5.20 run (gemini-4-hydrogen-low): two
		// agent_response steps, then a result whose usage is their exact sum.
		const lines = [
			{
				event: 'step_update',
				step_update: {
					conversation_id: 'c',
					step_index: 1,
					state: 'DONE',
					step_type: 'agent_response',
					usage: {
						input_tokens: 15017,
						output_tokens: 121,
						thinking_tokens: 69,
						cache_read_tokens: 0,
						total_tokens: 15138,
					},
				},
			},
			{
				event: 'step_update',
				step_update: {
					conversation_id: 'c',
					step_index: 3,
					state: 'DONE',
					step_type: 'agent_response',
					usage: {
						input_tokens: 2209,
						output_tokens: 39,
						thinking_tokens: 37,
						cache_read_tokens: 12968,
						total_tokens: 2248,
					},
				},
			},
			{
				event: 'result',
				result: {
					conversation_id: 'c',
					status: 'SUCCESS',
					response: 'Two',
					usage: {
						input_tokens: 17226,
						output_tokens: 160,
						thinking_tokens: 106,
						cache_read_tokens: 12968,
						total_tokens: 17386,
					},
				},
			},
		];

		const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
		for (const line of lines) {
			const event = parser.parseJsonObject(line);
			const usage = event ? parser.extractUsage(event) : null;
			if (!usage) continue;
			totals.inputTokens += usage.inputTokens;
			totals.outputTokens += usage.outputTokens;
			totals.cacheReadTokens += usage.cacheReadTokens ?? 0;
		}

		expect(totals).toEqual({ inputTokens: 17226, outputTokens: 160, cacheReadTokens: 12968 });
	});

	it('leaves contextWindow unset so the configured window drives the meter', () => {
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'result',
			result: { conversation_id: 'c', response: 'ok', usage: { input_tokens: 1 } },
		});

		expect(event?.usage).not.toHaveProperty('contextWindow');
	});

	it('reclassifies a result carrying an error as an error event', () => {
		const parser = new AntigravityOutputParser();

		const event = parser.parseJsonObject({
			event: 'result',
			result: {
				conversation_id: 'conv-2',
				status: 'ERROR',
				response: '',
				error: 'RESOURCE_EXHAUSTED: quota exceeded for this project',
			},
		});

		expect(event).toEqual(
			expect.objectContaining({
				type: 'error',
				text: 'RESOURCE_EXHAUSTED: quota exceeded for this project',
				sessionId: 'conv-2',
			})
		);
		// A failed envelope must NOT answer isResultMessage. ExitHandler's
		// end-of-stream flush emits event.text as the agent's answer for anything
		// that does, which would surface the failure text as a normal response.
		expect(event && parser.isResultMessage(event)).toBe(false);
	});

	it('classifies a failed result against the registered error patterns', () => {
		const parser = new AntigravityOutputParser();

		const error = parser.detectErrorFromParsed({
			event: 'result',
			result: { status: 'ERROR', error: 'RESOURCE_EXHAUSTED: quota exceeded' },
		});

		expect(error).toEqual(
			expect.objectContaining({ type: 'rate_limited', agentId: 'antigravity', recoverable: true })
		);
	});

	// The lines of a stopped agy 1.5.25 turn: run_command streams ACTIVE and never
	// settles, then the interrupted result ends the run.
	const runningCommand = (conversationId: string, stepIndex: number) => ({
		event: 'step_update',
		step_update: {
			conversation_id: conversationId,
			step_index: stepIndex,
			state: 'ACTIVE',
			step_type: 'tool',
			tool_name: 'run_command',
			tool_info: { name: 'run_command', parameters: { CommandLine: 'sleep 41' } },
		},
	});
	const interruptedResult = (conversationId: string) => ({
		event: 'result',
		result: {
			conversation_id: conversationId,
			status: 'ERROR',
			response: '',
			error: 'interrupted',
			num_turns: 1,
			finished_reason: 'interrupted',
		},
	});

	it('settles a tool step a failed result left running as failed, with the error', () => {
		const parser = new AntigravityOutputParser();
		parser.parseJsonObject(runningCommand('conv-stop', 2));

		const event = parser.parseJsonObject(interruptedResult('conv-stop'));

		expect(event?.type).toBe('error');
		expect(event?.toolResultBlocks).toEqual([
			{
				toolName: 'run_command',
				toolCallId: 'conv-stop:2',
				toolState: { status: 'failed', input: { CommandLine: 'sleep 41' }, output: 'interrupted' },
			},
		]);
		// StdoutHandler can parse the same result line twice; both parses settle it.
		expect(parser.parseJsonObject(interruptedResult('conv-stop'))?.toolResultBlocks).toHaveLength(
			1
		);
	});

	it('settles nothing for a tool step that settled itself, a successful result, or an earlier turn', () => {
		const parser = new AntigravityOutputParser();
		parser.parseJsonObject(runningCommand('conv-a', 2));
		parser.parseJsonObject({
			event: 'step_update',
			step_update: {
				conversation_id: 'conv-a',
				step_index: 2,
				state: 'DONE',
				step_type: 'tool',
				tool_info: { name: 'run_command', output: 'ok' },
			},
		});
		expect(parser.parseJsonObject(interruptedResult('conv-a'))?.toolResultBlocks).toBeUndefined();

		parser.parseJsonObject(runningCommand('conv-b', 2));
		const success = parser.parseJsonObject({
			event: 'result',
			result: { conversation_id: 'conv-b', status: 'SUCCESS', response: 'done' },
		});
		expect(success?.toolResultBlocks).toBeUndefined();

		// The next turn in conv-b starts fresh: the step left over from the last turn
		// is not settled by this turn's failure.
		parser.parseJsonObject({
			event: 'step_update',
			step_update: {
				conversation_id: 'conv-b',
				step_index: 3,
				state: 'DONE',
				step_type: 'user_input',
			},
		});
		expect(parser.parseJsonObject(interruptedResult('conv-b'))?.toolResultBlocks).toBeUndefined();
	});

	it("names agy's interrupted result and stderr line as an interrupted run", () => {
		const parser = new AntigravityOutputParser();
		const expected = {
			type: 'agent_crashed',
			message: 'Antigravity was interrupted before it finished. Please send your message again.',
			recoverable: true,
		};

		expect(parser.detectErrorFromParsed(interruptedResult('conv-kill'))).toEqual(
			expect.objectContaining(expected)
		);
		expect(parser.detectErrorFromExit(1, 'error: interrupted\n', '')).toEqual(
			expect.objectContaining(expected)
		);
		// Prose that mentions an interruption is not agy's own interrupted line.
		expect(
			parser.detectErrorFromParsed({
				event: 'result',
				result: { status: 'ERROR', error: 'the request was interrupted by the server' },
			})
		).toEqual(expect.objectContaining({ type: 'unknown' }));
	});

	it('does not report an error for a successful result', () => {
		const parser = new AntigravityOutputParser();

		expect(
			parser.detectErrorFromParsed({
				event: 'result',
				result: { status: 'SUCCESS', response: 'fine' },
			})
		).toBeNull();
	});

	it('keys off `error`, not `status`, when deciding a result failed', () => {
		const parser = new AntigravityOutputParser();

		// `status` is a free-form string the docs never enumerate exhaustively, so
		// the parser must not read it. Both envelopes below contradict their own
		// status; the presence or absence of `error` is what has to win.
		expect(
			parser.detectErrorFromParsed({
				event: 'result',
				result: { status: 'SUCCESS', error: 'RESOURCE_EXHAUSTED: quota exceeded' },
			})
		).toEqual(expect.objectContaining({ type: 'rate_limited' }));

		expect(
			parser.detectErrorFromParsed({
				event: 'result',
				result: { status: 'ERROR', response: 'fine' },
			})
		).toBeNull();
	});

	it('keeps the conversation id on a structured error so a retry can resume it', () => {
		const parser = new AntigravityOutputParser();

		const error = parser.detectErrorFromParsed({
			event: 'result',
			result: {
				status: 'ERROR',
				conversation_id: '055a398f-db14-4c5f-abbb-1bf03f8120a7',
				error: 'RESOURCE_EXHAUSTED: quota exceeded',
			},
		});

		expect(error?.sessionId).toBe('055a398f-db14-4c5f-abbb-1bf03f8120a7');
	});

	it('ignores foreign JSON objects in parseJsonObject', () => {
		const parser = new AntigravityOutputParser();

		expect(parser.parseJsonObject({ type: 'assistant', message: {} })).toBeNull();
		expect(parser.parseJsonObject(null)).toBeNull();
	});

	it('surfaces non-JSON output as raw partial text rather than dropping it', () => {
		const parser = new AntigravityOutputParser();

		expect(parser.parseJsonLine('warning: something happened')).toEqual(
			expect.objectContaining({ type: 'text', text: 'warning: something happened' })
		);
		expect(parser.parseJsonLine('   ')).toBeNull();
	});

	it('maps a headless timeout on a non-zero exit to a recoverable network error', () => {
		const parser = new AntigravityOutputParser();

		const error = parser.detectErrorFromExit(1, 'print-timeout of 5m0s exceeded', '');

		expect(error).toEqual(
			expect.objectContaining({ type: 'network_error', recoverable: true, agentId: 'antigravity' })
		);
	});

	// Both verbatim from agy 1.6.4. With an effort, agy blames the effort for a model it
	// does not know.
	it.each([
		[
			'invalid model selection (--model "nope-9" --effort ""): model nope-9 is not recognized as a known model or custom model in settings\nAvailable models:\n  Gemini Neon (High)',
			null,
		],
		[
			'invalid model selection (--model "nope-9" --effort "high"): --effort is not supported for model "nope-9"',
			'high',
		],
	])('names the unknown model in %s', (text, refusedEffort) => {
		const parser = new AntigravityOutputParser();
		const line = JSON.stringify({ event: 'result', result: { status: 'ERROR', error: text } });

		for (const error of [
			parser.detectErrorFromLine(line),
			parser.detectErrorFromExit(1, `error: ${text}\n`, ''),
		]) {
			expect(error?.type).toBe('unknown');
			expect(error?.message).toMatch(/^(Unknown|Antigravity does not know the) model "nope-9"/);
			expect(error?.message).not.toContain('Available models');
			// Headless callers read the refused effort out of the message to retry without it.
			expect(parseEffortRejection(error?.message)?.value ?? null).toBe(refusedEffort);
		}
	});

	it('leaves a refused effort on a known model as it is', () => {
		const text =
			'invalid model selection (--model "gemini-4-carbon" --effort "xhigh"): gemini-4-carbon has no "xhigh" effort (available: low, medium, high)';
		const error = new AntigravityOutputParser().detectErrorFromLine(
			JSON.stringify({ event: 'result', result: { status: 'ERROR', error: text } })
		);
		expect(error?.message).toBe(text);
	});

	// agy 1.2.x+ returns the partial answer and exits 0 when --print-timeout
	// expires mid-turn; this stderr line (verbatim from agy 1.3.1) is the only
	// signal, and the exit-code path above can never see it.
	it('reports the stderr warning for a turn cut off by the headless timeout', () => {
		const parser = new AntigravityOutputParser();
		const warning =
			'[agy] print timeout after 30m0s with turn in progress; returning partial output';

		const error = parser.detectErrorFromLine(warning);

		expect(error).toEqual(
			expect.objectContaining({ type: 'unknown', recoverable: true, agentId: 'antigravity' })
		);
		expect(error?.message).toContain('Headless Timeout');
		// Not auto-retried: the same prompt under the same timeout repeats the
		// partial work and is cut off again.
		expect(classifyRetryableError(error!)).toBeNull();
		// stderr arrives in chunks that can carry other lines first.
		expect(parser.detectErrorFromLine(`loading tools\n${warning}\n`)).not.toBeNull();
	});

	// stderr is checked chunk by chunk, so a warning split across two chunks
	// matches neither; the exit sees all of stderr.
	it('reports a timeout warning split across stderr chunks at exit', () => {
		const parser = new AntigravityOutputParser();
		const warning =
			'[agy] print timeout after 30m0s with turn in progress; returning partial output\n';
		const [first, second] = [warning.slice(0, 20), warning.slice(20)];

		expect(parser.detectErrorFromLine(first)).toBeNull();
		expect(parser.detectErrorFromLine(second)).toBeNull();
		expect(parser.detectErrorFromExit(0, first + second, '')).toEqual(
			expect.objectContaining({ type: 'unknown', agentId: 'antigravity' })
		);
		expect(parser.detectErrorFromExit(0, 'loading tools\n', '')).toBeNull();
	});

	it('does not classify text that merely mentions the print timeout', () => {
		const parser = new AntigravityOutputParser();

		expect(
			parser.detectErrorFromLine(
				'Pass --print-timeout 30m so a print timeout does not cut the turn'
			)
		).toBeNull();
	});

	it('reports an unrecognized non-zero exit as a crash and stays silent on success', () => {
		const parser = new AntigravityOutputParser();

		expect(parser.detectErrorFromExit(3, 'something inscrutable', '')).toEqual(
			expect.objectContaining({ type: 'agent_crashed', agentId: 'antigravity' })
		);
		expect(parser.detectErrorFromExit(0, '', '')).toBeNull();
	});
});

// Lines below are shaped like a live agy 1.2.16 `--output-format stream-json`
// run. The stream carries thinking only as `thinking_tokens` and settles every
// tool step DONE with no exit code, so the parser reads both from agy's
// conversation store; a fake store stands in for it here.
describe('AntigravityOutputParser with the conversation store', () => {
	const CONV = 'd4bfb7b1-38c0-4d39-b66a-700cd78e0b2f';
	const step = (fields: Record<string, unknown>) => ({
		event: 'step_update',
		step_update: { conversation_id: CONV, ...fields },
	});

	function parserWith(store: {
		thinking?: Record<number, string>;
		results?: Record<number, string>;
	}) {
		const reads: string[] = [];
		const parser = new AntigravityOutputParser({
			readThinking: (conversationId, index) => {
				reads.push(`thinking:${conversationId}:${index}`);
				return store.thinking?.[index] ?? '';
			},
			readToolResult: (conversationId, index) => {
				reads.push(`result:${conversationId}:${index}`);
				return store.results?.[index] ?? '';
			},
		});
		return { parser, reads };
	}

	it("attaches a tool-calling model step's thinking to its DONE usage tick", () => {
		const { parser } = parserWith({ thinking: { 1: 'List first, then read.' } });

		const event = parser.parseJsonObject(
			step({
				step_index: 1,
				state: 'DONE',
				step_type: 'agent_response',
				usage: { input_tokens: 10, output_tokens: 400, thinking_tokens: 380 },
			})
		);

		expect(event).toMatchObject({
			type: 'system',
			reasoningText: 'List first, then read.\n\n',
		});
		// Per-step usage is not reported: the result carries the turn's totals.
		expect(event?.usage).toBeUndefined();
	});

	// Captured agy 1.3.0 numbers: two model calls, and a result that is their sum.
	// Every usage event Maestro sees is ADDED to the session totals, so the old
	// per-step usage plus the result counted the turn twice, and the context
	// gauge read the 32k sum instead of the last call's 16k.
	it('reports usage once, on the result, with the last model call as occupancy', () => {
		const { parser } = parserWith({});
		const steps = [
			step({
				step_index: 1,
				state: 'DONE',
				step_type: 'agent_response',
				usage: {
					input_tokens: 15800,
					output_tokens: 194,
					thinking_tokens: 86,
					cache_read_tokens: 0,
				},
			}),
			step({
				step_index: 2,
				state: 'DONE',
				step_type: 'tool',
				tool_name: 'run_command',
				tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' }, output: 'hello.txt' },
			}),
			step({
				step_index: 4,
				state: 'DONE',
				step_type: 'agent_response',
				text_delta: '\n',
				usage: {
					input_tokens: 16275,
					output_tokens: 231,
					thinking_tokens: 195,
					cache_read_tokens: 0,
				},
			}),
		].map((line) => parser.parseJsonObject(line));
		expect(steps.map((event) => event?.usage)).toEqual([undefined, undefined, undefined]);

		const result = {
			event: 'result',
			result: {
				conversation_id: CONV,
				status: 'SUCCESS',
				response: 'ok',
				usage: {
					input_tokens: 32075,
					output_tokens: 425,
					thinking_tokens: 281,
					cache_read_tokens: 0,
				},
			},
		};
		const expected = {
			inputTokens: 32075,
			outputTokens: 425,
			cacheReadTokens: 0,
			reasoningTokens: 281,
			absoluteUsage: {
				inputTokens: 16275,
				outputTokens: 231,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				reasoningTokens: 195,
			},
		};
		expect(parser.parseJsonObject(result)?.usage).toEqual(expected);
		// StdoutHandler can parse the same result line twice; both must agree.
		expect(parser.parseJsonObject(result)?.usage).toEqual(expected);
	});

	it('reports the turn usage from the steps when the result carries none', () => {
		const { parser } = parserWith({});
		parser.parseJsonObject(
			step({
				step_index: 1,
				state: 'DONE',
				step_type: 'agent_response',
				usage: {
					input_tokens: 900,
					output_tokens: 40,
					thinking_tokens: 12,
					cache_read_tokens: 300,
				},
			})
		);
		const result = {
			event: 'result',
			result: { conversation_id: CONV, status: 'SUCCESS', response: 'ok' },
		};
		const expected = {
			inputTokens: 900,
			outputTokens: 40,
			cacheReadTokens: 300,
			reasoningTokens: 12,
			absoluteUsage: {
				inputTokens: 900,
				outputTokens: 40,
				cacheReadInputTokens: 300,
				cacheCreationInputTokens: 0,
				reasoningTokens: 12,
			},
		};
		expect(parser.parseJsonObject(result)?.usage).toEqual(expected);
		// Read, never consumed: a second parse of the same line agrees.
		expect(parser.parseJsonObject(result)?.usage).toEqual(expected);
	});

	// Captured agy 1.5.16 numbers. On a resumed turn (`--conversation`) the
	// result reports the whole conversation's running total (`num_turns: 3`,
	// 18586 = 14058 + 2276 + 2252), while the step reports this turn alone.
	// Counting the result re-added every earlier turn to the session totals.
	it('counts only the resumed turn, not the cumulative result total', () => {
		const { parser } = parserWith({});
		parser.parseJsonObject(
			step({
				step_index: 7,
				state: 'DONE',
				step_type: 'agent_response',
				usage: { input_tokens: 2252, output_tokens: 1, cache_read_tokens: 12242 },
			})
		);
		const usage = parser.parseJsonObject({
			event: 'result',
			result: {
				conversation_id: CONV,
				status: 'SUCCESS',
				response: 'again',
				num_turns: 3,
				usage: { input_tokens: 18586, output_tokens: 7, cache_read_tokens: 24251 },
			},
		})?.usage;
		expect(usage).toMatchObject({ inputTokens: 2252, outputTokens: 1, cacheReadTokens: 12242 });
	});

	it('reports no usage for a resumed turn whose steps reported none', () => {
		const { parser } = parserWith({});
		const usage = parser.parseJsonObject({
			event: 'result',
			result: {
				conversation_id: CONV,
				status: 'ERROR',
				error: 'quota exhausted',
				num_turns: 4,
				usage: { input_tokens: 18586, output_tokens: 7 },
			},
		})?.usage;
		// The cumulative total is not this turn's usage; nothing is better than a re-count.
		expect(usage).toBeUndefined();
	});

	it('starts a fresh tally for the next turn in the same conversation', () => {
		const { parser } = parserWith({});
		const turn = (index: number, input: number, numTurns: number) => {
			parser.parseJsonObject(
				step({
					step_index: index,
					state: 'DONE',
					step_type: 'agent_response',
					usage: { input_tokens: input, output_tokens: 1 },
				})
			);
			return parser.parseJsonObject({
				event: 'result',
				result: {
					conversation_id: CONV,
					status: 'SUCCESS',
					response: 'ok',
					num_turns: numTurns,
					usage: { input_tokens: 999999, output_tokens: 9 },
				},
			})?.usage;
		};
		expect(turn(1, 14058, 2)?.inputTokens).toBe(14058);
		// The first turn's step must not be summed into the second.
		expect(turn(4, 2276, 3)?.inputTokens).toBe(2276);
	});

	it('reads an answer step once, on its first delta, so thinking precedes the text', () => {
		const { parser, reads } = parserWith({ thinking: { 5: 'Uppercasing keeps the order.' } });

		const first = parser.parseJsonObject(
			step({ step_index: 5, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Yes, ' })
		);
		const second = parser.parseJsonObject(
			step({ step_index: 5, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'it does.' })
		);
		const done = parser.parseJsonObject(
			step({ step_index: 5, state: 'DONE', step_type: 'agent_response', text_delta: '\n' })
		);

		expect(first).toMatchObject({
			type: 'text',
			text: 'Yes, ',
			reasoningText: 'Uppercasing keeps the order.\n\n',
		});
		expect(second?.reasoningText).toBeUndefined();
		expect(done?.reasoningText).toBeUndefined();
		expect(reads).toEqual([`thinking:${CONV}:5`]);
	});

	it('looks again at DONE when the first line found no thinking yet', () => {
		const thinking: Record<number, string> = {};
		const { parser, reads } = parserWith({ thinking });

		parser.parseJsonObject(
			step({ step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'a' })
		);
		parser.parseJsonObject(
			step({ step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'b' })
		);
		thinking[3] = 'Late summary.';
		const done = parser.parseJsonObject(
			step({ step_index: 3, state: 'DONE', step_type: 'agent_response' })
		);

		expect(done?.reasoningText).toBe('Late summary.\n\n');
		expect(reads).toEqual([`thinking:${CONV}:3`, `thinking:${CONV}:3`]);
	});

	it('marks a command that agy settled DONE failed when its stored exit code is non-zero', () => {
		const { parser } = parserWith({
			results: { 6: '\nThe command exited with code 1.\nStdout:\n\nStderr:\n\n' },
		});

		const active = parser.parseJsonObject(
			step({
				step_index: 6,
				state: 'ACTIVE',
				step_type: 'tool',
				tool_name: 'run_command',
				tool_info: { name: 'run_command', parameters: { CommandLine: 'false' } },
			})
		);
		const done = parser.parseJsonObject(
			step({
				step_index: 6,
				state: 'DONE',
				step_type: 'tool',
				tool_name: 'run_command',
				tool_info: { name: 'run_command', parameters: { CommandLine: 'false' } },
			})
		);

		expect(active?.toolState).toEqual({ status: 'running', input: { CommandLine: 'false' } });
		expect(done?.toolState).toEqual({
			status: 'failed',
			input: { CommandLine: 'false' },
			output: 'The command exited with code 1.',
			exitCode: 1,
		});
	});

	// agy 1.6 streams the status line, so an SSH remote's failed command (no local
	// store to read) is known too, and the badge shows what the command printed.
	it.each([
		['with the store', { 2: 'Command exited with code 3.\n\nCommand output:\nout\r\nerr\r\n' }],
		['with no store', {}],
	])('reads the exit code agy 1.6 streams, %s', (_name, results) => {
		const { parser } = parserWith({ results });

		const done = parser.parseJsonObject(
			step({
				step_index: 2,
				state: 'DONE',
				step_type: 'tool',
				tool_name: 'run_command',
				tool_info: {
					name: 'run_command',
					parameters: { CommandLine: 'exit 3' },
					output: 'Command exited with code 3.\n\nCommand output:\nout\r\nerr\r\n',
				},
			})
		);

		expect(done?.toolState).toEqual({
			status: 'failed',
			input: { CommandLine: 'exit 3' },
			output: 'out\nerr',
			exitCode: 3,
		});
	});

	// Before 1.6 the stream was the command's own text, so a printed status line is not one.
	it('does not read a status line that a command printed', () => {
		const printed = 'The command exited with code 1.\nOutput:\nfrom a saved log\n';
		const { parser } = parserWith({ results: {} });

		const done = parser.parseJsonObject(
			step({
				step_index: 2,
				state: 'DONE',
				step_type: 'tool',
				tool_name: 'run_command',
				tool_info: { name: 'run_command', parameters: {}, output: printed },
			})
		);

		expect(done?.toolState).toMatchObject({ status: 'completed', output: printed.trim() });
		expect(done?.toolState).not.toHaveProperty('exitCode', 1);
	});

	it('keeps all of what a command printed when it contains edit markers', () => {
		expect(
			storedResultSummary(
				'Command exited with code 1.\n\nCommand output:\nbefore\n[diff_block_start]\n+x\n[diff_block_end]\nafter\n'
			)
		).toBe('before\n[diff_block_start]\n+x\n[diff_block_end]\nafter');
	});

	it("keeps the stream's own output, cleaned of CRLF, for a successful command", () => {
		const { parser } = parserWith({
			results: { 2: '\nThe command exited with code 0.\nOutput:\ntotal 8\r\n' },
		});

		const done = parser.parseJsonObject(
			step({
				step_index: 2,
				state: 'DONE',
				step_type: 'tool',
				tool_name: 'run_command',
				tool_info: {
					name: 'run_command',
					parameters: { CommandLine: 'ls -la' },
					output: 'total 8\r\n-rw-r--r--@  1 ron  wheel   20 Oct  6 07:04 hello.txt\r\n',
				},
			})
		);

		expect(done?.toolState).toEqual({
			status: 'completed',
			input: { CommandLine: 'ls -la' },
			output: 'total 8\n-rw-r--r--@  1 ron  wheel   20 Oct  6 07:04 hello.txt',
			exitCode: 0,
		});
	});

	it('shows the diff an edit applied, from the stored result', () => {
		const { parser } = parserWith({
			results: {
				8: "The following changes were made by the replace_file_content tool to: /w/hello.txt. Don't ask for permission.\n[diff_block_start]\n@@ -1,4 +1,4 @@\n alpha\n-bravo\n+BRAVO\n charlie\n[diff_block_end]\n\nPlease note that the above snippet only shows the MODIFIED lines.",
			},
		});

		const done = parser.parseJsonObject(
			step({
				step_index: 8,
				state: 'DONE',
				step_type: 'tool',
				tool_name: 'replace_file_content',
				tool_info: { name: 'replace_file_content', parameters: { TargetFile: '/w/hello.txt' } },
			})
		);

		expect(done?.toolState).toMatchObject({
			status: 'completed',
			output: '@@ -1,4 +1,4 @@\n alpha\n-bravo\n+BRAVO\n charlie',
		});
	});

	it('does not read the store while a tool is still running, and forgets a finished conversation', () => {
		const { parser, reads } = parserWith({ thinking: { 1: 'x' } });

		parser.parseJsonObject(
			step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'view_file' })
		);
		expect(reads).toEqual([]);

		parser.parseJsonObject(step({ step_index: 1, state: 'DONE', step_type: 'agent_response' }));
		parser.parseJsonObject({
			event: 'result',
			result: { conversation_id: CONV, status: 'SUCCESS', response: 'ok' },
		});
		// The result dropped the conversation's entry, so nothing is held for it:
		// seeing the same step again reads it afresh.
		parser.parseJsonObject(step({ step_index: 1, state: 'DONE', step_type: 'agent_response' }));
		expect(reads).toEqual([`thinking:${CONV}:1`, `thinking:${CONV}:1`]);
	});
});
