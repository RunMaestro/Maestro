import { describe, it, expect, beforeEach, vi } from 'vitest';

// Hoisted before imports and collection-time construction; never read operator files.
const codexStorage = vi.hoisted(() => ({
	files: new Map<string, string | Error>(),
	probes: [] as string[],
}));
vi.mock('fs', async () => {
	const { basename } = await import('node:path');
	return {
		existsSync: (file: unknown) => {
			const name = basename(String(file));
			codexStorage.probes.push(`existsSync:${name}`);
			return codexStorage.files.has(name);
		},
		readFileSync: (file: unknown) => {
			const name = basename(String(file));
			codexStorage.probes.push(`readFileSync:${name}`);
			const content = codexStorage.files.get(name);
			if (content instanceof Error) throw content;
			if (content === undefined) throw new Error('Missing synthetic parser fixture');
			return content;
		},
	};
});
import { CodexOutputParser, unwrapShellCommand } from '../../../main/parsers/codex-output-parser';
import {
	classifyRetryableError,
	tokenExhaustionResetAt,
} from '../../../shared/retryClassification';

const importStorageProbes = [...codexStorage.probes];
beforeEach(() => {
	codexStorage.files.clear();
	codexStorage.probes.length = 0;
});

describe('CodexOutputParser', () => {
	const parser = new CodexOutputParser();
	const constructionStorageProbes = [...codexStorage.probes];

	describe('deferred configuration', () => {
		it('does not probe storage on import, construction or invalid input', () => {
			expect(importStorageProbes).toEqual([]);
			expect(constructionStorageProbes).toEqual([]);
			const fresh = new CodexOutputParser();
			for (const value of [null, undefined, false, 42, 'text']) {
				expect(fresh.parseJsonObject(value)).toBeNull();
			}
			for (const line of ['', '  ', 'null', 'false', '42', '"text"']) {
				expect(fresh.parseJsonLine(line)).toBeNull();
			}
			expect(fresh.parseJsonLine('{invalid')).toMatchObject({ type: 'text', text: '{invalid' });
			expect(codexStorage.probes).toEqual([]);
		});

		describe.each(['object', 'line'] as const)('%s entry point', (entry) => {
			const parse = (p: CodexOutputParser, value: unknown) =>
				entry === 'object' ? p.parseJsonObject(value) : p.parseJsonLine(JSON.stringify(value));
			const completed = { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } };

			it.each([
				[
					'explicit override',
					'model = "gpt-4o"\nmodel_context_window = 777777',
					'{"models":[{"slug":"gpt-4o","context_window":654321}]}',
					777777,
				],
				[
					'dynamic exact match',
					'model = "gpt-4o"',
					'{"models":[{"slug":"gpt-4o","context_window":654321}]}',
					654321,
				],
				['static exact match', 'model = "gpt-4-32k"', undefined, 32768],
				['static prefix match', 'model = "o3-preview-synthetic"', undefined, 200000],
				['default for unknown model', 'model = "synthetic-unknown"', undefined, 400000],
				['missing configuration and cache', undefined, undefined, 400000],
				[
					'malformed configuration and cache',
					'model = [\nmodel_context_window = nope',
					'{invalid',
					400000,
				],
				[
					'unreadable configuration and cache',
					new Error('Synthetic config refusal'),
					new Error('Synthetic cache refusal'),
					400000,
				],
				['malformed cache uses static table', 'model = "gpt-4-32k"', '{invalid', 32768],
				['invalid cache schema uses static table', 'model = "gpt-4-32k"', '{"models":{}}', 32768],
				[
					'invalid cached window uses static table',
					'model = "gpt-4-32k"',
					'{"models":[{"slug":"gpt-4-32k","context_window":"900000"}]}',
					32768,
				],
				[
					'dynamic cache requires exact slug',
					'model = "o3-preview-synthetic"',
					'{"models":[{"slug":"o3","context_window":654321}]}',
					200000,
				],
			] as const)('resolves %s only on parsing', (_name, config, cache, expected) => {
				const fresh = new CodexOutputParser();
				expect(codexStorage.probes).toEqual([]);
				// Populate after construction to detect eager reads and cached defaults.
				if (config !== undefined) codexStorage.files.set('config.toml', config);
				if (cache !== undefined) codexStorage.files.set('models_cache.json', cache);
				expect(parse(fresh, completed)?.usage).toMatchObject({
					inputTokens: 10,
					outputTokens: 2,
					contextWindow: expected,
					contextWindowReported: false,
				});
				expect(codexStorage.probes).toEqual([
					'existsSync:config.toml',
					...(config !== undefined ? ['readFileSync:config.toml'] : []),
					...(expected === 777777 ? [] : ['readFileSync:models_cache.json']),
				]);
				const probes = [...codexStorage.probes];
				codexStorage.files.clear();
				expect(parse(fresh, completed)?.usage?.contextWindow).toBe(expected);
				expect(codexStorage.probes).toEqual(probes);
			});

			it('samples configuration separately and retains native state per parser', () => {
				const first = new CodexOutputParser();
				const second = new CodexOutputParser();
				codexStorage.files.set('config.toml', 'model = "gpt-4-32k"');
				expect(parse(first, completed)?.usage?.contextWindow).toBe(32768);
				codexStorage.files.set('config.toml', 'model = "o3"\nmodel_context_window = 765432');
				expect(parse(second, completed)?.usage?.contextWindow).toBe(765432);
				const probes = [...codexStorage.probes];
				// A model-only update preserves the resolved window without reloading config.
				parse(first, { type: 'turn_context', payload: { model: 'o3' } });
				expect(parse(first, completed)?.usage).toMatchObject({
					contextWindow: 32768,
					contextWindowReported: false,
				});
				parse(first, {
					type: 'turn_context',
					payload: { model: 'o3', model_context_window: 98000 },
				});
				expect(parse(first, completed)?.usage).toMatchObject({
					contextWindow: 98000,
					contextWindowReported: true,
				});
				expect(parse(second, completed)?.usage).toMatchObject({
					contextWindow: 765432,
					contextWindowReported: false,
				});
				expect(codexStorage.probes).toEqual(probes);
			});

			it.each(['turn_context', 'token_count'])(
				'keeps a first-event native window from %s through completion',
				(source) => {
					const fresh = new CodexOutputParser();
					codexStorage.files.set('config.toml', 'model_context_window = 777777');
					const event =
						source === 'turn_context'
							? { type: source, payload: { model: 'native-model', model_context_window: 272000 } }
							: {
									type: 'event_msg',
									payload: {
										type: source,
										info: { model_context_window: 272000, total_token_usage: completed.usage },
									},
								};
					const initial = parse(fresh, event);
					if (source === 'token_count')
						expect(initial?.usage).toMatchObject({
							contextWindow: 272000,
							contextWindowReported: true,
						});
					const probes = [...codexStorage.probes];
					codexStorage.files.set('config.toml', 'model_context_window = 888888');
					expect(parse(fresh, completed)?.usage).toMatchObject({
						contextWindow: 272000,
						contextWindowReported: true,
					});
					expect(codexStorage.probes).toEqual(probes);
				}
			);
		});
	});

	describe('agentId', () => {
		it('should be codex', () => {
			expect(parser.agentId).toBe('codex');
		});
	});

	describe('parseJsonLine', () => {
		it('should return null for empty lines', () => {
			expect(parser.parseJsonLine('')).toBeNull();
			expect(parser.parseJsonLine('  ')).toBeNull();
			expect(parser.parseJsonLine('\n')).toBeNull();
		});

		describe('thread.started events', () => {
			it('should parse thread.started as init with thread_id as sessionId', () => {
				const line = JSON.stringify({
					type: 'thread.started',
					thread_id: '019b29f7-ff2c-78f1-8bcb-ffb434a8e802',
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('init');
				expect(event?.sessionId).toBe('019b29f7-ff2c-78f1-8bcb-ffb434a8e802');
				expect(event?.servedModel).toBeUndefined();
			});

			it('reports the model the app-server translator put on thread.started', () => {
				const event = parser.parseJsonLine(
					JSON.stringify({ type: 'thread.started', thread_id: 't-1', model: 'gpt-6.1-sol' })
				);
				expect(event?.servedModel).toBe('gpt-6.1-sol');
			});

			it('reports the model a turn_context names', () => {
				const event = new CodexOutputParser().parseJsonLine(
					JSON.stringify({ type: 'turn_context', payload: { model: 'o3' } })
				);
				expect(event?.type).toBe('system');
				expect(event?.servedModel).toBe('o3');
			});
		});

		describe('turn.started events', () => {
			it('should parse turn.started as system event', () => {
				const line = JSON.stringify({
					type: 'turn.started',
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('system');
			});
		});

		describe('item.completed events - nonfatal error items', () => {
			it.each([
				'`reasoning` is ignored. Use `model_reasoning_effort` instead.',
				'Under-development features enabled: experimental_feature.',
				'Authentication failed in an optional integration.',
			])('surfaces a warning without failing the turn: %s', (message) => {
				const raw = {
					type: 'item.completed',
					item: { id: 'notice_1', type: 'error', message },
				};
				const event = parser.parseJsonObject(raw);

				expect(event).toEqual({ type: 'warning', text: `Codex warning: ${message}`, raw });
				expect(parser.parseJsonLine(JSON.stringify(raw))).toEqual(event);
				expect(parser.detectErrorFromParsed(raw)).toBeNull();
				expect(parser.detectErrorFromLine(JSON.stringify(raw))).toBeNull();
				expect(parser.isResultMessage(event!)).toBe(false);
			});

			it.each([undefined, null, '', '   ', 42, {}, []])(
				'keeps malformed warning messages out of answer parsing: %j',
				(message) => {
					const raw = { type: 'item.completed', item: { type: 'error', message } };
					expect(parser.parseJsonObject(raw)).toEqual({
						type: 'warning',
						text: 'Codex warning',
						raw,
					});
					expect(parser.detectErrorFromParsed(raw)).toBeNull();
				}
			);

			it('drops the model-switch notice a deliberate model change produces', () => {
				const raw = {
					type: 'item.completed',
					item: {
						id: 'notice_1',
						type: 'error',
						message:
							'This session was recorded with model `gpt-6.1-terra` but is resuming with `gpt-6.2-sol`. Consider switching back to `gpt-6.1-terra` as it may affect Codex performance.',
					},
				};
				expect(parser.parseJsonObject(raw)).toEqual({ type: 'system', raw });
				expect(parser.detectErrorFromParsed(raw)).toBeNull();
			});

			it('waits for completion rather than showing the same notice twice', () => {
				const item = { id: 'notice_1', type: 'error', message: 'Configuration notice' };
				expect(parser.parseJsonObject({ type: 'item.started', item })?.type).toBe('system');
				expect(parser.parseJsonObject({ type: 'item.completed', item })?.type).toBe('warning');
			});

			it('preserves unknown completed item types as system events', () => {
				const raw = {
					type: 'item.completed',
					item: { type: 'future_notice', message: 'Unknown notice' },
				};
				expect(parser.parseJsonObject(raw)).toEqual({ type: 'system', raw });
			});
		});

		describe('item.completed events - reasoning', () => {
			it('should parse reasoning items as partial text', () => {
				const line = JSON.stringify({
					type: 'item.completed',
					item: {
						id: 'item_0',
						type: 'reasoning',
						text: '**Thinking about the task**\n\nI need to analyze...',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('text');
				// formatReasoningText adds \n\n before **section** markers for readability
				expect(event?.text).toBe('\n\n**Thinking about the task**\n\nI need to analyze...');
				expect(event?.isPartial).toBe(true);
			});

			// StdoutHandler gates Codex thinking-chunk events on isReasoning, and
			// untagged partial text is appended to streamedText (the buffer
			// ExitHandler emits as the final answer). An item.completed reasoning
			// item that forgets the flag is therefore both invisible in the
			// thinking panel and liable to be shown as the agent's response.
			it('tags reasoning items with isReasoning', () => {
				const line = JSON.stringify({
					type: 'item.completed',
					item: { id: 'item_0', type: 'reasoning', text: 'weighing the options' },
				});

				const event = parser.parseJsonLine(line);
				expect(event?.isReasoning).toBe(true);
			});

			it('tags reasoning items with isReasoning regardless of section markers', () => {
				const line = JSON.stringify({
					type: 'item.completed',
					item: { type: 'reasoning', text: 'Plain thinking text' },
				});

				const event = parser.parseJsonLine(line);
				expect(event?.text).toBe('Plain thinking text');
				expect(event?.isReasoning).toBe(true);
			});

			it('does not tag agent_message as reasoning', () => {
				const line = JSON.stringify({
					type: 'item.completed',
					item: { type: 'agent_message', text: 'Here is the answer.' },
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('result');
				expect(event?.isReasoning).toBeUndefined();
			});
		});

		describe('item.completed events - agent_message', () => {
			it('should parse agent_message items as result (final response)', () => {
				const line = JSON.stringify({
					type: 'item.completed',
					item: {
						id: 'item_1',
						type: 'agent_message',
						text: 'Hello! I understand you want me to help with...',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('result');
				expect(event?.text).toBe('Hello! I understand you want me to help with...');
				expect(event?.isPartial).toBe(false);
			});
		});

		describe('item.completed events - tool_call', () => {
			it('should parse tool_call items as tool_use', () => {
				const line = JSON.stringify({
					type: 'item.completed',
					item: {
						id: 'item_2',
						type: 'tool_call',
						tool: 'shell',
						args: { command: ['ls', '-la'] },
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('tool_use');
				expect(event?.toolName).toBe('shell');
				expect(event?.toolState).toEqual({
					status: 'running',
					input: { command: ['ls', '-la'] },
				});
			});
		});

		describe('item.completed events - tool_result', () => {
			it('should parse tool_result items with string output', () => {
				const line = JSON.stringify({
					type: 'item.completed',
					item: {
						id: 'item_3',
						type: 'tool_result',
						output: 'total 64\ndrwxr-xr-x  12 user...',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('tool_use');
				expect(event?.toolState).toEqual({
					status: 'completed',
					output: 'total 64\ndrwxr-xr-x  12 user...',
				});
			});

			it('should decode tool_result byte array output', () => {
				// Codex sometimes returns command output as byte arrays
				const byteArray = [72, 101, 108, 108, 111]; // "Hello"
				const line = JSON.stringify({
					type: 'item.completed',
					item: {
						id: 'item_4',
						type: 'tool_result',
						output: byteArray,
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('tool_use');
				expect(event?.toolState).toEqual({
					status: 'completed',
					output: 'Hello',
				});
			});
		});

		describe('turn.completed events', () => {
			it('should parse turn.completed as usage event with usage stats', () => {
				const line = JSON.stringify({
					type: 'turn.completed',
					usage: {
						input_tokens: 3492,
						output_tokens: 15,
						cached_input_tokens: 3072,
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('usage');
				expect(event?.usage?.inputTokens).toBe(3492);
				expect(event?.usage?.outputTokens).toBe(15);
				expect(event?.usage?.cacheReadTokens).toBe(3072);
			});

			it('should include reasoning_output_tokens in output total', () => {
				const line = JSON.stringify({
					type: 'turn.completed',
					usage: {
						input_tokens: 1000,
						output_tokens: 100,
						reasoning_output_tokens: 50,
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.usage?.outputTokens).toBe(150); // 100 + 50
			});

			it('should handle turn.completed without usage stats', () => {
				const line = JSON.stringify({
					type: 'turn.completed',
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('usage');
				expect(event?.usage).toBeUndefined();
			});
		});

		describe('error events', () => {
			it('should parse error type messages', () => {
				const line = JSON.stringify({
					type: 'error',
					error: 'Rate limit exceeded',
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('error');
				expect(event?.text).toBe('Rate limit exceeded');
			});

			it('should parse messages with error field', () => {
				const line = JSON.stringify({
					error: 'Connection failed',
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('error');
				expect(event?.text).toBe('Connection failed');
			});

			it('should parse error messages with object error field', () => {
				const line = JSON.stringify({
					type: 'error',
					error: { message: 'Model not found', type: 'invalid_request_error' },
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('error');
				expect(event?.text).toBe('Model not found');
			});

			it('reads the text of a bare exec-JSON error event from its message', () => {
				// `codex exec --json` reports an API failure as
				// {"type":"error","message":"..."} with no `error` field. It used to
				// parse as "Unknown error", and the CLI keeps the first error text of
				// a turn, so that is what a failed task reported.
				const line = JSON.stringify({
					type: 'error',
					message: '{"error":{"message":"Unsupported value","param":"reasoning.effort"}}',
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('error');
				expect(event?.text).toBe(
					'{"error":{"message":"Unsupported value","param":"reasoning.effort"}}'
				);
			});
		});

		describe('turn.failed events', () => {
			it('should parse turn.failed with nested error message', () => {
				const line = JSON.stringify({
					type: 'turn.failed',
					error: {
						message:
							'stream disconnected before completion: The model gpt-5.3-codex does not exist or you do not have access to it.',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('error');
				expect(event?.text).toContain('gpt-5.3-codex does not exist');
			});

			it('should parse turn.failed with string error', () => {
				const line = JSON.stringify({
					type: 'turn.failed',
					error: 'API connection lost',
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('error');
				expect(event?.text).toBe('API connection lost');
			});

			it('should parse turn.failed with no error details', () => {
				const line = JSON.stringify({
					type: 'turn.failed',
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('error');
				expect(event?.text).toBe('Turn failed');
			});
		});

		it('should handle invalid JSON as text', () => {
			const event = parser.parseJsonLine('not valid json');
			expect(event).not.toBeNull();
			expect(event?.type).toBe('text');
			expect(event?.text).toBe('not valid json');
		});

		it('should preserve raw message', () => {
			const original = {
				type: 'thread.started',
				thread_id: 'test-123',
			};
			const line = JSON.stringify(original);

			const event = parser.parseJsonLine(line);
			expect(event?.raw).toEqual(original);
		});
	});

	describe('isResultMessage', () => {
		it('should return true for agent_message events with text', () => {
			// agent_message items contain the actual response text and are marked as 'result'
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'agent_message', text: 'hi' },
				})
			);
			expect(event).not.toBeNull();
			expect(parser.isResultMessage(event!)).toBe(true);
		});

		it('should return false for non-result events', () => {
			const initEvent = parser.parseJsonLine(
				JSON.stringify({ type: 'thread.started', thread_id: 'test-123' })
			);
			expect(parser.isResultMessage(initEvent!)).toBe(false);

			// turn.completed is a usage event, not a result
			const usageEvent = parser.parseJsonLine(JSON.stringify({ type: 'turn.completed' }));
			expect(parser.isResultMessage(usageEvent!)).toBe(false);

			// reasoning is partial text, not a final result
			const reasoningEvent = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'reasoning', text: 'thinking...' },
				})
			);
			expect(parser.isResultMessage(reasoningEvent!)).toBe(false);
		});
	});

	describe('extractSessionId', () => {
		it('should extract session ID from thread.started message', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({ type: 'thread.started', thread_id: 'codex-xyz' })
			);
			expect(parser.extractSessionId(event!)).toBe('codex-xyz');
		});

		it('should return null when no session ID', () => {
			const event = parser.parseJsonLine(JSON.stringify({ type: 'turn.started' }));
			expect(parser.extractSessionId(event!)).toBeNull();
		});
	});

	describe('extractUsage', () => {
		it('should extract usage from turn.completed message', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'turn.completed',
					usage: {
						input_tokens: 100,
						output_tokens: 50,
						cached_input_tokens: 20,
					},
				})
			);

			const usage = parser.extractUsage(event!);
			expect(usage).not.toBeNull();
			expect(usage?.inputTokens).toBe(100);
			expect(usage?.outputTokens).toBe(50);
			expect(usage?.cacheReadTokens).toBe(20);
			expect(usage?.cacheCreationTokens).toBe(0); // Codex doesn't report this
		});

		it('should return null when no usage stats', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({ type: 'thread.started', thread_id: 'test-123' })
			);
			expect(parser.extractUsage(event!)).toBeNull();
		});

		it('should handle zero tokens', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'turn.completed',
					usage: {
						input_tokens: 0,
						output_tokens: 0,
					},
				})
			);

			const usage = parser.extractUsage(event!);
			expect(usage?.inputTokens).toBe(0);
			expect(usage?.outputTokens).toBe(0);
		});
	});

	describe('extractSlashCommands', () => {
		it('should return null - Codex does not support slash commands', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({ type: 'thread.started', thread_id: 'test-123' })
			);
			expect(parser.extractSlashCommands(event!)).toBeNull();
		});
	});

	describe('edge cases', () => {
		it('should handle item.completed without item.type', () => {
			const event = parser.parseJsonLine(JSON.stringify({ type: 'item.completed', item: {} }));
			expect(event?.type).toBe('system');
		});

		it('should handle item.completed without item', () => {
			const event = parser.parseJsonLine(JSON.stringify({ type: 'item.completed' }));
			// Should be caught by transformMessage default case
			expect(event?.type).toBe('system');
		});

		it('should handle missing text in agent_message', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'agent_message' },
				})
			);
			// agent_message is now a result type
			expect(event?.type).toBe('result');
			expect(event?.text).toBe('');
		});

		it('should handle missing args in tool_call', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'tool_call', tool: 'shell' },
				})
			);
			expect(event?.type).toBe('tool_use');
			expect(event?.toolName).toBe('shell');
			expect(event?.toolState).toEqual({
				status: 'running',
				input: undefined,
			});
		});

		it('should handle missing output in tool_result', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'tool_result' },
				})
			);
			expect(event?.type).toBe('tool_use');
			expect(event?.toolState).toEqual({
				status: 'completed',
				output: '',
			});
		});

		it('should handle unknown message types as system', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({ type: 'unknown.type', data: 'something' })
			);
			expect(event?.type).toBe('system');
		});

		it('should handle messages without type', () => {
			const event = parser.parseJsonLine(JSON.stringify({ data: 'some data' }));
			expect(event?.type).toBe('system');
		});
	});

	describe('tool name carryover', () => {
		it('should carry tool name from tool_call to subsequent tool_result', () => {
			const p = new CodexOutputParser();
			// First: tool_call with tool name
			const callLine = JSON.stringify({
				type: 'item.completed',
				item: { type: 'tool_call', tool: 'shell', args: { command: ['ls'] } },
			});
			p.parseJsonLine(callLine);

			// Then: tool_result without tool name
			const resultLine = JSON.stringify({
				type: 'item.completed',
				item: { type: 'tool_result', output: 'file1.txt\nfile2.txt' },
			});
			const event = p.parseJsonLine(resultLine);
			expect(event?.toolName).toBe('shell');
			expect(event?.toolState?.status).toBe('completed');
		});

		it('should reset lastToolName after tool_result consumption', () => {
			const p = new CodexOutputParser();
			// tool_call → tool_result (consumes name) → another tool_result (no name)
			p.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'tool_call', tool: 'shell', args: {} },
				})
			);
			p.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'tool_result', output: 'ok' },
				})
			);
			const orphan = p.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'tool_result', output: 'orphan' },
				})
			);
			expect(orphan?.toolName).toBeUndefined();
		});
	});

	describe('call_id correlation', () => {
		const functionCall = (name: string, callId: string, args: string) =>
			JSON.stringify({
				type: 'response_item',
				payload: { type: 'function_call', name, arguments: args, call_id: callId },
			});
		const functionCallOutput = (callId: string, output: string) =>
			JSON.stringify({
				type: 'response_item',
				payload: { type: 'function_call_output', call_id: callId, output },
			});

		it('forwards call_id as toolCallId on both halves of a call', () => {
			// Without an id the renderer merges a completion onto whichever
			// same-named badge is still running (issue #1485).
			const p = new CodexOutputParser();

			const call = p.parseJsonLine(functionCall('shell', 'call_a', '{"command":"ls"}'));
			const output = p.parseJsonLine(functionCallOutput('call_a', 'a.txt'));

			expect(call?.toolCallId).toBe('call_a');
			expect(output?.toolCallId).toBe('call_a');
			expect(output?.toolName).toBe('shell');
		});

		it('attributes parallel calls to their own tools regardless of settle order', () => {
			// The single lastToolName slot labeled the FIRST output to arrive with
			// the SECOND call's tool name.
			const p = new CodexOutputParser();

			p.parseJsonLine(functionCall('read_file', 'call_a', '{"path":"one.ts"}'));
			p.parseJsonLine(functionCall('run_tests', 'call_b', '{}'));

			const settleB = p.parseJsonLine(functionCallOutput('call_b', 'ok'));
			const settleA = p.parseJsonLine(functionCallOutput('call_a', 'contents'));

			expect(settleB).toMatchObject({ toolCallId: 'call_b', toolName: 'run_tests' });
			expect(settleA).toMatchObject({ toolCallId: 'call_a', toolName: 'read_file' });
		});

		it('still carries the name over for a payload with no call_id', () => {
			// Legacy/id-less payloads keep the lastToolName fallback.
			const p = new CodexOutputParser();

			p.parseJsonLine(
				JSON.stringify({
					type: 'response_item',
					payload: { type: 'function_call', name: 'shell', arguments: '{}' },
				})
			);
			const output = p.parseJsonLine(
				JSON.stringify({
					type: 'response_item',
					payload: { type: 'function_call_output', output: 'done' },
				})
			);

			expect(output?.toolName).toBe('shell');
			expect(output?.toolCallId).toBeUndefined();
		});

		it('correlates a command_execution across item.started and item.completed by item id', () => {
			// Every command_execution badge is named 'shell', so the id is the only
			// thing telling two parallel commands apart.
			const p = new CodexOutputParser();

			const started = p.parseJsonLine(
				JSON.stringify({
					type: 'item.started',
					item: { id: 'item_1', type: 'command_execution', command: 'npm test' },
				})
			);
			const completed = p.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: {
						id: 'item_1',
						type: 'command_execution',
						command: 'npm test',
						status: 'completed',
						aggregated_output: 'ok',
						exit_code: 0,
					},
				})
			);

			expect(started?.toolCallId).toBe('item_1');
			expect(completed?.toolCallId).toBe('item_1');
		});
	});

	describe('tool output truncation', () => {
		it('should truncate tool output exceeding 10000 chars', () => {
			const p = new CodexOutputParser();
			const longOutput = 'x'.repeat(15000);
			const line = JSON.stringify({
				type: 'item.completed',
				item: { type: 'tool_result', output: longOutput },
			});
			const event = p.parseJsonLine(line);
			expect(event?.toolState?.output).toContain('... [output truncated, 15000 chars total]');
			// The truncated output should start with 10000 'x' chars
			expect(event?.toolState?.output?.startsWith('x'.repeat(10000))).toBe(true);
		});

		it('should not truncate tool output within limit', () => {
			const p = new CodexOutputParser();
			const shortOutput = 'x'.repeat(5000);
			const line = JSON.stringify({
				type: 'item.completed',
				item: { type: 'tool_result', output: shortOutput },
			});
			const event = p.parseJsonLine(line);
			expect(event?.toolState?.output).toBe(shortOutput);
		});
	});

	describe('detectErrorFromLine', () => {
		it('should return null for empty lines', () => {
			expect(parser.detectErrorFromLine('')).toBeNull();
			expect(parser.detectErrorFromLine('   ')).toBeNull();
		});

		it('should detect authentication errors from JSON', () => {
			const line = JSON.stringify({ type: 'error', error: 'invalid api key' });
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('auth_expired');
			expect(error?.agentId).toBe('codex');
		});

		// A hard 4xx is decided by the envelope, not by the sentence. Without this
		// the fallback emitted `recoverable: true` and the retry scheduler read
		// "try again" out of the message and probed forever.
		it('marks a hard client error non-recoverable', () => {
			const line = JSON.stringify({
				type: 'error',
				status: 400,
				error: {
					type: 'invalid_request_error',
					message:
						"The 'gpt-6-astra' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again.",
				},
			});
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.recoverable).toBe(false);
			expect(error?.message).toContain('gpt-6-astra');
		});

		it('leaves a 429 recoverable', () => {
			const line = JSON.stringify({
				type: 'error',
				status: 429,
				error: { type: 'rate_limit_error', message: 'usage limit reached' },
			});
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.recoverable).toBe(true);
		});

		// #1694: `codex exec --json` forwards each retry it is about to make as a
		// bare `error` event. Raising it put a live, retrying turn into the error
		// state and burned the once-only latch the real terminal error needs.
		describe('retry notices', () => {
			const disconnect =
				'stream disconnected before completion: websocket closed by server before response.completed';
			const notices = [
				`Reconnecting... 2/5 (${disconnect})`,
				`Reconnecting... 2/2 (${disconnect})`,
				'Reconnecting... waiting for network',
			];

			it.each(notices)('is not an error: %s', (message) => {
				const line = JSON.stringify({ type: 'error', message });
				expect(parser.detectErrorFromLine(line)).toBeNull();
			});

			it('surfaces as progress text kept out of the final answer', () => {
				const event = parser.parseJsonLine(JSON.stringify({ type: 'error', message: notices[0] }));
				expect(event?.type).toBe('text');
				expect(event?.text).toBe(notices[0]);
				expect(event?.isPartial).toBe(true);
				expect(event?.isReasoning).toBe(true);
			});

			it('still raises a non-retry error event', () => {
				const line = JSON.stringify({ type: 'error', message: disconnect });
				expect(parser.detectErrorFromLine(line)).not.toBeNull();
			});

			it('classifies the terminal disconnect as a transient network error that auto-retries', () => {
				for (const line of [
					JSON.stringify({ type: 'error', message: disconnect }),
					JSON.stringify({ type: 'turn.failed', error: { message: disconnect } }),
				]) {
					const error = parser.detectErrorFromLine(line);
					expect(error?.type).toBe('network_error');
					expect(error?.recoverable).toBe(true);
					expect(classifyRetryableError(error!)).toBe('availability');
				}
			});

			it('does not retry a permanent failure behind the same prefix', () => {
				const line = JSON.stringify({
					type: 'error',
					message: 'stream disconnected before completion: The model gpt-x does not exist',
				});
				const error = parser.detectErrorFromLine(line);
				expect(error?.type).not.toBe('network_error');
				expect(error ? classifyRetryableError(error) : null).toBeNull();
			});
		});

		it('should detect rate limit errors from JSON', () => {
			const line = JSON.stringify({ error: 'rate limit exceeded' });
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('rate_limited');
		});

		it('should detect token exhaustion errors from JSON', () => {
			const line = JSON.stringify({ type: 'error', error: 'maximum tokens exceeded' });
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('token_exhaustion');
		});

		it('should detect errors from turn.failed JSON with object error', () => {
			const line = JSON.stringify({
				type: 'turn.failed',
				error: {
					message:
						'stream disconnected before completion: The model gpt-5.3-codex does not exist or you do not have access to it.',
				},
			});
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('unknown');
			expect(error?.agentId).toBe('codex');
			expect(error?.recoverable).toBe(true);
			expect(error?.parsedJson).toBeDefined();
		});

		it('should detect errors from turn.failed JSON with string error', () => {
			const line = JSON.stringify({
				type: 'turn.failed',
				error: 'rate limit exceeded',
			});
			const error = parser.detectErrorFromLine(line);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('rate_limited');
			expect(error?.agentId).toBe('codex');
		});

		it('should NOT detect errors from plain text (only JSON)', () => {
			// Plain text errors should come through stderr or exit codes, not stdout
			expect(parser.detectErrorFromLine('invalid api key')).toBeNull();
			expect(parser.detectErrorFromLine('rate limit exceeded')).toBeNull();
			expect(parser.detectErrorFromLine('maximum tokens exceeded')).toBeNull();
		});

		it('should return null for non-error lines', () => {
			expect(parser.detectErrorFromLine('normal output')).toBeNull();
		});

		it('should include parsedJson on matched pattern errors', () => {
			const line = JSON.stringify({ type: 'error', error: 'rate limit exceeded' });
			const error = parser.detectErrorFromLine(line);
			expect(error?.parsedJson).toBeDefined();
		});
	});

	describe('detectErrorFromExit', () => {
		it('should return null for exit code 0', () => {
			expect(parser.detectErrorFromExit(0, '', '')).toBeNull();
		});

		it('should detect errors from stderr', () => {
			const error = parser.detectErrorFromExit(1, 'invalid api key', '');
			expect(error).not.toBeNull();
			expect(error?.type).toBe('auth_expired');
		});

		it('should detect errors from stdout', () => {
			const error = parser.detectErrorFromExit(1, '', 'rate limit exceeded');
			expect(error).not.toBeNull();
			expect(error?.type).toBe('rate_limited');
		});

		it('should return agent_crashed for unknown non-zero exit', () => {
			const error = parser.detectErrorFromExit(137, '', '');
			expect(error).not.toBeNull();
			expect(error?.type).toBe('agent_crashed');
			expect(error?.message).toContain('137');
		});

		it('should include raw exit info', () => {
			const error = parser.detectErrorFromExit(1, 'error stderr', 'output stdout');
			expect(error?.raw).toEqual({
				exitCode: 1,
				stderr: 'error stderr',
				stdout: 'output stdout',
			});
		});

		// A JSON event line is one physical line, so `/token.*limit/` matched
		// across ordinary turn content and an SSH turn that exited non-zero at
		// 25% context was reported as "Context length exceeded".
		it('does not match patterns inside JSON event lines on stdout', () => {
			const stdout = [
				JSON.stringify({
					type: 'item.completed',
					item: {
						type: 'agent_message',
						text: '## Token Efficiency Rules ... stay under the limit',
					},
				}),
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'command_execution', aggregated_output: 'context window length: 258400' },
				}),
			].join('\n');

			const error = parser.detectErrorFromExit(255, '', stdout);
			expect(error?.type).toBe('agent_crashed');
			expect(error?.message).toBe('Agent exited with code 255');
		});

		it('still matches plain text that sits between JSON event lines', () => {
			const stdout = `${JSON.stringify({ type: 'turn.started' })}\nrate limit exceeded\n`;
			expect(parser.detectErrorFromExit(1, '', stdout)?.type).toBe('rate_limited');
		});

		// `codex exec resume` while another Codex process still owns the thread.
		it('names a thread that already has an active writer, without starting fresh', () => {
			const stderr = [
				'2026-10-15T18:00:34.812986Z ERROR codex_core::session::session: failed to initialize thread persistence: thread-store conflict: thread 01a140b8-ea06-7423-8559-145b4d936f32 already has an active writer',
				'Error: thread/resume: thread/resume failed: thread 01a140b8-ea06-7423-8559-145b4d936f32 already has an active writer (code -32600)',
			].join('\n');

			const error = parser.detectErrorFromExit(1, stderr, '');
			expect(error?.type).toBe('agent_crashed');
			expect(error?.message).toContain('still running in another process');
		});
	});

	// ================================================================
	// Current format tests (Codex v0.111.0+ with --json)
	// ================================================================

	describe('session_meta events', () => {
		it('should parse session_meta as init with payload.id as sessionId', () => {
			const line = JSON.stringify({
				type: 'session_meta',
				timestamp: '2026-03-08T03:10:29.069Z',
				payload: {
					id: '019ccb6c-c0fd-7b70-92b7-558f514099c6',
					cwd: '/home/user/project',
					cli_version: '0.111.0',
					model_provider: 'openai',
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event).not.toBeNull();
			expect(event?.type).toBe('init');
			expect(event?.sessionId).toBe('019ccb6c-c0fd-7b70-92b7-558f514099c6');
		});

		it('should handle session_meta without payload', () => {
			const line = JSON.stringify({ type: 'session_meta' });
			const event = parser.parseJsonLine(line);
			// Without payload, falls through to default case
			expect(event).not.toBeNull();
			expect(event?.type).toBe('system');
		});

		it('should handle session_meta with empty payload', () => {
			const line = JSON.stringify({ type: 'session_meta', payload: {} });
			const event = parser.parseJsonLine(line);
			expect(event?.type).toBe('init');
			expect(event?.sessionId).toBeUndefined();
		});
	});

	describe('turn_context events', () => {
		it('should parse turn_context as system event', () => {
			const line = JSON.stringify({
				type: 'turn_context',
				payload: {
					model: 'gpt-5.2-codex-max',
					model_context_window: 400000,
					turn_id: 'turn-123',
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event).not.toBeNull();
			expect(event?.type).toBe('system');
		});

		it('should update internal model and context window from turn_context', () => {
			const p = new CodexOutputParser();

			// Parse a turn_context that sets model info
			p.parseJsonLine(
				JSON.stringify({
					type: 'turn_context',
					payload: {
						model: 'o3',
						model_context_window: 200000,
					},
				})
			);

			// Verify the context window is used in subsequent usage events
			const usageEvent = p.parseJsonLine(
				JSON.stringify({
					type: 'turn.completed',
					usage: { input_tokens: 100, output_tokens: 50 },
				})
			);
			expect(usageEvent?.usage?.contextWindow).toBe(200000);
			// The window came from Codex's own turn_context, so it is authoritative
			// even though it happens to equal the static fallback constant.
			expect(usageEvent?.usage?.contextWindowReported).toBe(true);
		});

		it('should not flag the config/static-table seed as provider-reported', () => {
			const p = new CodexOutputParser();

			// No turn_context and no model_context_window anywhere: the window can
			// only be the first parse's config / lookup-table seed.
			const usageEvent = p.parseJsonLine(
				JSON.stringify({
					type: 'turn.completed',
					usage: { input_tokens: 100, output_tokens: 50 },
				})
			);
			expect(usageEvent?.usage?.contextWindow).toBeGreaterThan(0);
			expect(usageEvent?.usage?.contextWindowReported).toBe(false);
		});

		// Review of PR #1356 (item 2). `turn_context` cached the reported window on
		// the instance but `token_count` did not, so when Codex carried
		// `model_context_window` in `token_count` only, a single turn produced two
		// different denominators: token_count reported the real window with the
		// flag set (renderer rank 2), then turn.completed fell back to the
		// constructor seed with the flag clear (rank 3, stored override wins). The
		// gauge changed denominator mid-turn.
		it('should cache a context window reported by token_count, not just turn_context', () => {
			const p = new CodexOutputParser();

			// No turn_context at all - the window arrives only on token_count.
			const tokenCountEvent = p.parseJsonLine(
				JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'token_count',
						info: {
							model_context_window: 272000,
							total_token_usage: { input_tokens: 100, output_tokens: 50 },
						},
					},
				})
			);
			expect(tokenCountEvent?.usage?.contextWindow).toBe(272000);
			expect(tokenCountEvent?.usage?.contextWindowReported).toBe(true);

			// The very next event of the same turn must agree. Before the fix this
			// returned the seed with contextWindowReported false.
			const completedEvent = p.parseJsonLine(
				JSON.stringify({
					type: 'turn.completed',
					usage: { input_tokens: 100, output_tokens: 50 },
				})
			);
			expect(completedEvent?.usage?.contextWindow).toBe(272000);
			expect(completedEvent?.usage?.contextWindowReported).toBe(true);
		});

		it('should handle turn_context without payload', () => {
			const line = JSON.stringify({ type: 'turn_context' });
			const event = parser.parseJsonLine(line);
			expect(event?.type).toBe('system');
		});
	});

	describe('event_msg events', () => {
		describe('agent_message type', () => {
			it('should parse commentary phase as partial text', () => {
				const line = JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'agent_message',
						message: 'Looking at the code now...',
						phase: 'commentary',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('text');
				expect(event?.text).toBe('Looking at the code now...');
				expect(event?.isPartial).toBe(true);
			});

			it('should parse non-commentary agent_message as result', () => {
				const line = JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'agent_message',
						message: 'Here is the final answer.',
						phase: 'final',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('result');
				expect(event?.text).toBe('Here is the final answer.');
				expect(event?.isPartial).toBe(false);
			});

			it('should parse agent_message without phase as result', () => {
				const line = JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'agent_message',
						message: 'Done.',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('result');
				expect(event?.text).toBe('Done.');
			});

			it('should handle agent_message with empty message', () => {
				const line = JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'agent_message',
						message: '',
					},
				});

				// Empty message falls through to system event
				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('system');
			});
		});

		describe('token_count type', () => {
			it('should parse token_count as usage event', () => {
				const line = JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'token_count',
						info: {
							total_token_usage: {
								input_tokens: 5000,
								output_tokens: 1000,
								cached_input_tokens: 3000,
								reasoning_output_tokens: 200,
								total_tokens: 6200,
							},
							model_context_window: 400000,
						},
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event).not.toBeNull();
				expect(event?.type).toBe('usage');
				expect(event?.usage?.inputTokens).toBe(5000);
				expect(event?.usage?.outputTokens).toBe(1200); // 1000 + 200 reasoning
				expect(event?.usage?.cacheReadTokens).toBe(3000);
				expect(event?.usage?.cacheCreationTokens).toBe(0);
				expect(event?.usage?.contextWindow).toBe(400000);
				expect(event?.usage?.contextWindowReported).toBe(true);
				expect(event?.usage?.reasoningTokens).toBe(200);
			});

			it('should use cached context window when model_context_window not in payload', () => {
				const p = new CodexOutputParser();

				const event = p.parseJsonLine(
					JSON.stringify({
						type: 'event_msg',
						payload: {
							type: 'token_count',
							info: {
								total_token_usage: {
									input_tokens: 100,
									output_tokens: 50,
								},
							},
						},
					})
				);

				// Should fall back to cached context window (default model)
				expect(event?.usage?.contextWindow).toBeGreaterThan(0);
				// ...and that fallback is NOT provider-reported.
				expect(event?.usage?.contextWindowReported).toBe(false);
			});

			it('should handle token_count with zero values', () => {
				const line = JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'token_count',
						info: {
							total_token_usage: {
								input_tokens: 0,
								output_tokens: 0,
								cached_input_tokens: 0,
								reasoning_output_tokens: 0,
							},
						},
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.usage?.inputTokens).toBe(0);
				expect(event?.usage?.outputTokens).toBe(0);
			});

			it('should handle token_count without total_token_usage', () => {
				const line = JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'token_count',
						info: {},
					},
				});

				// No total_token_usage means it falls through to default system event
				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('system');
			});
		});

		describe('other event_msg types', () => {
			it('should parse task_started as system event', () => {
				const line = JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'task_started',
						message: 'Starting task...',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('system');
			});

			it('should parse user_message as system event', () => {
				const line = JSON.stringify({
					type: 'event_msg',
					payload: {
						type: 'user_message',
						message: 'User sent a message',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('system');
			});

			it('should handle event_msg without payload', () => {
				const line = JSON.stringify({ type: 'event_msg' });
				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('system');
			});
		});
	});

	describe('response_item events', () => {
		describe('message type', () => {
			it('should parse assistant message with output_text content', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'message',
						role: 'assistant',
						content: [{ type: 'output_text', text: 'Hello world' }],
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('result');
				expect(event?.text).toBe('Hello world');
				expect(event?.isPartial).toBe(false);
			});

			it('should parse assistant commentary as partial text', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'message',
						role: 'assistant',
						phase: 'commentary',
						content: [{ type: 'output_text', text: 'Analyzing...' }],
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('text');
				expect(event?.text).toBe('Analyzing...');
				expect(event?.isPartial).toBe(true);
			});

			it('should parse user message as system event', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'message',
						role: 'user',
						content: [{ type: 'input_text', text: 'Fix the bug' }],
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('system');
			});

			it('should handle message with multiple content parts', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'message',
						role: 'assistant',
						content: [
							{ type: 'output_text', text: 'Part one.' },
							{ type: 'output_text', text: 'Part two.' },
						],
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.text).toBe('Part one. Part two.');
			});

			it('should handle message with empty content array', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'message',
						role: 'assistant',
						content: [],
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('result');
				expect(event?.text).toBe('');
			});

			it('should handle message without content', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'message',
						role: 'assistant',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.text).toBe('');
			});

			it('should filter non-text content types', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'message',
						role: 'assistant',
						content: [
							{ type: 'image', url: 'http://example.com/img.png' },
							{ type: 'output_text', text: 'Visible text' },
						],
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.text).toBe('Visible text');
			});

			it('should handle input_text and text content types', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'message',
						role: 'assistant',
						content: [
							{ type: 'input_text', text: 'Input content' },
							{ type: 'text', text: 'Plain text' },
							{ type: 'output_text', text: 'Output content' },
						],
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.text).toBe('Input content Plain text Output content');
			});
		});

		describe('function_call type', () => {
			it('should parse function_call as tool_use with running status', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call',
						name: 'shell_command',
						arguments: '{"command":"ls -la"}',
						call_id: 'call_abc123',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('tool_use');
				expect(event?.toolName).toBe('shell_command');
				expect(event?.toolState).toEqual({
					status: 'running',
					input: { command: 'ls -la' },
				});
			});

			it('should handle function_call with invalid JSON arguments', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call',
						name: 'shell_command',
						arguments: 'not valid json',
						call_id: 'call_bad',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('tool_use');
				expect(event?.toolName).toBe('shell_command');
				// Invalid JSON falls back to the raw string
				expect((event?.toolState as { input: unknown }).input).toBe('not valid json');
			});

			it('should handle function_call with empty arguments', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call',
						name: 'some_tool',
						call_id: 'call_empty',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('tool_use');
				expect((event?.toolState as { input: unknown }).input).toEqual({});
			});

			it('should handle function_call without name', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call',
						arguments: '{}',
						call_id: 'call_noname',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.toolName).toBe('unknown');
			});
		});

		describe('custom_tool_call type', () => {
			it('should parse custom_tool_call as tool_use', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'custom_tool_call',
						name: 'apply_patch',
						arguments: '{"patch":"--- a/file.ts"}',
						call_id: 'call_custom1',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('tool_use');
				expect(event?.toolName).toBe('apply_patch');
			});
		});

		describe('function_call_output type', () => {
			it('should parse function_call_output as completed tool_use', () => {
				const p = new CodexOutputParser();

				// First emit a function_call to set the tool name
				p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: {
							type: 'function_call',
							name: 'shell_command',
							arguments: '{}',
							call_id: 'call_out1',
						},
					})
				);

				const event = p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: {
							type: 'function_call_output',
							call_id: 'call_out1',
							output: 'Command output here',
						},
					})
				);

				expect(event?.type).toBe('tool_use');
				expect(event?.toolName).toBe('shell_command');
				expect(event?.toolState).toEqual({
					status: 'completed',
					output: 'Command output here',
				});
			});

			it('should clear tool name after function_call_output', () => {
				const p = new CodexOutputParser();

				p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: { type: 'function_call', name: 'tool_a', arguments: '{}', call_id: 'c1' },
					})
				);
				p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: { type: 'function_call_output', call_id: 'c1', output: 'ok' },
					})
				);

				// Next output should not carry over the tool name
				const orphan = p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: { type: 'function_call_output', call_id: 'c2', output: 'orphan' },
					})
				);
				expect(orphan?.toolName).toBeUndefined();
			});

			it('keeps an id-less call named when an id-correlated one finishes first', () => {
				// Interleaving: a legacy id-less call is still open when a correlated
				// call starts and completes. The id-less output must still know its own
				// name. Two things used to break it - every function_call overwrote
				// `lastToolName`, and every completion cleared it - so this output
				// arrived either mislabeled with the other tool or with no name at all.
				const p = new CodexOutputParser();

				p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: { type: 'function_call', name: 'legacy_tool', arguments: '{}' },
					})
				);
				p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: {
							type: 'function_call',
							name: 'correlated_tool',
							arguments: '{}',
							call_id: 'c9',
						},
					})
				);
				p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: { type: 'function_call_output', call_id: 'c9', output: 'done' },
					})
				);

				const idless = p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: { type: 'function_call_output', output: 'legacy output' },
					})
				);

				expect(idless?.toolName).toBe('legacy_tool');
			});

			it('should handle function_call_output with undefined output', () => {
				const p = new CodexOutputParser();
				const event = p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: { type: 'function_call_output', call_id: 'c_none' },
					})
				);
				expect(event?.toolState).toEqual({
					status: 'completed',
					output: '',
				});
			});
		});

		describe('custom_tool_call_output type', () => {
			it('should parse custom_tool_call_output as completed tool_use', () => {
				const p = new CodexOutputParser();

				p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: {
							type: 'custom_tool_call',
							name: 'apply_patch',
							arguments: '{}',
							call_id: 'call_custom_out',
						},
					})
				);

				const event = p.parseJsonLine(
					JSON.stringify({
						type: 'response_item',
						payload: {
							type: 'custom_tool_call_output',
							call_id: 'call_custom_out',
							output: 'Patch applied',
						},
					})
				);

				expect(event?.type).toBe('tool_use');
				expect(event?.toolName).toBe('apply_patch');
				expect(event?.toolState).toEqual({
					status: 'completed',
					output: 'Patch applied',
				});
			});
		});

		describe('reasoning type', () => {
			it('should parse string[] summary as partial text with isReasoning', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'reasoning',
						summary: ['step 1', 'step 2'],
						encrypted_content: 'base64data...',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('text');
				expect(event?.isPartial).toBe(true);
				expect(event?.isReasoning).toBe(true);
				expect(event?.text).toBe('step 1\nstep 2');
			});

			it('should parse summary_text object array (Responses API shape) as partial text', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'reasoning',
						summary: [
							{ type: 'summary_text', text: '**Thinking**\nfirst step' },
							{ type: 'summary_text', text: 'second step' },
						],
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('text');
				expect(event?.isPartial).toBe(true);
				expect(event?.isReasoning).toBe(true);
				// formatReasoningText adds \n\n before **section** markers for readability
				expect(event?.text).toBe('\n\n**Thinking**\nfirst step\nsecond step');
			});

			it('should fall back to system event when only encrypted_content is present', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'reasoning',
						encrypted_content: 'base64data...',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('system');
			});

			it('should fall back to system event when summary contains only blank strings', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'reasoning',
						summary: ['   ', ''],
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('system');
			});
		});

		describe('unknown response_item type', () => {
			it('should parse unknown payload type as system event', () => {
				const line = JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'unknown_new_type',
						data: 'something',
					},
				});

				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('system');
			});
		});

		describe('response_item without payload', () => {
			it('should fall through to default system event', () => {
				const line = JSON.stringify({ type: 'response_item' });
				const event = parser.parseJsonLine(line);
				expect(event?.type).toBe('system');
			});
		});
	});

	describe('item.started events', () => {
		it('should parse command_execution as running tool_use', () => {
			const line = JSON.stringify({
				type: 'item.started',
				item: {
					type: 'command_execution',
					command: 'npm test',
					status: 'in_progress',
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.type).toBe('tool_use');
			expect(event?.toolName).toBe('shell');
			expect(event?.toolState).toEqual({
				status: 'running',
				input: { command: 'npm test' },
			});
		});

		it('should parse unknown item.started type as system event', () => {
			const line = JSON.stringify({
				type: 'item.started',
				item: {
					type: 'unknown_type',
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.type).toBe('system');
		});

		it('should handle item.started without item', () => {
			const line = JSON.stringify({ type: 'item.started' });
			const event = parser.parseJsonLine(line);
			// Falls through to default handler (no item field)
			expect(event?.type).toBe('system');
		});
	});

	describe('item.completed - command_execution events', () => {
		it('should parse completed command_execution with output', () => {
			const line = JSON.stringify({
				type: 'item.completed',
				item: {
					type: 'command_execution',
					command: 'ls -la',
					aggregated_output: 'total 64\ndrwxr-xr-x  12 user...',
					exit_code: 0,
					status: 'completed',
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.type).toBe('tool_use');
			expect(event?.toolName).toBe('shell');
			expect(event?.toolState).toEqual({
				status: 'completed',
				input: { command: 'ls -la' },
				output: 'total 64\ndrwxr-xr-x  12 user...',
				exitCode: 0,
			});
		});

		it('should parse failed command_execution', () => {
			const line = JSON.stringify({
				type: 'item.completed',
				item: {
					type: 'command_execution',
					command: 'bad-command',
					aggregated_output: 'command not found',
					exit_code: 127,
					status: 'failed',
				},
			});

			const event = parser.parseJsonLine(line);
			expect(event?.type).toBe('tool_use');
			const state = event?.toolState as { status: string; exitCode: number };
			// A failed command must not draw a check mark in the chat badge.
			expect(state.status).toBe('failed');
			expect(state.exitCode).toBe(127);
		});

		it('should parse in-progress command_execution', () => {
			const line = JSON.stringify({
				type: 'item.completed',
				item: {
					type: 'command_execution',
					command: 'long-running-task',
					status: 'in_progress',
				},
			});

			const event = parser.parseJsonLine(line);
			const state = event?.toolState as { status: string };
			expect(state.status).toBe('running');
		});

		it('should handle command_execution with null exit_code', () => {
			const line = JSON.stringify({
				type: 'item.completed',
				item: {
					type: 'command_execution',
					command: 'still-running',
					exit_code: null,
					status: 'completed',
				},
			});

			const event = parser.parseJsonLine(line);
			const state = event?.toolState as { exitCode: number | null };
			expect(state.exitCode).toBeNull();
		});
	});

	// Lines below are verbatim shapes from a live `codex exec --json` run
	// (codex 0.160.0): every command arrives wrapped in a login shell, a failed
	// command says so in `status` AND `exit_code`, and file edits arrive as
	// `file_change` items that used to fall through to `system`.
	describe('exec --json tool items (codex 0.160.0)', () => {
		it('shows the command the agent ran, not the login-shell wrapper', () => {
			const started = parser.parseJsonLine(
				'{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"/bin/zsh -lc \'ls -la\'","aggregated_output":"","exit_code":null,"status":"in_progress"}}'
			);
			expect(started?.toolCallId).toBe('item_1');
			expect(started?.toolState).toEqual({
				status: 'running',
				input: { command: 'ls -la' },
				exitCode: null,
			});

			const quoted = parser.parseJsonLine(
				'{"type":"item.completed","item":{"id":"item_4","type":"command_execution","command":"/bin/zsh -lc \\"printf \'done\' > out.txt\\"","aggregated_output":"","exit_code":0,"status":"completed"}}'
			);
			expect((quoted?.toolState as { input: unknown }).input).toEqual({
				command: "printf 'done' > out.txt",
			});
		});

		it('marks a failed command failed and says why when it printed nothing', () => {
			const event = parser.parseJsonLine(
				'{"type":"item.completed","item":{"id":"item_5","type":"command_execution","command":"/bin/zsh -lc false","aggregated_output":"","exit_code":1,"status":"failed"}}'
			);
			expect(event?.toolState).toEqual({
				status: 'failed',
				input: { command: 'false' },
				output: 'Exit code 1',
				exitCode: 1,
			});
		});

		it('treats a non-zero exit as failed even when Codex says completed', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: {
						id: 'item_9',
						type: 'command_execution',
						command: 'npm test',
						aggregated_output: '\u001b[31m1 failing\u001b[0m\r\n',
						exit_code: 1,
						status: 'completed',
					},
				})
			);
			const state = event?.toolState as { status: string; output: string };
			expect(state.status).toBe('failed');
			// ANSI and CRLF would print literally in the badge.
			expect(state.output).toBe('1 failing');
		});

		it('renders file_change as an apply_patch badge listing each file', () => {
			const started = parser.parseJsonLine(
				'{"type":"item.started","item":{"id":"item_6","type":"file_change","changes":[{"path":"/tmp/w/hello.txt","kind":"update"}],"status":"in_progress"}}'
			);
			expect(started?.type).toBe('tool_use');
			expect(started?.toolName).toBe('apply_patch');
			expect(started?.toolCallId).toBe('item_6');
			expect(started?.toolState).toEqual({
				status: 'running',
				input: '/tmp/w/hello.txt (update)',
			});

			const completed = parser.parseJsonLine(
				'{"type":"item.completed","item":{"id":"item_7","type":"file_change","changes":[{"path":"/tmp/w/a.txt","kind":"add"},{"path":"/tmp/w/b.txt","kind":"delete"}],"status":"completed"}}'
			);
			expect(completed?.toolState).toEqual({
				status: 'completed',
				input: '/tmp/w/a.txt (add)\n/tmp/w/b.txt (delete)',
			});
		});

		it('renders mcp_tool_call with the mcp__server__tool name, arguments, and result text', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: {
						id: 'item_2',
						type: 'mcp_tool_call',
						server: 'docs',
						tool: 'search',
						arguments: { query: 'auth' },
						result: { content: [{ type: 'text', text: 'found 3 pages' }] },
						status: 'completed',
					},
				})
			);
			expect(event?.toolName).toBe('mcp__docs__search');
			expect(event?.toolState).toEqual({
				status: 'completed',
				input: { query: 'auth' },
				output: 'found 3 pages',
			});

			const failed = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: {
						id: 'item_3',
						type: 'mcp_tool_call',
						server: 'docs',
						tool: 'search',
						arguments: {},
						error: { message: 'server not running' },
						status: 'failed',
					},
				})
			);
			expect(failed?.toolState).toMatchObject({ status: 'failed', output: 'server not running' });
		});

		it('renders web_search and todo_list items', () => {
			const search = parser.parseJsonLine(
				'{"type":"item.completed","item":{"id":"item_8","type":"web_search","query":"codex exec json"}}'
			);
			expect(search?.toolName).toBe('web_search');
			// item.completed with no status word is still finished.
			expect(search?.toolState).toEqual({
				status: 'completed',
				input: { query: 'codex exec json' },
			});

			const todo = parser.parseJsonLine(
				'{"type":"item.started","item":{"id":"item_0","type":"todo_list","items":[{"text":"Read file","completed":true},{"text":"Edit file","completed":false}]}}'
			);
			expect(todo?.toolName).toBe('update_plan');
			expect((todo?.toolState as { input: unknown }).input).toEqual({
				plan: [
					{ step: 'Read file', status: 'completed' },
					{ step: 'Edit file', status: 'pending' },
				],
			});
		});
	});

	describe('unwrapShellCommand', () => {
		it.each([
			["/bin/zsh -lc 'cat hello.txt'", 'cat hello.txt'],
			['/bin/bash -lc false', 'false'],
			['bash -c "echo \\"hi\\""', 'echo "hi"'],
			["/bin/zsh -lc 'it'\\''s'", "it's"],
		])('%s -> %s', (wrapped, expected) => {
			expect(unwrapShellCommand(wrapped)).toBe(expected);
		});

		it.each([
			'ls -la',
			"/bin/zsh -lc 'a' 'b'",
			"/bin/zsh -lc ''",
			"/bin/zsh -lc 'unterminated",
			'powershell.exe -Command Get-ChildItem',
		])('leaves %s unchanged', (command) => {
			expect(unwrapShellCommand(command)).toBe(command);
		});
	});

	describe('parseJsonObject', () => {
		it('should parse pre-parsed objects the same as parseJsonLine', () => {
			const obj = {
				type: 'session_meta',
				payload: { id: 'test-id-123' },
			};

			const fromObject = parser.parseJsonObject(obj);
			const fromLine = parser.parseJsonLine(JSON.stringify(obj));

			expect(fromObject?.type).toBe(fromLine?.type);
			expect(fromObject?.sessionId).toBe(fromLine?.sessionId);
		});

		it('should return null for null input', () => {
			expect(parser.parseJsonObject(null)).toBeNull();
		});

		it('should return null for non-object input', () => {
			expect(parser.parseJsonObject('string')).toBeNull();
			expect(parser.parseJsonObject(42)).toBeNull();
			expect(parser.parseJsonObject(true)).toBeNull();
		});
	});

	describe('detectErrorFromParsed', () => {
		it('should detect errors from pre-parsed objects', () => {
			const obj = { type: 'error', error: 'rate limit exceeded' };
			const error = parser.detectErrorFromParsed(obj);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('rate_limited');
		});

		it('should return null for null input', () => {
			expect(parser.detectErrorFromParsed(null)).toBeNull();
		});

		it('should return null for non-object input', () => {
			expect(parser.detectErrorFromParsed('string')).toBeNull();
		});

		it('should detect turn.failed from pre-parsed objects', () => {
			const obj = {
				type: 'turn.failed',
				error: { message: 'Connection lost' },
			};
			const error = parser.detectErrorFromParsed(obj);
			expect(error).not.toBeNull();
			expect(error?.message).toBe('Connection lost');
		});

		// Regression: #1378. Codex v0.111.0+ reports turn failures through an
		// `event_msg` envelope with the text in `payload.message`. These used to
		// be classified as benign `system` events, so the agent went silent with
		// no error surfaced and no way for the user to tell what happened.
		it('should detect an event_msg error payload (remote compact 404)', () => {
			const obj = {
				type: 'event_msg',
				payload: {
					type: 'error',
					message:
						'Error running remote compact task: unexpected status 404 Not Found: {"detail":"Not Found"}, url: https://chatgpt.com/backend-api/codex/responses/compact, cf-ray: a2a245597813f94c-DUS, request id: 83f44823-691b-4721-b52b-b7faf5e78617',
				},
			};
			const error = parser.detectErrorFromParsed(obj);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('network_error');
			expect(error?.recoverable).toBe(true);
			expect(error?.message).toContain('could not compact this conversation');
		});

		it('should detect a generic event_msg error payload', () => {
			const obj = {
				type: 'event_msg',
				payload: { type: 'error', message: 'something went sideways' },
			};
			const error = parser.detectErrorFromParsed(obj);
			expect(error).not.toBeNull();
			expect(error?.message).toBe('something went sideways');
		});

		// Codex retries stream errors on its own. Raising one would pause a
		// session that is about to recover, and StdoutHandler's once-only
		// `errorEmitted` latch would then swallow the real error if the retries
		// ran out.
		it('should NOT treat a stream_error payload as an agent error', () => {
			const obj = {
				type: 'event_msg',
				payload: { type: 'stream_error', message: 'stream error: timeout; retrying 1/5' },
			};
			expect(parser.detectErrorFromParsed(obj)).toBeNull();
		});

		it('should fall back to top-level message when error field is absent', () => {
			const obj = { type: 'error', message: 'unexpected status 500 Internal Server Error' };
			const error = parser.detectErrorFromParsed(obj);
			expect(error).not.toBeNull();
			expect(error?.type).toBe('network_error');
			expect(error?.message).toContain('HTTP 500');
		});

		it('should still ignore an error event carrying no text at all', () => {
			expect(parser.detectErrorFromParsed({ type: 'error' })).toBeNull();
		});
	});

	describe('event_msg error events (#1378)', () => {
		it('should parse an error payload as an error event', () => {
			const event = parser.parseJsonObject({
				type: 'event_msg',
				payload: { type: 'error', message: 'Error running remote compact task: boom' },
			});
			expect(event?.type).toBe('error');
			expect(event?.text).toBe('Error running remote compact task: boom');
		});

		it('should parse a stream_error payload as partial text, not an error', () => {
			const event = parser.parseJsonObject({
				type: 'event_msg',
				payload: { type: 'stream_error', message: 'stream error: timeout; retrying 1/5' },
			});
			expect(event?.type).toBe('text');
			expect(event?.isPartial).toBe(true);
			expect(event?.text).toBe('stream error: timeout; retrying 1/5');
		});

		it('should leave unrelated event_msg types as system events', () => {
			const event = parser.parseJsonObject({
				type: 'event_msg',
				payload: { type: 'task_started' },
			});
			expect(event?.type).toBe('system');
		});
	});

	describe('tool name carryover for new format', () => {
		it('should carry tool name from function_call to function_call_output', () => {
			const p = new CodexOutputParser();

			p.parseJsonLine(
				JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call',
						name: 'read_file',
						arguments: '{"path":"main.ts"}',
						call_id: 'call_rf1',
					},
				})
			);

			const result = p.parseJsonLine(
				JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'function_call_output',
						call_id: 'call_rf1',
						output: 'file contents...',
					},
				})
			);

			expect(result?.toolName).toBe('read_file');
		});

		it('should carry tool name from custom_tool_call to custom_tool_call_output', () => {
			const p = new CodexOutputParser();

			p.parseJsonLine(
				JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'custom_tool_call',
						name: 'apply_patch',
						arguments: '{}',
						call_id: 'call_ct1',
					},
				})
			);

			const result = p.parseJsonLine(
				JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'custom_tool_call_output',
						call_id: 'call_ct1',
						output: 'Patch applied',
					},
				})
			);

			expect(result?.toolName).toBe('apply_patch');
		});
	});

	describe('formatReasoningText edge cases', () => {
		it('should add line breaks before bold markdown sections', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: {
						type: 'reasoning',
						text: 'Starting **Phase 1** then **Phase 2** done',
					},
				})
			);

			expect(event?.text).toContain('\n\n**Phase 1**');
			expect(event?.text).toContain('\n\n**Phase 2**');
		});

		it('should handle empty text in reasoning', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'reasoning', text: '' },
				})
			);

			expect(event?.text).toBe('');
		});

		it('should handle text without bold markers', () => {
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'item.completed',
					item: { type: 'reasoning', text: 'Plain thinking text' },
				})
			);

			expect(event?.text).toBe('Plain thinking text');
		});
	});

	describe('stream_error stays out of the final answer', () => {
		// streamedText is what ExitHandler emits as the result when a turn ends
		// without a result message. Retry diagnostics must never land there.
		it('marks a retrying stream_error as reasoning', () => {
			const parser = new CodexOutputParser();
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'event_msg',
					payload: { type: 'stream_error', message: 'stream error: reset; retrying 1/5' },
				})
			);

			expect(event?.type).toBe('text');
			expect(event?.isPartial).toBe(true);
			expect(event?.isReasoning).toBe(true);
		});

		it('still treats a real error payload as an error', () => {
			const parser = new CodexOutputParser();
			const event = parser.parseJsonLine(
				JSON.stringify({
					type: 'event_msg',
					payload: { type: 'error', message: 'Error running remote compact task' },
				})
			);

			expect(event?.type).toBe('error');
		});
	});
});

