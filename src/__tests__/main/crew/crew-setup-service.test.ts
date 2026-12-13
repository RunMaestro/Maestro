import * as fs from 'node:fs';
import * as os from 'node:os';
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
} from '../../../main/crew/crew-setup-service';
import { CREW_PUBLIC_PERSONA_IDS } from '../../../shared/crew/constants';
import type { CrewSetupProgressEvent } from '../../../shared/crew/types';

const PLATFORM_SHIM_NAME = process.platform === 'win32' ? 'crew-flashmob.exe' : 'crew-flashmob';

function populateReadyEnvironment(homeDir: string, configDir: string, reposDir: string): void {
	// 1. CrewFlashMob repo checkout with scripts/install-all.js
	const repoDir = path.join(reposDir, 'CrewFlashMob');
	fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
	fs.writeFileSync(path.join(repoDir, 'scripts', 'install-all.js'), '// stub\n');

	// 2. ~/.local/bin/crew-flashmob shim (platform-launchable)
	const binDir = path.join(homeDir, '.local', 'bin');
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(path.join(binDir, PLATFORM_SHIM_NAME), '#!/bin/sh\n', { mode: 0o755 });

	// 3. $CREW_CONFIG_DIR/registry.json with all 15 public personas
	fs.mkdirSync(configDir, { recursive: true });
	fs.writeFileSync(
		path.join(configDir, 'registry.json'),
		JSON.stringify({
			personas: CREW_PUBLIC_PERSONA_IDS.map((id) => ({ id, version: '1.0.0' })),
		})
	);

	// 4. Harness skills directories for claude & antigravity (1x skills mode, zero 4x drift)
	const claudeSkills = path.join(homeDir, '.claude', 'skills');
	fs.mkdirSync(claudeSkills, { recursive: true });
	fs.writeFileSync(path.join(claudeSkills, 'rainmaker.md'), '# rainmaker');

	const agySkills = path.join(homeDir, '.gemini', 'antigravity', 'skills');
	fs.mkdirSync(agySkills, { recursive: true });
	fs.writeFileSync(path.join(agySkills, 'rainmaker.md'), '# rainmaker');
}

