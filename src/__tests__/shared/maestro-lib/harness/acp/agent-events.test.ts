import type {
	ContentBlock,
	SessionUpdate,
	StopReason,
	ToolCallContent,
} from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import {
	AcpAgentEventTranslator,
	acpTurnTokens,
	type AcpEvent,
} from '../../../../../shared/maestro-lib/harness/acp/events';
import { AcpAgentOutputParser } from '../../../../../shared/maestro-lib/harness/acp/output-parser';
import { AcpSessionRecord } from '../../../../../shared/maestro-lib/harness/acp/session-record';
import { getErrorPatterns, matchErrorPattern } from '../../../../../shared/agentErrorPatterns';
import type { ParsedEvent } from '../../../../../shared/maestro-lib/parsers/agent-output-parser';

const SESSION = 'acp-session';

/** One turn of an `acp` session, read the way the desktop and the CLI read it. */
function turn(record = openRecord()) {
	const translator = new AcpAgentEventTranslator(record);
	const parser = new AcpAgentOutputParser();
	const parse = (event: AcpEvent | string): ParsedEvent =>
		parser.parseJsonLine(typeof event === 'string' ? event : JSON.stringify(event))!;
	return {
		translator,
		send(...updates: SessionUpdate[]): ParsedEvent[] {
			return updates.flatMap((update) => {
				const notification = { sessionId: SESSION, update };
				record.observe(notification);
				return translator.handle(notification).lines.map(parse);
			});
		},
		end(response: Record<string, unknown>, stopRequested = false) {
			const ended = translator.finish(SESSION, response as never, stopRequested);
			return { ...ended, events: ended.events.map(parse) };
		},
	};
}

function openRecord(): AcpSessionRecord {
	const record = new AcpSessionRecord();
	record.open(SESSION, { sessionId: SESSION });
	return record;
}

const say = (text: string, messageId?: string): SessionUpdate => ({
	sessionUpdate: 'agent_message_chunk',
	content: { type: 'text', text },
	messageId,
});
const show = (content: ContentBlock): SessionUpdate => ({
	sessionUpdate: 'agent_message_chunk',
	content,
});
const PNG = Buffer.from('fixture picture').toString('base64');

type UpdateKind = SessionUpdate['sessionUpdate'];
type UpdateOf<K extends UpdateKind> = Extract<SessionUpdate, { sessionUpdate: K }>;

describe('every ACP v1 session update', () => {
	// The mapped type makes a new member of the union fail the type check here.
	const cases: {
		[K in UpdateKind]: { update: UpdateOf<K>; shows: Array<Partial<ParsedEvent>> };
	} = {
		user_message_chunk: {
			update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } },
			shows: [],
		},
		agent_message_chunk: {
			update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
			shows: [{ type: 'text', text: 'hi', isReasoning: false }],
		},
		agent_thought_chunk: {
			update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } },
			shows: [{ type: 'text', text: 'hm', isReasoning: true }],
		},
		tool_call: {
			update: { sessionUpdate: 'tool_call', toolCallId: 'c', title: 'Look', kind: 'search' },
			shows: [{ type: 'tool_use', toolCallId: 'c', toolName: 'Search', toolStateChanged: true }],
		},
		tool_call_update: {
			update: { sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'failed' },
			shows: [{ type: 'tool_use', toolState: { status: 'failed', input: {} } }],
		},
		plan: {
			update: {
				sessionUpdate: 'plan',
				entries: [{ content: 'Read', status: 'in_progress', priority: 'high' }],
			},
			shows: [
				{
					type: 'tool_use',
					toolName: 'update_plan',
					toolState: expect.objectContaining({
						status: 'completed',
						input: { plan: [{ step: 'Read', status: 'in_progress', priority: 'high' }] },
						planUpdate: expect.objectContaining({ reporting: 'snapshot', revision: 1 }),
					}),
				},
			],
		},
		available_commands_update: {
			update: {
				sessionUpdate: 'available_commands_update',
				availableCommands: [{ name: 'review', description: 'Review' }],
			},
			shows: [{ type: 'init', slashCommands: [{ name: '/review', description: 'Review' }] }],
		},
		usage_update: {
			update: { sessionUpdate: 'usage_update', used: 10, size: 100 },
			shows: [
				{
					type: 'usage',
					usage: expect.objectContaining({
						inputTokens: 0,
						contextWindow: 100,
						absoluteUsage: expect.objectContaining({ inputTokens: 10 }),
					}),
				},
			],
		},
		// Tab state: the session keeps it and the transcript shows nothing.
		current_mode_update: {
			update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
			shows: [],
		},
		config_option_update: {
			update: { sessionUpdate: 'config_option_update', configOptions: [] },
			shows: [],
		},
		session_info_update: {
			update: { sessionUpdate: 'session_info_update', title: 'Fix the parser' },
			shows: [],
		},
		notice: {
			update: {
				sessionUpdate: 'notice',
				severity: 'warning',
				title: 'Old config',
				description: 'Run migrate',
			},
			shows: [{ type: 'warning', text: 'Old config: Run migrate' }],
		},
		compaction_update: {
			update: { sessionUpdate: 'compaction_update', compactionId: 'x', status: 'completed' },
			shows: [{ type: 'warning', text: expect.stringContaining('summarized the conversation') }],
		},
		compaction_summary_chunk: {
			update: {
				sessionUpdate: 'compaction_summary_chunk',
				compactionId: 'x',
				content: { type: 'text', text: 'so far' },
			},
			shows: [],
		},
	};

	it.each(Object.entries(cases))('%s', (_kind, { update, shows }) => {
		expect(turn().send(update)).toEqual(shows.map((event) => expect.objectContaining(event)));
	});
});

