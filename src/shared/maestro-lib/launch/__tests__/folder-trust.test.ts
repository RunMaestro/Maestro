import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	applyFolderTrustFile,
	buildRemoteFolderTrustLine,
	ensureFolderTrust,
	folderTrustEnv,
	folderTrustExtraDirs,
	folderTrustStoreFor,
	resetFolderTrustCacheForTests,
} from '../folder-trust';

// The unit-test setup (src/__tests__/setup-folder-trust.ts) stubs
// ensureFolderTrust for every other suite, since it would write the
// developer's real trust files. This suite tests the real one, in a temp home.
vi.unmock('../folder-trust');

const isWindows = process.platform === 'win32';

let root: string;
let cwd: string;

beforeEach(() => {
	// The native form, as the code under test resolves it. On a Windows runner the
	// temp folder is an 8.3 short path (`RUNNER~1`) that only the native call
	// expands, and a folder is trusted under both spellings when they differ.
	root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-folder-trust-')));
	cwd = path.join(root, 'project');
	fs.mkdirSync(cwd);
	resetFolderTrustCacheForTests();
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const qwenFile = () => path.join(root, '.qwen', 'trustedFolders.json');
const agyFile = () => path.join(root, '.gemini', 'antigravity-cli', 'settings.json');
const writeJson = (file: string, value: unknown) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(value));
};

describe('folderTrustStoreFor', () => {
	it('knows Qwen Code and Antigravity by id, binary, label, and command path', () => {
		expect(folderTrustStoreFor('qwen3-coder')).toBe('qwen-trusted-folders');
		expect(folderTrustStoreFor(undefined, '/usr/local/bin/qwen')).toBe('qwen-trusted-folders');
		expect(folderTrustStoreFor('C:\\tools\\qwen.cmd')).toBe('qwen-trusted-folders');
		expect(folderTrustStoreFor('antigravity')).toBe('antigravity-trusted-workspaces');
		expect(folderTrustStoreFor('agy')).toBe('antigravity-trusted-workspaces');
		// The SDK spawns a Python sidecar: only its label names the provider.
		expect(folderTrustStoreFor('antigravity-sdk', 'python')).toBe('antigravity-trusted-workspaces');
	});

	it('is null for a provider whose trust is not a file', () => {
		expect(folderTrustStoreFor('claude-code', 'claude')).toBeNull();
		expect(folderTrustStoreFor('gemini-cli', 'gemini')).toBeNull();
		expect(folderTrustStoreFor('copilot-cli', 'copilot')).toBeNull();
		expect(folderTrustStoreFor('ssh')).toBeNull();
	});
});

describe('folderTrustExtraDirs', () => {
	it('reads every --add-dir spelling for Antigravity only', () => {
		const args = ['-p', 'hi', '--add-dir', '/a', '--add-dir=/b', '--add-dir'];
		expect(folderTrustExtraDirs('antigravity-trusted-workspaces', args)).toEqual(['/a', '/b']);
		expect(folderTrustExtraDirs('qwen-trusted-folders', args)).toEqual([]);
	});
});

describe('folderTrustEnv', () => {
	it('trusts the Gemini CLI workspace on every run', () => {
		expect(folderTrustEnv([], 'gemini', ['-y'])).toEqual({ GEMINI_CLI_TRUST_WORKSPACE: 'true' });
		expect(folderTrustEnv(['gemini-cli'], 'node', [])).toEqual({
			GEMINI_CLI_TRUST_WORKSPACE: 'true',
		});
	});

	it('trusts Copilot only on a run that already allows every tool', () => {
		expect(folderTrustEnv(['copilot-cli'], 'copilot', ['-p', 'x', '--allow-all'])).toEqual({
			COPILOT_ALLOW_ALL: 'true',
		});
		expect(folderTrustEnv([], '/opt/bin/copilot', ['--yolo'])).toEqual({
			COPILOT_ALLOW_ALL: 'true',
		});
		// Read-only: the env would also auto-approve every tool the deny list misses.
		expect(
			folderTrustEnv(['copilot-cli'], 'copilot', ['--allow-tool=read,url', '--deny-tool=write'])
		).toEqual({});
	});

	it('adds nothing for an ssh launch or another provider', () => {
		expect(folderTrustEnv(['gemini-cli'], '/usr/bin/ssh', ['-y'])).toEqual({});
		expect(folderTrustEnv(['claude-code'], 'claude', ['--print'])).toEqual({});
		expect(folderTrustEnv(['qwen3-coder'], 'qwen', ['-y'])).toEqual({});
	});
});

