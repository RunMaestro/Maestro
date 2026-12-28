// Covers summarize_context, merge_context and transfer_context - the AI tab
// overlay menu's Context: Compact, Merge Into and Send to Agent, reached from
// `maestro-cli tab compact|merge|transfer`. This hop validates, forwards, and
// ALWAYS answers with the typed `*_result` and the request id, because the CLI
// blocks on it. Which tab is meant is the renderer's call.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getPluginManager: () => null,
	getActivePluginManager: () => null,
	isPluginsFeatureEnabled: () => false,
}));
import { WebSocketMessageHandler } from '../../../../main/web-server/handlers/messageHandlers';
import type { WebClient } from '../../../../main/web-server/handlers/messageHandlers';
import {
	MAX_CONTINUITY_TEXT_CHARS,
	TAB_CONTEXT_OP_MESSAGES,
	TAB_CONTEXT_OP_REPLY_MS,
	buildTabContextOpMessage,
	normalizeTabContextOpResult,
	parseTabContextOpMessage,
} from '../../../../shared/tabContextOps';
import { createMockClient, lastResponse, flush } from './handlerTestUtils';

describe('context operation handlers', () => {
	let handler: WebSocketMessageHandler;
	let client: WebClient;
	let tabContextOp: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		handler = new WebSocketMessageHandler();
		client = createMockClient();
		tabContextOp = vi.fn().mockResolvedValue({
			success: true,
			sessionId: 'source-1',
			tabId: 'tab-1',
			newTabId: 'tab-new',
		});
		handler.setCallbacks({ tabContextOp } as never);
	});

	it('forwards summarize_context with the source tab and replies with the new tab', async () => {
		handler.handleMessage(client, {
			type: 'summarize_context',
			requestId: 'req-1',
			sessionId: 'source-1',
			tabId: 'tab-1',
			background: true,
		});
		await flush();

		expect(tabContextOp).toHaveBeenCalledWith({
			op: 'compact',
			sessionId: 'source-1',
			tabId: 'tab-1',
			background: true,
		});
		expect(lastResponse(client)).toMatchObject({
			type: 'summarize_context_result',
			requestId: 'req-1',
			success: true,
			newTabId: 'tab-new',
		});
	});

	it('forwards merge_context with both tab ids', async () => {
		handler.handleMessage(client, {
			type: 'merge_context',
			requestId: 'req-2',
			sourceSessionId: 'source-1',
			targetSessionId: 'target-1',
			tabId: 'tab-1',
			targetTabId: 'tab-9',
		});
		await flush();

		expect(tabContextOp).toHaveBeenCalledWith({
			op: 'merge',
			sessionId: 'source-1',
			targetSessionId: 'target-1',
			tabId: 'tab-1',
			targetTabId: 'tab-9',
		});
		expect(lastResponse(client)).toMatchObject({
			type: 'merge_context_result',
			requestId: 'req-2',
		});
	});

	it('forwards a merge into a new agent and replies with its id', async () => {
		tabContextOp.mockResolvedValueOnce({ success: true, newAgentId: 'merged', newTabId: 't' });
		handler.handleMessage(client, {
			type: 'merge_context',
			requestId: 'req-9',
			sourceSessionId: 'source-1',
			targetSessionId: 'target-1',
			newAgent: true,
		});
		await flush();

		expect(tabContextOp).toHaveBeenCalledWith({
			op: 'merge',
			sessionId: 'source-1',
			targetSessionId: 'target-1',
			newAgent: true,
		});
		expect(lastResponse(client)).toMatchObject({
			type: 'merge_context_result',
			requestId: 'req-9',
			newAgentId: 'merged',
			newTabId: 't',
		});
	});

	it('still accepts the old agent-only shape', async () => {
		handler.handleMessage(client, {
			type: 'transfer_context',
			requestId: 'req-3',
			sourceSessionId: 'source-1',
			targetSessionId: 'target-1',
		});
		await flush();

		expect(tabContextOp).toHaveBeenCalledWith({
			op: 'transfer',
			sessionId: 'source-1',
			targetSessionId: 'target-1',
		});
		expect(lastResponse(client)).toMatchObject({
			type: 'transfer_context_result',
			success: true,
		});
	});

	it('lets a merge target another tab of the same agent', async () => {
		handler.handleMessage(client, {
			type: 'merge_context',
			requestId: 'req-4',
			sourceSessionId: 'agent-1',
			targetSessionId: 'agent-1',
			tabId: 'tab-1',
			targetTabId: 'tab-2',
		});
		await flush();

		expect(tabContextOp).toHaveBeenCalledTimes(1);
	});

	it('refuses a transfer to the same agent with a typed result, not an error frame', () => {
		handler.handleMessage(client, {
			type: 'transfer_context',
			requestId: 'req-5',
			sourceSessionId: 'agent-1',
			targetSessionId: 'agent-1',
		});

		expect(tabContextOp).not.toHaveBeenCalled();
		expect(lastResponse(client)).toEqual(
			expect.objectContaining({
				type: 'transfer_context_result',
				requestId: 'req-5',
				success: false,
				error: 'Source and target agents must be different',
			})
		);
	});

	it('refuses a missing agent id with a typed result', () => {
		handler.handleMessage(client, { type: 'summarize_context', requestId: 'req-6' });

		expect(lastResponse(client)).toMatchObject({
			type: 'summarize_context_result',
			requestId: 'req-6',
			success: false,
			error: 'Missing sessionId',
		});
	});

	it('answers a thrown callback with a typed failure', async () => {
		tabContextOp.mockRejectedValueOnce(new Error('renderer gone'));

		handler.handleMessage(client, {
			type: 'summarize_context',
			requestId: 'req-7',
			sessionId: 'source-1',
		});
		await flush();

		expect(lastResponse(client)).toMatchObject({
			type: 'summarize_context_result',
			requestId: 'req-7',
			success: false,
			error: 'Context compact failed: renderer gone',
		});
	});

	it('forwards continuity_preview as its own message and replies with the preview', async () => {
		const continuity = {
			text: 'Continuity preview of tab tab-1',
			entries: 4,
			synopses: { shown: 1, refused: { 'other-tab': 2 } },
			notices: ['a notice'],
			unknowns: ['objective: none'],
		};
		tabContextOp.mockResolvedValueOnce({
			success: true,
			sessionId: 'source-1',
			tabId: 'tab-1',
			continuity,
		});

		handler.handleMessage(client, {
			type: 'continuity_preview',
			requestId: 'req-c1',
			sessionId: 'source-1',
			tabId: 'tab-1',
		});
		await flush();

		expect(tabContextOp).toHaveBeenCalledWith({
			op: 'continuity',
			sessionId: 'source-1',
			tabId: 'tab-1',
		});
		expect(lastResponse(client)).toMatchObject({
			type: 'continuity_preview_result',
			requestId: 'req-c1',
			success: true,
			continuity,
		});
	});

	it('refuses a continuity_preview with no agent as a typed result', () => {
		handler.handleMessage(client, { type: 'continuity_preview', requestId: 'req-c2' });

		expect(tabContextOp).not.toHaveBeenCalled();
		expect(lastResponse(client)).toMatchObject({
			type: 'continuity_preview_result',
			requestId: 'req-c2',
			success: false,
			error: 'Missing sessionId',
		});
	});

	it('answers a thrown continuity callback with a typed failure', async () => {
		tabContextOp.mockRejectedValueOnce(new Error('renderer gone'));

		handler.handleMessage(client, {
			type: 'continuity_preview',
			requestId: 'req-c3',
			sessionId: 'source-1',
		});
		await flush();

		expect(lastResponse(client)).toMatchObject({
			type: 'continuity_preview_result',
			success: false,
			error: 'Context continuity failed: renderer gone',
		});
	});

	it('does not read a summarize_context as a preview: no flag can turn it into one', async () => {
		handler.handleMessage(client, {
			type: 'summarize_context',
			requestId: 'req-c4',
			sessionId: 'source-1',
			preview: true,
			continuity: true,
		});
		await flush();

		// A flag a desktop does not know is ignored, so this stays a real compaction request.
		expect(tabContextOp).toHaveBeenCalledWith({ op: 'compact', sessionId: 'source-1' });
	});

	it('answers when no callback is configured', () => {
		handler = new WebSocketMessageHandler();
		handler.setCallbacks({ tabContextOp: undefined } as never);
		handler.handleMessage(client, {
			type: 'merge_context',
			requestId: 'req-8',
			sourceSessionId: 'a',
			targetSessionId: 'b',
		});

		expect(lastResponse(client)).toMatchObject({
			type: 'merge_context_result',
			success: false,
			error: 'Context operations not configured',
		});
	});
});

