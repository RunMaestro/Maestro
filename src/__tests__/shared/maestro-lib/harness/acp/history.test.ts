import type { ChildProcess } from 'child_process';
import * as sdk from '@agentclientprotocol/sdk';
import type { SessionInfo, SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { embedSystemPromptInPrompt } from '../../../../../shared/embeddedSystemPrompt';
import {
	acpAgentSupport,
	connectAcpClient,
	initializeAcpAgent,
} from '../../../../../shared/maestro-lib/harness/acp/client';
import {
	ACP_SESSION_LIST_LIMIT,
	AcpReplay,
	assertAcpHistorySupported,
	listAcpSessions,
	readAcpConversation,
} from '../../../../../shared/maestro-lib/harness/acp/history';
import { FakeAcpAgent } from '../../../../fixtures/fake-acp-agent';

const CLIENT = { name: 'maestro-test', version: '1' };

function connect(agent: FakeAcpAgent) {
	const held: { replay?: AcpReplay } = {};
	const connection = connectAcpClient(sdk, agent as unknown as ChildProcess, CLIENT.name, {
		onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
		onSessionUpdate: (notification) => held.replay?.observe(notification),
	});
	const read = (sessionId: string) =>
		readAcpConversation(sdk, connection, {
			cwd: '/repo',
			sessionId,
			follow: (replay) => {
				held.replay = replay;
			},
		});
	return { connection, held, read };
}

const sessions = (...ids: string[]): SessionInfo[] =>
	ids.map((sessionId) => ({ sessionId, cwd: '/repo' }));

function list(agent: FakeAcpAgent) {
	return listAcpSessions(sdk, connect(agent).connection, {
		cwd: '/repo',
		isWanted: (cwd) => cwd === '/repo',
	});
}

const said = (role: 'user' | 'agent', text: string, messageId?: string): SessionUpdate => ({
	sessionUpdate: `${role}_message_chunk`,
	content: { type: 'text', text },
	...(messageId ? { messageId } : {}),
});

function replay(...updates: SessionUpdate[]) {
	const collected = new AcpReplay('s1');
	for (const update of updates) collected.observe({ sessionId: 's1', update });
	return collected.messages();
}

describe('assertAcpHistorySupported', () => {
	it.each([
		['session/list without session/load', false, true],
		['session/load without session/list', true, false],
	])('refuses an agent with %s', async (_label, load, canList) => {
		const agent = new FakeAcpAgent(false, load);
		if (canList) agent.sessionPages = [{ sessions: [] }];
		const initialized = await initializeAcpAgent(sdk, connect(agent).connection, CLIENT);
		expect(() => assertAcpHistorySupported(acpAgentSupport(initialized))).toThrow(
			expect.objectContaining({ problem: 'history-unsupported' })
		);
	});
});

describe('listAcpSessions', () => {
	it('follows every page, and asks each one for the directory', async () => {
		const agent = new FakeAcpAgent();
		agent.sessionPages = [
			{ sessions: sessions('a', 'b'), nextCursor: '1' },
			{ sessions: [], nextCursor: '2' },
			{ sessions: sessions('b', 'c') },
		];
		const listed = await list(agent);

		expect(listed.complete).toBe(true);
		expect(listed.sessions.map((session) => session.sessionId)).toEqual(['a', 'b', 'c']);
		expect(agent.sentCalls()).toEqual([
			{ method: 'session/list', params: { cwd: '/repo' } },
			{ method: 'session/list', params: { cwd: '/repo', cursor: '1' } },
			{ method: 'session/list', params: { cwd: '/repo', cursor: '2' } },
		]);
	});

	it('stops when the agent hands out a cursor again', async () => {
		const agent = new FakeAcpAgent();
		agent.sessionPages = [
			{ sessions: sessions('a'), nextCursor: '1' },
			{ sessions: sessions('b'), nextCursor: '1' },
		];
		const listed = await list(agent);
		expect(listed).toMatchObject({ complete: false, sessions: sessions('a', 'b') });
		expect(agent.sentCalls()).toHaveLength(2);
	});

	it('drops sessions of another directory, even when the agent sends them', async () => {
		const agent = new FakeAcpAgent();
		agent.sessionPages = [
			{ sessions: [...sessions('mine'), { sessionId: 'theirs', cwd: '/other' }] },
		];
		expect((await list(agent)).sessions).toEqual(sessions('mine'));
	});

	it('stops at the limit and says that the list is not complete', async () => {
		const agent = new FakeAcpAgent();
		const many = Array.from({ length: ACP_SESSION_LIST_LIMIT + 1 }, (_, index) => `s${index}`);
		agent.sessionPages = [{ sessions: sessions(...many) }];
		const listed = await list(agent);
		expect(listed.complete).toBe(false);
		expect(listed.sessions).toHaveLength(ACP_SESSION_LIST_LIMIT);
	});
});

describe('AcpReplay', () => {
	it('joins the pieces of a message and keeps the turns apart', () => {
		expect(
			replay(
				said('user', 'Fix '),
				said('user', 'it'),
				said('agent', 'Do'),
				said('agent', 'ne.'),
				said('user', 'Thanks')
			)
		).toEqual([
			{ role: 'user', text: 'Fix it' },
			{ role: 'assistant', text: 'Done.' },
			{ role: 'user', text: 'Thanks' },
		]);
	});

	it('starts another message when the agent names another one', () => {
		expect(replay(said('agent', 'One', 'm1'), said('agent', 'Two', 'm2'))).toEqual([
			{ role: 'assistant', text: 'One' },
			{ role: 'assistant', text: 'Two' },
		]);
	});

	it('leaves out thoughts, and does not join the text around one', () => {
		const thought: SessionUpdate = {
			sessionUpdate: 'agent_thought_chunk',
			content: { type: 'text', text: 'Hmm' },
		};
		expect(replay(said('agent', 'One'), thought, said('agent', 'Two'))).toEqual([
			{ role: 'assistant', text: 'One' },
			{ role: 'assistant', text: 'Two' },
		]);
	});

	it('hides the system prompt that Maestro put before the first message', () => {
		const first = embedSystemPromptInPrompt('# Maestro System Context', 'Fix it');
		expect(replay(said('user', first.slice(0, 30)), said('user', first.slice(30)))).toEqual([
			{ role: 'user', text: 'Fix it' },
		]);
	});

	it('keeps the images of the user, also of a message with no text', () => {
		expect(
			replay({
				sessionUpdate: 'user_message_chunk',
				content: { type: 'image', data: 'QUJD', mimeType: 'image/png' },
			})
		).toEqual([{ role: 'user', text: '', images: ['data:image/png;base64,QUJD'] }]);
	});

	it('shows a tool call once, in its place, with its last state', () => {
		const messages = replay(
			said('agent', 'Looking'),
			{
				sessionUpdate: 'tool_call',
				toolCallId: 't1',
				title: 'Read file',
				status: 'pending',
				rawInput: { path: 'a.ts' },
			},
			said('agent', 'Found'),
			{ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }
		);
		expect(messages.map(({ text, tool }) => tool?.id ?? text)).toEqual(['Looking', 't1', 'Found']);
		expect(messages[1].tool?.state).toMatchObject({
			status: 'completed',
			input: { path: 'a.ts' },
		});
	});

	it('ignores the updates of another session', () => {
		const collected = new AcpReplay('s1');
		collected.observe({ sessionId: 's2', update: said('agent', 'Not mine') });
		expect(collected.messages()).toEqual([]);
	});
});

describe('readAcpConversation', () => {
	it('collects what session/load sends, and follows it no longer than that', async () => {
		const agent = new FakeAcpAgent();
		agent.resumeSession = true;
		agent.conversations.old = [
			said('user', 'Hello'),
			said('agent', 'Hi'),
			{ sessionUpdate: 'session_info_update', updatedAt: '2026-01-02T03:04:05Z' },
		];
		const { held, read } = connect(agent);
		const conversation = await read('old');

		expect(conversation.messages().map(({ text }) => text)).toEqual(['Hello', 'Hi']);
		expect(conversation.updatedAt).toBe('2026-01-02T03:04:05Z');
		expect(held.replay).toBeUndefined();
		// A resume repeats nothing, so a read must load even when both are offered.
		expect(agent.sentCalls()).toEqual([
			{ method: 'session/load', params: { sessionId: 'old', cwd: '/repo', mcpServers: [] } },
		]);
	});

	it('follows nothing after a load that failed', async () => {
		const agent = new FakeAcpAgent();
		agent.sessionError = { code: -32002, message: 'Not found' };
		const { held, read } = connect(agent);
		await expect(read('gone')).rejects.toMatchObject({ code: -32002 });
		expect(held.replay).toBeUndefined();
	});
});
