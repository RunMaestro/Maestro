/**
 * The turns of an `acp` agent on an SSH remote. The ssh process is a fake agent that first
 * takes the environment line and prints a login greeting.
 */
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AcpServerSpawner } from '../../../main/process-manager/spawners/AcpServerSpawner';
import { warmAcpSessionManager } from '../../../main/process-manager/spawners/WarmAcpSessionManager';
import { DataBufferManager } from '../../../main/process-manager/handlers/DataBufferManager';
import type { ManagedProcess, ProcessConfig } from '../../../main/process-manager/types';
import { planAcpSshLaunch } from '../../../shared/maestro-lib/harness/acp/ssh-launch';
import type { AgentError } from '../../../shared/types';
import { FakeAcpAgent } from '../../fixtures/fake-acp-agent';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), reap: vi.fn(), noteSshExit: vi.fn() }));
vi.mock('child_process', async (importOriginal) =>
	(await import('../../helpers/mockChildProcess')).createPartialChildProcessMock(importOriginal, {
		spawn: (...args: unknown[]) => mocks.spawn(...args),
	})
);
vi.mock('../../../shared/maestro-lib/control/termination', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/maestro-lib/control/termination')>()),
	stopProcess: () => ({ stage: () => undefined, dispose: () => {} }),
}));
vi.mock('../../../shared/maestro-lib/control/ssh-remote-signal', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('../../../shared/maestro-lib/control/ssh-remote-signal')
	>()),
	reapRemoteAgent: mocks.reap,
}));
vi.mock('../../../shared/maestro-lib/launch/ssh-path', () => ({
	resolveSshPath: async () => 'ssh',
}));
vi.mock('../../../main/ssh-reachability', () => ({ noteSshExit: mocks.noteSshExit }));

const REMOTE = {
	id: 'r1',
	name: 'Big Box',
	host: 'box.example',
	port: 22,
	username: 'me',
	privateKeyPath: '',
	enabled: true,
};

function remoteAgent(): FakeAcpAgent {
	const agent = new FakeAcpAgent(false);
	agent.remote = { home: '/home/me', cwd: '/home/me/project' };
	return agent;
}

function desktop(warm: boolean, ...agents: FakeAcpAgent[]) {
	for (const agent of agents) mocks.spawn.mockReturnValueOnce(agent);
	const processes = new Map<string, ManagedProcess>();
	const emitter = new EventEmitter();
	const buffers = new DataBufferManager(processes, emitter);
	const fallback = vi.fn(() => ({ pid: 999, success: true }));
	const spawner = new AcpServerSpawner(processes, emitter, buffers, fallback, {});
	const exits: number[] = [];
	const errors: AgentError[] = [];
	const notices: string[] = [];
	emitter.on('exit', (_id, code: number) => exits.push(code));
	emitter.on('agent-error', (_id, error: AgentError) => errors.push(error));
	emitter.on('stderr', (_id, text: string) => notices.push(text));

	async function start(overrides: Partial<ProcessConfig> = {}) {
		const planned = await planAcpSshLaunch(
			{ command: 'gemini', args: ['--acp'], cwd: '~/project', envVars: { TOKEN: 'hush' } },
			{ enabled: true, remoteId: 'r1' },
			{ getSshRemotes: () => [REMOTE] }
		);
		if (!planned.ok) throw new Error(planned.error);
		spawner.spawn({
			sessionId: 'agent-1-ai-tab-1',
			tabId: 'tab-1',
			toolType: 'acp',
			cwd: '/local/home',
			command: planned.launch.command,
			args: [],
			nativeAcpArgs: planned.launch.args,
			acpSsh: planned.launch,
			acpPresetId: 'gemini-cli',
			harnessControlMode: 'native',
			permissionMode: 'full',
			persistentNativeProcess: warm,
			prompt: 'hello',
			...overrides,
		});
	}
	const ended = (count = 1) =>
		vi.waitFor(() => expect(exits).toHaveLength(count), { interval: 5, timeout: 3_000 });
	return { start, ended, exits, errors, notices, processes, fallback };
}

const paramsOf = (agent: FakeAcpAgent, method: string) =>
	agent.sentCalls().find((call) => call.method === method)?.params;

beforeEach(() => vi.clearAllMocks());
afterEach(() => warmAcpSessionManager.closeAll());