describe('CrewSetupService (Enablement Readiness & Host-Owned One-Click Installer)', () => {
	let tmpDir: string;
	let homeDir: string;
	let configDir: string;
	let reposDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-setup-test-'));
		homeDir = path.join(tmpDir, 'home');
		configDir = path.join(tmpDir, 'crew-config');
		reposDir = path.join(homeDir, '.local', 'share', 'crew-flashmob', 'repos');
		fs.mkdirSync(homeDir, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('detects all missing components, partial missing personas/harnesses + Antigravity 4x drift, and ready state (ledger.db optional)', async () => {
		// Case 1: Everything missing
		const failingRunner = vi.fn(
			async (): Promise<CrewExecFileResult> => ({ exitCode: 1, stdout: '', stderr: 'not found' })
		);
		const svcMissing = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: failingRunner,
		});
		const allMissing = await svcMissing.checkReadiness(['claude-code', 'antigravity']);
		expect(allMissing.ready).toBe(false);
		expect(allMissing.hasGit).toBe(false);
		expect(allMissing.cliInstalled).toBe(false);
		expect(allMissing.repoInstalled).toBe(false);
		const missingKinds = new Set(allMissing.missingComponents.map((m) => m.kind));
		expect(missingKinds.has('prereq')).toBe(true);
		expect(missingKinds.has('cli')).toBe(true);
		expect(missingKinds.has('repo')).toBe(true);
		expect(missingKinds.has('persona')).toBe(true);
		expect(missingKinds.has('harness')).toBe(true);

		// Case 2: Partial install (only Founding 5 installed, antigravity 4x custom-agent drift present)
		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(
			path.join(configDir, 'registry.json'),
			JSON.stringify({
				personas: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'].map((id) => ({
					id,
					version: '1.0.0',
				})),
			})
		);
		const legacyAgentsDir = path.join(homeDir, '.gemini', 'antigravity', 'agents');
		fs.mkdirSync(legacyAgentsDir, { recursive: true });
		fs.writeFileSync(path.join(legacyAgentsDir, 'edgelord.md'), '# 4x legacy custom agent');

		const okRunner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			expect(req.shell).toBe(false);
			if (req.command === 'git') return { exitCode: 0, stdout: 'git version 2.45.0', stderr: '' };
			if (req.command === 'node') return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
			return { exitCode: 0, stdout: '1.2.0', stderr: '' };
		});

		const svcPartial = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: okRunner,
		});
		const partial = await svcPartial.checkReadiness(['claude-code', 'antigravity']);
		expect(partial.ready).toBe(false);
		expect(partial.antigravityDriftDetected).toBe(true);
		expect(partial.missingComponents.some((m) => m.kind === 'antigravity_drift')).toBe(true);
		expect(partial.missingComponents.some((m) => m.id === 'missing-personas-partial')).toBe(true);

		// Case 3: Ready state (remove 4x drift, populate all 15 personas & synced skills; ledger.db still absent!)
		fs.rmSync(legacyAgentsDir, { recursive: true, force: true });
		populateReadyEnvironment(homeDir, configDir, reposDir);
		const ready = await svcPartial.checkReadiness(['claude-code', 'antigravity']);
		expect(ready.ready).toBe(true);
		expect(ready.antigravityDriftDetected).toBe(false);
		expect(ready.ledgerDbPresent).toBe(false); // Informational only -> never blocks ready!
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

		// Symlinked reposDir rejected
		const outside = path.join(tmpDir, 'outside-target');
		fs.mkdirSync(outside, { recursive: true });
		const symlinkRepos = path.join(homeDir, 'symlink-repos');
		fs.symlinkSync(outside, symlinkRepos);
		const symCheck = validateSafeReposDir(symlinkRepos, { homeDir });
		expect(symCheck.ok).toBe(false);
		if (!symCheck.ok) expect(symCheck.reason).toMatch(/symlink/i);

		// System path rejected
		const sysCheck = validateSafeReposDir('/etc/crew-repos', { homeDir, platform: 'darwin' });
		expect(sysCheck.ok).toBe(false);
		if (!sysCheck.ok) expect(sysCheck.reason).toMatch(/system path/i);

		// Dangerous loader/hook env vars stripped
		const scrubbed = buildScrubbedChildEnv({
			PATH: '/usr/bin',
			LD_PRELOAD: '/tmp/evil.so',
			DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
			NODE_OPTIONS: '--require /tmp/pwn.js',
			GIT_SSH_COMMAND: 'sh -c evil',
			GIT_CONFIG_KEY_0: 'core.fsmonitor',
		});
		expect(scrubbed.PATH).toBe('/usr/bin');
		expect(scrubbed.GIT_TERMINAL_PROMPT).toBe('0');
		expect(scrubbed.LD_PRELOAD).toBeUndefined();
		expect(scrubbed.DYLD_INSERT_LIBRARIES).toBeUndefined();
		expect(scrubbed.NODE_OPTIONS).toBeUndefined();
		expect(scrubbed.GIT_SSH_COMMAND).toBeUndefined();
		expect(scrubbed.GIT_CONFIG_KEY_0).toBeUndefined();
	});

	it('enforces shell:false fixed argv, Antigravity 1x skills default, --dry-run preview, and post-install doctor/status/plan validation', async () => {
		populateReadyEnvironment(homeDir, configDir, reposDir);
		const captured: CrewExecFileRequest[] = [];

		const runner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			captured.push(req);
			expect(req.shell).toBe(false);
			if (req.command === 'git') {
				return { exitCode: 0, stdout: 'Already up to date.', stderr: '' };
			}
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
			if (req.command === 'node' && req.args[0] === '--version') {
				return { exitCode: 0, stdout: 'v22.4.0', stderr: '' };
			}
			if (req.args[0] === 'doctor') {
				return {
					exitCode: 0,
					stdout: JSON.stringify({ ok: true, summary: 'doctor clean' }),
					stderr: '',
				};
			}
			if (req.args[0] === 'status') {
				return {
					exitCode: 0,
					stdout: JSON.stringify({ ok: true, summary: '15 personas' }),
					stderr: '',
				};
			}
			if (req.args[0] === 'plan') {
				return {
					exitCode: 0,
					stdout: JSON.stringify({ ok: true, summary: 'plan ok' }),
					stderr: '',
				};
			}
			return { exitCode: 0, stdout: '1.0.0', stderr: '' };
		});

		const service = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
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

		// Preview computes host-owned plan purely in TypeScript and NEVER spawns `node`
		const plan = await service.previewInstall({
			preset: 'all',
			antigravityMode: 'skills',
		});
		expect(plan.dryRun).toBe(true);
		expect(plan.personasToInstall).toEqual([...CREW_PUBLIC_PERSONA_IDS]);
		expect(plan.harnessesToConfigure).toEqual(['claude', 'antigravity']);
		expect(captured).toHaveLength(0);

		// Full install with progress phases + post-install validation
		const phases: CrewSetupProgressEvent['phase'][] = [];
		const receipt = await service.install({ preset: 'all', antigravityMode: 'skills' }, (ev) =>
			phases.push(ev.phase)
		);

		const gitCall = captured.find((r) => r.command === 'git');
		expect(gitCall).toBeDefined();
		expect(gitCall?.args).toContain('core.fsmonitor=false');
		expect(gitCall?.args).toContain('core.sshCommand=false');
		expect(gitCall?.args).toContain('protocol.file.allow=never');
		const installCall = captured.find(
			(r) => r.command === 'node' && r.args[0] === 'scripts/install-all.js'
		);
		expect(installCall).toBeDefined();
		expect(installCall?.args).toContain('--antigravity-mode=skills');
		expect(installCall?.args).toContain('--json');

		expect(receipt.passed).toBe(true);
		expect(receipt.checks.map((c) => c.id)).toEqual([
			'doctor',
			'status',
			'plan_smoke',
			'chaos_drill',
		]);
		expect(phases).toContain('checking');
		expect(phases).toContain('downloading');
		expect(phases).toContain('installing_personas');
		expect(phases).toContain('validating');
		expect(phases[phases.length - 1]).toBe('ready');
	});

	it('enforces single-flight mutex and cancels cleanly via AbortController', async () => {
		let resolveBlocking!: (val: CrewExecFileResult) => void;
		let receivedSignal: AbortSignal | undefined;
		let markGitEntered!: () => void;
		const gitEntered = new Promise<void>((resolve) => {
			markGitEntered = resolve;
		});

		const blockingRunner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			if (req.command === 'git') {
				receivedSignal = req.signal;
				markGitEntered();
				return new Promise<CrewExecFileResult>((resolvePromise) => {
					resolveBlocking = resolvePromise;
					req.signal?.addEventListener('abort', () => {
						resolvePromise({ exitCode: 1, stdout: '', stderr: 'aborted', cancelled: true });
					});
				});
			}
			return { exitCode: 0, stdout: 'ok', stderr: '' };
		});

		const service = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: blockingRunner,
		});

		const phases: CrewSetupProgressEvent['phase'][] = [];
		const firstInstall = service.install(
			{ preset: 'founding-5', antigravityMode: 'skills' },
			(ev) => phases.push(ev.phase)
		);

		// Wait deterministically until git command starts instead of sleeping on a real timer
		await gitEntered;
		expect(service.isInstallInFlight()).toBe(true);

		// Concurrent install rejected by single-flight mutex
		await expect(service.install({ preset: 'all', antigravityMode: 'skills' })).rejects.toThrow(
			/already in progress/i
		);

		// Cancel via AbortController
		expect(service.cancelInstall()).toEqual({ cancelled: true });
		expect(receivedSignal?.aborted).toBe(true);
		await expect(firstInstall).rejects.toThrow(/cancelled/i);
		expect(phases).toContain('cancelled');
		expect(service.isInstallInFlight()).toBe(false);
		expect(service.cancelInstall()).toEqual({ cancelled: false });

		void resolveBlocking;
	});

	it('preserves local installation paths in setup logs, errors, and dry-run plans while still scrubbing secrets', async () => {
		const fakeUserRepo = '/Users/alice/.local/share/crew-flashmob/repos/CrewFlashMob';
		const fakeUserShim = '/Users/alice/.local/bin/crew-flashmob';

		const runner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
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
			if (req.command === 'node' && req.args[0] === '--version') {
				return { exitCode: 0, stdout: 'v22.4.0', stderr: '' };
			}
			if (req.args[0] === 'doctor' || req.args[0] === 'status' || req.args[0] === 'plan') {
				return {
					exitCode: 0,
					stdout: JSON.stringify({ ok: true, summary: `Verified shim at ${fakeUserShim}` }),
					stderr: '',
				};
			}
			return { exitCode: 0, stdout: '1.0.0', stderr: '' };
		});

		const service = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: runner,
		});

		// Pre-clone preview shows full target install path
		const plan = await service.previewInstall({ preset: 'founding-5', antigravityMode: 'skills' });
		expect(plan.steps[0]).toContain(path.join(reposDir, 'CrewFlashMob'));
		expect(plan.steps[0]).not.toContain('[REDACTED_PATH]');

		// Install logTail preserves installation paths and scrubs credentials
		const events: CrewSetupProgressEvent[] = [];
		const receipt = await service.install(
			{ preset: 'founding-5', antigravityMode: 'skills' },
			(ev) => events.push(ev)
		);
		const allLogLines = events.flatMap((e) => e.logTail).join('\n');
		expect(allLogLines).toContain(`Cloning into '${fakeUserRepo}'...`);
		expect(allLogLines).toContain(`Installed shim at ${fakeUserShim}`);
		expect(allLogLines).not.toContain('[REDACTED_PATH]');
		expect(allLogLines).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
		expect(allLogLines).toContain('[REDACTED_API_KEY]');

		// Validation check details also keep local install paths readable
		const doctorCheck = receipt.checks.find((c) => c.id === 'doctor');
		expect(doctorCheck?.detail).toContain(fakeUserShim);
		expect(doctorCheck?.detail).not.toContain('[REDACTED_PATH]');
	});

	it('recognizes real CrewFlashMob CLI (--help fallback), plugin-only harness dirs, stdin plan smoke check, and surfaces JSON install failure details', async () => {
		// Populate real plugin-only layout (no ~/.claude/skills or ~/.gemini/antigravity/skills)
		const repoDir = path.join(reposDir, 'CrewFlashMob');
		fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
		fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
		fs.writeFileSync(path.join(repoDir, 'scripts', 'install-all.js'), '// stub\n');
		fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ version: '0.2.2' }));
		fs.mkdirSync(path.join(homeDir, '.local', 'bin'), { recursive: true });
		fs.writeFileSync(path.join(homeDir, '.local', 'bin', PLATFORM_SHIM_NAME), '#!/bin/sh\n', {
			mode: 0o755,
		});
		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(
			path.join(configDir, 'registry.json'),
			JSON.stringify({
				personas: CREW_PUBLIC_PERSONA_IDS.map((id) => ({ id, version: '1.0.0' })),
			})
		);
		fs.mkdirSync(path.join(homeDir, '.claude', 'plugins', 'cache', 'crew-flashmob'), {
			recursive: true,
		});
		fs.mkdirSync(path.join(homeDir, '.codex', 'plugins', 'cache', 'crew-flashmob'), {
			recursive: true,
		});
		fs.mkdirSync(path.join(homeDir, '.gemini', 'config', 'plugins', 'crew-flashmob'), {
			recursive: true,
		});
		fs.mkdirSync(path.join(homeDir, '.grok', 'installed-plugins', 'edgelord-local'), {
			recursive: true,
		});
		fs.mkdirSync(path.join(homeDir, '.gemini', 'extensions', 'crew-flashmob'), {
			recursive: true,
		});

		const planCalls: CrewExecFileRequest[] = [];
		const runner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			if (req.command === 'git') return { exitCode: 0, stdout: 'Already up to date.', stderr: '' };
			if (req.command === 'node' && req.args[0] === '--version') {
				return { exitCode: 0, stdout: 'v22.10.0', stderr: '' };
			}
			if (req.args[0] === '--version') {
				return { exitCode: 1, stdout: '', stderr: 'Error: Unknown command: --version' };
			}
			if (req.args[0] === '--help') {
				return { exitCode: 0, stdout: 'Usage: crew-flashmob <command>', stderr: '' };
			}
			if (req.args[0] === 'doctor') {
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
			}
			if (req.args[0] === 'status') {
				return {
					exitCode: 0,
					stdout: JSON.stringify({ personas: [{ id: 'rainmaker' }, { id: 'edgelord' }] }),
					stderr: '',
				};
			}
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
			return { exitCode: 0, stdout: '', stderr: '' };
		});

		const service = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: runner,
		});

		// 1. Readiness recognizes CLI via --help fallback & all 5 plugin-only harnesses
		const readiness = await service.checkReadiness([
			'claude-code',
			'codex',
			'antigravity',
			'grok',
			'gemini-cli',
		]);
		expect(readiness.ready).toBe(true);
		expect(readiness.cliInstalled).toBe(true);
		expect(readiness.cliVersion).toBe('0.2.2');
		for (const id of ['claude', 'codex', 'antigravity', 'grok', 'gemini']) {
			expect(readiness.harnesses.find((h) => h.harnessId === id)?.synced, id).toBe(true);
		}

		// 2. Validate pipes valid JSON stdin to `plan --json` (without unknown `--dry-run`)
		const receipt = await service.validate();
		expect(receipt.passed).toBe(true);
		expect(planCalls).toHaveLength(1);
		expect(planCalls[0].args).toEqual(['plan', '--json']);
		expect(planCalls[0].stdin).toContain('"lane":"implement"');
		expect(receipt.checks.find((c) => c.id === 'status')?.detail).toContain('2 persona(s)');
		expect(receipt.checks.find((c) => c.id === 'plan_smoke')?.detail).toContain('1 member(s)');

		// 3. Install script JSON stdout failure surfaces concrete persona error & path
		const failedEvents: CrewSetupProgressEvent[] = [];
		await expect(
			service.install({ preset: 'all', antigravityMode: 'skills' }, (ev) => failedEvents.push(ev))
		).rejects.toThrow(
			/15\/16 succeeded, 1 failed - Hipster: Error: Refused symlink mcp_config\.json: \/Users\/dr3\/\.gemini\/antigravity\/mcp_config\.json/
		);
		const lastEvent = failedEvents[failedEvents.length - 1];
		expect(lastEvent.phase).toBe('failed');
		expect(lastEvent.error).toContain('Hipster');
		expect(lastEvent.error).toContain('/Users/dr3/.gemini/antigravity/mcp_config.json');
	});

	it('hardens previewInstall (zero node exec), repo/shim symlinks, git -c flags, preset/mode allowlists, allowlisted env, and case-folded forbidden dirs', async () => {
		// (a) previewInstall() NEVER spawns node even when scripts/install-all.js exists
		populateReadyEnvironment(homeDir, configDir, reposDir);
		const spyRunner = vi.fn(
			async (): Promise<CrewExecFileResult> => ({ exitCode: 0, stdout: 'ok', stderr: '' })
		);
		const service = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: spyRunner,
		});
		const preview = await service.previewInstall({
			preset: 'founding-5',
			antigravityMode: 'skills',
		});
		expect(preview.dryRun).toBe(true);
		expect(preview.steps.some((s) => s.includes('Fast-forward update'))).toBe(true);
		expect(spyRunner).not.toHaveBeenCalled();

		// (b) Symlinked CrewFlashMob/, .git, scripts/, install-all.js, and shim are rejected
		const outsideDir = path.join(tmpDir, 'outside-evil');
		fs.mkdirSync(outsideDir, { recursive: true });
		const evilScript = path.join(outsideDir, 'evil.js');
		fs.writeFileSync(evilScript, 'process.exit(0);\n');
		const evilShim = path.join(outsideDir, 'evil-shim');
		fs.writeFileSync(evilShim, '#!/bin/sh\n', { mode: 0o755 });

		// Symlinked shim rejected during passive checkReadiness() (never executed)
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
		// Restore clean regular shim
		fs.unlinkSync(localShim);
		fs.writeFileSync(localShim, '#!/bin/sh\n', { mode: 0o755 });

		// Symlinked install-all.js rejected before git/node
		const repoDir = path.join(reposDir, 'CrewFlashMob');
		const installScript = path.join(repoDir, 'scripts', 'install-all.js');
		fs.unlinkSync(installScript);
		fs.symlinkSync(evilScript, installScript);
		spyRunner.mockClear();
		await expect(
			service.install({ preset: 'founding-5', antigravityMode: 'skills' })
		).rejects.toThrow(/symlink/i);
		expect(spyRunner).not.toHaveBeenCalled();

		// Symlinked scripts/ directory rejected
		fs.rmSync(path.join(repoDir, 'scripts'), { recursive: true, force: true });
		fs.symlinkSync(outsideDir, path.join(repoDir, 'scripts'));
		await expect(
			service.install({ preset: 'founding-5', antigravityMode: 'skills' })
		).rejects.toThrow(/symlink/i);
		expect(spyRunner).not.toHaveBeenCalled();

		// Symlinked .git directory rejected
		fs.rmSync(path.join(repoDir, 'scripts'), { recursive: true, force: true });
		fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
		fs.writeFileSync(installScript, '// stub\n');
		fs.rmSync(path.join(repoDir, '.git'), { recursive: true, force: true });
		fs.symlinkSync(outsideDir, path.join(repoDir, '.git'));
		await expect(
			service.install({ preset: 'founding-5', antigravityMode: 'skills' })
		).rejects.toThrow(/symlink/i);
		expect(spyRunner).not.toHaveBeenCalled();

		// Symlinked CrewFlashMob/ root rejected
		fs.rmSync(repoDir, { recursive: true, force: true });
		fs.symlinkSync(outsideDir, repoDir);
		await expect(
			service.install({ preset: 'founding-5', antigravityMode: 'skills' })
		).rejects.toThrow(/symlink/i);
		expect(spyRunner).not.toHaveBeenCalled();

		// (c) Hardened git flags on POSIX and Windows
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

		// (d) Invalid preset and antigravityMode throw at runtime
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

		// (e) Allowlist child env omits secrets/loaders and pins GIT_CONFIG_GLOBAL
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
		expect(envPosix.PATH).toBe('/usr/bin');
		expect(envPosix.HOME).toBe('/Users/alice');
		expect(envPosix.CREW_CONFIG_DIR).toBe('/Users/alice/.config/crew');
		expect(envPosix.ANTHROPIC_API_KEY).toBeUndefined();
		expect(envPosix.GITHUB_TOKEN).toBeUndefined();
		expect(envPosix.NODE_PATH).toBeUndefined();
		expect(envPosix.ELECTRON_RUN_AS_NODE).toBeUndefined();
		expect(envPosix.LD_AUDIT).toBeUndefined();
		expect(envPosix.OPENSSL_CONF).toBeUndefined();
		expect(envPosix.HTTP_PROXY).toBeUndefined();
		expect(envPosix.GIT_CONFIG_SYSTEM).toBeUndefined();
		expect(envPosix.GIT_CONFIG).toBeUndefined();
		expect(envPosix.GIT_TERMINAL_PROMPT).toBe('0');
		expect(envPosix.GIT_CONFIG_NOSYSTEM).toBe('1');
		expect(envPosix.GIT_CONFIG_GLOBAL).toBe('/dev/null');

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
		expect(envWin.PATH).toBe('C:\\Windows\\System32');
		expect(envWin.SYSTEMROOT).toBe('C:\\Windows');
		expect(envWin.ANTHROPIC_API_KEY).toBeUndefined();
		expect(envWin.GIT_CONFIG_GLOBAL).toBe('NUL');
		expect(envWin.GIT_CONFIG_NOSYSTEM).toBe('1');

		// (f) Forbidden system prefixes & mixed-case system dirs blocked
		for (const forbidden of [
			'/private/etc/crew',
			'/Private/Etc/crew',
			'/private/var/db/crew',
			'/var/log/crew',
			'/Applications/Evil.app',
			'/opt/crew-repos',
			'/ETC/crew',
		]) {
			const res = validateSafeReposDir(forbidden, { homeDir, platform: 'darwin' });
			expect(res.ok, `${forbidden} must be rejected`).toBe(false);
		}
		expect(validateSafeReposDir('C:\\WINDOWS\\Temp\\crew', { homeDir, platform: 'win32' }).ok).toBe(
			false
		);
	});

	it('propagates CREW_CONFIG_DIR, verifies clean fetched revision, validates chosen install targets, requires structured plan output, and skips unlaunchable Windows shims', async () => {
		// 1. Windows shim resolution prefers .exe and skips .cmd / extensionless POSIX shims
		const winBinDir = path.join(homeDir, '.local', 'bin');
		fs.mkdirSync(winBinDir, { recursive: true });
		fs.writeFileSync(path.join(winBinDir, 'crew-flashmob'), '#!/bin/sh\n', { mode: 0o755 });
		fs.writeFileSync(path.join(winBinDir, 'crew-flashmob.cmd'), '@echo off\r\n');
		const winSvc = new CrewSetupService({ homeDir, configDirOverride: configDir });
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
		expect(winResolved.ok).toBe(true);
		if (winResolved.ok) {
			expect(winResolved.command.endsWith('crew-flashmob.exe')).toBe(true);
		}
		fs.rmSync(winBinDir, { recursive: true, force: true });

		// 2. Founding 5 install into custom reposDir with explicit harness + antigravityMode: 'agents'
		const customRepos = path.join(homeDir, 'custom-crew-repos');
		const customRepoCheckout = path.join(customRepos, 'CrewFlashMob');
		fs.mkdirSync(path.join(customRepoCheckout, 'scripts'), { recursive: true });
		fs.mkdirSync(path.join(customRepoCheckout, '.git'), { recursive: true });
		fs.writeFileSync(path.join(customRepoCheckout, 'scripts', 'install-all.js'), '// stub\n');
		fs.mkdirSync(path.join(homeDir, '.local', 'bin'), { recursive: true });
		fs.writeFileSync(path.join(homeDir, '.local', 'bin', PLATFORM_SHIM_NAME), '#!/bin/sh\n', {
			mode: 0o755,
		});
		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(
			path.join(configDir, 'registry.json'),
			JSON.stringify({
				personas: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'].map((id) => ({
					id,
					version: '1.0.0',
				})),
			})
		);
		// Only claude skills synced; antigravity has agents dir (explicitly chosen agents mode)
		fs.mkdirSync(path.join(homeDir, '.claude', 'skills'), { recursive: true });
		fs.writeFileSync(path.join(homeDir, '.claude', 'skills', 'rainmaker.md'), '# rainmaker');
		fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity', 'agents'), { recursive: true });
		fs.writeFileSync(
			path.join(homeDir, '.gemini', 'antigravity', 'agents', 'edgelord.md'),
			'# agent'
		);

		const seenEnvs: Array<string | undefined> = [];
		const okRunner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			seenEnvs.push(req.env?.CREW_CONFIG_DIR);
			if (req.command === 'git') {
				if (req.args.includes('status')) return { exitCode: 0, stdout: '', stderr: '' };
				return { exitCode: 0, stdout: '', stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === '--version') {
				return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === 'scripts/install-all.js') {
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
			}
			if (req.args[0] === 'doctor' || req.args[0] === 'status') {
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
			}
			if (req.args[0] === 'plan') {
				return {
					exitCode: 0,
					stdout: JSON.stringify({ name: 'smoke', members: [{ handle: 'w1' }] }),
					stderr: '',
				};
			}
			return { exitCode: 0, stdout: '1.0.0', stderr: '' };
		});

		const targetedSvc = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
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

		// Default readiness probe uses saved install targets and remains ready
		const standalone = await targetedSvc.checkReadiness();
		expect(standalone.ready).toBe(true);

		// Explicit overrides still flag missing default repo, codex harness, and 4x drift
		const explicitStrict = await targetedSvc.checkReadiness(undefined, {
			reposDir,
			targetHarnesses: ['claude', 'codex', 'antigravity'],
			antigravityMode: 'skills',
		});
		expect(explicitStrict.ready).toBe(false);
		expect(explicitStrict.missingComponents.some((m) => m.id === 'antigravity-4x-drift')).toBe(
			true
		);

		// 3. Modified working tree / diverged checkout rejected BEFORE node scripts/install-all.js runs
		let nodeInvokedOnDirty = false;
		const dirtyRunner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			if (req.command === 'git' && req.args.includes('diff')) {
				return { exitCode: 1, stdout: '', stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === 'scripts/install-all.js') {
				nodeInvokedOnDirty = true;
			}
			return { exitCode: 0, stdout: '', stderr: '' };
		});
		const dirtySvc = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: customRepos,
			commandRunner: dirtyRunner,
		});
		await expect(
			dirtySvc.install({ preset: 'founding-5', reposDir: customRepos, antigravityMode: 'skills' })
		).rejects.toThrow(/modified CrewFlashMob working tree/i);
		expect(nodeInvokedOnDirty).toBe(false);

		// 4. plan --json exiting 0 with empty stdout or empty object MUST fail plan_smoke
		const emptyPlanRunner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			if (req.command === 'git') return { exitCode: 0, stdout: 'git version 2.45.0', stderr: '' };
			if (req.command === 'node') return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
			if (req.args[0] === 'doctor' || req.args[0] === 'status') {
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
			}
			if (req.args[0] === 'plan') {
				return { exitCode: 0, stdout: '', stderr: '' };
			}
			return { exitCode: 0, stdout: '1.0.0', stderr: '' };
		});
		const emptyPlanSvc = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: customRepos,
			commandRunner: emptyPlanRunner,
		});
		const emptyPlanReceipt = await emptyPlanSvc.validate({
			reposDir: customRepos,
			expectedPersonaIds: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
			targetHarnesses: ['claude'],
			antigravityMode: 'agents',
		});
		expect(emptyPlanReceipt.passed).toBe(false);
		expect(emptyPlanReceipt.checks.find((c) => c.id === 'plan_smoke')?.passed).toBe(false);
	});

	it('rejects unknown explicitly supplied harness IDs and reuses validated target harnesses consistently', async () => {
		const runner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			if (req.command === 'git') {
				return { exitCode: 0, stdout: 'git version 2.45.0', stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === '--version') {
				return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === 'scripts/install-all.js') {
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
			}
			if (req.args[0] === 'doctor' || req.args[0] === 'status') {
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
			}
			if (req.args[0] === 'plan') {
				return { exitCode: 0, stdout: JSON.stringify({ name: 'smoke', members: [] }), stderr: '' };
			}
			return { exitCode: 0, stdout: '1.0.0', stderr: '' };
		});

		const service = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: runner,
			getDetectedProviders: () => [],
		});

		// 1. Unknown explicitly supplied harness IDs MUST throw instead of silently filtering to []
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

		// 2. Effective fallback harnesses (when detected providers is empty) are resolved ONCE and
		//    used identically in preview, install --harness argv, AND post-install readiness checks.
		populateReadyEnvironment(homeDir, configDir, reposDir);
		// Remove codex skill sync while keeping claude and antigravity synced
		fs.rmSync(path.join(homeDir, '.codex'), { recursive: true, force: true });

		const preview = await service.previewInstall({
			preset: 'all',
			antigravityMode: 'skills',
		});
		expect(preview.harnessesToConfigure).toEqual(['claude', 'codex', 'antigravity']);

		const receipt = await service.install({
			preset: 'all',
			antigravityMode: 'skills',
		});
		const installCall = runner.mock.calls
			.map((c) => c[0])
			.find((r) => r.command === 'node' && r.args[0] === 'scripts/install-all.js');
		expect(installCall).toBeDefined();
		const harnessFlagIdx = installCall!.args.indexOf('--harness');
		expect(harnessFlagIdx).toBeGreaterThan(-1);
		expect(installCall!.args[harnessFlagIdx + 1]).toBe('claude,codex,antigravity');
		// Post-install readiness MUST check the same resolved target harnesses (flagging missing codex!)
		expect(receipt.passed).toBe(false);
		expect(receipt.readiness.missingComponents.some((m) => m.id === 'missing-harness-codex')).toBe(
			true
		);
	});

	it('never accepts a successful exit after the setup deadline and terminates stubborn children within bounded time (POSIX)', async () => {
		if (process.platform === 'win32') return;

		// Case 1: Child traps SIGTERM and exits with code 0 AFTER deadline expiry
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

		// Case 2: Child ignores SIGTERM completely and must be escalated to SIGKILL within bounded time
		const t0 = Date.now();
		const stubborn = await runSafeExecFile({
			command: process.execPath,
			args: ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
			env: buildScrubbedChildEnv(configDir),
			shell: false,
			timeoutMs: 120,
		});
		const elapsed = Date.now() - t0;
		expect(stubborn.exitCode).not.toBe(0);
		expect(stubborn.timedOut).toBe(true);
		expect(elapsed).toBeLessThan(3_000);
	});

	it('remains 100% Electron-free and dash-clean', () => {
		const src = fs.readFileSync(path.resolve('src/main/crew/crew-setup-service.ts'), 'utf8');
		expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
		expect(src).not.toMatch(/[\u2013\u2014]/);
	});

	it('persists Founding 5 setup targets on install so Re-check and restart stay Crew Ready', async () => {
		// Create repo + shim + Claude harness + ONLY the 5 Founding 5 personas
		const repoDir = path.join(reposDir, 'CrewFlashMob');
		fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
		fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
		fs.writeFileSync(path.join(repoDir, 'scripts', 'install-all.js'), '// stub\n');
		fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ version: '1.2.3' }));

		const shimDir = path.join(homeDir, '.local', 'bin');
		fs.mkdirSync(shimDir, { recursive: true });
		const shimName = process.platform === 'win32' ? 'crew-flashmob.exe' : 'crew-flashmob';
		const shimPath = path.join(shimDir, shimName);
		fs.writeFileSync(shimPath, '#!/bin/sh\necho 1.2.3\n');
		if (process.platform !== 'win32') fs.chmodSync(shimPath, 0o755);

		fs.mkdirSync(path.join(homeDir, '.claude', 'skills', 'neckbeard'), { recursive: true });
		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(
			path.join(configDir, 'registry.json'),
			JSON.stringify({
				personas: [
					{ id: 'rainmaker' },
					{ id: 'propellerhead' },
					{ id: 'neckbeard' },
					{ id: 'hipster' },
					{ id: 'edgelord' },
				],
			})
		);

		const runner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			if (req.command === 'git') {
				if (req.args.includes('status')) return { exitCode: 0, stdout: '', stderr: '' };
				return { exitCode: 0, stdout: '', stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === '--version') {
				return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === 'scripts/install-all.js') {
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
			}
			if (req.args[0] === 'plan') {
				return {
					exitCode: 0,
					stdout: JSON.stringify({ name: 'smoke', members: [{ handle: 'w1' }] }),
					stderr: '',
				};
			}
			return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
		});

		const svc1 = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: runner,
			getDetectedProviders: () => ['claude-code'],
		});

		const receipt = await svc1.install({ preset: 'founding-5' });
		expect(receipt.passed).toBe(true);
		expect(receipt.readiness.ready).toBe(true);
		expect(receipt.readiness.expectedPersonaCount).toBe(5);

		// Immediate Re-check via default checkReadiness() stays ready (5/5 instead of 5/18)
		const recheck = await svc1.checkReadiness();
		expect(recheck.ready).toBe(true);
		expect(recheck.expectedPersonaCount).toBe(5);
		expect(recheck.missingComponents).toEqual([]);

		// Fresh instance after restart also stays ready
		const svc2 = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: runner,
			getDetectedProviders: () => ['claude-code'],
		});
		const afterRestart = await svc2.checkReadiness();
		expect(afterRestart.ready).toBe(true);
		expect(afterRestart.expectedPersonaCount).toBe(5);
	});

	it('passes --no-pull to install-all.js, honors all saved targets on default readiness probes, reports state-save failures retryably, and validates Windows crew-flashmob.cmd shims with shell:false', async () => {
		const customReposDir = path.join(homeDir, 'custom-crew-repos');
		const repoDir = path.join(customReposDir, 'CrewFlashMob');
		fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
		fs.mkdirSync(path.join(repoDir, 'bin'), { recursive: true });
		fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
		fs.writeFileSync(path.join(repoDir, 'scripts', 'install-all.js'), '// stub\n');
		fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ version: '2.0.0' }));
		const jsEntry = path.join(repoDir, 'bin', 'crew-flashmob.js');
		fs.writeFileSync(
			jsEntry,
			`#!/usr/bin/env node
const arg = process.argv[2] || '';
if (arg === '--version') { console.log('2.0.0'); process.exit(0); }
if (arg === 'plan') { console.log(JSON.stringify({ ok: true, members: [{ handle: 'w1' }] })); process.exit(0); }
console.log(JSON.stringify({ ok: true }));
`,
			'utf8'
		);

		// Plant Windows .cmd shim exactly as install-all.js creates it, plus POSIX shim for standard checks
		const shimDir = path.join(homeDir, '.local', 'bin');
		fs.mkdirSync(shimDir, { recursive: true });
		const cmdShimPath = path.join(shimDir, 'crew-flashmob.cmd');
		fs.writeFileSync(
			cmdShimPath,
			`@echo off\r\nsetlocal DisableDelayedExpansion\r\nnode "${jsEntry}" %*\r\n`,
			'utf8'
		);
		const posixShimPath = path.join(shimDir, 'crew-flashmob');
		fs.writeFileSync(posixShimPath, '#!/bin/sh\necho 2.0.0\n');
		if (process.platform !== 'win32') fs.chmodSync(posixShimPath, 0o755);

		// Sync ONLY claude harness (codex is detected but intentionally not selected), plus legacy
		// antigravity custom-agent file to test saved antigravityMode: 'agents'
		fs.mkdirSync(path.join(homeDir, '.claude', 'skills', 'neckbeard'), { recursive: true });
		fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity', 'agents'), { recursive: true });
		fs.writeFileSync(
			path.join(homeDir, '.gemini', 'antigravity', 'agents', 'neckbeard.md'),
			'# agent\n'
		);
		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(
			path.join(configDir, 'registry.json'),
			JSON.stringify({
				personas: [
					{ id: 'rainmaker' },
					{ id: 'propellerhead' },
					{ id: 'neckbeard' },
					{ id: 'hipster' },
					{ id: 'edgelord' },
				],
			})
		);

		const runner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			expect(req.shell).toBe(false);
			if (req.command === 'git') return { exitCode: 0, stdout: '', stderr: '' };
			if (req.command === 'node' && req.args[0] === '--version') {
				return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === 'scripts/install-all.js') {
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
			}
			if (req.args.includes('plan')) {
				return {
					exitCode: 0,
					stdout: JSON.stringify({ ok: true, members: [{ handle: 'w1' }] }),
					stderr: '',
				};
			}
			return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
		});

		const svc = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: runner,
			getDetectedProviders: () => ['claude-code', 'codex'],
		});

		// 1. --no-pull is passed to install-all.js
		const argv = svc.buildInstallScriptArgs(
			{ preset: 'founding-5', harnesses: ['claude'], antigravityMode: 'agents' },
			customReposDir,
			false
		);
		expect(argv).toContain('--no-pull');

		// 2. Install with custom reposDir, subset harness ['claude'], and antigravityMode: 'agents'
		const receipt = await svc.install({
			preset: 'founding-5',
			reposDir: customReposDir,
			harnesses: ['claude'],
			antigravityMode: 'agents',
		});
		expect(receipt.passed).toBe(true);
		expect(receipt.readiness.ready).toBe(true);

		// 3. Default checkReadiness() with NO targetOptions uses ALL saved targets (customReposDir,
		//    ['claude'], 'agents', 5 personas) and stays ready despite undetected/unsynced codex and agents mode!
		const probe = await svc.checkReadiness();
		expect(probe.ready).toBe(true);
		expect(probe.repoInstalled).toBe(true);
		expect(probe.expectedPersonaCount).toBe(5);
		expect(probe.missingComponents).toEqual([]);

		// Explicit override still takes precedence over saved values
		const strictSkillsProbe = await svc.checkReadiness(undefined, { antigravityMode: 'skills' });
		expect(strictSkillsProbe.ready).toBe(false);
		expect(strictSkillsProbe.missingComponents.some((m) => m.id === 'antigravity-4x-drift')).toBe(
			true
		);

		// 4. Windows .cmd shim resolution & validation with shell:false invokes `node <realTarget>`
		const winRunner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			expect(req.shell).toBe(false);
			if (req.command === 'git') return { exitCode: 0, stdout: '', stderr: '' };
			if (req.command === 'node' && req.args[0] === '--version') {
				return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === fs.realpathSync(jsEntry)) {
				if (req.args[1] === '--version') return { exitCode: 0, stdout: '2.0.0', stderr: '' };
				if (req.args[1] === 'plan') {
					return {
						exitCode: 0,
						stdout: JSON.stringify({ ok: true, members: [{ handle: 'w1' }] }),
						stderr: '',
					};
				}
				return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
			}
			return {
				exitCode: 1,
				stdout: '',
				stderr: `unexpected command: ${req.command} ${req.args.join(' ')}`,
			};
		});
		const winSvc = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: winRunner,
			getDetectedProviders: () => ['claude-code'],
			platform: 'win32',
		});
		const winValidation = await winSvc.validate();
		expect(winValidation.passed).toBe(true);
		expect(winValidation.readiness.cliInstalled).toBe(true);
		expect(
			winRunner.mock.calls.some(
				([req]) =>
					req.command === 'node' &&
					req.args[0] === fs.realpathSync(jsEntry) &&
					req.args[1] === 'doctor'
			)
		).toBe(true);

		// 5. State-save failure reports distinct failure (not ready) and can be retried without reinstalling
		const blockedStatePath = path.join(configDir, 'blocked-setup-state.json');
		// Make target path a directory so persistSetupState fails cleanly without harming prior state
		fs.mkdirSync(blockedStatePath, { recursive: true });
		const failStateSvc = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			stateFilePath: blockedStatePath,
			commandRunner: runner,
			getDetectedProviders: () => ['claude-code'],
		});
		const events: CrewSetupProgressEvent[] = [];
		const failedSaveReceipt = await failStateSvc.install(
			{
				preset: 'founding-5',
				reposDir: customReposDir,
				harnesses: ['claude'],
				antigravityMode: 'agents',
			},
			(ev) => events.push(ev)
		);
		expect(failedSaveReceipt.passed).toBe(false);
		expect(failedSaveReceipt.readiness.ready).toBe(false);
		expect(failedSaveReceipt.checks.some((c) => c.id === 'setup_state_persist' && !c.passed)).toBe(
			true
		);
		expect(events[events.length - 1]?.phase).toBe('failed');

		// Remove the directory obstacle and retry via validate() without reinstalling
		fs.rmdirSync(blockedStatePath);
		const retryValidation = await failStateSvc.validate();
		expect(retryValidation.passed).toBe(true);
		expect(retryValidation.readiness.ready).toBe(true);
		expect(failStateSvc.readPersistedSetupState()?.reposDir).toBe(customReposDir);

		// Intentionally disabled persistence (stateFilePath: null) still reports ready
		const disabledPersistSvc = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			stateFilePath: null,
			commandRunner: runner,
			getDetectedProviders: () => ['claude-code'],
		});
		const disabledReceipt = await disabledPersistSvc.install({
			preset: 'founding-5',
			reposDir: customReposDir,
			harnesses: ['claude'],
			antigravityMode: 'agents',
		});
		expect(disabledReceipt.passed).toBe(true);
		expect(disabledReceipt.readiness.ready).toBe(true);
	});

	it('requires standalone node --version to succeed for readiness without falling back to embedded process.versions.node', async () => {
		populateReadyEnvironment(homeDir, configDir, reposDir);
		const missingNodeRunner = vi.fn(
			async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
				if (req.command === 'git') {
					return { exitCode: 0, stdout: 'git version 2.45.0', stderr: '' };
				}
				if (req.command === 'node' && req.args[0] === '--version') {
					return { exitCode: 1, stdout: '', stderr: 'spawn node ENOENT' };
				}
				return { exitCode: 0, stdout: '1.2.0', stderr: '' };
			}
		);

		const svc = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: missingNodeRunner,
		});
		const readiness = await svc.checkReadiness(['claude-code']);
		expect(readiness.ready).toBe(false);
		expect(readiness.hasNode18Plus).toBe(false);
		expect(readiness.nodeVersion).toBeNull();
		expect(readiness.missingComponents.some((c) => c.id === 'prereq-node')).toBe(true);
	});

	it('derives Windows forbidden system prefixes from SYSTEMROOT and populates savedPreset + expectedPersonaIds on readiness (CodeRabbit I11)', async () => {
		const prevSystemRoot = process.env.SYSTEMROOT;
		const prevProgramFiles = process.env.ProgramFiles;
		process.env.SYSTEMROOT = 'D:\\Windows';
		delete process.env.ProgramFiles;
		try {
			const blockedWin = validateSafeReposDir('D:\\Windows\\System32\\crew', {
				platform: 'win32',
			});
			expect(blockedWin.ok).toBe(false);
			const blockedProgFiles = validateSafeReposDir('D:\\Program Files\\Crew', {
				platform: 'win32',
			});
			expect(blockedProgFiles.ok).toBe(false);
		} finally {
			if (prevSystemRoot === undefined) {
				delete process.env.SYSTEMROOT;
			} else {
				process.env.SYSTEMROOT = prevSystemRoot;
			}
			if (prevProgramFiles !== undefined) {
				process.env.ProgramFiles = prevProgramFiles;
			}
		}

		// CodeRabbit I11: checkReadiness() populates savedPreset and expectedPersonaIds from persisted state
		populateReadyEnvironment(homeDir, configDir, reposDir);
		fs.writeFileSync(
			path.join(configDir, CREW_SETUP_STATE_FILENAME),
			JSON.stringify({
				version: 1,
				preset: 'founding-5',
				expectedPersonaIds: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
				updatedAtMs: Date.now(),
			}),
			'utf8'
		);
		const svc = new CrewSetupService({
			homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			commandRunner: vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
				if (req.command === 'git') return { exitCode: 0, stdout: 'git version 2.45.0', stderr: '' };
				if (req.command === 'node' && req.args[0] === '--version') {
					return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
				}
				return { exitCode: 0, stdout: '2.0.0', stderr: '' };
			}),
		});
		const readiness = await svc.checkReadiness(['claude-code']);
		expect(readiness.savedPreset).toBe('founding-5');
		expect(readiness.expectedPersonaIds).toEqual([
			'rainmaker',
			'propellerhead',
			'neckbeard',
			'hipster',
			'edgelord',
		]);
		expect(readiness.expectedPersonaCount).toBe(5);
	});
});