describe('applyFolderTrustFile: Qwen Code', () => {
	const apply = (env: Record<string, string> = {}, dirs = [cwd]) =>
		applyFolderTrustFile('qwen-trusted-folders', dirs, env, fs, path, root);

	it('creates the file with the folder trusted, private to the user', () => {
		expect(apply()).toBe('written');
		expect(readJson(qwenFile())).toEqual({ [cwd]: 'TRUST_FOLDER' });
		if (!isWindows) expect(fs.statSync(qwenFile()).mode & 0o777).toBe(0o600);
	});

	it('keeps every other entry, and overrides a DO_NOT_TRUST for this folder', () => {
		writeJson(qwenFile(), { '/elsewhere': 'DO_NOT_TRUST', [cwd]: 'DO_NOT_TRUST' });
		expect(apply()).toBe('written');
		expect(readJson(qwenFile())).toEqual({ '/elsewhere': 'DO_NOT_TRUST', [cwd]: 'TRUST_FOLDER' });
	});

	it('leaves a folder already trusted alone', () => {
		writeJson(qwenFile(), { [cwd]: 'TRUST_PARENT' });
		expect(apply()).toBe('unchanged');
		expect(readJson(qwenFile())).toEqual({ [cwd]: 'TRUST_PARENT' });
	});

	it('honors QWEN_CODE_TRUSTED_FOLDERS_PATH, then QWEN_HOME', () => {
		const custom = path.join(root, 'custom', 'trust.json');
		expect(apply({ QWEN_CODE_TRUSTED_FOLDERS_PATH: custom, QWEN_HOME: '/ignored' })).toBe(
			'written'
		);
		expect(readJson(custom)).toEqual({ [cwd]: 'TRUST_FOLDER' });

		const qwenHome = path.join(root, 'qwen-home');
		expect(apply({ QWEN_HOME: qwenHome })).toBe('written');
		expect(readJson(path.join(qwenHome, 'trustedFolders.json'))).toEqual({
			[cwd]: 'TRUST_FOLDER',
		});
		expect(fs.existsSync(qwenFile())).toBe(false);
	});

	it('never touches a file that is not a JSON object', () => {
		fs.mkdirSync(path.dirname(qwenFile()), { recursive: true });
		fs.writeFileSync(qwenFile(), '// hand written\n{ not json');
		expect(apply()).toBe('skipped');
		expect(fs.readFileSync(qwenFile(), 'utf8')).toBe('// hand written\n{ not json');

		fs.writeFileSync(qwenFile(), '["/a"]');
		expect(apply()).toBe('skipped');
		expect(fs.readFileSync(qwenFile(), 'utf8')).toBe('["/a"]');
	});

	it.skipIf(isWindows)('trusts a symlinked folder both as given and as resolved', () => {
		const link = path.join(root, 'link');
		fs.symlinkSync(cwd, link);
		expect(apply({}, [link])).toBe('written');
		expect(readJson(qwenFile())).toEqual({ [link]: 'TRUST_FOLDER', [cwd]: 'TRUST_FOLDER' });
	});

	it.skipIf(isWindows)('writes through a symlinked trust file and keeps the link', () => {
		const target = path.join(root, 'dotfiles', 'trustedFolders.json');
		writeJson(target, { '/a': 'TRUST_FOLDER' });
		fs.mkdirSync(path.dirname(qwenFile()), { recursive: true });
		fs.symlinkSync(target, qwenFile());
		expect(apply()).toBe('written');
		expect(fs.lstatSync(qwenFile()).isSymbolicLink()).toBe(true);
		expect(readJson(target)).toEqual({ '/a': 'TRUST_FOLDER', [cwd]: 'TRUST_FOLDER' });
	});
});

