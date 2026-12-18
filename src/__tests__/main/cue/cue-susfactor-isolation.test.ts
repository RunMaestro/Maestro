/**
 * Integration tests for CB-03-01 (F-04):
 * - Composite `(subscription_id, content_hash)` PK migration & override isolation
 * - `CuePolicyService.allowSusFactorBlock` (Tier 2 `once` receipt + optional dispatch)
 *   and `dismissSusFactorBlock`
 * - External-trigger `permission_mode` gating in `cue-spawn-builder.ts`
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	closeCueDb,
	getSusFactorBlock,
	initCueDb,
	recordSusFactorBlock,
} from '../../../main/cue/cue-db';
import { createCuePolicyServiceForDataDir } from '../../../main/cue/policy/cue-policy-runtime';
import type { CuePolicyService } from '../../../main/cue/policy/cue-policy-service';
import {
	buildSpawnSpec,
	normalizeCuePermissionMode,
	resolveCueSpawnPermissionMode,
} from '../../../main/cue/cue-spawn-builder';
import type { CueExecutionConfig } from '../../../main/cue/cue-executor';
import type { CueEvent, CueSubscription } from '../../../main/cue/cue-types';
import { formatCueConfirmPhrase, getCuePolicyRule } from '../../../shared/cue/policy-registry';
import type { ResolvedCueEnterpriseCeiling } from '../../../main/enterprise/cue-policy';

let tmpDir: string;
let dataDir: string;
let keyFilePath: string;

function makeExecutionConfig(
	eventType: CueEvent['type'],
	subOverrides: Partial<CueSubscription> = {},
	configOverrides: Partial<CueExecutionConfig> = {}
): CueExecutionConfig {
	const subscription: CueSubscription = {
		name: 'pr-triage',
		event: eventType,
		enabled: true,
		prompt: 'Triage this event carefully',
		...subOverrides,
	};
	return {
		runId: 'run-test-1',
		session: {
			id: 'agent-1',
			name: 'Builder',
			toolType: 'claude-code',
			cwd: tmpDir,
			projectRoot: tmpDir,
		},
		subscription,
		event: {
			id: 'evt-1',
			type: eventType,
			timestamp: '2026-12-03T00:00:00.000Z',
			triggerName: subscription.name,
			payload: {},
		},
		promptPath: subscription.prompt,
		toolType: 'claude-code',
		projectRoot: tmpDir,
		templateContext: {},
		timeoutMs: 60_000,
		onLog: vi.fn(),
		...configOverrides,
	};
}

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-cb0301-'));
	dataDir = path.join(tmpDir, 'data');
	fs.mkdirSync(dataDir, { recursive: true });
	keyFilePath = path.join(tmpDir, 'policy.key');
	fs.writeFileSync(keyFilePath, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
});

afterEach(() => {
	closeCueDb();
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('cue_susfactor_blocks composite PK migration & scoped override isolation', () => {
	it('migrates a legacy single-column PK cue_susfactor_blocks table to composite (subscription_id, content_hash)', () => {
		const dbPath = path.join(dataDir, 'cue.db');
		const legacyDb = new Database(dbPath);
		legacyDb.exec(`
			CREATE TABLE cue_susfactor_blocks (
				content_hash TEXT PRIMARY KEY,
				subscription_id TEXT NOT NULL,
				session_id TEXT NOT NULL,
				subscription_name TEXT NOT NULL,
				event_type TEXT NOT NULL,
				item_ref TEXT NOT NULL,
				url TEXT,
				score REAL NOT NULL,
				threshold REAL NOT NULL,
				event_json TEXT NOT NULL,
				blocked_at INTEGER NOT NULL,
				notified INTEGER NOT NULL DEFAULT 0,
				allowed INTEGER NOT NULL DEFAULT 0,
				allowed_at INTEGER
			);
			INSERT INTO cue_susfactor_blocks VALUES (
				'hash-legacy-1', 'session-1:sub-a', 'session-1', 'sub-a',
				'github.issue', 'o/r#1', 'https://github.com/o/r/issues/1',
				0.99, 0.95, '{}', 1700000000000, 1, 0, NULL
			);
		`);
		legacyDb.close();

		initCueDb(undefined, dbPath);

		const migrated = getSusFactorBlock('session-1:sub-a', 'hash-legacy-1');
		expect(migrated).not.toBeNull();
		expect(migrated?.subscriptionId).toBe('session-1:sub-a');
		expect(migrated?.policyReceiptId).toBeNull();
		expect(migrated?.dismissed).toBe(false);
		expect(migrated?.dismissedAt).toBeNull();

		// Same content_hash can now be recorded independently for a second subscription.
		recordSusFactorBlock({
			contentHash: 'hash-legacy-1',
			subscriptionId: 'session-2:sub-b',
			sessionId: 'session-2',
			subscriptionName: 'sub-b',
			eventType: 'github.issue',
			itemRef: 'o/r#1',
			url: 'https://github.com/o/r/issues/1',
			score: 0.99,
			threshold: 0.95,
			eventJson: '{}',
			blockedAt: 1700000001000,
		});
		expect(getSusFactorBlock('session-2:sub-b', 'hash-legacy-1')).not.toBeNull();
	});

	it('isolates allowSusFactorBlock and dismissSusFactorBlock per (subscription_id, content_hash) with receipts', async () => {
		const dbPath = path.join(dataDir, 'cue.db');
		initCueDb(undefined, dbPath);

		const sharedHash = 'a'.repeat(64);
		recordSusFactorBlock({
			contentHash: sharedHash,
			subscriptionId: 'session-1:sub-a',
			sessionId: 'session-1',
			subscriptionName: 'sub-a',
			eventType: 'github.pull_request',
			itemRef: 'o/r#42',
			url: 'https://github.com/o/r/pull/42',
			score: 0.98,
			threshold: 0.95,
			eventJson: JSON.stringify({ id: 'e1', type: 'github.pull_request', payload: { number: 42 } }),
			blockedAt: Date.now(),
		});
		recordSusFactorBlock({
			contentHash: sharedHash,
			subscriptionId: 'session-2:sub-b',
			sessionId: 'session-2',
			subscriptionName: 'sub-b',
			eventType: 'github.pull_request',
			itemRef: 'o/r#42',
			url: 'https://github.com/o/r/pull/42',
			score: 0.98,
			threshold: 0.95,
			eventJson: JSON.stringify({ id: 'e2', type: 'github.pull_request', payload: { number: 42 } }),
			blockedAt: Date.now(),
		});

		const dispatchBlockedEvent = vi.fn().mockResolvedValue(true);
		const runtime = await createCuePolicyServiceForDataDir({
			dataDir,
			policyKeyFilePath: keyFilePath,
			useWorker: false,
		});
		try {
			const allowResult = await runtime.service.allowSusFactorBlock({
				subscriptionId: 'session-1:sub-a',
				contentHash: sharedHash,
				actorSurface: 'desktop-ui',
				reason: 'Reviewed benign PR text',
				dispatch: true,
				dispatchBlockedEvent,
			});

			expect(allowResult.ok).toBe(true);
			expect(allowResult.policyReceiptId).toBeTruthy();
			expect(allowResult.waiverId).toBeTruthy();
			expect(allowResult.dispatched).toBe(true);
			expect(dispatchBlockedEvent).toHaveBeenCalledTimes(1);

			// sub-a is allowed with stamped policy_receipt_id; sub-b MUST remain blocked!
			const subA = getSusFactorBlock('session-1:sub-a', sharedHash);
			const subB = getSusFactorBlock('session-2:sub-b', sharedHash);
			expect(subA?.allowed).toBe(true);
			expect(subA?.policyReceiptId).toBe(allowResult.policyReceiptId);
			expect(subB?.allowed).toBe(false);
			expect(subB?.policyReceiptId).toBeNull();

			// Dismiss sub-b independently.
			const dismissResult = await runtime.service.dismissSusFactorBlock({
				subscriptionId: 'session-2:sub-b',
				contentHash: sharedHash,
				actorSurface: 'cli-offline',
				reason: 'Not needed for sub-b',
			});
			expect(dismissResult.ok).toBe(true);
			expect(dismissResult.policyReceiptId).toBeTruthy();

			const subBAfter = getSusFactorBlock('session-2:sub-b', sharedHash);
			expect(subBAfter?.dismissed).toBe(true);
			expect(subBAfter?.dismissedAt).toEqual(expect.any(Number));
			expect(subBAfter?.allowed).toBe(false);

			const audit = await runtime.service.listAudit({ policyId: 'cue.risk.susfactor-bypass' });
			expect(audit.events.some((e) => e.kind === 'susfactor_allowed')).toBe(true);
			expect(audit.events.some((e) => e.kind === 'susfactor_dismissed')).toBe(true);
		} finally {
			await runtime.dispose();
		}
	});
});

describe('external-trigger permission_mode gating in cue-spawn-builder (F-04)', () => {
	it('normalizes permission_mode aliases cleanly', () => {
		expect(normalizeCuePermissionMode('read-only')).toBe('readonly');
		expect(normalizeCuePermissionMode('readonly')).toBe('readonly');
		expect(normalizeCuePermissionMode('workspace-write')).toBe('standard');
		expect(normalizeCuePermissionMode('standard')).toBe('standard');
		expect(normalizeCuePermissionMode('full')).toBe('full');
		expect(normalizeCuePermissionMode('unknown')).toBeUndefined();
	});

	it('defaults github.*, webhook.received, and plugin.event to non-YOLO safe mode', async () => {
		const runtime = await createCuePolicyServiceForDataDir({
			dataDir,
			policyKeyFilePath: keyFilePath,
			useWorker: false,
		});
		try {
			// Default preset is balanced -> external triggers default to 'standard'.
			for (const eventType of [
				'github.pull_request',
				'github.issue',
				'github.label',
				'webhook.received',
				'plugin.event',
			] as const) {
				const resolved = await resolveCueSpawnPermissionMode(
					makeExecutionConfig(eventType, {}, { policyService: runtime.service })
				);
				expect(resolved).toEqual({ ok: true, mode: 'standard' });
			}

			// Under strict preset -> external triggers default to 'readonly'.
			await runtime.service.setPreset('strict', { actorSurface: 'desktop-ui' });
			const strictResolved = await resolveCueSpawnPermissionMode(
				makeExecutionConfig('github.pull_request', {}, { policyService: runtime.service })
			);
			expect(strictResolved).toEqual({ ok: true, mode: 'readonly' });

			// Internal triggers continue to default to 'full' unless narrowed.
			const internalDefault = await resolveCueSpawnPermissionMode(
				makeExecutionConfig('file.changed', {}, { policyService: runtime.service })
			);
			expect(internalDefault).toEqual({ ok: true, mode: 'full' });

			const internalNarrowed = await resolveCueSpawnPermissionMode(
				makeExecutionConfig(
					'file.changed',
					{ permission_mode: 'readonly' },
					{ policyService: runtime.service }
				)
			);
			expect(internalNarrowed).toEqual({ ok: true, mode: 'readonly' });
		} finally {
			await runtime.dispose();
		}
	});

	it('blocks permission_mode: full on external triggers unless an active Tier 3 waiver exists', async () => {
		initCueDb(undefined, path.join(dataDir, 'cue.db'));
		const runtime = await createCuePolicyServiceForDataDir({
			dataDir,
			policyKeyFilePath: keyFilePath,
			useWorker: false,
		});
		try {
			const config = makeExecutionConfig(
				'github.pull_request',
				{ permission_mode: 'full' },
				{ policyService: runtime.service }
			);

			// Without a waiver, buildSpawnSpec fails closed.
			const blocked = await buildSpawnSpec(config, 'Triage PR');
			expect(blocked.ok).toBe(false);
			if (!blocked.ok) {
				expect(blocked.message).toMatch(/unattended|full/i);
			}

			// Grant Tier 3 cue.critical.unattended-full-access waiver pinned to subscriptionHash.
			const rule = getCuePolicyRule('cue.critical.unattended-full-access')!;
			const subHash = runtime.service.computeSubscriptionHash(config.subscription, {
				projectRoot: config.projectRoot,
			});
			const waiver = await runtime.service.grantWaiver({
				policyId: 'cue.critical.unattended-full-access',
				scope: 'once',
				actorSurface: 'desktop-ui',
				projectRoot: config.projectRoot,
				sessionId: config.session.id,
				subscriptionName: config.subscription.name,
				subscriptionHash: subHash,
				reason: 'Trusted internal repository triage',
				confirmPhrase: formatCueConfirmPhrase(rule, config.subscription.name),
			});

			const allowed = await buildSpawnSpec(config, 'Triage PR');
			expect(allowed.ok).toBe(true);
			if (allowed.ok) {
				expect(allowed.spec.permissionMode).toBe('full');
				expect(allowed.spec.policyReceiptId).toBe(waiver.receiptId);
			}

			// Once waiver is consumed, a second spawn fails closed again.
			const secondAttempt = await buildSpawnSpec(config, 'Triage PR again');
			expect(secondAttempt.ok).toBe(false);
		} finally {
			await runtime.dispose();
		}
	});

	it('respects enterprise maxExternalPermissionMode ceiling', async () => {
		const ceilingState: ResolvedCueEnterpriseCeiling = {
			managed: true,
			onlineReady: true,
			policyRevision: 1,
			defaultedToStrict: false,
			failClosedForNewElevatedWaivers: false,
			ceiling: {
				policyRevision: 1,
				maxPreset: 'strict',
				rules: {},
				maxExternalPermissionMode: 'readonly',
				requireSusFactorFailClosed: true,
			},
		};
		const runtime = await createCuePolicyServiceForDataDir({
			dataDir,
			policyKeyFilePath: keyFilePath,
			useWorker: false,
			getEnterpriseCeiling: () => ceilingState,
		});
		try {
			const service: CuePolicyService = runtime.service;
			// Requesting standard gets clamped to readonly by ceiling.
			const standardRes = await resolveCueSpawnPermissionMode(
				makeExecutionConfig(
					'webhook.received',
					{ permission_mode: 'standard' },
					{ policyService: service }
				)
			);
			expect(standardRes).toEqual({ ok: true, mode: 'readonly' });

			// Requesting full is refused immediately by ceiling.
			const fullRes = await resolveCueSpawnPermissionMode(
				makeExecutionConfig(
					'webhook.received',
					{ permission_mode: 'full' },
					{ policyService: service }
				)
			);
			expect(fullRes.ok).toBe(false);
		} finally {
			await runtime.dispose();
		}
	});
});
