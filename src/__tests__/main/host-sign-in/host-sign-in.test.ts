/**
 * The main-process half of Sign in Everywhere: which hosts are dialed, with how
 * many connections, and what an unreachable one reads as.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	userData: '',
	remotes: [] as Array<Record<string, unknown>>,
	accountDirs: vi.fn(),
	exec: vi.fn(),
	execLocal: vi.fn(),
}));

vi.mock('../../../main/stores/getters', () => ({
	getSettingsStore: () => ({ get: () => mocks.remotes }),
}));
vi.mock('../../../main/utils/app-user-data', () => ({
	getAppUserDataDir: () => mocks.userData,
}));
vi.mock('../../../main/utils/cliDetection', () => ({ resolveSshPath: async () => 'ssh' }));
vi.mock('../../../main/utils/ssh-command-builder', () => ({ execSshCommand: mocks.exec }));
vi.mock('../../../main/utils/execFile', () => ({ execFileNoThrow: mocks.execLocal }));
vi.mock('../../../main/agents/provider-account-dirs', () => ({
	getProviderAccountDirs: mocks.accountDirs,
}));
vi.mock('../../../main/agents/claude-account-identity', () => ({
	readClaudeAccountIdentity: async () => ({ email: 'a@example.com' }),
}));
vi.mock('../../../main/agents/codex-auth', () => ({ readCodexAuth: async () => ({}) }));

/** Loaded fresh for each test: the store keeps its file in memory. */
type Service = typeof import('../../../main/host-sign-in');
let checkHostSignIns: Service['checkHostSignIns'];
let findHostSignIns: Service['findHostSignIns'];
let getSignInOverview: Service['getSignInOverview'];
let setSignInTarget: Service['setSignInTarget'];

import type { SignInTarget } from '../../../shared/hostSignIn';

const remote = (id: string, enabled = true) => ({
	id,
	name: id,
	host: `${id}.example`,
	port: 22,
	username: 'u',
	privateKeyPath: '',
	enabled,
});
const target = (remoteId: string, account = '.claude'): SignInTarget => ({
	toolType: 'claude-code',
	account,
	remoteId,
});

beforeEach(async () => {
	vi.resetModules();
	({ checkHostSignIns, findHostSignIns, getSignInOverview, setSignInTarget } =
		await import('../../../main/host-sign-in'));
	vi.clearAllMocks();
	mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-host-sign-in-'));
	mocks.remotes = [remote('one'), remote('two'), remote('off', false)];
	const home = path.join(mocks.userData, 'home');
	vi.spyOn(os, 'homedir').mockReturnValue(home);
	mocks.accountDirs.mockImplementation(async (toolType: string) =>
		toolType === 'claude-code'
			? [
					path.join(home, '.claude'),
					path.join(home, '.claude-work'),
					path.resolve('/srv/.claude-x'),
				]
			: []
	);
	mocks.exec.mockResolvedValue({ exitCode: 0, stderr: '', stdout: '@@maestro-sign-in end' });
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(mocks.userData, { recursive: true, force: true });
});

describe('getSignInOverview', () => {
	it('offers enabled hosts and home-folder accounts, with nothing turned on', async () => {
		const overview = await getSignInOverview();
		expect(overview.hosts.map((host) => host.remoteId)).toEqual(['one', 'two']);
		expect(overview.accounts.map((account) => account.account)).toEqual([
			'.claude',
			'.claude-work',
		]);
		expect(overview.targets).toEqual([]);
		expect(mocks.accountDirs).toHaveBeenCalledWith('claude-code', { separateSharedPools: true });
	});
});

describe('Antigravity, which keeps one account per computer', () => {
	it('is offered when it has run here, as whoever its CLI names', async () => {
		fs.mkdirSync(path.join(os.homedir(), '.gemini', 'antigravity-cli'), { recursive: true });
		mocks.execLocal.mockResolvedValue({
			exitCode: 0,
			stdout: 'Signed in as g@example.com (Google OAuth).',
			stderr: '',
		});
		expect((await getSignInOverview()).accounts).toContainEqual({
			toolType: 'antigravity',
			account: '.gemini',
			email: 'g@example.com',
		});
	});

	it('is not offered for a home folder that only the Gemini CLI used', async () => {
		fs.mkdirSync(path.join(os.homedir(), '.gemini'), { recursive: true });
		const { accounts } = await getSignInOverview();
		expect(accounts.map((account) => account.toolType)).not.toContain('antigravity');
		expect(mocks.execLocal).not.toHaveBeenCalled();
	});
});

describe('checkHostSignIns', () => {
	it('dials nothing until a pair is turned on, even when asked for one', async () => {
		expect((await checkHostSignIns()).statuses).toEqual([]);
		expect((await checkHostSignIns([target('one')])).statuses).toEqual([]);
		expect(mocks.exec).not.toHaveBeenCalled();
	});

	it('uses one connection for all accounts of a host', async () => {
		await setSignInTarget(target('one'), true);
		await setSignInTarget(target('one', '.claude-work'), true);
		mocks.exec.mockResolvedValue({
			exitCode: 0,
			stderr: '',
			stdout:
				'@@maestro-sign-in 0 not-set-up /c\n@@maestro-sign-in 1 ran-0 /c\n{"loggedIn":true,"email":"b@example.com"}\n@@maestro-sign-in end',
		});
		const { statuses } = await checkHostSignIns();
		expect(mocks.exec).toHaveBeenCalledTimes(1);
		expect(statuses.map((status) => status.state)).toEqual(['not-set-up', 'other-account']);
	});

	it('reports a host that did not answer without failing the others', async () => {
		await setSignInTarget(target('one'), true);
		await setSignInTarget(target('two'), true);
		mocks.exec.mockImplementation(async (host: { id: string }) =>
			host.id === 'one'
				? { exitCode: 255, stderr: 'Connection refused', stdout: '' }
				: {
						exitCode: 0,
						stderr: '',
						stdout: '@@maestro-sign-in 0 not-installed\n@@maestro-sign-in end',
					}
		);
		const { statuses } = await checkHostSignIns();
		expect(statuses.map((status) => [status.remoteId, status.state])).toEqual([
			['one', 'unreachable'],
			['two', 'not-installed'],
		]);
	});
});

