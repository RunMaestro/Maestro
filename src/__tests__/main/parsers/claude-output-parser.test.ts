import { describe, it, expect, beforeEach } from 'vitest';
import { ClaudeOutputParser } from '../../../shared/maestro-lib/parsers/claude-output-parser';
import { clearRememberedClaudeSessionCosts } from '../../../shared/claudeCostTracker';
import { classifyRetryableError } from '../../../shared/retryClassification';

describe('ClaudeOutputParser', () => {
	const parser = new ClaudeOutputParser();

	describe('agentId', () => {
		it('should be claude-code', () => {
			expect(parser.agentId).toBe('claude-code');
		});
	});

	describe('parseJsonLine', () => {
		it('should return null for empty lines', () => {
			expect(parser.parseJsonLine('')).toBeNull();
			expect(parser.parseJsonLine('  ')).toBeNull();
			expect(parser.parseJsonLine('\n')).toBeNull();
		});

		it('should parse system init messages', () => {
			const line = JSON.stringify({
				type: 'system',
				subtype: 'init',
				session_id: 'sess-abc123',
				slash_commands: ['/help', '/compact', '/clear'],
			});

			const event = parser.parseJsonLine(line);
			expect(event).not.toBeNull();
			expect(event?.type).toBe('init');
			expect(event?.sessionId).toBe('sess-abc123');
			expect(event?.slashCommands).toEqual(['/help', '/compact', '/clear']);
			expect(event?.servedModel).toBeUndefined();
		});

		it('reports the model a system init names as the served model', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'system',
					subtype: 'init',
					session_id: 'sess-abc123',
					model: 'claude-opus-4-5-20251101',
				})
			);
			expect(event?.servedModel).toBe('claude-opus-4-5-20251101');
		});

		it('should parse result messages', () => {
			const line = JSON.stringify({
				type: 'result',
				result: 'Here is the answer to your question.',
				session_id: 'sess-abc123',
				modelUsage: {
					'claude-3-sonnet': {
						inputTokens: 1000,
						outputTokens: 500,
						cacheReadInputTokens: 200,
						cacheCreationInputTokens: 100,
						contextWindow: 200000,
					},
				},
				total_cost_usd: 0.05,
			});

			const event = parser.parseJsonLine(line);
			expect(event).not.toBeNull();
			expect(event?.type).toBe('result');
			expect(event?.text).toBe('Here is the answer to your question.');
			expect(event?.sessionId).toBe('sess-abc123');
			expect(event?.usage).toBeDefined();
			expect(event?.usage?.inputTokens).toBe(1000);
			expect(event?.usage?.outputTokens).toBe(500);
			expect(event?.usage?.costUsd).toBe(0.05);
		});

		it('should parse assistant messages as partial text', () => {
			const line = JSON.stringify({
				type: 'assistant',
				session_id: 'sess-abc123',
				message: {
					role: 'assistant',
					content: 'Partial response...',
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event).not.toBeNull();
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('Partial response...');
			expect(event?.sessionId).toBe('sess-abc123');
			expect(event?.isPartial).toBe(true);
			expect(event?.isReasoning).toBeUndefined();
		});

		it('should handle assistant messages with content array', () => {
			const line = JSON.stringify({
				type: 'assistant',
				session_id: 'sess-abc123',
				message: {
					role: 'assistant',
					content: [
						{ type: 'text', text: 'First part.' },
						{ type: 'text', text: ' Second part.' },
					],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event).not.toBeNull();
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('First part. Second part.');
		});

		it('should handle messages with only usage stats', () => {
			const line = JSON.stringify({
				session_id: 'sess-abc123',
				modelUsage: {
					'claude-3-sonnet': {
						inputTokens: 500,
						outputTokens: 200,
					},
				},
				total_cost_usd: 0.02,
			});

			const event = parser.parseJsonLine(line);
			expect(event).not.toBeNull();
			expect(event?.type).toBe('usage');
			expect(event?.usage?.inputTokens).toBe(500);
			expect(event?.usage?.outputTokens).toBe(200);
			expect(event?.usage?.costUsd).toBe(0.02);
		});

		it('should handle system messages without init subtype', () => {
			const line = JSON.stringify({
				type: 'system',
				session_id: 'sess-abc123',
			});

			const event = parser.parseJsonLine(line);
			expect(event).not.toBeNull();
			expect(event?.type).toBe('system');
			expect(event?.sessionId).toBe('sess-abc123');
		});

		it('should handle invalid JSON as text', () => {
			const event = parser.parseJsonLine('not valid json');
			expect(event).not.toBeNull();
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('not valid json');
		});

		it('should preserve raw message', () => {
			const original = {
				type: 'result',
				result: 'Test',
				session_id: 'sess-123',
			};
			const line = JSON.stringify(original);

			const event = parser.parseJsonLine(line);
			expect(event?.raw).toEqual(original);
		});
	});

	describe('extractRefusal (cyber refusal notice)', () => {
		const refusal = (id: string) => ({
			type: 'assistant',
			message: {
				id,
				model: 'claude-opus-5-5',
				content: [{ type: 'thinking', thinking: '' }],
				stop_reason: 'refusal',
				stop_details: {
					type: 'refusal',
					category: 'cyber',
					explanation: 'Cyber safeguards flagged this message.',
					cyber_verification: { type: 'inactive' },
				},
			},
		});

		const reply = {
			type: 'assistant',
			message: { id: 'msg_b', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [] },
		};
		const result = { type: 'result', stop_reason: 'end_turn' };

		it('words a refusal the turn ended on', () => {
			const p = new ClaudeOutputParser();
			expect(p.extractRefusal(refusal('msg_a'))).toBeNull();
			expect(p.extractRefusal({ ...result, stop_reason: 'refusal' })?.notice).toMatch(
				/cyber safeguards refused the request/
			);
		});

		it('words a refusal whose turn never wrote its ending', () => {
			const p = new ClaudeOutputParser();
			p.extractRefusal(refusal('msg_a'));
			expect(p.endRefusal()?.notice).toMatch(/cyber safeguards refused the request/);
		});

		// Claude Code: "safeguards stopped the response above · continuing once".
		it('has no notice when Claude answered after the refusal', () => {
			const p = new ClaudeOutputParser();
			p.extractRefusal(refusal('msg_a'));
			p.extractRefusal(reply);
			const turn = p.extractRefusal(result);
			expect(turn?.recovered).toBe(true);
			expect(turn?.notice).toBeUndefined();
		});

		it("does not word a subagent's refusal", () => {
			const p = new ClaudeOutputParser();
			p.extractRefusal({ ...refusal('msg_a'), parent_tool_use_id: 'toolu_1' });
			expect(p.extractRefusal(result)).toBeNull();
		});
	});

	describe('isResultMessage', () => {
		it('should return true for result events', () => {
			const resultEvent = parser.parseJsonLine(JSON.stringify({ type: 'result', result: 'test' }));
			expect(resultEvent).not.toBeNull();
			expect(parser.isResultMessage(resultEvent!)).toBe(true);
		});

		it('should return false for non-result events', () => {
			const initEvent = parser.parseJsonLine(JSON.stringify({ type: 'system', subtype: 'init' }));
			expect(initEvent).not.toBeNull();
			expect(parser.isResultMessage(initEvent!)).toBe(false);

			const textEvent = parser.parseJsonLine(
				JSON.stringify({ type: 'assistant', message: { content: 'hi' } })
			);
			expect(textEvent).not.toBeNull();
			expect(parser.isResultMessage(textEvent!)).toBe(false);
		});
	});

	describe('extractSessionId', () => {
		it('should extract session ID from init message', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-xyz' })
			);
			expect(parser.extractSessionId(event!)).toBe('sess-xyz');
		});

		it('should extract session ID from result message', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({ type: 'result', result: 'test', session_id: 'sess-123' })
			);
			expect(parser.extractSessionId(event!)).toBe('sess-123');
		});

		it('should return null when no session ID', () => {
			const event = parser.parseJsonLine(JSON.stringify({ type: 'system', subtype: 'init' }));
			expect(parser.extractSessionId(event!)).toBeNull();
		});
	});

	describe('extractUsage', () => {
		it('should extract usage from result message with modelUsage', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'result',
					result: 'test',
					modelUsage: {
						'claude-3-sonnet': {
							inputTokens: 100,
							outputTokens: 50,
							cacheReadInputTokens: 20,
							cacheCreationInputTokens: 10,
							contextWindow: 200000,
						},
					},
					total_cost_usd: 0.01,
				})
			);

			const usage = parser.extractUsage(event!);
			expect(usage).not.toBeNull();
			expect(usage?.inputTokens).toBe(100);
			expect(usage?.outputTokens).toBe(50);
			expect(usage?.cacheReadTokens).toBe(20);
			expect(usage?.cacheCreationTokens).toBe(10);
			expect(usage?.contextWindow).toBe(200000);
			expect(usage?.costUsd).toBe(0.01);
			// The model reported 200000 itself. That it happens to equal the
			// fallback seed does not make it less of a provider report, so it is
			// flagged authoritative (review of PR #1356). Before that fix the
			// "is it LARGER than the fallback" test silently demoted every
			// 200k-and-under model to unreported.
			expect(usage?.contextWindowReported).toBe(true);
		});

		it('flags a genuinely reported context window as provider-reported', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'result',
					result: 'test',
					modelUsage: {
						'claude-opus-5': {
							inputTokens: 100,
							outputTokens: 50,
							contextWindow: 1000000,
						},
					},
					total_cost_usd: 0.01,
				})
			);

			const usage = parser.extractUsage(event!);
			expect(usage?.contextWindow).toBe(1000000);
			expect(usage?.contextWindowReported).toBe(true);
		});

		it('should extract usage with fallback to top-level usage', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'result',
					result: 'test',
					usage: {
						input_tokens: 100,
						output_tokens: 50,
					},
					total_cost_usd: 0.01,
				})
			);

			const usage = parser.extractUsage(event!);
			expect(usage).not.toBeNull();
			expect(usage?.inputTokens).toBe(100);
			expect(usage?.outputTokens).toBe(50);
		});

		it('should return null when no usage stats', () => {
			const event = parser.parseJsonLine(JSON.stringify({ type: 'system', subtype: 'init' }));
			expect(parser.extractUsage(event!)).toBeNull();
		});

		it('should use MAX (not SUM) across multiple models for usage', () => {
			// When multiple models are used in one turn, each reads the same conversation
			// context from cache. Using MAX gives actual context size, SUM would double-count.
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'result',
					result: 'test',
					modelUsage: {
						'claude-3-sonnet': {
							inputTokens: 100,
							outputTokens: 50,
						},
						'claude-3-haiku': {
							inputTokens: 200,
							outputTokens: 100,
						},
					},
				})
			);

			const usage = parser.extractUsage(event!);
			// MAX values: max(100, 200)=200, max(50, 100)=100
			expect(usage?.inputTokens).toBe(200);
			expect(usage?.outputTokens).toBe(100);
		});
	});

	describe('absoluteUsage occupancy snapshot (finding Q1)', () => {
		// A fresh parser per test: the snapshot is per-turn state on the instance,
		// and the shared `parser` above has been fed unrelated messages.
		const assistantMessage = (usage: Record<string, number>, extra: Record<string, unknown> = {}) =>
			JSON.stringify({
				type: 'assistant',
				session_id: 'sess-q1',
				message: {
					id: 'msg-1',
					role: 'assistant',
					content: [{ type: 'text', text: 'working' }],
					usage,
				},
				...extra,
			});

		const resultMessage = (modelUsage: Record<string, unknown>) =>
			JSON.stringify({
				type: 'result',
				result: 'done',
				session_id: 'sess-q1',
				modelUsage,
				total_cost_usd: 0.5,
			});

		it('attaches the LAST assistant call usage, not the sum and not the first call', () => {
			const p = new ClaudeOutputParser();

			p.parseJsonLine(
				assistantMessage({
					input_tokens: 2,
					output_tokens: 90,
					cache_read_input_tokens: 15007,
					cache_creation_input_tokens: 9468,
				})
			);
			p.parseJsonLine(
				assistantMessage({
					input_tokens: 3,
					output_tokens: 40,
					cache_read_input_tokens: 20000,
					cache_creation_input_tokens: 100,
				})
			);
			p.parseJsonLine(
				assistantMessage({
					input_tokens: 2,
					output_tokens: 12,
					cache_read_input_tokens: 24475,
					cache_creation_input_tokens: 109,
				})
			);

			// The CLI's own per-model sum across all three calls - the quantity that
			// overflows the window and pinned the gauge at 0%.
			const event = p.parseJsonLine(
				resultMessage({
					'claude-opus-5': {
						inputTokens: 7,
						outputTokens: 142,
						cacheReadInputTokens: 59482,
						cacheCreationInputTokens: 9677,
						contextWindow: 1000000,
					},
				})
			);

			const usage = p.extractUsage(event!);
			// Top-level fields stay the CLI's turn totals (token spend).
			expect(usage?.inputTokens).toBe(7);
			expect(usage?.cacheReadTokens).toBe(59482);
			// The snapshot is the third call only: 2 / 12 / 24475 / 109.
			expect(usage?.absoluteUsage).toEqual({
				inputTokens: 2,
				outputTokens: 12,
				cacheReadInputTokens: 24475,
				cacheCreationInputTokens: 109,
				reasoningTokens: 0,
			});
		});

		it('is idempotent when stream-json emits an assistant message twice', () => {
			const p = new ClaudeOutputParser();
			const line = assistantMessage({
				input_tokens: 2,
				output_tokens: 12,
				cache_read_input_tokens: 24475,
				cache_creation_input_tokens: 109,
			});

			p.parseJsonLine(line);
			p.parseJsonLine(line);

			const event = p.parseJsonLine(resultMessage({ 'claude-opus-5': { inputTokens: 7 } }));
			expect(event?.usage?.absoluteUsage?.cacheReadInputTokens).toBe(24475);
		});

		it('ignores subagent assistant messages, which have their own context window', () => {
			const p = new ClaudeOutputParser();

			p.parseJsonLine(
				assistantMessage({
					input_tokens: 2,
					output_tokens: 12,
					cache_read_input_tokens: 24475,
					cache_creation_input_tokens: 109,
				})
			);
			p.parseJsonLine(
				assistantMessage(
					{
						input_tokens: 5,
						output_tokens: 20,
						cache_read_input_tokens: 900,
						cache_creation_input_tokens: 3,
					},
					{ parent_tool_use_id: 'toolu_subagent' }
				)
			);

			const event = p.parseJsonLine(resultMessage({ 'claude-opus-5': { inputTokens: 7 } }));
			// The main-transcript call, not the subagent's much smaller one.
			expect(event?.usage?.absoluteUsage?.cacheReadInputTokens).toBe(24475);
		});

		it('does not leak a snapshot across turns', () => {
			const p = new ClaudeOutputParser();

			p.parseJsonLine(
				assistantMessage({
					input_tokens: 2,
					output_tokens: 12,
					cache_read_input_tokens: 24475,
					cache_creation_input_tokens: 109,
				})
			);
			p.parseJsonLine(resultMessage({ 'claude-opus-5': { inputTokens: 7 } }));

			// Second turn: no assistant message carried usage this time.
			const event = p.parseJsonLine(resultMessage({ 'claude-opus-5': { inputTokens: 9 } }));
			expect(event?.usage).toBeDefined();
			expect(event?.usage?.absoluteUsage).toBeUndefined();
		});

		it('omits the snapshot when assistant messages carry no usage', () => {
			const p = new ClaudeOutputParser();

			p.parseJsonLine(
				JSON.stringify({
					type: 'assistant',
					message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
				})
			);

			const event = p.parseJsonLine(resultMessage({ 'claude-opus-5': { inputTokens: 7 } }));
			expect(event?.usage?.absoluteUsage).toBeUndefined();
		});
	});

	describe('callUsage (per-call spend for the Throughput Gauge)', () => {
		const row = (
			id: string | undefined,
			usage: Record<string, number>,
			extra: Record<string, unknown> = {}
		) =>
			JSON.stringify({
				type: 'assistant',
				session_id: 'sess-calls',
				message: {
					...(id ? { id } : {}),
					role: 'assistant',
					content: [{ type: 'text', text: 'working' }],
					usage,
				},
				...extra,
			});
		const callUsage = {
			input_tokens: 2,
			output_tokens: 1305,
			cache_read_input_tokens: 164251,
			cache_creation_input_tokens: 1072,
		};

		it('reports a call once, on its first row, however many rows repeat its usage', () => {
			const p = new ClaudeOutputParser();

			expect(p.parseJsonLine(row('msg-1', callUsage))?.callUsage).toEqual({
				inputTokens: 2,
				outputTokens: 1305,
				cacheReadInputTokens: 164251,
				cacheCreationInputTokens: 1072,
			});
			expect(p.parseJsonLine(row('msg-1', callUsage))?.callUsage).toBeUndefined();
			expect(p.parseJsonLine(row('msg-1', callUsage))?.callUsage).toBeUndefined();
		});

		it('reports only the growth when a later row of the same call carries more', () => {
			const p = new ClaudeOutputParser();

			p.parseJsonLine(row('msg-1', { ...callUsage, output_tokens: 100 }));
			expect(p.parseJsonLine(row('msg-1', callUsage))?.callUsage).toEqual({
				inputTokens: 0,
				outputTokens: 1205,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
			});
			// A smaller repeat neither goes negative nor lowers the mark.
			expect(
				p.parseJsonLine(row('msg-1', { ...callUsage, output_tokens: 50 }))?.callUsage
			).toBeUndefined();
			expect(p.parseJsonLine(row('msg-1', callUsage))?.callUsage).toBeUndefined();
		});

		it('reports each new call, subagent calls included', () => {
			const p = new ClaudeOutputParser();

			p.parseJsonLine(row('msg-1', callUsage));
			expect(
				p.parseJsonLine(row('msg-2', { input_tokens: 5, output_tokens: 40 }))?.callUsage
			).toMatchObject({ inputTokens: 5, outputTokens: 40 });
			expect(
				p.parseJsonLine(
					row(
						'msg-sub',
						{ input_tokens: 9, output_tokens: 70 },
						{ parent_tool_use_id: 'toolu_task' }
					)
				)?.callUsage
			).toMatchObject({ inputTokens: 9, outputTokens: 70 });
		});

		it('counts every row of a message with no id, which cannot be matched to its repeats', () => {
			const p = new ClaudeOutputParser();

			expect(p.parseJsonLine(row(undefined, callUsage))?.callUsage?.outputTokens).toBe(1305);
			expect(p.parseJsonLine(row(undefined, callUsage))?.callUsage?.outputTokens).toBe(1305);
		});

		it('forgets the turn at the result, and leaves usage-less and all-zero rows unset', () => {
			const p = new ClaudeOutputParser();

			p.parseJsonLine(row('msg-1', callUsage));
			p.parseJsonLine(
				JSON.stringify({
					type: 'result',
					result: 'done',
					session_id: 'sess-calls',
					total_cost_usd: 0,
				})
			);
			// A new turn starts from nothing, even for a reused id.
			expect(p.parseJsonLine(row('msg-1', callUsage))?.callUsage?.outputTokens).toBe(1305);
			expect(
				p.parseJsonLine(
					JSON.stringify({
						type: 'assistant',
						message: { id: 'msg-x', role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
					})
				)?.callUsage
			).toBeUndefined();
			expect(
				p.parseJsonLine(row('msg-z', { input_tokens: 0, output_tokens: 0 }))?.callUsage
			).toBeUndefined();
		});
	});

	describe('extractSlashCommands', () => {
		it('should extract slash commands from init message', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'system',
					subtype: 'init',
					slash_commands: ['/help', '/compact', '/clear', '/exit'],
				})
			);

			const commands = parser.extractSlashCommands(event!);
			expect(commands).toEqual(['/help', '/compact', '/clear', '/exit']);
		});

		it('should return null when no slash commands', () => {
			const event = parser.parseJsonLine(JSON.stringify({ type: 'result', result: 'test' }));
			expect(parser.extractSlashCommands(event!)).toBeNull();
		});
	});

	describe('toolUseBlocks extraction', () => {
		it('should extract tool_use blocks from assistant messages', () => {
			const line = JSON.stringify({
				type: 'assistant',
				session_id: 'sess-abc123',
				message: {
					role: 'assistant',
					content: [
						{ type: 'text', text: 'Let me read that file' },
						{ type: 'tool_use', id: 'toolu_123', name: 'Read', input: { file: 'foo.ts' } },
					],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event).not.toBeNull();
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('Let me read that file');
			expect(event?.toolUseBlocks).toBeDefined();
			expect(event?.toolUseBlocks).toHaveLength(1);
			expect(event?.toolUseBlocks?.[0]).toEqual({
				name: 'Read',
				id: 'toolu_123',
				input: { file: 'foo.ts' },
			});
		});

		it('should extract multiple tool_use blocks', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: [
						{ type: 'text', text: 'I will read and edit files' },
						{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file: 'a.ts' } },
						{ type: 'tool_use', id: 'toolu_2', name: 'Edit', input: { file: 'b.ts', changes: [] } },
					],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.toolUseBlocks).toHaveLength(2);
			expect(event?.toolUseBlocks?.[0].name).toBe('Read');
			expect(event?.toolUseBlocks?.[1].name).toBe('Edit');
		});

		it('should not include toolUseBlocks when there are no tool_use blocks', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: [{ type: 'text', text: 'Just text, no tools' }],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('Just text, no tools');
			expect(event?.toolUseBlocks).toBeUndefined();
		});

		it('should not include toolUseBlocks for string content', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: 'String content, not array',
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('String content, not array');
			expect(event?.toolUseBlocks).toBeUndefined();
		});

		it('should handle tool_use blocks without id field', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.toolUseBlocks).toHaveLength(1);
			expect(event?.toolUseBlocks?.[0].name).toBe('Bash');
			expect(event?.toolUseBlocks?.[0].id).toBeUndefined();
			expect(event?.toolUseBlocks?.[0].input).toEqual({ command: 'ls' });
		});

		it('should skip tool_use blocks without name', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: [
						{ type: 'tool_use', id: 'toolu_valid', name: 'Read', input: {} },
						{ type: 'tool_use', id: 'toolu_invalid' }, // Missing name
					],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.toolUseBlocks).toHaveLength(1);
			expect(event?.toolUseBlocks?.[0].name).toBe('Read');
		});

		it('should extract tool_use blocks even with no text content', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file: 'x.ts' } }],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('');
			expect(event?.toolUseBlocks).toHaveLength(1);
		});
	});

	describe('tool_result extraction', () => {
		// Fresh parser per test: tool_use id -> name correlation is instance state.
		const toolUseLine = (id: string, name: string) =>
			JSON.stringify({
				type: 'assistant',
				message: { content: [{ type: 'tool_use', id, name, input: { file: 'x.ts' } }] },
			});
		const toolResultLine = (toolUseId: string, content: unknown, isError?: boolean) =>
			JSON.stringify({
				type: 'user',
				message: {
					role: 'user',
					content: [
						{
							type: 'tool_result',
							tool_use_id: toolUseId,
							content,
							...(isError === undefined ? {} : { is_error: isError }),
						},
					],
				},
			});

		it('should emit a completed tool_use event correlated to the earlier tool_use', () => {
			const p = new ClaudeOutputParser();
			p.parseJsonLine(toolUseLine('toolu_abc', 'Read'));

			const event = p.parseJsonLine(toolResultLine('toolu_abc', 'file contents here'));
			expect(event?.type).toBe('tool_use');
			expect(event?.toolCallId).toBe('toolu_abc');
			expect(event?.toolName).toBe('Read');
			expect(event?.toolState).toEqual({
				status: 'completed',
				output: 'file contents here',
			});
		});

		it('should emit status failed when is_error is true', () => {
			const p = new ClaudeOutputParser();
			p.parseJsonLine(toolUseLine('toolu_err', 'Bash'));

			const event = p.parseJsonLine(toolResultLine('toolu_err', 'command not found', true));
			expect(event?.toolName).toBe('Bash');
			expect((event?.toolState as { status: string }).status).toBe('failed');
		});

		it('should fall back to a generic tool name for unknown tool_use_id', () => {
			const p = new ClaudeOutputParser();

			const event = p.parseJsonLine(toolResultLine('toolu_unseen', 'output'));
			expect(event?.type).toBe('tool_use');
			expect(event?.toolCallId).toBe('toolu_unseen');
			expect(event?.toolName).toBe('Tool');
		});

		it('should flatten array content into a single output string', () => {
			const p = new ClaudeOutputParser();
			p.parseJsonLine(toolUseLine('toolu_arr', 'Grep'));

			const event = p.parseJsonLine(
				toolResultLine('toolu_arr', [
					{ type: 'text', text: 'line one\n' },
					{ type: 'image', source: {} },
					{ type: 'text', text: 'line two' },
				])
			);
			expect((event?.toolState as { output: string }).output).toBe('line one\nline two');
		});

		it('should not reuse a tool name once its result has been emitted', () => {
			const p = new ClaudeOutputParser();
			p.parseJsonLine(toolUseLine('toolu_once', 'Edit'));

			expect(p.parseJsonLine(toolResultLine('toolu_once', 'ok'))?.toolName).toBe('Edit');
			expect(p.parseJsonLine(toolResultLine('toolu_once', 'ok'))?.toolName).toBe('Tool');
		});

		it('should carry extra parallel tool_results in toolResultBlocks', () => {
			const p = new ClaudeOutputParser();
			p.parseJsonLine(toolUseLine('toolu_a', 'Read'));
			p.parseJsonLine(toolUseLine('toolu_b', 'Grep'));

			// One user message bundling two parallel tool_result blocks.
			const event = p.parseJsonLine(
				JSON.stringify({
					type: 'user',
					message: {
						role: 'user',
						content: [
							{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'a-out' },
							{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'b-out', is_error: true },
						],
					},
				})
			);

			// Primary result stays in the top-level fields (existing behavior).
			expect(event?.type).toBe('tool_use');
			expect(event?.toolCallId).toBe('toolu_a');
			expect(event?.toolName).toBe('Read');
			expect((event?.toolState as { status: string }).status).toBe('completed');

			// The second parallel result rides along so it is not left running.
			expect(event?.toolResultBlocks).toHaveLength(1);
			expect(event?.toolResultBlocks?.[0].toolCallId).toBe('toolu_b');
			expect(event?.toolResultBlocks?.[0].toolName).toBe('Grep');
			expect((event?.toolResultBlocks?.[0].toolState as { status: string }).status).toBe('failed');
		});

		it('should omit toolResultBlocks for a single tool_result', () => {
			const p = new ClaudeOutputParser();
			p.parseJsonLine(toolUseLine('toolu_solo', 'Read'));
			const event = p.parseJsonLine(toolResultLine('toolu_solo', 'ok'));
			expect(event?.toolResultBlocks).toBeUndefined();
		});

		it('should not emit tool_result text as assistant prose', () => {
			const p = new ClaudeOutputParser();
			const event = p.parseJsonLine(toolResultLine('toolu_x', 'raw tool output'));
			expect(event?.type).not.toBe('text');
			expect(event?.text).toBeUndefined();
		});

		it('should leave ordinary user messages as system events', () => {
			const p = new ClaudeOutputParser();
			const event = p.parseJsonLine(
				JSON.stringify({
					type: 'user',
					message: { role: 'user', content: 'hello there' },
				})
			);
			expect(event?.type).toBe('system');
		});
	});

	describe('parent_tool_use_id (Task subagents)', () => {
		it('should carry parentToolUseId on subagent tool_use blocks', () => {
			const p = new ClaudeOutputParser();
			const event = p.parseJsonLine(
				JSON.stringify({
					type: 'assistant',
					parent_tool_use_id: 'toolu_task_1',
					message: {
						role: 'assistant',
						content: [
							{ type: 'tool_use', id: 'toolu_child', name: 'Grep', input: { pattern: 'x' } },
						],
					},
				})
			);

			expect(event?.parentToolUseId).toBe('toolu_task_1');
			expect(event?.toolUseBlocks?.[0]?.name).toBe('Grep');
		});

		it('should carry parentToolUseId on subagent text events', () => {
			const p = new ClaudeOutputParser();
			const event = p.parseJsonLine(
				JSON.stringify({
					type: 'assistant',
					parent_tool_use_id: 'toolu_task_1',
					message: { role: 'assistant', content: [{ type: 'text', text: 'searching...' }] },
				})
			);

			expect(event?.type).toBe('text');
			expect(event?.parentToolUseId).toBe('toolu_task_1');
		});

		it('should carry parentToolUseId on subagent tool_result events', () => {
			const p = new ClaudeOutputParser();
			p.parseJsonLine(
				JSON.stringify({
					type: 'assistant',
					parent_tool_use_id: 'toolu_task_1',
					message: {
						role: 'assistant',
						content: [{ type: 'tool_use', id: 'toolu_child', name: 'Grep', input: {} }],
					},
				})
			);

			const event = p.parseJsonLine(
				JSON.stringify({
					type: 'user',
					parent_tool_use_id: 'toolu_task_1',
					message: {
						role: 'user',
						content: [{ type: 'tool_result', tool_use_id: 'toolu_child', content: 'no matches' }],
					},
				})
			);

			expect(event?.type).toBe('tool_use');
			expect(event?.parentToolUseId).toBe('toolu_task_1');
		});

		it('should leave parentToolUseId undefined for main-transcript messages', () => {
			const p = new ClaudeOutputParser();
			const event = p.parseJsonLine(
				JSON.stringify({
					type: 'assistant',
					message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
				})
			);

			expect(event?.parentToolUseId).toBeUndefined();
		});

		it('should normalize a null parent_tool_use_id to undefined', () => {
			const p = new ClaudeOutputParser();
			const event = p.parseJsonLine(
				JSON.stringify({
					type: 'assistant',
					parent_tool_use_id: null,
					message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
				})
			);

			expect(event?.parentToolUseId).toBeUndefined();
		});
	});

	describe('thinking blocks extraction', () => {
		it('should extract thinking content from assistant messages', () => {
			const line = JSON.stringify({
				type: 'assistant',
				session_id: 'sess-abc123',
				message: {
					role: 'assistant',
					content: [{ type: 'thinking', thinking: 'Let me analyze this codebase...' }],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event).not.toBeNull();
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('Let me analyze this codebase...');
			expect(event?.isPartial).toBe(true);
			expect(event?.isReasoning).toBe(true);
		});

		it('should prioritize thinking content over text content', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: [
						{ type: 'thinking', thinking: 'Analyzing the problem...' },
						{ type: 'text', text: 'Some response text' },
					],
				},
			});

			const event = parser.parseJsonLine(line);
			// Thinking content should be emitted for thinking-chunk events
			expect(event?.text).toBe('Analyzing the problem...');
			expect(event?.isReasoning).toBe(true);
		});

		it('should extract multiple thinking blocks', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: [
						{ type: 'thinking', thinking: 'First I will analyze ' },
						{ type: 'thinking', thinking: 'the code structure.' },
					],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.text).toBe('First I will analyze the code structure.');
			expect(event?.isReasoning).toBe(true);
		});

		it('should fall back to text content when no thinking blocks', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: [{ type: 'text', text: 'Here is my response.' }],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.text).toBe('Here is my response.');
			expect(event?.isReasoning).toBeUndefined();
		});

		it('should ignore redacted_thinking blocks', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: [
						{ type: 'redacted_thinking', signature: 'encrypted_content' },
						{ type: 'text', text: 'Response after redacted thinking' },
					],
				},
			});

			const event = parser.parseJsonLine(line);
			// Should fall back to text since redacted_thinking is ignored
			expect(event?.text).toBe('Response after redacted thinking');
			expect(event?.isReasoning).toBeUndefined();
		});

		it('should handle thinking blocks alongside tool_use blocks', () => {
			const line = JSON.stringify({
				type: 'assistant',
				message: {
					content: [
						{ type: 'thinking', thinking: 'I need to read the file.' },
						{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file: 'test.ts' } },
					],
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.text).toBe('I need to read the file.');
			expect(event?.isReasoning).toBe(true);
			expect(event?.toolUseBlocks).toHaveLength(1);
			expect(event?.toolUseBlocks?.[0].name).toBe('Read');
		});
	});

	describe('edge cases', () => {
		it('should handle empty result string', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({ type: 'result', result: '', session_id: 'sess-123' })
			);
			expect(event?.type).toBe('result');
			expect(event?.text).toBe('');
		});

		it('should handle missing message content', () => {
			const event = parser.parseJsonLine(JSON.stringify({ type: 'assistant', message: {} }));
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('');
		});

		it('should handle content array with no text blocks', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'assistant',
					message: {
						content: [{ type: 'image', source: {} }],
					},
				})
			);
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('');
		});

		it('should handle zero cost', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'result',
					result: 'test',
					total_cost_usd: 0,
				})
			);
			expect(event?.usage?.costUsd).toBe(0);
		});
	});

	describe('Stop hook continuations', () => {
		const assistantText = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
			type: 'assistant',
			message: { id, role: 'assistant', content: [{ type: 'text', text }] },
			...extra,
		});
		const assistantTool = (id: string) => ({
			type: 'assistant',
			message: {
				id,
				role: 'assistant',
				content: [{ type: 'tool_use', id: `tool-${id}`, name: 'Bash', input: {} }],
			},
		});
		const toolResult = (id: string) => ({
			type: 'user',
			message: {
				role: 'user',
				content: [{ type: 'tool_result', tool_use_id: `tool-${id}`, content: 'ok' }],
			},
		});
		const stopHookFeedback = {
			type: 'user',
			message: {
				role: 'user',
				content: [
					{
						type: 'text',
						text: 'Stop hook feedback:\n[scripts/stop-if-dirty.sh]: Uncommitted changes: 8 paths.',
					},
				],
			},
		};
		const result = (text: string) => ({ type: 'result', subtype: 'success', result: text });
		const feed = (p: ClaudeOutputParser, messages: object[]) =>
			messages.map((message) => p.parseJsonObject(message));

		it('keeps the reply a Stop hook held back ahead of the post-hook text', () => {
			const p = new ClaudeOutputParser();
			const events = feed(p, [
				assistantText('m1', 'Email login never went live.'),
				stopHookFeedback,
				assistantText('m2', 'I committed the 8 paths.'),
				result('I committed the 8 paths.'),
			]);

			expect(events[events.length - 1]?.text).toBe(
				'Email login never went live.\n\n---\n\nI committed the 8 paths.'
			);
		});

		it('does not hold narration that led to a tool call', () => {
			const p = new ClaudeOutputParser();
			const events = feed(p, [
				assistantText('m1', 'Deploying now.'),
				assistantTool('m1'),
				toolResult('m1'),
				assistantText('m2', 'Charts are live.'),
				stopHookFeedback,
				assistantText('m3', 'Nothing to commit.'),
				result('Nothing to commit.'),
			]);

			expect(events[events.length - 1]?.text).toBe('Charts are live.\n\n---\n\nNothing to commit.');
		});

		it('leaves a turn with no Stop hook block unchanged', () => {
			const p = new ClaudeOutputParser();
			const events = feed(p, [assistantText('m1', 'Paris.'), result('Paris.')]);

			expect(events[events.length - 1]?.text).toBe('Paris.');
		});

		it('ignores subagent messages and starts the next turn clean', () => {
			const p = new ClaudeOutputParser();
			feed(p, [assistantText('m1', 'First answer.'), stopHookFeedback, result('Follow-up.')]);
			const events = feed(p, [
				assistantText('s1', 'Subagent text.', { parent_tool_use_id: 'task-1' }),
				{ ...stopHookFeedback, parent_tool_use_id: 'task-1' },
				assistantText('m2', 'Second answer.'),
				result('Second answer.'),
			]);

			expect(events[events.length - 1]?.text).toBe('Second answer.');
		});

		it('survives duplicate emission and re-parsing of the same lines', () => {
			const p = new ClaudeOutputParser();
			const reply = assistantText('m1', 'The answer.');
			const final = result('Follow-up.');
			feed(p, [
				reply,
				reply,
				stopHookFeedback,
				stopHookFeedback,
				assistantText('m2', 'Follow-up.'),
			]);

			const first = p.parseJsonObject(final);
			const reparsed = p.parseJsonObject(final);

			expect(first?.text).toBe('The answer.\n\n---\n\nFollow-up.');
			expect(reparsed?.text).toBe(first?.text);
		});
	});

	describe('detectErrorFromLine', () => {
		it('should return null for empty lines', () => {
			expect(parser.detectErrorFromLine('')).toBeNull();
			expect(parser.detectErrorFromLine('  ')).toBeNull();
		});

		it('should return null for normal output', () => {
			expect(parser.detectErrorFromLine('Hello, how can I help you?')).toBeNull();
		});

		it('should detect auth errors from JSON', () => {
			const line = JSON.stringify({ type: 'error', message: 'Invalid API key' });
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('auth_expired');
			expect(error?.agentId).toBe('claude-code');
			expect(error?.recoverable).toBe(true);
			expect(error?.timestamp).toBeGreaterThan(0);
		});

		it('should detect token exhaustion errors from JSON', () => {
			const line = JSON.stringify({ error: 'context is too long' });
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('token_exhaustion');
		});

		it('should detect rate limit errors from JSON', () => {
			const line = JSON.stringify({ type: 'error', message: 'Rate limit exceeded' });
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('rate_limited');
		});

		it('should detect network errors from JSON', () => {
			const line = JSON.stringify({ error: 'Connection failed' });
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('network_error');
		});

		it('should extract error from JSON error field', () => {
			const jsonLine = JSON.stringify({ error: 'rate limit exceeded' });
			const error = parser.detectErrorFromLine(jsonLine);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('rate_limited');
		});

		it('should extract error from embedded JSON in stderr-style output', () => {
			// This is the format from stderr when streaming fails
			const line =
				'Error streaming, falling back to non-streaming mode: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 206491 tokens > 200000 maximum"}}';
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('token_exhaustion');
			expect(error?.message).toContain('206,491');
			expect(error?.message).toContain('200,000');
		});

		it('should extract error from embedded JSON with nested error structure', () => {
			const line = 'Some prefix text {"type":"error","error":{"message":"rate limit exceeded"}}';
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('rate_limited');
		});

		it('should NOT detect errors from plain text (only JSON)', () => {
			// Plain text errors should come through stderr or exit codes, not stdout
			expect(parser.detectErrorFromLine('Error: Invalid API key')).toBeNull();
			expect(parser.detectErrorFromLine('Rate limit exceeded')).toBeNull();
			expect(parser.detectErrorFromLine('Connection failed')).toBeNull();
		});

		it('should preserve the original line in raw data', () => {
			const line = JSON.stringify({ type: 'error', message: 'Invalid API key' });
			const error = parser.detectErrorFromLine(line);
			expect(error?.raw?.errorLine).toBe(line);
		});

		it('should return unknown error for unrecognized structured JSON errors', () => {
			const line = JSON.stringify({
				type: 'turn.failed',
				error: { message: 'some novel error we have never seen before' },
			});
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('unknown');
			expect(error?.message).toBe('some novel error we have never seen before');
			expect(error?.agentId).toBe('claude-code');
			expect(error?.recoverable).toBe(true);
			expect(error?.parsedJson).toBeDefined();
		});

		it('should include parsedJson on matched pattern errors', () => {
			const line = JSON.stringify({ type: 'error', message: 'Invalid API key' });
			const error = parser.detectErrorFromLine(line);
			expect(error?.parsedJson).toBeDefined();
		});

		it('should NOT treat system api_retry events as errors', () => {
			// Claude Code emits these when retrying HTTP 429/529; the turn ultimately
			// succeeds. The `error` field here is a retry-category tag, not a failure.
			const line = JSON.stringify({
				type: 'system',
				subtype: 'api_retry',
				attempt: 1,
				max_retries: 10,
				retry_delay_ms: 549.5,
				error_status: 529,
				error: 'rate_limit',
				session_id: 'b63e648d-360f-44b7-a9b0-6dc63b609241',
				uuid: '1b397bb3-2e6f-4821-8547-e026d8d11817',
			});
			expect(parser.detectErrorFromLine(line)).toBeNull();
		});

		it('should NOT treat system init events as errors even if they carry an error field', () => {
			const line = JSON.stringify({
				type: 'system',
				subtype: 'init',
				session_id: 'abc',
				error: 'something',
			});
			expect(parser.detectErrorFromLine(line)).toBeNull();
		});
	});

	describe('isProvisionalErrorNotice', () => {
		// Captured live: Claude Code emitted this, retried the call itself, and kept
		// working for another twenty minutes before any result.
		const connectionLost = {
			type: 'assistant',
			error: 'server_error',
			is_api_error_message: true,
			message: {
				model: '<synthetic>',
				role: 'assistant',
				content: [
					{
						type: 'text',
						text: 'API Error: Connection lost mid-response. The response above may be incomplete.',
					},
				],
			},
			session_id: 'sess-1',
		};

		it('is still detected as an error', () => {
			expect(parser.detectErrorFromParsed(connectionLost)).not.toBeNull();
		});

		it('flags a synthetic API error message as provisional', () => {
			expect(parser.isProvisionalErrorNotice(connectionLost)).toBe(true);
		});

		it("reports the notice's own words when they match no pattern", () => {
			expect(parser.detectErrorFromParsed(connectionLost)).toMatchObject({
				type: 'unknown',
				message: 'API Error: Connection lost mid-response. The response above may be incomplete.',
			});
		});

		it('keeps the bare tag when the notice has no text', () => {
			expect(
				parser.detectErrorFromParsed({
					...connectionLost,
					message: { ...connectionLost.message, content: [] },
				})
			).toMatchObject({ type: 'unknown', message: 'server_error' });
		});

		// Captured from `claude --print` against a gateway that answers 424. The error
		// dialog read "unknown", which is the tag.
		it.each([
			"API Error: 424 Adverserial's server failed its attestation check, so ACK did not send this message.",
			// The gateway's reason quotes a network fault that is not the user's own.
			"API Error: 424 Adverserial's server is not reachable, so ACK did not send this message. ACK's reason: could not reach the attestation endpoint: [Errno 54] Connection reset by peer.",
		])("shows the server's message for a 424: %s", (text) => {
			const shown = { type: 'unknown', message: text, recoverable: true };
			expect(
				parser.detectErrorFromParsed({
					type: 'assistant',
					error: 'unknown',
					is_api_error_message: true,
					api_error_status: 424,
					api_error_type: 'invalid_request_error',
					message: {
						model: '<synthetic>',
						role: 'assistant',
						stop_reason: 'stop_sequence',
						content: [{ type: 'text', text }],
					},
					session_id: 'sess-1',
				})
			).toMatchObject(shown);
			expect(
				parser.detectErrorFromParsed({
					type: 'result',
					subtype: 'success',
					is_error: true,
					api_error_status: 424,
					result: text,
					session_id: 'sess-1',
				})
			).toMatchObject(shown);
		});

		// Captured live from `claude --print` when the transcript outgrew the
		// context window. The tag alone classified as `unknown`.
		it('classifies a notice from its text when the tag matches no pattern', () => {
			const promptTooLong = {
				type: 'assistant',
				error: 'invalid_request',
				is_api_error_message: true,
				message: {
					model: '<synthetic>',
					role: 'assistant',
					stop_reason: 'stop_sequence',
					content: [{ type: 'text', text: 'Prompt is too long' }],
				},
				session_id: 'sess-1',
			};

			expect(parser.isProvisionalErrorNotice(promptTooLong)).toBe(true);
			expect(parser.detectErrorFromParsed(promptTooLong)).toMatchObject({
				type: 'token_exhaustion',
				message: 'Prompt is too long. Try a shorter message or start a new session.',
			});
		});

		it('does not classify a real model message from its text', () => {
			expect(
				parser.detectErrorFromParsed({
					type: 'assistant',
					error: 'invalid_request',
					message: {
						model: 'claude-opus-5',
						role: 'assistant',
						content: [{ type: 'text', text: 'Prompt is too long' }],
					},
				})
			).toMatchObject({ type: 'unknown', message: 'invalid_request' });
		});

		it('accepts the camelCase flag or the synthetic model on its own', () => {
			expect(
				parser.isProvisionalErrorNotice({
					type: 'assistant',
					error: 'server_error',
					isApiErrorMessage: true,
				})
			).toBe(true);
			expect(
				parser.isProvisionalErrorNotice({
					type: 'assistant',
					error: 'server_error',
					message: { model: '<synthetic>' },
				})
			).toBe(true);
		});

		it('treats error events and real model messages as final', () => {
			expect(parser.isProvisionalErrorNotice({ type: 'error', message: 'Invalid API key' })).toBe(
				false
			);
			expect(parser.isProvisionalErrorNotice({ error: 'context is too long' })).toBe(false);
			expect(
				parser.isProvisionalErrorNotice({
					type: 'assistant',
					error: 'server_error',
					message: { model: 'claude-opus-5' },
				})
			).toBe(false);
			expect(parser.isProvisionalErrorNotice(null)).toBe(false);
		});
	});

	describe('detectErrorFromExit', () => {
		it('should return null for exit code 0', () => {
			expect(parser.detectErrorFromExit(0, '', '')).toBeNull();
			expect(parser.detectErrorFromExit(0, 'some stderr', 'some stdout')).toBeNull();
		});

		it('should detect auth errors from stderr', () => {
			const error = parser.detectErrorFromExit(1, 'Invalid API key', '');
			expect(error).not.toBeNull();
			expect(error?.type).toBe('auth_expired');
			expect(error?.raw?.exitCode).toBe(1);
			expect(error?.raw?.stderr).toBe('Invalid API key');
		});

		it('should detect errors from stdout if not in stderr', () => {
			const error = parser.detectErrorFromExit(1, '', 'rate limit exceeded');
			expect(error).not.toBeNull();
			expect(error?.type).toBe('rate_limited');
		});

		// Stream-json events were classified line by line as they arrived. Matched
		// again at exit as one blob, an answer that discussed rate limits turned a
		// dropped connection into a "Rate limited" error.
		it('does not classify a non-zero exit from the stream-json events on stdout', () => {
			const stdout = JSON.stringify({
				type: 'assistant',
				message: { content: [{ type: 'text', text: 'I added backoff for the rate limit.' }] },
			});
			const error = parser.detectErrorFromExit(255, '', stdout);
			expect(error?.type).toBe('agent_crashed');
		});

		it('should extract detailed token counts from embedded JSON in stderr', () => {
			const stderr =
				'Error streaming, falling back to non-streaming mode: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 206491 tokens > 200000 maximum"}}';
			const error = parser.detectErrorFromExit(1, stderr, '');
			expect(error).not.toBeNull();
			expect(error?.type).toBe('token_exhaustion');
			expect(error?.message).toContain('206,491');
			expect(error?.message).toContain('200,000');
			expect(error?.raw?.stderr).toBe(stderr);
		});

		it('should return agent_crashed for unrecognized non-zero exit', () => {
			const error = parser.detectErrorFromExit(1, 'Some unknown error', '');
			expect(error).not.toBeNull();
			expect(error?.type).toBe('agent_crashed');
			expect(error?.message).toContain('exited with code 1');
			expect(error?.recoverable).toBe(true);
		});

		it('should handle different exit codes', () => {
			const error1 = parser.detectErrorFromExit(127, '', '');
			expect(error1?.message).toContain('exited with code 127');

			const error2 = parser.detectErrorFromExit(-1, '', '');
			expect(error2?.message).toContain('exited with code -1');
		});
	});

	describe('plan-limit notices in result events', () => {
		it('reports the session-limit notice as a recoverable rate_limited error', () => {
			const notice = "You've hit your session limit · resets 11:40am (America/Chicago)";
			const error = parser.detectErrorFromParsed({
				type: 'result',
				subtype: 'success',
				result: notice,
				session_id: 'sess-1',
			});
			expect(error).not.toBeNull();
			expect(error?.type).toBe('rate_limited');
			expect(error?.recoverable).toBe(true);
			// The CLI's own wording is preserved so the reset time survives to the
			// retry scheduler and to the user.
			expect(error?.message).toBe(notice);
			expect(error?.parsedJson).toMatchObject({ result: notice });
		});

		it('reports the legacy "usage limit reached|<epoch>" marker', () => {
			const error = parser.detectErrorFromParsed({
				type: 'result',
				result: 'Claude AI usage limit reached|1755500000',
			});
			expect(error?.type).toBe('rate_limited');
			expect(error?.message).toBe('Claude AI usage limit reached|1755500000');
		});

		it('recognizes weekly and 5-hour limit phrasing', () => {
			for (const notice of [
				"You've hit your weekly limit · resets Monday at 9am (America/Chicago)",
				"You've hit your 5-hour limit · resets 3pm (Europe/London)",
			]) {
				expect(parser.detectErrorFromParsed({ type: 'result', result: notice })).not.toBeNull();
			}
		});

		it('does NOT flag a normal answer that merely discusses limits', () => {
			const chatty =
				'Here is what happens when you hit your usage limit: the CLI prints a notice and ' +
				'Maestro schedules a retry. Rate limit handling lives in retryClassification.ts.';
			expect(parser.detectErrorFromParsed({ type: 'result', result: chatty })).toBeNull();
			expect(
				parser.detectErrorFromParsed({ type: 'result', result: 'All done - tests pass.' })
			).toBeNull();
		});

		// THE SHAPE THAT ACTUALLY HAPPENS. Copied from a real captured transcript
		// (2026-08-22), trimmed of identifiers. Claude Code does not emit an error
		// event for a hit plan limit - it emits a SYNTHETIC ASSISTANT MESSAGE whose
		// text is the banner, with the reset time in `quotaLimits.resetsAt`.
		//
		// Before this was handled, `detectErrorFromParsed` took the generic
		// `obj.error` branch, classified the bare tag "rate_limit" as `unknown`,
		// and `classifyRetryableError` returned null - so no retry was ever
		// scheduled and the notice rendered as an ordinary reply.
		it('reports the real synthetic-assistant limit message', () => {
			const error = parser.detectErrorFromParsed({
				type: 'assistant',
				error: 'rate_limit',
				isApiErrorMessage: true,
				apiErrorStatus: 429,
				quotaLimits: {
					status: 'rejected',
					resetsAt: 1787416800,
					rateLimitType: 'five_hour',
					overageStatus: 'rejected',
					overageDisabledReason: 'out_of_credits',
				},
				message: {
					role: 'assistant',
					model: '<synthetic>',
					stop_reason: 'stop_sequence',
					content: [
						{
							type: 'text',
							text: "You've hit your session limit · resets 11:40am (America/Chicago)",
						},
					],
				},
			});
			expect(error).not.toBeNull();
			expect(error?.type).toBe('rate_limited');
			expect(error?.recoverable).toBe(true);
			expect(error?.message).toBe(
				"You've hit your session limit · resets 11:40am (America/Chicago)"
			);
			// quotaLimits must survive onto parsedJson - it is what lets the retry
			// land on the exact reset second instead of a blind hourly poll.
			expect(
				(error?.parsedJson as { quotaLimits?: { resetsAt?: number } })?.quotaLimits?.resetsAt
			).toBe(1787416800);
		});

		it('flags the notice even when only `message` survives the transport', () => {
			// Plain `--output-format stream-json` may forward just the message
			// envelope, dropping the top-level error/quotaLimits markers. The text
			// alone still has to be enough, or API-mode agents never retry.
			const error = parser.detectErrorFromParsed({
				type: 'assistant',
				message: {
					role: 'assistant',
					content: [
						{
							type: 'text',
							text: "You've hit your session limit · resets 11:40am (America/Chicago)",
						},
					],
				},
			});
			expect(error?.type).toBe('rate_limited');
		});

		it('does NOT flag a real reply that merely discusses the banner', () => {
			// Maestro's own agents write about this constantly. The banner has to BE
			// the message, not appear inside it.
			for (const text of [
				'The CLI prints "You\'ve hit your session limit" and then just sits there.',
				"When you've hit your session limit, Maestro schedules a retry for you.",
				"Fixed. You've hit your session limit · resets 11:40am (America/Chicago) now classifies as rate_limited, so resilience picks it up.",
			]) {
				expect(
					parser.detectErrorFromParsed({
						type: 'assistant',
						message: { role: 'assistant', content: [{ type: 'text', text }] },
					})
				).toBeNull();
			}
		});

		it('does NOT flag an assistant turn that is doing tool work', () => {
			// A message carrying tool_use blocks is a live turn, not a synthetic
			// notice - even if some text block happens to lead with the wording.
			expect(
				parser.detectErrorFromParsed({
					type: 'assistant',
					message: {
						role: 'assistant',
						content: [
							{ type: 'text', text: "You've hit your session limit" },
							{ type: 'tool_use', name: 'Bash', id: 't1', input: {} },
						],
					},
				})
			).toBeNull();
		});
	});

	// claude reports modelUsage and total_cost_usd as the SESSION's running
	// totals; Maestro records one row per turn, so the parser reports the turn's
	// share. Numbers captured from three `claude -p` turns of one session.
	describe('session running totals', () => {
		const SONNET = 'claude-sonnet-5-5';
		const result = (sessionId: string, total: number, cacheRead: number) =>
			JSON.stringify({
				type: 'result',
				subtype: 'success',
				result: 'ok',
				session_id: sessionId,
				total_cost_usd: total,
				usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 19481 },
				modelUsage: {
					[SONNET]: {
						inputTokens: 4,
						outputTokens: 6,
						cacheReadInputTokens: cacheRead,
						cacheCreationInputTokens: 52986,
						costUSD: total,
						contextWindow: 1_000_000,
					},
				},
			});
		const afterTurnOne = {
			totalCostUSD: 0.1174548,
			modelUsage: {
				[SONNET]: {
					inputTokens: 2,
					outputTokens: 3,
					cacheReadInputTokens: 12368,
					cacheCreationInputTokens: 29046,
					webSearchRequests: 0,
					costUSD: 0.1174548,
				},
			},
		};
		const usageOf = (p: ClaudeOutputParser, line: string) => p.extractUsage(p.parseJsonLine(line)!);

		beforeEach(() => clearRememberedClaudeSessionCosts());

		it("reports a resumed turn's share, not the session total", () => {
			const p = new ClaudeOutputParser();
			p.primeResumedSession('s1', afterTurnOne);

			const usage = usageOf(p, result('s1', 0.2151969, 31849));

			expect(usage?.costUsd).toBeCloseTo(0.0977421, 9);
			expect(usage?.cacheReadTokens).toBe(19481);
			expect(usage?.inputTokens).toBe(2);
			expect(usage?.contextWindow).toBe(1_000_000);
		});

		it('passes a fresh session through unchanged', () => {
			const p = new ClaudeOutputParser();

			expect(usageOf(p, result('s1', 0.1174548, 12368))?.costUsd).toBe(0.1174548);
		});

		// A remote transcript cannot be read, so the second turn's baseline is
		// what this app saw the session report on the first.
		it('uses what the session reported earlier when the transcript is unreadable', () => {
			usageOf(new ClaudeOutputParser(), result('s1', 0.1174548, 12368));

			const second = new ClaudeOutputParser();
			second.primeResumedSession('s1', undefined);

			expect(usageOf(second, result('s1', 0.2151969, 31849))?.costUsd).toBeCloseTo(0.0977421, 9);
		});

		it('uses what the session reported earlier when the spawn did not say it resumes', () => {
			usageOf(new ClaudeOutputParser(), result('s1', 0.1174548, 12368));

			const second = new ClaudeOutputParser();

			expect(usageOf(second, result('s1', 0.2151969, 31849))?.costUsd).toBeCloseTo(0.0977421, 9);
		});

		// The held-error path parses the result line a second time.
		it('reports the same share when the same result is parsed twice', () => {
			usageOf(new ClaudeOutputParser(), result('s1', 0.1174548, 12368));
			const second = new ClaudeOutputParser();
			const line = result('s1', 0.2151969, 31849);

			const first = usageOf(second, line)?.costUsd;

			expect(usageOf(second, line)?.costUsd).toBe(first);
			expect(first).toBeCloseTo(0.0977421, 9);
		});

		it('prices the turn from its own usage when nothing is known about the session', () => {
			const p = new ClaudeOutputParser();
			p.primeResumedSession('s1', undefined);

			const usage = usageOf(p, result('s1', 0.2151969, 31849));

			expect(usage?.cacheReadTokens).toBe(19481);
			expect(usage?.costUsd).toBeGreaterThan(0);
			expect(usage?.costUsd).toBeLessThan(0.2151969);
		});
	});
});

