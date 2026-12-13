import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CREW_CACHE_SCHEMA_VERSION, CrewCacheDB } from '../../../main/crew/crew-cache-db';
import {
	buildPushbackResolveArgv,
	buildScrubbedCrewCliEnv,
	CrewCliBridge,
	defaultCrewCliExecRunner,
	type CrewCliExecOptions,
	type CrewCliExecResult,
	type CrewCliExecRunner,
	resolveCrewBinary,
} from '../../../main/crew/crew-cli-bridge';
import {
	CREW_CLI_BRIDGE_TIMEOUT_MS,
	MAX_PUSHBACK_REASON_CHARS,
} from '../../../shared/crew/constants';
import type { CrewPushbackItem } from '../../../shared/crew/types';
import { CREW_FIRST_PARTY_PLUGIN } from '../../../shared/plugins/first-party';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);

function makeExecutableFile(filePath: string): void {
	if (process.platform === 'win32') {
		fs.writeFileSync(filePath, 'MZ', 'utf8');
	} else {
		fs.writeFileSync(filePath, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
		fs.chmodSync(filePath, 0o755);
	}
}

describe('CP-07-01: CrewCliBridge, crew-cache.sqlite v2 & Phase 6 Contracts', () => {
	let tmpDir: string;
	let configDir: string;
	let fakeCrewBin: string;
	let cacheDb: CrewCacheDB;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cli-bridge-'));
		configDir = path.join(tmpDir, 'crew-config');
		fs.mkdirSync(configDir, { recursive: true });
		fakeCrewBin = path.join(tmpDir, process.platform === 'win32' ? 'crew.exe' : 'crew');
		makeExecutableFile(fakeCrewBin);

		cacheDb = new CrewCacheDB(path.join(tmpDir, 'crew-cache.sqlite'));
		cacheDb.initialize();
	});

	afterEach(() => {
		cacheDb.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('initializes crew-cache.sqlite v1 baseline with append-only crew_decision_journal, posture overrides, and watchdog cooldowns', () => {
		expect(CREW_CACHE_SCHEMA_VERSION).toBe(1);
		expect(cacheDb.getSchemaVersion()).toBe(CREW_CACHE_SCHEMA_VERSION);

		cacheDb.appendDecisionJournal({
			id: 'dec_1',
			pushbackId: 'PB-01',
			workspaceId: 'ws-alpha',
			actor: 'human-desktop',
			action: 'approve',
			reasonRedacted: null,
			cliExitCode: 0,
			persistedTo: 'crew_cli',
			createdAtMs: 1_700_000_000_000,
		});

		// Append-only triggers block UPDATE and DELETE on crew_decision_journal
		expect(() => {
			cacheDb.database
				.prepare('UPDATE crew_decision_journal SET action = ? WHERE id = ?')
				.run('override', 'dec_1');
		}).toThrow(/append-only/i);

		expect(() => {
			cacheDb.database.prepare('DELETE FROM crew_decision_journal WHERE id = ?').run('dec_1');
		}).toThrow(/append-only/i);

		// Watchdog cooldowns round-trip
		cacheDb.upsertWatchdogCooldown({
			personaId: 'neckbeard',
			workspaceId: 'ws-alpha',
			lastAlertMs: 1_700_000_000_000,
			turnsSinceAlert: 0,
			lastRuleId: 'iqr_outlier',
			lastSeverity: 'warning',
			acknowledgedRunKey: null,
		});
		expect(cacheDb.incrementWatchdogCooldownTurns('neckbeard', 'ws-alpha')).toBe(1);
		expect(cacheDb.incrementWatchdogCooldownTurns('neckbeard', 'ws-alpha')).toBe(2);
		expect(cacheDb.getWatchdogCooldown('neckbeard', 'ws-alpha')).toMatchObject({
			personaId: 'neckbeard',
			workspaceId: 'ws-alpha',
			turnsSinceAlert: 2,
			lastRuleId: 'iqr_outlier',
		});
	});

	it('dispatches shell: false fixed argv with scrubbed env and -- flag-injection resistance', async () => {
		const calls: Array<{ bin: string; argv: string[]; options: CrewCliExecOptions }> = [];
		const execRunner: CrewCliExecRunner = async (bin, argv, options) => {
			calls.push({ bin, argv, options });
			return {
				exitCode: 0,
				stdout: '{"ok":true}',
				stderr: '',
				timedOut: false,
				notFound: false,
			};
		};

		const dirtyEnv: NodeJS.ProcessEnv = {
			PATH: '/usr/bin:/bin',
			HOME: '/Users/tester',
			ANTHROPIC_API_KEY: ['sk', 'ant', 'api03', 'supersecret12345678901234567890'].join('-'),
			OPENAI_API_KEY: ['sk', 'proj', 'secret12345678901234567890'].join('-'),
			LD_PRELOAD: '/tmp/evil.so',
			DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
			NODE_OPTIONS: '--require=/tmp/hook.js',
		};

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			execRunner,
			baseEnv: dirtyEnv,
			platform: process.platform,
			now: () => 1_700_000_100_000,
		});

		const receipt = await bridge.resolvePushback(
			{
				pushbackId: 'PB-42',
				action: 'override',
				reason: '--force',
				expectedStatus: 'open',
				personaId: 'edgelord',
				effortId: 'EFF-9',
				workspaceHash: 'ws-alpha',
			},
			'human-cli'
		);

		expect(receipt.ok).toBe(true);
		expect(receipt.persistedTo).toBe('crew_cli');
		expect(receipt.crewCliSynced).toBe(true);
		expect(receipt.cliExitCode).toBe(0);
		expect(receipt.status).toBe('overridden');
		expect(calls).toHaveLength(1);

		const call = calls[0];
		expect(call.options.shell).toBe(false);
		expect(call.options.timeoutMs).toBeLessThanOrEqual(CREW_CLI_BRIDGE_TIMEOUT_MS);

		// Fixed argv prefix and terminating '--' separator
		expect(call.argv.slice(0, 3)).toEqual(['--json', 'mission', 'resolve']);
		expect(call.argv[call.argv.length - 1]).toBe('--');
		// Flag-injection resistance: '--force' MUST NOT appear as a standalone argv element
		expect(call.argv).not.toContain('--force');
		expect(call.argv).toContain('--note=--force');

		// Scrubbed env: ONLY allowed keys (PATH, HOME, CREW_CONFIG_DIR, plus USERPROFILE on win32)
		const expectedEnvKeys =
			process.platform === 'win32'
				? ['CREW_CONFIG_DIR', 'HOME', 'PATH', 'USERPROFILE']
				: ['CREW_CONFIG_DIR', 'HOME', 'PATH'];
		expect(Object.keys(call.options.env).sort()).toEqual(expectedEnvKeys);
		expect(call.options.env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(call.options.env.LD_PRELOAD).toBeUndefined();
		expect(call.options.env.DYLD_INSERT_LIBRARIES).toBeUndefined();
		expect(call.options.env.NODE_OPTIONS).toBeUndefined();
	});

	it('rejects safeGateHardBlock and hard-block severity overrides without spawning CLI or writing journal', async () => {
		const execRunner = vi.fn<CrewCliExecRunner>();
		const card: CrewPushbackItem = {
			pushbackId: 'PB-SAFE-1',
			taskId: 'task-1',
			effortId: 'EFF-1',
			workspaceHash: 'ws-alpha',
			workspaceLabel: 'maestro',
			personaId: 'edgelord',
			severity: 'hard-block',
			safeGateHardBlock: true,
			title: 'SafeGate Secret Leak Block',
			askSummary: 'Block unredacted token write',
			recommendedCall: 'Approve block and rotate key',
			status: 'open',
			resolutionReason: null,
			resolutionSource: null,
			createdAtMs: 1_700_000_000_000,
			resolvedAtMs: null,
		};

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			execRunner,
			resolvePushbackMeta: (id) => (id === card.pushbackId ? card : null),
		});

		const overrideReceipt = await bridge.resolvePushback({
			pushbackId: 'PB-SAFE-1',
			action: 'override',
			reason: 'Ship anyway',
			expectedStatus: 'open',
		});

		expect(overrideReceipt.ok).toBe(false);
		expect(overrideReceipt.errorCode).toBe('SAFEGATE_NON_OVERRIDABLE');
		expect(execRunner).not.toHaveBeenCalled();
		expect(cacheDb.listDecisionJournal({ pushbackId: 'PB-SAFE-1' })).toHaveLength(0);

		// Approving a SafeGate block IS allowed
		execRunner.mockResolvedValueOnce({
			exitCode: 0,
			stdout: '{"ok":true}',
			stderr: '',
			timedOut: false,
			notFound: false,
		});
		const approveReceipt = await bridge.resolvePushback({
			pushbackId: 'PB-SAFE-1',
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(approveReceipt.ok).toBe(true);
		expect(approveReceipt.status).toBe('approved');
		expect(execRunner).toHaveBeenCalledTimes(1);
	});

	it('enforces regex validation, reason bounds, bidi stripping, and DLP scrubbing before dispatch', async () => {
		const capturedArgvs: string[][] = [];
		const execRunner: CrewCliExecRunner = async (_bin, argv) => {
			capturedArgvs.push(argv);
			return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
		};

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			execRunner,
		});

		// Reject flag-like pushbackId
		const badId = await bridge.resolvePushback({
			pushbackId: '--inject',
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(badId.ok).toBe(false);
		expect(badId.errorCode).toBe('INVALID_INPUT');

		// Reject invalid personaId
		const badPersona = await bridge.resolvePushback({
			pushbackId: 'PB-02',
			action: 'approve',
			personaId: '../root',
			expectedStatus: 'open',
		});
		expect(badPersona.ok).toBe(false);
		expect(badPersona.errorCode).toBe('INVALID_INPUT');

		// Reject missing reason on override
		const missingReason = await bridge.resolvePushback({
			pushbackId: 'PB-02',
			action: 'override',
			reason: '   ',
			expectedStatus: 'open',
		});
		expect(missingReason.ok).toBe(false);
		expect(missingReason.errorCode).toBe('INVALID_INPUT');

		// Reject > 500 char reason
		const tooLong = await bridge.resolvePushback({
			pushbackId: 'PB-02',
			action: 'override',
			reason: 'x'.repeat(MAX_PUSHBACK_REASON_CHARS + 1),
			expectedStatus: 'open',
		});
		expect(tooLong.ok).toBe(false);
		expect(tooLong.errorCode).toBe('INVALID_INPUT');

		// Strip bidi U+202E + scrub secrets via dlp-redactor before dispatch & journal write
		const secretReason =
			'Approved\u202E with key AKIAIOSFODNN7EXAMPLE and /Users/alice/secret.env and 123-45-6789';
		const scrubbed = await bridge.resolvePushback({
			pushbackId: 'PB-03',
			action: 'override',
			reason: secretReason,
			expectedStatus: 'open',
			personaId: 'rainmaker',
		});

		expect(scrubbed.ok).toBe(true);
		expect(scrubbed.reasonRedacted).not.toContain('\u202E');
		expect(scrubbed.reasonRedacted).not.toContain('AKIAIOSFODNN7EXAMPLE');
		expect(scrubbed.reasonRedacted).not.toContain('/Users/alice');
		expect(scrubbed.reasonRedacted).not.toContain('123-45-6789');

		const noteArg = capturedArgvs[0]?.find((arg) => arg.startsWith('--note='));
		expect(noteArg).toBeDefined();
		expect(noteArg).not.toContain('\u202E');
		expect(noteArg).not.toContain('AKIAIOSFODNN7EXAMPLE');
		expect(noteArg).not.toContain('/Users/alice');

		const journal = cacheDb.getLatestDecisionForPushback('PB-03');
		expect(journal?.reasonRedacted).toBe(scrubbed.reasonRedacted);
	});

	it('serializes concurrent resolutions on the same pushbackId and rejects the loser with CONFLICT', async () => {
		let markFirstEntered!: () => void;
		const firstEntered = new Promise<void>((resolve) => {
			markFirstEntered = resolve;
		});
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let execCount = 0;

		const execRunner: CrewCliExecRunner = async () => {
			execCount += 1;
			if (execCount === 1) {
				markFirstEntered();
				await firstGate;
			}
			return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
		};

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			execRunner,
		});

		const firstPromise = bridge.resolvePushback({
			pushbackId: 'PB-RACE-1',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'hipster',
		});
		await firstEntered;
		const secondPromise = bridge.resolvePushback({
			pushbackId: 'PB-RACE-1',
			action: 'override',
			reason: 'second caller racing',
			expectedStatus: 'open',
			personaId: 'hipster',
		});
		releaseFirst();
		const [first, second] = await Promise.all([firstPromise, secondPromise]);

		expect(execCount).toBe(1);
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(false);
		expect(second.errorCode).toBe('CONFLICT');
		expect(cacheDb.listDecisionJournal({ pushbackId: 'PB-RACE-1' })).toHaveLength(1);
	});

	it('clamps timeout to <= 15s and reports TIMEOUT without persisting a false resolution', async () => {
		let observedTimeout = 0;
		const execRunner: CrewCliExecRunner = async (_bin, _argv, opts): Promise<CrewCliExecResult> => {
			observedTimeout = opts.timeoutMs;
			return {
				exitCode: null,
				stdout: '',
				stderr: '',
				timedOut: true,
				notFound: false,
				errorMessage: 'Command timed out',
			};
		};

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			timeoutMs: 90_000, // Caller tries to exceed 15s floor
			execRunner,
		});

		const receipt = await bridge.resolvePushback({
			pushbackId: 'PB-SLOW-1',
			action: 'approve',
			expectedStatus: 'open',
		});

		expect(observedTimeout).toBe(CREW_CLI_BRIDGE_TIMEOUT_MS);
		expect(receipt.ok).toBe(false);
		expect(receipt.errorCode).toBe('TIMEOUT');
		expect(cacheDb.listDecisionJournal({ pushbackId: 'PB-SLOW-1' })).toHaveLength(0);
	});

	it('blocks duplicate retries after TIMEOUT with CONFLICT until authoritative state is reconciled', async () => {
		let execCalls = 0;
		let cardStatus: CrewPushbackItem['status'] = 'open';
		const card: CrewPushbackItem = {
			pushbackId: 'PB-TIMEOUT-RECONCILE',
			taskId: 'task-tr',
			effortId: 'EFF-1',
			workspaceHash: 'ws-alpha',
			workspaceLabel: 'maestro',
			personaId: 'edgelord',
			severity: 'critical',
			safeGateHardBlock: false,
			title: 'Timeout reconciliation card',
			askSummary: 'Check timeout safety',
			recommendedCall: 'Approve',
			status: 'open',
			resolutionReason: null,
			resolutionSource: null,
			createdAtMs: 1_700_000_000_000,
			resolvedAtMs: null,
		};

		const execRunner: CrewCliExecRunner = async (): Promise<CrewCliExecResult> => {
			execCalls += 1;
			return {
				exitCode: null,
				stdout: '',
				stderr: '',
				timedOut: true,
				notFound: false,
				errorMessage: 'Command timed out',
			};
		};

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			execRunner,
			resolvePushbackMeta: (id) =>
				id === card.pushbackId ? { ...card, status: cardStatus } : null,
		});

		const first = await bridge.resolvePushback({
			pushbackId: 'PB-TIMEOUT-RECONCILE',
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(first.ok).toBe(false);
		expect(first.errorCode).toBe('TIMEOUT');
		expect(execCalls).toBe(1);

		// Retrying while board still shows open and journal is empty MUST NOT re-dispatch CLI
		const retry = await bridge.resolvePushback({
			pushbackId: 'PB-TIMEOUT-RECONCILE',
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(retry.ok).toBe(false);
		expect(retry.errorCode).toBe('CONFLICT');
		expect(retry.error).toMatch(/timed out.*unresolved/i);
		expect(execCalls).toBe(1);

		// Once authoritative metadata confirms the pushback is no longer open, timeout state reconciles
		cardStatus = 'approved';
		const afterReconcile = await bridge.resolvePushback({
			pushbackId: 'PB-TIMEOUT-RECONCILE',
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(afterReconcile.ok).toBe(false);
		expect(afterReconcile.errorCode).toBe('CONFLICT');
		expect(afterReconcile.error).toMatch(/already been resolved/i);
		expect(execCalls).toBe(1);
	});

	it('skips non-.exe Windows shims (crew.cmd/crew.bat/crew) in PATH in favor of a later crew.exe or local journal fallback', () => {
		const shimDir = path.join(tmpDir, 'win-shims');
		const exeDir = path.join(tmpDir, 'win-exe');
		fs.mkdirSync(shimDir, { recursive: true });
		fs.mkdirSync(exeDir, { recursive: true });

		fs.writeFileSync(path.join(shimDir, 'crew.cmd'), '@echo off\r\n', 'utf8');
		fs.writeFileSync(path.join(shimDir, 'crew.bat'), '@echo off\r\n', 'utf8');
		fs.writeFileSync(path.join(shimDir, 'crew'), '#!/bin/sh\n', 'utf8');
		const exePath = path.join(exeDir, 'crew.exe');
		fs.writeFileSync(exePath, 'MZ', 'utf8');

		// When both shimDir (first) and exeDir (second) are in PATH on win32, crew.cmd is skipped for crew.exe
		const resolved = resolveCrewBinary(null, { PATH: `${shimDir};${exeDir}` }, 'win32');
		expect(resolved.ok).toBe(true);
		expect(resolved.resolvedPath).toBe(path.resolve(exePath));

		// When only crew.cmd exists on win32 PATH, resolveCrewBinary returns missing so local journal fallback activates
		const onlyShim = resolveCrewBinary(null, { PATH: shimDir }, 'win32');
		expect(onlyShim).toEqual({ ok: true, resolvedPath: null, reason: 'missing' });

		// Explicit crew.cmd override on win32 fails closed as not_executable under shell: false
		const explicitCmd = resolveCrewBinary(path.join(shimDir, 'crew.cmd'), {}, 'win32');
		expect(explicitCmd.ok).toBe(false);
		expect(explicitCmd.reason).toBe('not_executable');
	});

	it('degrades cleanly to local crew_decision_journal when crew CLI binary is absent', async () => {
		const execRunner = vi.fn<CrewCliExecRunner>();
		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: null,
			baseEnv: { PATH: path.join(tmpDir, 'empty-bin'), HOME: tmpDir },
			execRunner,
		});

		const receipt = await bridge.resolvePushback(
			{
				pushbackId: 'PB-OFFLINE-1',
				action: 'override',
				reason: 'Local approval while crew CLI is absent',
				expectedStatus: 'open',
				personaId: 'propellerhead',
				workspaceHash: 'ws-offline',
			},
			'human-desktop'
		);

		expect(execRunner).not.toHaveBeenCalled();
		expect(receipt.ok).toBe(true);
		expect(receipt.persistedTo).toBe('maestro_local_journal');
		expect(receipt.crewCliSynced).toBe(false);
		expect(receipt.cliExitCode).toBeNull();
		expect(receipt.status).toBe('overridden');

		const saved = cacheDb.getLatestDecisionForPushback('PB-OFFLINE-1');
		expect(saved).toMatchObject({
			pushbackId: 'PB-OFFLINE-1',
			workspaceId: 'ws-offline',
			action: 'override',
			persistedTo: 'maestro_local_journal',
			cliExitCode: null,
		});
	});

	it('rejects symlinked crew binary overrides (POSIX)', async () => {
		if (process.platform === 'win32') return;
		const symlinkPath = path.join(tmpDir, 'crew-link');
		fs.symlinkSync(fakeCrewBin, symlinkPath);

		const check = resolveCrewBinary(symlinkPath);
		expect(check.ok).toBe(false);
		expect(check.reason).toBe('symlink');

		const execRunner = vi.fn<CrewCliExecRunner>();
		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: symlinkPath,
			execRunner,
		});

		const receipt = await bridge.resolvePushback({
			pushbackId: 'PB-SYM-1',
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(receipt.ok).toBe(false);
		expect(receipt.errorCode).toBe('INVALID_INPUT');
		expect(execRunner).not.toHaveBeenCalled();
	});

	it('persists workspace and per-persona rigor/autonomy overrides in crew-cache.sqlite v2', async () => {
		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			now: () => 1_700_000_500_000,
		});

		const initial = bridge.getPosture('ws-1');
		expect(initial).toMatchObject({
			workspaceId: 'ws-1',
			rigor: 'full',
			autonomy: 'critical-only',
			persistenceTarget: 'maestro-cache',
			source: 'default',
		});

		const updated = await bridge.setPosture({
			workspaceId: 'ws-1',
			rigor: 'paranoid',
			autonomy: 'strategic',
			actor: 'human-cli',
		});
		expect(updated).toMatchObject({
			workspaceId: 'ws-1',
			rigor: 'paranoid',
			autonomy: 'strategic',
			persistenceTarget: 'maestro-cache',
			source: 'maestro_override',
			updatedBy: 'human-cli',
		});

		const withPersona = await bridge.setPosture({
			workspaceId: 'ws-1',
			personaId: 'edgelord',
			rigor: 'lite',
		});
		expect(withPersona.personaRigorOverrides).toEqual({ edgelord: 'lite' });
		expect(withPersona.rigor).toBe('paranoid');

		const cleared = await bridge.setPosture({
			workspaceId: 'ws-1',
			clearOverride: true,
		});
		expect(cleared.rigor).toBe('full');
		expect(cleared.autonomy).toBe('critical-only');
		expect(cleared.personaRigorOverrides).toEqual({ edgelord: 'lite' });
	});

	it('discloses host-owned execFile pushback dispatch in CREW_FIRST_PARTY_PLUGIN and verifies helper builders', () => {
		const notesJoined = (CREW_FIRST_PARTY_PLUGIN.usage.notes ?? []).join(' ');
		expect(notesJoined).toContain('execFile');
		expect(notesJoined).toContain('shell: false');
		expect(notesJoined).toContain('SafeGate');

		const env = buildScrubbedCrewCliEnv(
			'/tmp/cfg',
			{ PATH: '/bin', HOME: '/home/u', SECRET: 'x' },
			'linux'
		);
		expect(env).toEqual({ CREW_CONFIG_DIR: '/tmp/cfg', PATH: '/bin', HOME: '/home/u' });

		const argv = buildPushbackResolveArgv({
			pushbackId: 'PB-10',
			action: 'guidance',
			personaId: 'neckbeard',
			severity: 'strategic',
			reasonRedacted: '--check-twice',
		});
		expect(argv).toEqual([
			'--json',
			'mission',
			'resolve',
			'--card=PB-10',
			'--decision=guidance',
			'--from=neckbeard',
			'--severity=strategic',
			'--note=--check-twice',
			'--',
		]);
	});

	it('rechecks authoritative SafeGate policy inside the serialized write queue before mutating', async () => {
		let markFirstEntered!: () => void;
		const firstEntered = new Promise<void>((resolve) => {
			markFirstEntered = resolve;
		});
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});

		const cards = new Map<string, CrewPushbackItem>([
			[
				'PB-QUEUE-1',
				{
					pushbackId: 'PB-QUEUE-1',
					taskId: 't1',
					effortId: 'EFF-1',
					workspaceHash: 'ws-alpha',
					workspaceLabel: 'maestro',
					personaId: 'edgelord',
					severity: 'strategic',
					safeGateHardBlock: false,
					title: 'First card',
					askSummary: 'Check',
					recommendedCall: 'Approve',
					status: 'open',
					resolutionReason: null,
					resolutionSource: null,
					createdAtMs: 1_700_000_000_000,
					resolvedAtMs: null,
				},
			],
			[
				'PB-ESCALATE-2',
				{
					pushbackId: 'PB-ESCALATE-2',
					taskId: 't2',
					effortId: 'EFF-1',
					workspaceHash: 'ws-alpha',
					workspaceLabel: 'maestro',
					personaId: 'edgelord',
					severity: 'strategic',
					safeGateHardBlock: false,
					title: 'Second card escalated while queued',
					askSummary: 'Check',
					recommendedCall: 'Approve',
					status: 'open',
					resolutionReason: null,
					resolutionSource: null,
					createdAtMs: 1_700_000_000_000,
					resolvedAtMs: null,
				},
			],
		]);

		const dispatchedIds: string[] = [];
		const execRunner: CrewCliExecRunner = async (_bin, argv) => {
			const cardArg = argv.find((a) => a.startsWith('--card=')) ?? '';
			dispatchedIds.push(cardArg);
			if (cardArg === '--card=PB-QUEUE-1') {
				markFirstEntered();
				await firstGate;
			}
			return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
		};

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			execRunner,
			resolvePushbackMeta: (id) => cards.get(id) ?? null,
		});

		const firstPromise = bridge.resolvePushback({
			pushbackId: 'PB-QUEUE-1',
			action: 'approve',
			expectedStatus: 'open',
		});
		await firstEntered;

		// Queue override while PB-ESCALATE-2 is still ordinary strategic (even with caller safeGateHardBlock: false)
		const secondPromise = bridge.resolvePushback({
			pushbackId: 'PB-ESCALATE-2',
			action: 'override',
			reason: 'Try to override before escalation',
			expectedStatus: 'open',
			safeGateHardBlock: false,
		});

		// Escalate PB-ESCALATE-2 to SafeGate hard-block while secondPromise is waiting in queue
		cards.set('PB-ESCALATE-2', {
			...cards.get('PB-ESCALATE-2')!,
			severity: 'hard-block',
			safeGateHardBlock: true,
		});

		releaseFirst();
		const [first, second] = await Promise.all([firstPromise, secondPromise]);

		expect(first.ok).toBe(true);
		expect(second.ok).toBe(false);
		expect(second.errorCode).toBe('SAFEGATE_NON_OVERRIDABLE');
		expect(dispatchedIds).toEqual(['--card=PB-QUEUE-1']);
		expect(cacheDb.listDecisionJournal({ pushbackId: 'PB-ESCALATE-2' })).toHaveLength(0);
	});

	it('preserves external CLI success and blocks duplicate retries if local audit journal append fails', async () => {
		let execCalls = 0;
		const execRunner: CrewCliExecRunner = async () => {
			execCalls += 1;
			return { exitCode: 0, stdout: '{"ok":true}', stderr: '', timedOut: false, notFound: false };
		};

		const appendSpy = vi.spyOn(cacheDb, 'appendDecisionJournal');
		appendSpy.mockImplementationOnce(() => {
			throw new Error('SQLITE_BUSY: database is locked');
		});

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			execRunner,
		});

		const first = await bridge.resolvePushback({
			pushbackId: 'PB-AUDIT-FAIL',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'edgelord',
		});

		// External CLI mutated state: must report ok: true + crewCliSynced: true with degraded audit notice
		expect(first.ok).toBe(true);
		expect(first.crewCliSynced).toBe(true);
		expect(first.persistedTo).toBe('crew_cli');
		expect(first.journalId).toBeNull();
		expect(first.error).toMatch(/local audit journal append failed/i);
		expect(execCalls).toBe(1);

		// Retry must NOT re-dispatch external CLI; it reconciles the pending audit row and returns CONFLICT
		const retry = await bridge.resolvePushback({
			pushbackId: 'PB-AUDIT-FAIL',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'edgelord',
		});
		expect(retry.ok).toBe(false);
		expect(retry.errorCode).toBe('CONFLICT');
		expect(execCalls).toBe(1);
		expect(cacheDb.getLatestDecisionForPushback('PB-AUDIT-FAIL')).not.toBeNull();
		appendSpy.mockRestore();
	});

	it('terminates a child that ignores SIGTERM within a bounded deadline (POSIX)', async () => {
		if (process.platform === 'win32') return;
		const stubbornBin = path.join(tmpDir, 'stubborn-crew');
		fs.writeFileSync(stubbornBin, '#!/bin/sh\ntrap "" TERM\nwhile true; do sleep 1; done\n', {
			mode: 0o755,
		});
		fs.chmodSync(stubbornBin, 0o755);

		const t0 = Date.now();
		const res = await defaultCrewCliExecRunner(stubbornBin, [], {
			env: buildScrubbedCrewCliEnv(configDir),
			timeoutMs: 250,
			maxBuffer: 16 * 1024,
			shell: false,
		});
		const elapsed = Date.now() - t0;

		expect(res.timedOut).toBe(true);
		expect(elapsed).toBeLessThan(3_000);
	});

	it('persists pending audit rows durably and reconciles them from a brand-new CrewCliBridge without re-invoking CLI', async () => {
		let execCalls = 0;
		const execRunner: CrewCliExecRunner = async () => {
			execCalls += 1;
			return { exitCode: 0, stdout: '{"ok":true}', stderr: '', timedOut: false, notFound: false };
		};

		const appendSpy = vi.spyOn(cacheDb, 'appendDecisionJournal');
		appendSpy.mockImplementationOnce(() => {
			throw new Error('SQLITE_BUSY: database is locked');
		});

		const recoveryPath = path.join(tmpDir, 'crew-pending-audit.json');
		const firstBridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			pendingAuditRecoveryPath: recoveryPath,
			execRunner,
			now: () => 1_700_000_900_000,
		});

		const first = await firstBridge.resolvePushback({
			pushbackId: 'PB-DURABLE-1',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'edgelord',
			workspaceHash: 'ws-durable',
		});

		expect(first.ok).toBe(true);
		expect(first.crewCliSynced).toBe(true);
		expect(first.persistedTo).toBe('crew_cli');
		expect(first.journalId).toBeNull();
		expect(first.error).toMatch(/persisted for durable recovery/i);
		expect(execCalls).toBe(1);
		expect(fs.existsSync(recoveryPath)).toBe(true);
		if (process.platform !== 'win32') {
			const mode = fs.statSync(recoveryPath).mode & 0o777;
			expect(mode).toBe(0o600);
		}
		expect(cacheDb.getLatestDecisionForPushback('PB-DURABLE-1', 'ws-durable')).toBeNull();
		appendSpy.mockRestore();

		// Simulate app restart / CrewService replacing CrewCliBridge with a brand-new instance
		const replacementExec = vi.fn<CrewCliExecRunner>();
		const secondBridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			pendingAuditRecoveryPath: recoveryPath,
			execRunner: replacementExec,
		});

		const reconciled = secondBridge.reconcilePendingAuditJournal();
		expect(reconciled).toEqual({ reconciled: 1, remaining: 0 });
		expect(replacementExec).not.toHaveBeenCalled();
		expect(execCalls).toBe(1);

		const saved = cacheDb.getLatestDecisionForPushback('PB-DURABLE-1', 'ws-durable');
		expect(saved).toMatchObject({
			pushbackId: 'PB-DURABLE-1',
			workspaceId: 'ws-durable',
			action: 'approve',
			persistedTo: 'crew_cli',
			cliExitCode: 0,
		});
		expect(fs.existsSync(recoveryPath)).toBe(false);

		// A subsequent retry on a third bridge must also fail with CONFLICT without calling CLI
		const thirdBridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			pendingAuditRecoveryPath: recoveryPath,
			execRunner: replacementExec,
		});
		const retry = await thirdBridge.resolvePushback({
			pushbackId: 'PB-DURABLE-1',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'edgelord',
			workspaceHash: 'ws-durable',
		});
		expect(retry.ok).toBe(false);
		expect(retry.errorCode).toBe('CONFLICT');
		expect(replacementExec).not.toHaveBeenCalled();
	});

	it('explicitly reports durable recovery failure when recovery persistence path is unwritable', async () => {
		let execCalls = 0;
		const execRunner: CrewCliExecRunner = async () => {
			execCalls += 1;
			return { exitCode: 0, stdout: '{"ok":true}', stderr: '', timedOut: false, notFound: false };
		};

		const appendSpy = vi.spyOn(cacheDb, 'appendDecisionJournal');
		appendSpy.mockImplementationOnce(() => {
			throw new Error('SQLITE_BUSY: database is locked');
		});

		// Point recovery path at an existing directory so atomic file replacement fails deterministically
		const unwritableRecoveryTarget = path.join(tmpDir, 'recovery-dir-blocker');
		fs.mkdirSync(unwritableRecoveryTarget, { recursive: true });

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			pendingAuditRecoveryPath: unwritableRecoveryTarget,
			execRunner,
		});

		const receipt = await bridge.resolvePushback({
			pushbackId: 'PB-DURABLE-FAIL',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'edgelord',
		});

		expect(receipt.ok).toBe(true);
		expect(receipt.crewCliSynced).toBe(true);
		expect(receipt.journalId).toBeNull();
		expect(receipt.error).toMatch(/local audit journal append failed/i);
		expect(receipt.error).toMatch(/durable recovery persistence failed/i);
		expect(execCalls).toBe(1);
		appendSpy.mockRestore();

		// Corrupt recovery file is ignored safely on construction
		const corruptPath = path.join(tmpDir, 'corrupt-pending-audit.json');
		fs.writeFileSync(corruptPath, '{not-valid-json', 'utf8');
		expect(
			() =>
				new CrewCliBridge({
					cacheDb,
					configDir,
					crewBinaryPath: fakeCrewBin,
					pendingAuditRecoveryPath: corruptPath,
					execRunner,
				})
		).not.toThrow();
	});

	it('normalizes and validates workspaceHash before dispatch, journal writes, lookups, and durable recovery', async () => {
		let execCalls = 0;
		const execRunner: CrewCliExecRunner = async () => {
			execCalls += 1;
			return { exitCode: 0, stdout: '{"ok":true}', stderr: '', timedOut: false, notFound: false };
		};

		const liveCard: CrewPushbackItem = {
			pushbackId: 'PB-WS-NORM',
			taskId: 't-ws',
			effortId: 'EFF-WS',
			workspaceHash: '  ws-canonical  ',
			workspaceLabel: 'maestro',
			personaId: 'edgelord',
			severity: 'strategic',
			safeGateHardBlock: false,
			title: 'Workspace normalization card',
			askSummary: 'Confirm',
			recommendedCall: 'Approve',
			status: 'open',
			resolutionReason: null,
			resolutionSource: null,
			createdAtMs: 1_700_001_000_000,
			resolvedAtMs: null,
		};

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			execRunner,
			resolvePushbackMeta: (id) => (id === liveCard.pushbackId ? liveCard : null),
		});

		// 1. Overlong (> 128 chars) or blank workspaceHash is rejected BEFORE dispatch so it can never
		//    produce an unreplayable recovery row.
		const tooLong = await bridge.resolvePushback({
			pushbackId: 'PB-WS-LONG',
			action: 'approve',
			expectedStatus: 'open',
			workspaceHash: 'w'.repeat(129),
		});
		expect(tooLong.ok).toBe(false);
		expect(tooLong.errorCode).toBe('INVALID_INPUT');

		const blankWs = await bridge.resolvePushback({
			pushbackId: 'PB-WS-BLANK',
			action: 'approve',
			expectedStatus: 'open',
			workspaceHash: '   ',
		});
		expect(blankWs.ok).toBe(false);
		expect(blankWs.errorCode).toBe('INVALID_INPUT');

		// 2. Conflicting request workspaceHash vs live card workspaceHash is rejected before dispatch.
		const conflicting = await bridge.resolvePushback({
			pushbackId: 'PB-WS-NORM',
			action: 'approve',
			expectedStatus: 'open',
			workspaceHash: 'ws-other',
		});
		expect(conflicting.ok).toBe(false);
		expect(conflicting.errorCode).toBe('CONFLICT');
		expect(execCalls).toBe(0);

		// 3. Padded matching workspaceHash writes trimmed canonical workspaceId; retry hits CONFLICT
		//    even while the board still reports status 'open'.
		const first = await bridge.resolvePushback({
			pushbackId: 'PB-WS-NORM',
			action: 'approve',
			expectedStatus: 'open',
			workspaceHash: '  ws-canonical  ',
		});
		expect(first.ok).toBe(true);
		expect(execCalls).toBe(1);
		expect(cacheDb.getLatestDecisionForPushback('PB-WS-NORM', 'ws-canonical')).toMatchObject({
			pushbackId: 'PB-WS-NORM',
			workspaceId: 'ws-canonical',
		});

		const duplicateRetry = await bridge.resolvePushback({
			pushbackId: 'PB-WS-NORM',
			action: 'approve',
			expectedStatus: 'open',
			workspaceHash: 'ws-canonical',
		});
		expect(duplicateRetry.ok).toBe(false);
		expect(duplicateRetry.errorCode).toBe('CONFLICT');
		expect(execCalls).toBe(1);
	});

	it('allows authoritative reconciliation to release a confirmed uncommitted timeout while keeping ambiguous timeouts blocked', async () => {
		let execCalls = 0;
		let timeoutVerdict: 'unknown' | 'committed' | 'not_committed' = 'unknown';

		const execRunner: CrewCliExecRunner = async () => {
			execCalls += 1;
			if (execCalls === 1) {
				return {
					exitCode: null,
					stdout: '',
					stderr: '',
					timedOut: true,
					notFound: false,
					errorMessage: 'crew CLI timed out',
				};
			}
			return { exitCode: 0, stdout: '{"ok":true}', stderr: '', timedOut: false, notFound: false };
		};

		const openCard: CrewPushbackItem = {
			pushbackId: 'PB-TIMEOUT-REC',
			taskId: 't-rec',
			effortId: 'EFF-REC',
			workspaceHash: 'ws-rec',
			workspaceLabel: 'maestro',
			personaId: 'edgelord',
			severity: 'strategic',
			safeGateHardBlock: false,
			title: 'Timeout reconciliation card',
			askSummary: 'Confirm',
			recommendedCall: 'Approve',
			status: 'open',
			resolutionReason: null,
			resolutionSource: null,
			createdAtMs: 1_700_002_000_000,
			resolvedAtMs: null,
		};

		const bridge = new CrewCliBridge({
			cacheDb,
			configDir,
			crewBinaryPath: fakeCrewBin,
			execRunner,
			resolvePushbackMeta: (id) => (id === openCard.pushbackId ? openCard : null),
			reconcileTimeoutStatus: async () => timeoutVerdict,
		});

		const timedOut = await bridge.resolvePushback({
			pushbackId: 'PB-TIMEOUT-REC',
			action: 'approve',
			expectedStatus: 'open',
			workspaceHash: 'ws-rec',
		});
		expect(timedOut.ok).toBe(false);
		expect(timedOut.errorCode).toBe('TIMEOUT');
		expect(bridge.hasUnresolvedTimeout('PB-TIMEOUT-REC')).toBe(true);
		expect(execCalls).toBe(1);

		// While outcome is ambiguous ('unknown'), retry and explicit reconcile MUST stay blocked
		const blockedRetry = await bridge.resolvePushback({
			pushbackId: 'PB-TIMEOUT-REC',
			action: 'approve',
			expectedStatus: 'open',
			workspaceHash: 'ws-rec',
		});
		expect(blockedRetry.ok).toBe(false);
		expect(blockedRetry.errorCode).toBe('CONFLICT');
		expect(execCalls).toBe(1);

		const unknownReconcile = await bridge.reconcileUnresolvedTimeout('PB-TIMEOUT-REC', async () => {
			throw new Error('probe unreachable');
		});
		expect(unknownReconcile.status).toBe('still_unresolved');
		expect(bridge.hasUnresolvedTimeout('PB-TIMEOUT-REC')).toBe(true);

		// Once authoritative check confirms the prior command did NOT commit, reconciliation releases it
		timeoutVerdict = 'not_committed';
		const released = await bridge.reconcileUnresolvedTimeout('PB-TIMEOUT-REC');
		expect(released.status).toBe('released_uncommitted');
		expect(bridge.hasUnresolvedTimeout('PB-TIMEOUT-REC')).toBe(false);

		// Retry now succeeds cleanly
		const succeeded = await bridge.resolvePushback({
			pushbackId: 'PB-TIMEOUT-REC',
			action: 'approve',
			expectedStatus: 'open',
			workspaceHash: 'ws-rec',
		});
		expect(succeeded.ok).toBe(true);
		expect(succeeded.status).toBe('approved');
		expect(execCalls).toBe(2);
	});

	it('persists unresolved timeouts across bridge restart and resolves pushbacks by (workspaceHash, pushbackId) with ambiguity rejection', async () => {
		const fileDbPath = path.join(tmpDir, 'crew-cache-timeouts.sqlite');
		const fileCacheDb = new CrewCacheDB(fileDbPath);
		fileCacheDb.initialize();

		try {
			const cardWsA: CrewPushbackItem = {
				pushbackId: 'PB-SHARED-1',
				taskId: 't-a',
				effortId: 'EFF-A',
				workspaceHash: 'ws-alpha',
				workspaceLabel: 'alpha',
				personaId: 'edgelord',
				severity: 'critical',
				safeGateHardBlock: false,
				title: 'Alpha card',
				askSummary: 'Confirm alpha',
				recommendedCall: 'Approve',
				status: 'open',
				resolutionReason: null,
				resolutionSource: null,
				createdAtMs: 1_700_003_000_000,
				resolvedAtMs: null,
			};
			const cardWsB: CrewPushbackItem = {
				...cardWsA,
				taskId: 't-b',
				effortId: 'EFF-B',
				workspaceHash: 'ws-beta',
				workspaceLabel: 'beta',
				title: 'Beta card',
			};

			const matchFn = (id: string, ws?: string | null): CrewPushbackItem[] =>
				[cardWsA, cardWsB].filter((c) => c.pushbackId === id && (!ws || c.workspaceHash === ws));

			let execCalls = 0;
			const execRunner: CrewCliExecRunner = async () => {
				execCalls += 1;
				if (execCalls === 1) {
					return {
						exitCode: null,
						stdout: '',
						stderr: '',
						timedOut: true,
						notFound: false,
						errorMessage: 'Timed out',
					};
				}
				return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
			};

			const bridge1 = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				execRunner,
				resolvePushbackMatches: matchFn,
			});

			// 1. Omitting workspaceHash when multiple workspaces share PB-SHARED-1 rejects as ambiguous CONFLICT
			const ambiguous = await bridge1.resolvePushback({
				pushbackId: 'PB-SHARED-1',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(ambiguous.ok).toBe(false);
			expect(ambiguous.errorCode).toBe('CONFLICT');
			expect(ambiguous.error).toMatch(/ambiguous/i);
			expect(execCalls).toBe(0);

			// 2. Timeout on ws-alpha persists durable marker to disk
			const timedOutA = await bridge1.resolvePushback({
				pushbackId: 'PB-SHARED-1',
				workspaceHash: 'ws-alpha',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(timedOutA.ok).toBe(false);
			expect(timedOutA.errorCode).toBe('TIMEOUT');
			expect(bridge1.getUnresolvedTimeoutsPath()).not.toBeNull();
			expect(fs.existsSync(bridge1.getUnresolvedTimeoutsPath()!)).toBe(true);

			// 3. Same pushbackId on ws-beta is NOT blocked by ws-alpha's timeout and resolves cleanly
			const resolvedB = await bridge1.resolvePushback({
				pushbackId: 'PB-SHARED-1',
				workspaceHash: 'ws-beta',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(resolvedB.ok).toBe(true);
			expect(fileCacheDb.getLatestDecisionForPushback('PB-SHARED-1', 'ws-beta')).not.toBeNull();
			expect(fileCacheDb.getLatestDecisionForPushback('PB-SHARED-1', 'ws-alpha')).toBeNull();

			// 4. Restart / bridge replacement reloads durable timeout marker and keeps ws-alpha blocked
			let reconcileVerdict: 'unknown' | 'not_committed' = 'unknown';
			const bridge2 = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				execRunner,
				resolvePushbackMatches: matchFn,
				reconcileTimeoutStatus: async () => reconcileVerdict,
			});
			expect(bridge2.hasUnresolvedTimeout('PB-SHARED-1', 'ws-alpha')).toBe(true);
			const blockedAfterRestart = await bridge2.resolvePushback({
				pushbackId: 'PB-SHARED-1',
				workspaceHash: 'ws-alpha',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(blockedAfterRestart.ok).toBe(false);
			expect(blockedAfterRestart.errorCode).toBe('CONFLICT');

			// 5. Once reconciliation confirms not_committed, retry succeeds and removes durable file
			reconcileVerdict = 'not_committed';
			const recoveredA = await bridge2.resolvePushback({
				pushbackId: 'PB-SHARED-1',
				workspaceHash: 'ws-alpha',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(recoveredA.ok).toBe(true);
			expect(bridge2.hasUnresolvedTimeout('PB-SHARED-1', 'ws-alpha')).toBe(false);
			expect(fs.existsSync(bridge2.getUnresolvedTimeoutsPath()!)).toBe(false);
		} finally {
			fileCacheDb.close();
		}
	});

	it('fails closed when pre-dispatch timeout guard cannot be persisted, preserves output-cap overflow as unresolved, refreshes metadata after not_committed reconciliation, and coordinates concurrent bridges without dropping markers', async () => {
		const dbFile = path.join(tmpDir, 'hardened-bridge-cache.sqlite');
		const fileCacheDb = new CrewCacheDB(dbFile);
		fileCacheDb.initialize();

		try {
			// 1. Pre-dispatch durable guard failure (e.g. target recovery path is a directory) fails closed WITHOUT invoking CLI
			const blockedTimeoutPath = path.join(tmpDir, 'blocked-timeouts-dir');
			fs.mkdirSync(blockedTimeoutPath, { recursive: true });
			let blockedExecCalls = 0;
			const blockedBridge = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: blockedTimeoutPath,
				execRunner: async () => {
					blockedExecCalls += 1;
					return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
				},
			});
			const blockedRes = await blockedBridge.resolvePushback({
				pushbackId: 'PB-PREGUARD-FAIL',
				workspaceHash: 'ws-guard',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(blockedRes.ok).toBe(false);
			expect(blockedRes.errorCode).toBe('CLI_ERROR');
			expect(blockedRes.error).toMatch(/pre-dispatch|fail-closed/i);
			expect(blockedExecCalls).toBe(0);

			// 2. Output-cap overflow with non-zero/null exit code keeps mutation unresolved and blocks retry
			const overflowTimeoutPath = path.join(tmpDir, 'overflow-timeouts.json');
			let overflowCalls = 0;
			const overflowBridge = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: overflowTimeoutPath,
				execRunner: async () => {
					overflowCalls += 1;
					return {
						exitCode: null,
						stdout: 'x'.repeat(1024),
						stderr: '',
						timedOut: false,
						overflowed: true,
						notFound: false,
						errorMessage: 'crew CLI output exceeded maxBuffer.',
					};
				},
			});
			const overflowRes = await overflowBridge.resolvePushback({
				pushbackId: 'PB-OVERFLOW-1',
				workspaceHash: 'ws-ovf',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(overflowRes.ok).toBe(false);
			expect(overflowRes.error).toMatch(/unresolved/i);
			expect(overflowBridge.hasUnresolvedTimeout('PB-OVERFLOW-1', 'ws-ovf')).toBe(true);
			expect(fs.existsSync(overflowTimeoutPath)).toBe(true);

			const retryOverflow = await overflowBridge.resolvePushback({
				pushbackId: 'PB-OVERFLOW-1',
				workspaceHash: 'ws-ovf',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(retryOverflow.ok).toBe(false);
			expect(retryOverflow.errorCode).toBe('CONFLICT');
			expect(overflowCalls).toBe(1);

			// 3. Re-fetch card metadata & SafeGate policy AFTER not_committed reconciliation wait
			const recPath = path.join(tmpDir, 'reconcile-refresh-timeouts.json');
			let liveMeta: CrewPushbackItem = {
				pushbackId: 'PB-RECONCILE-SHIFT',
				personaId: 'edgelord',
				workspaceHash: 'ws-shift',
				effortId: 'eff-shift',
				title: 'Initial soft warning',
				rationale: 'Soft warning',
				severity: 'warning',
				safeGateHardBlock: false,
				status: 'open',
				createdAtMs: 1_700_000_000_000,
				resolvedAtMs: null,
			};
			let shiftExecCalls = 0;
			const shiftBridge = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: recPath,
				resolvePushbackMatches: (id, ws) =>
					id === liveMeta.pushbackId && (!ws || ws === liveMeta.workspaceHash) ? [liveMeta] : [],
				reconcileTimeoutStatus: async () => {
					// Simulate card being escalated to SafeGate hard-block during async reconciliation wait
					liveMeta = { ...liveMeta, severity: 'hard-block', safeGateHardBlock: true };
					return 'not_committed';
				},
				execRunner: async () => {
					shiftExecCalls += 1;
					if (shiftExecCalls === 1) {
						return { exitCode: null, stdout: '', stderr: '', timedOut: true, notFound: false };
					}
					return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
				},
			});
			const firstTimeout = await shiftBridge.resolvePushback({
				pushbackId: 'PB-RECONCILE-SHIFT',
				workspaceHash: 'ws-shift',
				action: 'override',
				reason: 'Justification for warning override',
				expectedStatus: 'open',
			});
			expect(firstTimeout.ok).toBe(false);
			expect(firstTimeout.errorCode).toBe('TIMEOUT');
			expect(shiftExecCalls).toBe(1);

			// Retry reconciles as not_committed, refreshes liveMeta (now hard-block!), and MUST block override without dispatching CLI
			const afterShift = await shiftBridge.resolvePushback({
				pushbackId: 'PB-RECONCILE-SHIFT',
				workspaceHash: 'ws-shift',
				action: 'override',
				reason: 'Justification for warning override',
				expectedStatus: 'open',
			});
			expect(afterShift.ok).toBe(false);
			expect(afterShift.errorCode).toBe('SAFEGATE_NON_OVERRIDABLE');
			expect(shiftExecCalls).toBe(1);

			// 4. Two concurrent bridges with SEPARATE write queues sharing the same configDir/timeouts file
			//    must preserve BOTH timeout markers when each times out on a different card.
			const sharedTimeoutsPath = path.join(tmpDir, 'concurrent-bridges-timeouts.json');
			const timeoutExec: CrewCliExecRunner = async () => ({
				exitCode: null,
				stdout: '',
				stderr: '',
				timedOut: true,
				notFound: false,
				errorMessage: 'Timed out',
			});
			const bridgeA = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: sharedTimeoutsPath,
				execRunner: timeoutExec,
			});
			const bridgeB = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: sharedTimeoutsPath,
				execRunner: timeoutExec,
			});
			const [resA, resB] = await Promise.all([
				bridgeA.resolvePushback({
					pushbackId: 'PB-CONC-1',
					workspaceHash: 'ws-shared',
					action: 'approve',
					expectedStatus: 'open',
				}),
				bridgeB.resolvePushback({
					pushbackId: 'PB-CONC-2',
					workspaceHash: 'ws-shared',
					action: 'approve',
					expectedStatus: 'open',
				}),
			]);
			expect(resA.errorCode).toBe('TIMEOUT');
			expect(resB.errorCode).toBe('TIMEOUT');

			const bridgeC = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: sharedTimeoutsPath,
				execRunner: timeoutExec,
			});
			expect(bridgeC.hasUnresolvedTimeout('PB-CONC-1', 'ws-shared')).toBe(true);
			expect(bridgeC.hasUnresolvedTimeout('PB-CONC-2', 'ws-shared')).toBe(true);
		} finally {
			fileCacheDb.close();
		}
	});

	it('persists a durable local non-retryable journal record before clearing the timeout marker when reconciliation returns committed', async () => {
		const dbFile = path.join(tmpDir, 'commit-reconcile-cache.sqlite');
		const timeoutsPath = path.join(tmpDir, 'commit-reconcile-timeouts.json');
		const fileCacheDb = new CrewCacheDB(dbFile);
		fileCacheDb.initialize();
		try {
			let execCalls = 0;
			let reconcileCalls = 0;
			// Local card remains 'open' (simulating external board lag after CLI commit)
			const staleOpenCard: CrewPushbackItem = {
				pushbackId: 'PB-COMMIT-LAG',
				personaId: 'edgelord',
				workspaceHash: 'ws-lag',
				effortId: 'eff-lag',
				title: 'Delayed board refresh',
				rationale: 'Wait for sync',
				severity: 'warning',
				safeGateHardBlock: false,
				status: 'open',
				createdAtMs: 1_700_000_000_000,
				resolvedAtMs: null,
			};

			const bridge1 = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: timeoutsPath,
				resolvePushbackMatches: (id, ws) =>
					id === staleOpenCard.pushbackId && (!ws || ws === staleOpenCard.workspaceHash)
						? [staleOpenCard]
						: [],
				reconcileTimeoutStatus: async () => {
					reconcileCalls += 1;
					return 'committed';
				},
				execRunner: async () => {
					execCalls += 1;
					return { exitCode: null, stdout: '', stderr: '', timedOut: true, notFound: false };
				},
			});

			// 1. First attempt times out -> marker persisted
			const firstRes = await bridge1.resolvePushback({
				pushbackId: 'PB-COMMIT-LAG',
				workspaceHash: 'ws-lag',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(firstRes.errorCode).toBe('TIMEOUT');
			expect(execCalls).toBe(1);
			expect(bridge1.hasUnresolvedTimeout('PB-COMMIT-LAG', 'ws-lag')).toBe(true);

			// 2. Reconciliation confirms 'committed' while local card is still open:
			//    MUST write durable local journal record BEFORE clearing timeout marker
			const recRes = await bridge1.reconcileUnresolvedTimeout('PB-COMMIT-LAG', undefined, 'ws-lag');
			expect(recRes.status).toBe('confirmed_committed');
			expect(reconcileCalls).toBe(1);
			expect(bridge1.hasUnresolvedTimeout('PB-COMMIT-LAG', 'ws-lag')).toBe(false);
			expect(fileCacheDb.getLatestDecisionForPushback('PB-COMMIT-LAG', 'ws-lag')).not.toBeNull();

			// 3. Subsequent retry from a fresh bridge (before external board refreshes) MUST return CONFLICT without re-dispatching
			const bridge2 = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: timeoutsPath,
				resolvePushbackMatches: (id, ws) =>
					id === staleOpenCard.pushbackId && (!ws || ws === staleOpenCard.workspaceHash)
						? [staleOpenCard]
						: [],
				execRunner: async () => {
					execCalls += 1;
					return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
				},
			});
			const retryRes = await bridge2.resolvePushback({
				pushbackId: 'PB-COMMIT-LAG',
				workspaceHash: 'ws-lag',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(retryRes.ok).toBe(false);
			expect(retryRes.errorCode).toBe('CONFLICT');
			expect(execCalls).toBe(1);
		} finally {
			fileCacheDb.close();
		}
	});

	it('records the action that actually committed during timeout recovery and blocks legacy markers lacking action (CodeRabbit Major #1)', async () => {
		const dbFile = path.join(tmpDir, 'action-reconcile-cache.sqlite');
		const timeoutsPath = path.join(tmpDir, 'action-reconcile-timeouts.json');
		const fileCacheDb = new CrewCacheDB(dbFile);
		fileCacheDb.initialize();
		try {
			// 1. Timeout on 'guidance' -> explicit reconciliation from a fresh bridge records 'guidance' (NOT 'approve')
			const guidanceBridge1 = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: timeoutsPath,
				execRunner: async () => ({
					exitCode: null,
					stdout: '',
					stderr: '',
					timedOut: true,
					notFound: false,
				}),
			});
			const guidanceTimeout = await guidanceBridge1.resolvePushback({
				pushbackId: 'PB-GUIDANCE-EXPLICIT',
				workspaceHash: 'ws-act',
				action: 'guidance',
				reason: 'Add negative test before merge',
				expectedStatus: 'open',
			});
			expect(guidanceTimeout.ok).toBe(false);
			expect(guidanceTimeout.errorCode).toBe('TIMEOUT');
			expect(fs.existsSync(timeoutsPath)).toBe(true);

			const guidanceBridge2 = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: timeoutsPath,
				reconcileTimeoutStatus: async () => 'committed',
				execRunner: vi.fn<CrewCliExecRunner>(),
			});
			const explicitRec = await guidanceBridge2.reconcileUnresolvedTimeout(
				'PB-GUIDANCE-EXPLICIT',
				undefined,
				'ws-act'
			);
			expect(explicitRec.status).toBe('confirmed_committed');
			expect(guidanceBridge2.hasUnresolvedTimeout('PB-GUIDANCE-EXPLICIT', 'ws-act')).toBe(false);
			const explicitRow = fileCacheDb.getLatestDecisionForPushback(
				'PB-GUIDANCE-EXPLICIT',
				'ws-act'
			);
			expect(explicitRow?.action).toBe('guidance');

			// 2. Timeout on 'guidance' followed by automatic recovery on a retry with a DIFFERENT action ('approve')
			//    MUST record 'guidance' (the original action from the marker, NOT the retry's 'approve')
			let autoExecCalls = 0;
			const autoBridge = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: timeoutsPath,
				reconcileTimeoutStatus: async () => 'committed',
				execRunner: async () => {
					autoExecCalls += 1;
					return { exitCode: null, stdout: '', stderr: '', timedOut: true, notFound: false };
				},
			});
			const autoTimeout = await autoBridge.resolvePushback({
				pushbackId: 'PB-GUIDANCE-AUTO',
				workspaceHash: 'ws-act',
				action: 'guidance',
				reason: 'Retry with tighter scope',
				expectedStatus: 'open',
			});
			expect(autoTimeout.errorCode).toBe('TIMEOUT');
			expect(autoExecCalls).toBe(1);

			const autoRetryDifferentAction = await autoBridge.resolvePushback({
				pushbackId: 'PB-GUIDANCE-AUTO',
				workspaceHash: 'ws-act',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(autoRetryDifferentAction.ok).toBe(false);
			expect(autoRetryDifferentAction.errorCode).toBe('CONFLICT');
			expect(autoExecCalls).toBe(1);
			const autoRow = fileCacheDb.getLatestDecisionForPushback('PB-GUIDANCE-AUTO', 'ws-act');
			expect(autoRow?.action).toBe('guidance');

			// 3. Authoritative reconciler committed action takes precedence over marker action
			const authTimeout = await autoBridge.resolvePushback({
				pushbackId: 'PB-AUTH-ACTION',
				workspaceHash: 'ws-act',
				action: 'guidance',
				reason: 'Initial guidance',
				expectedStatus: 'open',
			});
			expect(authTimeout.errorCode).toBe('TIMEOUT');
			const authRec = await autoBridge.reconcileUnresolvedTimeout(
				'PB-AUTH-ACTION',
				async () => ({ status: 'committed', action: 'override' }),
				'ws-act'
			);
			expect(authRec.status).toBe('confirmed_committed');
			expect(fileCacheDb.getLatestDecisionForPushback('PB-AUTH-ACTION', 'ws-act')?.action).toBe(
				'override'
			);

			// 4. Legacy / invalid-action marker on disk WITHOUT an authoritative committed action
			//    MUST stay blocked (still_unresolved / CONFLICT) WITHOUT inventing 'approve'
			const legacyBridge = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: timeoutsPath,
				reconcileTimeoutStatus: async () => 'committed',
				execRunner: vi.fn<CrewCliExecRunner>(),
			});
			const configKey = legacyBridge.getLockKey();
			fs.writeFileSync(
				timeoutsPath,
				JSON.stringify(
					{
						version: 1,
						entries: [
							{
								configKey,
								workspaceId: 'ws-legacy',
								pushbackId: 'PB-LEGACY-NO-ACTION',
								timedOutAtMs: 1_700_005_000_000,
							},
							{
								configKey,
								workspaceId: 'ws-legacy',
								pushbackId: 'PB-LEGACY-BAD-ACTION',
								timedOutAtMs: 1_700_005_000_001,
								action: 'not-a-real-action',
							},
						],
					},
					null,
					2
				),
				'utf8'
			);

			const legacyExec = vi.fn<CrewCliExecRunner>();
			const reloadedLegacyBridge = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				unresolvedTimeoutsPath: timeoutsPath,
				reconcileTimeoutStatus: async () => 'committed',
				execRunner: legacyExec,
			});

			for (const legacyId of ['PB-LEGACY-NO-ACTION', 'PB-LEGACY-BAD-ACTION']) {
				expect(reloadedLegacyBridge.hasUnresolvedTimeout(legacyId, 'ws-legacy')).toBe(true);
				const recResult = await reloadedLegacyBridge.reconcileUnresolvedTimeout(
					legacyId,
					undefined,
					'ws-legacy'
				);
				expect(recResult.status).toBe('still_unresolved');
				expect(reloadedLegacyBridge.hasUnresolvedTimeout(legacyId, 'ws-legacy')).toBe(true);
				expect(fileCacheDb.getLatestDecisionForPushback(legacyId, 'ws-legacy')).toBeNull();

				const retryResult = await reloadedLegacyBridge.resolvePushback({
					pushbackId: legacyId,
					workspaceHash: 'ws-legacy',
					action: 'approve',
					expectedStatus: 'open',
				});
				expect(retryResult.ok).toBe(false);
				expect(retryResult.errorCode).toBe('CONFLICT');
				expect(reloadedLegacyBridge.hasUnresolvedTimeout(legacyId, 'ws-legacy')).toBe(true);
				expect(fileCacheDb.getLatestDecisionForPushback(legacyId, 'ws-legacy')).toBeNull();
			}
			expect(legacyExec).not.toHaveBeenCalled();
		} finally {
			fileCacheDb.close();
		}
	});

	it('keeps the durable retry guard persisted when CLI succeeds externally but both SQLite journal and pending-audit writes fail (CodeRabbit Major #2)', async () => {
		const dbFile = path.join(tmpDir, 'both-audit-fail-cache.sqlite');
		const timeoutsPath = path.join(tmpDir, 'both-audit-fail-timeouts.json');
		const unwritablePendingAuditPath = path.join(tmpDir, 'unwritable-pending-audit-dir');
		fs.mkdirSync(unwritablePendingAuditPath, { recursive: true });

		const fileCacheDb = new CrewCacheDB(dbFile);
		fileCacheDb.initialize();
		try {
			let firstExecCalls = 0;
			const firstExecRunner: CrewCliExecRunner = async () => {
				firstExecCalls += 1;
				return {
					exitCode: 0,
					stdout: '{"ok":true}',
					stderr: '',
					timedOut: false,
					notFound: false,
				};
			};

			const appendSpy = vi.spyOn(fileCacheDb, 'appendDecisionJournal');
			appendSpy.mockImplementationOnce(() => {
				throw new Error('SQLITE_BUSY: database is locked');
			});

			const bridge1 = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				pendingAuditRecoveryPath: unwritablePendingAuditPath,
				unresolvedTimeoutsPath: timeoutsPath,
				execRunner: firstExecRunner,
			});

			const firstReceipt = await bridge1.resolvePushback({
				pushbackId: 'PB-BOTH-AUDIT-FAIL',
				workspaceHash: 'ws-both-fail',
				action: 'guidance',
				reason: 'Hold rollout until smoke passes',
				expectedStatus: 'open',
				personaId: 'edgelord',
			});

			// External CLI succeeded -> must return ok: true + crewCliSynced: true + audit warning
			expect(firstReceipt.ok).toBe(true);
			expect(firstReceipt.crewCliSynced).toBe(true);
			expect(firstReceipt.persistedTo).toBe('crew_cli');
			expect(firstReceipt.journalId).toBeNull();
			expect(firstReceipt.error).toMatch(/local audit journal append failed/i);
			expect(firstReceipt.error).toMatch(/durable recovery persistence failed/i);
			expect(firstExecCalls).toBe(1);

			// Neither SQLite nor pending-audit succeeded -> durable retry guard MUST remain persisted!
			expect(
				fileCacheDb.getLatestDecisionForPushback('PB-BOTH-AUDIT-FAIL', 'ws-both-fail')
			).toBeNull();
			expect(bridge1.hasUnresolvedTimeout('PB-BOTH-AUDIT-FAIL', 'ws-both-fail')).toBe(true);
			expect(fs.existsSync(timeoutsPath)).toBe(true);
			appendSpy.mockRestore();

			// Replacement bridge instance after restart MUST reload the persisted retry guard and block duplicate CLI dispatch
			const replacementExec = vi.fn<CrewCliExecRunner>();
			const bridge2 = new CrewCliBridge({
				cacheDb: fileCacheDb,
				configDir,
				crewBinaryPath: fakeCrewBin,
				pendingAuditRecoveryPath: unwritablePendingAuditPath,
				unresolvedTimeoutsPath: timeoutsPath,
				execRunner: replacementExec,
			});

			expect(bridge2.hasUnresolvedTimeout('PB-BOTH-AUDIT-FAIL', 'ws-both-fail')).toBe(true);
			const duplicateAttempt = await bridge2.resolvePushback({
				pushbackId: 'PB-BOTH-AUDIT-FAIL',
				workspaceHash: 'ws-both-fail',
				action: 'approve',
				expectedStatus: 'open',
				personaId: 'edgelord',
			});
			expect(duplicateAttempt.ok).toBe(false);
			expect(duplicateAttempt.errorCode).toBe('CONFLICT');
			expect(replacementExec).not.toHaveBeenCalled();

			// Once reconciled as committed on the replacement bridge, the original 'guidance' action
			// from the persisted retry guard is durably recorded in SQLite and the guard is cleared.
			const reconciled = await bridge2.reconcileUnresolvedTimeout(
				'PB-BOTH-AUDIT-FAIL',
				async () => 'committed',
				'ws-both-fail'
			);
			expect(reconciled.status).toBe('confirmed_committed');
			expect(bridge2.hasUnresolvedTimeout('PB-BOTH-AUDIT-FAIL', 'ws-both-fail')).toBe(false);
			expect(
				fileCacheDb.getLatestDecisionForPushback('PB-BOTH-AUDIT-FAIL', 'ws-both-fail')?.action
			).toBe('guidance');
		} finally {
			fileCacheDb.close();
		}
	});
});
