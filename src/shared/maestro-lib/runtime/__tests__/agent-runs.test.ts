/** A verify command another machine asks for runs through this host's own runner. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoalVerifyResult } from '../../../goalDriven/types';
import { resolveMaestroPaths } from '../../paths/resolve';
import { createRuntimeAgentRuns, type RuntimeAgentRunsOptions } from '../agent-runs';

const FAILED: GoalVerifyResult = {
	command: 'npm test',
	status: 'failed',
	exitCode: 2,
	durationMs: 5,
	output: '1 failed',
	fingerprint: 'f',
};

describe('a goal verify ask', () => {
	let dir: string;
	const runGoalVerify = vi.fn();
	const registerShell = vi.fn();

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runs-'));
		runGoalVerify.mockReset().mockResolvedValue(FAILED);
		registerShell.mockReset();
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	const ask = (host: RuntimeAgentRunsOptions['host'] = { runGoalVerify }) => {
		const paths = resolveMaestroPaths({ env: { MAESTRO_USER_DATA: dir } });
		fs.writeFileSync(paths.settingsFile, JSON.stringify({ shellEnvVars: { TOKEN: 'saved' } }));
		fs.writeFileSync(
			paths.agentConfigsFile,
			JSON.stringify({ configs: { codex: { customEnvVars: { P: 'provider' } } } })
		);
		const agent = { id: 'a', name: 'Ann', toolType: 'codex', cwd: dir, customEnvVars: { A: '1' } };
		const runs = createRuntimeAgentRuns({
			paths,
			host,
			registry: { registerShell },
			repository: { getAgent: () => agent },
		} as unknown as RuntimeAgentRunsOptions);
		return runs.ask({
			runKey: 'k',
			agentId: 'a',
			prompt: 'npm test',
			permissionMode: 'full',
			// What the asker believes about the agent does not count.
			shell: { cwd: '/elsewhere', env: { A: 'asker' }, goalVerify: true },
		});
	};

	it("runs in the agent's directory with the environment saved on this host", async () => {
		expect(await ask()).toMatchObject({
			ok: true,
			value: { shell: { exitCode: 2, stdout: '1 failed', stderr: '' } },
		});
		expect(runGoalVerify.mock.calls[0][0]).toMatchObject({
			command: 'npm test',
			cwd: dir,
			customEnvVars: { A: '1' },
			providerEnvVars: { P: 'provider' },
			globalShellEnvVars: { TOKEN: 'saved' },
		});
	});

	it('says so when the check timed out, could not start, or was stopped', async () => {
		runGoalVerify.mockResolvedValue({ ...FAILED, status: 'timeout', exitCode: null });
		expect(await ask()).toMatchObject({ ok: true, value: { shell: { timedOut: true } } });
		runGoalVerify.mockResolvedValue({ ...FAILED, status: 'spawn-error', error: 'No such folder' });
		expect(await ask()).toMatchObject({ ok: false, error: { message: 'No such folder' } });
		runGoalVerify.mockResolvedValue(null);
		expect(await ask()).toMatchObject({ ok: false, error: { code: 'rejected' } });
	});

	it('ends when the agent is removed', async () => {
		runGoalVerify.mockImplementation(
			(_request, signal: AbortSignal) =>
				new Promise((resolve) => signal.addEventListener('abort', () => resolve(null)))
		);
		const running = ask();
		await vi.waitFor(() => expect(registerShell).toHaveBeenCalled(), { interval: 5 });
		const [agentId, handle] = registerShell.mock.calls[0];
		expect(agentId).toBe('a');
		handle.terminate();
		expect(await running).toMatchObject({ ok: false, error: { code: 'rejected' } });
	});

	it('is refused by a host with no runner, never run as a plain shell command', async () => {
		expect(await ask({})).toMatchObject({ ok: false, error: { code: 'unsupported' } });
	});
});
