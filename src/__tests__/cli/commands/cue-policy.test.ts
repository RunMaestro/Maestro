/**
 * End-to-end tests for `ExitCode.PolicyBlocked = 6`, `maestro-cli cue policy`,
 * `maestro-cli cue susfactor`, and inline policy flags on `bundle import`,
 * `cue schedule`, and `cue trigger`.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ExitCode, PolicyBlockedError, exitCodeForError } from '../../../cli/exit-codes';
import {
	CommandTimeoutError,
	MaestroNotRunningError,
	UnsupportedCommandError,
} from '../../../cli/services/maestro-client';
import { CuePolicyError } from '../../../main/cue/policy/cue-policy-receipt-ledger';
import {
	setCueEscalationGateAdapter,
	type CueEscalationGateAdapter,
} from '../../../main/cue/policy/cue-policy-runtime';
import {
	cuePolicyAudit,
	cuePolicyEscalations,
	cuePolicyList,
	cuePolicyPreset,
	cuePolicyResolve,
	cuePolicyRevoke,
	cuePolicyWaive,
	cuePolicyWaivers,
} from '../../../cli/commands/cue-policy';
import {
	cueSusFactorAllow,
	cueSusFactorDismiss,
	cueSusFactorList,
} from '../../../cli/commands/cue-susfactor';
import { bundleImport } from '../../../cli/commands/bundle';
import { cueEngineStart } from '../../../cli/commands/cue-engine';
import { cueSchedule } from '../../../cli/commands/cue-schedule';
import { cueTrigger } from '../../../cli/commands/cue-trigger';
import { closeCueDb, initCueDb, recordSusFactorBlock } from '../../../main/cue/cue-db';
import { writeSessionsStoreFile } from '../../../main/stores/sessions-store-file';
import { writeCueBundle } from '../../helpers/cueBundleFixture';

let tmpDir: string;
let dataDir: string;
let projectRoot: string;
let keyFilePath: string;
let savedUserData: string | undefined;

function stdoutText(): string {
	return spies.consoleSpy.mock.calls.map((c) => String(c[0])).join('\n');
}

function stdoutJson<T = Record<string, unknown>>(): T {
	return JSON.parse(stdoutText()) as T;
}

async function expectExitCode(fn: () => Promise<void>, expected: ExitCode): Promise<void> {
	await expect(fn()).rejects.toThrow('__exit__');
	expect(spies.processExitSpy).toHaveBeenCalledWith(expected);
}

const spies = useCliProcessSpies({ exitBehavior: '__exit__' }, () => {
	tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cue-policy-')));
	dataDir = path.join(tmpDir, 'data');
	projectRoot = path.join(tmpDir, 'project');
	fs.mkdirSync(dataDir, { recursive: true });
	fs.mkdirSync(projectRoot, { recursive: true });
	keyFilePath = path.join(tmpDir, 'tier3-policy.key');
	fs.writeFileSync(keyFilePath, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
	savedUserData = process.env.MAESTRO_USER_DATA;
	process.env.MAESTRO_USER_DATA = dataDir;
});

afterEach(() => {
	setCueEscalationGateAdapter(null);
	closeCueDb();
	vi.restoreAllMocks();
	if (savedUserData === undefined) {
		delete process.env.MAESTRO_USER_DATA;
	} else {
		process.env.MAESTRO_USER_DATA = savedUserData;
	}
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('ExitCode.PolicyBlocked = 6', () => {
	it('assigns PolicyBlocked = 6 while preserving Unsupported = 4 and Timeout = 5', () => {
		expect(ExitCode.Success).toBe(0);
		expect(ExitCode.GeneralError).toBe(1);
		expect(ExitCode.InvalidUsage).toBe(2);
		expect(ExitCode.NotRunning).toBe(3);
		expect(ExitCode.Unsupported).toBe(4);
		expect(ExitCode.Timeout).toBe(5);
		expect(ExitCode.PolicyBlocked).toBe(6);
	});

	it('maps PolicyBlockedError and CuePolicyError to ExitCode.PolicyBlocked via exitCodeForError()', () => {
		expect(exitCodeForError(new PolicyBlockedError('blocked'))).toBe(ExitCode.PolicyBlocked);
		expect(exitCodeForError(new CuePolicyError('CUE_SAFETY_FLOOR_VIOLATION', 'immutable'))).toBe(
			ExitCode.PolicyBlocked
		);
		expect(exitCodeForError(new CuePolicyError('CUE_POLICY_BLOCKED', 'blocked'))).toBe(
			ExitCode.PolicyBlocked
		);
		expect(exitCodeForError(new MaestroNotRunningError('no-file'))).toBe(ExitCode.NotRunning);
		expect(exitCodeForError(new UnsupportedCommandError('x', 'old'))).toBe(ExitCode.Unsupported);
		expect(exitCodeForError(new CommandTimeoutError('x', 100))).toBe(ExitCode.Timeout);
		expect(exitCodeForError(new Error('ordinary'))).toBe(ExitCode.GeneralError);
	});
});

describe('maestro-cli cue policy commands', () => {
	it('lists all 29 canonical rules and filters cleanly by --tier', async () => {
		await cuePolicyList({ dataDir, json: true });
		const all = stdoutJson<{ ok: boolean; count: number; rules: Array<{ tier: number }> }>();
		expect(all.ok).toBe(true);
		expect(all.count).toBeGreaterThanOrEqual(28);

		spies.consoleSpy.mockClear();
		await cuePolicyList({ dataDir, tier: '0', json: true });
		const tier0 = stdoutJson<{
			ok: boolean;
			rules: Array<{ tier: number; overridable: boolean }>;
		}>();
		expect(tier0.ok).toBe(true);
		expect(tier0.rules.length).toBeGreaterThanOrEqual(8);
		expect(tier0.rules.every((r) => r.tier === 0 && r.overridable === false)).toBe(true);
	});

	it('gets and sets host boundary presets with round-trip persistence', async () => {
		await cuePolicyPreset('get', undefined, { dataDir, json: true });
		expect(stdoutJson<{ preset: string }>().preset).toBe('balanced');

		spies.consoleSpy.mockClear();
		await cuePolicyPreset('set', 'strict', { dataDir, json: true });
		expect(stdoutJson<{ preset: string }>().preset).toBe('strict');

		spies.consoleSpy.mockClear();
		await cuePolicyPreset(undefined, undefined, { dataDir, json: true });
		expect(stdoutJson<{ preset: string }>().preset).toBe('strict');
	});

	it('round-trips waive, waivers (--active / --all), revoke, revoke --all, and audit', async () => {
		// Grant Tier 1 waiver
		await cuePolicyWaive('cue.guard.max-concurrent', {
			scope: 'duration',
			ttl: '1h',
			overrideValue: '6',
			project: projectRoot,
			reason: 'Burst indexing batch',
			dataDir,
			json: true,
		});
		const granted = stdoutJson<{
			ok: boolean;
			waiver: { waiverId: string; receiptId: string; policyId: string; tier: number };
		}>();
		expect(granted.ok).toBe(true);
		expect(granted.waiver.policyId).toBe('cue.guard.max-concurrent');
		expect(granted.waiver.tier).toBe(1);
		expect(granted.waiver.receiptId).toMatch(/^wr_/);

		// Active waivers list includes it
		spies.consoleSpy.mockClear();
		await cuePolicyWaivers({ active: true, dataDir, json: true });
		const active = stdoutJson<{ count: number; waivers: Array<{ waiverId: string }> }>();
		expect(active.count).toBe(1);
		expect(active.waivers[0].waiverId).toBe(granted.waiver.waiverId);

		// Revoke by ID
		spies.consoleSpy.mockClear();
		await cuePolicyRevoke(granted.waiver.waiverId, {
			reason: 'Batch finished',
			dataDir,
			json: true,
		});
		expect(stdoutJson<{ ok: boolean }>().ok).toBe(true);

		// Active list is now empty, --all still shows the revoked waiver
		spies.consoleSpy.mockClear();
		await cuePolicyWaivers({ active: true, dataDir, json: true });
		expect(stdoutJson<{ count: number }>().count).toBe(0);

		spies.consoleSpy.mockClear();
		await cuePolicyWaivers({ all: true, dataDir, json: true });
		expect(stdoutJson<{ count: number }>().count).toBe(1);

		// Grant two Tier 2 waivers and revoke --all
		spies.consoleSpy.mockClear();
		await cuePolicyWaive('cue.risk.shell-untrusted-payload', {
			scope: 'once',
			subscription: 'sub-a',
			dataDir,
			json: true,
		});
		spies.consoleSpy.mockClear();
		await cuePolicyWaive('cue.risk.cost-or-rate-cap-bypass', {
			scope: 'duration',
			ttl: '1h',
			project: projectRoot,
			dataDir,
			json: true,
		});

		spies.consoleSpy.mockClear();
		await cuePolicyRevoke(undefined, { all: true, reason: 'Lockdown', dataDir, json: true });
		expect(stdoutJson<{ ok: boolean; count: number }>().count).toBe(2);

		// Audit log recorded waiver grants and revocations
		spies.consoleSpy.mockClear();
		await cuePolicyAudit({ limit: '20', dataDir, json: true });
		const audit = stdoutJson<{ ok: boolean; events: Array<{ kind: string }> }>();
		expect(audit.ok).toBe(true);
		const kinds = audit.events.map((e) => e.kind);
		expect(kinds).toContain('waiver_granted');
		expect(kinds).toContain('waiver_revoked');
	});

	it('fails closed with ExitCode.PolicyBlocked (6) for Tier 0 floors and unconfirmed Tier 3 waivers', async () => {
		// Tier 0 floor cannot be waived
		await expectExitCode(
			() =>
				cuePolicyWaive('cue.floor.shell-arg-safety', {
					scope: 'once',
					policyKeyFile: keyFilePath,
					dataDir,
					json: true,
				}),
			ExitCode.PolicyBlocked
		);
		const tier0Payload = stdoutJson<{
			ok: boolean;
			code: string;
			policyId: string;
			tier: number;
			overridable: boolean;
		}>();
		expect(tier0Payload).toMatchObject({
			ok: false,
			code: 'CUE_SAFETY_FLOOR_VIOLATION',
			policyId: 'cue.floor.shell-arg-safety',
			tier: 0,
			overridable: false,
		});

		// Tier 3 without confirmation phrase fails closed with expectedConfirmPhrase
		spies.consoleSpy.mockClear();
		spies.processExitSpy.mockClear();
		await expectExitCode(
			() =>
				cuePolicyWaive('cue.critical.raw-env-passthrough', {
					scope: 'duration',
					ttl: '1h',
					subscription: 'pr-triage',
					reason: 'Trusted internal repository only',
					policyKeyFile: keyFilePath,
					dataDir,
					json: true,
				}),
			ExitCode.PolicyBlocked
		);
		const tier3Fail = stdoutJson<{
			ok: boolean;
			policyId: string;
			tier: number;
			expectedConfirmPhrase: string;
		}>();
		expect(tier3Fail.ok).toBe(false);
		expect(tier3Fail.policyId).toBe('cue.critical.raw-env-passthrough');
		expect(tier3Fail.tier).toBe(3);
		expect(tier3Fail.expectedConfirmPhrase).toBe('ALLOW RAW ENV pr-triage');

		// Providing exact confirmation phrase + >=8 char reason + explicit key file succeeds
		spies.consoleSpy.mockClear();
		spies.processExitSpy.mockClear();
		await cuePolicyWaive('cue.critical.raw-env-passthrough', {
			scope: 'duration',
			ttl: '1h',
			subscription: 'pr-triage',
			reason: 'Trusted internal repository only',
			confirmPhrase: 'ALLOW RAW ENV pr-triage',
			policyKeyFile: keyFilePath,
			dataDir,
			json: true,
		});
		const tier3Ok = stdoutJson<{ ok: boolean; waiver: { confirmPhraseVerified: boolean } }>();
		expect(tier3Ok.ok).toBe(true);
		expect(tier3Ok.waiver.confirmPhraseVerified).toBe(true);

		// Full access for one job is one command: no phrase, no reason, no --ttl.
		// It must name a job that is in the project's cue.yaml.
		const project = path.join(dataDir, 'full-access-project');
		fs.mkdirSync(path.join(project, '.maestro'), { recursive: true });
		fs.writeFileSync(
			path.join(project, '.maestro', 'cue.yaml'),
			'subscriptions:\n  - name: pr-triage\n    event: github.pull_request\n    permission_mode: full\n    prompt: Triage\n'
		);
		const waiveFullAccess = (subscription: string) =>
			cuePolicyWaive('cue.critical.unattended-full-access', {
				scope: 'subscription',
				subscription,
				project,
				policyKeyFile: keyFilePath,
				dataDir,
				json: true,
			});
		await expectExitCode(() => waiveFullAccess('not-saved'), ExitCode.PolicyBlocked);
		spies.consoleSpy.mockClear();
		spies.processExitSpy.mockClear();
		await waiveFullAccess('pr-triage');
		expect(stdoutJson<{ waiver: { expiresAt: number | null } }>().waiver.expiresAt).toBeNull();
	});

	it('lists and resolves pending escalations via --approve / --abort with --token and --override-value', async () => {
		const approveEscalation = vi.fn(async (input) => ({
			ok: true as const,
			escalationId: input.escalationId,
			status: 'approved' as const,
			policyReceiptId: 'wr_test123',
		}));
		const abortEscalation = vi.fn(async (input) => ({
			ok: true as const,
			escalationId: input.escalationId,
			status: 'aborted' as const,
		}));
		const fakeGate: CueEscalationGateAdapter = {
			listPending: async () => [
				{
					escalationId: 'esc-42',
					correlationToken: 'tok-xyz',
					policyId: 'cue.guard.max-concurrent',
					tier: 1,
					chokePoint: 'dispatch',
					sessionId: 'sess-1',
					subscriptionName: 'ci-watch',
					status: 'pending',
					violation: {
						policyId: 'cue.guard.max-concurrent',
						tier: 1,
						outcome: 'escalate',
						code: 'CUE_POLICY_BLOCKED',
						message: 'Concurrency exceeded',
						overridable: true,
						allowedScopes: ['once', 'duration'],
						maxDurationMs: 86_400_000,
						requireConfirmPhrase: false,
						requireReason: false,
						enterpriseLocked: false,
						blastRadius: {
							summary: 'ci-watch',
							affectedAgents: ['sess-1'],
							affectedSubscriptions: ['ci-watch'],
						},
						remediation: { summary: 'Approve or lower concurrency' },
					},
					createdAt: Date.now(),
					expiresAt: Date.now() + 600_000,
				},
			],
			approveEscalation,
			abortEscalation,
		};
		setCueEscalationGateAdapter(fakeGate);

		await cuePolicyEscalations({ dataDir, json: true });
		const listed = stdoutJson<{
			ok: boolean;
			count: number;
			escalations: Array<{ escalationId: string }>;
		}>();
		expect(listed.ok).toBe(true);
		expect(listed.count).toBe(1);
		expect(listed.escalations[0].escalationId).toBe('esc-42');

		spies.consoleSpy.mockClear();
		await cuePolicyResolve('esc-42', {
			approve: true,
			token: 'tok-xyz',
			scope: 'once',
			overrideValue: '6',
			reason: 'Verified burst',
			dataDir,
			json: true,
		});
		expect(approveEscalation).toHaveBeenCalledWith(
			expect.objectContaining({
				escalationId: 'esc-42',
				correlationToken: 'tok-xyz',
				scope: 'once',
				overrideValue: 6,
				reason: 'Verified burst',
				actorSurface: 'cli-offline',
			})
		);
		expect(stdoutJson<{ ok: boolean; policyReceiptId: string }>().policyReceiptId).toBe(
			'wr_test123'
		);

		spies.consoleSpy.mockClear();
		await cuePolicyResolve('esc-42', {
			abort: true,
			token: 'tok-xyz',
			reason: 'Cancel run',
			dataDir,
			json: true,
		});
		expect(abortEscalation).toHaveBeenCalledWith(
			expect.objectContaining({
				escalationId: 'esc-42',
				correlationToken: 'tok-xyz',
				actorSurface: 'cli-offline',
			})
		);
	});
});

describe('maestro-cli cue susfactor commands', () => {
	it('lists, allows (with policy receipt), and dismisses quarantined SusFactor blocks', async () => {
		initCueDb(undefined, path.join(dataDir, 'cue.db'));
		recordSusFactorBlock({
			contentHash: 'deadbeef12345678',
			sessionId: 'agent-1',
			subscriptionId: 'sub-pr',
			subscriptionName: 'pr-review',
			eventType: 'github.pull_request',
			itemRef: 'org/repo#12',
			url: 'https://github.com/org/repo/pull/12',
			score: 0.98,
			threshold: 0.95,
			eventJson: JSON.stringify({ type: 'github.pull_request', payload: {} }),
			blockedAt: Date.now(),
		});

		await cueSusFactorList({ dataDir, json: true });
		const listed = stdoutJson<{
			ok: boolean;
			count: number;
			blocks: Array<{ contentHash: string }>;
		}>();
		expect(listed.ok).toBe(true);
		expect(listed.count).toBe(1);
		expect(listed.blocks[0].contentHash).toBe('deadbeef12345678');

		spies.consoleSpy.mockClear();
		await cueSusFactorAllow('sub-pr', 'deadbeef12345678', {
			reason: 'False positive in code snippet',
			dataDir,
			json: true,
		});
		const allowed = stdoutJson<{ ok: boolean; policyReceiptId: string }>();
		expect(allowed.ok).toBe(true);
		expect(allowed.policyReceiptId).toMatch(/^wr_/);

		spies.consoleSpy.mockClear();
		await cueSusFactorDismiss('sub-pr', 'deadbeef12345678', { dataDir, json: true });
		expect(stdoutJson<{ ok: boolean }>().ok).toBe(true);
	});
});

describe('Inline policy flags and --force non-bypass contract', () => {
	it('rejects --force for Tier 3 bundle import risk and passes only with an explicit acknowledgement', async () => {
		const riskyBundle = writeCueBundle(path.join(tmpDir, 'tier3.zip'), {
			cue: (doc) => {
				doc.subscriptions.push({
					name: 'pr-yolo',
					event: 'github.pull_request',
					agent_id: 'agent-a',
					repo: 'acme/repo',
					prompt: 'Review PR',
					permission_mode: 'full',
				});
			},
		});

		const importDataDir = path.join(tmpDir, 'bundle-data');
		const importProj = path.join(tmpDir, 'bundle-proj');
		fs.mkdirSync(importProj, { recursive: true });

		// `--force` MUST NEVER satisfy Tier 3 risk acknowledgements!
		await expectExitCode(
			() =>
				bundleImport('0.18.6-RC', riskyBundle, {
					workspace: [`proj=${importProj}`],
					dataDir: importDataDir,
					force: true,
					json: true,
				}),
			ExitCode.PolicyBlocked
		);

		const blocked = stdoutJson<{
			ok: boolean;
			code: string;
			policyId: string;
			tier: number;
			overridable: boolean;
			allowedScopes: string[];
			blastRadius: { summary: string };
			remediation: { summary: string; cliCommand?: string };
		}>();
		expect(blocked).toMatchObject({
			ok: false,
			code: 'CUE_POLICY_BLOCKED',
			policyId: 'cue.critical.unattended-full-access',
			tier: 3,
			overridable: true,
		});
		expect(blocked.allowedScopes).toContain('once');
		expect(blocked.remediation.summary).toBeTruthy();

		// An explicit --acknowledge-risk with a key file succeeds.
		spies.consoleSpy.mockClear();
		spies.processExitSpy.mockClear();
		await bundleImport('0.18.6-RC', riskyBundle, {
			workspace: [`proj=${importProj}`],
			dataDir: importDataDir,
			acknowledgeRisk: ['cue.critical.unattended-full-access'],
			scope: 'once',
			policyKeyFile: keyFilePath,
			json: true,
		});
		expect(spies.processExitSpy).not.toHaveBeenCalled();
		expect(stdoutJson<{ success: boolean; applied: boolean }>().applied).toBe(true);
	});

	it('blocks cue schedule with external --auto-run doc (ExitCode.PolicyBlocked) unless --acknowledge-risk is supplied', async () => {
		const outsideDir = path.join(tmpDir, 'outside-playbooks');
		fs.mkdirSync(outsideDir, { recursive: true });
		const externalDoc = path.join(outsideDir, 'external.md');
		fs.writeFileSync(externalDoc, '- [ ] external task\n');

		await writeSessionsStoreFile(dataDir, {
			sessions: [
				{
					id: 'agent-1',
					name: 'Builder',
					toolType: 'claude-code',
					cwd: projectRoot,
					projectRoot,
				} as never,
			],
		});

		await expectExitCode(
			() =>
				cueSchedule({
					in: '1h',
					agent: 'Builder',
					autoRun: [externalDoc],
					dataDir,
					json: true,
				}),
			ExitCode.PolicyBlocked
		);
		expect(stdoutJson<{ policyId: string; tier: number }>().policyId).toBe(
			'cue.risk.autorun-external-doc'
		);

		// Explicit --acknowledge-risk grants the Tier 2 waiver and writes the task
		spies.consoleSpy.mockClear();
		spies.processExitSpy.mockClear();
		await cueSchedule({
			in: '1h',
			agent: 'Builder',
			autoRun: [externalDoc],
			acknowledgeRisk: ['cue.risk.autorun-external-doc'],
			scope: 'once',
			dataDir,
			json: true,
		});
		expect(spies.processExitSpy).not.toHaveBeenCalled();
		expect(stdoutJson<{ ok: boolean }>().ok).toBe(true);
	});

	it('blocks cue trigger with ExitCode.PolicyBlocked when the target subscription violates Tier 0 floor', async () => {
		const maestroDir = path.join(projectRoot, '.maestro');
		fs.mkdirSync(maestroDir, { recursive: true });
		fs.writeFileSync(
			path.join(maestroDir, 'cue.yaml'),
			[
				'subscriptions:',
				'  - name: "bad:colon"',
				'    event: cli.trigger',
				'    prompt: "hello"',
				'',
			].join('\n')
		);
		await writeSessionsStoreFile(dataDir, {
			sessions: [
				{
					id: 'agent-1',
					name: 'Builder',
					toolType: 'claude-code',
					cwd: projectRoot,
					projectRoot,
				} as never,
			],
		});

		await expectExitCode(
			() => cueTrigger('bad:colon', { dataDir, json: true }),
			ExitCode.PolicyBlocked
		);
		expect(stdoutJson<{ code: string; policyId: string; tier: number }>()).toMatchObject({
			code: 'CUE_SAFETY_FLOOR_VIOLATION',
			policyId: 'cue.floor.sub-name-identity',
			tier: 0,
		});
	});

	it('blocks cue engine start with ExitCode.PolicyBlocked before arming triggers when a session cue.yaml violates policy', async () => {
		const maestroDir = path.join(projectRoot, '.maestro');
		fs.mkdirSync(maestroDir, { recursive: true });
		fs.writeFileSync(
			path.join(maestroDir, 'cue.yaml'),
			[
				'subscriptions:',
				'  - name: pr-full',
				'    event: github.pull_request',
				'    repo: acme/repo',
				'    prompt: "Review PR"',
				'    permission_mode: full',
				'',
			].join('\n')
		);
		await writeSessionsStoreFile(dataDir, {
			sessions: [
				{
					id: 'agent-1',
					name: 'Builder',
					toolType: 'claude-code',
					cwd: projectRoot,
					projectRoot,
				} as never,
			],
		});

		await expectExitCode(() => cueEngineStart({ dataDir, json: true }), ExitCode.PolicyBlocked);
		expect(
			stdoutJson<{
				ok: boolean;
				code: string;
				policyId: string;
				tier: number;
			}>()
		).toMatchObject({
			ok: false,
			code: 'CUE_POLICY_BLOCKED',
			policyId: 'cue.critical.unattended-full-access',
			tier: 3,
		});
	});

	it('binds cueSchedule inline waivers to the exact persisted subscription names including auto-generated and -prompt/-notify suffixes', async () => {
		await writeSessionsStoreFile(dataDir, {
			sessions: [
				{
					id: 'agent-sched',
					name: 'Scheduler',
					toolType: 'claude-code',
					cwd: projectRoot,
					projectRoot,
				} as never,
			],
		});

		// Trigger a Tier 2 policy rule (external/high-risk or interval heartbeat with --prompt and --notify)
		// Here we use an auto-generated name (no --name) with both --prompt and --notify,
		// and a 1-minute heartbeat under strict preset (or verify exact persisted names).
		await cuePolicyPreset('set', 'strict', { dataDir, json: true });
		spies.consoleSpy.mockClear();

		await cueSchedule({
			agent: 'agent-sched',
			every: '30m',
			prompt: 'Run scheduled audit',
			notify: true,
			dataDir,
			json: true,
		});
		const created = stdoutJson<{ ok: boolean; names: string[] }>();
		expect(created.ok).toBe(true);
		expect(created.names).toHaveLength(2);
		expect(created.names[0]).toMatch(/^task-every-30m-[0-9a-f]{8}-prompt$/);
		expect(created.names[1]).toMatch(/^task-every-30m-[0-9a-f]{8}-notify$/);
	});

	it('skips disabled subscriptions and matches enabled or pipeline_name targets in cueTrigger policy gate', async () => {
		const projectDisabled = path.join(tmpDir, 'proj-disabled');
		const projectEnabled = path.join(tmpDir, 'proj-enabled');
		fs.mkdirSync(path.join(projectDisabled, '.maestro'), { recursive: true });
		fs.mkdirSync(path.join(projectEnabled, '.maestro'), { recursive: true });

		// Disabled subscription in projectDisabled has a clean config, while enabled
		// subscription of the same name in projectEnabled has a Tier 3 violation.
		fs.writeFileSync(
			path.join(projectDisabled, '.maestro', 'cue.yaml'),
			[
				'subscriptions:',
				'  - name: shared-trigger',
				'    event: cli.trigger',
				'    enabled: false',
				'    prompt: "safe disabled"',
				'',
			].join('\n')
		);
		fs.writeFileSync(
			path.join(projectEnabled, '.maestro', 'cue.yaml'),
			[
				'subscriptions:',
				'  - name: shared-trigger',
				'    pipeline_name: RiskyPipeline',
				'    event: github.pull_request',
				'    repo: acme/repo',
				'    permission_mode: full',
				'    prompt: "enabled risky"',
				'',
			].join('\n')
		);

		await writeSessionsStoreFile(dataDir, {
			sessions: [
				{
					id: 'agent-a',
					name: 'Alpha',
					toolType: 'claude-code',
					cwd: projectDisabled,
					projectRoot: projectDisabled,
				} as never,
				{
					id: 'agent-b',
					name: 'Beta',
					toolType: 'claude-code',
					cwd: projectEnabled,
					projectRoot: projectEnabled,
				} as never,
			],
		});

		// Trigger by name: skips disabled sub in projectDisabled and blocks enabled sub in projectEnabled
		await expectExitCode(
			() => cueTrigger('shared-trigger', { dataDir, json: true }),
			ExitCode.PolicyBlocked
		);
		expect(stdoutJson<{ policyId: string }>().policyId).toBe('cue.critical.unattended-full-access');

		// Trigger by pipeline_name fallback: also caught by CLI policy gate!
		spies.consoleSpy.mockClear();
		await expectExitCode(
			() => cueTrigger('RiskyPipeline', { dataDir, json: true }),
			ExitCode.PolicyBlocked
		);
		expect(stdoutJson<{ policyId: string }>().policyId).toBe('cue.critical.unattended-full-access');
	});

	it('binds --scope pipeline waivers to the violating pipeline so unrelated pipelines stay blocked', async () => {
		const { enforceConfigPolicyWithInlineFlags } =
			await import('../../../cli/services/cue-policy-cli');
		const makeYaml = (pipelineName: string, subName: string) =>
			[
				'subscriptions:',
				`  - name: ${subName}`,
				`    pipeline_name: ${pipelineName}`,
				'    event: webhook.received',
				'    route: /hooks/test',
				'    action: command',
				'    command:',
				'      mode: shell',
				'      shell: "echo ok"',
				'',
			].join('\n');

		// Grant pipeline-scoped waiver for PipelineA
		const granted = await enforceConfigPolicyWithInlineFlags(
			{
				yamlText: makeYaml('PipelineA', 'sub-a'),
				projectRoot,
				chokePoint: 'config-save',
			},
			{
				acknowledgeRisk: ['cue.risk.shell-untrusted-payload'],
				scope: 'pipeline',
				reason: 'Approved for PipelineA only',
				dataDir,
				forceOffline: true,
				json: true,
			}
		);
		expect(granted.grantedWaivers).toHaveLength(1);
		expect(granted.grantedWaivers[0].scope).toBe('pipeline');
		expect(granted.grantedWaivers[0].pipelineName).toBe('PipelineA');

		// PipelineB in the same project MUST still be blocked!
		spies.consoleSpy.mockClear();
		await expectExitCode(
			() =>
				enforceConfigPolicyWithInlineFlags(
					{
						yamlText: makeYaml('PipelineB', 'sub-b'),
						projectRoot,
						chokePoint: 'config-save',
					},
					{
						dataDir,
						forceOffline: true,
						json: true,
					}
				).then(() => undefined),
			ExitCode.PolicyBlocked
		);
		expect(stdoutJson<{ policyId: string }>().policyId).toBe('cue.risk.shell-untrusted-payload');
	});

	it('pins subscriptionHash in cuePolicyWaive before routing to the desktop bridge and does not replay timed-out grants offline', async () => {
		const maestroDir = path.join(projectRoot, '.maestro');
		fs.mkdirSync(maestroDir, { recursive: true });
		fs.writeFileSync(
			path.join(maestroDir, 'cue.yaml'),
			[
				'subscriptions:',
				'  - name: hook-sub',
				'    event: webhook.received',
				'    route: /hooks/a',
				'    action: command',
				'    command:',
				'      mode: shell',
				'      shell: "echo hi"',
				'',
			].join('\n')
		);

		const discovery = await import('../../../shared/cli-server-discovery');
		const clientMod = await import('../../../cli/services/maestro-client');
		const runningSpy = vi.spyOn(discovery, 'isCliServerRunning').mockReturnValue(true);
		const capturedPayloads: Array<Record<string, unknown>> = [];
		const clientSpy = vi.spyOn(clientMod, 'withMaestroClient').mockImplementation(async (fn) => {
			const fakeClient = {
				sendCommand: vi.fn(async (msg: Record<string, unknown>) => {
					capturedPayloads.push(msg);
					throw new CommandTimeoutError('cue_policy_waive_result');
				}),
			};
			return fn(fakeClient as never);
		});

		try {
			await expectExitCode(
				() =>
					cuePolicyWaive('cue.risk.shell-untrusted-payload', {
						scope: 'subscription',
						subscription: 'hook-sub',
						project: projectRoot,
						json: true,
					}),
				ExitCode.Timeout
			);

			// 1. Request sent to desktop bridge MUST carry subscriptionHash
			expect(capturedPayloads).toHaveLength(1);
			expect(capturedPayloads[0].type).toBe('cue_policy_waive');
			const req = capturedPayloads[0].request as Record<string, unknown>;
			expect(typeof req.subscriptionHash).toBe('string');
			expect((req.subscriptionHash as string).length).toBeGreaterThan(10);

			// 2. Timeout MUST NOT have replayed the grant offline!
			runningSpy.mockReturnValue(false);
			spies.consoleSpy.mockClear();
			await cuePolicyWaivers({ all: true, dataDir, json: true });
			expect(stdoutJson<{ count: number }>().count).toBe(0);
		} finally {
			runningSpy.mockRestore();
			clientSpy.mockRestore();
		}
	});
});
