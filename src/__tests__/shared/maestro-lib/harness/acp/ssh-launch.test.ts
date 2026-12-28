import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AcpLaunchRecord } from '../../../../../shared/maestro-lib/harness/acp/failure';
import {
	planAcpSshLaunch,
	stopAcpRemote,
	type AcpSshSpec,
} from '../../../../../shared/maestro-lib/harness/acp/ssh-launch';
import type { TurnExit } from '../../../../../shared/maestro-lib/run/start-turn';

const reap = vi.hoisted(() => vi.fn());
vi.mock('../../../../../shared/maestro-lib/control/ssh-remote-signal', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('../../../../../shared/maestro-lib/control/ssh-remote-signal')
	>()),
	reapRemoteAgent: reap,
}));
vi.mock('../../../../../shared/maestro-lib/launch/ssh-path', () => ({
	resolveSshPath: async () => 'ssh',
}));

const REMOTE = {
	id: 'r1',
	name: 'Big Box',
	host: 'box.example',
	port: 22,
	username: 'me',
	privateKeyPath: '',
	enabled: true,
};
const plan = (more: Partial<AcpSshSpec> = {}, remote = REMOTE, remoteId = 'r1') =>
	planAcpSshLaunch(
		{ command: 'my-agent', args: ['--acp'], cwd: '~/project', envVars: { A: '1' }, ...more },
		{ enabled: true, remoteId },
		{ getSshRemotes: () => [remote] }
	);
async function launchOf(...args: Parameters<typeof plan>) {
	const planned = await plan(...args);
	if (!planned.ok) throw new Error(planned.error);
	return planned.launch;
}

describe('planAcpSshLaunch', () => {
	it('gives no launch, and so nothing to run here, when the remote is gone', async () => {
		await expect(plan({}, REMOTE, 'gone')).resolves.toEqual({
			ok: false,
			error: expect.stringContaining('"gone" could not be resolved'),
		});
		await expect(plan({ command: ' ' })).resolves.toEqual({
			ok: false,
			error: expect.stringContaining('has no command'),
		});
	});

	it('is the same launch until something changes that the agent was started with', async () => {
		const { identity } = await launchOf();
		// These are new for each message.
		expect((await launchOf({ querySource: 'auto' })).identity).toBe(identity);
		for (const change of [
			{ command: 'other' },
			{ args: [] },
			{ cwd: '/elsewhere' },
			{ envVars: { A: '2' } },
		]) {
			expect((await launchOf(change)).identity).not.toBe(identity);
		}
		expect((await launchOf({}, { ...REMOTE, host: 'new.example' })).identity).not.toBe(identity);
	});
});

describe('stopAcpRemote', () => {
	beforeEach(() => reap.mockClear());
	const exit = (exitCode: number) => ({ exitCode, signal: null }) as TurnExit;
	const started = { home: '/home/me', cwd: '/home/me/project' };

	it.each<[string, Partial<AcpLaunchRecord>, number]>([
		['runs', { remote: started }, 1],
		['lost its connection', { remote: started, exit: exit(255) }, 1],
		['ended by itself', { remote: started, exit: exit(1) }, 0],
		['was never reached', { exit: exit(255) }, 0],
	])('for an agent that %s', async (_label, fields, times) => {
		const ssh = await launchOf();
		stopAcpRemote(Object.assign(new AcpLaunchRecord(ssh), fields), 's1');
		expect(reap).toHaveBeenCalledTimes(times);
		if (times) {
			expect(reap.mock.calls[0][0]).toMatchObject({ pidFile: ssh.pidFile, sessionId: 's1' });
		}
	});

	it('does nothing for an agent on this computer', () => {
		stopAcpRemote(new AcpLaunchRecord(), 's1');
		expect(reap).not.toHaveBeenCalled();
	});
});