/**
 * A Codex quota outage has to reach the retry scheduler as a quota outage.
 *
 * Two things used to break that, and both are covered here: the pattern bank
 * matched `\b429\b` / `rate.*limit` before the usage-limit pattern, and the
 * parser then replaced Codex's own text with the bank's curated wording. The
 * result was "Rate limited. Please wait and try again." for a multi-hour plan
 * outage, which `classifyRetryableError` reads as a transient throttle and
 * retries every 30 seconds.
 */
describe('Codex quota outages reach the retry scheduler intact', () => {
	it('classifies a 429 that also names a usage limit as exhaustion, not availability', () => {
		const p = new CodexOutputParser();
		const error = p.detectErrorFromExit(1, "429 - you've hit your usage limit for this plan", '');

		expect(error).not.toBeNull();
		expect(classifyRetryableError(error!)).toBe('token-exhaustion');
	});

	it('keeps Codex own text so a reset hint survives the parser', () => {
		const p = new CodexOutputParser();
		const line = 'usage limit reached. try again in 4h.';
		const error = p.detectErrorFromExit(1, line, '');

		// Display still gets the curated wording.
		expect(error!.message).toBe('Usage limit reached. Please wait or check your plan quota.');
		// The decision gets the real line.
		expect(error!.raw?.errorLine).toContain('4h');

		const now = Date.UTC(2026, 8, 16, 12, 0, 0);
		expect(tokenExhaustionResetAt(error!, now)).toBeGreaterThan(now + 3 * 60 * 60 * 1000);
	});

	it('leaves a genuine throttle classified as availability', () => {
		const p = new CodexOutputParser();
		const error = p.detectErrorFromExit(1, '429 too many requests', '');

		expect(classifyRetryableError(error!)).toBe('availability');
	});

	it('types an out-of-credits wall as a limit, not unknown', () => {
		// The exact event a walled team workspace emits once its plan window and
		// its credit fallback are both spent. Typed `unknown`, it was invisible to
		// every path that asks "is this a limit?" by type.
		const p = new CodexOutputParser();
		const error = p.detectErrorFromParsed({
			type: 'event_msg',
			payload: {
				type: 'error',
				message: 'Your workspace is out of credits. Add credits to continue.',
			},
		});

		expect(error!.type).toBe('rate_limited');
		expect(error!.recoverable).toBe(true);
		expect(error!.raw?.errorLine).toBe(
			'Your workspace is out of credits. Add credits to continue.'
		);
		expect(classifyRetryableError(error!)).toBe('token-exhaustion');
	});
});

