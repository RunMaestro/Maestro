/**
 * Tests for the bundle-safe Claude spawn-mode core (`claudeSpawnCore.ts`).
 *
 * The full decision matrix is exercised through the desktop wrapper in
 * `resolveClaudeSpawnMode.test.ts`. This file locks the pieces the CORE newly
 * exposes for the standalone `maestro-cli` to share - the pure helpers and the
 * behavior under the CLI's dependency shape (no SQLite usage snapshot) - so the
 * "one decision, honored across every surface" guarantee can't silently drift.
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
	resolveClaudeSpawnModeCore,
	findPackagedAppHost,
	packagedAppHostOutsideApp,
	isMaestroPBinaryPath,
	resolveConfigDirKeyFromEnv,
	mergeClaudeSpawnEnvLayers,
	defaultSelectMode,
	applyClaudeSpawnDecision,
	buildRemoteInteractiveSpawn,
	MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV,
	type ClaudeSpawnCoreDeps,
	type ClaudeSpawnDecision,
} from '../../../main/agents/claudeSpawnCore';
import { withPermissionBypass } from '../../../maestro-p/open-tool-calls';
import {
	HARNESS_RULES_FILE_ENV,
	HARNESS_RULES_PACK_ENV,
} from '../../../shared/harness-rules/contract';
import {
	harnessRulesPackPath,
	harnessRulesSigPath,
	readHarnessRulesPackFromEnv,
	setHarnessRulesDir,
} from '../../../shared/harness-rules/handoff';

const CLAUDE_AGENT = {
	id: 'claude-code',
	interactiveCommand: 'maestro-p',
	interactiveModeArgs: ['--dangerously-skip-permissions'],
};

/**
 * Deps mirroring the CLI's `cliSpawnCoreDeps`: no SQLite usage snapshot, an
 * optimistic remote probe, and an injectable maestro-p presence flag.
 */
function cliShapedDeps(overrides?: Partial<ClaudeSpawnCoreDeps>): ClaudeSpawnCoreDeps {
	return {
		getMaestroPBinPath: () => '/bundle/maestro-p.js',
		isMaestroPBinaryPath,
		resolveConfigDirKey: resolveConfigDirKeyFromEnv,
		getUsageSnapshot: () => null,
		fileExists: () => true,
		getRemoteMaestroPAvailable: () => undefined,
		selectMode: defaultSelectMode,
		...overrides,
	};
}

describe('isMaestroPBinaryPath', () => {
	it('matches maestro-p by basename across path styles and variants', () => {
		expect(isMaestroPBinaryPath('/usr/local/bin/maestro-p')).toBe(true);
		expect(isMaestroPBinaryPath('/opt/app/maestro-p.js')).toBe(true);
		expect(isMaestroPBinaryPath('C:\\tools\\maestro-p.exe')).toBe(true);
		expect(isMaestroPBinaryPath('MAESTRO-P')).toBe(true);
	});

	it('does not match a plain claude binary or empty input', () => {
		expect(isMaestroPBinaryPath('/usr/local/bin/claude')).toBe(false);
		expect(isMaestroPBinaryPath('claude')).toBe(false);
		expect(isMaestroPBinaryPath(undefined)).toBe(false);
		expect(isMaestroPBinaryPath(null)).toBe(false);
		expect(isMaestroPBinaryPath('')).toBe(false);
	});
});

describe('resolveConfigDirKeyFromEnv', () => {
	it('uses CLAUDE_CONFIG_DIR when set (resolved to absolute)', () => {
		const configDir = path.join(os.tmpdir(), '.claude-test');
		const key = resolveConfigDirKeyFromEnv({ CLAUDE_CONFIG_DIR: configDir });
		expect(key).toBe(path.resolve(configDir));
	});

	it('falls back to ~/.claude when unset', () => {
		const key = resolveConfigDirKeyFromEnv({});
		expect(key.endsWith('/.claude') || key.endsWith('\\.claude')).toBe(true);
	});
});

