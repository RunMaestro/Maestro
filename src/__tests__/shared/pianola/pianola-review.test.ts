import { describe, expect, it } from 'vitest';
import type { AgentRun } from '../../../shared/agent-run/types';
import {
	applyReviewOutcomesToRun,
	buildExecutionReviewPrompt,
	buildReviewCliInvocation,
	chooseCrossFamilyReviewers,
	modelFamilyOfProvider,
	parseReviewCliOutput,
	parseReviewCliStdout,
	parseReviewVerdict,
	SUPPORTED_REVIEW_PROVIDERS,
} from '../../../shared/pianola/pianola-review';
import {
	buildOrchestratorFixPrompt,
	summarizeRunFailures,
} from '../../../cli/commands/pianola-orchestrate';

const baseRun = (over: Partial<AgentRun> = {}): AgentRun => ({
	id: 'pianola:plan-1:task-1',
	createdAt: 1000,
	updatedAt: 1000,
	provider: 'claude-code',
	status: 'running',
	artifacts: [],
	touchedFiles: [],
	checks: [],
	reviews: [],
	...over,
});

describe('pianola-review', () => {
	it('maps providers to model families and chooses up to 2 cross-family reviewers', () => {
		expect(modelFamilyOfProvider('claude-code')).toBe('anthropic');
		expect(modelFamilyOfProvider('codex')).toBe('openai');
		expect(modelFamilyOfProvider('gemini-cli')).toBe('google');
		expect(modelFamilyOfProvider('antigravity')).toBe('google');
		expect(modelFamilyOfProvider('opencode')).toBe('unknown');
		expect(modelFamilyOfProvider('pi')).toBe('unknown');
		expect(modelFamilyOfProvider('omp')).toBe('unknown');
		expect(modelFamilyOfProvider('opencode', 'anthropic/claude-sonnet-4')).toBe('anthropic');
		expect(modelFamilyOfProvider('omp', 'openai/gpt-5.2')).toBe('openai');
		expect(modelFamilyOfProvider('qwen3-coder', 'qwen3-coder-plus')).toBe('qwen');
		expect(modelFamilyOfProvider('opencode', 'qwen2.5-coder')).toBe('qwen');
		expect(modelFamilyOfProvider('opencode', 'llama3.3')).toBe('meta');
		expect(modelFamilyOfProvider('omp', 'chatgpt-4o-latest')).toBe('openai');

		// Versioned Qwen worker resolves to 'qwen' and selects cross-family reviewers
		const forQwenWorker = chooseCrossFamilyReviewers(
			'qwen3-coder',
			[{ id: 'qwen3-coder', model: 'qwen2.5-coder' }, { id: 'codex' }, { id: 'claude-code' }],
			{ workerModel: 'qwen3-coder-plus' }
		);
		expect(forQwenWorker.map((p) => p.id)).toEqual(['codex', 'claude-code']);

		const picked = chooseCrossFamilyReviewers('claude-code', [
			{ id: 'claude-code' },
			{ id: 'opencode' },
			{ id: 'pi' },
			{ id: 'omp', model: 'anthropic/claude-opus-4-6' },
			{ id: 'codex' },
			{ id: 'gemini-cli' },
			{ id: 'grok' },
		]);
		expect(picked.map((p) => p.id)).toEqual(['codex', 'gemini-cli']);

		// Multi-provider worker without a resolved model cannot claim cross-family selection
		expect(chooseCrossFamilyReviewers('opencode', [{ id: 'codex' }, { id: 'gemini-cli' }])).toEqual(
			[]
		);
		// Multi-provider worker with resolved Claude model excludes other Claude reviewers
		const resolvedMulti = chooseCrossFamilyReviewers(
			'opencode',
			[
				{ id: 'claude-code' },
				{ id: 'pi', model: 'claude-sonnet-4-5' },
				{ id: 'omp', model: 'openai/gpt-5.2' },
				{ id: 'antigravity' },
			],
			{ workerModel: 'anthropic/claude-sonnet-4' }
		);
		expect(resolvedMulti.map((p) => p.id)).toEqual(['omp', 'antigravity']);
	});

	it('rejects diff-only approvals without checked[] and fix verdicts without blocking findings', () => {
		expect(
			parseReviewVerdict(
				JSON.stringify({ verdict: 'accept', reason: 'Looks good.', checked: [], findings: [] })
			)
		).toMatchObject({
			ok: false,
			error: expect.stringMatching(/without reporting what it verified/i),
		});

		expect(
			parseReviewVerdict(
				JSON.stringify({
					verdict: 'accept',
					reason: 'Read the diff.',
					checked: ['Read the diff only; did not execute commands'],
					findings: [],
				})
			)
		).toMatchObject({
			ok: false,
			error: expect.stringMatching(/execution object with command and observed/i),
		});

		expect(
			parseReviewVerdict(
				JSON.stringify({
					verdict: 'fix',
					reason: 'Minor nit.',
					checked: [{ command: 'npm test', observed: 'all passed', exitCode: 0 }],
					findings: [
						{
							problem: 'Rename var',
							command: 'grep foo',
							observed: 'foo',
							blocking: false,
						},
					],
				})
			)
		).toMatchObject({ ok: false, error: expect.stringMatching(/blocking finding/i) });

		expect(
			parseReviewVerdict(
				JSON.stringify({
					verdict: 'accept',
					reason: 'Looks okay despite crash.',
					checked: [{ command: 'npm test', observed: 'ran suite', exitCode: 0 }],
					findings: [
						{
							problem: 'Crashes on null',
							command: 'node -e "parse(null)"',
							observed: 'TypeError',
							blocking: true,
						},
					],
				})
			)
		).toMatchObject({ ok: false, error: expect.stringMatching(/accept alongside blocking/i) });

		const valid = parseReviewVerdict(
			JSON.stringify({
				verdict: 'fix',
				reason: 'Null input crashes parser.',
				checked: [{ command: 'node -e "parse(null)"', observed: 'threw TypeError', exitCode: 1 }],
				findings: [
					{
						problem: 'Throws TypeError on null payload',
						command: 'node -e "parse(null)"',
						observed: 'TypeError: Cannot read properties of null',
						expected: 'Returns null cleanly',
						blocking: true,
						file: 'src/parser.ts',
						line: 42,
					},
					{
						problem: 'Extra whitespace in log line',
						command: 'npm test',
						observed: 'trailing space',
						blocking: false,
					},
				],
			})
		);
		expect(valid.ok).toBe(true);
		if (valid.ok) {
			expect(valid.verdict.blocking).toHaveLength(1);
			expect(valid.verdict.minor).toHaveLength(1);
		}

		// Incomplete findings or malformed findings/checked arrays must fail instead of becoming approval
		expect(
			parseReviewVerdict(
				JSON.stringify({
					verdict: 'accept',
					reason: 'Mostly fine.',
					checked: [{ command: 'npm test', observed: 'passed', exitCode: 0 }],
					findings: [{ problem: 'Crashes on empty', blocking: true }],
				})
			)
		).toMatchObject({ ok: false, error: expect.stringMatching(/missing required/i) });

		expect(
			parseReviewVerdict(
				JSON.stringify({
					verdict: 'accept',
					reason: 'Looks good.',
					checked: [{ command: 'npm test', observed: 'passed', exitCode: 0 }],
				})
			)
		).toMatchObject({ ok: false, error: expect.stringMatching(/findings array/i) });

		expect(
			parseReviewVerdict(
				JSON.stringify({
					verdict: 'accept',
					reason: 'Looks good.',
					checked: [{ command: 'npm test', observed: 'passed', exitCode: 0 }],
					findings: ['not-an-object'],
				})
			)
		).toMatchObject({ ok: false, error: expect.stringMatching(/must be an object/i) });

		expect(
			parseReviewVerdict(
				JSON.stringify({
					verdict: 'accept',
					reason: 'Looks good.',
					checked: [{ command: 'npm test', observed: 'passed', exitCode: 0 }],
					findings: [{ problem: 'Bug', command: 'npm test', observed: 'failed' }],
				})
			)
		).toMatchObject({ ok: false, error: expect.stringMatching(/boolean blocking/i) });
	});

	it('marks prior findings fixed, stores minor notes outside open reviews, and blocks on unavailable reviewer', () => {
		const priorRun = baseRun({
			reviews: [
				{
					severity: 'high',
					category: 'independent-review',
					message: 'Old bug from round 1',
					status: 'open',
				},
			],
		});

		// Missing/crashed reviewer never approves
		const unavailable = applyReviewOutcomesToRun(priorRun, [
			{
				ok: true,
				reviewer: 'codex',
				verdict: {
					verdict: 'accept',
					reason: 'Verified.',
					checked: [{ command: 'npm test', observed: 'all green', exitCode: 0 }],
					blocking: [],
					minor: [],
				},
			},
			{ ok: false, reviewer: 'gemini-cli', error: 'timed out' },
		]);
		expect(unavailable.verdict).toBe('unavailable');
		expect(unavailable.reason).toContain('gemini-cli: timed out');

		// Clean accept closes old open findings and stores minor notes only in artifacts/metadata
		const accepted = applyReviewOutcomesToRun(priorRun, [
			{
				ok: true,
				reviewer: 'codex',
				verdict: {
					verdict: 'accept',
					reason: 'Verified behavior end to end.',
					checked: [{ command: 'cli --fixture test.json', observed: 'exit 0, valid output' }],
					blocking: [],
					minor: [
						{
							problem: 'Could document flag default',
							command: 'cli --help',
							observed: 'omits default',
							blocking: false,
						},
					],
				},
			},
		]);
		expect(accepted.verdict).toBe('accept');
		expect(accepted.nextRun.reviews.filter((r) => r.status === 'open')).toEqual([]);
		expect(accepted.nextRun.reviews[0].status).toBe('fixed');
		expect(accepted.nextRun.artifacts.some((a) => a.kind === 'minor-review-notes')).toBe(true);
		expect(accepted.minorCount).toBe(1);
	});

	it('builds fix prompts with concrete failing checks and findings and never asks workers to self-grade', () => {
		const run = baseRun({
			checks: [
				{
					name: 'independent-validation',
					status: 'failed',
					command: 'npx vitest run',
					summary: 'Validation command exited 1: AssertionError: expected 200 to be 400',
				},
			],
			reviews: [
				{
					severity: 'high',
					category: 'independent-review',
					file: 'src/auth.ts',
					line: 19,
					message: 'Missing null guard on expired token',
					status: 'open',
					suggestedFix: 'Return 401 when token is null',
					metadata: { command: 'curl /api', observed: '500 Internal Error' },
				},
			],
		});
		const prompt = buildOrchestratorFixPrompt(
			{
				title: 'Fix auth',
				prompt: 'Validate tokens strictly.',
				requiredChecks: ['independent-validation'],
			},
			{ runId: run.id, openFindings: 1 },
			run
		);
		expect(prompt).toContain('AssertionError: expected 200 to be 400');
		expect(prompt).toContain('src/auth.ts:19');
		expect(prompt).toContain('Missing null guard on expired token');
		expect(prompt).toContain('500 Internal Error');
		expect(prompt).not.toMatch(/record evidence on that exact acceptance run/i);
		expect(summarizeRunFailures(run)).toContain('Missing null guard on expired token');
		expect(
			buildExecutionReviewPrompt({
				request: 'Fix auth',
				diff: '+const x = 1;',
				checksSummary: 'passed',
			})
		).toContain('Exercise the changed behavior');

		// Truncated diffs must notify the reviewer and list every changed file from the full diff
		const oversizedDiff = [
			'diff --git a/src/first.ts b/src/first.ts',
			`+${'a'.repeat(25_000)}`,
			'diff --git a/src/second.ts b/src/second.ts',
			'+export const b = 2;',
		].join('\n');
		const truncatedPrompt = buildExecutionReviewPrompt({
			request: 'Large change',
			diff: oversizedDiff,
		});
		expect(truncatedPrompt).toContain('TRUNCATED');
		expect(truncatedPrompt).toContain('src/first.ts');
		expect(truncatedPrompt).toContain('src/second.ts');
		expect(truncatedPrompt).toContain('disposable worktree');
	});

	it('builds execution-capable CLI invocations and parses provider envelopes safely', () => {
		const claude = buildReviewCliInvocation('claude-code', '/usr/bin/claude', 'review this');
		expect(claude.command).toBe('/usr/bin/claude');
		expect(claude.args).toContain('--allowedTools');
		expect(claude.args).toContain('stream-json');
		expect(claude.args).toContain('--verbose');
		expect(claude.args).not.toContain('--tools');
		expect(claude.input).toContain('review this');
		expect(SUPPORTED_REVIEW_PROVIDERS).not.toContain('gemini-cli');

		const codex = buildReviewCliInvocation('codex', 'codex', 'review this');
		expect(codex.args).toContain('workspace-write');
		expect(codex.input).toContain('review this');

		// Antigravity requires --input-format stream-json and NDJSON-encoded user message on stdin
		const agy = buildReviewCliInvocation('antigravity', 'agy', 'review this');
		expect(agy.args).toContain('--input-format');
		expect(agy.args).toContain('stream-json');
		expect(agy.args).toContain('--dangerously-skip-permissions');
		const parsedAgyInput = JSON.parse(agy.input!.trim());
		expect(parsedAgyInput).toMatchObject({
			event: 'user',
			message: { content: expect.stringContaining('review this') },
		});

		// OMP does not read raw stdin: uses @promptFile (or positional -- prompt) with no stdin input
		const ompFile = buildReviewCliInvocation('omp', 'omp', 'review this', 'openai/gpt-5.2', {
			promptFilePath: '/tmp/review-prompt.txt',
		});
		expect(ompFile.input).toBeUndefined();
		expect(ompFile.args).toContain('--');
		expect(ompFile.args).toContain('@/tmp/review-prompt.txt');
		expect(ompFile.promptFile?.path).toBe('/tmp/review-prompt.txt');
		expect(ompFile.promptFile?.content).toContain('review this');

		const ompArg = buildReviewCliInvocation('omp', 'omp', 'review this');
		expect(ompArg.input).toBeUndefined();
		expect(ompArg.args[ompArg.args.length - 2]).toBe('--');
		expect(ompArg.args[ompArg.args.length - 1]).toContain('review this');

		// Qwen3-Coder enables shell execution via -y while excluding file-writing tools before -y
		const qwen = buildReviewCliInvocation('qwen3-coder', 'qwen', 'review this', 'qwen3-coder-plus');
		expect(qwen.args).toContain('--exclude-tools=write_file');
		expect(qwen.args).toContain('--exclude-tools=edit');
		expect(qwen.args).toContain('--exclude-tools=notebook_edit');
		expect(qwen.args).toContain('-y');
		expect(qwen.args.indexOf('-y')).toBeGreaterThan(
			qwen.args.indexOf('--exclude-tools=notebook_edit')
		);
		expect(qwen.args).toContain('stream-json');
		expect(qwen.input).toContain('review this');

		const claudeStreamWithBash = parseReviewCliOutput(
			'claude-code',
			[
				JSON.stringify({
					type: 'assistant',
					message: {
						role: 'assistant',
						content: [
							{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'npm test' } },
						],
					},
				}),
				JSON.stringify({
					type: 'user',
					message: {
						role: 'user',
						content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: '10/10 passed' }],
					},
				}),
				JSON.stringify({
					type: 'result',
					is_error: false,
					structured_output: {
						verdict: 'accept',
						reason: 'All checks passed.',
						checked: [{ command: 'npm test', observed: '10/10 passed', exitCode: 0 }],
						findings: [],
					},
				}),
			].join('\n')
		);
		expect(claudeStreamWithBash.tracksToolCalls).toBe(true);
		expect(claudeStreamWithBash.toolCallCount).toBe(1);
		expect(
			parseReviewVerdict(claudeStreamWithBash.content, {
				requireObservedToolCall: claudeStreamWithBash.tracksToolCalls,
				observedToolCalls: claudeStreamWithBash.toolCallCount,
			}).ok
		).toBe(true);

		// Claude stream with only a Read tool call (no completed Bash shell command) rejects accept
		const claudeReadOnly = parseReviewCliOutput(
			'claude-code',
			[
				JSON.stringify({
					type: 'assistant',
					message: {
						role: 'assistant',
						content: [{ type: 'tool_use', id: 'tu-2', name: 'Read', input: { file_path: 'a.ts' } }],
					},
				}),
				JSON.stringify({
					type: 'user',
					message: {
						role: 'user',
						content: [{ type: 'tool_result', tool_use_id: 'tu-2', content: 'const x = 1;' }],
					},
				}),
				JSON.stringify({
					type: 'result',
					is_error: false,
					structured_output: {
						verdict: 'accept',
						reason: 'Read file.',
						checked: [{ command: 'read a.ts', observed: 'looks fine' }],
						findings: [],
					},
				}),
			].join('\n')
		);
		expect(claudeReadOnly.toolCallCount).toBe(0);
		expect(
			parseReviewVerdict(claudeReadOnly.content, {
				requireObservedToolCall: claudeReadOnly.tracksToolCalls,
				observedToolCalls: claudeReadOnly.toolCallCount,
			}).ok
		).toBe(false);

		expect(() =>
			parseReviewCliStdout(
				'claude-code',
				JSON.stringify({ type: 'result', is_error: true, result: 'boom' })
			)
		).toThrow(/failed/i);

		// Qwen3-Coder also requires completed shell command execution
		const qwenWithShell = parseReviewCliOutput(
			'qwen3-coder',
			[
				JSON.stringify({
					type: 'assistant',
					message: {
						role: 'assistant',
						content: [
							{
								type: 'tool_use',
								id: 'q-1',
								name: 'run_shell_command',
								input: { command: 'npm test' },
							},
						],
					},
				}),
				JSON.stringify({
					type: 'user',
					message: {
						role: 'user',
						content: [{ type: 'tool_result', tool_use_id: 'q-1', content: 'passed' }],
					},
				}),
				JSON.stringify({
					type: 'result',
					result:
						'{"verdict":"accept","reason":"ok","checked":[{"command":"npm test","observed":"passed","exitCode":0}],"findings":[]}',
				}),
			].join('\n')
		);
		expect(qwenWithShell.tracksToolCalls).toBe(true);
		expect(qwenWithShell.toolCallCount).toBe(1);
		expect(
			parseReviewVerdict(qwenWithShell.content, {
				requireObservedToolCall: qwenWithShell.tracksToolCalls,
				observedToolCalls: qwenWithShell.toolCallCount,
			}).ok
		).toBe(true);

		// Tool-streaming providers reject accept verdicts with zero completed shell commands
		// (including non-shell tool events like todo_list, web_search, or file_change)
		const fakeAcceptJson = JSON.stringify({
			verdict: 'accept',
			reason: 'Looks good.',
			checked: [{ command: 'git diff', observed: 'read the diff' }],
			findings: [],
		});
		const codexNonShellOnly = parseReviewCliOutput(
			'codex',
			[
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'todo_list', items: [{ text: 'check diff', completed: true }] },
				}),
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'web_search', query: 'vitest' },
				}),
				JSON.stringify({
					type: 'item.started',
					item: { type: 'command_execution', command: 'npm test' },
				}),
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'agent_message', text: fakeAcceptJson },
				}),
			].join('\n')
		);
		expect(codexNonShellOnly.tracksToolCalls).toBe(true);
		expect(codexNonShellOnly.toolCallCount).toBe(0);
		expect(
			parseReviewVerdict(codexNonShellOnly.content, {
				requireObservedToolCall: codexNonShellOnly.tracksToolCalls,
				observedToolCalls: codexNonShellOnly.toolCallCount,
			})
		).toMatchObject({
			ok: false,
			error: expect.stringMatching(/without executing any completed shell commands/i),
		});

		const codexWithTools = parseReviewCliOutput(
			'codex',
			[
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'command_execution', command: 'npm test', exit_code: 0 },
				}),
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'agent_message', text: fakeAcceptJson },
				}),
			].join('\n')
		);
		expect(codexWithTools.tracksToolCalls).toBe(true);
		expect(codexWithTools.toolCallCount).toBe(1);
		expect(
			parseReviewVerdict(codexWithTools.content, {
				requireObservedToolCall: codexWithTools.tracksToolCalls,
				observedToolCalls: codexWithTools.toolCallCount,
			}).ok
		).toBe(true);

		// Codex response_item function_call/function_call_output with functions.exec_command and shell_command
		const codexResponseItemRunningOnly = parseReviewCliOutput(
			'codex',
			[
				JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call',
						name: 'functions.exec_command',
						call_id: 'call_running',
						arguments: '{"cmd":"npm test"}',
					},
				}),
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'agent_message', text: fakeAcceptJson },
				}),
			].join('\n')
		);
		expect(codexResponseItemRunningOnly.toolCallCount).toBe(0);

		const codexExecCommand = parseReviewCliOutput(
			'codex',
			[
				JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call',
						name: 'functions.exec_command',
						call_id: 'call_1',
						arguments: '{"cmd":"npm test"}',
					},
				}),
				JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call_output',
						call_id: 'call_1',
						output: 'all tests passed',
					},
				}),
				JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call',
						name: 'shell_command',
						call_id: 'call_2',
						arguments: '{"command":"git status"}',
					},
				}),
				JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call_output',
						call_id: 'call_2',
						output: 'clean',
					},
				}),
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'agent_message', text: fakeAcceptJson },
				}),
			].join('\n')
		);
		expect(codexExecCommand.tracksToolCalls).toBe(true);
		expect(codexExecCommand.toolCallCount).toBe(2);
		expect(
			parseReviewVerdict(codexExecCommand.content, {
				requireObservedToolCall: codexExecCommand.tracksToolCalls,
				observedToolCalls: codexExecCommand.toolCallCount,
			}).ok
		).toBe(true);

		// OMP requires completed shell tool_execution_end (not tool_execution_start or read tool)
		const ompNonShell = parseReviewCliOutput(
			'omp',
			[
				JSON.stringify({ type: 'tool_execution_start', toolName: 'bash' }),
				JSON.stringify({ type: 'tool_execution_end', toolName: 'read', isError: false }),
				JSON.stringify({
					type: 'message_end',
					message: { role: 'assistant', content: [{ type: 'text', text: fakeAcceptJson }] },
				}),
			].join('\n')
		);
		expect(ompNonShell.tracksToolCalls).toBe(true);
		expect(ompNonShell.toolCallCount).toBe(0);
		expect(
			parseReviewVerdict(ompNonShell.content, {
				requireObservedToolCall: ompNonShell.tracksToolCalls,
				observedToolCalls: ompNonShell.toolCallCount,
			}).ok
		).toBe(false);

		const ompWithShell = parseReviewCliOutput(
			'omp',
			[
				JSON.stringify({ type: 'tool_execution_end', toolName: 'bash', isError: false }),
				JSON.stringify({
					type: 'message_end',
					message: { role: 'assistant', content: [{ type: 'text', text: fakeAcceptJson }] },
				}),
			].join('\n')
		);
		expect(ompWithShell.toolCallCount).toBe(1);
		expect(
			parseReviewVerdict(ompWithShell.content, {
				requireObservedToolCall: ompWithShell.tracksToolCalls,
				observedToolCalls: ompWithShell.toolCallCount,
			}).ok
		).toBe(true);
	});
});
