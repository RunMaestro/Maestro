/** Which Codex logins are looked after, where Codex runs for each, and what is reported. */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	agents: [] as Array<Record<string, unknown>>,
	remotes: [] as Array<Record<string, unknown>>,
	targets: [] as Array<Record<string, unknown>>,
	exec: vi.fn(),
	query: vi.fn(),
	request: vi.fn(),
}));

vi.mock('../../../main/stores/getters', () => ({
	getLiveSessions: () => mocks.agents,
	getSshRemoteById: (id: string) => mocks.remotes.find((remote) => remote.id === id),
	getAgentConfigsStore: () => ({ get: () => ({}) }),
	getSettingsStore: () => ({ get: () => ({}) }),
}));
vi.mock('../../../main/agents/provider-account-dirs', () => ({
	readAgentLevelEnvVars: () => ({}),
	resolveLiveAgentAccountDir: (agent: { customEnvVars?: Record<string, string> }) =>
		agent.customEnvVars?.CODEX_HOME,
}));
vi.mock('../../../main/host-sign-in', () => ({ getSignInTargets: async () => mocks.targets }));
vi.mock('../../../main/utils/cliDetection', () => ({ resolveSshPath: async () => 'ssh' }));
vi.mock('../../../main/utils/ssh-command-builder', () => ({ execSshCommand: mocks.exec }));
vi.mock('../../../main/agents/codex-app-server-query', () => ({
	queryCodexAppServer: mocks.query,
}));

import { CodexKeepAlive } from '../../../main/agents/codex-keep-alive';

const DAY = 24 * 60 * 60 * 1000;
const notifyToast = vi.fn();
let root: string;

/** An account directory on this machine whose login was written `days` ago. */
function account(name: string, days: number): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir);
	fs.writeFileSync(path.join(dir, 'auth.json'), '{}');
	const at = new Date(Date.now() - days * DAY);
	fs.utimesSync(path.join(dir, 'auth.json'), at, at);
	return dir;
}

const agent = (id: string, dir: string | undefined, extra: Record<string, unknown> = {}) => ({
	id,
	name: id,
	toolType: 'codex',
	...(dir ? { customEnvVars: { CODEX_HOME: dir } } : {}),
	...extra,
});
const onHost = (remoteId: string) => ({ sessionSshRemoteConfig: { enabled: true, remoteId } });
const remote = (id: string, enabled = true) => ({
	id,
	name: id,
	host: `${id}.example`,
	port: 22,
	enabled,
});
const hostLogin = (index: number, ageDays: number, dir: string) =>
	`@@maestro-codex-login ${index} ${ageDays * 86400}\n${dir}\n${dir}/auth.json\n`;

function keepAlive(): CodexKeepAlive {
	return new CodexKeepAlive({
		agentDetector: { getAgent: async () => null },
		notifyToast,
	});
}

/** The `refreshToken` each account was asked with. */
const asked = () => mocks.request.mock.calls.map(([, params]) => params.refreshToken);

beforeEach(() => {
	vi.clearAllMocks();
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-keep-alive-')));
	mocks.agents = [];
	mocks.remotes = [remote('box'), remote('off', false)];
	mocks.targets = [];
	mocks.exec.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
	mocks.request.mockResolvedValue({ account: { type: 'chatgpt' } });
	mocks.query.mockImplementation((_options, ask) => ask({ request: mocks.request }));
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe('logins on this computer', () => {
	it('renews a login a week old and only checks a newer one', async () => {
		mocks.agents = [agent('old', account('a', 8)), agent('new', account('b', 2))];
		await keepAlive().check();
		expect(asked()).toEqual([true, false]);
	});

	it('leaves out an agent that is switched off, but not another that shares its login', async () => {
		const shared = account('a', 8);
		mocks.agents = [
			agent('off', shared, { codexKeepAlive: false }),
			agent('off-alone', account('b', 8), { codexKeepAlive: false }),
			agent('on', shared),
		];
		await keepAlive().check();
		expect(mocks.query).toHaveBeenCalledTimes(1);
	});

	it.skipIf(process.platform === 'win32')(
		'asks once for two directories linked to one login',
		async () => {
			const first = account('a', 8);
			const second = path.join(root, 'b');
			fs.mkdirSync(second);
			fs.symlinkSync(path.join(first, 'auth.json'), path.join(second, 'auth.json'));
			mocks.agents = [agent('one', first), agent('two', second)];
			await keepAlive().check();
			expect(mocks.query).toHaveBeenCalledTimes(1);
		}
	);

	it('starts nothing for an account that is signed out', async () => {
		mocks.agents = [agent('none', path.join(root, 'missing'))];
		await keepAlive().check();
		expect(mocks.query).not.toHaveBeenCalled();
	});
});

describe('logins on SSH hosts', () => {
	it('runs Codex on the host, with the account directory the host reported', async () => {
		mocks.agents = [agent('far', undefined, onHost('box'))];
		mocks.targets = [{ toolType: 'codex', account: '.codex-work', remoteId: 'box' }];
		mocks.exec.mockResolvedValue({
			exitCode: 0,
			stderr: '',
			stdout: hostLogin(0, 1, '/home/u/.codex') + hostLogin(1, 9, '/home/u/.codex-work'),
		});
		await keepAlive().check();
		expect(mocks.exec).toHaveBeenCalledTimes(1);
		expect(asked()).toEqual([false, true]);
		const envs = mocks.query.mock.calls.map(([options]) => options.remote.env);
		expect(envs).toEqual([{}, { CODEX_HOME: '/home/u/.codex-work' }]);
	});

	it('never uses this computer for an agent whose host is off or unknown', async () => {
		const dir = account('a', 8);
		mocks.agents = [agent('off', dir, onHost('off')), agent('gone', dir, onHost('gone'))];
		mocks.targets = [{ toolType: 'codex', account: '.codex', remoteId: 'off' }];
		await keepAlive().check();
		expect(mocks.exec).not.toHaveBeenCalled();
		expect(mocks.query).not.toHaveBeenCalled();
	});

	it('goes on with the other hosts when one does not answer', async () => {
		mocks.agents = [agent('far', undefined, onHost('box')), agent('near', account('a', 8))];
		mocks.exec.mockResolvedValue({ exitCode: 255, stdout: '', stderr: 'refused' });
		await keepAlive().check();
		expect(mocks.query).toHaveBeenCalledTimes(1);
		expect(notifyToast).not.toHaveBeenCalled();
	});
});

describe('what is reported', () => {
	const ended = new Error('account/read failed: refresh token was revoked. Please sign in again.');

	it('says once that a login ended, and again only after it worked in between', async () => {
		mocks.agents = [agent('Agent', account('a', 8))];
		const service = keepAlive();
		mocks.request.mockRejectedValue(ended);
		await service.check();
		await service.check();
		expect(notifyToast).toHaveBeenCalledTimes(1);
		expect(notifyToast.mock.calls[0][0]).toMatchObject({
			clickAction: { kind: 'jump-session', sessionId: 'Agent' },
		});
		mocks.request.mockResolvedValueOnce({ account: { type: 'chatgpt' } });
		await service.check();
		await service.check();
		expect(notifyToast).toHaveBeenCalledTimes(2);
	});

	it('does not call a login ended because OpenAI could not be reached', async () => {
		mocks.agents = [agent('Agent', account('a', 8))];
		mocks.request.mockRejectedValue(new Error('account/read: no response in 30000ms'));
		await keepAlive().check();
		expect(notifyToast).not.toHaveBeenCalled();
	});
});