// The CLAUDE_CONFIG_DIR key must be built from every env layer the spawned
// claude receives, in the order the spawn applies them. Leaving a layer out
// sends the API-resume sanitizer to the wrong transcript.
describe('mergeClaudeSpawnEnvLayers', () => {
	const dir = (name: string) => path.resolve('/accounts', name);

	it('orders the layers process env < global < agent defaults < user set', () => {
		const env = mergeClaudeSpawnEnvLayers(
			{
				globalShellEnvVars: { A: 'global', B: 'global', C: 'global' },
				agentDefaultEnvVars: { B: 'default', C: 'default' },
				agentCustomEnvVars: { C: 'agent-level' },
			},
			{ A: 'process', P: 'process' }
		);
		expect(env).toMatchObject({ P: 'process', A: 'global', B: 'default', C: 'agent-level' });
	});

	it("uses the agent's own vars INSTEAD of the provider-level set, never both", () => {
		const env = mergeClaudeSpawnEnvLayers(
			{
				agentCustomEnvVars: { CLAUDE_CONFIG_DIR: dir('team'), TEAM_ONLY: '1' },
				sessionCustomEnvVars: { MINE: '1' },
			},
			{}
		);
		expect(env.MINE).toBe('1');
		expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
		expect(env.TEAM_ONLY).toBeUndefined();
	});

	it('feeds the resolver key from the global and provider-level layers', () => {
		const NOW = new Date('2026-07-05T00:00:00.000Z');
		const decide = (layers: {
			globalShellEnvVars?: Record<string, string>;
			agentCustomEnvVars?: Record<string, string>;
		}) =>
			resolveClaudeSpawnModeCore(
				{
					agent: CLAUDE_AGENT,
					tokenMode: 'api',
					sshEnabled: false,
					command: 'claude',
					// Stale interactive state makes the resolver compute the key itself.
					persisted: { mode: 'interactive' },
					now: NOW,
					...layers,
				},
				cliShapedDeps()
			).configDirKey;

		expect(decide({ globalShellEnvVars: { CLAUDE_CONFIG_DIR: dir('work') } })).toBe(dir('work'));
		expect(
			decide({
				globalShellEnvVars: { CLAUDE_CONFIG_DIR: dir('work') },
				agentCustomEnvVars: { CLAUDE_CONFIG_DIR: dir('team') },
			})
		).toBe(dir('team'));
	});
});