describe('every content type', () => {
	const cases: Record<ContentBlock['type'], { content: ContentBlock; text: string }> = {
		text: { content: { type: 'text', text: 'plain' }, text: 'plain' },
		image: {
			content: { type: 'image', data: PNG, mimeType: 'image/png' },
			text: 'Image (image/png, 15 B)',
		},
		audio: {
			content: { type: 'audio', data: PNG, mimeType: 'audio/wav' },
			text: 'Audio (audio/wav, 15 B)',
		},
		resource_link: {
			content: {
				type: 'resource_link',
				name: 'log[1].txt',
				uri: 'file:///my logs/log.txt',
				size: 2048,
				description: 'The build log',
			},
			text: 'Resource: [log\\[1\\].txt](<file:///my%20logs/log.txt>) (2.0 KB): The build log',
		},
		resource: {
			content: { type: 'resource', resource: { uri: 'file:///a.md', text: '```js\nx\n```\n' } },
			text: 'Resource: [file:///a.md](<file:///a.md>)\n\n````\n```js\nx\n```\n````',
		},
	};

	it.each(Object.entries(cases))('shows or names %s in an answer', (_type, { content, text }) => {
		const { send, translator } = turn();
		expect(send(show(content))).toMatchObject([{ type: 'text', text }]);
		expect(translator.finalText).toBe(text);
	});

	it('names a binary resource and never prints its data', () => {
		const resource = { uri: 'file:///a.zip', mimeType: 'application/zip', blob: PNG };
		const { send, translator } = turn();
		send(show({ type: 'resource', resource }));
		send(
			show({ type: 'image', data: PNG, mimeType: 'image/png', uri: `data:image/png;base64,${PNG}` })
		);

		expect(translator.finalText).toContain('(<file:///a.zip>) (application/zip, 15 B)');
		expect(translator.finalText).not.toContain(PNG);
	});

	it('keeps a named block and a new message apart from the text around them', () => {
		const { send, translator } = turn();
		send(
			say('One', 'm1'),
			say(' message.', 'm1'),
			say('Another.', 'm2'),
			show({ type: 'image', data: PNG, mimeType: 'image/png' }),
			say('After.', 'm2')
		);
		expect(translator.finalText).toBe(
			'One message.\n\nAnother.\n\nImage (image/png, 15 B)\n\nAfter.'
		);
	});
});

