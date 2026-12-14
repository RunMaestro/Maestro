import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CREW_CACHE_SCHEMA_VERSION, CrewCacheDB } from '../../../main/crew/crew-cache-db';
import {
	buildPushbackResolveArgv,
	buildScrubbedCrewCliEnv,
	CrewCliBridge,
	defaultCrewCliExecRunner,
	resolveCrewBinary,
	type CrewCliBridgeOptions,
	type CrewCliExecOptions,
	type CrewCliExecResult,
	type CrewCliExecRunner,
} from '../../../main/crew/crew-cli-bridge';
import {
	CREW_CLI_BRIDGE_TIMEOUT_MS,
	MAX_PUSHBACK_REASON_CHARS,
} from '../../../shared/crew/constants';
import type { CrewPushbackItem } from '../../../shared/crew/types';
import { CREW_FIRST_PARTY_PLUGIN } from '../../../shared/plugins/first-party';
import {
	makeExecutableFile,
	makePushbackCard,
	makeTempDir,
	type TempDirHandle,
} from '../../helpers/crewFixtures';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);

const OK_RES: CrewCliExecResult = {
	exitCode: 0,
	stdout: '{"ok":true}',
	stderr: '',
	timedOut: false,
	notFound: false,
};
const TIMEOUT_RES: CrewCliExecResult = {
	exitCode: null,
	stdout: '',
	stderr: '',
	timedOut: true,
	notFound: false,
	errorMessage: 'Timed out',
};
const makeGate = () => {
	let release!: () => void;
	const promise = new Promise<void>((r) => {
		release = r;
	});
	return { promise, release };
};

