import os from 'os';
import path from 'path';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpAgentRecord } from '../../../main/agents/acp-connection';
import { forgetAcpHistory, resetAcpHistoryForTests } from '../../../main/storage/acp-history-cache';
import { AcpSessionStorage } from '../../../main/storage/acp-session-storage';
import { captureException } from '../../../main/utils/sentry';
import { ACP_SEARCH_LIMIT } from '../../../shared/acp/history';
import { FakeAcpAgent } from '../../fixtures/fake-acp-agent';

const mockSpawn = vi.fn();
vi.mock('child_process', async (importOriginal) =>
	(await import('../../helpers/mockChildProcess')).createPartialChildProcessMock(importOriginal, {
		spawn: (...args: unknown[]) => mockSpawn(...args),
	})
);
const mockStopProcess = vi.fn(() => ({ stage: () => undefined, dispose: () => {} }));
vi.mock('../../../shared/maestro-lib/control/termination', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../shared/maestro-lib/control/termination')>();
	return { ...actual, stopProcess: (...args: unknown[]) => mockStopProcess(...(args as [])) };
});
const mockNoteSshExit = vi.hoisted(() => vi.fn());
vi.mock('../../../main/ssh-reachability', () => ({ noteSshExit: mockNoteSshExit }));
const mockReap = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/maestro-lib/control/ssh-remote-signal', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('../../../shared/maestro-lib/control/ssh-remote-signal')
	>()),
	reapRemoteAgent: mockReap,
}));
vi.mock('../../../shared/maestro-lib/launch/ssh-path', () => ({
	resolveSshPath: async () => 'ssh',
}));
vi.mock('electron', () => ({ app: { getVersion: () => 'test' } }));
vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

const stored = vi.hoisted(() => ({
	settings: {} as Record<string, unknown>,
	provider: {} as Record<string, unknown>,
}));
vi.mock('../../../main/stores', () => ({
	getSettingsStore: () => ({
		get: (key: string, fallback?: unknown) => stored.settings[key] ?? fallback,
	}),
	getAgentConfigsStore: () => ({ get: () => ({ acp: stored.provider }) }),
}));

const CWD = path.join(os.tmpdir(), 'maestro-acp-history');
const record = (overrides: Partial<AcpAgentRecord> = {}): AcpAgentRecord => ({
	toolType: 'acp',
	cwd: CWD,
	customPath: '/opt/my-agent',
	customArgs: 'acp',
	...overrides,
});

const said = (role: 'user' | 'agent', text: string): SessionUpdate => ({
	sessionUpdate: `${role}_message_chunk`,
	content: { type: 'text', text },
});

/** An agent with these conversations, oldest first, one minute apart. */
function agentWith(conversations: Record<string, SessionUpdate[]>): FakeAcpAgent {
	const agent = new FakeAcpAgent();
	agent.conversations = conversations;
	agent.sessionPages = [
		{
			sessions: Object.keys(conversations).map((sessionId, index) => ({
				sessionId,
				cwd: CWD,
				title: `Title ${sessionId}`,
				updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
			})),
		},
	];
	return agent;
}

/** Each process that starts is one of these agents, in order. */
function starts(...agents: FakeAcpAgent[]): void {
	for (const agent of agents) mockSpawn.mockReturnValueOnce(agent);
}

/** One storage for each question, as the IPC handlers do. */
const listIds = async (agent = record()) =>
	(await new AcpSessionStorage(agent).listSessions(CWD)).map((session) => session.sessionId);