describe('tool calls', () => {
	const call = (fields: Record<string, unknown> = {}): SessionUpdate =>
		({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'Edit it', ...fields }) as SessionUpdate;
	const update = (fields: Record<string, unknown>): SessionUpdate =>
		({ sessionUpdate: 'tool_call_update', toolCallId: 'c', ...fields }) as SessionUpdate;

	it('keeps what an update leaves out, and skips one that changes nothing', () => {
		const events = turn().send(
			call({ kind: 'read', status: 'pending', locations: [{ path: '/a.ts', line: 3 }] }),
			update({ status: 'in_progress', title: null }),
			update({
				status: 'completed',
				content: [{ type: 'content', content: { type: 'text', text: 'const a = 1;' } }],
			})
		);
		expect(events).toHaveLength(2);
		expect(events[1]).toMatchObject({
			toolName: 'Read',
			toolState: {
				status: 'completed',
				input: { path: '/a.ts', description: 'Edit it' },
				output: 'const a = 1;',
				locations: [{ path: '/a.ts', line: 3 }],
			},
		});
	});

	it('does not open a call again after it ended', () => {
		const { send } = turn();
		send(call({ status: 'completed' }));
		expect(send(update({ status: 'in_progress' }))).toEqual([]);
		expect(send(update({ rawOutput: { stdout: 'late' } }))).toMatchObject([
			{ toolState: { status: 'completed', output: { stdout: 'late' } } },
		]);
	});

	it('shows the command of a terminal call, and keeps arguments the agent sent', () => {
		const [run] = turn().send(call({ kind: 'execute', title: '`npm test`' }));
		expect(run).toMatchObject({ toolName: 'Bash', toolState: { input: { command: 'npm test' } } });
		const [named] = turn().send(
			call({ kind: 'execute', name: 'shell', title: 'Test', rawInput: { command: 'make' } })
		);
		expect(named).toMatchObject({
			toolName: 'shell',
			toolState: { input: { command: 'make', description: 'Test' } },
		});
	});

	const contents: Record<ToolCallContent['type'], [ToolCallContent[], Record<string, unknown>]> = {
		content: [
			[{ type: 'content', content: { type: 'image', data: PNG, mimeType: 'image/png' } }],
			{ output: 'Image (image/png, 15 B)' },
		],
		terminal: [[{ type: 'terminal', terminalId: 't1' }], { output: 'Terminal: t1' }],
		diff: [
			[
				{ type: 'diff', path: '/a.ts', oldText: 'one\ntwo\n', newText: 'one\n2\n' },
				{ type: 'diff', path: '/new.ts', newText: 'hi\n' },
			],
			{
				input: {
					path: '/a.ts',
					description: 'Edit it',
					patch: [
						'--- /a.ts\n+++ /a.ts\n@@ -1,2 +1,2 @@\n one\n-two\n+2\n',
						'--- /dev/null\n+++ /new.ts\n@@ -0,0 +1,1 @@\n+hi\n',
					].join('\n'),
				},
			},
		],
	};
	it.each(Object.entries(contents))('shows %s content', (_type, [content, state]) => {
		expect(turn().send(call({ kind: 'edit', content }))).toMatchObject([{ toolState: state }]);
	});
});

describe('the task list', () => {
	it('replaces the plan on one card, skips a repeat, and clears it with an empty plan', () => {
		const step = { content: 'Read', priority: 'low' } as const;
		const plan = (...entries: Extract<SessionUpdate, { sessionUpdate: 'plan' }>['entries']) =>
			({ sessionUpdate: 'plan', entries }) satisfies SessionUpdate;
		const events = turn().send(
			plan({ ...step, status: 'pending' }),
			plan({ ...step, status: 'pending' }),
			plan({ ...step, status: 'completed' }),
			plan()
		);
		expect(events.map((event) => event.toolState)).toMatchObject([
			{ input: { plan: [{ status: 'pending' }] }, planUpdate: { revision: 1 } },
			{ input: { plan: [{ status: 'completed' }] }, planUpdate: { revision: 2 } },
			{ input: { plan: [] }, planUpdate: { revision: 3 } },
		]);
		expect(new Set(events.map((event) => event.toolCallId)).size).toBe(1);
	});
});

describe('every stop reason', () => {
	const cases: Record<StopReason, { terminal: object; notice?: string }> = {
		end_turn: { terminal: { status: 'success' } },
		cancelled: {
			terminal: { status: 'cancelled', origin: 'provider' },
			notice: 'Nobody asked it to stop',
		},
		max_tokens: { terminal: { status: 'incomplete', kind: 'limit' }, notice: 'grew too long' },
		max_turn_requests: {
			terminal: { status: 'incomplete', kind: 'limit' },
			notice: 'too many model requests',
		},
		refusal: { terminal: { status: 'refused', origin: 'provider' }, notice: 'refused to continue' },
	};

	it.each(Object.entries(cases))('%s', (stopReason, { terminal, notice }) => {
		const { send, end } = turn();
		send(say('So far.'));
		const ended = end({ stopReason });

		expect(ended.exitCode).toBe(0);
		expect(ended.events[0]).toMatchObject({
			type: 'result',
			text: 'So far.',
			terminal: { ...terminal, providerStopReason: stopReason },
		});
		if (!notice) {
			expect(ended.events).toHaveLength(1);
			expect(ended.problem).toBeUndefined();
			return;
		}
		expect(ended.events[1]).toMatchObject({
			type: 'warning',
			text: expect.stringContaining(notice),
		});
		expect(ended.problem).toBe(ended.events[1].text);
		// A notice that reads like a known failure would make an Auto Run retry or compact.
		expect(matchErrorPattern(getErrorPatterns('acp'), ended.problem!, { minLength: 0 })).toBeNull();
	});

	it('says nothing about a stop the user asked for', () => {
		const { events, problem } = turn().end({ stopReason: 'cancelled' }, true);
		expect(events).toMatchObject([{ terminal: { status: 'cancelled', origin: 'user' } }]);
		expect(problem).toBeUndefined();
	});

	it('does not take a reason it does not know for success', () => {
		const { events, problem } = turn().end({ stopReason: 'paused' });
		expect(events[0].terminal).toMatchObject({ kind: 'unknown-stop-reason' });
		expect(problem).toContain('"paused"');
	});
});