describe('CP-07-01: CrewCliBridge, crew-cache.sqlite v2 & Phase 6 Contracts', () => {
	let tmp: TempDirHandle;
	let tmpDir: string;
	let configDir: string;
	let fakeCrewBin: string;
	let cacheDb: CrewCacheDB;

	const makeBridge = (overrides: Partial<CrewCliBridgeOptions> = {}) =>
		new CrewCliBridge({ cacheDb, configDir, crewBinaryPath: fakeCrewBin, ...overrides });

	beforeEach(() => {
		tmp = makeTempDir('crew-cli-bridge-');
		tmpDir = tmp.dir;
		configDir = path.join(tmpDir, 'crew-config');
		fs.mkdirSync(configDir, { recursive: true });
		fakeCrewBin = path.join(tmpDir, process.platform === 'win32' ? 'crew.exe' : 'crew');
		makeExecutableFile(fakeCrewBin);
		cacheDb = new CrewCacheDB(path.join(tmpDir, 'crew-cache.sqlite'));
		cacheDb.initialize();
	});

	afterEach(() => {
		cacheDb.close();
		tmp.cleanup();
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
		expect(() =>
			cacheDb.database
				.prepare('UPDATE crew_decision_journal SET action = ? WHERE id = ?')
				.run('override', 'dec_1')
		).toThrow(/append-only/i);
		expect(() =>
			cacheDb.database.prepare('DELETE FROM crew_decision_journal WHERE id = ?').run('dec_1')
		).toThrow(/append-only/i);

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
		const bridge = makeBridge({
			execRunner: async (bin, argv, options) => (calls.push({ bin, argv, options }), OK_RES),
			baseEnv: {
				PATH: '/usr/bin:/bin',
				HOME: '/Users/tester',
				ANTHROPIC_API_KEY: ['sk', 'ant', 'api03', 'supersecret12345678901234567890'].join('-'),
				OPENAI_API_KEY: ['sk', 'proj', 'secret12345678901234567890'].join('-'),
				LD_PRELOAD: '/tmp/evil.so',
				DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
				NODE_OPTIONS: '--require=/tmp/hook.js',
			},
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
		expect(receipt).toMatchObject({
			ok: true,
			persistedTo: 'crew_cli',
			crewCliSynced: true,
			cliExitCode: 0,
			status: 'overridden',
		});
		expect(calls).toHaveLength(1);
		const call = calls[0];
		expect(call.options.shell).toBe(false);
		expect(call.options.timeoutMs).toBeLessThanOrEqual(CREW_CLI_BRIDGE_TIMEOUT_MS);
		expect(call.argv.slice(0, 3)).toEqual(['--json', 'mission', 'resolve']);
		expect(call.argv.at(-1)).toBe('--');
		expect(call.argv).not.toContain('--force');
		expect(call.argv).toContain('--note=--force');

		const expectedEnvKeys =
			process.platform === 'win32'
				? ['CREW_CONFIG_DIR', 'HOME', 'PATH', 'USERPROFILE']
				: ['CREW_CONFIG_DIR', 'HOME', 'PATH'];
		expect(Object.keys(call.options.env).sort()).toEqual(expectedEnvKeys);
	});

	it('rejects safeGateHardBlock and hard-block severity overrides without spawning CLI or writing journal', async () => {
		const execRunner = vi.fn<CrewCliExecRunner>();
		const card = makePushbackCard({
			pushbackId: 'PB-SAFE-1',
			severity: 'hard-block',
			safeGateHardBlock: true,
		});
		const bridge = makeBridge({
			execRunner,
			resolvePushbackMeta: (id) => (id === card.pushbackId ? card : null),
		});

		expect(
			await bridge.resolvePushback({
				pushbackId: 'PB-SAFE-1',
				action: 'override',
				reason: 'Ship anyway',
				expectedStatus: 'open',
			})
		).toMatchObject({
			ok: false,
			errorCode: 'SAFEGATE_NON_OVERRIDABLE',
		});
		expect(execRunner).not.toHaveBeenCalled();
		expect(cacheDb.listDecisionJournal({ pushbackId: 'PB-SAFE-1' })).toHaveLength(0);

		execRunner.mockResolvedValueOnce(OK_RES);
		expect(
			await bridge.resolvePushback({
				pushbackId: 'PB-SAFE-1',
				action: 'approve',
				expectedStatus: 'open',
			})
		).toMatchObject({
			ok: true,
			status: 'approved',
		});
		expect(execRunner).toHaveBeenCalledTimes(1);
	});

	it('enforces regex validation, reason bounds, bidi stripping, and DLP scrubbing before dispatch', async () => {
		const capturedArgvs: string[][] = [];
		const bridge = makeBridge({
			execRunner: async (_bin, argv) => (capturedArgvs.push(argv), OK_RES),
		});

		for (const badReq of [
			{ pushbackId: '--inject', action: 'approve' as const, expectedStatus: 'open' as const },
			{
				pushbackId: 'PB-02',
				action: 'approve' as const,
				personaId: '../root',
				expectedStatus: 'open' as const,
			},
			{
				pushbackId: 'PB-02',
				action: 'override' as const,
				reason: '   ',
				expectedStatus: 'open' as const,
			},
			{
				pushbackId: 'PB-02',
				action: 'override' as const,
				reason: 'x'.repeat(MAX_PUSHBACK_REASON_CHARS + 1),
				expectedStatus: 'open' as const,
			},
		]) {
			expect(await bridge.resolvePushback(badReq)).toMatchObject({
				ok: false,
				errorCode: 'INVALID_INPUT',
			});
		}

		const scrubbed = await bridge.resolvePushback({
			pushbackId: 'PB-03',
			action: 'override',
			reason:
				'Approved\u202E with key AKIAIOSFODNN7EXAMPLE and /Users/alice/secret.env and 123-45-6789',
			expectedStatus: 'open',
			personaId: 'rainmaker',
		});
		expect(scrubbed.ok).toBe(true);
		expect(scrubbed.reasonRedacted).not.toMatch(
			/\u202E|AKIAIOSFODNN7EXAMPLE|\/Users\/alice|123-45-6789/
		);
		const noteArg = capturedArgvs[0]?.find((arg) => arg.startsWith('--note='));
		expect(noteArg).toBeDefined();
		expect(noteArg).not.toMatch(/\u202E|AKIAIOSFODNN7EXAMPLE|\/Users\/alice/);
		expect(cacheDb.getLatestDecisionForPushback('PB-03')?.reasonRedacted).toBe(
			scrubbed.reasonRedacted
		);
	});

	it('serializes concurrent resolutions on the same pushbackId and rejects the loser with CONFLICT', async () => {
		const entered = makeGate();
		const gate = makeGate();
		let execCount = 0;
		const bridge = makeBridge({
			execRunner: async () => {
				execCount += 1;
				if (execCount === 1) {
					entered.release();
					await gate.promise;
				}
				return OK_RES;
			},
		});

		const firstP = bridge.resolvePushback({
			pushbackId: 'PB-RACE-1',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'hipster',
		});
		await entered.promise;
		const secondP = bridge.resolvePushback({
			pushbackId: 'PB-RACE-1',
			action: 'override',
			reason: 'second caller racing',
			expectedStatus: 'open',
			personaId: 'hipster',
		});
		gate.release();
		const [first, second] = await Promise.all([firstP, secondP]);

		expect(execCount).toBe(1);
		expect(first.ok).toBe(true);
		expect(second).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
		expect(cacheDb.listDecisionJournal({ pushbackId: 'PB-RACE-1' })).toHaveLength(1);
	});

	it('clamps timeout to <= 15s and reports TIMEOUT without persisting a false resolution', async () => {
		let observedTimeout = 0;
		const bridge = makeBridge({
			timeoutMs: 90_000,
			execRunner: async (_bin, _argv, opts) => ((observedTimeout = opts.timeoutMs), TIMEOUT_RES),
		});
		const receipt = await bridge.resolvePushback({
			pushbackId: 'PB-SLOW-1',
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(observedTimeout).toBe(CREW_CLI_BRIDGE_TIMEOUT_MS);
		expect(receipt).toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
		expect(cacheDb.listDecisionJournal({ pushbackId: 'PB-SLOW-1' })).toHaveLength(0);
	});

	it('blocks duplicate retries after TIMEOUT with CONFLICT until authoritative state is reconciled', async () => {
		let execCalls = 0;
		let cardStatus: CrewPushbackItem['status'] = 'open';
		const card = makePushbackCard({ pushbackId: 'PB-TIMEOUT-RECONCILE', taskId: 'task-tr' });
		const bridge = makeBridge({
			execRunner: async () => ((execCalls += 1), TIMEOUT_RES),
			resolvePushbackMeta: (id) =>
				id === card.pushbackId ? { ...card, status: cardStatus } : null,
		});

		const req = {
			pushbackId: 'PB-TIMEOUT-RECONCILE',
			action: 'approve' as const,
			expectedStatus: 'open' as const,
		};
		expect(await bridge.resolvePushback(req)).toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
		const retry = await bridge.resolvePushback(req);
		expect(retry).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
		expect(retry.error).toMatch(/timed out.*unresolved/i);

		cardStatus = 'approved';
		const afterReconcile = await bridge.resolvePushback(req);
		expect(afterReconcile).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
		expect(afterReconcile.error).toMatch(/already been resolved/i);
		expect(execCalls).toBe(1);
	});

	it('skips non-.exe Windows shims (crew.cmd/crew.bat/crew) in PATH in favor of a later crew.exe or local journal fallback', () => {
		const shimDir = path.join(tmpDir, 'win-shims');
		const exeDir = path.join(tmpDir, 'win-exe');
		fs.mkdirSync(shimDir, { recursive: true });
		fs.mkdirSync(exeDir, { recursive: true });
		fs.writeFileSync(path.join(shimDir, 'crew.cmd'), '@echo off\r\n');
		fs.writeFileSync(path.join(shimDir, 'crew.bat'), '@echo off\r\n');
		fs.writeFileSync(path.join(shimDir, 'crew'), '#!/bin/sh\n');
		const exePath = path.join(exeDir, 'crew.exe');
		fs.writeFileSync(exePath, 'MZ');

		expect(resolveCrewBinary(null, { PATH: `${shimDir};${exeDir}` }, 'win32')).toMatchObject({
			ok: true,
			resolvedPath: path.resolve(exePath),
		});
		expect(resolveCrewBinary(null, { PATH: shimDir }, 'win32')).toEqual({
			ok: true,
			resolvedPath: null,
			reason: 'missing',
		});
		expect(resolveCrewBinary(path.join(shimDir, 'crew.cmd'), {}, 'win32')).toMatchObject({
			ok: false,
			reason: 'not_executable',
		});
	});

	it('degrades cleanly to local crew_decision_journal when crew CLI binary is absent', async () => {
		const execRunner = vi.fn<CrewCliExecRunner>();
		const bridge = makeBridge({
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
		expect(receipt).toMatchObject({
			ok: true,
			persistedTo: 'maestro_local_journal',
			crewCliSynced: false,
			cliExitCode: null,
			status: 'overridden',
		});
		expect(cacheDb.getLatestDecisionForPushback('PB-OFFLINE-1')).toMatchObject({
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
		expect(resolveCrewBinary(symlinkPath)).toMatchObject({ ok: false, reason: 'symlink' });

		const execRunner = vi.fn<CrewCliExecRunner>();
		const bridge = makeBridge({ crewBinaryPath: symlinkPath, execRunner });
		expect(
			await bridge.resolvePushback({
				pushbackId: 'PB-SYM-1',
				action: 'approve',
				expectedStatus: 'open',
			})
		).toMatchObject({
			ok: false,
			errorCode: 'INVALID_INPUT',
		});
		expect(execRunner).not.toHaveBeenCalled();
	});

	it('persists workspace and per-persona rigor/autonomy overrides in crew-cache.sqlite v2', async () => {
		const bridge = makeBridge({ crewBinaryPath: undefined, now: () => 1_700_000_500_000 });
		expect(bridge.getPosture('ws-1')).toMatchObject({
			workspaceId: 'ws-1',
			rigor: 'full',
			autonomy: 'critical-only',
			persistenceTarget: 'maestro-cache',
			source: 'default',
		});
		expect(
			await bridge.setPosture({
				workspaceId: 'ws-1',
				rigor: 'paranoid',
				autonomy: 'strategic',
				actor: 'human-cli',
			})
		).toMatchObject({
			workspaceId: 'ws-1',
			rigor: 'paranoid',
			autonomy: 'strategic',
			persistenceTarget: 'maestro-cache',
			source: 'maestro_override',
			updatedBy: 'human-cli',
		});
		expect(
			await bridge.setPosture({ workspaceId: 'ws-1', personaId: 'edgelord', rigor: 'lite' })
		).toMatchObject({
			rigor: 'paranoid',
			personaRigorOverrides: { edgelord: 'lite' },
		});
		expect(await bridge.setPosture({ workspaceId: 'ws-1', clearOverride: true })).toMatchObject({
			rigor: 'full',
			autonomy: 'critical-only',
			personaRigorOverrides: { edgelord: 'lite' },
		});
	});

	it('discloses host-owned execFile pushback dispatch in CREW_FIRST_PARTY_PLUGIN and verifies helper builders', () => {
		const notesJoined = (CREW_FIRST_PARTY_PLUGIN.usage.notes ?? []).join(' ');
		for (const tok of ['execFile', 'shell: false', 'SafeGate']) expect(notesJoined).toContain(tok);
		expect(
			buildScrubbedCrewCliEnv('/tmp/cfg', { PATH: '/bin', HOME: '/home/u', SECRET: 'x' }, 'linux')
		).toEqual({
			CREW_CONFIG_DIR: '/tmp/cfg',
			PATH: '/bin',
			HOME: '/home/u',
		});
		expect(
			buildPushbackResolveArgv({
				pushbackId: 'PB-10',
				action: 'guidance',
				personaId: 'neckbeard',
				severity: 'strategic',
				reasonRedacted: '--check-twice',
			})
		).toEqual([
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
		const entered = makeGate();
		const gate = makeGate();
		const cards = new Map<string, CrewPushbackItem>([
			['PB-QUEUE-1', makePushbackCard({ pushbackId: 'PB-QUEUE-1', severity: 'strategic' })],
			['PB-ESCALATE-2', makePushbackCard({ pushbackId: 'PB-ESCALATE-2', severity: 'strategic' })],
		]);
		const dispatchedIds: string[] = [];
		const bridge = makeBridge({
			execRunner: async (_bin, argv) => {
				const cardArg = argv.find((a) => a.startsWith('--card=')) ?? '';
				dispatchedIds.push(cardArg);
				if (cardArg === '--card=PB-QUEUE-1') {
					entered.release();
					await gate.promise;
				}
				return OK_RES;
			},
			resolvePushbackMeta: (id) => cards.get(id) ?? null,
		});

		const firstP = bridge.resolvePushback({
			pushbackId: 'PB-QUEUE-1',
			action: 'approve',
			expectedStatus: 'open',
		});
		await entered.promise;
		const secondP = bridge.resolvePushback({
			pushbackId: 'PB-ESCALATE-2',
			action: 'override',
			reason: 'Try to override before escalation',
			expectedStatus: 'open',
			safeGateHardBlock: false,
		});
		cards.set('PB-ESCALATE-2', {
			...cards.get('PB-ESCALATE-2')!,
			severity: 'hard-block',
			safeGateHardBlock: true,
		});
		gate.release();
		const [first, second] = await Promise.all([firstP, secondP]);

		expect(first.ok).toBe(true);
		expect(second).toMatchObject({ ok: false, errorCode: 'SAFEGATE_NON_OVERRIDABLE' });
		expect(dispatchedIds).toEqual(['--card=PB-QUEUE-1']);
		expect(cacheDb.listDecisionJournal({ pushbackId: 'PB-ESCALATE-2' })).toHaveLength(0);
	});

	it('preserves external CLI success and blocks duplicate retries if local audit journal append fails', async () => {
		let execCalls = 0;
		const appendSpy = vi.spyOn(cacheDb, 'appendDecisionJournal').mockImplementationOnce(() => {
			throw new Error('SQLITE_BUSY: database is locked');
		});
		const bridge = makeBridge({ execRunner: async () => ((execCalls += 1), OK_RES) });
		const req = {
			pushbackId: 'PB-AUDIT-FAIL',
			action: 'approve' as const,
			expectedStatus: 'open' as const,
			personaId: 'edgelord',
		};

		const first = await bridge.resolvePushback(req);
		expect(first).toMatchObject({
			ok: true,
			crewCliSynced: true,
			persistedTo: 'crew_cli',
			journalId: null,
		});
		expect(first.error).toMatch(/local audit journal append failed/i);
		expect(await bridge.resolvePushback(req)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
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
		expect(res.timedOut).toBe(true);
		expect(Date.now() - t0).toBeLessThan(3_000);
	});

	it('persists pending audit rows durably and reconciles them from a brand-new CrewCliBridge without re-invoking CLI', async () => {
		let execCalls = 0;
		const appendSpy = vi.spyOn(cacheDb, 'appendDecisionJournal').mockImplementationOnce(() => {
			throw new Error('SQLITE_BUSY: database is locked');
		});
		const recoveryPath = path.join(tmpDir, 'crew-pending-audit.json');
		const firstBridge = makeBridge({
			pendingAuditRecoveryPath: recoveryPath,
			execRunner: async () => ((execCalls += 1), OK_RES),
			now: () => 1_700_000_900_000,
		});

		const first = await firstBridge.resolvePushback({
			pushbackId: 'PB-DURABLE-1',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'edgelord',
			workspaceHash: 'ws-durable',
		});
		expect(first).toMatchObject({
			ok: true,
			crewCliSynced: true,
			persistedTo: 'crew_cli',
			journalId: null,
		});
		expect(first.error).toMatch(/persisted for durable recovery/i);
		expect(execCalls).toBe(1);
		expect(fs.existsSync(recoveryPath)).toBe(true);
		if (process.platform !== 'win32') expect(fs.statSync(recoveryPath).mode & 0o777).toBe(0o600);
		expect(cacheDb.getLatestDecisionForPushback('PB-DURABLE-1', 'ws-durable')).toBeNull();
		appendSpy.mockRestore();

		const replacementExec = vi.fn<CrewCliExecRunner>();
		const secondBridge = makeBridge({
			pendingAuditRecoveryPath: recoveryPath,
			execRunner: replacementExec,
		});
		expect(secondBridge.reconcilePendingAuditJournal()).toEqual({ reconciled: 1, remaining: 0 });
		expect(replacementExec).not.toHaveBeenCalled();
		expect(cacheDb.getLatestDecisionForPushback('PB-DURABLE-1', 'ws-durable')).toMatchObject({
			pushbackId: 'PB-DURABLE-1',
			workspaceId: 'ws-durable',
			action: 'approve',
			persistedTo: 'crew_cli',
			cliExitCode: 0,
		});
		expect(fs.existsSync(recoveryPath)).toBe(false);

		const thirdBridge = makeBridge({
			pendingAuditRecoveryPath: recoveryPath,
			execRunner: replacementExec,
		});
		expect(
			await thirdBridge.resolvePushback({
				pushbackId: 'PB-DURABLE-1',
				action: 'approve',
				expectedStatus: 'open',
				personaId: 'edgelord',
				workspaceHash: 'ws-durable',
			})
		).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
		expect(replacementExec).not.toHaveBeenCalled();
	});

	it('explicitly reports durable recovery failure when recovery persistence path is unwritable', async () => {
		let execCalls = 0;
		const appendSpy = vi.spyOn(cacheDb, 'appendDecisionJournal').mockImplementationOnce(() => {
			throw new Error('SQLITE_BUSY: database is locked');
		});
		const unwritableTarget = path.join(tmpDir, 'recovery-dir-blocker');
		fs.mkdirSync(unwritableTarget, { recursive: true });
		const execRunner: CrewCliExecRunner = async () => ((execCalls += 1), OK_RES);
		const bridge = makeBridge({ pendingAuditRecoveryPath: unwritableTarget, execRunner });

		const receipt = await bridge.resolvePushback({
			pushbackId: 'PB-DURABLE-FAIL',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'edgelord',
		});
		expect(receipt).toMatchObject({ ok: true, crewCliSynced: true, journalId: null });
		expect(receipt.error).toMatch(/local audit journal append failed/i);
		expect(receipt.error).toMatch(/durable recovery persistence failed/i);
		expect(execCalls).toBe(1);
		appendSpy.mockRestore();

		const corruptPath = path.join(tmpDir, 'corrupt-pending-audit.json');
		fs.writeFileSync(corruptPath, '{not-valid-json', 'utf8');
		expect(() => makeBridge({ pendingAuditRecoveryPath: corruptPath, execRunner })).not.toThrow();
	});

	it('normalizes and validates workspaceHash before dispatch, journal writes, lookups, and durable recovery', async () => {
		let execCalls = 0;
		const liveCard = makePushbackCard({
			pushbackId: 'PB-WS-NORM',
			workspaceHash: '  ws-canonical  ',
			severity: 'strategic',
		});
		const bridge = makeBridge({
			execRunner: async () => ((execCalls += 1), OK_RES),
			resolvePushbackMeta: (id) => (id === liveCard.pushbackId ? liveCard : null),
		});

		expect(
			await bridge.resolvePushback({
				pushbackId: 'PB-WS-LONG',
				action: 'approve',
				expectedStatus: 'open',
				workspaceHash: 'w'.repeat(129),
			})
		).toMatchObject({
			ok: false,
			errorCode: 'INVALID_INPUT',
		});
		expect(
			await bridge.resolvePushback({
				pushbackId: 'PB-WS-BLANK',
				action: 'approve',
				expectedStatus: 'open',
				workspaceHash: '   ',
			})
		).toMatchObject({
			ok: false,
			errorCode: 'INVALID_INPUT',
		});
		expect(
			await bridge.resolvePushback({
				pushbackId: 'PB-WS-NORM',
				action: 'approve',
				expectedStatus: 'open',
				workspaceHash: 'ws-other',
			})
		).toMatchObject({
			ok: false,
			errorCode: 'CONFLICT',
		});
		expect(execCalls).toBe(0);

		expect(
			(
				await bridge.resolvePushback({
					pushbackId: 'PB-WS-NORM',
					action: 'approve',
					expectedStatus: 'open',
					workspaceHash: '  ws-canonical  ',
				})
			).ok
		).toBe(true);
		expect(cacheDb.getLatestDecisionForPushback('PB-WS-NORM', 'ws-canonical')).toMatchObject({
			pushbackId: 'PB-WS-NORM',
			workspaceId: 'ws-canonical',
		});
		expect(
			await bridge.resolvePushback({
				pushbackId: 'PB-WS-NORM',
				action: 'approve',
				expectedStatus: 'open',
				workspaceHash: 'ws-canonical',
			})
		).toMatchObject({
			ok: false,
			errorCode: 'CONFLICT',
		});
		expect(execCalls).toBe(1);
	});

	it('allows authoritative reconciliation to release a confirmed uncommitted timeout while keeping ambiguous timeouts blocked', async () => {
		let execCalls = 0;
		let timeoutVerdict: 'unknown' | 'committed' | 'not_committed' = 'unknown';
		const openCard = makePushbackCard({
			pushbackId: 'PB-TIMEOUT-REC',
			workspaceHash: 'ws-rec',
			severity: 'strategic',
		});
		const bridge = makeBridge({
			execRunner: async () => ((execCalls += 1) === 1 ? TIMEOUT_RES : OK_RES),
			resolvePushbackMeta: (id) => (id === openCard.pushbackId ? openCard : null),
			reconcileTimeoutStatus: async () => timeoutVerdict,
		});
		const req = {
			pushbackId: 'PB-TIMEOUT-REC',
			action: 'approve' as const,
			expectedStatus: 'open' as const,
			workspaceHash: 'ws-rec',
		};

		expect(await bridge.resolvePushback(req)).toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
		expect(bridge.hasUnresolvedTimeout('PB-TIMEOUT-REC')).toBe(true);
		expect(await bridge.resolvePushback(req)).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
		expect(
			await bridge.reconcileUnresolvedTimeout('PB-TIMEOUT-REC', async () => {
				throw new Error('probe unreachable');
			})
		).toMatchObject({ status: 'still_unresolved' });
		expect(bridge.hasUnresolvedTimeout('PB-TIMEOUT-REC')).toBe(true);

		timeoutVerdict = 'not_committed';
		expect(await bridge.reconcileUnresolvedTimeout('PB-TIMEOUT-REC')).toMatchObject({
			status: 'released_uncommitted',
		});
		expect(bridge.hasUnresolvedTimeout('PB-TIMEOUT-REC')).toBe(false);
		expect(await bridge.resolvePushback(req)).toMatchObject({ ok: true, status: 'approved' });
		expect(execCalls).toBe(2);
	});

	it('persists unresolved timeouts across bridge restart and resolves pushbacks by (workspaceHash, pushbackId) with ambiguity rejection', async () => {
		const fileCacheDb = new CrewCacheDB(path.join(tmpDir, 'crew-cache-timeouts.sqlite'));
		fileCacheDb.initialize();
		try {
			const cardWsA = makePushbackCard({
				pushbackId: 'PB-SHARED-1',
				taskId: 't-a',
				workspaceHash: 'ws-alpha',
			});
			const cardWsB = makePushbackCard({
				pushbackId: 'PB-SHARED-1',
				taskId: 't-b',
				workspaceHash: 'ws-beta',
			});
			const matchFn = (id: string, ws?: string | null) =>
				[cardWsA, cardWsB].filter((c) => c.pushbackId === id && (!ws || c.workspaceHash === ws));
			let execCalls = 0;
			const execRunner: CrewCliExecRunner = async () =>
				(execCalls += 1) === 1 ? TIMEOUT_RES : OK_RES;

			const bridge1 = makeBridge({
				cacheDb: fileCacheDb,
				execRunner,
				resolvePushbackMatches: matchFn,
			});
			const ambiguous = await bridge1.resolvePushback({
				pushbackId: 'PB-SHARED-1',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(ambiguous).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
			expect(ambiguous.error).toMatch(/ambiguous/i);
			expect(execCalls).toBe(0);

			expect(
				await bridge1.resolvePushback({
					pushbackId: 'PB-SHARED-1',
					workspaceHash: 'ws-alpha',
					action: 'approve',
					expectedStatus: 'open',
				})
			).toMatchObject({
				ok: false,
				errorCode: 'TIMEOUT',
			});
			expect(fs.existsSync(bridge1.getUnresolvedTimeoutsPath()!)).toBe(true);

			expect(
				(
					await bridge1.resolvePushback({
						pushbackId: 'PB-SHARED-1',
						workspaceHash: 'ws-beta',
						action: 'approve',
						expectedStatus: 'open',
					})
				).ok
			).toBe(true);
			expect(fileCacheDb.getLatestDecisionForPushback('PB-SHARED-1', 'ws-beta')).not.toBeNull();
			expect(fileCacheDb.getLatestDecisionForPushback('PB-SHARED-1', 'ws-alpha')).toBeNull();

			let reconcileVerdict: 'unknown' | 'not_committed' = 'unknown';
			const bridge2 = makeBridge({
				cacheDb: fileCacheDb,
				execRunner,
				resolvePushbackMatches: matchFn,
				reconcileTimeoutStatus: async () => reconcileVerdict,
			});
			expect(bridge2.hasUnresolvedTimeout('PB-SHARED-1', 'ws-alpha')).toBe(true);
			expect(
				await bridge2.resolvePushback({
					pushbackId: 'PB-SHARED-1',
					workspaceHash: 'ws-alpha',
					action: 'approve',
					expectedStatus: 'open',
				})
			).toMatchObject({
				ok: false,
				errorCode: 'CONFLICT',
			});

			reconcileVerdict = 'not_committed';
			expect(
				(
					await bridge2.resolvePushback({
						pushbackId: 'PB-SHARED-1',
						workspaceHash: 'ws-alpha',
						action: 'approve',
						expectedStatus: 'open',
					})
				).ok
			).toBe(true);
			expect(bridge2.hasUnresolvedTimeout('PB-SHARED-1', 'ws-alpha')).toBe(false);
			expect(fs.existsSync(bridge2.getUnresolvedTimeoutsPath()!)).toBe(false);
		} finally {
			fileCacheDb.close();
		}
	});

	it('fails closed when pre-dispatch timeout guard cannot be persisted, preserves output-cap overflow as unresolved, refreshes metadata after not_committed reconciliation, and coordinates concurrent bridges without dropping markers', async () => {
		const fileCacheDb = new CrewCacheDB(path.join(tmpDir, 'hardened-bridge-cache.sqlite'));
		fileCacheDb.initialize();
		try {
			const blockedTimeoutPath = path.join(tmpDir, 'blocked-timeouts-dir');
			fs.mkdirSync(blockedTimeoutPath, { recursive: true });
			let blockedCalls = 0;
			const blockedBridge = makeBridge({
				cacheDb: fileCacheDb,
				unresolvedTimeoutsPath: blockedTimeoutPath,
				execRunner: async () => ((blockedCalls += 1), OK_RES),
			});
			const blockedRes = await blockedBridge.resolvePushback({
				pushbackId: 'PB-PREGUARD-FAIL',
				workspaceHash: 'ws-guard',
				action: 'approve',
				expectedStatus: 'open',
			});
			expect(blockedRes).toMatchObject({ ok: false, errorCode: 'CLI_ERROR' });
			expect(blockedRes.error).toMatch(/pre-dispatch|fail-closed/i);
			expect(blockedCalls).toBe(0);

			const overflowTimeoutPath = path.join(tmpDir, 'overflow-timeouts.json');
			let overflowCalls = 0;
			const overflowBridge = makeBridge({
				cacheDb: fileCacheDb,
				unresolvedTimeoutsPath: overflowTimeoutPath,
				execRunner: async () => (
					(overflowCalls += 1),
					{
						exitCode: null,
						stdout: 'x'.repeat(1024),
						stderr: '',
						timedOut: false,
						overflowed: true,
						notFound: false,
						errorMessage: 'crew CLI output exceeded maxBuffer.',
					}
				),
			});
			const ovfReq = {
				pushbackId: 'PB-OVERFLOW-1',
				workspaceHash: 'ws-ovf',
				action: 'approve' as const,
				expectedStatus: 'open' as const,
			};
			const overflowRes = await overflowBridge.resolvePushback(ovfReq);
			expect(overflowRes.ok).toBe(false);
			expect(overflowRes.error).toMatch(/unresolved/i);
			expect(overflowBridge.hasUnresolvedTimeout('PB-OVERFLOW-1', 'ws-ovf')).toBe(true);
			expect(fs.existsSync(overflowTimeoutPath)).toBe(true);
			expect(await overflowBridge.resolvePushback(ovfReq)).toMatchObject({
				ok: false,
				errorCode: 'CONFLICT',
			});
			expect(overflowCalls).toBe(1);

			let liveMeta = makePushbackCard({
				pushbackId: 'PB-RECONCILE-SHIFT',
				workspaceHash: 'ws-shift',
				severity: 'strategic',
			});
			let shiftExecCalls = 0;
			const shiftBridge = makeBridge({
				cacheDb: fileCacheDb,
				unresolvedTimeoutsPath: path.join(tmpDir, 'reconcile-refresh-timeouts.json'),
				resolvePushbackMatches: (id, ws) =>
					id === liveMeta.pushbackId && (!ws || ws === liveMeta.workspaceHash) ? [liveMeta] : [],
				reconcileTimeoutStatus: async () => {
					liveMeta = { ...liveMeta, severity: 'hard-block', safeGateHardBlock: true };
					return 'not_committed';
				},
				execRunner: async () => ((shiftExecCalls += 1) === 1 ? TIMEOUT_RES : OK_RES),
			});
			const shiftReq = {
				pushbackId: 'PB-RECONCILE-SHIFT',
				workspaceHash: 'ws-shift',
				action: 'override' as const,
				reason: 'Justification for warning override',
				expectedStatus: 'open' as const,
			};
			expect(await shiftBridge.resolvePushback(shiftReq)).toMatchObject({
				ok: false,
				errorCode: 'TIMEOUT',
			});
			expect(await shiftBridge.resolvePushback(shiftReq)).toMatchObject({
				ok: false,
				errorCode: 'SAFEGATE_NON_OVERRIDABLE',
			});
			expect(shiftExecCalls).toBe(1);

			const sharedTimeoutsPath = path.join(tmpDir, 'concurrent-bridges-timeouts.json');
			const timeoutExec: CrewCliExecRunner = async () => TIMEOUT_RES;
			const bridgeA = makeBridge({
				cacheDb: fileCacheDb,
				unresolvedTimeoutsPath: sharedTimeoutsPath,
				execRunner: timeoutExec,
			});
			const bridgeB = makeBridge({
				cacheDb: fileCacheDb,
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
			const bridgeC = makeBridge({
				cacheDb: fileCacheDb,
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
		const timeoutsPath = path.join(tmpDir, 'commit-reconcile-timeouts.json');
		const fileCacheDb = new CrewCacheDB(path.join(tmpDir, 'commit-reconcile-cache.sqlite'));
		fileCacheDb.initialize();
		try {
			let execCalls = 0;
			let reconcileCalls = 0;
			const staleOpenCard = makePushbackCard({
				pushbackId: 'PB-COMMIT-LAG',
				workspaceHash: 'ws-lag',
				severity: 'strategic',
			});
			const match = (id: string, ws?: string | null) =>
				id === staleOpenCard.pushbackId && (!ws || ws === staleOpenCard.workspaceHash)
					? [staleOpenCard]
					: [];

			const bridge1 = makeBridge({
				cacheDb: fileCacheDb,
				unresolvedTimeoutsPath: timeoutsPath,
				resolvePushbackMatches: match,
				reconcileTimeoutStatus: async () => ((reconcileCalls += 1), 'committed'),
				execRunner: async () => ((execCalls += 1), TIMEOUT_RES),
			});
			const req = {
				pushbackId: 'PB-COMMIT-LAG',
				workspaceHash: 'ws-lag',
				action: 'approve' as const,
				expectedStatus: 'open' as const,
			};
			expect((await bridge1.resolvePushback(req)).errorCode).toBe('TIMEOUT');
			expect(bridge1.hasUnresolvedTimeout('PB-COMMIT-LAG', 'ws-lag')).toBe(true);

			expect(
				(await bridge1.reconcileUnresolvedTimeout('PB-COMMIT-LAG', undefined, 'ws-lag')).status
			).toBe('confirmed_committed');
			expect(reconcileCalls).toBe(1);
			expect(bridge1.hasUnresolvedTimeout('PB-COMMIT-LAG', 'ws-lag')).toBe(false);
			expect(fileCacheDb.getLatestDecisionForPushback('PB-COMMIT-LAG', 'ws-lag')).not.toBeNull();

			const bridge2 = makeBridge({
				cacheDb: fileCacheDb,
				unresolvedTimeoutsPath: timeoutsPath,
				resolvePushbackMatches: match,
				execRunner: async () => ((execCalls += 1), OK_RES),
			});
			expect(await bridge2.resolvePushback(req)).toMatchObject({
				ok: false,
				errorCode: 'CONFLICT',
			});
			expect(execCalls).toBe(1);
		} finally {
			fileCacheDb.close();
		}
	});

	it('records the action that actually committed during timeout recovery and blocks legacy markers lacking action (CodeRabbit Major #1)', async () => {
		const timeoutsPath = path.join(tmpDir, 'action-reconcile-timeouts.json');
		const fileCacheDb = new CrewCacheDB(path.join(tmpDir, 'action-reconcile-cache.sqlite'));
		fileCacheDb.initialize();
		try {
			const guidanceBridge1 = makeBridge({
				cacheDb: fileCacheDb,
				unresolvedTimeoutsPath: timeoutsPath,
				execRunner: async () => TIMEOUT_RES,
			});
			expect(
				await guidanceBridge1.resolvePushback({
					pushbackId: 'PB-GUIDANCE-EXPLICIT',
					workspaceHash: 'ws-act',
					action: 'guidance',
					reason: 'Add negative test before merge',
					expectedStatus: 'open',
				})
			).toMatchObject({
				ok: false,
				errorCode: 'TIMEOUT',
			});

			const guidanceBridge2 = makeBridge({
				cacheDb: fileCacheDb,
				unresolvedTimeoutsPath: timeoutsPath,
				reconcileTimeoutStatus: async () => 'committed',
				execRunner: vi.fn<CrewCliExecRunner>(),
			});
			expect(
				(
					await guidanceBridge2.reconcileUnresolvedTimeout(
						'PB-GUIDANCE-EXPLICIT',
						undefined,
						'ws-act'
					)
				).status
			).toBe('confirmed_committed');
			expect(
				fileCacheDb.getLatestDecisionForPushback('PB-GUIDANCE-EXPLICIT', 'ws-act')?.action
			).toBe('guidance');

			let autoExecCalls = 0;
			const autoBridge = makeBridge({
				cacheDb: fileCacheDb,
				unresolvedTimeoutsPath: timeoutsPath,
				reconcileTimeoutStatus: async () => 'committed',
				execRunner: async () => ((autoExecCalls += 1), TIMEOUT_RES),
			});
			expect(
				(
					await autoBridge.resolvePushback({
						pushbackId: 'PB-GUIDANCE-AUTO',
						workspaceHash: 'ws-act',
						action: 'guidance',
						reason: 'Retry with tighter scope',
						expectedStatus: 'open',
					})
				).errorCode
			).toBe('TIMEOUT');
			expect(
				await autoBridge.resolvePushback({
					pushbackId: 'PB-GUIDANCE-AUTO',
					workspaceHash: 'ws-act',
					action: 'approve',
					expectedStatus: 'open',
				})
			).toMatchObject({
				ok: false,
				errorCode: 'CONFLICT',
			});
			expect(autoExecCalls).toBe(1);
			expect(fileCacheDb.getLatestDecisionForPushback('PB-GUIDANCE-AUTO', 'ws-act')?.action).toBe(
				'guidance'
			);

			expect(
				(
					await autoBridge.resolvePushback({
						pushbackId: 'PB-AUTH-ACTION',
						workspaceHash: 'ws-act',
						action: 'guidance',
						reason: 'Initial guidance',
						expectedStatus: 'open',
					})
				).errorCode
			).toBe('TIMEOUT');
			expect(
				(
					await autoBridge.reconcileUnresolvedTimeout(
						'PB-AUTH-ACTION',
						async () => ({ status: 'committed', action: 'override' }),
						'ws-act'
					)
				).status
			).toBe('confirmed_committed');
			expect(fileCacheDb.getLatestDecisionForPushback('PB-AUTH-ACTION', 'ws-act')?.action).toBe(
				'override'
			);

			const configKey = autoBridge.getLockKey();
			fs.writeFileSync(
				timeoutsPath,
				JSON.stringify({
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
				})
			);
			const legacyExec = vi.fn<CrewCliExecRunner>();
			const reloaded = makeBridge({
				cacheDb: fileCacheDb,
				unresolvedTimeoutsPath: timeoutsPath,
				reconcileTimeoutStatus: async () => 'committed',
				execRunner: legacyExec,
			});
			for (const legacyId of ['PB-LEGACY-NO-ACTION', 'PB-LEGACY-BAD-ACTION']) {
				expect(reloaded.hasUnresolvedTimeout(legacyId, 'ws-legacy')).toBe(true);
				expect(
					(await reloaded.reconcileUnresolvedTimeout(legacyId, undefined, 'ws-legacy')).status
				).toBe('still_unresolved');
				expect(
					await reloaded.resolvePushback({
						pushbackId: legacyId,
						workspaceHash: 'ws-legacy',
						action: 'approve',
						expectedStatus: 'open',
					})
				).toMatchObject({
					ok: false,
					errorCode: 'CONFLICT',
				});
				expect(reloaded.hasUnresolvedTimeout(legacyId, 'ws-legacy')).toBe(true);
				expect(fileCacheDb.getLatestDecisionForPushback(legacyId, 'ws-legacy')).toBeNull();
			}
			expect(legacyExec).not.toHaveBeenCalled();
		} finally {
			fileCacheDb.close();
		}
	});

	it('keeps the durable retry guard persisted when CLI succeeds externally but both SQLite journal and pending-audit writes fail (CodeRabbit Major #2)', async () => {
		const timeoutsPath = path.join(tmpDir, 'both-audit-fail-timeouts.json');
		const unwritablePendingAuditPath = path.join(tmpDir, 'unwritable-pending-audit-dir');
		fs.mkdirSync(unwritablePendingAuditPath, { recursive: true });
		const fileCacheDb = new CrewCacheDB(path.join(tmpDir, 'both-audit-fail-cache.sqlite'));
		fileCacheDb.initialize();
		try {
			let firstExecCalls = 0;
			const appendSpy = vi
				.spyOn(fileCacheDb, 'appendDecisionJournal')
				.mockImplementationOnce(() => {
					throw new Error('SQLITE_BUSY: database is locked');
				});
			const bridge1 = makeBridge({
				cacheDb: fileCacheDb,
				pendingAuditRecoveryPath: unwritablePendingAuditPath,
				unresolvedTimeoutsPath: timeoutsPath,
				execRunner: async () => ((firstExecCalls += 1), OK_RES),
			});

			const firstReceipt = await bridge1.resolvePushback({
				pushbackId: 'PB-BOTH-AUDIT-FAIL',
				workspaceHash: 'ws-both-fail',
				action: 'guidance',
				reason: 'Hold rollout until smoke passes',
				expectedStatus: 'open',
				personaId: 'edgelord',
			});
			expect(firstReceipt).toMatchObject({
				ok: true,
				crewCliSynced: true,
				persistedTo: 'crew_cli',
				journalId: null,
			});
			expect(firstReceipt.error).toMatch(/local audit journal append failed/i);
			expect(firstReceipt.error).toMatch(/durable recovery persistence failed/i);
			expect(firstExecCalls).toBe(1);
			expect(
				fileCacheDb.getLatestDecisionForPushback('PB-BOTH-AUDIT-FAIL', 'ws-both-fail')
			).toBeNull();
			expect(bridge1.hasUnresolvedTimeout('PB-BOTH-AUDIT-FAIL', 'ws-both-fail')).toBe(true);
			expect(fs.existsSync(timeoutsPath)).toBe(true);
			appendSpy.mockRestore();

			const replacementExec = vi.fn<CrewCliExecRunner>();
			const bridge2 = makeBridge({
				cacheDb: fileCacheDb,
				pendingAuditRecoveryPath: unwritablePendingAuditPath,
				unresolvedTimeoutsPath: timeoutsPath,
				execRunner: replacementExec,
			});
			expect(bridge2.hasUnresolvedTimeout('PB-BOTH-AUDIT-FAIL', 'ws-both-fail')).toBe(true);
			expect(
				await bridge2.resolvePushback({
					pushbackId: 'PB-BOTH-AUDIT-FAIL',
					workspaceHash: 'ws-both-fail',
					action: 'approve',
					expectedStatus: 'open',
					personaId: 'edgelord',
				})
			).toMatchObject({
				ok: false,
				errorCode: 'CONFLICT',
			});
			expect(replacementExec).not.toHaveBeenCalled();

			expect(
				(
					await bridge2.reconcileUnresolvedTimeout(
						'PB-BOTH-AUDIT-FAIL',
						async () => 'committed',
						'ws-both-fail'
					)
				).status
			).toBe('confirmed_committed');
			expect(bridge2.hasUnresolvedTimeout('PB-BOTH-AUDIT-FAIL', 'ws-both-fail')).toBe(false);
			expect(
				fileCacheDb.getLatestDecisionForPushback('PB-BOTH-AUDIT-FAIL', 'ws-both-fail')?.action
			).toBe('guidance');
		} finally {
			fileCacheDb.close();
		}
	});
});
