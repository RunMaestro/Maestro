import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ALLOWED_CREW_FLASHMOB_ORIGIN,
	assertAllowedCrewOriginUrl,
	buildScrubbedChildEnv,
	CrewSetupService,
	validateSafeReposDir,
	type CrewExecFileRequest,
	type CrewExecFileResult,
} from '../../../main/crew/crew-setup-service';
import { CREW_PUBLIC_PERSONA_IDS } from '../../../shared/crew/constants';
import type { CrewSetupProgressEvent } from '../../../shared/crew/types';

function populateReadyEnvironment(homeDir: string, configDir: string, reposDir: string): void {
	// 1. CrewFlashMob repo checkout with scripts/install-all.js
	const repoDir = path.join(reposDir, 'CrewFlashMob');
	fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
	fs.writeFileSync(path.join(repoDir, 'scripts', 'install-all.js'), '// stub\n');

	// 2. ~/.local/bin/crew-flashmob shim
	const binDir = path.join(homeDir, '.local', 'bin');
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(path.join(binDir, 'crew-flashmob'), '#!/bin/sh\n', { mode: 0o755 });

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

		// Preview (--dry-run --json)
		const plan = await service.previewInstall({
			preset: 'all',
			antigravityMode: 'skills',
		});
		expect(plan.dryRun).toBe(true);
		const dryRunCall = captured.find((r) => r.command === 'node' && r.args.includes('--dry-run'));
		expect(dryRunCall).toBeDefined();
		expect(dryRunCall?.args).toContain('--antigravity-mode=skills');
		expect(dryRunCall?.args).toContain('--json');

		// Full install with progress phases + post-install validation
		const phases: CrewSetupProgressEvent['phase'][] = [];
		const receipt = await service.install({ preset: 'all', antigravityMode: 'skills' }, (ev) =>
			phases.push(ev.phase)
		);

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

		const blockingRunner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			if (req.command === 'git') {
				receivedSignal = req.signal;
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

		// Wait a tick for git call to register
		await new Promise((r) => setTimeout(r, 10));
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
			if (req.command === 'git' && req.args[0] === 'clone') {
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
		fs.writeFileSync(path.join(homeDir, '.local', 'bin', 'crew-flashmob'), '#!/bin/sh\n', {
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

	it('remains 100% Electron-free and dash-clean', () => {
		const src = fs.readFileSync(path.resolve('src/main/crew/crew-setup-service.ts'), 'utf8');
		expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
		expect(src).not.toMatch(/[\u2013\u2014]/);
	});
});