describe('AcpSessionStorage', () => {
	beforeEach(() => {
		mockSpawn.mockReset();
		mockStopProcess.mockClear();
		vi.mocked(captureException).mockClear();
		stored.settings = { encoreFeatures: { acpAgents: true } };
		stored.provider = {};
		resetAcpHistoryForTests();
	});
	afterEach(() => vi.useRealTimers());

	it('lists the newest first, with what the agent does not tell left unknown', async () => {
		const agent = agentWith({ a: [], b: [] });
		agent.sessionPages![0].sessions.unshift({ sessionId: 'undated', cwd: CWD });
		starts(agent);
		const sessions = await new AcpSessionStorage(record()).listSessions(CWD);

		expect(sessions.map((session) => session.sessionId)).toEqual(['b', 'a', 'undated']);
		expect(sessions[0]).toMatchObject({
			projectPath: CWD,
			firstMessage: 'Title b',
			modifiedAt: '2026-01-01T00:01:00.000Z',
			messageCount: 0,
		});
		expect(sessions[2]).toMatchObject({ firstMessage: '', modifiedAt: '' });
	});

	it('starts the agent as its turns do, and stops it after the answer', async () => {
		stored.settings.shellEnvVars = { SHARED: 'global', ACCOUNT: 'global' };
		const agent = agentWith({ a: [] });
		starts(agent);
		await listIds(record({ customEnvVars: { ACCOUNT: 'work' } }));

		const [command, args, options] = mockSpawn.mock.calls[0];
		expect([command, args, options.cwd]).toEqual(['/opt/my-agent', ['acp'], CWD]);
		expect(options.env).toMatchObject({ SHARED: 'global', ACCOUNT: 'work' });
		expect(agent.exitCode).toBe(0);
		expect(mockStopProcess).toHaveBeenCalled();
	});

	it('does not show the system prompt as the title of a session', async () => {
		const agent = agentWith({ a: [] });
		agent.sessionPages![0].sessions[0].title = '# Maestro System Context You are';
		starts(agent);
		const [session] = await new AcpSessionStorage(record()).listSessions(CWD);
		expect(session.firstMessage).toBe('');
	});

	describe('its cache', () => {
		it('asks one process for questions that come together or soon after', async () => {
			starts(agentWith({ a: [] }));
			await Promise.all([listIds(), listIds()]);
			await expect(listIds()).resolves.toEqual(['a']);
			expect(mockSpawn).toHaveBeenCalledTimes(1);
		});

		it('asks again after a turn in the directory, and not after one elsewhere', async () => {
			starts(agentWith({ a: [] }), agentWith({ a: [], b: [] }));
			await listIds();
			forgetAcpHistory(path.join(CWD, 'other'));
			await expect(listIds()).resolves.toEqual(['a']);
			forgetAcpHistory(CWD);
			await expect(listIds()).resolves.toEqual(['b', 'a']);
		});

		it.each([
			['another account', { customEnvVars: { ACCOUNT: 'work' } }],
			['another command', { customPath: '/opt/other-agent' }],
			['other arguments', { customArgs: 'acp --fast' }],
		])('never answers for %s', async (_label, overrides) => {
			starts(agentWith({ mine: [] }), agentWith({ theirs: [] }));
			await expect(listIds()).resolves.toEqual(['mine']);
			await expect(listIds(record(overrides))).resolves.toEqual(['theirs']);
		});

		it('does not keep a failure', async () => {
			const refuses = agentWith({});
			refuses.protocolVersion = 99;
			starts(refuses, agentWith({ a: [] }));
			await expect(listIds()).rejects.toThrow('version');
			await expect(listIds()).resolves.toEqual(['a']);
		});
	});

	describe('a conversation', () => {
		const talk = [said('user', 'One'), said('agent', 'Two'), said('user', 'Three')];

		it('is read a page at a time from one load, newest page first', async () => {
			const agent = agentWith({ a: talk });
			starts(agent);
			const read = async (offset: number) => {
				const storage = new AcpSessionStorage(record());
				const page = await storage.readSessionMessages(CWD, 'a', { offset, limit: 2 });
				return { ...page, messages: page.messages.map(({ content, uuid }) => [content, uuid]) };
			};

			await expect(read(0)).resolves.toEqual({
				messages: [
					['Two', 'a:1'],
					['Three', 'a:2'],
				],
				total: 3,
				hasMore: true,
			});
			await expect(read(2)).resolves.toMatchObject({ messages: [['One', 'a:0']], hasMore: false });
			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(agent.sentCalls().map((call) => call.method)).toEqual(['initialize', 'session/load']);
		});

		it('takes the time of its messages from the list, when there is one', async () => {
			starts(agentWith({ a: talk }), agentWith({ a: talk }));
			await listIds();
			const { messages } = await new AcpSessionStorage(record()).readSessionMessages(CWD, 'a');
			expect(new Set(messages.map((message) => message.timestamp))).toEqual(
				new Set(['2026-01-01T00:00:00.000Z'])
			);
		});

		it('has no file, and no message can be removed from it', async () => {
			const storage = new AcpSessionStorage(record());
			expect(storage.getSessionPath()).toBeNull();
			await expect(storage.deleteMessagePair()).resolves.toMatchObject({ success: false });
			expect(mockSpawn).not.toHaveBeenCalled();
		});
	});

	describe('a search', () => {
		const search = (query: string, mode: 'title' | 'all') =>
			new AcpSessionStorage(record()).searchSessions(CWD, query, mode);

		it('needs only the list for titles', async () => {
			const agent = agentWith({ a: [said('user', 'needle')], b: [] });
			starts(agent);
			const found = await search('title b', 'title');
			expect(found.map((result) => result.sessionId)).toEqual(['b']);
			expect(agent.sentCalls().map((call) => call.method)).not.toContain('session/load');
		});

		it('reads only the newest conversations, with one process, once', async () => {
			const conversations = Object.fromEntries(
				Array.from({ length: ACP_SEARCH_LIMIT + 1 }, (_, index) => [
					`s${index}`,
					[said('user', 'needle')],
				])
			);
			const reader = agentWith(conversations);
			starts(agentWith(conversations), reader);

			const found = await search('needle', 'all');
			expect(found).toHaveLength(ACP_SEARCH_LIMIT);
			expect(found.map((result) => result.sessionId)).not.toContain('s0');
			await search('needle', 'all');
			expect(mockSpawn).toHaveBeenCalledTimes(2);
			const loads = reader.sentCalls().filter((call) => call.method === 'session/load');
			expect(loads).toHaveLength(ACP_SEARCH_LIMIT);
		});
	});

	it('answers a search with what it read when a conversation is slow to open', async () => {
		// The awake clock takes time that its own interval did not see for a sleeping computer.
		vi.useFakeTimers({
			toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
		});
		const conversations = { a: [said('user', 'needle')], b: [said('user', 'needle')] };
		const reader = agentWith(conversations);
		starts(agentWith(conversations), reader);
		const loads = () => reader.sentCalls().filter((call) => call.method === 'session/load');
		// The newest one opens. The next one never does.
		Object.defineProperty(reader, 'ignores', {
			get: () => (loads().length > 1 ? ['session/load'] : []),
		});
		const searching = new AcpSessionStorage(record()).searchSessions(CWD, 'needle', 'all');
		await vi.waitFor(() => expect(loads()).toHaveLength(2), { interval: 1 });
		await vi.advanceTimersByTimeAsync(60_000);
		expect((await searching).map((result) => result.sessionId)).toEqual(['b']);
	});

	describe('when there is no history to get', () => {
		it('says so for an agent that does not offer both methods', async () => {
			starts(new FakeAcpAgent());
			await expect(listIds()).rejects.toThrow('does not offer its earlier conversations');
			expect(captureException).not.toHaveBeenCalled();
		});

		it('names the command that is not installed', async () => {
			const agent = FakeAcpAgent.notInstalled();
			mockSpawn.mockImplementationOnce((command: string) => {
				setImmediate(() => agent.failToStart(command));
				return agent;
			});
			await expect(listIds()).rejects.toThrow('could not find "/opt/my-agent"');
		});

		it('starts nothing while the feature is off', () => {
			stored.settings = {};
			expect(() => new AcpSessionStorage(record())).toThrow();
			expect(mockSpawn).not.toHaveBeenCalled();
		});

		it.each<[string, Partial<AcpAgentRecord>, RegExp]>([
			['has no command', { customPath: ' ' }, /command/],
			['runs elsewhere', { liftedTo: 'station' }, /another machine/],
		])('starts nothing for an agent that %s', (_label, overrides, message) => {
			expect(() => new AcpSessionStorage(record(overrides))).toThrow(message);
			expect(mockSpawn).not.toHaveBeenCalled();
		});
	});

	describe('of an agent on an SSH remote', () => {
		const HOME = '/home/me';
		const remote = (remoteId = 'r1') =>
			record({
				cwd: '~/project',
				customEnvVars: { ACCOUNT: 'work' },
				sessionSshRemoteConfig: { enabled: true, remoteId },
			});
		beforeEach(() => {
			mockNoteSshExit.mockClear();
			mockReap.mockClear();
			stored.settings.sshRemotes = [
				{
					id: 'r1',
					name: 'Big Box',
					host: 'box.example',
					port: 22,
					username: 'me',
					privateKeyPath: '',
					enabled: true,
				},
			];
		});

		it('is asked for in the directory as the remote names it, by a process that is stopped', async () => {
			const agent = agentWith({ a: [], b: [] });
			agent.remote = { home: HOME, cwd: `${HOME}/project` };
			agent.sessionPages![0].sessions[0].cwd = `${HOME}/project`;
			starts(agent);
			const sessions = await new AcpSessionStorage(remote()).listSessions('');

			// `b` is of another directory.
			expect(sessions).toEqual([
				expect.objectContaining({ sessionId: 'a', projectPath: '~/project' }),
			]);
			expect(agent.sentCalls().find((call) => call.method === 'session/list')?.params).toEqual({
				cwd: `${HOME}/project`,
			});
			expect(mockSpawn.mock.calls[0][0]).toBe('ssh');
			expect(agent.prelude).toContain("ACCOUNT='work'");
			expect(mockReap).toHaveBeenCalledOnce();
		});

		it('starts nothing when the remote is gone', async () => {
			await expect(new AcpSessionStorage(remote('gone')).listSessions('')).rejects.toThrow(
				'could not be resolved'
			);
			expect(mockSpawn).not.toHaveBeenCalled();
		});

		it('says that the host cannot be reached, and has it checked', async () => {
			const agent = new FakeAcpAgent();
			agent.stdin.write = () => true;
			starts(agent);
			const listing = expect(new AcpSessionStorage(remote()).listSessions('')).rejects.toThrow(
				'Unable to connect to "Big Box"'
			);
			await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled(), { interval: 5 });
			agent.exit(255);
			await listing;
			expect(mockNoteSshExit).toHaveBeenCalledWith('r1', 255);
			expect(captureException).not.toHaveBeenCalled();
		});
	});
});