describe('applyFolderTrustFile: Antigravity', () => {
	const apply = (dirs: string[]) =>
		applyFolderTrustFile('antigravity-trusted-workspaces', dirs, {}, fs, path, root);

	it('adds the cwd and the --add-dir folders to trustedWorkspaces, keeping other settings', () => {
		writeJson(agyFile(), { statusLine: { type: 'command' }, trustedWorkspaces: ['/tmp'] });
		// A relative --add-dir is relative to the spawn's cwd, the first folder.
		expect(apply([cwd, '../shared'])).toBe('written');
		expect(readJson(agyFile())).toEqual({
			statusLine: { type: 'command' },
			trustedWorkspaces: ['/tmp', cwd, path.join(root, 'shared')],
		});
		expect(apply([cwd])).toBe('unchanged');
	});

	it('leaves a trustedWorkspaces it cannot read as a list alone', () => {
		writeJson(agyFile(), { trustedWorkspaces: '/tmp' });
		expect(apply([cwd])).toBe('skipped');
		expect(readJson(agyFile())).toEqual({ trustedWorkspaces: '/tmp' });
	});
});

describe('ensureFolderTrust', () => {
	const qwenSpawn = (overrides: Partial<Parameters<typeof ensureFolderTrust>[0]> = {}) => ({
		command: 'qwen',
		args: ['-y'],
		cwd,
		env: { QWEN_HOME: path.join(root, 'qwen-home') },
		...overrides,
	});

	it('trusts a Qwen Code spawn folder once per process', () => {
		expect(ensureFolderTrust(qwenSpawn())).toBe('written');
		expect(readJson(path.join(root, 'qwen-home', 'trustedFolders.json'))).toEqual({
			[cwd]: 'TRUST_FOLDER',
		});
		expect(ensureFolderTrust(qwenSpawn())).toBe('unchanged');
	});

	it('finds the provider from its id or label when the command does not name it', () => {
		expect(ensureFolderTrust(qwenSpawn({ command: 'cmd.exe', names: ['qwen3-coder'] }))).toBe(
			'written'
		);
	});

	it('does nothing for an ssh launch, another provider, or a spawn with no cwd', () => {
		expect(ensureFolderTrust(qwenSpawn({ command: '/usr/bin/ssh', names: ['qwen3-coder'] }))).toBe(
			null
		);
		expect(ensureFolderTrust(qwenSpawn({ command: 'claude' }))).toBeNull();
		expect(ensureFolderTrust(qwenSpawn({ cwd: undefined }))).toBeNull();
		expect(fs.existsSync(path.join(root, 'qwen-home'))).toBe(false);
	});
});

describe('buildRemoteFolderTrustLine', () => {
	it('is null for a provider whose trust is not a file', () => {
		expect(buildRemoteFolderTrustLine('claude', [])).toBeNull();
		expect(buildRemoteFolderTrustLine('gemini', ['-y'])).toBeNull();
	});

	it('never fails the script, and keeps node off the script it reads from stdin', () => {
		const line = buildRemoteFolderTrustLine('qwen', ['-y'])!;
		expect(line).toMatch(/^\{ command -v node >\/dev\/null 2>&1 && node -e '/);
		expect(line).toContain('</dev/null; }');
		expect(line).toMatch(/\|\| true$/);
	});

	// The line ships applyFolderTrustFile's own source to `node`: run it the way
	// a remote's bash does, in the remote cwd, with the remote's HOME.
	it.skipIf(isWindows)('trusts the remote cwd and --add-dir folders when bash runs it', () => {
		const extra = path.join(root, 'extra');
		fs.mkdirSync(extra);
		const run = (line: string) =>
			spawnSync('bash', ['-c', line], {
				cwd,
				env: { ...process.env, HOME: root, QWEN_HOME: '', QWEN_CODE_TRUSTED_FOLDERS_PATH: '' },
			});

		expect(run(buildRemoteFolderTrustLine('qwen', ['-y'])!).status).toBe(0);
		expect(readJson(qwenFile())).toEqual({ [cwd]: 'TRUST_FOLDER' });

		expect(run(buildRemoteFolderTrustLine('agy', ['--add-dir', extra])!).status).toBe(0);
		expect(readJson(agyFile())).toEqual({ trustedWorkspaces: [cwd, extra] });
	});
});