// Claude Code ends a failed turn with an ordinary `result` flagged
// `is_error: true` and exits 0, so this flag is the only thing that says the
// turn failed.
describe('ClaudeOutputParser failed results (is_error: true)', () => {
	const parser = new ClaudeOutputParser();

	it('reports an API error the CLI gave up on, even under subtype "success"', () => {
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'success',
			is_error: true,
			result:
				'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
			session_id: 'sess-1',
		});

		expect(error).not.toBeNull();
		expect(error?.agentId).toBe('claude-code');
		expect(error?.message).toBeTruthy();
	});

	it('names the cause from the subtype when the result carries no text', () => {
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'error_max_turns',
			is_error: true,
			session_id: 'sess-1',
		});

		expect(error).toMatchObject({
			type: 'unknown',
			message: 'Claude Code stopped after reaching its maximum number of turns.',
			recoverable: true,
		});
	});

	it.each([
		['tui_exited', /quit before the turn finished/, 'unknown'],
		['timeout', /stopped producing output for too long/, 'network_error'],
		['ready_timeout', /did not finish starting up in time/, 'network_error'],
		['first_byte_timeout', /never began the turn/, 'network_error'],
		['prompt_truncated', /dropped part of the prompt/, 'unknown'],
		['prompt_replaced', /another turn was running in the same conversation/, 'network_error'],
		['workspace_untrusted', /not been trusted to work in this folder/, 'unknown'],
		['add_dir_untrusted', /asked to add a directory and stopped/, 'unknown'],
		['startup_dialog_blocked', /startup prompt Maestro does not know how to answer/, 'unknown'],
	])(
		'names the maestro-p failure %s instead of the generic subtype text (#1860)',
		(code, text, type) => {
			const error = parser.detectErrorFromParsed({
				type: 'result',
				subtype: 'error_during_execution',
				session_id: 'sess-1',
				duration_ms: 40_000,
				is_error: true,
				error: code,
			});

			expect(error).toMatchObject({ type, recoverable: true });
			expect(error?.message).toMatch(text);
		}
	);

	it.each([
		['timeout', 'availability'],
		['ready_timeout', 'availability'],
		['first_byte_timeout', 'availability'],
		['prompt_replaced', 'availability'],
		['prompt_truncated', null],
		['tui_exited', null],
	])('hands maestro-p failure %s to Agent Resilience as %s', (code, strategy) => {
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'error_during_execution',
			session_id: 'sess-1',
			is_error: true,
			error: code,
		});

		expect(error).not.toBeNull();
		expect(classifyRetryableError(error!)).toBe(strategy);
	});

	it('carries the screen maestro-p attached on its own field, not in the message', () => {
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'error_during_execution',
			session_id: 'sess-1',
			is_error: true,
			error: 'tui_exited',
			last_screen:
				'Adding a new directory:\n\n/work/shared\n\n❯ No, exit\n  Yes, add it\n\\033[1;30m$\\033[0m',
		});

		expect(error?.message).toMatch(/^Claude Code quit before the turn finished\./);
		expect(error?.message).not.toContain('❯ No, exit');
		expect(error?.failureScreen).toContain('❯ No, exit');
		expect(error?.failureScreen).not.toContain('\\033');
	});

	it('leaves failureScreen off when maestro-p attached no screen', () => {
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'error_during_execution',
			session_id: 'sess-1',
			is_error: true,
			error: 'timeout',
		});

		expect(error).not.toHaveProperty('failureScreen');
	});

	it('never lets the attached screen pick the error type or a retry', () => {
		// A screen can show any text an agent printed, including retry words.
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'error_during_execution',
			session_id: 'sess-1',
			is_error: true,
			error: 'tui_exited',
			last_screen: 'API Error: 529 Overloaded. Rate limit reached, try again later.',
		});

		expect(error?.type).toBe('unknown');
		expect(classifyRetryableError(error!)).toBeNull();
	});

	it("classifies maestro-p's missing-transcript failure as session_not_found", () => {
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'error_during_execution',
			session_id: 'sess-1',
			is_error: true,
			error: 'No conversation found with session ID: sess-1',
		});

		expect(error?.type).toBe('session_not_found');
	});

	it('shows an unlisted error code beside the subtype text', () => {
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'error_during_execution',
			is_error: true,
			error: 'brand_new_code',
		});

		expect(error?.message).toBe(
			'Claude Code stopped with an error before finishing the turn. (brand_new_code)'
		);
	});

	it('says a turn cut off by an outside signal was killed, not that it broke', () => {
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'error_during_execution',
			is_error: true,
			error: 'interrupted',
		});

		expect(error?.message).toContain('ended by an outside signal');
	});

	it('does not show the internal diagnostics array as the message', () => {
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'error_during_execution',
			is_error: true,
			errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'],
		});

		expect(error?.message).toBe('Claude Code stopped with an error before finishing the turn.');
	});

	// Captured from `claude -p --output-format stream-json --resume <unknown id>`.
	it('finds a lost session that only the errors array names', () => {
		const error = parser.detectErrorFromParsed({
			type: 'result',
			subtype: 'error_during_execution',
			is_error: true,
			num_turns: 0,
			session_id: '00000000-0000-4000-8000-000000000001',
			errors: ['No conversation found with session ID: 00000000-0000-4000-8000-000000000001'],
		});

		expect(error?.type).toBe('session_not_found');
	});

	it('leaves a successful result alone', () => {
		expect(
			parser.detectErrorFromParsed({
				type: 'result',
				subtype: 'success',
				is_error: false,
				result: 'All done.',
			})
		).toBeNull();
	});

	it('still parses the failed result as a result, so its usage is read', () => {
		const event = parser.parseJsonObject({
			type: 'result',
			subtype: 'error_max_turns',
			is_error: true,
			total_cost_usd: 0.5,
			usage: { input_tokens: 10, output_tokens: 20 },
		});

		expect(event?.type).toBe('result');
		expect(event?.usage?.costUsd).toBe(0.5);
	});
});
