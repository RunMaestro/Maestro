/**
 * What a Cue run of an `acp` agent hands to the runner of its background turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCueAcpTurn } from '../../../main/cue/cue-acp-turn';
import { executeCuePrompt, type CueExecutionConfig } from '../../../main/cue/cue-executor';

const onLog = vi.fn();
const config = (more: Partial<CueExecutionConfig> = {}) =>
	({
		runId: 'run-1',
		session: { id: 'agent-1', name: 'My ACP', toolType: 'acp', cwd: '/project' },
		subscription: { name: 'sub', event: 'time.heartbeat', enabled: true, prompt: 'Do it' },
		event: {
			id: 'event-1',
			type: 'time.heartbeat',
			timestamp: '2026-01-01T00:00:00.000Z',
			triggerName: 'sub',
			payload: {},
		},
		promptPath: 'Do it',
		toolType: 'acp',
		projectRoot: '/project',
		templateContext: {
			session: { id: 'agent-1', name: 'My ACP', toolType: 'acp', cwd: '/project' },
		},
		timeoutMs: 5_000,
		customPath: '/bin/agent',
		customArgs: '--acp --flag',
		permissionMode: 'readonly',
		getEncoreFeatures: () => ({ acpAgents: true }),
		onLog,
		...more,
	}) as unknown as CueExecutionConfig;

const runOf = async (more: Partial<CueExecutionConfig> = {}) => {
	const built = await buildCueAcpTurn(config(more), 'Do it');
	if (!built.ok) throw new Error(built.message);
	return built.run;
};

beforeEach(() => onLog.mockClear());
afterEach(() => vi.unstubAllEnvs());

describe('buildCueAcpTurn', () => {
	it('keeps the launch, the mode and the limits of the run', async () => {
		const signal = new AbortController().signal;
		expect(await runOf({ customModel: 'fast', customEffort: 'high', signal })).toMatchObject({
			sessionId: 'cue-run-run-1',
			cwd: '/project',
			prompt: 'Do it',
			ownerAgentId: 'agent-1',
			command: '/bin/agent',
			args: ['--acp', '--flag'],
			modelId: 'fast',
			effort: 'high',
			permissionMode: 'readonly',
			audience: 'background',
			isCueRun: true,
			timeoutMs: 5_000,
			signal,
		});
	});

	it('puts the system prompt before the prompt, because ACP has no field for it', async () => {
		const { prompt } = await runOf({ appendSystemPrompt: 'You are in Maestro.' });
		expect(prompt).toMatch(/You are in Maestro\.[\s\S]*Do it$/);
	});

	it('passes declared secrets, drops blocked variables and names a missing secret', async () => {
		vi.stubEnv('CUE_ACP_TEST_SECRET', 'value');
		const run = await runOf({
			requiredSecrets: ['CUE_ACP_TEST_SECRET', 'CUE_ACP_TEST_MISSING'],
			customEnvVars: { OWN: 'mine', LD_PRELOAD: '/evil.so' },
		});
		expect(run.customEnvVars).toEqual({ CUE_ACP_TEST_SECRET: 'value', OWN: 'mine' });
		expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('CUE_ACP_TEST_MISSING'));
	});

	it('keeps the secrets of this computer from a remote, and names them', async () => {
		vi.stubEnv('CUE_ACP_TEST_SECRET', 'value');
		const sshRemoteConfig = { enabled: true, remoteId: 'r1' };
		const additionalDirectories = [{ path: '/only/on/the/remote', read: true, write: true }];
		const { session } = config();
		const run = await runOf({
			sshRemoteConfig,
			requiredSecrets: ['CUE_ACP_TEST_SECRET'],
			customEnvVars: { OWN: 'mine' },
			session: { ...session, additionalDirectories },
		});
		expect(run).toMatchObject({ sshRemoteConfig, additionalDirectories });
		expect(run.customEnvVars).toEqual({ OWN: 'mine' });
		expect(onLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('not sent to the SSH remote: CUE_ACP_TEST_SECRET')
		);
	});

	it('refuses a run while the feature is off', async () => {
		await expect(
			buildCueAcpTurn(config({ getEncoreFeatures: () => ({}) }), 'Do it')
		).resolves.toEqual({ ok: false, message: expect.stringContaining('turned off') });
	});
});

describe('executeCuePrompt with an acp agent', () => {
	it('returns what the runner answers, and reports the transcript', async () => {
		const runAcpTurn = vi.fn(async () => ({
			status: 'completed' as const,
			answer: 'Done.',
			agentSessionId: 'acp-1',
		}));
		const onRunTranscript = vi.fn();
		await expect(executeCuePrompt(config({ runAcpTurn, onRunTranscript }))).resolves.toMatchObject({
			status: 'completed',
			executionStarted: true,
			stdout: 'Done.',
			exitCode: 0,
			providerSessionId: 'acp-1',
		});
		expect(onRunTranscript).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ rawStdout: 'Done.', providerSessionId: 'acp-1' })
		);
	});

	it('fails a run whose turn failed, with its reason', async () => {
		const runAcpTurn = async () => ({
			status: 'failed' as const,
			error: 'The answer is incomplete.',
			started: true,
		});
		await expect(executeCuePrompt(config({ runAcpTurn }))).resolves.toMatchObject({
			status: 'failed',
			executionStarted: true,
			stderr: 'The answer is incomplete.',
			exitCode: null,
		});
	});

	it('refuses in an engine that cannot run ACP turns, and starts nothing', async () => {
		await expect(executeCuePrompt(config())).resolves.toMatchObject({
			status: 'failed',
			executionStarted: false,
			stderr: expect.stringContaining('native protocol'),
		});
	});
});