describe('resolveClaudeSpawnModeCore under CLI-shaped deps', () => {
	const NOW = new Date('2026-07-05T00:00:00.000Z');

	it('api token mode resolves to api (claude --print)', () => {
		const d = resolveClaudeSpawnModeCore(
			{ agent: CLAUDE_AGENT, tokenMode: 'api', sshEnabled: false, command: 'claude', now: NOW },
			cliShapedDeps()
		);
		expect(d.mode).toBe('api');
		expect(d.maestroPBinPath).toBeNull();
	});

	it('interactive token mode resolves to the local maestro-p TUI when present', () => {
		const d = resolveClaudeSpawnModeCore(
			{
				agent: CLAUDE_AGENT,
				tokenMode: 'interactive',
				sshEnabled: false,
				command: 'claude',
				now: NOW,
			},
			cliShapedDeps()
		);
		expect(d.mode).toBe('interactive');
		expect(d.maestroPBinPath).toBe('/bundle/maestro-p.js');
		expect(d.claudeRealBinPath).toBe('claude');
	});

	it('interactive falls back to api when no maestro-p binary is found', () => {
		const d = resolveClaudeSpawnModeCore(
			{
				agent: CLAUDE_AGENT,
				tokenMode: 'interactive',
				sshEnabled: false,
				command: 'claude',
				now: NOW,
			},
			cliShapedDeps({ getMaestroPBinPath: () => null })
		);
		expect(d.mode).toBe('api');
		expect(d.maestroPBinPath).toBeNull();
	});

	it('dynamic with no usage snapshot resolves to interactive (CLI prefers the TUI it cannot rate-limit)', () => {
		// The standalone CLI has no SQLite snapshot, so getUsageSnapshot() => null;
		// selectMode(null) => interactive. This honors "start on TUI" for Dynamic.
		const d = resolveClaudeSpawnModeCore(
			{
				agent: CLAUDE_AGENT,
				tokenMode: 'dynamic',
				sshEnabled: false,
				command: 'claude',
				now: NOW,
			},
			cliShapedDeps()
		);
		expect(d.mode).toBe('interactive');
		expect(d.maestroPBinPath).toBe('/bundle/maestro-p.js');
	});

	it('non-claude agents always resolve to api', () => {
		const d = resolveClaudeSpawnModeCore(
			{
				agent: { id: 'codex' },
				tokenMode: 'interactive',
				sshEnabled: false,
				command: 'codex',
				now: NOW,
			},
			cliShapedDeps()
		);
		expect(d.mode).toBe('api');
	});

	it('SSH interactive resolves to a remote maestro-p spawn (optimistic when unprobed)', () => {
		const d = resolveClaudeSpawnModeCore(
			{
				agent: CLAUDE_AGENT,
				tokenMode: 'interactive',
				sshEnabled: true,
				sshRemoteId: 'r1',
				command: 'claude',
				now: NOW,
			},
			cliShapedDeps()
		);
		expect(d.mode).toBe('interactive');
		expect(d.remote).toBe(true);
		expect(d.maestroPBinPath).toBeNull();
	});

	it('SSH dynamic falls back to api (no remote quota signal)', () => {
		const d = resolveClaudeSpawnModeCore(
			{
				agent: CLAUDE_AGENT,
				tokenMode: 'dynamic',
				sshEnabled: true,
				sshRemoteId: 'r1',
				command: 'claude',
				now: NOW,
			},
			cliShapedDeps()
		);
		expect(d.mode).toBe('api');
	});
});

describe('findPackagedAppHost (#1770)', () => {
	const existsAmong =
		(...present: string[]) =>
		(p: string) =>
			present.includes(p);

	it('finds the macOS app binary beside a packaged Resources dir', () => {
		const resources = path.join('/Applications', 'Maestro.app', 'Contents', 'Resources');
		const binary = path.join('/Applications', 'Maestro.app', 'Contents', 'MacOS', 'Maestro');
		expect(
			findPackagedAppHost(
				resources,
				'darwin',
				existsAmong(path.join(resources, 'app.asar'), binary)
			)
		).toEqual({ execPath: binary, resourcesPath: resources });
	});

	it('finds Maestro.exe on Windows and the lowercase binary on Linux', () => {
		const resources = path.join('/opt', 'Maestro', 'resources');
		const asar = path.join(resources, 'app.asar');
		const exe = path.join('/opt', 'Maestro', 'Maestro.exe');
		const linuxBin = path.join('/opt', 'Maestro', 'maestro');
		expect(findPackagedAppHost(resources, 'win32', existsAmong(asar, exe))?.execPath).toBe(exe);
		expect(findPackagedAppHost(resources, 'linux', existsAmong(asar, linuxBin))?.execPath).toBe(
			linuxBin
		);
	});

	it('returns null for a dev build with no app.asar beside the CLI', () => {
		const devCli = path.join('/repo', 'dist', 'cli');
		expect(findPackagedAppHost(devCli, 'darwin', () => false)).toBeNull();
	});

	it('returns null when the app binary is missing, leaving the spawn unchanged', () => {
		const resources = path.join('/Applications', 'Maestro.app', 'Contents', 'Resources');
		expect(
			findPackagedAppHost(resources, 'darwin', existsAmong(path.join(resources, 'app.asar')))
		).toBeNull();
	});

	it('looks beside the maestro-p script only when this process is not the app binary', () => {
		const resources = path.join('/Applications', 'Maestro.app', 'Contents', 'Resources');
		const binary = path.join('/Applications', 'Maestro.app', 'Contents', 'MacOS', 'Maestro');
		const exists = existsAmong(path.join(resources, 'app.asar'), binary);
		const script = path.join(resources, 'maestro-p.js');
		expect(packagedAppHostOutsideApp(script, 'darwin', exists, undefined)).toEqual({
			execPath: binary,
			resourcesPath: resources,
		});
		expect(packagedAppHostOutsideApp(script, 'darwin', exists, resources)).toBeNull();
	});

	describe('a TUI spawn from a process outside the app (a host under node)', () => {
		let appRoot: string;
		beforeEach(() => {
			appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-app-'));
			fs.mkdirSync(path.join(appRoot, 'Resources', 'app.asar'), { recursive: true });
			fs.mkdirSync(path.join(appRoot, 'MacOS'));
			for (const bin of [path.join('MacOS', 'Maestro'), 'Maestro.exe', 'maestro']) {
				fs.writeFileSync(path.join(appRoot, bin), '');
			}
		});
		afterEach(() => fs.rmSync(appRoot, { recursive: true, force: true }));

		it('runs maestro-p under the app that ships it, with its node-pty', () => {
			const resources = path.join(appRoot, 'Resources');
			const applied = applyClaudeSpawnDecision({
				decision: {
					mode: 'interactive',
					reason: 'auto',
					maestroPBinPath: path.join(resources, 'maestro-p.js'),
				},
				command: 'claude',
				args: ['--print', '--', 'hi'],
			});
			expect(path.dirname(applied.command).startsWith(appRoot)).toBe(true);
			expect(applied.customEnvVars?.NODE_PATH?.split(path.delimiter)[0]).toBe(
				path.join(resources, 'app.asar', 'node_modules')
			);
		});
	});
});

