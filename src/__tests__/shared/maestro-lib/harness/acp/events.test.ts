import { describe, expect, it } from 'vitest';
import {
	AcpEventTranslator,
	createAcpEventTranslator,
} from '../../../../../shared/maestro-lib/harness/acp/events';
import { AcpOutputParser } from '../../../../../shared/maestro-lib/harness/acp/output-parser';
import {
	acpPermissionOpenRequest,
	acpPermissionResponse,
} from '../../../../../shared/maestro-lib/harness/acp/interactions';

const context = { sessionId: 'maestro-a', spawnGeneration: 2, provider: 'qwen3-coder' };

describe('ACP event translation', () => {
	it('normalizes text, tools, usage, and final results', () => {
		const translator = new AcpEventTranslator();
		expect(
			translator.handle({
				sessionId: 'acp-a',
				update: {
					sessionUpdate: 'agent_message_chunk',
					content: { type: 'text', text: 'NATIVE_OK' },
				},
			}).lines[0]
		).toContain('NATIVE_OK');
		expect(
			translator.handle({
				sessionId: 'acp-a',
				update: {
					sessionUpdate: 'tool_call_update',
					toolCallId: 'call-a',
					status: 'completed',
				},
			}).lines[0]
		).toContain('call-a');
		expect(
			translator.handle({
				sessionId: 'acp-a',
				update: { sessionUpdate: 'usage_update', used: 100, size: 1000 },
			}).lines[0]
		).toContain('contextWindow');
		expect(translator.finalText).toBe('NATIVE_OK');

		const parser = new AcpOutputParser('qwen3-coder');
		expect(
			parser.parseJsonLine(
				'{"type":"acp.result","sessionId":"acp-a","stopReason":"end_turn","text":"NATIVE_OK"}'
			)
		).toMatchObject({
			type: 'result',
			text: 'NATIVE_OK',
		});
	});

	it('shows a notice from Maestro as a warning', () => {
		expect(
			new AcpOutputParser('acp').parseJsonLine(
				'{"type":"acp.notice","sessionId":"acp-a","text":"Started over."}'
			)
		).toMatchObject({ type: 'warning', text: 'Started over.' });
	});
});

describe('the reply of a turn with several messages', () => {
	/** Message ids and texts as `agy acp` 1.6.7 sent them while it waited on two background tasks. */
	const recorded: Array<[string | undefined, string]> = [
		['step-3', 'I am waiting for the first background command to finish.'],
		['step-7', '\n\nI am waiting for the second background command to finish.'],
		['step-9', '\n\nALPHA'],
		['step-9', '-BETA'],
	];
	const reply = (toolType: string, messages = recorded) => {
		const translator = createAcpEventTranslator(toolType);
		const streamed = messages.flatMap(
			([messageId, text]) =>
				translator.handle({
					sessionId: 'acp-a',
					update: {
						sessionUpdate: 'agent_message_chunk',
						messageId,
						content: { type: 'text', text },
					},
				}).lines
		);
		const { events } = translator.finish('acp-a', { stopReason: 'end_turn' }, false);
		return { streamed: streamed.length, text: events.at(-1)?.text };
	};
	const joined = recorded.map(([, text]) => text).join('');

	it('is the last message for Antigravity, and the notes before it still stream', () => {
		expect(reply('antigravity')).toEqual({ streamed: 4, text: 'ALPHA-BETA' });
	});

	it('is the whole text for another provider', () => {
		expect(reply('qwen3-coder').text).toBe(joined);
	});

	it('loses nothing when Antigravity names no message, or ends on a blank one', () => {
		expect(
			reply(
				'antigravity',
				recorded.map(([, text]) => [undefined, text])
			).text
		).toBe(joined);
		expect(reply('antigravity', [...recorded, ['step-11', '\n\n']]).text?.trim()).toBe(
			'ALPHA-BETA'
		);
	});
});

describe('ACP permission mapping', () => {
	it('preserves native option IDs and maps all standard option kinds', () => {
		const request = acpPermissionOpenRequest(
			{
				toolCall: { toolCallId: 'call-a', title: 'Run tests?', name: 'Bash' },
				options: [
					{ optionId: 'once', name: 'Allow once', kind: 'allow_once' },
					{ optionId: 'always', name: 'Allow always', kind: 'allow_always' },
					{ optionId: 'deny', name: 'Deny', kind: 'reject_once' },
					{ optionId: 'never', name: 'Never', kind: 'reject_always' },
				],
			},
			context
		);
		expect(request.options.map((option) => option.kind)).toEqual([
			'allow-once',
			'allow-always',
			'reject-once',
			'reject-always',
		]);
		expect(acpPermissionResponse({ outcome: 'selected', optionId: 'always' })).toEqual({
			outcome: { outcome: 'selected', optionId: 'always' },
		});
		expect(acpPermissionResponse({ outcome: 'cancelled', reason: 'timeout' })).toEqual({
			outcome: { outcome: 'cancelled' },
		});
	});
});
