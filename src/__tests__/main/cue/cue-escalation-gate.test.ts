/**
 * CP5 Non-Blocking `CueEscalationGate`, 2-Phase Crash Recovery, Durable >4s
 * Async Webhook Scoring, and Standalone Headless Fail-Closed Tests (`PM-03`, PR-3A).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as http from 'node:http';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/sentry', () => ({
	captureException: vi.fn(async () => undefined),
}));

import { captureException } from '../../../main/utils/sentry';
import {
	closeCueDb,
	getCueDbHandle,
	getCuePolicyWaiverRow,
	getPendingEscalation,
	getQueuedEvents,
	getRecentCueEvents,
	initCueDb,
	isWebhookDeliveryClaimed,
	listWebhookPendingScores,
} from '../../../main/cue/cue-db';
import { createCueQueuePersistence } from '../../../main/cue/cue-queue-persistence';
import { resolveCueSpawnPermissionMode } from '../../../main/cue/cue-spawn-builder';
import {
	CueEscalationGate,
	ESCALATION_DEFAULT_TTL_MS,
	buildRuntimeEscalationViolation,
	computeDeterministicEscalationWaiverId,
	escalationQueueRowId,
	type CueEscalationParkInput,
} from '../../../main/cue/policy/cue-escalation-gate';
import {
	CuePolicyReceiptLedger,
	CuePolicyError,
} from '../../../main/cue/policy/cue-policy-receipt-ledger';
import { InProcessCuePolicyReceiptStore } from '../../../main/cue/policy/cue-policy-receipt-store';
import { CuePolicyService } from '../../../main/cue/policy/cue-policy-service';
import {
	getCueEscalationGateAdapter,
	setActiveCueEscalationGate,
	setCueEscalationGateAdapter,
	setDesktopCuePolicyService,
} from '../../../main/cue/policy/cue-policy-runtime';
import {
	CueWebhookUnavailableError,
	handleCueWebhookRequest,
	registerCueWebhook,
	replayPendingWebhookScores,
	resetCueWebhookServerForTests,
	settleWebhookAsyncScores,
	type CueWebhookDelivery,
} from '../../../main/cue/cue-webhook-server';
import {
	CLEANUP_INTERVAL_TICKS,
	createCueCleanupService,
} from '../../../main/cue/cue-cleanup-service';
import {
	buildNotifyWebhookBody,
	type CueExternalNotification,
} from '../../../main/cue/cue-notify-webhook';
import { createCueEvent } from '../../../main/cue/cue-types';
import { CueEngine } from '../../../main/cue/cue-engine';
import { CueRuntimeGuards } from '../../../main/cue/policy/cue-runtime-guards';
import {
	createCueGuardedEmitter,
	isFinalEmitOutcome,
} from '../../../main/cue/triggers/cue-guarded-emit';
import { createCueSessionRegistry } from '../../../main/cue/cue-session-registry';
import type { SessionState } from '../../../main/cue/cue-session-state';
import type { CueTriggerSourceContext } from '../../../main/cue/triggers/cue-trigger-source';

function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-cue-escalation-'));
}

function makeFakeReqRes(opts: {
	method?: string;
	url: string;
	headers?: Record<string, string>;
	body?: string;
}): {
	req: http.IncomingMessage;
	res: http.ServerResponse;
	response: () => { status: number; headers: Record<string, unknown>; json: unknown };
} {
	const reqEmitter = new EventEmitter() as http.IncomingMessage & EventEmitter;
	reqEmitter.method = opts.method ?? 'POST';
	reqEmitter.url = opts.url;
	reqEmitter.headers = Object.fromEntries(
		Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
	);
	(reqEmitter as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' };
	(reqEmitter as { destroy: () => void }).destroy = () => {};

	let status = 0;
	let resHeaders: Record<string, unknown> = {};
	let resBody = '';
	const res = {
		writeHead(code: number, headers: Record<string, unknown>) {
			status = code;
			resHeaders = headers;
			return res;
		},
		end(chunk?: string | Buffer) {
			if (chunk !== undefined) {
				resBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
			}
		},
	} as unknown as http.ServerResponse;

	queueMicrotask(() => {
		if (opts.body !== undefined && opts.body.length > 0) {
			reqEmitter.emit('data', Buffer.from(opts.body, 'utf8'));
		}
		reqEmitter.emit('end');
	});

	return {
		req: reqEmitter,
		res,
		response: () => ({
			status,
			headers: resHeaders,
			json: resBody ? JSON.parse(resBody) : null,
		}),
	};
}

describe('CP5 CueEscalationGate & Durable Async Webhook Scoring (PR-3A)', () => {
	let tempDir: string;
	let cueDbPath: string;
	let policyService: CuePolicyService;
	let clockMs: number;
	let prevUserDataEnv: string | undefined;

	async function createPolicyService(baseDir: string, dbPath: string): Promise<CuePolicyService> {
		const keyFile = path.join(baseDir, 'test-policy.key');
		const ledger = new CuePolicyReceiptLedger({
			baseDir,
			cueDbPath: dbPath,
			policyKeyFilePath: keyFile,
		});
		const receipts = new InProcessCuePolicyReceiptStore(ledger);
		const svc = new CuePolicyService({
			receipts,
			getDb: getCueDbHandle,
			cueDbPath: dbPath,
			now: () => clockMs,
		});
		await svc.init();
		return svc;
	}

	function buildSampleParkInput(
		overrides: Partial<CueEscalationParkInput> = {}
	): CueEscalationParkInput {
		const policyId = overrides.policyId ?? 'cue.guard.chain-depth';
		const tier = overrides.tier ?? 1;
		const subscriptionName = overrides.subscriptionName ?? 'chain-worker';
		const event =
			overrides.event ??
			createCueEvent('agent.completed', subscriptionName, {
				sourceSession: 'agent-1',
				status: 'completed',
			});
		const violation =
			overrides.violation ??
			buildRuntimeEscalationViolation({
				policyId,
				message: `Chain "root-1" reached max_chain_runs (25)`,
				subscriptionName,
				sessionName: 'Builder',
				triggerSource: event.type,
				currentValue: 25,
				limitValue: 25,
			});

		return {
			policyId,
			tier,
			chokePoint: 'execute',
			sessionId: 'session-1',
			sessionName: 'Builder',
			toolType: 'claude-code',
			subscriptionName,
			pipelineName: 'CI Pipeline',
			projectRoot: tempDir,
			event,
			dispatchContext: {
				prompt: 'Continue chain step',
				chainDepth: 3,
				chainRootId: 'root-1',
				parentEventId: 'parent-run-2',
				projectRoot: tempDir,
				guardKind: 'max_chain_runs',
			},
			violation,
			guardKind: 'max_chain_runs',
			...overrides,
		};
	}

	beforeEach(async () => {
		vi.mocked(captureException).mockClear();
		tempDir = makeTempDir();
		prevUserDataEnv = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = tempDir;
		cueDbPath = path.join(tempDir, 'cue.db');
		clockMs = Date.now();
		closeCueDb();
		initCueDb(undefined, cueDbPath);
		policyService = await createPolicyService(path.join(tempDir, 'policy-receipts'), cueDbPath);
	});

	afterEach(async () => {
		setActiveCueEscalationGate(null);
		setCueEscalationGateAdapter(null);
		setDesktopCuePolicyService(null);
		resetCueWebhookServerForTests();
		await policyService.dispose();
		closeCueDb();
		if (prevUserDataEnv === undefined) {
			delete process.env.MAESTRO_USER_DATA;
		} else {
			process.env.MAESTRO_USER_DATA = prevUserDataEnv;
		}
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it('coalesces capped heartbeats across concurrent ticks and gate recreation without extending approval TTL', async () => {
		const opened = vi.fn();
		const options = { policyService, now: () => clockMs, onEscalationOpened: opened };
		const input = buildSampleParkInput({
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			tier: 2,
			guardKind: 'cost_cap',
			event: createCueEvent('time.heartbeat', 'chain-worker', { interval_minutes: 0.5 }),
			dispatchContext: { prompt: 'Poll source', guardKind: 'cost_cap' },
		});
		const gate = new CueEscalationGate(options);
		const first = await gate.parkEscalation(input);
		clockMs += 30_000;
		const repeats = await Promise.all(
			Array.from({ length: 15 }, () =>
				new CueEscalationGate(options).parkEscalation({
					...input,
					event: createCueEvent('time.heartbeat', 'chain-worker', { interval_minutes: 0.5 }),
				})
			)
		);
		expect(
			repeats.every((item) => item.escalation.escalationId === first.escalation.escalationId)
		).toBe(true);
		expect(repeats[0].escalation.expiresAt).toBe(first.escalation.expiresAt);
		expect(opened).toHaveBeenCalledTimes(1);
		expect(await gate.listPending()).toHaveLength(1);
		clockMs = first.escalation.expiresAt;
		const next = await gate.parkEscalation(input);
		expect(next.escalation.escalationId).not.toBe(first.escalation.escalationId);
		expect(opened).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ sessionId: 'another-agent' },
		{ subscriptionName: 'another-subscription' },
		{ pipelineName: 'another-pipeline' },
		{ configHash: 'changed-config' },
		{ subscriptionHash: 'changed-subscription' },
		{ contentHash: 'changed-content' },
		{ dispatchContext: { prompt: 'Changed work', guardKind: 'cost_cap' as const } },
		{ event: createCueEvent('time.heartbeat', 'chain-worker', { interval_minutes: 2 }) },
	])('keeps changed capped heartbeat work and policy bindings separate: %j', async (change) => {
		const gate = new CueEscalationGate({ policyService, now: () => clockMs });
		const input = buildSampleParkInput({
			guardKind: 'cost_cap',
			event: createCueEvent('time.heartbeat', 'chain-worker'),
			dispatchContext: { prompt: 'Poll source', guardKind: 'cost_cap' },
		});
		const first = await gate.parkEscalation(input);
		const second = await gate.parkEscalation({ ...input, ...change });
		expect(second.escalation.escalationId).not.toBe(first.escalation.escalationId);
		expect(await gate.listPending()).toHaveLength(2);
	});

	it('preserves separate approvals for distinct non-heartbeat events and other guards', async () => {
		const gate = new CueEscalationGate({ policyService, now: () => clockMs });
		for (const input of [
			buildSampleParkInput({ guardKind: 'cost_cap' }),
			buildSampleParkInput({ event: createCueEvent('time.heartbeat', 'chain-worker') }),
		]) {
			const first = await gate.parkEscalation(input);
			const second = await gate.parkEscalation(input);
			expect(second.escalation.escalationId).not.toBe(first.escalation.escalationId);
		}
		expect(await gate.listPending()).toHaveLength(4);
	});

	it('parks escalations durably without holding locks, emits IPC/log events, and completes 2-phase approval atomically', async () => {
		const openedEvents: unknown[] = [];
		const resolvedEvents: unknown[] = [];
		const approvedQueued: unknown[] = [];
		const logPayloads: unknown[] = [];

		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			onLog: (_level, _msg, data) => {
				if (data) logPayloads.push(data);
			},
			onEscalationOpened: (summary) => openedEvents.push(summary),
			onEscalationResolved: (ev) => resolvedEvents.push(ev),
			onApprovedQueued: (info) => approvedQueued.push(info),
		});

		const parked = await gate.parkOrBlock(buildSampleParkInput());
		expect(parked.outcome).toBe('escalated');
		if (parked.outcome !== 'escalated') throw new Error('expected escalated');

		const esc = parked.escalation;
		expect(esc.status).toBe('pending');
		expect(esc.expiresAt).toBe(clockMs + ESCALATION_DEFAULT_TTL_MS);
		expect(esc.correlationToken.length).toBeGreaterThanOrEqual(32);
		expect(openedEvents).toHaveLength(1);
		expect(logPayloads).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: 'policyEscalation',
					escalation: expect.objectContaining({ escalationId: esc.escalationId }),
				}),
			])
		);

		// Verify paused_policy event row was recorded in cue_events
		const pausedEvents = getRecentCueEvents(10);
		expect(
			pausedEvents.some(
				(e) => e.status === 'paused_policy' && e.policyId === 'cue.guard.chain-depth'
			)
		).toBe(true);

		// List pending returns the live escalation
		const pendingList = await gate.listPending();
		expect(pendingList).toHaveLength(1);
		expect(pendingList[0].escalationId).toBe(esc.escalationId);

		// Approve with optional overrideValue (+25 chain runs)
		const expectedWaiverId = computeDeterministicEscalationWaiverId(
			esc.escalationId,
			esc.correlationToken
		);
		const result = await gate.approveEscalation({
			escalationId: esc.escalationId,
			correlationToken: esc.correlationToken,
			scope: 'once',
			actorSurface: 'desktop-ui',
			overrideValue: 25,
			reason: 'Allow 25 more runs for release pipeline',
		});

		expect(result.ok).toBe(true);
		expect(result.status).toBe('approved');
		expect(result.waiverId).toBe(expectedWaiverId);
		expect(result.policyReceiptId).toBeTruthy();
		expect(result.queuedEntryId).toBeGreaterThan(0);

		// Waiver persisted to policy-receipts.sqlite AND mirrored in guarded cue_policy_waivers view
		const ledgerWaiver = await policyService.getLedgerWaiver(expectedWaiverId);
		expect(ledgerWaiver?.receiptId).toBe(result.policyReceiptId);
		expect(ledgerWaiver?.overrideValue).toBe(25);
		const mirrorWaiver = getCuePolicyWaiverRow(expectedWaiverId);
		expect(mirrorWaiver?.receiptId).toBe(result.policyReceiptId);

		// Escalation row updated to approved
		const dbRow = getPendingEscalation(esc.escalationId);
		expect(dbRow?.status).toBe('approved');
		expect(dbRow?.policyReceiptId).toBe(result.policyReceiptId);

		// Approved event atomically inserted into cue_event_queue with lineage & policyReceiptId
		const queueRows = getQueuedEvents('session-1');
		expect(queueRows).toHaveLength(1);
		expect(queueRows[0].id).toBe(escalationQueueRowId(esc.escalationId));
		expect(queueRows[0].chainRootId).toBe('root-1');
		expect(queueRows[0].parentEventId).toBe('parent-run-2');
		expect(queueRows[0].chainDepth).toBe(3);
		const queuedPayload = JSON.parse(queueRows[0].eventJson).payload as Record<string, unknown>;
		expect(queuedPayload.escalationApproved).toBe(true);
		expect(queuedPayload.policyReceiptId).toBe(result.policyReceiptId);
		expect(queuedPayload.policyOverrideValue).toBe(25);

		expect(approvedQueued).toHaveLength(1);
		expect(resolvedEvents).toEqual([
			{
				escalationId: esc.escalationId,
				status: 'approved',
				policyReceiptId: result.policyReceiptId,
			},
		]);
		expect(await gate.listPending()).toEqual([]);
	});

	it('rejects concurrent double-resolve via 2-phase CAS and enforces single-use correlation tokens', async () => {
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
		});

		const parked = await gate.parkEscalation(buildSampleParkInput());
		const esc = parked.escalation;

		// Wrong token rejected
		await expect(
			gate.approveEscalation({
				escalationId: esc.escalationId,
				correlationToken: 'wrong-token',
				scope: 'once',
				actorSurface: 'desktop-ui',
			})
		).rejects.toMatchObject({ code: 'CUE_ESCALATION_CONFLICT' });

		// Concurrent double-approve: exactly one succeeds, the other gets CUE_ESCALATION_CONFLICT
		const [r1, r2] = await Promise.allSettled([
			gate.approveEscalation({
				escalationId: esc.escalationId,
				correlationToken: esc.correlationToken,
				scope: 'once',
				actorSurface: 'desktop-ui',
			}),
			gate.approveEscalation({
				escalationId: esc.escalationId,
				correlationToken: esc.correlationToken,
				scope: 'once',
				actorSurface: 'cli-ws',
			}),
		]);

		const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
		const rejected = [r1, r2].filter((r) => r.status === 'rejected');
		expect(fulfilled).toHaveLength(1);
		expect(rejected).toHaveLength(1);
		expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(CuePolicyError);
		expect(((rejected[0] as PromiseRejectedResult).reason as CuePolicyError).code).toBe(
			'CUE_ESCALATION_CONFLICT'
		);

		// Exactly one queue row inserted (no duplicate dispatch)
		expect(getQueuedEvents('session-1')).toHaveLength(1);
	});

	it('recovers deterministically via reconcileInFlight() after a crash between Phase 2 (approving) and Phase 3 (approved)', async () => {
		const crashingGate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			beforePhase3Commit: () => {
				throw new Error('SIMULATED_CRASH_BEFORE_PHASE_3');
			},
		});

		const parked = await crashingGate.parkEscalation(buildSampleParkInput());
		const esc = parked.escalation;
		const expectedWaiverId = computeDeterministicEscalationWaiverId(
			esc.escalationId,
			esc.correlationToken
		);

		await expect(
			crashingGate.approveEscalation({
				escalationId: esc.escalationId,
				correlationToken: esc.correlationToken,
				scope: 'once',
				actorSurface: 'desktop-ui',
				overrideValue: 25,
			})
		).rejects.toThrow('SIMULATED_CRASH_BEFORE_PHASE_3');

		// Confirm crashed state: row stuck in 'approving', receipt exists in ledger, cue_event_queue is empty
		const stuck = getPendingEscalation(esc.escalationId);
		expect(stuck?.status).toBe('approving');
		expect(stuck?.pendingWaiverId).toBe(expectedWaiverId);
		expect(await policyService.getLedgerWaiver(expectedWaiverId)).not.toBeNull();
		expect(getQueuedEvents('session-1')).toHaveLength(0);

		// Startup recovery on a fresh CueEscalationGate completes Phase 3 idempotently
		const resolvedEvents: unknown[] = [];
		const recoveredGate = new CueEscalationGate({
			policyService,
			now: () => clockMs + 5_000,
			onEscalationResolved: (ev) => resolvedEvents.push(ev),
		});

		const summary = await recoveredGate.reconcileInFlight();
		expect(summary).toEqual({ completed: 1, reverted: 0, expired: 0 });

		const afterRow = getPendingEscalation(esc.escalationId);
		expect(afterRow?.status).toBe('approved');
		expect(afterRow?.policyReceiptId).toBeTruthy();
		expect(getCuePolicyWaiverRow(expectedWaiverId)?.receiptId).toBe(afterRow?.policyReceiptId);
		expect(getQueuedEvents('session-1')).toHaveLength(1);
		expect(resolvedEvents).toHaveLength(1);

		// Running reconcileInFlight again is a safe no-op with zero duplicate queue rows
		const secondPass = await recoveredGate.reconcileInFlight();
		expect(secondPass).toEqual({ completed: 0, reverted: 0, expired: 0 });
		expect(getQueuedEvents('session-1')).toHaveLength(1);
	});

	it('reverts an interrupted approving row to pending (or expired) when Phase 2 never reached policy-receipts.sqlite', async () => {
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
		});

		const parked1 = await gate.parkEscalation(buildSampleParkInput());
		const parked2 = await gate.parkEscalation(buildSampleParkInput({ ttlMs: 1_000 }));
		const db = getCueDbHandle()!;

		// Simulate crash right after Phase 1 CAS (no waiver written to ledger)
		db.prepare(
			`UPDATE cue_pending_escalations SET status = 'approving', pending_waiver_id = 'missing-waiver-1' WHERE escalation_id = ?`
		).run(parked1.escalation.escalationId);
		db.prepare(
			`UPDATE cue_pending_escalations SET status = 'approving', pending_waiver_id = 'missing-waiver-2' WHERE escalation_id = ?`
		).run(parked2.escalation.escalationId);

		// Advance clock past parked2's TTL but before parked1's TTL
		clockMs += 5_000;
		const summary = await gate.reconcileInFlight();
		expect(summary).toEqual({ completed: 0, reverted: 1, expired: 1 });

		expect(getPendingEscalation(parked1.escalation.escalationId)?.status).toBe('pending');
		expect(getPendingEscalation(parked1.escalation.escalationId)?.pendingWaiverId).toBeNull();
		expect(getPendingEscalation(parked2.escalation.escalationId)?.status).toBe('expired');

		// Reverted escalation can now be approved cleanly
		const approved = await gate.approveEscalation({
			escalationId: parked1.escalation.escalationId,
			correlationToken: parked1.escalation.correlationToken,
			scope: 'once',
			actorSurface: 'desktop-ui',
		});
		expect(approved.status).toBe('approved');
	});

	it('refuses escalation approval while CueEngine is draining without losing pending work', async () => {
		let draining = false;
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			isDraining: () => draining,
		});

		const parked = await gate.parkEscalation(buildSampleParkInput());
		draining = true;

		await expect(
			gate.approveEscalation({
				escalationId: parked.escalation.escalationId,
				correlationToken: parked.escalation.correlationToken,
				scope: 'once',
				actorSurface: 'desktop-ui',
			})
		).rejects.toMatchObject({ code: 'CUE_ESCALATION_CONFLICT' });

		// Escalation remains pending and untouched; no waiver or queue row written
		expect(getPendingEscalation(parked.escalation.escalationId)?.status).toBe('pending');
		expect(getQueuedEvents('session-1')).toHaveLength(0);

		// Once drain ends (or after restart), approval succeeds cleanly
		draining = false;
		const ok = await gate.approveEscalation({
			escalationId: parked.escalation.escalationId,
			correlationToken: parked.escalation.correlationToken,
			scope: 'once',
			actorSurface: 'desktop-ui',
		});
		expect(ok.status).toBe('approved');
	});

	it('enforces read-time expires_at > now expiry and sweeps expired rows via CueCleanupService every 10 ticks', async () => {
		const resolved: unknown[] = [];
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			onEscalationResolved: (ev) => resolved.push(ev),
		});

		const parked1 = await gate.parkEscalation(buildSampleParkInput({ ttlMs: 60_000 }));
		const parked2 = await gate.parkEscalation(buildSampleParkInput({ ttlMs: 60_000 }));

		// Advance clock past TTL
		clockMs += 60_001;

		// Read-time filter immediately rejects expired escalation on approve & abort
		await expect(
			gate.approveEscalation({
				escalationId: parked1.escalation.escalationId,
				correlationToken: parked1.escalation.correlationToken,
				scope: 'once',
				actorSurface: 'desktop-ui',
			})
		).rejects.toMatchObject({ code: 'CUE_ESCALATION_EXPIRED' });

		await expect(
			gate.abortEscalation({
				escalationId: parked2.escalation.escalationId,
				correlationToken: parked2.escalation.correlationToken,
				actorSurface: 'web-desktop',
			})
		).rejects.toMatchObject({ code: 'CUE_ESCALATION_EXPIRED' });

		expect(await gate.listPending()).toEqual([]);
		expect(getPendingEscalation(parked1.escalation.escalationId)?.status).toBe('expired');
		expect(getPendingEscalation(parked2.escalation.escalationId)?.status).toBe('expired');

		// Verify CueCleanupService 10-tick periodic sweep expires stale escalations
		const parked3 = await gate.parkEscalation(buildSampleParkInput({ ttlMs: 10_000 }));
		clockMs += 15_000;

		const cleanup = createCueCleanupService({
			fanInTracker: {
				getActiveTrackerKeys: () => [],
				expireTracker: () => {},
				getTrackerCreatedAt: () => undefined,
			} as never,
			registry: {
				sweepStaleScheduledKeys: () => 0,
			} as never,
			getSessions: () => [],
			getSessionTimeoutMs: () => 30 * 60_000,
			getCurrentMinute: () => '12:00',
			sweepExpiredEscalations: () => gate.expireStale(),
			onLog: () => {},
		});

		for (let t = 1; t < CLEANUP_INTERVAL_TICKS; t++) {
			cleanup.onTick();
		}
		expect(getPendingEscalation(parked3.escalation.escalationId)?.status).toBe('pending');

		cleanup.onTick(); // 10th tick triggers sweep
		expect(getPendingEscalation(parked3.escalation.escalationId)?.status).toBe('expired');
		expect(resolved.length).toBeGreaterThanOrEqual(3);
	});

	it('supports abortEscalation from remote web-desktop while enforcing Tier 3 confirmation phrase & desktop-only approval', async () => {
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
		});

		const tier3Input = buildSampleParkInput({
			policyId: 'cue.critical.destructive-action',
			tier: 3,
			subscriptionName: 'pr-triage',
		});

		const parkedA = await gate.parkEscalation(tier3Input);
		// Remote web-desktop cannot approve Tier 3
		await expect(
			gate.approveEscalation({
				escalationId: parkedA.escalation.escalationId,
				correlationToken: parkedA.escalation.correlationToken,
				scope: 'once',
				actorSurface: 'web-desktop',
				reason: 'Attempt from browser',
				confirmPhrase: 'ALLOW DESTRUCTIVE pr-triage',
			})
		).rejects.toMatchObject({ code: 'CUE_REMOTE_ACTOR_FORBIDDEN' });

		// Desktop without exact Tier 3 confirm phrase or short reason rejected, row stays pending
		await expect(
			gate.approveEscalation({
				escalationId: parkedA.escalation.escalationId,
				correlationToken: parkedA.escalation.correlationToken,
				scope: 'once',
				actorSurface: 'desktop-ui',
				reason: 'short',
				confirmPhrase: 'ALLOW DESTRUCTIVE pr-triage',
			})
		).rejects.toMatchObject({ code: 'CUE_WAIVER_INVALID' });

		await expect(
			gate.approveEscalation({
				escalationId: parkedA.escalation.escalationId,
				correlationToken: parkedA.escalation.correlationToken,
				scope: 'once',
				actorSurface: 'desktop-ui',
				reason: 'Trusted internal repository triage',
				confirmPhrase: 'WRONG PHRASE',
			})
		).rejects.toMatchObject({ code: 'CUE_WAIVER_INVALID' });

		expect(getPendingEscalation(parkedA.escalation.escalationId)?.status).toBe('pending');

		// Valid Desktop Tier 3 approval succeeds
		const approved = await gate.approveEscalation({
			escalationId: parkedA.escalation.escalationId,
			correlationToken: parkedA.escalation.correlationToken,
			scope: 'once',
			actorSurface: 'desktop-ui',
			reason: 'Trusted internal repository triage',
			confirmPhrase: 'ALLOW DESTRUCTIVE pr-triage',
		});
		expect(approved.status).toBe('approved');

		// Abort is allowed from remote web-desktop
		const parkedB = await gate.parkEscalation(tier3Input);
		const aborted = await gate.abortEscalation({
			escalationId: parkedB.escalation.escalationId,
			correlationToken: parkedB.escalation.correlationToken,
			actorSurface: 'web-desktop',
			reason: 'Operator cancelled from mobile',
		});
		expect(aborted.status).toBe('aborted');
		expect(aborted.policyReceiptId).toBeTruthy();
		expect(getPendingEscalation(parkedB.escalation.escalationId)?.status).toBe('aborted');
	});

	it('starts every waiting run of a job once that job is approved, and asks again only for changed access', async () => {
		const approvedQueued: string[] = [];
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			onApprovedQueued: (info) => approvedQueued.push(info.escalationId),
		});
		const park = async (prompt: string, subscriptionHash: string) =>
			(
				await gate.parkEscalation(
					buildSampleParkInput({
						policyId: 'cue.critical.unattended-full-access',
						tier: 3,
						subscriptionName: 'pr-triage',
						event: createCueEvent('github.pull_request', 'pr-triage', { number: 7 }),
						subscriptionHash,
						guardKind: 'unattended_full_access',
						dispatchContext: {
							prompt,
							projectRoot: tempDir,
							guardKind: 'unattended_full_access',
						},
					})
				)
			).escalation;
		const first = await park('Run 1', 'sha256:access-a');
		const second = await park('Run 2', 'sha256:access-a');
		const changed = await park('Run 3', 'sha256:access-b');

		// One click: no phrase, no reason, no time limit.
		const approved = await gate.approveEscalation({
			escalationId: second.escalationId,
			correlationToken: second.correlationToken,
			scope: 'subscription',
			actorSurface: 'desktop-ui',
		});

		expect(approved.status).toBe('approved');
		expect((await policyService.getLedgerWaiver(approved.waiverId!))?.expiresAt).toBeNull();
		expect((await gate.listPending()).map((e) => e.escalationId)).toEqual([changed.escalationId]);
		expect(
			getQueuedEvents('session-1')
				.map((row) => row.prompt)
				.sort()
		).toEqual(['Run 1', 'Run 2']);
		expect([...approvedQueued].sort()).toEqual([first.escalationId, second.escalationId].sort());
	});

	it('fails closed immediately on standalone headless hosts and emits structured --notify-webhook metadata', async () => {
		const notifications: CueExternalNotification[] = [];
		const logs: Array<{ level: string; message: string; data?: unknown }> = [];

		const headlessGate = new CueEscalationGate({
			policyService,
			headless: true,
			now: () => clockMs,
			onLog: (level, message, data) => logs.push({ level, message, data }),
			onExternalNotification: (n) => notifications.push(n),
		});

		const result = await headlessGate.parkOrBlock(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'cost_cap',
				dispatchContext: {
					prompt: 'SUPER_SECRET_PROMPT_DO_NOT_LEAK',
					guardKind: 'cost_cap',
				},
			})
		);

		expect(result.outcome).toBe('blocked');
		expect(result.policyReceiptId).toBeTruthy();

		// Never parks a pending escalation on headless hosts
		expect(await headlessGate.listPending()).toEqual([]);

		// Records blocked_policy in cue_events with policyReceiptId
		const events = getRecentCueEvents(10);
		expect(
			events.some(
				(e) =>
					e.status === 'blocked_policy' &&
					e.policyId === 'cue.risk.cost-or-rate-cap-bypass' &&
					e.policyReceiptId === result.policyReceiptId
			)
		).toBe(true);

		// Emits structured policyBlocked log payload
		expect(
			logs.some((l) => (l.data as { type?: string } | undefined)?.type === 'policyBlocked')
		).toBe(true);

		// Fires --notify-webhook with structured escalation metadata and NEVER leaks prompt text
		expect(notifications).toHaveLength(1);
		const body = buildNotifyWebhookBody(notifications[0]);
		expect(body.type).toBe('cue.policy_blocked');
		expect(body.escalation).toMatchObject({
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			tier: 2,
			chokePoint: 'execute',
			guardKind: 'cost_cap',
			overridable: true,
			policyReceiptId: result.policyReceiptId,
		});
		expect(JSON.stringify(body)).not.toContain('SUPER_SECRET_PROMPT_DO_NOT_LEAK');
	});

	describe('a delivery SusFactor gives no verdict on', () => {
		async function emitWithoutVerdict(
			gate: CueEscalationGate,
			eventType: 'webhook.received' | 'github.pull_request'
		) {
			setDesktopCuePolicyService(policyService);
			setActiveCueEscalationGate(gate);
			const registry = createCueSessionRegistry();
			registry.register('session-sf', {
				config: { subscriptions: [], settings: { susfactor_enabled: true } },
			} as unknown as SessionState);
			const ctx: CueTriggerSourceContext = {
				session: {
					id: 'session-sf',
					name: 'TriageBot',
					toolType: 'claude-code',
					projectRoot: tempDir,
				},
				subscription: { name: 'pr-hook', event: eventType, enabled: true, prompt: 'Review PR' },
				registry,
				enabled: () => true,
				emit: vi.fn(),
				onLog: vi.fn(),
			};
			const onOutcome = vi.fn();
			const outcome = await createCueGuardedEmitter(ctx).emit(
				createCueEvent(eventType, 'pr-hook', { body: { text: 'hello' } }),
				{
					label: eventType,
					scorableText: 'hello suspicious?',
					guard: async (params) => {
						params.onEscalate?.({
							sessionId: params.sessionId,
							subscriptionId: params.subscriptionId,
							subscriptionName: params.subscriptionName,
							event: params.event,
							itemRef: 'owner/repo#99',
							contentHash: 'deadbeef'.repeat(8),
							reason: 'api-error',
							detail: '0DIN unreachable',
						});
						return false;
					},
					onOutcome,
				}
			);
			expect(ctx.emit).not.toHaveBeenCalled();
			expect(onOutcome).toHaveBeenCalledWith(outcome);
			return outcome;
		}

		it('waits for the user when it came by webhook, because nobody sends it again', async () => {
			const gate = new CueEscalationGate({ policyService, now: () => clockMs });
			expect(await emitWithoutVerdict(gate, 'webhook.received')).toBe('escalated');

			const pending = await gate.listPending();
			expect(pending).toHaveLength(1);
			expect(pending[0].policyId).toBe('cue.risk.susfactor-bypass');
			expect(pending[0].subscriptionName).toBe('pr-hook');
		});

		it('is scored again by the poller when it came from GitHub, and asks nothing', async () => {
			const gate = new CueEscalationGate({ policyService, now: () => clockMs });
			const outcome = await emitWithoutVerdict(gate, 'github.pull_request');
			expect(outcome).toBe('retry-later');
			// Not final: the item is not recorded as handled, so the next poll finds it.
			expect(isFinalEmitOutcome(outcome)).toBe(false);
			expect(await gate.listPending()).toEqual([]);
		});

		it('is blocked at once on a headless host, GitHub items included', async () => {
			const gate = new CueEscalationGate({ policyService, headless: true, now: () => clockMs });
			expect(await emitWithoutVerdict(gate, 'github.pull_request')).toBe('blocked');
		});
	});

	it('durably persists >4s slow webhook scoring in cue_webhook_pending_scores + cue_webhook_deliveries BEFORE 202 Accepted and replays on restart', async () => {
		let finishSlowScore!: () => void;
		const slowDeliveryStarted = new Promise<void>((resolve) => {
			registerCueWebhook({
				id: 'session-wh:slow-sub',
				sessionId: 'session-wh',
				subscriptionName: 'slow-sub',
				path: 'slow-hook',
				secret: 'a-very-long-webhook-secret-123456',
				syncScoreBudgetMs: 30,
				onLog: () => {},
				onDelivery: async (_delivery, _accepted) => {
					resolve();
					await new Promise<void>((done) => {
						finishSlowScore = done;
					});
				},
			});
		});

		const { req, res, response } = makeFakeReqRes({
			url: '/cue/slow-hook',
			headers: {
				'x-maestro-cue-secret': 'a-very-long-webhook-secret-123456',
				'x-maestro-delivery': 'deliv-slow-1',
			},
			body: JSON.stringify({ action: 'opened', title: 'Slow PR' }),
		});

		await handleCueWebhookRequest(req, res);
		await slowDeliveryStarted;

		// 202 Accepted already sent after 30ms sync budget, BEFORE scoring finished
		expect(response().status).toBe(202);
		expect(response().json).toEqual({ accepted: 1 });

		// BOTH cue_webhook_deliveries and cue_webhook_pending_scores were atomically persisted before 202
		expect(isWebhookDeliveryClaimed('slow-hook#session-wh:slow-sub', 'deliv-slow-1')).toBe(true);
		const pendingBefore = listWebhookPendingScores();
		expect(pendingBefore).toHaveLength(1);
		expect(pendingBefore[0].deliveryId).toBe('deliv-slow-1');
		expect(pendingBefore[0].sessionId).toBe('session-wh');
		expect(pendingBefore[0].subscriptionName).toBe('slow-sub');

		// Duplicate redelivery arriving while scoring is still in flight is recognized as duplicate
		const dup = makeFakeReqRes({
			url: '/cue/slow-hook',
			headers: {
				'x-maestro-cue-secret': 'a-very-long-webhook-secret-123456',
				'x-maestro-delivery': 'deliv-slow-1',
			},
			body: JSON.stringify({ action: 'opened', title: 'Slow PR' }),
		});
		await handleCueWebhookRequest(dup.req, dup.res);
		expect(dup.response().status).toBe(200);
		expect(dup.response().json).toEqual({ accepted: 0, duplicate: true });

		// settleWebhookAsyncScores waits for background scoring and deletes pending row on completion
		// Calling replayPendingWebhookScores while the original scorer is still in flight MUST NOT
		// invoke onDelivery a second time (pending row stays durable until original scorer settles).
		const replayedWhileInFlight = await replayPendingWebhookScores();
		expect(replayedWhileInFlight).toBe(0);
		expect(listWebhookPendingScores()).toHaveLength(1);

		let settled = false;
		const settlePromise = settleWebhookAsyncScores().then(() => {
			settled = true;
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(settled).toBe(false);

		finishSlowScore();
		await settlePromise;
		expect(settled).toBe(true);
		expect(listWebhookPendingScores()).toHaveLength(0);
	});

	it('retains cue_webhook_pending_scores on stop/drain (CueWebhookUnavailableError) and replays cleanly on next start', async () => {
		let failWithUnavailable!: () => void;
		const unregister1 = registerCueWebhook({
			id: 'session-wh:replay-sub',
			sessionId: 'session-wh',
			subscriptionName: 'replay-sub',
			path: 'replay-hook',
			secret: 'a-very-long-webhook-secret-999999',
			syncScoreBudgetMs: 25,
			onLog: () => {},
			onDelivery: async () => {
				await new Promise<void>((_resolve, reject) => {
					failWithUnavailable = () => reject(new CueWebhookUnavailableError('Cue is stopping'));
				});
			},
		});

		const { req, res, response } = makeFakeReqRes({
			url: '/cue/replay-hook',
			headers: {
				'x-maestro-cue-secret': 'a-very-long-webhook-secret-999999',
				'x-maestro-delivery': 'deliv-replay-1',
			},
			body: JSON.stringify({ hello: 'world' }),
		});

		await handleCueWebhookRequest(req, res);
		expect(response().status).toBe(202);
		expect(listWebhookPendingScores()).toHaveLength(1);

		// Simulate engine stopping mid-background-score
		failWithUnavailable();
		await settleWebhookAsyncScores();
		unregister1();

		// Pending score row MUST still be on disk for next startup replay
		expect(listWebhookPendingScores()).toHaveLength(1);

		// Next engine start re-registers the webhook and replays pending scores
		const replayedDeliveries: CueWebhookDelivery[] = [];
		const unregister2 = registerCueWebhook({
			id: 'session-wh:replay-sub',
			sessionId: 'session-wh',
			subscriptionName: 'replay-sub',
			path: 'replay-hook',
			secret: 'a-very-long-webhook-secret-999999',
			onLog: () => {},
			onDelivery: async (delivery) => {
				replayedDeliveries.push(delivery);
			},
		});

		const count = await replayPendingWebhookScores();
		await settleWebhookAsyncScores();
		unregister2();

		expect(count).toBe(1);
		expect(replayedDeliveries).toHaveLength(1);
		expect(replayedDeliveries[0].deliveryId).toBe('deliv-replay-1');
		expect(replayedDeliveries[0].body).toEqual({ hello: 'world' });
		expect(listWebhookPendingScores()).toHaveLength(0);
	});

	it('CueEngine.resumeApprovedEscalation applies +25 chain runs override and dispatches approved queue row', async () => {
		const runCalls: Array<{ subscriptionName: string; event: unknown }> = [];
		let engineRef: CueEngine | null = null;

		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			isDraining: () => engineRef?.isDraining() ?? false,
			onApprovedQueued: (info) => engineRef?.resumeApprovedEscalation(info),
		});

		const projectDir = path.join(tempDir, 'proj');
		fs.mkdirSync(path.join(projectDir, '.maestro'), { recursive: true });
		fs.writeFileSync(
			path.join(projectDir, '.maestro', 'cue.yaml'),
			`settings:
  max_concurrent: 2
  max_chain_runs: 1
subscriptions:
  - name: chain-worker
    event: agent.completed
    source_session: Builder
    prompt: "Continue chain"
`,
			'utf8'
		);

		engineRef = new CueEngine({
			getSessions: () => [
				{
					id: 'session-1',
					name: 'Builder',
					toolType: 'claude-code',
					cwd: projectDir,
					projectRoot: projectDir,
				},
			],
			onCueRun: async (req) => {
				runCalls.push({ subscriptionName: req.subscriptionName, event: req.event });
				return {
					runId: req.runId,
					sessionId: req.sessionId,
					sessionName: 'Builder',
					subscriptionName: req.subscriptionName,
					event: req.event,
					status: 'completed',
					stdout: 'ok',
					stderr: '',
					exitCode: 0,
					durationMs: 10,
					startedAt: new Date(clockMs).toISOString(),
					endedAt: new Date(clockMs + 10).toISOString(),
				};
			},
			onLog: () => {},
			escalationGate: gate,
		});

		await engineRef.start('user-toggle');
		try {
			const parked = await gate.parkEscalation(buildSampleParkInput({ projectRoot: projectDir }));
			const approved = await gate.approveEscalation({
				escalationId: parked.escalation.escalationId,
				correlationToken: parked.escalation.correlationToken,
				scope: 'once',
				actorSurface: 'desktop-ui',
				overrideValue: 25,
			});

			expect(approved.status).toBe('approved');
			// Wait for async onCueRun chain to settle
			await new Promise((r) => setTimeout(r, 40));

			// With max_chain_runs: 1 + granted overrideValue: 25, the self-chaining
			// subscription advances from depth 3 through depth 9 (7 runs total)
			// instead of being halted after 1 run.
			expect(runCalls.length).toBeGreaterThan(1);
			expect(runCalls[0].subscriptionName).toBe('chain-worker');
			const firstPayload = (runCalls[0].event as { payload: Record<string, unknown> }).payload;
			expect(firstPayload.policyReceiptId).toBe(approved.policyReceiptId);
		} finally {
			engineRef.stop();
		}
	});

	it('wires active CueEscalationGate through getCueEscalationGateAdapter for IPC/WS list, approve, and abort', async () => {
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
		});
		setActiveCueEscalationGate(gate);

		const adapter = getCueEscalationGateAdapter();
		const parked1 = await gate.parkEscalation(buildSampleParkInput());
		const parked2 = await gate.parkEscalation(buildSampleParkInput({ subscriptionName: 'sub-2' }));

		const listed = await adapter.listPending();
		expect(listed.map((e) => e.escalationId)).toEqual(
			expect.arrayContaining([parked1.escalation.escalationId, parked2.escalation.escalationId])
		);

		const approved = await adapter.approveEscalation({
			escalationId: parked1.escalation.escalationId,
			correlationToken: parked1.escalation.correlationToken,
			scope: 'once',
			actorSurface: 'cli-ws',
			overrideValue: 25,
		});
		expect(approved.status).toBe('approved');

		const aborted = await adapter.abortEscalation({
			escalationId: parked2.escalation.escalationId,
			correlationToken: parked2.escalation.correlationToken,
			actorSurface: 'web-desktop',
		});
		expect(aborted.status).toBe('aborted');
		expect(await adapter.listPending()).toEqual([]);
	});

	it('retains approving status when getLedgerWaiver throws after Phase 2 error instead of resetting to pending', async () => {
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
		});

		const parked = await gate.parkEscalation(buildSampleParkInput());
		const esc = parked.escalation;
		const expectedWaiverId = computeDeterministicEscalationWaiverId(
			esc.escalationId,
			esc.correlationToken
		);

		const putSpy = vi
			.spyOn(policyService, 'putWaiverLedgerOnly')
			.mockRejectedValueOnce(new Error('FINALIZE_IO_ERROR'));
		const getSpy = vi
			.spyOn(policyService, 'getLedgerWaiver')
			.mockRejectedValueOnce(new Error('LEDGER_UNREADABLE'));

		await expect(
			gate.approveEscalation({
				escalationId: esc.escalationId,
				correlationToken: esc.correlationToken,
				scope: 'once',
				actorSurface: 'desktop-ui',
				overrideValue: 25,
			})
		).rejects.toThrow('FINALIZE_IO_ERROR');

		putSpy.mockRestore();
		getSpy.mockRestore();

		// Status MUST remain 'approving' with pendingWaiverId intact when ledger status was unknown!
		const afterRow = getPendingEscalation(esc.escalationId);
		expect(afterRow?.status).toBe('approving');
		expect(afterRow?.pendingWaiverId).toBe(expectedWaiverId);
	});

	it('repairs missing escalation_approved audit idempotently during reconcileInFlight when putWaiverLedgerOnly succeeded but appendPolicyAudit failed', async () => {
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
		});

		const parked = await gate.parkEscalation(buildSampleParkInput());
		const esc = parked.escalation;

		const auditSpy = vi
			.spyOn(policyService, 'appendPolicyAudit')
			.mockRejectedValueOnce(new Error('AUDIT_APPEND_FAILED'));

		await expect(
			gate.approveEscalation({
				escalationId: esc.escalationId,
				correlationToken: esc.correlationToken,
				scope: 'once',
				actorSurface: 'desktop-ui',
				overrideValue: 25,
			})
		).rejects.toThrow('AUDIT_APPEND_FAILED');
		auditSpy.mockRestore();

		// Row stayed 'approving' because waiver committed; no escalation_approved audit exists yet.
		expect(getPendingEscalation(esc.escalationId)?.status).toBe('approving');
		const beforeAudits = await policyService.listAudit({ kind: 'escalation_approved' });
		expect(beforeAudits.events.filter((e) => e.escalationId === esc.escalationId)).toHaveLength(0);

		// reconcileInFlight repairs the missing audit AND completes Phase 3 idempotently.
		const appliedOverrides: unknown[] = [];
		const recoveredGate = new CueEscalationGate({
			policyService,
			now: () => clockMs + 1_000,
			onApplyRuntimeOverride: (info) => appliedOverrides.push(info),
		});

		const summary = await recoveredGate.reconcileInFlight();
		expect(summary).toEqual({ completed: 1, reverted: 0, expired: 0 });
		expect(getPendingEscalation(esc.escalationId)?.status).toBe('approved');

		const afterAudits = await policyService.listAudit({ kind: 'escalation_approved' });
		const matching = afterAudits.events.filter((e) => e.escalationId === esc.escalationId);
		expect(matching).toHaveLength(1);
		expect(matching[0].details.repairedOnReconcile).toBe(true);

		// Stored runtime override MUST be re-applied before restored queue dispatch!
		expect(appliedOverrides).toHaveLength(1);
		expect(appliedOverrides[0]).toMatchObject({
			escalationId: esc.escalationId,
			guardKind: 'max_chain_runs',
			chainRootId: 'root-1',
			overrideValue: 25,
			applyOverrideOnly: true,
		});

		// Second reconcile pass MUST NOT duplicate audit or double-apply the runtime override.
		await recoveredGate.reconcileInFlight();
		expect(appliedOverrides).toHaveLength(1);
		const finalAudits = await policyService.listAudit({ kind: 'escalation_approved' });
		expect(finalAudits.events.filter((e) => e.escalationId === esc.escalationId)).toHaveLength(1);
	});

	it('re-applies stored policyOverrideValue runtime effect for already-approved queued runs during startup recovery', async () => {
		const liveGate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
		});

		const parked = await liveGate.parkEscalation(buildSampleParkInput());
		const esc = parked.escalation;
		const approved = await liveGate.approveEscalation({
			escalationId: esc.escalationId,
			correlationToken: esc.correlationToken,
			scope: 'once',
			actorSurface: 'desktop-ui',
			overrideValue: 40,
		});
		expect(approved.status).toBe('approved');
		expect(getQueuedEvents('session-1')).toHaveLength(1);

		// Simulate restart before the queued row was dispatched.
		const recoveredOverrides: unknown[] = [];
		const restartedGate = new CueEscalationGate({
			policyService,
			now: () => clockMs + 2_000,
			onApprovedQueued: (info) => recoveredOverrides.push(info),
		});
		const summary = await restartedGate.reconcileInFlight();
		expect(summary).toEqual({ completed: 0, reverted: 0, expired: 0 });
		expect(recoveredOverrides).toHaveLength(1);
		expect(recoveredOverrides[0]).toMatchObject({
			escalationId: esc.escalationId,
			guardKind: 'max_chain_runs',
			chainRootId: 'root-1',
			overrideValue: 40,
			applyOverrideOnly: true,
		});
	});

	it('folds repeat rate-limit and circuit-breaker heartbeat hits into the pending escalation (issue #2381)', async () => {
		const opened: string[] = [];
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			onEscalationOpened: (summary) => opened.push(summary.escalationId),
		});
		const heartbeatHit = (guardKind: 'rate_limit' | 'circuit_breaker') =>
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind,
				event: createCueEvent('time.heartbeat', 'chain-worker', { interval_minutes: 1 }),
				dispatchContext: { prompt: 'heartbeat', guardKind },
			});

		for (const guardKind of ['rate_limit', 'circuit_breaker'] as const) {
			const first = await gate.parkEscalation(heartbeatHit(guardKind));
			clockMs += 60_000;
			const second = await gate.parkEscalation(heartbeatHit(guardKind));
			expect(second.escalation.escalationId).toBe(first.escalation.escalationId);
		}
		expect(opened).toHaveLength(2);
		expect(await gate.listPending()).toHaveLength(2);
	});

	it('finds a granted duration waiver for the cost-cap policy and ignores revoked or once waivers (issue #2381)', async () => {
		const gate = new CueEscalationGate({ policyService, now: () => clockMs });
		const lookup = {
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			sessionId: 'session-1',
			subscriptionName: 'heartbeat',
			projectRoot: tempDir,
		};
		expect(await gate.findGuardWaiver(lookup)).toBeNull();

		await policyService.grantWaiver({
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			scope: 'once',
			actorSurface: 'cli-ws',
		});
		expect(await gate.findGuardWaiver(lookup)).toBeNull();

		const waiver = await policyService.grantWaiver({
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			scope: 'duration',
			durationMs: 12 * 60 * 60_000,
			actorSurface: 'cli-ws',
		});
		const found = await gate.findGuardWaiver(lookup);
		expect(found).toEqual({ waiverId: waiver.waiverId, expiresAt: waiver.expiresAt });
		expect(gate.isGuardBypassActive({ waiverId: waiver.waiverId })).toBe(true);

		await policyService.revokeWaiver(waiver.waiverId, { actorSurface: 'cli-ws', reason: 'done' });
		expect(await gate.findGuardWaiver(lookup)).toBeNull();
		expect(gate.isGuardBypassActive({ waiverId: waiver.waiverId })).toBe(false);
	});

	it('finds a duration waiver pinned to the saved subscription hash, and drops it once the subscription changes (issue #2381)', async () => {
		const gate = new CueEscalationGate({ policyService, now: () => clockMs });
		const writeYaml = (prompt: string) => {
			fs.mkdirSync(path.join(tempDir, '.maestro'), { recursive: true });
			fs.writeFileSync(
				path.join(tempDir, '.maestro', 'cue.yaml'),
				[
					'subscriptions:',
					'  - name: heartbeat',
					'    event: time.heartbeat',
					'    interval_minutes: 5',
					`    prompt: ${prompt}`,
					'',
				].join('\n')
			);
		};
		writeYaml('check the build');
		const savedSub = {
			name: 'heartbeat',
			event: 'time.heartbeat',
			interval_minutes: 5,
			prompt: 'check the build',
		} as const;
		const waiver = await policyService.grantWaiver({
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			scope: 'duration',
			durationMs: 12 * 60 * 60_000,
			projectRoot: tempDir,
			subscriptionName: 'heartbeat',
			subscriptionHash: policyService.computeSubscriptionHash(savedSub, { projectRoot: tempDir }),
			actorSurface: 'cli-ws',
		});
		const lookup = {
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			sessionId: 'session-1',
			subscriptionName: 'heartbeat',
			projectRoot: tempDir,
		};
		expect(await gate.findGuardWaiver(lookup)).toEqual({
			waiverId: waiver.waiverId,
			expiresAt: waiver.expiresAt,
		});

		writeYaml('check the build and deploy');
		expect(await gate.findGuardWaiver(lookup)).toBeNull();
	});

	it('finds a duration waiver even when a newer untimed project waiver also matches (issue #2381)', async () => {
		const gate = new CueEscalationGate({ policyService, now: () => clockMs });
		const timed = await policyService.grantWaiver({
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			scope: 'duration',
			durationMs: 12 * 60 * 60_000,
			actorSurface: 'cli-ws',
		});
		clockMs += 1_000;
		const untimed = await policyService.grantWaiver({
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			scope: 'project',
			projectRoot: tempDir,
			actorSurface: 'cli-ws',
		});
		expect(untimed.expiresAt).toBeNull();
		expect(
			await gate.findGuardWaiver({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				sessionId: 'session-1',
				subscriptionName: 'heartbeat',
				projectRoot: tempDir,
			})
		).toEqual({ waiverId: timed.waiverId, expiresAt: timed.expiresAt });
	});

	it('passes remaining waiver lifetime during crash recovery and skips expired or revoked waivers', async () => {
		const liveGate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
		});

		const rateInput = buildSampleParkInput({
			policyId: 'cue.risk.cost-or-rate-cap-bypass',
			tier: 2,
			guardKind: 'rate_limit',
			subscriptionName: 'rate-sub',
			dispatchContext: {
				prompt: 'Run rate-limited job',
				guardKind: 'rate_limit',
			},
		});

		// 1. Active duration waiver approved for 10 minutes; restart after 4 minutes -> 6 minutes left.
		const parkedPartial = await liveGate.parkEscalation(rateInput);
		const approvedPartial = await liveGate.approveEscalation({
			escalationId: parkedPartial.escalation.escalationId,
			correlationToken: parkedPartial.escalation.correlationToken,
			scope: 'duration',
			durationMs: 10 * 60_000,
			actorSurface: 'desktop-ui',
			overrideValue: 20,
		});
		expect(approvedPartial.waiverId).toBeTruthy();

		// 2. Duration waiver that will be revoked before restart.
		const parkedRevoked = await liveGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'cost_cap',
				subscriptionName: 'revoked-sub',
				dispatchContext: {
					prompt: 'Run cost-capped job',
					guardKind: 'cost_cap',
				},
			})
		);
		const approvedRevoked = await liveGate.approveEscalation({
			escalationId: parkedRevoked.escalation.escalationId,
			correlationToken: parkedRevoked.escalation.correlationToken,
			scope: 'duration',
			durationMs: 10 * 60_000,
			actorSurface: 'desktop-ui',
			overrideValue: 5,
		});
		await policyService.revokeWaiver(approvedRevoked.waiverId!, {
			actorSurface: 'desktop-ui',
			reason: 'Operator revoked before restart',
		});

		// 3. In-flight 'approving' crash whose duration waiver already expired while offline.
		const parkedApprovingExpired = await liveGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'approving-expired-sub',
				dispatchContext: {
					prompt: 'Run expired approving job',
					guardKind: 'rate_limit',
				},
			})
		);
		const crashingGate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			beforePhase3Commit: () => {
				throw new Error('CRASH_BEFORE_PHASE_3');
			},
		});
		await expect(
			crashingGate.approveEscalation({
				escalationId: parkedApprovingExpired.escalation.escalationId,
				correlationToken: parkedApprovingExpired.escalation.correlationToken,
				scope: 'duration',
				durationMs: 2 * 60_000,
				actorSurface: 'desktop-ui',
				overrideValue: 15,
			})
		).rejects.toThrow('CRASH_BEFORE_PHASE_3');

		// Restart at +4 minutes:
		// - #1 (10m TTL) has 6m remaining -> MUST apply with durationMs === 6 * 60_000
		// - #2 (revoked) -> MUST NOT apply
		// - #3 (2m TTL, stuck in 'approving') expired -> completes Phase 3 but MUST NOT apply override
		const recoveredAt4m: Array<Record<string, unknown>> = [];
		const restartedAt4m = new CueEscalationGate({
			policyService,
			now: () => clockMs + 4 * 60_000,
			onApplyRuntimeOverride: (info) =>
				recoveredAt4m.push(info as unknown as Record<string, unknown>),
		});
		const summaryAt4m = await restartedAt4m.reconcileInFlight();
		expect(summaryAt4m.completed).toBe(1);
		expect(recoveredAt4m).toHaveLength(1);
		expect(recoveredAt4m[0]).toMatchObject({
			escalationId: parkedPartial.escalation.escalationId,
			guardKind: 'rate_limit',
			overrideValue: 20,
			durationMs: 6 * 60_000,
			applyOverrideOnly: true,
		});

		// Restart at +12 minutes (after #1's 10m TTL has expired) -> NO overrides re-applied!
		const recoveredAt12m: Array<Record<string, unknown>> = [];
		const restartedAt12m = new CueEscalationGate({
			policyService,
			now: () => clockMs + 12 * 60_000,
			onApplyRuntimeOverride: (info) =>
				recoveredAt12m.push(info as unknown as Record<string, unknown>),
		});
		await restartedAt12m.reconcileInFlight();
		expect(recoveredAt12m).toHaveLength(0);
	});

	it('checks waiver expiry after async ledger awaits, isolates per-row lookup failures, and strips inactive guard bypasses while preserving queued runs', async () => {
		const liveGate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
		});

		// Row A: will fail ledger lookup during recovery (must not abort row B)
		const parkedA = await liveGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'sub-a',
				dispatchContext: { prompt: 'Run A', guardKind: 'rate_limit' },
			})
		);
		const approvedA = await liveGate.approveEscalation({
			escalationId: parkedA.escalation.escalationId,
			correlationToken: parkedA.escalation.correlationToken,
			scope: 'duration',
			durationMs: 10 * 60_000,
			actorSurface: 'desktop-ui',
			overrideValue: 5,
		});

		// Row B: active waiver that should still recover even when Row A's lookup throws
		const parkedB = await liveGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'sub-b',
				dispatchContext: { prompt: 'Run B', guardKind: 'rate_limit' },
			})
		);
		await liveGate.approveEscalation({
			escalationId: parkedB.escalation.escalationId,
			correlationToken: parkedB.escalation.correlationToken,
			scope: 'duration',
			durationMs: 10 * 60_000,
			actorSurface: 'desktop-ui',
			overrideValue: 7,
		});

		// Row C: waiver revoked before restart -> queue row preserved, approvedGuardKind stripped, isGuardBypassActive === false
		const parkedC = await liveGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'sub-c',
				dispatchContext: { prompt: 'Run C', guardKind: 'rate_limit' },
			})
		);
		const approvedC = await liveGate.approveEscalation({
			escalationId: parkedC.escalation.escalationId,
			correlationToken: parkedC.escalation.correlationToken,
			scope: 'duration',
			durationMs: 10 * 60_000,
			actorSurface: 'desktop-ui',
			overrideValue: 9,
		});
		await policyService.revokeWaiver(approvedC.waiverId!, {
			actorSurface: 'desktop-ui',
			reason: 'Revoked before restart',
		});

		// Row D: expires *during* ledger lookup await (10ms left at start, clock advances 50ms during await)
		const parkedD = await liveGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'sub-d',
				dispatchContext: { prompt: 'Run D', guardKind: 'rate_limit' },
			})
		);
		const approvedD = await liveGate.approveEscalation({
			escalationId: parkedD.escalation.escalationId,
			correlationToken: parkedD.escalation.correlationToken,
			scope: 'duration',
			durationMs: 10,
			actorSurface: 'desktop-ui',
			overrideValue: 3,
		});

		let recoveryClock = clockMs;
		const origGetLedgerWaiver = policyService.getLedgerWaiver.bind(policyService);
		const getWaiverSpy = vi
			.spyOn(policyService, 'getLedgerWaiver')
			.mockImplementation(async (waiverId: string) => {
				if (waiverId === approvedA.waiverId) {
					throw new Error('simulated transient ledger read error');
				}
				const record = await origGetLedgerWaiver(waiverId);
				if (waiverId === approvedD.waiverId) {
					// Advance clock past Row D's 10ms expiry while the await was in flight
					recoveryClock += 50;
				}
				return record;
			});

		const recovered: Array<Record<string, unknown>> = [];
		const recoveredGate = new CueEscalationGate({
			policyService,
			now: () => recoveryClock,
			onApplyRuntimeOverride: (info) => recovered.push(info as unknown as Record<string, unknown>),
		});

		try {
			await recoveredGate.reconcileInFlight();
		} finally {
			getWaiverSpy.mockRestore();
		}

		// Row B recovered despite Row A throwing; Row C (revoked) and Row D (expired mid-await) did NOT grant overrides
		expect(recovered).toHaveLength(1);
		expect(recovered[0]).toMatchObject({
			escalationId: parkedB.escalation.escalationId,
			overrideValue: 7,
			expiresAt: clockMs + 10 * 60_000,
		});

		// Row C's queue entry and committed approval metadata are preserved, while its stale guard bypass is stripped
		const db = getCueDbHandle()!;
		const rowC = db
			.prepare(`SELECT event_json FROM cue_event_queue WHERE id = ?`)
			.get(`esc-q-${parkedC.escalation.escalationId}`) as { event_json: string } | undefined;
		expect(rowC).toBeDefined();
		const eventC = JSON.parse(rowC!.event_json) as { payload: Record<string, unknown> };
		expect(eventC.payload.escalationApproved).toBe(true);
		expect(eventC.payload.approvedEscalationId).toBe(parkedC.escalation.escalationId);
		expect(eventC.payload.approvedGuardKind).toBeUndefined();
		expect(
			recoveredGate.isGuardBypassActive({
				escalationId: parkedC.escalation.escalationId,
				waiverId: approvedC.waiverId,
			})
		).toBe(false);

		// Row D's expired bypass is also stripped and inactive
		const rowD = db
			.prepare(`SELECT event_json FROM cue_event_queue WHERE id = ?`)
			.get(`esc-q-${parkedD.escalation.escalationId}`) as { event_json: string } | undefined;
		expect(rowD).toBeDefined();
		const eventD = JSON.parse(rowD!.event_json) as { payload: Record<string, unknown> };
		expect(eventD.payload.escalationApproved).toBe(true);
		expect(eventD.payload.approvedGuardKind).toBeUndefined();

		// Row A stayed eligible for recovery: a second reconcile now succeeds for Row A
		await recoveredGate.reconcileInFlight();
		expect(recovered).toHaveLength(2);
		expect(recovered[1]).toMatchObject({
			escalationId: parkedA.escalation.escalationId,
			overrideValue: 5,
		});
	});

	it('fails closed in isGuardBypassActive when DB is null, mirror row is missing, query throws, or waiver is revoked/expired', async () => {
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
		});

		// (a) getDb() === null returns false
		const nullDbGate = new CueEscalationGate({
			policyService,
			getDb: () => null,
			now: () => clockMs,
		});
		expect(nullDbGate.isGuardBypassActive({ waiverId: 'waiver-missing-db' })).toBe(false);

		// (b) Missing mirror row in cue_policy_waivers returns false
		expect(gate.isGuardBypassActive({ waiverId: 'waiver-does-not-exist' })).toBe(false);

		// (c) DB query throwing returns false AND calls captureException
		const dbError = new Error('SQLITE_CORRUPT: simulated query failure');
		const throwingDb = {
			prepare: () => {
				throw dbError;
			},
		} as unknown as NonNullable<ReturnType<typeof getCueDbHandle>>;
		const throwingGate = new CueEscalationGate({
			policyService,
			getDb: () => throwingDb,
			now: () => clockMs,
		});
		vi.mocked(captureException).mockClear();
		expect(
			throwingGate.isGuardBypassActive({
				escalationId: 'esc-throw',
				waiverId: 'waiver-throw',
			})
		).toBe(false);
		expect(captureException).toHaveBeenCalledTimes(1);
		expect(captureException).toHaveBeenCalledWith(
			dbError,
			expect.objectContaining({
				operation: 'cue.escalation.isGuardBypassActive',
				extra: expect.objectContaining({
					escalationId: 'esc-throw',
					waiverId: 'waiver-throw',
				}),
			})
		);

		// Seed active, expiring, and revoked waivers via real approval + revocation
		const parkedActive = await gate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'active-sub',
				dispatchContext: { prompt: 'Active run', guardKind: 'rate_limit' },
			})
		);
		const approvedActive = await gate.approveEscalation({
			escalationId: parkedActive.escalation.escalationId,
			correlationToken: parkedActive.escalation.correlationToken,
			scope: 'duration',
			durationMs: 5 * 60_000,
			actorSurface: 'desktop-ui',
			overrideValue: 10,
		});

		// (e) Active, unrevoked, unexpired mirror row returns true
		expect(
			gate.isGuardBypassActive({
				escalationId: parkedActive.escalation.escalationId,
				waiverId: approvedActive.waiverId,
			})
		).toBe(true);

		// (d1) Expired mirror row returns false (without passing approvedWaiverExpiresAt so mirror check decides)
		clockMs += 5 * 60_000;
		expect(
			gate.isGuardBypassActive({
				escalationId: parkedActive.escalation.escalationId,
				waiverId: approvedActive.waiverId,
			})
		).toBe(false);

		// (d2) Revoked mirror row returns false
		clockMs -= 4 * 60_000; // back inside expiry window
		await policyService.revokeWaiver(approvedActive.waiverId!, {
			actorSurface: 'desktop-ui',
			reason: 'Revoked for guard bypass check',
		});
		expect(
			gate.isGuardBypassActive({
				escalationId: parkedActive.escalation.escalationId,
				waiverId: approvedActive.waiverId,
			})
		).toBe(false);
	});

	it('does not reinstate a waiver revoked during reconcileInFlight audit repair await or around Phase 3 commit', async () => {
		// Case 1: revokeWaiver lands during hasApprovalAudit await (between initial ledger read and Phase 3)
		const crashingGate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			beforePhase3Commit: () => {
				throw new Error('CRASH_BEFORE_PHASE_3');
			},
		});

		const parked1 = await crashingGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'race-audit-sub',
				dispatchContext: { prompt: 'Run raced during audit', guardKind: 'rate_limit' },
			})
		);
		const esc1 = parked1.escalation;
		const waiverId1 = computeDeterministicEscalationWaiverId(
			esc1.escalationId,
			esc1.correlationToken
		);

		await expect(
			crashingGate.approveEscalation({
				escalationId: esc1.escalationId,
				correlationToken: esc1.correlationToken,
				scope: 'duration',
				durationMs: 10 * 60_000,
				actorSurface: 'desktop-ui',
				overrideValue: 15,
			})
		).rejects.toThrow('CRASH_BEFORE_PHASE_3');
		expect(getPendingEscalation(esc1.escalationId)?.status).toBe('approving');

		const origListAudit = policyService.listAudit.bind(policyService);
		let revokedDuringAudit = false;
		const listAuditSpy = vi.spyOn(policyService, 'listAudit').mockImplementation(async (opts) => {
			if (!revokedDuringAudit) {
				revokedDuringAudit = true;
				await policyService.revokeWaiver(waiverId1, {
					actorSurface: 'desktop-ui',
					reason: 'Revoked concurrently during startup recovery audit check',
				});
			}
			return origListAudit(opts);
		});

		const recoveredOverrides1: unknown[] = [];
		const recoveryGate1 = new CueEscalationGate({
			policyService,
			now: () => clockMs + 1_000,
			onApplyRuntimeOverride: (info) => recoveredOverrides1.push(info),
		});

		try {
			const summary1 = await recoveryGate1.reconcileInFlight();
			expect(summary1.completed).toBe(1);
		} finally {
			listAuditSpy.mockRestore();
		}

		// Mirror row in cue.db MUST remain revoked, runtime override MUST NOT apply, bypass MUST be false
		const mirror1 = getCuePolicyWaiverRow(waiverId1);
		expect(mirror1).toBeDefined();
		expect(mirror1?.revokedAt).toEqual(expect.any(Number));
		const db = getCueDbHandle()!;
		const rawMirror1 = db
			.prepare(`SELECT revoked_at FROM cue_policy_waivers WHERE waiver_id = ?`)
			.get(waiverId1) as { revoked_at: number | null } | undefined;
		expect(rawMirror1).toBeDefined();
		expect(rawMirror1?.revoked_at).toEqual(expect.any(Number));
		expect(recoveredOverrides1).toHaveLength(0);
		expect(
			recoveryGate1.isGuardBypassActive({
				escalationId: esc1.escalationId,
				waiverId: waiverId1,
			})
		).toBe(false);
		const queued1 = db
			.prepare(`SELECT event_json FROM cue_event_queue WHERE id = ?`)
			.get(escalationQueueRowId(esc1.escalationId)) as { event_json: string } | undefined;
		expect(queued1).toBeDefined();
		expect(JSON.parse(queued1!.event_json).payload.approvedGuardKind).toBeUndefined();

		// Case 2: revokeWaiver lands concurrently right between pre-commit read and post-commit check
		const parked2 = await crashingGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'cost_cap',
				subscriptionName: 'race-postcommit-sub',
				dispatchContext: { prompt: 'Run raced around Phase 3', guardKind: 'cost_cap' },
			})
		);
		const esc2 = parked2.escalation;
		const waiverId2 = computeDeterministicEscalationWaiverId(
			esc2.escalationId,
			esc2.correlationToken
		);

		await expect(
			crashingGate.approveEscalation({
				escalationId: esc2.escalationId,
				correlationToken: esc2.correlationToken,
				scope: 'duration',
				durationMs: 10 * 60_000,
				actorSurface: 'desktop-ui',
				overrideValue: 20,
			})
		).rejects.toThrow('CRASH_BEFORE_PHASE_3');

		const origGetLedgerWaiver = policyService.getLedgerWaiver.bind(policyService);
		let getLedgerCallsForEsc2 = 0;
		const getWaiverSpy = vi
			.spyOn(policyService, 'getLedgerWaiver')
			.mockImplementation(async (waiverId: string) => {
				if (waiverId === waiverId2) {
					getLedgerCallsForEsc2 += 1;
					// Call 1 = initial read, Call 2 = pre-commit read, Call 3 = post-commit read.
					// Simulate revocation committing in the ledger right after Phase 3 commit!
					if (getLedgerCallsForEsc2 === 3) {
						await policyService.revokeWaiver(waiverId2, {
							actorSurface: 'desktop-ui',
							reason: 'Revoked concurrently around Phase 3 commit',
						});
					}
				}
				return origGetLedgerWaiver(waiverId);
			});

		const recoveredOverrides2: unknown[] = [];
		const recoveryGate2 = new CueEscalationGate({
			policyService,
			now: () => clockMs + 2_000,
			onApplyRuntimeOverride: (info) => recoveredOverrides2.push(info),
		});

		try {
			const summary2 = await recoveryGate2.reconcileInFlight();
			expect(summary2.completed).toBe(1);
		} finally {
			getWaiverSpy.mockRestore();
		}

		// Revocation synced into cue.db, runtime override NOT applied, guard bypass stripped & inactive
		const mirror2 = getCuePolicyWaiverRow(waiverId2);
		expect(mirror2).toBeDefined();
		expect(mirror2?.revokedAt).toEqual(expect.any(Number));
		const rawMirror2 = db
			.prepare(`SELECT revoked_at FROM cue_policy_waivers WHERE waiver_id = ?`)
			.get(waiverId2) as { revoked_at: number | null } | undefined;
		expect(rawMirror2).toBeDefined();
		expect(rawMirror2?.revoked_at).toEqual(expect.any(Number));
		expect(recoveredOverrides2).toHaveLength(0);
		expect(
			recoveryGate2.isGuardBypassActive({
				escalationId: esc2.escalationId,
				waiverId: waiverId2,
			})
		).toBe(false);
		const queued2 = db
			.prepare(`SELECT event_json FROM cue_event_queue WHERE id = ?`)
			.get(escalationQueueRowId(esc2.escalationId)) as { event_json: string } | undefined;
		expect(queued2).toBeDefined();
		expect(JSON.parse(queued2!.event_json).payload.approvedGuardKind).toBeUndefined();

		// Case 3: commitPhase3Transaction itself preserves an already-revoked cue_policy_waivers
		// mirror row even if the pre-commit ledger snapshot passed to Phase 3 was stale/unrevoked.
		const parked3 = await crashingGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'race-mirror-preserve-sub',
				dispatchContext: { prompt: 'Run with already-revoked mirror', guardKind: 'rate_limit' },
			})
		);
		const esc3 = parked3.escalation;
		const waiverId3 = computeDeterministicEscalationWaiverId(
			esc3.escalationId,
			esc3.correlationToken
		);
		await expect(
			crashingGate.approveEscalation({
				escalationId: esc3.escalationId,
				correlationToken: esc3.correlationToken,
				scope: 'duration',
				durationMs: 10 * 60_000,
				actorSurface: 'desktop-ui',
				overrideValue: 12,
			})
		).rejects.toThrow('CRASH_BEFORE_PHASE_3');

		const staleSnapshot3 = await policyService.getLedgerWaiver(waiverId3);
		expect(staleSnapshot3?.revokedAt).toBeNull();
		// Revoke waiver (which writes revoked_at into both ledger and cue_policy_waivers mirror)
		await policyService.revokeWaiver(waiverId3, {
			actorSurface: 'desktop-ui',
			reason: 'Revoked before Phase 3 TX ran',
		});

		// Force initial & pre-commit reads to return the stale unrevoked snapshot so Phase 3 TX
		// itself must preserve the existing mirror revocation atomically.
		let callsForEsc3 = 0;
		const staleSpy = vi
			.spyOn(policyService, 'getLedgerWaiver')
			.mockImplementation(async (waiverId: string) => {
				if (waiverId === waiverId3) {
					callsForEsc3 += 1;
					if (callsForEsc3 <= 2) return staleSnapshot3;
				}
				return origGetLedgerWaiver(waiverId);
			});

		const recoveredOverrides3: unknown[] = [];
		const recoveryGate3 = new CueEscalationGate({
			policyService,
			now: () => clockMs + 3_000,
			onApplyRuntimeOverride: (info) => recoveredOverrides3.push(info),
		});

		try {
			const summary3 = await recoveryGate3.reconcileInFlight();
			expect(summary3.completed).toBe(1);
		} finally {
			staleSpy.mockRestore();
		}

		const mirror3 = getCuePolicyWaiverRow(waiverId3);
		expect(mirror3).toBeDefined();
		expect(mirror3?.revokedAt).toEqual(expect.any(Number));
		const rawMirror3 = db
			.prepare(`SELECT revoked_at FROM cue_policy_waivers WHERE waiver_id = ?`)
			.get(waiverId3) as { revoked_at: number | null } | undefined;
		expect(rawMirror3).toBeDefined();
		expect(rawMirror3?.revoked_at).toEqual(expect.any(Number));
		expect(recoveredOverrides3).toHaveLength(0);
		expect(
			recoveryGate3.isGuardBypassActive({
				escalationId: esc3.escalationId,
				waiverId: waiverId3,
			})
		).toBe(false);
		const queued3 = db
			.prepare(`SELECT event_json FROM cue_event_queue WHERE id = ?`)
			.get(escalationQueueRowId(esc3.escalationId)) as { event_json: string } | undefined;
		expect(queued3).toBeDefined();
		expect(JSON.parse(queued3!.event_json).payload.approvedGuardKind).toBeUndefined();
	});

	it('binds cross-session fan-out waiver to policy owner session A while queueing execution for target session B so resumed run succeeds', async () => {
		const projectA = path.join(tempDir, 'project-a');
		const projectB = path.join(tempDir, 'project-b');
		fs.mkdirSync(path.join(projectA, '.maestro'), { recursive: true });
		fs.mkdirSync(path.join(projectB, '.maestro'), { recursive: true });
		fs.writeFileSync(
			path.join(projectA, '.maestro', 'cue.yaml'),
			`settings:
  max_concurrent: 2
subscriptions:
  - name: fanout-full-access
    event: webhook.received
    permission_mode: full
    prompt: "Execute fan-out task on B"
`,
			'utf8'
		);

		const approvedCallbacks: Array<{
			sessionId: string;
			sourceSessionId?: string;
			queueRowId: string;
		}> = [];
		const gate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			onApprovedQueued: (info) => {
				approvedCallbacks.push({
					sessionId: info.sessionId,
					sourceSessionId: info.sourceSessionId,
					queueRowId: info.queueRowId,
				});
			},
		});
		setDesktopCuePolicyService(policyService);
		setActiveCueEscalationGate(gate);

		const externalEvent = createCueEvent('webhook.received', 'fanout-full-access', {
			body: { action: 'opened' },
		});

		// 1. Agent A's subscription fans out to Agent B with permission_mode: 'full' on an external trigger
		const initialDecision = await resolveCueSpawnPermissionMode({
			runId: 'run-fanout-1',
			session: {
				id: 'agent-B',
				name: 'WorkerB',
				toolType: 'claude-code',
				projectRoot: projectB,
			},
			subscription: {
				name: 'fanout-full-access',
				event: 'webhook.received',
				enabled: true,
				permission_mode: 'full',
				prompt: 'Execute fan-out task on B',
			},
			event: externalEvent,
			promptPath: 'Execute fan-out task on B',
			toolType: 'claude-code',
			projectRoot: projectB,
			templateContext: {} as never,
			timeoutMs: 60_000,
			permissionMode: 'full',
			policySessionId: 'agent-A',
			policyProjectRoot: projectA,
			policyService,
		});

		expect(initialDecision.ok).toBe(false);

		const pending = await gate.listPending();
		expect(pending).toHaveLength(1);
		expect(pending[0].policyId).toBe('cue.critical.unattended-full-access');
		expect(pending[0].sessionId).toBe('agent-B');
		expect(pending[0].subscriptionName).toBe('fanout-full-access');

		// 2. Approve escalation: waiver MUST bind to owner A, queue row MUST target executor B
		const approved = await gate.approveEscalation({
			escalationId: pending[0].escalationId,
			correlationToken: pending[0].correlationToken,
			scope: 'once',
			actorSurface: 'desktop-ui',
		});

		expect(approved.ok).toBe(true);
		expect(approved.waiverId).toBeTruthy();

		const ledgerWaiver = await policyService.getLedgerWaiver(approved.waiverId!);
		expect(ledgerWaiver?.sessionId).toBe('agent-A');
		expect(ledgerWaiver?.projectRoot).toBe(projectA);

		expect(getQueuedEvents('agent-A')).toHaveLength(0);
		expect(getQueuedEvents('agent-B')).toHaveLength(1);
		expect(approvedCallbacks).toEqual([
			{
				sessionId: 'agent-B',
				sourceSessionId: 'agent-A',
				queueRowId: escalationQueueRowId(pending[0].escalationId),
			},
		]);

		// 3. Restore queued row through CueQueuePersistence and verify dispatchPolicy survived
		const persistence = createCueQueuePersistence({
			onLog: () => {},
			getSessionTimeoutMs: () => 30 * 60_000,
			knownSessionIds: () => new Set(['agent-A', 'agent-B']),
			now: () => clockMs + 1_000,
		});
		const restored = persistence.restoreAll(
			new Set([escalationQueueRowId(pending[0].escalationId)])
		);
		expect(restored).not.toBeNull();
		const restoredForB = restored!.get('agent-B') ?? [];
		expect(restoredForB).toHaveLength(1);
		expect(restoredForB[0].dispatchPolicy).toMatchObject({
			sourceSessionId: 'agent-A',
			sourceProjectRoot: projectA,
			permissionMode: 'full',
		});

		// 4. Resumed run executes on Agent B using restored dispatchPolicy (policySessionId = A) and SUCCEEDS
		const resumedDecision = await resolveCueSpawnPermissionMode({
			runId: 'run-fanout-2',
			session: {
				id: 'agent-B',
				name: 'WorkerB',
				toolType: 'claude-code',
				projectRoot: projectB,
			},
			subscription: {
				name: restoredForB[0].subscriptionName,
				event: restoredForB[0].event.type,
				enabled: true,
				permission_mode: restoredForB[0].dispatchPolicy?.permissionMode,
				prompt: restoredForB[0].prompt,
			},
			event: restoredForB[0].event,
			promptPath: restoredForB[0].prompt,
			toolType: 'claude-code',
			projectRoot: projectB,
			templateContext: {} as never,
			timeoutMs: 60_000,
			permissionMode: restoredForB[0].dispatchPolicy?.permissionMode,
			policySessionId: restoredForB[0].dispatchPolicy?.sourceSessionId,
			policyProjectRoot: restoredForB[0].dispatchPolicy?.sourceProjectRoot,
			policyService,
		});

		expect(resumedDecision).toEqual({
			ok: true,
			mode: 'full',
			policyReceiptId: approved.policyReceiptId,
		});

		// No second escalation was parked
		expect(await gate.listPending()).toEqual([]);
	});

	it('does not fall back to storedWaiver when post-Phase 2 getLedgerWaiver throws or returns null', async () => {
		const captureMock = vi.mocked(captureException);
		captureMock.mockClear();

		// Case 1: post-Phase 2 getLedgerWaiver throws (e.g. after concurrent revocation wrote ledger)
		const approvedCallbacks1: Array<Record<string, unknown>> = [];
		const gate1 = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			onApprovedQueued: (info) =>
				approvedCallbacks1.push(info as unknown as Record<string, unknown>),
		});

		const parked1 = await gate1.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'post-phase2-throw-sub',
				dispatchContext: { prompt: 'Run throwing post-Phase 2', guardKind: 'rate_limit' },
			})
		);
		const esc1 = parked1.escalation;
		const waiverId1 = computeDeterministicEscalationWaiverId(
			esc1.escalationId,
			esc1.correlationToken
		);

		const origGetLedgerWaiver = policyService.getLedgerWaiver.bind(policyService);
		const throwSpy = vi
			.spyOn(policyService, 'getLedgerWaiver')
			.mockImplementation(async (waiverId: string) => {
				if (waiverId === waiverId1) {
					throw new Error('LEDGER_READ_TRANSIENT_FAILURE');
				}
				return origGetLedgerWaiver(waiverId);
			});

		try {
			await expect(
				gate1.approveEscalation({
					escalationId: esc1.escalationId,
					correlationToken: esc1.correlationToken,
					scope: 'duration',
					durationMs: 10 * 60_000,
					actorSurface: 'desktop-ui',
					overrideValue: 25,
				})
			).rejects.toThrow('LEDGER_READ_TRANSIENT_FAILURE');
		} finally {
			throwSpy.mockRestore();
		}

		expect(captureMock).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'LEDGER_READ_TRANSIENT_FAILURE' }),
			expect.objectContaining({
				operation: 'cue.escalation.approvePostPhase2WaiverCheck',
				extra: expect.objectContaining({
					escalationId: esc1.escalationId,
					waiverId: waiverId1,
				}),
			})
		);
		// Row stays in 'approving', no stale mirror committed, no queue row inserted, no override granted
		expect(getPendingEscalation(esc1.escalationId)?.status).toBe('approving');
		expect(getCuePolicyWaiverRow(waiverId1)).toBeNull();
		expect(getQueuedEvents('session-1')).toHaveLength(0);
		expect(approvedCallbacks1).toHaveLength(0);

		// Case 2: post-Phase 2 getLedgerWaiver returns null -> no override, no guard bypass, no active mirror
		const approvedCallbacks2: Array<Record<string, unknown>> = [];
		const gate2 = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			onApprovedQueued: (info) =>
				approvedCallbacks2.push(info as unknown as Record<string, unknown>),
		});

		const parked2 = await gate2.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'cost_cap',
				subscriptionName: 'post-phase2-null-sub',
				dispatchContext: { prompt: 'Run null post-Phase 2', guardKind: 'cost_cap' },
			})
		);
		const esc2 = parked2.escalation;
		const waiverId2 = computeDeterministicEscalationWaiverId(
			esc2.escalationId,
			esc2.correlationToken
		);

		const nullSpy = vi
			.spyOn(policyService, 'getLedgerWaiver')
			.mockImplementation(async (waiverId: string) => {
				if (waiverId === waiverId2) return null;
				return origGetLedgerWaiver(waiverId);
			});

		try {
			const result2 = await gate2.approveEscalation({
				escalationId: esc2.escalationId,
				correlationToken: esc2.correlationToken,
				scope: 'duration',
				durationMs: 10 * 60_000,
				actorSurface: 'desktop-ui',
				overrideValue: 50,
			});
			expect(result2.ok).toBe(true);
		} finally {
			nullSpy.mockRestore();
		}

		expect(getCuePolicyWaiverRow(waiverId2)).toBeNull();
		expect(approvedCallbacks2).toHaveLength(1);
		expect(approvedCallbacks2[0].guardKind).toBeUndefined();
		expect(approvedCallbacks2[0].overrideValue).toBeUndefined();
		expect(approvedCallbacks2[0].durationMs).toBeUndefined();
		expect(
			gate2.isGuardBypassActive({
				escalationId: esc2.escalationId,
				waiverId: waiverId2,
			})
		).toBe(false);
		const db = getCueDbHandle()!;
		const queued2 = db
			.prepare(`SELECT event_json FROM cue_event_queue WHERE id = ?`)
			.get(escalationQueueRowId(esc2.escalationId)) as { event_json: string } | undefined;
		expect(queued2).toBeDefined();
		expect(JSON.parse(queued2!.event_json).payload.approvedGuardKind).toBeUndefined();
	});

	it('isolates per-row errors in reconcileInFlight approving loop so healthy approving rows still recover', async () => {
		const captureMock = vi.mocked(captureException);
		captureMock.mockClear();

		const crashingGate = new CueEscalationGate({
			policyService,
			now: () => clockMs,
			beforePhase3Commit: () => {
				throw new Error('CRASH_BEFORE_PHASE_3');
			},
		});

		const parked1 = await crashingGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'approving-fail-sub',
				dispatchContext: { prompt: 'Failing approving row', guardKind: 'rate_limit' },
			})
		);
		const parked2 = await crashingGate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'approving-healthy-sub',
				dispatchContext: { prompt: 'Healthy approving row', guardKind: 'rate_limit' },
			})
		);
		const esc1 = parked1.escalation;
		const esc2 = parked2.escalation;
		const waiverId1 = computeDeterministicEscalationWaiverId(
			esc1.escalationId,
			esc1.correlationToken
		);
		const waiverId2 = computeDeterministicEscalationWaiverId(
			esc2.escalationId,
			esc2.correlationToken
		);

		await expect(
			crashingGate.approveEscalation({
				escalationId: esc1.escalationId,
				correlationToken: esc1.correlationToken,
				scope: 'duration',
				durationMs: 10 * 60_000,
				actorSurface: 'desktop-ui',
				overrideValue: 11,
			})
		).rejects.toThrow('CRASH_BEFORE_PHASE_3');
		await expect(
			crashingGate.approveEscalation({
				escalationId: esc2.escalationId,
				correlationToken: esc2.correlationToken,
				scope: 'duration',
				durationMs: 10 * 60_000,
				actorSurface: 'desktop-ui',
				overrideValue: 22,
			})
		).rejects.toThrow('CRASH_BEFORE_PHASE_3');

		expect(getPendingEscalation(esc1.escalationId)?.status).toBe('approving');
		expect(getPendingEscalation(esc2.escalationId)?.status).toBe('approving');

		// Make row 1's pre-commit getLedgerWaiver (2nd call for waiverId1) reject while row 2 stays healthy
		const origGetLedgerWaiver = policyService.getLedgerWaiver.bind(policyService);
		let callsForRow1 = 0;
		const spy = vi
			.spyOn(policyService, 'getLedgerWaiver')
			.mockImplementation(async (waiverId: string) => {
				if (waiverId === waiverId1) {
					callsForRow1 += 1;
					if (callsForRow1 === 2) {
						throw new Error('PRE_COMMIT_LEDGER_ERROR');
					}
				}
				return origGetLedgerWaiver(waiverId);
			});

		const recoveredOverrides: Array<Record<string, unknown>> = [];
		const recoveryGate = new CueEscalationGate({
			policyService,
			now: () => clockMs + 1_000,
			onApplyRuntimeOverride: (info) =>
				recoveredOverrides.push(info as unknown as Record<string, unknown>),
		});

		let summary: { completed: number; reverted: number; expired: number };
		try {
			summary = await recoveryGate.reconcileInFlight();
		} finally {
			spy.mockRestore();
		}

		expect(summary).toEqual({ completed: 1, reverted: 0, expired: 0 });
		// Row 1 stayed in 'approving' for retry (not committed with stale snapshot); Row 2 committed cleanly
		expect(getPendingEscalation(esc1.escalationId)?.status).toBe('approving');
		expect(getPendingEscalation(esc2.escalationId)?.status).toBe('approved');
		expect(recoveredOverrides).toHaveLength(1);
		expect(recoveredOverrides[0]).toMatchObject({
			escalationId: esc2.escalationId,
			waiverId: waiverId2,
			overrideValue: 22,
		});
		expect(captureMock).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'PRE_COMMIT_LEDGER_ERROR' }),
			expect.objectContaining({
				operation: 'cue.escalation.reconcileApprovingRow',
				extra: expect.objectContaining({
					escalationId: esc1.escalationId,
					waiverId: waiverId1,
				}),
			})
		);
	});

	it('stops revoked waivers from raising CueRuntimeGuards rate-limit and daily-budget limits immediately', async () => {
		const liveNow = Date.now();
		const emittedInfos: Array<
			import('../../../main/cue/policy/cue-escalation-gate').CueEscalationApprovedQueueInfo
		> = [];
		const gate = new CueEscalationGate({
			policyService,
			now: () => liveNow,
			onApprovedQueued: (info) => emittedInfos.push(info),
		});
		const engine = new CueEngine({
			getSessions: () => [],
			onCueRun: async () => {
				throw new Error('unused');
			},
			onLog: () => {},
			escalationGate: gate,
		});
		const guards = (engine as unknown as { runtimeGuards: CueRuntimeGuards }).runtimeGuards;

		// 1. Approve a rate-limit escalation (+5 runs/hour for 10m)
		const parkedRate = await gate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'rate_limit',
				subscriptionName: 'revoke-rate-sub',
				dispatchContext: { prompt: 'Run rate bumped', guardKind: 'rate_limit' },
			})
		);
		const approvedRate = await gate.approveEscalation({
			escalationId: parkedRate.escalation.escalationId,
			correlationToken: parkedRate.escalation.correlationToken,
			scope: 'duration',
			durationMs: 10 * 60_000,
			actorSurface: 'desktop-ui',
			overrideValue: 5,
		});
		const rateInfo = emittedInfos[0];
		expect(rateInfo.waiverId).toBe(approvedRate.waiverId);

		// Route through CueEngine.resumeApprovedEscalation to verify end-to-end wiring
		engine.resumeApprovedEscalation({ ...rateInfo, applyOverrideOnly: true });
		const subKey = `${rateInfo.sessionId}\u0000${rateInfo.subscriptionName}`;
		// Record 3 runs (exceeds base limit of 2, allowed under 2 + 5 = 7)
		for (let i = 0; i < 3; i++) {
			guards.recordSubscriptionRunStart(subKey, liveNow + i);
		}
		expect(guards.checkRateLimit(subKey, 2, liveNow + 1_000).allowed).toBe(true);

		// 2. Approve a cost-cap escalation (+$10/day for 10m)
		const parkedCost = await gate.parkEscalation(
			buildSampleParkInput({
				policyId: 'cue.risk.cost-or-rate-cap-bypass',
				tier: 2,
				guardKind: 'cost_cap',
				subscriptionName: 'revoke-cost-sub',
				dispatchContext: { prompt: 'Run cost bumped', guardKind: 'cost_cap' },
			})
		);
		const approvedCost = await gate.approveEscalation({
			escalationId: parkedCost.escalation.escalationId,
			correlationToken: parkedCost.escalation.correlationToken,
			scope: 'duration',
			durationMs: 10 * 60_000,
			actorSurface: 'desktop-ui',
			overrideValue: 10,
		});
		const costInfo = emittedInfos[1];
		expect(costInfo.waiverId).toBe(approvedCost.waiverId);

		engine.resumeApprovedEscalation({ ...costInfo, applyOverrideOnly: true });
		guards.recordUsage({ costUsd: 8, totalTokens: 100, timestamp: liveNow }, liveNow);
		expect(guards.checkDailyBudget({ maxCostUsdPerDay: 5, now: liveNow + 1_000 }).allowed).toBe(
			true
		);

		// 3. Revoke both waivers BEFORE expiry -> limits immediately drop back to base
		await policyService.revokeWaiver(approvedRate.waiverId!, {
			actorSurface: 'desktop-ui',
			reason: 'Revoke rate bump early',
		});
		await policyService.revokeWaiver(approvedCost.waiverId!, {
			actorSurface: 'desktop-ui',
			reason: 'Revoke cost bump early',
		});

		const rateAfterRevoke = guards.checkRateLimit(subKey, 2, liveNow + 2_000);
		expect(rateAfterRevoke.allowed).toBe(false);
		expect(rateAfterRevoke.code).toBe('RATE_LIMIT_EXCEEDED');
		expect(rateAfterRevoke.reason).toContain('3/2');

		const costAfterRevoke = guards.checkDailyBudget({
			maxCostUsdPerDay: 5,
			now: liveNow + 2_000,
		});
		expect(costAfterRevoke.allowed).toBe(false);
		expect(costAfterRevoke.code).toBe('DAILY_COST_CAP_EXCEEDED');
		expect(costAfterRevoke.reason).toContain('$8.00 / $5.00');
	});
});