// `total_token_usage` is the running SESSION total, and a resumed run is a new
// process whose first token_count already carries every earlier turn. Every
// consumer delta-normalizes per process, so without the baseline a resumed turn
// reported the whole conversation again as its own usage.
describe('Codex token_count totals are measured from the start of the process', () => {
	function tokenCount(total: Record<string, number>, last?: Record<string, number>): string {
		return JSON.stringify({
			type: 'event_msg',
			payload: {
				type: 'token_count',
				info: { total_token_usage: total, ...(last ? { last_token_usage: last } : {}) },
			},
		});
	}

	// Turn 1 of the session spent these; a resumed process starts after them.
	const PRIOR = {
		input_tokens: 12000,
		cached_input_tokens: 9000,
		output_tokens: 400,
		reasoning_output_tokens: 150,
	};
	const CALL_1 = {
		input_tokens: 13000,
		cached_input_tokens: 12000,
		output_tokens: 90,
		reasoning_output_tokens: 30,
	};
	const CALL_2 = {
		input_tokens: 13500,
		cached_input_tokens: 13000,
		output_tokens: 60,
		reasoning_output_tokens: 0,
	};

	function sum(...records: Array<Record<string, number>>): Record<string, number> {
		const out: Record<string, number> = {};
		for (const record of records) {
			for (const [key, value] of Object.entries(record)) out[key] = (out[key] ?? 0) + value;
		}
		return out;
	}

	it('reports a resumed first event as this call alone, not the session so far', () => {
		const parser = new CodexOutputParser();

		const event = parser.parseJsonLine(tokenCount(sum(PRIOR, CALL_1), CALL_1));

		expect(event?.usage).toMatchObject({
			inputTokens: 13000,
			cacheReadTokens: 12000,
			outputTokens: 120,
			reasoningTokens: 30,
		});
	});

	it('keeps later events cumulative from the start of the process', () => {
		const parser = new CodexOutputParser();

		parser.parseJsonLine(tokenCount(sum(PRIOR, CALL_1), CALL_1));
		const second = parser.parseJsonLine(tokenCount(sum(PRIOR, CALL_1, CALL_2), CALL_2));

		expect(second?.usage).toMatchObject({
			inputTokens: 26500,
			cacheReadTokens: 25000,
			outputTokens: 180,
			reasoningTokens: 30,
		});
	});

	it('leaves a fresh session unchanged, since its first total is its first call', () => {
		const parser = new CodexOutputParser();

		const first = parser.parseJsonLine(tokenCount(CALL_1, CALL_1));
		const second = parser.parseJsonLine(tokenCount(sum(CALL_1, CALL_2), CALL_2));

		expect(first?.usage).toMatchObject({ inputTokens: 13000, outputTokens: 120 });
		expect(second?.usage).toMatchObject({ inputTokens: 26500, outputTokens: 180 });
	});

	it('falls back to the raw total when the event carries no last_token_usage', () => {
		const parser = new CodexOutputParser();

		const event = parser.parseJsonLine(tokenCount(sum(PRIOR, CALL_1)));

		expect(event?.usage).toMatchObject({ inputTokens: 25000, outputTokens: 670 });
	});

	it('scopes the baseline to one parser instance, so a new process starts clean', () => {
		const resumed = new CodexOutputParser();
		resumed.parseJsonLine(tokenCount(sum(PRIOR, CALL_1), CALL_1));

		const fresh = new CodexOutputParser();
		const event = fresh.parseJsonLine(tokenCount(CALL_2, CALL_2));

		expect(event?.usage).toMatchObject({ inputTokens: 13500, outputTokens: 60 });
	});
});