describe('tabContextOps wire helpers', () => {
	it('builds each message in the fields it has always used', () => {
		expect(
			buildTabContextOpMessage({ op: 'compact', sessionId: 'a', tabId: 't', background: true })
		).toEqual({ type: 'summarize_context', sessionId: 'a', tabId: 't', background: true });
		expect(
			buildTabContextOpMessage({
				op: 'merge',
				sessionId: 'a',
				targetSessionId: 'b',
				targetTabId: 'u',
			})
		).toEqual({
			type: 'merge_context',
			sourceSessionId: 'a',
			targetSessionId: 'b',
			targetTabId: 'u',
		});
		expect(
			buildTabContextOpMessage({
				op: 'transfer',
				sessionId: 'a',
				targetSessionId: 'b',
				targetTabId: 'ignored',
				background: false,
			})
		).toEqual({ type: 'transfer_context', sourceSessionId: 'a', targetSessionId: 'b' });
	});

	it('builds the continuity preview as its own message, in the compact fields', () => {
		expect(buildTabContextOpMessage({ op: 'continuity', sessionId: 'a', tabId: 't' })).toEqual({
			type: 'continuity_preview',
			sessionId: 'a',
			tabId: 't',
		});
		expect(
			buildTabContextOpMessage({ op: 'continuity', sessionId: 'a', targetSessionId: 'b' })
		).toEqual({ type: 'continuity_preview', sessionId: 'a' });
		// The reason it is its own message: an older desktop ignores a flag it does not know.
		expect(TAB_CONTEXT_OP_MESSAGES.continuity.type).not.toBe(TAB_CONTEXT_OP_MESSAGES.compact.type);
	});

	it('parses a continuity message like a compact one, and round-trips it', () => {
		const request = { op: 'continuity' as const, sessionId: 'a', tabId: 't' };
		expect(parseTabContextOpMessage('continuity', buildTabContextOpMessage(request))).toEqual({
			ok: true,
			request,
		});
		expect(parseTabContextOpMessage('continuity', {})).toEqual({
			ok: false,
			error: 'Missing sessionId',
		});
		expect(parseTabContextOpMessage('continuity', { sessionId: 'a', tabId: ' ' })).toEqual({
			ok: false,
			error: 'tabId must be a non-empty string when provided',
		});
	});

	it('waits seconds for a preview, not the minutes a compaction runs', () => {
		expect(TAB_CONTEXT_OP_REPLY_MS.continuity).toBeLessThan(TAB_CONTEXT_OP_REPLY_MS.compact);
	});

	it('round-trips through the parser', () => {
		const request = {
			op: 'merge' as const,
			sessionId: 'a',
			tabId: 't',
			targetSessionId: 'b',
			targetTabId: 'u',
			newAgent: true,
			background: true,
		};
		const parsed = parseTabContextOpMessage('merge', buildTabContextOpMessage(request));
		expect(parsed).toEqual({ ok: true, request });
	});

	it('refuses a blank tab id instead of falling back to the active tab', () => {
		expect(parseTabContextOpMessage('compact', { sessionId: 'a', tabId: '  ' })).toEqual({
			ok: false,
			error: 'tabId must be a non-empty string when provided',
		});
	});

	it('only reads a literal true as background', () => {
		const parsed = parseTabContextOpMessage('compact', { sessionId: 'a', background: 'yes' });
		expect(parsed).toEqual({ ok: true, request: { op: 'compact', sessionId: 'a' } });
	});

	it('reads newAgent as a literal true, and only on a merge', () => {
		const ids = { sourceSessionId: 'a', targetSessionId: 'b' };
		expect(parseTabContextOpMessage('merge', { ...ids, newAgent: 'yes' })).toEqual({
			ok: true,
			request: { op: 'merge', sessionId: 'a', targetSessionId: 'b' },
		});
		expect(parseTabContextOpMessage('transfer', { ...ids, newAgent: true })).toEqual({
			ok: true,
			request: { op: 'transfer', sessionId: 'a', targetSessionId: 'b' },
		});
		expect(
			buildTabContextOpMessage({
				op: 'transfer',
				sessionId: 'a',
				targetSessionId: 'b',
				newAgent: true,
			})
		).not.toHaveProperty('newAgent');
	});

	it('normalizes a reply that crossed the IPC boundary', () => {
		expect(normalizeTabContextOpResult(null)).toEqual({
			success: false,
			error: 'Invalid context operation response',
		});
		expect(normalizeTabContextOpResult({ success: 'true' })).toEqual({
			success: false,
			error: 'Context operation failed',
		});
		expect(
			normalizeTabContextOpResult({
				success: true,
				newTabId: 'n',
				newAgentId: 'm',
				queued: true,
				staged: 'yes',
				reductionPercent: 42,
				extra: 'dropped',
			})
		).toEqual({
			success: true,
			newTabId: 'n',
			newAgentId: 'm',
			queued: true,
			reductionPercent: 42,
		});
		expect(normalizeTabContextOpResult({ success: false, timedOut: true, error: 'slow' })).toEqual({
			success: false,
			timedOut: true,
			error: 'slow',
		});
	});

	describe('a continuity preview in a reply', () => {
		const wire = (overrides: Record<string, unknown> = {}) => ({
			text: 'Continuity preview of tab tab-1\n- a notice',
			entries: 3,
			synopses: { shown: 1, refused: { 'other-tab': 2 } },
			notices: ['one notice'],
			unknowns: ['objective: no goal'],
			...overrides,
		});
		const received = (continuity: unknown) =>
			normalizeTabContextOpResult({ success: true, continuity }).continuity;

		it('keeps a well-formed preview as it is', () => {
			expect(received(wire())).toEqual(wire());
		});

		it('removes control characters from everything it will print', () => {
			const hostile = received(
				wire({
					text: 'Done\u001b[2J\r\nnext‮ line\u0007',
					notices: ['n\u001b]0;title\u0007ote'],
					unknowns: ['f\u0000: r'],
					synopses: { shown: 0, refused: { 'bad\u001bkey': 1 } },
				})
			);
			expect(hostile?.text).toBe('Done[2J\nnext line');
			expect(hostile?.notices).toEqual(['n]0;title' + 'ote']);
			expect(hostile?.unknowns).toEqual(['f: r']);
			expect(Object.keys(hostile?.synopses.refused ?? {})).toEqual(['badkey']);
		});

		it('cuts a text longer than the limit and says so, instead of passing it on whole', () => {
			const long = received(wire({ text: 'x'.repeat(MAX_CONTINUITY_TEXT_CHARS + 500) }));
			expect(long?.text.startsWith('x'.repeat(MAX_CONTINUITY_TEXT_CHARS))).toBe(true);
			expect(long?.text).toContain('[cut: the preview is longer than');
			expect(long?.text.length).toBeLessThan(MAX_CONTINUITY_TEXT_CHARS + 120);
		});

		it('bounds the lists and each line in them, and keeps only strings', () => {
			const many = received(
				wire({
					notices: Array.from({ length: 80 }, (_, i) => `notice ${i}`),
					unknowns: ['x'.repeat(5_000), 7, null, { a: 1 }, 'kept'],
				})
			);
			expect(many?.notices).toHaveLength(50);
			expect(many?.unknowns).toHaveLength(2);
			expect(many?.unknowns[0]).toHaveLength(1_000);
			expect(many?.unknowns[1]).toBe('kept');
		});

		it('keeps only whole, non-negative counts', () => {
			const counted = received(
				wire({ synopses: { shown: 2, refused: { a: 1, b: -1, c: 1.5, d: '3', e: 0 } } })
			);
			expect(counted?.synopses.refused).toEqual({ a: 1, e: 0 });
		});

		it.each([
			['not an object', 'text'],
			['no text', wire({ text: undefined })],
			['an empty text', wire({ text: '' })],
			['a text that is not a string', wire({ text: 42 })],
			['no entry count', wire({ entries: undefined })],
			['a negative entry count', wire({ entries: -1 })],
			['a fractional entry count', wire({ entries: 1.5 })],
			['no synopsis block', wire({ synopses: undefined })],
			['a shown count that is not a number', wire({ synopses: { shown: 'one', refused: {} } })],
		])('drops a preview with %s, so the caller reports a desktop that sent none', (_label, bad) => {
			expect(received(bad)).toBeUndefined();
		});

		it('tolerates missing lists and a missing refusal map', () => {
			const lean = received({ text: 't', entries: 0, synopses: { shown: 0 } });
			expect(lean).toEqual({
				text: 't',
				entries: 0,
				synopses: { shown: 0, refused: {} },
				notices: [],
				unknowns: [],
			});
		});

		describe('the signals of a preview', () => {
			const signals = (overrides: Record<string, unknown> = {}) => ({
				repetition: [
					{
						kind: 'repeated-failure',
						call: 'npm test',
						count: 3,
						ongoing: true,
						outputs: 'identical',
						refs: ['tool #2', 'tool #3', 'tool #4'],
						endedBy: 'edit at tool #5',
						uncertainty: ['one limit'],
					},
				],
				readiness: [
					{ id: 'activity', status: 'clear', statement: 'Idle.', uncertainty: [] },
					{ id: 'pressure', status: 'unknown', statement: 'No record.', uncertainty: ['x'] },
				],
				routing: ['Model source: Provider.'],
				advice: ['A sentence.'],
				unknowns: ['pressure: No record.'],
				...overrides,
			});

			it('keeps well-formed signals as they are', () => {
				expect(received(wire({ signals: signals() }))?.signals).toEqual(signals());
			});

			it('is absent from a preview whose desktop predates it, and from one that sent a non-object', () => {
				expect(received(wire())?.signals).toBeUndefined();
				expect(received(wire({ signals: 'text' }))?.signals).toBeUndefined();
				expect(received(wire({ signals: null }))?.signals).toBeUndefined();
				expect(received(wire({ signals: 5 }))?.signals).toBeUndefined();
			});

			it('removes control characters from every string it will print', () => {
				const cleaned = received(
					wire({
						signals: signals({
							repetition: [
								{
									kind: 'repeated-failure',
									call: 'np\u001b[2Jm test',
									count: 3,
									ongoing: true,
									outputs: 'identical',
									refs: ['to\u0007ol #2'],
									uncertainty: ['u\u0000nc'],
								},
							],
							readiness: [
								{ id: 'a\u001bb', status: 's', statement: 'st\u202eate', uncertainty: [] },
							],
							routing: ['r\u0007'],
							advice: ['a\u001b'],
							unknowns: ['k\u0000: v'],
						}),
					})
				)?.signals;
				expect(cleaned?.repetition[0]).toMatchObject({
					call: 'np[2Jm test',
					refs: ['tool #2'],
					uncertainty: ['unc'],
				});
				expect(cleaned?.readiness[0]).toMatchObject({ id: 'ab', statement: 'state' });
				expect(cleaned).toMatchObject({ routing: ['r'], advice: ['a'], unknowns: ['k: v'] });
			});

			it('bounds the items and every line, and keeps only strings in the lists', () => {
				const row = (n: number) => ({
					kind: 'repeated-failure',
					call: `c${n}`,
					count: 3,
					ongoing: false,
					outputs: 'identical',
					refs: [],
					uncertainty: [],
				});
				const bounded = received(
					wire({
						signals: signals({
							repetition: Array.from({ length: 90 }, (_, n) => row(n)),
							advice: ['x'.repeat(5_000), 1, null, 'kept'],
						}),
					})
				)?.signals;
				expect(bounded?.repetition).toHaveLength(40);
				expect(bounded?.advice).toHaveLength(2);
				expect(bounded?.advice[0]).toHaveLength(1_000);
				expect(bounded?.advice[1]).toBe('kept');
			});

			it.each([
				['no kind', { call: 'c', count: 3, outputs: 'identical' }],
				['no call', { kind: 'k', count: 3, outputs: 'identical' }],
				['no outputs', { kind: 'k', call: 'c', count: 3 }],
				['a fractional count', { kind: 'k', call: 'c', count: 2.5, outputs: 'identical' }],
				['a negative count', { kind: 'k', call: 'c', count: -1, outputs: 'identical' }],
				['a count that is a string', { kind: 'k', call: 'c', count: '3', outputs: 'identical' }],
			])('drops a repetition item with %s and does not repair it', (_label, bad) => {
				const kept = received(
					wire({ signals: signals({ repetition: [bad, signals().repetition[0]] }) })
				)?.signals?.repetition;
				expect(kept).toEqual(signals().repetition);
			});

			it('drops a readiness item that lacks an id, a status or a statement', () => {
				const kept = received(
					wire({
						signals: signals({
							readiness: [
								{ status: 's', statement: 'x' },
								{ id: 'a', statement: 'x' },
								{ id: 'a', status: 's' },
								{ id: 'ok', status: 'clear', statement: 'fine' },
							],
						}),
					})
				)?.signals?.readiness;
				expect(kept).toEqual([{ id: 'ok', status: 'clear', statement: 'fine', uncertainty: [] }]);
			});

			it('treats ongoing as true only when it is exactly true', () => {
				const item = { ...signals().repetition[0] };
				for (const ongoing of ['true', 1, null, undefined]) {
					const kept = received(wire({ signals: signals({ repetition: [{ ...item, ongoing }] }) }))
						?.signals?.repetition[0];
					expect(kept?.ongoing).toBe(false);
				}
			});

			it('fills missing lists with empty ones', () => {
				expect(received(wire({ signals: {} }))?.signals).toEqual({
					repetition: [],
					readiness: [],
					routing: [],
					advice: [],
					unknowns: [],
				});
			});
		});

		it('keeps a refusal and a preview apart: a failed result may still carry neither', () => {
			expect(
				normalizeTabContextOpResult({ success: false, error: 'Tab x is not an AI tab of agent a' })
			).toEqual({ success: false, error: 'Tab x is not an AI tab of agent a' });
		});
	});
});
