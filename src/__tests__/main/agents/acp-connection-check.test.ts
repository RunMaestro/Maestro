import fs from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getAcpCapabilityRecord } from '../../../main/agents/acp-capabilities';
import { checkAcpConnection } from '../../../main/agents/acp-connection-check';
import { capabilitySnapshots } from '../../../main/agents/capability-snapshot';
import type { AcpConnectionRequest } from '../../../shared/acp/connection-check';
import { FakeAcpAgent } from '../../fixtures/fake-acp-agent';

const mockSpawn = vi.fn();
vi.mock('child_process', async (importOriginal) =>
	(await import('../../helpers/mockChildProcess')).createPartialChildProcessMock(importOriginal, {
		spawn: (...args: unknown[]) => mockSpawn(...args),
	})
);
const mockStopProcess = vi.fn(() => ({ stage: () => undefined, dispose: () => {} }));
vi.mock('../../../shared/maestro-lib/control/termination', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/maestro-lib/control/termination')>()),
	stopProcess: (...args: unknown[]) => mockStopProcess(...(args as [])),
}));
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
vi.mock('../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
	captureMessage: vi.fn(),
}));

const stored = vi.hoisted(() => ({ settings: {} as Record<string, unknown> }));
vi.mock('../../../main/stores', () => ({
	getSettingsStore: () => ({
		get: (key: string, fallback?: unknown) => stored.settings[key] ?? fallback,
	}),
	getAgentConfigsStore: () => ({ get: () => ({}) }),
}));

const SETTLE_MS = 40;
const REQUEST: AcpConnectionRequest = { customPath: '/opt/my-agent', customArgs: 'acp' };
const ON_REMOTE = { ...REQUEST, sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } };
const MODEL_OPTION = (count: number) => ({
	id: 'model',
	name: 'Model',
	category: 'model',
	type: 'select',
	currentValue: 'm0',
	options: Array.from({ length: count }, (_, index) => ({ value: `m${index}`, name: `M${index}` })),
});

function starts(agent: FakeAcpAgent): FakeAcpAgent {
	mockSpawn.mockReturnValueOnce(agent);
	return agent;
}
const check = (request: AcpConnectionRequest = REQUEST) => checkAcpConnection(request, SETTLE_MS);
const methodsOf = (agent: FakeAcpAgent) => agent.sentCalls().map(({ method }) => method);

beforeEach(() => {
	mockSpawn.mockReset();
	mockStopProcess.mockClear();
	mockReap.mockClear();
	mockNoteSshExit.mockClear();
	capabilitySnapshots.__resetForTests();
	stored.settings = {
		encoreFeatures: { acpAgents: true },
		sshRemotes: [
			{
				id: 'r1',
				name: 'Big Box',
				host: 'box.example',
				port: 22,
				username: 'me',
				privateKeyPath: '',
				enabled: true,
			},
		],
	};
});

