import type { ChildProcess } from 'child_process';
import * as sdk from '@agentclientprotocol/sdk';
import type { StopReason } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	ACP_AUTH_REQUIRED_CODE,
	ACP_INITIALIZE_TIMEOUT_MS,
	acpAgentSupport,
	assertAcpProtocolVersion,
	cancelAcpPrompt,
	connectAcpClient,
	initializeAcpAgent,
	openAcpSession,
	submitAcpPrompt,
} from '../../../../../shared/maestro-lib/harness/acp/client';
import { AcpEventTranslator } from '../../../../../shared/maestro-lib/harness/acp/events';
import { FakeAcpAgent } from '../../../../fixtures/fake-acp-agent';

const CLIENT = { name: 'maestro-test', version: '1' };

function connect(agent: FakeAcpAgent) {
	const translator = new AcpEventTranslator();
	const connection = connectAcpClient(sdk, agent as unknown as ChildProcess, CLIENT.name, {
		onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
		onSessionUpdate: (notification) => void translator.handle(notification),
	});
	return { connection, translator };
}

describe('shared ACP client steps', () => {
	afterEach(() => vi.useRealTimers());

	it.each([
		[
			'initialize',
			(connection: ReturnType<typeof connect>['connection']) =>
				initializeAcpAgent(sdk, connection, CLIENT, ACP_INITIALIZE_TIMEOUT_MS),
		],
		[
			'session/new',
			(connection: ReturnType<typeof connect>['connection']) =>
				openAcpSession(sdk, connection, {
					cwd: '/repo',
					loadSession: true,
					limitMs: ACP_INITIALIZE_TIMEOUT_MS,
				}),
		],
	] as const)('gives up on an agent that never answers %s', async (method, request) => {
		vi.useFakeTimers();
		const agent = new FakeAcpAgent(false);
		agent.ignores = [method];
		const failed = expect(request(connect(agent).connection)).rejects.toMatchObject({
			problem: 'timeout',
			message: `no answer to ${method} within 60 seconds`,
		});
		await vi.advanceTimersByTimeAsync(ACP_INITIALIZE_TIMEOUT_MS);
		await failed;
	});

	it('leaves no timer behind when the agent answers in time', async () => {
		vi.useFakeTimers();
		const { connection } = connect(new FakeAcpAgent(false));
		await initializeAcpAgent(sdk, connection, CLIENT, ACP_INITIALIZE_TIMEOUT_MS);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('starts a new session when no conversation is given', async () => {
		const agent = new FakeAcpAgent(false);
		const { connection } = connect(agent);
		const initialized = await initializeAcpAgent(sdk, connection, CLIENT);
		assertAcpProtocolVersion(initialized);
		const { loadSession, imagePrompts } = acpAgentSupport(initialized);
		const opened = await openAcpSession(sdk, connection, { cwd: '/repo', loadSession });

		expect({ loadSession, imagePrompts }).toEqual({ loadSession: true, imagePrompts: true });
		expect(opened.sessionId).toBe('acp-session');
		expect(agent.sentCalls()).toEqual([
			{
				method: 'initialize',
				params: {
					protocolVersion: 1,
					clientCapabilities: {
						fs: { readTextFile: false, writeTextFile: false },
						terminal: false,
					},
					clientInfo: CLIENT,
				},
			},
			{ method: 'session/new', params: { cwd: '/repo', mcpServers: [] } },
		]);
	});

	it('keeps the requested id when a load answers without one', async () => {
		const agent = new FakeAcpAgent(false);
		const { connection } = connect(agent);
		const opened = await openAcpSession(sdk, connection, {
			cwd: '/repo',
			resumeSessionId: 'earlier',
			loadSession: true,
		});

		expect(opened.sessionId).toBe('earlier');
		expect(agent.sentCalls()).toEqual([
			{
				method: 'session/load',
				params: { sessionId: 'earlier', cwd: '/repo', mcpServers: [] },
			},
		]);
	});

	it.each([
		['load', { load: true, resume: false }, 'session/load'],
		['resume', { load: false, resume: true }, 'session/resume'],
		['resume, which repeats nothing, when both', { load: true, resume: true }, 'session/resume'],
	])('reopens a conversation with %s is offered', async (_label, offers, method) => {
		const agent = new FakeAcpAgent(false, offers.load);
		agent.resumeSession = offers.resume;
		const { connection } = connect(agent);
		const { loadSession, resumeSession } = acpAgentSupport(
			await initializeAcpAgent(sdk, connection, CLIENT)
		);
		const opened = await openAcpSession(sdk, connection, {
			cwd: '/repo',
			resumeSessionId: 'earlier',
			loadSession,
			resumeSession,
		});

		expect(opened.sessionId).toBe('earlier');
		expect(agent.sentCalls().at(-1)).toEqual({
			method,
			params: { sessionId: 'earlier', cwd: '/repo', mcpServers: [] },
		});
	});

	const SERVER = { name: 'maestro', command: '/bin/node', args: [], env: [] };

	it('asks once more without MCP servers when the agent refuses them', async () => {
		const agent = new FakeAcpAgent(false);
		agent.refusesMcpServers = true;
		const opened = await openAcpSession(sdk, connect(agent).connection, {
			cwd: '/repo',
			loadSession: true,
			additionalDirectories: ['/data'],
			mcpServers: [SERVER],
		});

		expect(opened).toMatchObject({ sessionId: 'acp-session', mcpServersRefused: true });
		const workspace = { cwd: '/repo', additionalDirectories: ['/data'] };
		expect(agent.sentCalls().map((call) => call.params)).toEqual([
			{ ...workspace, mcpServers: [SERVER] },
			{ ...workspace, mcpServers: [] },
		]);
	});

	it('does not ask twice when signing in is what is missing', async () => {
		const agent = new FakeAcpAgent(false);
		agent.sessionError = { code: ACP_AUTH_REQUIRED_CODE, message: 'Authentication required' };
		await expect(
			openAcpSession(sdk, connect(agent).connection, {
				cwd: '/repo',
				loadSession: true,
				mcpServers: [SERVER],
			})
		).rejects.toMatchObject({ code: ACP_AUTH_REQUIRED_CODE });
		expect(agent.sentCalls()).toHaveLength(1);
	});

	it('refuses a resume the agent cannot do instead of starting a new conversation', async () => {
		const agent = new FakeAcpAgent(false, false);
		const { connection } = connect(agent);

		await expect(
			openAcpSession(sdk, connection, {
				cwd: '/repo',
				resumeSessionId: 'earlier',
				loadSession: false,
			})
		).rejects.toThrow('does not support resume');
		expect(agent.sentCalls()).toEqual([]);
	});

	it('refuses a protocol version Maestro does not speak', async () => {
		const agent = new FakeAcpAgent(false);
		agent.protocolVersion = 2;
		const initialized = await initializeAcpAgent(sdk, connect(agent).connection, CLIENT);

		expect(() => assertAcpProtocolVersion(initialized)).toThrow('unsupported protocol version 2');
	});

	it.each<[StopReason, number]>([
		['end_turn', 0],
		['cancelled', 0],
		['max_tokens', 1],
		['max_turn_requests', 1],
		['refusal', 1],
	])('ends a turn that stopped with %s with exit code %i', async (stopReason, exitCode) => {
		const agent = new FakeAcpAgent(false);
		agent.stopReason = stopReason;
		const { connection, translator } = connect(agent);

		await expect(
			submitAcpPrompt(sdk, connection, {
				sessionId: 'acp-session',
				prompt: [{ type: 'text', text: 'hello' }],
				translator,
			})
		).resolves.toEqual({
			events: [{ type: 'acp.result', sessionId: 'acp-session', stopReason, text: 'NATIVE_OK' }],
			exitCode,
		});
	});

	it('cancels with a notification, which has no id and gets no answer', async () => {
		const agent = new FakeAcpAgent(false);
		await cancelAcpPrompt(sdk, connect(agent).connection, 'acp-session');

		await vi.waitFor(() => expect(agent.written).toHaveLength(1), { interval: 5 });
		expect(agent.written[0]).toEqual({
			jsonrpc: '2.0',
			method: 'session/cancel',
			params: { sessionId: 'acp-session' },
		});
	});
});
