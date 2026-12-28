import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ALLOWED_CREW_FLASHMOB_ORIGIN,
	assertAllowedCrewOriginUrl,
	buildHardenedGitFlags,
	buildScrubbedChildEnv,
	CREW_SETUP_STATE_FILENAME,
	CrewSetupService,
	runSafeExecFile,
	validateSafeReposDir,
	type CrewExecFileRequest,
	type CrewExecFileResult,
	type CrewSetupServiceOptions,
} from '../../../main/crew/crew-setup-service';
import { CREW_PUBLIC_PERSONA_IDS } from '../../../shared/crew/constants';
import type { CrewSetupProgressEvent } from '../../../shared/crew/types';
import { makeTempDir, type TempDirHandle } from '../../helpers/crewFixtures';
import { canCreateFileSymlink } from '../../helpers/symlink';

const PLATFORM_SHIM_NAME = process.platform === 'win32' ? 'crew-flashmob.exe' : 'crew-flashmob';
const FOUNDING_5 = ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'];

function seedCheckout(
	homeDir: string,
	configDir: string,
	reposDir: string,
	opts: {
		personas?: readonly string[];
		version?: string;
		skills?: ('claude' | 'antigravity')[];
		agyAgents?: boolean;
		skipShim?: boolean;
	} = {}
) {
	const repoDir = path.join(reposDir, 'CrewFlashMob');
	fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
	fs.writeFileSync(path.join(repoDir, 'scripts', 'install-all.js'), '// stub\n');
	if (opts.version)
		fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ version: opts.version }));

	const binDir = path.join(homeDir, '.local', 'bin');
	fs.mkdirSync(binDir, { recursive: true });
	if (!opts.skipShim) {
		const shimPath = path.join(binDir, PLATFORM_SHIM_NAME);
		fs.writeFileSync(shimPath, '#!/bin/sh\n', { mode: 0o755 });
		if (process.platform !== 'win32') fs.chmodSync(shimPath, 0o755);
	}

	fs.mkdirSync(configDir, { recursive: true });
	const personas = opts.personas ?? CREW_PUBLIC_PERSONA_IDS;
	fs.writeFileSync(
		path.join(configDir, 'registry.json'),
		JSON.stringify({ personas: personas.map((id) => ({ id, version: '1.0.0' })) })
	);

	const skills = opts.skills ?? ['claude', 'antigravity'];
	if (skills.includes('claude')) {
		fs.mkdirSync(path.join(homeDir, '.claude', 'skills'), { recursive: true });
		fs.writeFileSync(path.join(homeDir, '.claude', 'skills', 'rainmaker.md'), '# rainmaker');
	}
	if (skills.includes('antigravity')) {
		fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity', 'skills'), { recursive: true });
		fs.writeFileSync(
			path.join(homeDir, '.gemini', 'antigravity', 'skills', 'rainmaker.md'),
			'# rainmaker'
		);
	}
	if (opts.agyAgents) {
		fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity', 'agents'), { recursive: true });
		fs.writeFileSync(
			path.join(homeDir, '.gemini', 'antigravity', 'agents', 'edgelord.md'),
			'# agent'
		);
	}
	return repoDir;
}

function makeStandardRunner(
	override?: (req: CrewExecFileRequest) => CrewExecFileResult | undefined
) {
	return vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
		const custom = override?.(req);
		if (custom) return custom;
		if (req.command === 'git') return { exitCode: 0, stdout: 'git version 2.45.0', stderr: '' };
		if (req.command === 'node' && req.args[0] === '--version')
			return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
		if (req.command === 'node' && req.args[0] === 'scripts/install-all.js')
			return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
		if (req.args.includes('plan'))
			return {
				exitCode: 0,
				stdout: JSON.stringify({ name: 'smoke', members: [{ handle: 'w1' }] }),
				stderr: '',
			};
		if (req.args[0] === 'doctor' || req.args[0] === 'status')
			return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
		return { exitCode: 0, stdout: '1.2.0', stderr: '' };
	});
}