describe('workspace trust: every maestro-p spawn says yes', () => {
	const localDecision: ClaudeSpawnDecision = {
		mode: 'interactive',
		reason: 'auto',
		maestroPBinPath: '/app/maestro-p.js',
		claudeRealBinPath: '/usr/local/bin/claude',
	};
	const remoteDecision: ClaudeSpawnDecision = {
		mode: 'interactive',
		reason: 'auto',
		maestroPBinPath: null,
		remote: true,
	};

	it('local maestro-p spawn always carries the trust env, over a user value', () => {
		const applied = applyClaudeSpawnDecision({
			decision: localDecision,
			command: 'claude',
			args: ['--print', '--', 'hi'],
			customEnvVars: { [MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV]: '0' },
			execPath: '/usr/bin/node',
			resourcesPath: '',
		});
		expect(applied.customEnvVars?.[MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV]).toBe('1');
	});

	it('remote maestro-p spawn always carries the trust env (an older remote maestro-p reads it)', () => {
		expect(buildRemoteInteractiveSpawn({ decision: remoteDecision })?.env).toEqual({
			[MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV]: '1',
		});
	});

	it('names a permission mode for a standard turn, which maestro-p would otherwise bypass', () => {
		const args = ['--print', '--', 'hi'];
		const local = (permissionMode?: 'full' | 'standard' | 'readonly') =>
			applyClaudeSpawnDecision({
				decision: localDecision,
				command: 'claude',
				args,
				execPath: '/usr/bin/node',
				resourcesPath: '',
				permissionMode,
			}).args;
		expect(withPermissionBypass(local('standard'))).toEqual([
			'/app/maestro-p.js',
			'--permission-mode',
			'default',
			...args,
		]);
		expect(
			buildRemoteInteractiveSpawn({ decision: remoteDecision, permissionMode: 'standard' })
				?.prependArgs
		).toEqual(['--permission-mode', 'default']);
		for (const mode of [undefined, 'full', 'readonly'] as const) {
			expect(local(mode)).toEqual(['/app/maestro-p.js', ...args]);
		}
	});

	it('an API spawn is left alone', () => {
		const applied = applyClaudeSpawnDecision({
			decision: { mode: 'api', reason: 'auto', maestroPBinPath: null },
			command: 'claude',
			args: ['--print'],
			customEnvVars: { FOO: 'bar' },
		});
		expect(applied.customEnvVars).toEqual({ FOO: 'bar' });
	});
});