describe('checkAcpConnection', () => {
	it('tells what the agent can do, also what its session shows a moment later', async () => {
		const agent = starts(new FakeAcpAgent());
		agent.authMethods = [{ id: 'a', name: 'Browser login' }];
		agent.sessionFields = { configOptions: [MODEL_OPTION(1)] };
		agent.lateConfigOptions = [MODEL_OPTION(3)];
		agent.openingUpdates = [
			{
				sessionUpdate: 'available_commands_update',
				availableCommands: [{ name: 'init', description: '' }],
			},
		];

		await expect(check()).resolves.toEqual({
			ok: true,
			handshake: {
				name: 'fixture-acp',
				version: '1.0.0',
				protocolVersion: 1,
				authMethods: ['Browser login'],
			},
			capabilities: {
				supported: [
					'supportsResume',
					'supportsImageInput',
					'supportsModelSelection',
					'supportsSlashCommands',
				],
				unsupported: [
					'supportsSessionStorage',
					'supportsReadOnlyMode',
					'supportsAdditionalDirectories',
				],
				unknown: ['supportsUsageStats', 'supportsCostTracking'],
			},
			modelCount: 3,
			modeCount: 0,
		});
	});

	it('opens one session in an empty directory, sends no prompt, and leaves nothing', async () => {
		const agent = new FakeAcpAgent();
		const files: string[][] = [];
		mockSpawn.mockImplementation((_command, _args, { cwd }) => {
			files.push(fs.readdirSync(cwd));
			fs.writeFileSync(path.join(cwd, 'left-behind'), '');
			return agent;
		});
		await check();

		expect(methodsOf(agent)).toEqual(['initialize', 'session/new']);
		const { cwd } = mockSpawn.mock.calls[0][2];
		expect(files).toEqual([[]]);
		expect(agent.sentCalls()[1].params).toEqual({ cwd, mcpServers: [] });
		expect(mockStopProcess).toHaveBeenCalled();
		await vi.waitFor(() => expect(fs.existsSync(cwd)).toBe(false), { interval: 5 });
	});

	it('saves what it learned under the settings it tested', async () => {
		starts(new FakeAcpAgent()).sessionFields = { configOptions: [MODEL_OPTION(2)] };
		await check();
		expect(getAcpCapabilityRecord(REQUEST)).toMatchObject({
			negotiated: { supportsImageInput: true, supportsModelSelection: true },
			observed: { models: ['m0', 'm1'] },
		});
		expect(getAcpCapabilityRecord({ ...REQUEST, customArgs: 'other' })).toBeUndefined();
	});

	it('names the agent that answered when it refuses a session, and saves nothing', async () => {
		const agent = starts(new FakeAcpAgent());
		agent.authMethods = [{ id: 'a', name: 'Browser login' }];
		agent.sessionError = { code: -32000, message: 'Authentication required' };
		const result = await check();
		expect(result).toMatchObject({
			ok: false,
			error: {
				type: 'auth_expired',
				message: expect.stringMatching(/Browser login.*Then test the connection again\.$/),
			},
			handshake: { name: 'fixture-acp' },
		});
		expect(getAcpCapabilityRecord(REQUEST)).toBeUndefined();
	});

	it('fails for an agent that stops right after it opened the session', async () => {
		const agent = starts(new FakeAcpAgent());
		agent.lateConfigOptions = [];
		setTimeout(() => agent.exit(5), SETTLE_MS / 2);
		await expect(checkAcpConnection(REQUEST, 5_000)).resolves.toMatchObject({
			ok: false,
			error: { message: expect.stringContaining('(exit code 5)') },
		});
	});

	it('names another protocol version', async () => {
		starts(new FakeAcpAgent()).protocolVersion = 9;
		await expect(check()).resolves.toMatchObject({
			ok: false,
			error: { message: expect.stringContaining('version 9') },
			handshake: { protocolVersion: 9 },
		});
	});

	it.each<[string, () => AcpConnectionRequest, string]>([
		['a command', () => ({ ...REQUEST, customPath: ' ' }), 'has no command'],
		[
			'a known remote',
			() => ({ ...REQUEST, sessionSshRemoteConfig: { enabled: true, remoteId: 'gone' } }),
			'could not be resolved',
		],
		[
			'the feature',
			() => {
				stored.settings.encoreFeatures = { acpAgents: false };
				return REQUEST;
			},
			'ACP',
		],
	])('starts nothing without %s', async (_label, request, words) => {
		await expect(check(request())).resolves.toEqual({
			ok: false,
			error: { type: 'not_configured', message: expect.stringContaining(words) },
		});
		expect(mockSpawn).not.toHaveBeenCalled();
	});

	describe('on an SSH remote', () => {
		it('runs there, in a directory the remote makes, and saves it for that remote', async () => {
			const agent = starts(new FakeAcpAgent());
			agent.remote = { home: '/home/me', cwd: '/tmp/maestro-agent-abc123' };
			await expect(check(ON_REMOTE)).resolves.toMatchObject({ ok: true });

			const [command, args] = mockSpawn.mock.calls[0];
			expect(command).toBe('ssh');
			expect(args.at(-1)).toContain('mktemp -d');
			expect(agent.sentCalls()[1].params).toMatchObject({ cwd: '/tmp/maestro-agent-abc123' });
			expect(getAcpCapabilityRecord(REQUEST, 'r1')).toBeDefined();
			expect(getAcpCapabilityRecord(REQUEST)).toBeUndefined();
		});

		it('says that the remote cannot be reached, and reports it', async () => {
			const agent = starts(new FakeAcpAgent());
			setImmediate(() => agent.exit(255));
			await expect(check(ON_REMOTE)).resolves.toMatchObject({
				ok: false,
				error: { type: 'network_error', message: expect.stringContaining('Big Box') },
			});
			expect(mockNoteSshExit).toHaveBeenCalledWith('r1', 255);
		});
	});
});