describe.each([
	['a turn of its own', false],
	['a chat tab', true],
])('an acp agent on an SSH remote, in %s', (_label, warm) => {
	it('sends the environment first, and opens the session in the directory of the remote', async () => {
		const agent = remoteAgent();
		agent.additionalDirectories = true;
		const d = desktop(warm, agent);
		await d.start({
			sessionAdditionalDirectories: [{ path: '~/shared', read: true, write: true }],
		});
		await d.ended();

		expect(d.exits).toEqual([0]);
		expect(agent.prelude).toContain("TOKEN='hush'");
		expect(JSON.stringify(mocks.spawn.mock.calls)).not.toContain('hush');
		expect(paramsOf(agent, 'session/new')).toMatchObject({
			cwd: '/home/me/project',
			additionalDirectories: ['/home/me/shared'],
			mcpServers: [],
		});
	});

	it('names the MCP servers of this computer that the agent does not get', async () => {
		const agent = remoteAgent();
		const d = desktop(warm, agent);
		await d.start({
			openAcpMcpServers: async () => ({
				servers: [],
				unreachable: ['maestro-coworking'],
				dispose: () => {},
			}),
		});
		await d.ended();
		expect(d.notices.join('')).toContain('that run on this computer ("maestro-coworking")');
	});

	it('refuses an image path of this computer by name', async () => {
		const agent = remoteAgent();
		const d = desktop(warm, agent);
		await d.start({ images: ['/Users/me/shot.png'] });
		await d.ended();
		expect(d.errors[0].message).toContain('cannot open an image path of this computer');
		expect(paramsOf(agent, 'session/prompt')).toBeUndefined();
	});

	it('ends with the exit code of ssh when the host cannot be reached, and leaves it alone', async () => {
		const agent = remoteAgent();
		agent.remote = undefined;
		agent.ignores = ['initialize'];
		// It never takes the environment line, so this must not reach the fake as a message.
		agent.stdin.write = () => true;
		const d = desktop(warm, agent);
		await d.start();
		await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled(), { interval: 5 });
		agent.stderr.write('ssh: connect to host box.example port 22: Connection refused\n');
		agent.exit(255);
		await d.ended();

		// `ExitHandler` reads 255 as a remote that may be down. Any other code says it answered.
		expect(d.exits).toEqual([255]);
		expect(d.errors).toEqual([
			expect.objectContaining({
				type: 'network_error',
				sshRemoteId: 'r1',
				message: expect.stringContaining('Unable to connect to "Big Box"'),
			}),
		]);
		expect(mocks.reap).not.toHaveBeenCalled();
		expect(d.fallback).not.toHaveBeenCalled();
	});

	it('stops the agent on its remote when the connection is lost during a turn', async () => {
		const agent = remoteAgent();
		agent.ignores = ['session/prompt'];
		const d = desktop(warm, agent);
		await d.start();
		await vi.waitFor(() => expect(paramsOf(agent, 'session/prompt')).toBeDefined(), {
			interval: 5,
		});
		agent.exit(255);
		await d.ended();

		expect(d.exits).toEqual([255]);
		expect(d.errors[0]).toMatchObject({
			type: 'network_error',
			message: expect.stringContaining('its work can be incomplete'),
		});
		expect(mocks.reap).toHaveBeenCalled();
	});
});

describe('the warm process of a remote acp agent', () => {
	it('serves the next message too, though each message has a launch of its own', async () => {
		const agent = remoteAgent();
		const d = desktop(true, agent);
		await d.start();
		await d.ended();
		await d.start({ agentSessionId: 'acp-session' });
		await d.ended(2);
		expect(mocks.spawn).toHaveBeenCalledOnce();
		expect(agent.sentCalls().filter((call) => call.method === 'session/prompt')).toHaveLength(2);
	});

	it('is dropped when it loses the connection between turns, and the remote is checked', async () => {
		const agent = remoteAgent();
		const d = desktop(true, agent);
		await d.start();
		await d.ended();
		agent.exit(255);
		await vi.waitFor(() => expect(mocks.noteSshExit).toHaveBeenCalledWith('r1', 255), {
			interval: 5,
		});
		expect(mocks.reap).toHaveBeenCalled();
		expect(
			warmAcpSessionManager.getLeaseBySessionOrTab('agent-1-ai-tab-1', 'tab-1')
		).toBeUndefined();
	});
});