describe('findHostSignIns', () => {
	const answer = (stdout: string) => ({ exitCode: 0, stderr: '', stdout });
	const scriptOf = (call: unknown[]) => (call[1] as { args: string[] }).args.join(' ');

	it('turns on every account set up on a host, signed in or not', async () => {
		mocks.exec.mockImplementation(async (host: { id: string }, spawn: { args: string[] }) => {
			if (host.id === 'two') return { exitCode: 255, stderr: 'Connection refused', stdout: '' };
			return spawn.args.join(' ').includes('@@maestro-account')
				? answer('@@maestro-account .claude\n@@maestro-account .claude-work\n@@maestro-account end')
				: answer(
						'@@maestro-sign-in 0 ran-0 /c\n{"loggedIn":true}\n@@maestro-sign-in 1 ran-1 /c\n{"loggedIn":false}\n@@maestro-sign-in end'
					);
		});
		const search = await findHostSignIns();
		expect(search.targets).toEqual([target('one'), target('one', '.claude-work')]);
		expect(search.statuses.map((status) => status.state)).toEqual(['signed-in', 'signed-out']);
		expect(search.unanswered).toEqual([
			{ remoteId: 'two', problem: expect.stringContaining('Connection refused') },
		]);
	});

	it('never names an account to a host that does not have it', async () => {
		mocks.exec.mockResolvedValue(answer('@@maestro-account .claude\n@@maestro-account end'));
		await findHostSignIns();
		expect(mocks.exec).toHaveBeenCalledTimes(4);
		for (const call of mocks.exec.mock.calls) expect(scriptOf(call)).not.toContain('.claude-work');
	});

	it('asks about a pair that is on even when its folder is gone, and turns nothing off', async () => {
		await setSignInTarget(target('one', '.claude-work'), true);
		mocks.exec.mockImplementation(async (_host: unknown, spawn: { args: string[] }) =>
			spawn.args.join(' ').includes('@@maestro-account')
				? answer('@@maestro-account end')
				: answer('@@maestro-sign-in 0 not-set-up /c\n@@maestro-sign-in end')
		);
		const search = await findHostSignIns();
		expect(search.targets).toEqual([target('one', '.claude-work')]);
		expect(search.statuses.map((status) => status.state)).toEqual(['not-set-up']);
	});

	/** Every host has `.claude`, signed in. */
	const signedIn = (args: string[]) =>
		args.join(' ').includes('@@maestro-account')
			? answer('@@maestro-account .claude\n@@maestro-account end')
			: answer('@@maestro-sign-in 0 ran-0 /c\n{"loggedIn":true}\n@@maestro-sign-in end');

	it('leaves a pair the user turned off alone, until it is turned on again', async () => {
		mocks.exec.mockImplementation(async (_host: unknown, spawn: { args: string[] }) =>
			signedIn(spawn.args)
		);
		await findHostSignIns();
		await setSignInTarget(target('one'), false);
		expect((await findHostSignIns()).targets).toEqual([target('two')]);
		expect((await setSignInTarget(target('one'), true)).targets).toContainEqual(target('one'));
	});

	it('reports each host as it answers, and dials once for two callers', async () => {
		let releaseTwo = () => {};
		const two = new Promise<void>((resolve) => (releaseTwo = resolve));
		mocks.exec.mockImplementation(async (host: { id: string }, spawn: { args: string[] }) => {
			if (host.id === 'two') await two;
			return signedIn(spawn.args);
		});
		const first: string[] = [];
		const second: string[] = [];
		const search = findHostSignIns((heard) => first.push(heard.remoteId));
		await vi.waitFor(() => expect(first).toEqual(['one']), { interval: 5 });
		const joined = findHostSignIns((heard) => second.push(heard.remoteId));
		expect(second).toEqual(['one']);
		releaseTwo();
		await Promise.all([search, joined]);
		expect(first).toEqual(['one', 'two']);
		expect(second).toEqual(['one', 'two']);
		expect(mocks.exec).toHaveBeenCalledTimes(4);
	});
});

describe('setSignInTarget', () => {
	it('refuses a host that is off and an account this computer does not have', async () => {
		await expect(setSignInTarget(target('off'), true)).rejects.toThrow(/SSH remote/);
		await expect(setSignInTarget(target('one', '.claude-gone'), true)).rejects.toThrow(
			/\.claude-gone/
		);
	});

	it('turns a pair off again', async () => {
		await setSignInTarget(target('one'), true);
		expect((await setSignInTarget(target('one'), false)).targets).toEqual([]);
	});
});
