import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { createOutputParser } from '../../../main/parsers/parser-factory';
import { StdoutHandler } from '../../../main/process-manager/handlers/StdoutHandler';
import type { ManagedProcess } from '../../../main/process-manager/types';
import { setupUsageListener } from '../../../main/process-listeners/usage-listener';
import type { ProcessManager } from '../../../main/process-manager';
import { isRemoteEventAllowed } from '../../../main/web-server/handlers/bridgeDenyList';
import type { ToolType } from '../../../shared/types';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const cases: Array<{ provider: ToolType; model: string; event: Record<string, unknown> }> = [
	{
		provider: 'claude-code',
		model: 'claude-opus-4-5-20251101',
		event: { type: 'system', subtype: 'init', model: 'claude-opus-4-5-20251101' },
	},
	{
		provider: 'codex',
		model: 'gpt-5.1-codex',
		event: { type: 'turn_context', payload: { model: 'gpt-5.1-codex' } },
	},
	{
		provider: 'factory-droid',
		model: 'claude-opus-4-5-20251101',
		event: { type: 'system', subtype: 'init', model: 'claude-opus-4-5-20251101' },
	},
	{
		provider: 'antigravity',
		model: 'gemini-3-pro',
		event: { event: 'init', init: { model: 'gemini-3-pro' } },
	},
	{
		provider: 'qwen3-coder',
		model: 'qwen3-coder-plus',
		event: { type: 'system', subtype: 'session_start', model: 'qwen3-coder-plus' },
	},
	{
		provider: 'pi',
		model: 'claude-sonnet-4.5',
		event: {
			type: 'message_end',
			message: { role: 'assistant', model: 'claude-sonnet-4.5', usage: { input: 10, output: 2 } },
		},
	},
	{
		provider: 'omp',
		model: 'claude-opus-4-8',
		event: {
			type: 'message_end',
			message: { role: 'assistant', model: 'claude-opus-4-8', usage: { input: 10, output: 2 } },
		},
	},
	{
		provider: 'copilot-cli',
		model: 'gpt-5',
		event: {
			type: 'session.shutdown',
			data: { modelMetrics: { 'gpt-5': { usage: { inputTokens: 10, outputTokens: 2 } } } },
		},
	},
	{
		provider: 'grok',
		model: 'grok-4.7-build',
		event: {
			type: 'end',
			stopReason: 'end_turn',
			usage: { input_tokens: 10, output_tokens: 2 },
			modelUsage: { 'grok-4.7-build': { inputTokens: 10, outputTokens: 2 } },
		},
	},
];

describe('provider-reported model metadata', () => {
	it.each(cases)(
		'extracts the actual model from $provider output',
		({ provider, event, model }) => {
			const parser = createOutputParser(provider)!;
			const parsed = parser.parseJsonLine(JSON.stringify(event));
			expect(parsed?.reportedModel || parsed?.usage?.model).toBe(model);
		}
	);

	it.each(cases)(
		'forwards $provider model metadata through the process event path',
		({ provider, event, model }) => {
			const sessionId = 'agent-ai-tab';
			const emitter = new EventEmitter();
			const safeSend = vi.fn();
			setupUsageListener(emitter as ProcessManager, {
				safeSend,
				groupChatEngine: { usageReported: vi.fn() } as never,
			});
			const process = {
				sessionId,
				toolType: provider,
				isStreamJsonMode: true,
				outputParser: createOutputParser(provider),
				contextWindow: 200000,
			} as ManagedProcess;
			const handler = new StdoutHandler({
				processes: new Map([[sessionId, process]]),
				emitter,
				bufferManager: { emitDataBuffered: vi.fn(), flushDataBuffer: vi.fn() } as never,
			});
			handler.handleData(sessionId, JSON.stringify(event) + '\n');
			expect(safeSend).toHaveBeenCalledWith('process:model-reported', sessionId, model);
			if (!('usage' in event) && !('message' in event) && provider !== 'copilot-cli') {
				expect(safeSend.mock.calls.some(([channel]) => channel === 'process:usage')).toBe(false);
			}
		}
	);

	it('updates from the main Claude assistant but ignores subagent and synthetic models', () => {
		const parser = createOutputParser('claude-code')!;
		const message = { type: 'assistant', message: { model: 'claude-sonnet-4-5', content: [] } };
		expect(parser.parseJsonObject(message)?.reportedModel).toBe('claude-sonnet-4-5');
		expect(
			parser.parseJsonObject({ ...message, parent_tool_use_id: 'task-1' })?.reportedModel
		).toBeUndefined();
		expect(
			parser.parseJsonObject({ ...message, message: { model: '<synthetic>' } })?.reportedModel
		).toBeUndefined();
	});

	it('does not pass off the Codex constructor fallback as a provider report', () => {
		const event = createOutputParser('codex')!.parseJsonObject({
			type: 'turn.completed',
			usage: { input_tokens: 10, output_tokens: 2 },
		});
		expect(event?.reportedModel).toBeUndefined();
		expect(event?.usage?.model).toBeUndefined();
	});

	it.each(['grok', 'copilot-cli'] as const)(
		'does not pick an arbitrary model from a multi-model %s report',
		(provider) => {
			const original = cases.find((entry) => entry.provider === provider)!.event;
			const event =
				provider === 'grok'
					? { ...original, modelUsage: { first: {}, second: {} } }
					: {
							...original,
							data: {
								modelMetrics: {
									first: { usage: { outputTokens: 1 } },
									second: { usage: { outputTokens: 1 } },
								},
							},
						};
			const parsed = createOutputParser(provider)!.parseJsonObject(event);
			expect(parsed?.reportedModel).toBeUndefined();
			expect(parsed?.usage?.model).toBeUndefined();
		}
	);

	it('allows display-only model reports over the browser bridge', () => {
		expect(isRemoteEventAllowed('process:model-reported')).toBe(true);
	});
});