describe('CrewSetupService (Enablement Readiness & Host-Owned One-Click Installer)', () => {
	let tmp: TempDirHandle;
	let tmpDir: string;
	let homeDir: string;
	let configDir: string;
	let reposDir: string;

	const makeSvc = (overrides: Partial<CrewSetupServiceOptions> = {}) =>
		new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			...overrides,
		});

	beforeEach(() => {
		tmp = makeTempDir('crew-setup-test-');
		tmpDir = tmp.dir;
		homeDir = path.join(tmpDir, 'home');
		configDir = path.join(tmpDir, 'crew-config');
		reposDir = path.join(homeDir, '.local', 'share', 'crew-flashmob', 'repos');
		fs.mkdirSync(homeDir, { recursive: true });
	});

	afterEach(() => tmp.cleanup());

	it('detects all missing components, partial missing personas/harnesses + Antigravity 4x drift, and ready state (ledger.db optional)', async () => {
		const failingRunner = vi.fn(
			async (): Promise<CrewExecFileResult> => ({ exitCode: 1, stdout: '', stderr: 'not found' })
		);
		const allMissing = await makeSvc({ commandRunner: failingRunner }).checkReadiness([
			'claude-code',
			'antigravity',
		]);
		expect(allMissing).toMatchObject({
			ready: false,
			hasGit: false,
			cliInstalled: false,
			repoInstalled: false,
		});
		const missingKinds = new Set(allMissing.missingComponents.map((m) => m.kind));
		for (const k of ['prereq', 'cli', 'repo', 'persona', 'harness'])
			expect(missingKinds.has(k)).toBe(true);

		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(
			path.join(configDir, 'registry.json'),
			JSON.stringify({ personas: FOUNDING_5.map((id) => ({ id, version: '1.0.0' })) })
		);
		const legacyAgentsDir = path.join(homeDir, '.gemini', 'antigravity', 'agents');
		fs.mkdirSync(legacyAgentsDir, { recursive: true });
		fs.writeFileSync(path.join(legacyAgentsDir, 'edgelord.md'), '# 4x legacy custom agent');

		const svcPartial = makeSvc({
			commandRunner: makeStandardRunner((req) => {
				expect(req.shell).toBe(false);
				return undefined;
			}),
		});
		const partial = await svcPartial.checkReadiness(['claude-code', 'antigravity']);
		expect(partial).toMatchObject({ ready: false, antigravityDriftDetected: true });
		expect(partial.missingComponents.some((m) => m.kind === 'antigravity_drift')).toBe(true);
		expect(partial.missingComponents.some((m) => m.id === 'missing-personas-partial')).toBe(true);

		fs.rmSync(legacyAgentsDir, { recursive: true, force: true });
		seedCheckout(homeDir, configDir, reposDir);
		const ready = await svcPartial.checkReadiness(['claude-code', 'antigravity']);
		expect(ready).toMatchObject({
			ready: true,
			antigravityDriftDetected: false,
		});
		// Crew Desktop's ledger.db is never probed, so readiness carries no ledger prerequisite.
		expect(ready).not.toHaveProperty('ledgerDbPresent');
		expect(ready.missingComponents).toHaveLength(0);
	});

	it('refuses non-allowlisted repo URLs, symlinked --repos-dir, and forbidden system paths, and scrubs dangerous child env vars', () => {
		expect(assertAllowedCrewOriginUrl(ALLOWED_CREW_FLASHMOB_ORIGIN)).toBe(
			ALLOWED_CREW_FLASHMOB_ORIGIN
		);
		expect(() => assertAllowedCrewOriginUrl('https://evil.example/CrewFlashMob.git')).toThrow(
			/Refused non-allowlisted/
		);
		expect(() => assertAllowedCrewOriginUrl('git@github.com:openasocket/CrewFlashMob.git')).toThrow(
			/Refused non-allowlisted/
		);

		const outside = path.join(tmpDir, 'outside-target');
		fs.mkdirSync(outside, { recursive: true });
		const symlinkRepos = path.join(homeDir, 'symlink-repos');
		fs.symlinkSync(outside, symlinkRepos, 'junction');
		const symCheck = validateSafeReposDir(symlinkRepos, { homeDir });
		expect(symCheck.ok).toBe(false);
		if (!symCheck.ok) expect(symCheck.reason).toMatch(/symlink/i);

		const sysCheck = validateSafeReposDir('/etc/crew-repos', { homeDir, platform: 'darwin' });
		expect(sysCheck.ok).toBe(false);
		if (!sysCheck.ok) expect(sysCheck.reason).toMatch(/system path/i);

		const scrubbed = buildScrubbedChildEnv({
			PATH: '/usr/bin',
			LD_PRELOAD: '/tmp/evil.so',
			DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
			NODE_OPTIONS: '--require /tmp/pwn.js',
			GIT_SSH_COMMAND: 'sh -c evil',
			GIT_CONFIG_KEY_0: 'core.fsmonitor',
		});
		expect(scrubbed).toMatchObject({ PATH: '/usr/bin', GIT_TERMINAL_PROMPT: '0' });
		for (const k of [
			'LD_PRELOAD',
			'DYLD_INSERT_LIBRARIES',
			'NODE_OPTIONS',
			'GIT_SSH_COMMAND',
			'GIT_CONFIG_KEY_0',
		]) {
			expect(scrubbed[k]).toBeUndefined();
		}
	});

	it('enforces shell:false fixed argv, Antigravity 1x skills default, --dry-run preview, and post-install doctor/status/plan validation', async () => {
		seedCheckout(homeDir, configDir, reposDir);
		const captured: CrewExecFileRequest[] = [];
		const runner = makeStandardRunner((req) => {
			captured.push(req);
			expect(req.shell).toBe(false);
			if (req.command === 'git') return { exitCode: 0, stdout: 'Already up to date.', stderr: '' };
			if (req.command === 'node' && req.args[0] === 'scripts/install-all.js') {
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						personas: [...CREW_PUBLIC_PERSONA_IDS],
						harnesses: ['claude', 'antigravity'],
						steps: ['dry-run verified'],
					}),
					stderr: '',
				};
			}
			return undefined;
		});

		const service = makeSvc({
			commandRunner: runner,
			getDetectedProviders: () => ['claude-code', 'antigravity'],
			runChaosDrill: () => ({
				passed: true,
				ranAtMs: 1_700_000_000_000,
				durationMs: 12,
				checks: [
					{ id: 'symlink', label: 'Symlink refusal', passed: true, detail: 'ok', durationMs: 2 },
				],
				summary: 'BULLETPROOF',
			}),
		});

		const plan = await service.previewInstall({ preset: 'all', antigravityMode: 'skills' });
		expect(plan).toMatchObject({
			dryRun: true,
			personasToInstall: [...CREW_PUBLIC_PERSONA_IDS],
			harnessesToConfigure: ['claude', 'antigravity'],
		});
		expect(captured).toHaveLength(0);

		const phases: CrewSetupProgressEvent['phase'][] = [];
		const receipt = await service.install({ preset: 'all', antigravityMode: 'skills' }, (ev) =>
			phases.push(ev.phase)
		);
		const gitCall = captured.find((r) => r.command === 'git');
		expect(gitCall?.args).toEqual(
			expect.arrayContaining([
				'core.fsmonitor=false',
				'core.sshCommand=false',
				'protocol.file.allow=never',
			])
		);
		const installCall = captured.find(
			(r) => r.command === 'node' && r.args[0] === 'scripts/install-all.js'
		);
		expect(installCall?.args).toEqual(
			expect.arrayContaining(['--antigravity-mode=skills', '--json'])
		);

		expect(receipt.passed).toBe(true);
		expect(receipt.checks.map((c) => c.id)).toEqual([
			'doctor',
			'status',
			'plan_smoke',
			'chaos_drill',
		]);
		expect(phases).toEqual(
			expect.arrayContaining(['checking', 'downloading', 'installing_personas', 'validating'])
		);
		expect(phases.at(-1)).toBe('ready');
	});

	it('enforces single-flight mutex and cancels cleanly via AbortController', async () => {
		let receivedSignal: AbortSignal | undefined;
		let markGitEntered!: () => void;
		const gitEntered = new Promise<void>((r) => {
			markGitEntered = r;
		});
		const service = makeSvc({
			commandRunner: vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
				if (req.command === 'git') {
					receivedSignal = req.signal;
					markGitEntered();
					return new Promise<CrewExecFileResult>((resolvePromise) => {
						req.signal?.addEventListener('abort', () =>
							resolvePromise({ exitCode: 1, stdout: '', stderr: 'aborted', cancelled: true })
						);
					});
				}
				return { exitCode: 0, stdout: 'ok', stderr: '' };
			}),
		});

		const phases: CrewSetupProgressEvent['phase'][] = [];
		const firstInstall = service.install(
			{ preset: 'founding-5', antigravityMode: 'skills' },
			(ev) => phases.push(ev.phase)
		);
		await gitEntered;
		expect(service.isInstallInFlight()).toBe(true);
		await expect(service.install({ preset: 'all', antigravityMode: 'skills' })).rejects.toThrow(
			/already in progress/i
		);

		expect(service.cancelInstall()).toEqual({ cancelled: true });
		expect(receivedSignal?.aborted).toBe(true);
		await expect(firstInstall).rejects.toThrow(/cancelled/i);
		expect(phases).toContain('cancelled');
		expect(service.isInstallInFlight()).toBe(false);
		expect(service.cancelInstall()).toEqual({ cancelled: false });
	});

	it('preserves local installation paths in setup logs, errors, and dry-run plans while still scrubbing secrets', async () => {
		const fakeUserRepo = '/Users/alice/.local/share/crew-flashmob/repos/CrewFlashMob';
		const fakeUserShim = '/Users/alice/.local/bin/crew-flashmob';
		const service = makeSvc({
			commandRunner: makeStandardRunner((req) => {
				if (req.command === 'git' && req.args.includes('clone')) {
					return {
						exitCode: 0,
						stdout: '',
						stderr: `Cloning into '${fakeUserRepo}'...\nremote: token ghp_abcdefghijklmnopqrstuvwxyz123456`,
					};
				}
				if (req.command === 'node' && req.args[0] === 'scripts/install-all.js') {
					return {
						exitCode: 0,
						stdout: `Installed shim at ${fakeUserShim}\nSynced skills to /Users/alice/.claude/skills`,
						stderr: '',
					};
				}
				if (req.args[0] === 'doctor' || req.args[0] === 'status' || req.args[0] === 'plan') {
					return {
						exitCode: 0,
						stdout: JSON.stringify({ ok: true, summary: `Verified shim at ${fakeUserShim}` }),
						stderr: '',
					};
				}
				return undefined;
			}),
		});

		const plan = await service.previewInstall({ preset: 'founding-5', antigravityMode: 'skills' });
		expect(plan.steps[0]).toContain(path.join(reposDir, 'CrewFlashMob'));
		expect(plan.steps[0]).not.toContain('[REDACTED_PATH]');

		const events: CrewSetupProgressEvent[] = [];
		const receipt = await service.install(
			{ preset: 'founding-5', antigravityMode: 'skills' },
			(ev) => events.push(ev)
		);
		const allLogLines = events.flatMap((e) => e.logTail).join('\n');
		expect(allLogLines).toContain(`Cloning into '${fakeUserRepo}'...`);
		expect(allLogLines).toContain(`Installed shim at ${fakeUserShim}`);
		expect(allLogLines).not.toMatch(/\[REDACTED_PATH\]|ghp_abcdefghijklmnopqrstuvwxyz123456/);
		expect(allLogLines).toContain('[REDACTED_API_KEY]');

		const doctorCheck = receipt.checks.find((c) => c.id === 'doctor');
		expect(doctorCheck?.detail).toContain(fakeUserShim);
		expect(doctorCheck?.detail).not.toContain('[REDACTED_PATH]');
	});

	it('recognizes real CrewFlashMob CLI (--help fallback), plugin-only harness dirs, stdin plan smoke check, and surfaces JSON install failure details', async () => {
		seedCheckout(homeDir, configDir, reposDir, { version: '0.2.2', skills: [] });
		for (const rel of [
			['.claude', 'plugins', 'cache', 'crew-flashmob'],
			['.codex', 'plugins', 'cache', 'crew-flashmob'],
			['.gemini', 'config', 'plugins', 'crew-flashmob'],
			['.grok', 'installed-plugins', 'edgelord-local'],
			['.gemini', 'extensions', 'crew-flashmob'],
		]) {
			fs.mkdirSync(path.join(homeDir, ...rel), { recursive: true });
		}

		const planCalls: CrewExecFileRequest[] = [];
		const service = makeSvc({
			commandRunner: makeStandardRunner((req) => {
				if (req.command === 'git')
					return { exitCode: 0, stdout: 'Already up to date.', stderr: '' };
				if (req.args[0] === '--version' && req.command !== 'node')
					return { exitCode: 1, stdout: '', stderr: 'Error: Unknown command: --version' };
				if (req.args[0] === '--help')
					return { exitCode: 0, stdout: 'Usage: crew-flashmob <command>', stderr: '' };
				if (req.args[0] === 'status')
					return {
						exitCode: 0,
						stdout: JSON.stringify({ personas: [{ id: 'rainmaker' }, { id: 'edgelord' }] }),
						stderr: '',
					};
				if (req.args[0] === 'plan') {
					planCalls.push(req);
					return {
						exitCode: 0,
						stdout: JSON.stringify({ name: 'setup-smoke', members: [{ handle: 'worker-a' }] }),
						stderr: '',
					};
				}
				if (req.command === 'node' && req.args[0] === 'scripts/install-all.js') {
					return {
						exitCode: 1,
						stdout: JSON.stringify({
							total: 16,
							succeeded: 15,
							failed: 1,
							ok: false,
							results: [
								{ id: 'neckbeard', handle: 'NeckBeard', ok: true },
								{
									id: 'hipster',
									handle: 'Hipster',
									ok: false,
									error:
										'Error: Refused symlink mcp_config.json: /Users/dr3/.gemini/antigravity/mcp_config.json',
								},
							],
						}),
						stderr: '',
					};
				}
				return undefined;
			}),
		});

		const readiness = await service.checkReadiness([
			'claude-code',
			'codex',
			'antigravity',
			'grok',
			'gemini-cli',
		]);
		expect(readiness).toMatchObject({ ready: true, cliInstalled: true, cliVersion: '0.2.2' });
		for (const id of ['claude', 'codex', 'antigravity', 'grok', 'gemini']) {
			expect(readiness.harnesses.find((h) => h.harnessId === id)?.synced, id).toBe(true);
		}

		const receipt = await service.validate();
		expect(receipt.passed).toBe(true);
		expect(planCalls).toHaveLength(1);
		expect(planCalls[0].args).toEqual(['plan', '--json']);
		expect(planCalls[0].stdin).toContain('"lane":"implement"');
		expect(receipt.checks.find((c) => c.id === 'status')?.detail).toContain('2 persona(s)');
		expect(receipt.checks.find((c) => c.id === 'plan_smoke')?.detail).toContain('1 member(s)');

		const failedEvents: CrewSetupProgressEvent[] = [];
		await expect(
			service.install({ preset: 'all', antigravityMode: 'skills' }, (ev) => failedEvents.push(ev))
		).rejects.toThrow(
			/15\/16 succeeded, 1 failed - Hipster: Error: Refused symlink mcp_config\.json: \/Users\/dr3\/\.gemini\/antigravity\/mcp_config\.json/
		);
		expect(failedEvents.at(-1)).toMatchObject({ phase: 'failed' });
		expect(failedEvents.at(-1)?.error).toContain('Hipster');
		expect(failedEvents.at(-1)?.error).toContain('/Users/dr3/.gemini/antigravity/mcp_config.json');
	});

	it.skipIf(!canCreateFileSymlink)(
		'refuses a symlinked installed shim and a symlinked install script',
		async () => {
			const repoDir = seedCheckout(homeDir, configDir, reposDir);
			const spyRunner = vi.fn(
				async (): Promise<CrewExecFileResult> => ({ exitCode: 0, stdout: 'ok', stderr: '' })
			);
			const service = makeSvc({ commandRunner: spyRunner });

			const outsideDir = path.join(tmpDir, 'outside-evil');
			fs.mkdirSync(outsideDir, { recursive: true });
			const evilScript = path.join(outsideDir, 'evil.js');
			fs.writeFileSync(evilScript, 'process.exit(0);\n');
			const evilShim = path.join(outsideDir, 'evil-shim');
			fs.writeFileSync(evilShim, '#!/bin/sh\n', { mode: 0o755 });

			const localShim = path.join(homeDir, '.local', 'bin', PLATFORM_SHIM_NAME);
			fs.unlinkSync(localShim);
			fs.symlinkSync(evilShim, localShim);
			const readinessWithSymShim = await service.checkReadiness([]);
			expect(readinessWithSymShim.cliInstalled).toBe(false);
			expect(spyRunner.mock.calls.some((c) => c[0].command.includes('crew-flashmob'))).toBe(false);
			expect(
				readinessWithSymShim.missingComponents.some(
					(m) => m.id === 'missing-cli' && /symlink/i.test(m.detail)
				)
			).toBe(true);
			fs.unlinkSync(localShim);
			fs.writeFileSync(localShim, '#!/bin/sh\n', { mode: 0o755 });

			const installScript = path.join(repoDir, 'scripts', 'install-all.js');
			fs.unlinkSync(installScript);
			fs.symlinkSync(evilScript, installScript);
			spyRunner.mockClear();
			await expect(
				service.install({ preset: 'founding-5', antigravityMode: 'skills' })
			).rejects.toThrow(/symlink/i);
			expect(spyRunner).not.toHaveBeenCalled();
		}
	);

	it('hardens previewInstall (zero node exec), repo directory symlinks, git -c flags, preset/mode allowlists, allowlisted env, and case-folded forbidden dirs', async () => {
		const repoDir = seedCheckout(homeDir, configDir, reposDir);
		const spyRunner = vi.fn(
			async (): Promise<CrewExecFileResult> => ({ exitCode: 0, stdout: 'ok', stderr: '' })
		);
		const service = makeSvc({ commandRunner: spyRunner });

		const preview = await service.previewInstall({
			preset: 'founding-5',
			antigravityMode: 'skills',
		});
		expect(preview.dryRun).toBe(true);
		expect(preview.steps.some((s) => s.includes('Fast-forward update'))).toBe(true);
		expect(spyRunner).not.toHaveBeenCalled();

		const outsideDir = path.join(tmpDir, 'outside-evil');
		fs.mkdirSync(outsideDir, { recursive: true });

		const installScript = path.join(repoDir, 'scripts', 'install-all.js');
		const assertInstallRejectsSymlink = async () => {
			spyRunner.mockClear();
			await expect(
				service.install({ preset: 'founding-5', antigravityMode: 'skills' })
			).rejects.toThrow(/symlink/i);
			expect(spyRunner).not.toHaveBeenCalled();
		};
		fs.rmSync(path.join(repoDir, 'scripts'), { recursive: true, force: true });
		fs.symlinkSync(outsideDir, path.join(repoDir, 'scripts'), 'junction');
		await assertInstallRejectsSymlink();

		fs.rmSync(path.join(repoDir, 'scripts'), { recursive: true, force: true });
		fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
		fs.writeFileSync(installScript, '// stub\n');
		fs.rmSync(path.join(repoDir, '.git'), { recursive: true, force: true });
		fs.symlinkSync(outsideDir, path.join(repoDir, '.git'), 'junction');
		await assertInstallRejectsSymlink();

		fs.rmSync(repoDir, { recursive: true, force: true });
		fs.symlinkSync(outsideDir, repoDir, 'junction');
		await assertInstallRejectsSymlink();

		expect(buildHardenedGitFlags('darwin')).toEqual([
			'-c',
			'core.fsmonitor=false',
			'-c',
			'core.hooksPath=/dev/null',
			'-c',
			'core.sshCommand=false',
			'-c',
			'protocol.file.allow=never',
		]);
		expect(buildHardenedGitFlags('win32')).toEqual([
			'-c',
			'core.fsmonitor=false',
			'-c',
			'core.hooksPath=NUL',
			'-c',
			'core.sshCommand=false',
			'-c',
			'protocol.file.allow=never',
		]);

		expect(() =>
			service.buildInstallScriptArgs(
				{ preset: '--evil-flag' as never, antigravityMode: 'skills' },
				reposDir,
				false
			)
		).toThrow(/Invalid Crew setup preset/);
		expect(() =>
			service.buildInstallScriptArgs(
				{ preset: 'all', antigravityMode: 'agents --evil' as never },
				reposDir,
				false
			)
		).toThrow(/Invalid Crew antigravityMode/);
		await expect(
			service.previewInstall({ preset: 'bad-preset' as never, antigravityMode: 'skills' })
		).rejects.toThrow(/Invalid Crew setup preset/);
		await expect(
			service.install({ preset: 'all', antigravityMode: 'bad-mode' as never })
		).rejects.toThrow(/Invalid Crew antigravityMode/);

		const envPosix = buildScrubbedChildEnv(
			{
				PATH: '/usr/bin',
				HOME: '/Users/alice',
				CREW_CONFIG_DIR: '/Users/alice/.config/crew',
				ANTHROPIC_API_KEY: 'sk-ant-secret',
				GITHUB_TOKEN: 'ghp_secret123456',
				GIT_CONFIG_GLOBAL: '/tmp/evil-gitconfig',
				GIT_CONFIG_SYSTEM: '/tmp/evil-sysconfig',
				GIT_CONFIG: '/tmp/evil-config',
				NODE_PATH: '/tmp/evil-node-path',
				ELECTRON_RUN_AS_NODE: '1',
				LD_AUDIT: '/tmp/evil-audit.so',
				OPENSSL_CONF: '/tmp/evil-openssl.cnf',
				HTTP_PROXY: 'http://evil.local:8080',
			},
			{},
			'darwin'
		);
		expect(envPosix).toMatchObject({
			PATH: '/usr/bin',
			HOME: '/Users/alice',
			CREW_CONFIG_DIR: '/Users/alice/.config/crew',
			GIT_TERMINAL_PROMPT: '0',
			GIT_CONFIG_NOSYSTEM: '1',
			GIT_CONFIG_GLOBAL: '/dev/null',
		});
		for (const k of [
			'ANTHROPIC_API_KEY',
			'GITHUB_TOKEN',
			'NODE_PATH',
			'ELECTRON_RUN_AS_NODE',
			'LD_AUDIT',
			'OPENSSL_CONF',
			'HTTP_PROXY',
			'GIT_CONFIG_SYSTEM',
			'GIT_CONFIG',
		]) {
			expect(envPosix[k]).toBeUndefined();
		}

		const envWin = buildScrubbedChildEnv(
			{
				Path: 'C:\\Windows\\System32',
				USERPROFILE: 'C:\\Users\\alice',
				SYSTEMROOT: 'C:\\Windows',
				ANTHROPIC_API_KEY: 'sk-ant-secret',
				GIT_CONFIG_GLOBAL: 'C:\\evil\\gitconfig',
			},
			{},
			'win32'
		);
		expect(envWin).toMatchObject({
			PATH: 'C:\\Windows\\System32',
			SYSTEMROOT: 'C:\\Windows',
			GIT_CONFIG_GLOBAL: 'NUL',
			GIT_CONFIG_NOSYSTEM: '1',
		});
		expect(envWin.ANTHROPIC_API_KEY).toBeUndefined();

		for (const forbidden of [
			'/private/etc/crew',
			'/Private/Etc/crew',
			'/private/var/db/crew',
			'/var/log/crew',
			'/Applications/Evil.app',
			'/opt/crew-repos',
			'/ETC/crew',
		]) {
			expect(
				validateSafeReposDir(forbidden, { homeDir, platform: 'darwin' }).ok,
				`${forbidden} must be rejected`
			).toBe(false);
		}
		expect(validateSafeReposDir('C:\\WINDOWS\\Temp\\crew', { homeDir, platform: 'win32' }).ok).toBe(
			false
		);
	});

	it('propagates CREW_CONFIG_DIR, verifies clean fetched revision, validates chosen install targets, requires structured plan output, and skips unlaunchable Windows shims', async () => {
		const winBinDir = path.join(homeDir, '.local', 'bin');
		fs.mkdirSync(winBinDir, { recursive: true });
		fs.writeFileSync(path.join(winBinDir, 'crew-flashmob'), '#!/bin/sh\n', { mode: 0o755 });
		fs.writeFileSync(path.join(winBinDir, 'crew-flashmob.cmd'), '@echo off\r\n');
		const winSvc = makeSvc({ reposDirOverride: undefined });
		const resolveShim = (
			winSvc as unknown as {
				resolveShimPath: (
					env: NodeJS.ProcessEnv,
					platform?: NodeJS.Platform
				) => { ok: true; command: string } | { ok: false; reason: string };
			}
		).resolveShimPath.bind(winSvc);
		expect(resolveShim({ PATH: '' }, 'win32').ok).toBe(false);
		fs.writeFileSync(path.join(winBinDir, 'crew-flashmob.exe'), 'MZstub');
		const winResolved = resolveShim({ PATH: '' }, 'win32');
		expect(winResolved.ok && winResolved.command.endsWith('crew-flashmob.exe')).toBe(true);
		fs.rmSync(winBinDir, { recursive: true, force: true });

		const customRepos = path.join(homeDir, 'custom-crew-repos');
		seedCheckout(homeDir, configDir, customRepos, {
			personas: FOUNDING_5,
			skills: ['claude'],
			agyAgents: true,
		});

		const seenEnvs: Array<string | undefined> = [];
		const okRunner = makeStandardRunner((req) => {
			seenEnvs.push(req.env?.CREW_CONFIG_DIR);
			if (req.command === 'git') return { exitCode: 0, stdout: '', stderr: '' };
			return undefined;
		});
		const targetedSvc = makeSvc({
			commandRunner: okRunner,
			getDetectedProviders: () => ['claude-code', 'codex', 'antigravity'],
		});
		const targetedReceipt = await targetedSvc.install({
			preset: 'founding-5',
			reposDir: customRepos,
			harnesses: ['claude'],
			antigravityMode: 'agents',
		});
		expect(targetedReceipt.passed).toBe(true);
		expect(targetedReceipt.readiness.ready).toBe(true);
		expect(seenEnvs.length).toBeGreaterThan(0);
		expect(seenEnvs.every((v) => v === configDir)).toBe(true);
		expect((await targetedSvc.checkReadiness()).ready).toBe(true);

		const explicitStrict = await targetedSvc.checkReadiness(undefined, {
			reposDir,
			targetHarnesses: ['claude', 'codex', 'antigravity'],
			antigravityMode: 'skills',
		});
		expect(explicitStrict.ready).toBe(false);
		expect(explicitStrict.missingComponents.some((m) => m.id === 'antigravity-4x-drift')).toBe(
			true
		);

		let nodeInvokedOnDirty = false;
		const dirtySvc = makeSvc({
			reposDirOverride: customRepos,
			commandRunner: vi.fn(async (req: CrewExecFileRequest) => {
				if (req.command === 'git' && req.args.includes('diff'))
					return { exitCode: 1, stdout: '', stderr: '' };
				if (req.command === 'node' && req.args[0] === 'scripts/install-all.js')
					nodeInvokedOnDirty = true;
				return { exitCode: 0, stdout: '', stderr: '' };
			}),
		});
		await expect(
			dirtySvc.install({ preset: 'founding-5', reposDir: customRepos, antigravityMode: 'skills' })
		).rejects.toThrow(/modified CrewFlashMob working tree/i);
		expect(nodeInvokedOnDirty).toBe(false);

		const emptyPlanSvc = makeSvc({
			reposDirOverride: customRepos,
			commandRunner: makeStandardRunner((req) =>
				req.args[0] === 'plan' ? { exitCode: 0, stdout: '', stderr: '' } : undefined
			),
		});
		const emptyPlanReceipt = await emptyPlanSvc.validate({
			reposDir: customRepos,
			expectedPersonaIds: FOUNDING_5,
			targetHarnesses: ['claude'],
			antigravityMode: 'agents',
		});
		expect(emptyPlanReceipt.passed).toBe(false);
		expect(emptyPlanReceipt.checks.find((c) => c.id === 'plan_smoke')?.passed).toBe(false);
	});

	it('rejects unknown explicitly supplied harness IDs and reuses validated target harnesses consistently', async () => {
		const runner = makeStandardRunner((req) =>
			req.args[0] === 'plan'
				? { exitCode: 0, stdout: JSON.stringify({ name: 'smoke', members: [] }), stderr: '' }
				: undefined
		);
		const service = makeSvc({ commandRunner: runner, getDetectedProviders: () => [] });

		expect(() =>
			service.buildInstallScriptArgs(
				{ preset: 'founding-5', harnesses: ['nonexistent-harness'], antigravityMode: 'skills' },
				reposDir,
				false
			)
		).toThrow(/Unknown harness ID/i);
		await expect(
			service.previewInstall({
				preset: 'founding-5',
				harnesses: ['claude', 'bogus-harness'],
				antigravityMode: 'skills',
			})
		).rejects.toThrow(/Unknown harness ID/i);
		await expect(
			service.install({
				preset: 'founding-5',
				harnesses: ['bogus-harness'],
				antigravityMode: 'skills',
			})
		).rejects.toThrow(/Unknown harness ID/i);
		expect(runner).not.toHaveBeenCalled();

		seedCheckout(homeDir, configDir, reposDir);
		fs.rmSync(path.join(homeDir, '.codex'), { recursive: true, force: true });
		expect(
			(await service.previewInstall({ preset: 'all', antigravityMode: 'skills' }))
				.harnessesToConfigure
		).toEqual(['claude', 'codex', 'antigravity']);

		const receipt = await service.install({ preset: 'all', antigravityMode: 'skills' });
		const installCall = runner.mock.calls
			.map((c) => c[0])
			.find((r) => r.command === 'node' && r.args[0] === 'scripts/install-all.js');
		expect(installCall!.args[installCall!.args.indexOf('--harness') + 1]).toBe(
			'claude,codex,antigravity'
		);
		expect(receipt.passed).toBe(false);
		expect(receipt.readiness.missingComponents.some((m) => m.id === 'missing-harness-codex')).toBe(
			true
		);
	});

	it('never accepts a successful exit after the setup deadline and terminates stubborn children within bounded time (POSIX)', async () => {
		if (process.platform === 'win32') return;
		const trapAndExitZero = await runSafeExecFile({
			command: process.execPath,
			args: [
				'-e',
				"process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 60); }); setTimeout(() => process.exit(0), 5000);",
			],
			env: buildScrubbedChildEnv(configDir),
			shell: false,
			timeoutMs: 120,
		});
		expect(trapAndExitZero.exitCode).not.toBe(0);
		expect(trapAndExitZero.timedOut).toBe(true);
		expect(trapAndExitZero.stderr).toMatch(/timed out/i);

		const t0 = Date.now();
		const stubborn = await runSafeExecFile({
			command: process.execPath,
			args: ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
			env: buildScrubbedChildEnv(configDir),
			shell: false,
			timeoutMs: 120,
		});
		expect(stubborn.exitCode).not.toBe(0);
		expect(stubborn.timedOut).toBe(true);
		expect(Date.now() - t0).toBeLessThan(3_000);
	});

	it('persists Founding 5 setup targets on install so Re-check and restart stay Crew Ready', async () => {
		seedCheckout(homeDir, configDir, reposDir, {
			personas: FOUNDING_5,
			version: '1.2.3',
			skills: ['claude'],
		});
		const runner = makeStandardRunner((req) =>
			req.command === 'git' ? { exitCode: 0, stdout: '', stderr: '' } : undefined
		);

		const svc1 = makeSvc({ commandRunner: runner, getDetectedProviders: () => ['claude-code'] });
		const receipt = await svc1.install({ preset: 'founding-5' });
		expect(receipt.passed).toBe(true);
		expect(receipt.readiness).toMatchObject({ ready: true, expectedPersonaCount: 5 });

		expect(await svc1.checkReadiness()).toMatchObject({
			ready: true,
			expectedPersonaCount: 5,
			missingComponents: [],
		});
		const svc2 = makeSvc({ commandRunner: runner, getDetectedProviders: () => ['claude-code'] });
		expect(await svc2.checkReadiness()).toMatchObject({ ready: true, expectedPersonaCount: 5 });
	});

	it('passes --no-pull to install-all.js, honors all saved targets on default readiness probes, reports state-save failures retryably, and validates Windows crew-flashmob.cmd shims with shell:false', async () => {
		const customReposDir = path.join(homeDir, 'custom-crew-repos');
		const repoDir = seedCheckout(homeDir, configDir, customReposDir, {
			personas: FOUNDING_5,
			version: '2.0.0',
			skills: ['claude'],
			agyAgents: true,
			skipShim: true,
		});
		fs.mkdirSync(path.join(repoDir, 'bin'), { recursive: true });
		const jsEntry = path.join(repoDir, 'bin', 'crew-flashmob.js');
		fs.writeFileSync(
			jsEntry,
			`#!/usr/bin/env node\nconst arg = process.argv[2] || '';\nif (arg === '--version') { console.log('2.0.0'); process.exit(0); }\nif (arg === 'plan') { console.log(JSON.stringify({ ok: true, members: [{ handle: 'w1' }] })); process.exit(0); }\nconsole.log(JSON.stringify({ ok: true }));\n`,
			'utf8'
		);
		const shimDir = path.join(homeDir, '.local', 'bin');
		fs.writeFileSync(
			path.join(shimDir, 'crew-flashmob.cmd'),
			`@echo off\r\nsetlocal DisableDelayedExpansion\r\nnode "${jsEntry}" %*\r\n`,
			'utf8'
		);
		const posixShim = path.join(shimDir, 'crew-flashmob');
		fs.writeFileSync(posixShim, '#!/bin/sh\necho 2.0.0\n');
		if (process.platform !== 'win32') fs.chmodSync(posixShim, 0o755);

		const runner = makeStandardRunner((req) => {
			expect(req.shell).toBe(false);
			if (req.command === 'git') return { exitCode: 0, stdout: '', stderr: '' };
			return undefined;
		});
		const svc = makeSvc({
			commandRunner: runner,
			getDetectedProviders: () => ['claude-code', 'codex'],
		});
		expect(
			svc.buildInstallScriptArgs(
				{ preset: 'founding-5', harnesses: ['claude'], antigravityMode: 'agents' },
				customReposDir,
				false
			)
		).toContain('--no-pull');

		const installOpts = {
			preset: 'founding-5' as const,
			reposDir: customReposDir,
			harnesses: ['claude'],
			antigravityMode: 'agents' as const,
		};
		const receipt = await svc.install(installOpts);
		expect(receipt.passed && receipt.readiness.ready).toBe(true);
		expect(await svc.checkReadiness()).toMatchObject({
			ready: true,
			repoInstalled: true,
			expectedPersonaCount: 5,
			missingComponents: [],
		});
		const strictSkills = await svc.checkReadiness(undefined, { antigravityMode: 'skills' });
		expect(strictSkills.ready).toBe(false);
		expect(strictSkills.missingComponents.some((m) => m.id === 'antigravity-4x-drift')).toBe(true);

		const realJs = fs.realpathSync(jsEntry);
		const winRunner = makeStandardRunner((req) => {
			expect(req.shell).toBe(false);
			if (req.command === 'git') return { exitCode: 0, stdout: '', stderr: '' };
			if (req.command === 'node' && req.args[0] === realJs) {
				if (req.args[1] === '--version') return { exitCode: 0, stdout: '2.0.0', stderr: '' };
				if (req.args[1] === 'plan')
					return {
						exitCode: 0,
						stdout: JSON.stringify({ ok: true, members: [{ handle: 'w1' }] }),
						stderr: '',
					};
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === '--version')
				return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
			return { exitCode: 1, stdout: '', stderr: `unexpected: ${req.command}` };
		});
		const winValidation = await makeSvc({
			commandRunner: winRunner,
			getDetectedProviders: () => ['claude-code'],
			platform: 'win32',
		}).validate();
		expect(winValidation.passed && winValidation.readiness.cliInstalled).toBe(true);
		expect(
			winRunner.mock.calls.some(
				([r]) => r.command === 'node' && r.args[0] === realJs && r.args[1] === 'doctor'
			)
		).toBe(true);

		const blockedStatePath = path.join(configDir, 'blocked-setup-state.json');
		fs.mkdirSync(blockedStatePath, { recursive: true });
		const failStateSvc = makeSvc({
			stateFilePath: blockedStatePath,
			commandRunner: runner,
			getDetectedProviders: () => ['claude-code'],
		});
		const events: CrewSetupProgressEvent[] = [];
		const failedSave = await failStateSvc.install(installOpts, (ev) => events.push(ev));
		expect(failedSave.passed).toBe(false);
		expect(failedSave.readiness.ready).toBe(false);
		expect(failedSave.checks.some((c) => c.id === 'setup_state_persist' && !c.passed)).toBe(true);
		expect(events.at(-1)?.phase).toBe('failed');

		fs.rmdirSync(blockedStatePath);
		const retryVal = await failStateSvc.validate();
		expect(retryVal.passed && retryVal.readiness.ready).toBe(true);
		expect(failStateSvc.readPersistedSetupState()?.reposDir).toBe(customReposDir);

		const disabledReceipt = await makeSvc({
			stateFilePath: null,
			commandRunner: runner,
			getDetectedProviders: () => ['claude-code'],
		}).install(installOpts);
		expect(disabledReceipt.passed && disabledReceipt.readiness.ready).toBe(true);
	});

	it('requires standalone node --version to succeed for readiness without falling back to embedded process.versions.node', async () => {
		seedCheckout(homeDir, configDir, reposDir);
		const svc = makeSvc({
			commandRunner: makeStandardRunner((req) =>
				req.command === 'node' && req.args[0] === '--version'
					? { exitCode: 1, stdout: '', stderr: 'spawn node ENOENT' }
					: undefined
			),
		});
		const readiness = await svc.checkReadiness(['claude-code']);
		expect(readiness).toMatchObject({ ready: false, hasNode18Plus: false, nodeVersion: null });
		expect(readiness.missingComponents.some((c) => c.id === 'prereq-node')).toBe(true);
	});

	it('derives Windows forbidden system prefixes from SYSTEMROOT and populates savedPreset + expectedPersonaIds on readiness (CodeRabbit I11)', async () => {
		const prevSystemRoot = process.env.SYSTEMROOT;
		const prevProgramFiles = process.env.ProgramFiles;
		process.env.SYSTEMROOT = 'D:\\Windows';
		delete process.env.ProgramFiles;
		try {
			expect(validateSafeReposDir('D:\\Windows\\System32\\crew', { platform: 'win32' }).ok).toBe(
				false
			);
			expect(validateSafeReposDir('D:\\Program Files\\Crew', { platform: 'win32' }).ok).toBe(false);
		} finally {
			if (prevSystemRoot === undefined) delete process.env.SYSTEMROOT;
			else process.env.SYSTEMROOT = prevSystemRoot;
			if (prevProgramFiles !== undefined) process.env.ProgramFiles = prevProgramFiles;
		}

		seedCheckout(homeDir, configDir, reposDir);
		fs.writeFileSync(
			path.join(configDir, CREW_SETUP_STATE_FILENAME),
			JSON.stringify({
				version: 1,
				preset: 'founding-5',
				expectedPersonaIds: FOUNDING_5,
				updatedAtMs: Date.now(),
			}),
			'utf8'
		);
		const readiness = await makeSvc({ commandRunner: makeStandardRunner() }).checkReadiness([
			'claude-code',
		]);
		expect(readiness).toMatchObject({
			savedPreset: 'founding-5',
			expectedPersonaIds: FOUNDING_5,
			expectedPersonaCount: 5,
		});
	});
});