describe('usage', () => {
	const spent = (used: number, amount?: number, currency = 'USD'): SessionUpdate => ({
		sessionUpdate: 'usage_update',
		used,
		size: 1000,
		...(amount === undefined ? {} : { cost: { amount, currency } }),
	});
	const cost = (events: ParsedEvent[]) =>
		events.reduce((sum, event) => sum + (event.usage?.costUsd ?? 0), 0);

	it('adds the tokens of the answer to the context use, once', () => {
		const { send, end } = turn();
		const during = send(spent(300, 0.2), spent(400, 0.5));
		const { events } = end({
			stopReason: 'end_turn',
			usage: { totalTokens: 120, inputTokens: 100, outputTokens: 20 },
		});

		expect(during.every((event) => event.usage?.inputTokens === 0)).toBe(true);
		expect(events.map((event) => event.type)).toEqual(['usage', 'result']);
		expect(events[0].usage).toMatchObject({
			inputTokens: 100,
			outputTokens: 20,
			contextWindow: 1000,
			absoluteUsage: { inputTokens: 400 },
		});
		expect(cost([...during, ...events])).toBeCloseTo(0.5);
	});

	it('says when a report holds no token counts', () => {
		const { send, end } = turn();
		const [during] = send(spent(300));
		const [after] = end({
			stopReason: 'end_turn',
			usage: { inputTokens: 0, outputTokens: 2 },
		}).events;
		expect(during.usage?.tokensReported).toBe(false);
		expect(after.usage).not.toHaveProperty('tokensReported');
	});

	it('keeps the cost known in the last report, and unknown when there never was one', () => {
		const answer = { stopReason: 'end_turn', usage: { inputTokens: 9, outputTokens: 2 } };
		const priced = turn();
		priced.send(spent(300, 0.2));
		expect(priced.end(answer).events[0].usage?.costUsd).toBe(0);
		const unpriced = turn();
		unpriced.send(spent(300));
		expect(unpriced.end(answer).events[0].usage?.costUsd).toBeUndefined();
	});

	it('counts a session total once over its turns', () => {
		const record = openRecord();
		const first = turn(record).send(spent(10, 0.2));
		const second = turn(record).send(spent(20, 0.2), spent(30, 0.7));
		expect(cost(first)).toBeCloseTo(0.2);
		expect(cost(second)).toBeCloseTo(0.5);
	});

	it.each<[string, unknown, object | undefined]>([
		[
			'cached tokens counted inside the input',
			{ totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedReadTokens: 60 },
			{ inputTokens: 40, outputTokens: 20, cacheReadTokens: 60 },
		],
		[
			'every count on its own',
			{
				totalTokens: 187,
				inputTokens: 100,
				outputTokens: 20,
				cachedReadTokens: 60,
				cachedWriteTokens: 2,
				thoughtTokens: 5,
			},
			{ inputTokens: 100, outputTokens: 25, cacheReadTokens: 60, cacheCreationTokens: 2 },
		],
		['a missing count', { totalTokens: 5, inputTokens: 5 }, undefined],
		['a negative count', { inputTokens: -1, outputTokens: 5 }, undefined],
		['text', { inputTokens: '5', outputTokens: 5 }, undefined],
		['nothing', undefined, undefined],
	])('reads %s', (_label, usage, tokens) => {
		const read = acpTurnTokens({ stopReason: 'end_turn', usage });
		if (tokens) expect(read).toMatchObject(tokens);
		else expect(read).toBeUndefined();
	});
});