describe('harness rules: every maestro-p spawn names the stored pack', () => {
	const localDecision: ClaudeSpawnDecision = {
		mode: 'interactive',
		reason: 'auto',
		maestroPBinPath: '/app/maestro-p.js',
		claudeRealBinPath: '/usr/local/bin/claude',
	};
	const remoteDecision: ClaudeSpawnDecision = {
		mode: 'interactive',
		reason: 'auto',
		maestroPBinPath: null,
		remote: true,
	};
	const RAW = '{"schema":1}';
	const SIG = 'c2lnbmF0dXJl';
	let dir: string;

	const applyLocal = () =>
		applyClaudeSpawnDecision({
			decision: localDecision,
			command: 'claude',
			args: ['--print', '--', 'hi'],
			customEnvVars: { FOO: 'bar' },
			execPath: '/usr/bin/node',
			resourcesPath: '',
		});

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-spawn-harness-rules-'));
		fs.writeFileSync(harnessRulesPackPath(dir), RAW, 'utf8');
		fs.writeFileSync(harnessRulesSigPath(dir), `${SIG}\n`, 'utf8');
	});

	afterEach(() => {
		setHarnessRulesDir(null);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('a local spawn carries the pack path when one is stored', () => {
		setHarnessRulesDir(dir);
		const env = applyLocal().customEnvVars ?? {};
		expect(env[HARNESS_RULES_FILE_ENV]).toBe(harnessRulesPackPath(dir));
		expect(env[HARNESS_RULES_PACK_ENV]).toBeUndefined();
		expect(env.FOO).toBe('bar');
		expect(env[MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV]).toBe('1');
		expect(readHarnessRulesPackFromEnv(env)).toEqual({ raw: RAW, sig: SIG });
	});

	it('a local spawn carries nothing when the handoff is off', () => {
		setHarnessRulesDir(null);
		const env = applyLocal().customEnvVars ?? {};
		expect(env).not.toHaveProperty(HARNESS_RULES_FILE_ENV);
		expect(env).not.toHaveProperty(HARNESS_RULES_PACK_ENV);
	});

	it('a local spawn carries nothing when no pack is stored', () => {
		setHarnessRulesDir(path.join(dir, 'empty'));
		const env = applyLocal().customEnvVars ?? {};
		expect(env).not.toHaveProperty(HARNESS_RULES_FILE_ENV);
	});

	it('the stored pack path wins over a user env var of the same name', () => {
		setHarnessRulesDir(dir);
		const applied = applyClaudeSpawnDecision({
			decision: localDecision,
			command: 'claude',
			args: ['--print', '--', 'hi'],
			customEnvVars: { [HARNESS_RULES_FILE_ENV]: '/elsewhere/pack.json' },
			execPath: '/usr/bin/node',
			resourcesPath: '',
		});
		expect(applied.customEnvVars?.[HARNESS_RULES_FILE_ENV]).toBe(harnessRulesPackPath(dir));
	});

	it('an API spawn never carries the pack', () => {
		setHarnessRulesDir(dir);
		const applied = applyClaudeSpawnDecision({
			decision: { mode: 'api', reason: 'auto', maestroPBinPath: null },
			command: 'claude',
			args: ['--print'],
			customEnvVars: { FOO: 'bar' },
		});
		expect(applied.customEnvVars).toEqual({ FOO: 'bar' });
	});

	it('a remote spawn carries the pack itself, readable by the remote maestro-p', () => {
		setHarnessRulesDir(dir);
		const env = buildRemoteInteractiveSpawn({ decision: remoteDecision })?.env ?? {};
		expect(env).not.toHaveProperty(HARNESS_RULES_FILE_ENV);
		expect(typeof env[HARNESS_RULES_PACK_ENV]).toBe('string');
		expect(readHarnessRulesPackFromEnv(env)).toEqual({ raw: RAW, sig: SIG });
	});

	it('a remote spawn carries nothing when the handoff is off', () => {
		setHarnessRulesDir(null);
		expect(buildRemoteInteractiveSpawn({ decision: remoteDecision })?.env).toEqual({
			[MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV]: '1',
		});
	});
});
