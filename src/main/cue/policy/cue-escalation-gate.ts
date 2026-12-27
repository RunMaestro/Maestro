/**
 * CP5 Non-Blocking Interactive Escalation Gate (`INV-CUE-POL-04`, `PM-03`, PR-3A).
 *
 * Strictly Electron-free so Desktop main process, standalone `cue engine start`,
 * WebSocket bridge, and offline `maestro-cli cue policy escalations|resolve`
 * share one authoritative 2-phase commit implementation.
 *
 * Crash-safety & non-blocking guarantees:
 * 1. Parking an escalation writes one row to `cue_pending_escalations` (with a
 *    single-use `correlationToken` and 7-day TTL) plus `cue_events(paused_policy)`
 *    and immediately returns without holding any HTTP socket, `activeRunCount`
 *    slot, `activeRootKeys` lock, or drain barrier.
 * 2. Standalone headless hosts NEVER park: they fail closed immediately, record
 *    `cue_events(blocked_policy)` + policy audit, and fire `--notify-webhook`
 *    with structured escalation metadata.
 * 3. Approval runs a deterministic 2-phase commit:
 *    - Phase 1: synchronous SQLite CAS TX (`pending -> approving`, asserting
 *      `!isDraining()` and `expires_at > now`, stamping deterministic `waiverId`).
 *    - Phase 2: idempotent write of `CueWaiverRecord` + audit to
 *      `policy-receipts.sqlite`. Reverts Phase 1 if the waiver did not land.
 *    - Phase 3: single atomic `cue.db` TX mirroring `cue_policy_waivers` via
 *      `cuePhysicalTable`, updating `approving -> approved`, and inserting the
 *      resumed run into `cuePhysicalTable(db, 'cue_event_queue')`.
 * 4. `reconcileInFlight()` recovers any `'approving'` row left by a mid-commit
 *    crash deterministically against `policy-receipts.sqlite`.
 * 5. Read-time `expires_at > now` filtering runs on every read/resolve call
 *    alongside `CueCleanupService`'s periodic (~5m) sweep.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { canonicalJson } from '../../../shared/canonicalJson';
import type { CueLogPayload } from '../../../shared/cue-log-types';
import type { CueTurnSettings } from '../../../shared/cue/turn-settings';
import type { MainLogLevel } from '../../../shared/logger-types';
import type {
	CueBlastRadiusPreview,
	CuePendingEscalationSummary,
	CuePolicyChokePoint,
	CuePolicyViolation,
	CueWaiverRecord,
} from '../../../shared/cue/policy-contracts';
import {
	CUE_HELD_ITEM_TTL_MS,
	formatCueConfirmPhrase,
	getCuePolicyRule,
	getMaxDurationForScope,
} from '../../../shared/cue/policy-registry';
import type {
	CueAutoRunConfig,
	CueCommand,
	CueEvent,
	CueNotifyConfig,
	CueSubscription,
} from '../cue-types';
import type { CueExternalNotification } from '../cue-notify-webhook';
import {
	expireStalePendingEscalations,
	getCueDbHandle,
	getPendingEscalation,
	insertPendingEscalation,
	insertQueuedEventIfAbsent,
	listPendingEscalationRows,
	safeRecordCueEvent,
	updateQueuedEventJson,
	upsertCuePolicyWaiverRow,
	type CuePendingEscalationRecord,
	type CueQueuedEventRecord,
} from '../cue-db';
import { DISPATCH_POLICY_KEY, type CueDispatchPolicyContext } from '../cue-queue-persistence';
import { captureException } from '../../utils/sentry';
import * as yaml from 'js-yaml';
import { readCueConfigFile } from '../config/cue-config-repository';
import { buildPastedCommand } from './cue-pasted-arg';
import { CuePolicyError } from './cue-policy-receipt-ledger';
import type {
	CueConfigPolicyInput,
	CuePolicyService,
	CueSubscriptionPolicyInput,
} from './cue-policy-service';
import type {
	CueEscalationAbortInput,
	CueEscalationApproveInput,
	CueEscalationGateAdapter,
	CueEscalationResolveResult,
} from './cue-policy-runtime';

/**
 * Hash digests of a subscription as saved in the project's cue.yaml, so a
 * waiver lookup matches a waiver pinned to that subscription (the CLI pins
 * `subscriptionHash` when it grants one with `--project` and `--subscription`).
 * Hashed with the same options the CLI uses. A changed subscription yields a
 * different hash, which the waiver matcher rejects as drift. Returns no digest
 * when the file or the subscription cannot be read; a pinned waiver then fails
 * closed.
 */
function savedSubscriptionDigests(
	service: CuePolicyService,
	policyId: string,
	projectRoot: string,
	subscriptionName: string
): { subscriptionHash?: string; configHash?: string } {
	try {
		const file = readCueConfigFile(projectRoot);
		if (!file) return {};
		const doc = yaml.load(file.raw);
		if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return {};
		const raw = doc as Record<string, unknown>;
		const subscriptions = Array.isArray(raw.subscriptions)
			? (raw.subscriptions.filter(
					(sub) => sub && typeof sub === 'object' && !Array.isArray(sub)
				) as CueSubscriptionPolicyInput[])
			: [];
		const baseName = subscriptionName.endsWith(':output')
			? subscriptionName.slice(0, -':output'.length)
			: subscriptionName;
		const saved =
			subscriptions.find((sub) => sub.name === subscriptionName) ??
			subscriptions.find((sub) => sub.name === baseName);
		if (!saved) return {};
		const config: CueConfigPolicyInput = {
			settings:
				raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings)
					? (raw.settings as CueConfigPolicyInput['settings'])
					: {},
			subscriptions,
		};
		const options = { projectRoot };
		return {
			subscriptionHash: service.computePolicySubscriptionHash(policyId, saved, {
				...options,
				settings: config.settings,
			}),
			configHash: service.computeConfigHash(config, options),
		};
	} catch {
		return {};
	}
}

/** Default TTL for a parked runtime escalation. */
export const ESCALATION_DEFAULT_TTL_MS = CUE_HELD_ITEM_TTL_MS;

/** Runtime boundary categories that park in `CueEscalationGate`. */
export type CueEscalationGuardKind =
	| 'max_chain_runs'
	| 'cost_cap'
	| 'rate_limit'
	| 'circuit_breaker'
	| 'susfactor'
	| 'unattended_full_access'
	| 'policy';

/** Runtime guards whose repeat heartbeat hits join the approval already pending. */
const COALESCED_HEARTBEAT_GUARD_KINDS: ReadonlySet<CueEscalationGuardKind> = new Set([
	'cost_cap',
	'rate_limit',
	'circuit_breaker',
]);

/** Dispatch payload persisted alongside a parked escalation so approval can re-enqueue cleanly. */
export interface CueEscalationDispatchContext {
	prompt: string;
	outputPrompt?: string;
	cliOutput?: { target: string };
	action?: CueSubscription['action'];
	command?: CueCommand;
	chainDepth?: number;
	chainRootId?: string;
	parentEventId?: string;
	notify?: CueNotifyConfig;
	autoRun?: CueAutoRunConfig;
	turnSettings?: CueTurnSettings;
	queuedAt?: number;
	projectRoot?: string;
	guardKind?: CueEscalationGuardKind;
	/** Dispatching subscription identity and policy fields carried through escalation & restore. */
	dispatchPolicy?: CueDispatchPolicyContext;
	/** Optional `cue_events.id` written when this escalation was parked. */
	eventRowId?: string;
}

export interface CueEscalationParkInput {
	policyId: string;
	tier: 1 | 2 | 3;
	chokePoint: CuePolicyChokePoint;
	sessionId: string;
	sessionName?: string;
	toolType?: string;
	subscriptionName: string;
	pipelineName?: string;
	projectRoot?: string;
	event: CueEvent;
	dispatchContext: CueEscalationDispatchContext;
	violation: CuePolicyViolation;
	configHash?: string;
	subscriptionHash?: string;
	contentHash?: string;
	ttlMs?: number;
	guardKind?: CueEscalationGuardKind;
}

export type CueEscalationParkResult =
	| { outcome: 'escalated'; escalation: CuePendingEscalationSummary }
	| { outcome: 'blocked'; policyReceiptId?: string };

export interface CueEscalationResolvedPayload {
	escalationId: string;
	status: 'approved' | 'aborted' | 'expired';
	policyReceiptId?: string;
}

export interface CueEscalationReconcileSummary {
	completed: number;
	reverted: number;
	expired: number;
}

export interface CueEscalationApprovedQueueInfo {
	sessionId: string;
	/** Owning/dispatching session ID when different from `sessionId` (cross-project fan-out). */
	sourceSessionId?: string;
	queueRowId: string;
	escalationId: string;
	policyId: string;
	subscriptionName: string;
	guardKind?: CueEscalationGuardKind;
	chainRootId?: string;
	overrideValue?: unknown;
	durationMs?: number;
	/** Absolute waiver expiry epoch ms when the underlying waiver is time-bounded. */
	expiresAt?: number;
	/** Deterministic waiver ID backing this approval, used to invalidate timed runtime grants on revocation. */
	waiverId?: string;
	policyReceiptId: string;
	/**
	 * True when invoked from startup crash recovery (`reconcileInFlight`) so the
	 * engine applies the stored runtime override effect without prematurely draining
	 * the queue before sessions finish initializing.
	 */
	applyOverrideOnly?: boolean;
}

export interface CueEscalationGateOptions {
	policyService: CuePolicyService | (() => Promise<CuePolicyService> | CuePolicyService);
	/** Optional `cue.db` handle provider; defaults to `getCueDbHandle()`. */
	getDb?: () => Database.Database | null;
	/** When true (standalone headless runner), runtime boundary hits fail closed immediately. */
	headless?: boolean;
	/** Returns true while `CueEngine.drain()` is active; approval refuses while draining. */
	isDraining?: () => boolean;
	/** Clock override for deterministic tests. */
	now?: () => number;
	onLog?: (level: MainLogLevel, message: string, data?: CueLogPayload) => void;
	onEscalationOpened?: (summary: CuePendingEscalationSummary) => void;
	onEscalationResolved?: (event: CueEscalationResolvedPayload) => void;
	/** Headless `--notify-webhook` sink notified on fail-closed escalation blocks. */
	onExternalNotification?: (notification: CueExternalNotification) => void;
	/** Called outside Phase 3 TX after an approved escalation is durably inserted into `cue_event_queue`. */
	onApprovedQueued?: (info: CueEscalationApprovedQueueInfo) => void;
	/**
	 * Optional hook called during startup crash recovery (`reconcileInFlight`) to
	 * re-apply a recovered approval's runtime override effect before restored queue
	 * dispatch runs. Falls back to `onApprovedQueued` with `applyOverrideOnly: true`.
	 */
	onApplyRuntimeOverride?: (info: CueEscalationApprovedQueueInfo) => void;
	/** Optional live hash re-verifier run before Phase 1 CAS on approval. */
	verifyHashes?: (
		row: CuePendingEscalationRecord
	) => Promise<{ ok: boolean; reason?: string }> | { ok: boolean; reason?: string };
	/** Optional test fault-injection hook invoked after Phase 2 commits and BEFORE Phase 3 TX runs. */
	beforePhase3Commit?: (info: {
		escalationId: string;
		waiver: CueWaiverRecord;
	}) => void | Promise<void>;
}

/**
 * Compute the deterministic `waiverId` for a CP5 escalation approval (`PM-03`).
 * Using `(escalationId, correlationToken)` ensures Phase 2 writes to
 * `policy-receipts.sqlite` are idempotent across retries and crash recovery.
 */
export function computeDeterministicEscalationWaiverId(
	escalationId: string,
	correlationToken: string
): string {
	return createHash('sha256')
		.update(canonicalJson(['cue-esc-waiver-v1', escalationId, correlationToken]))
		.digest('hex')
		.slice(0, 32);
}

/** Deterministic `cue_event_queue.id` for an approved escalation so Phase 3 is idempotent. */
export function escalationQueueRowId(escalationId: string): string {
	return `esc-q-${escalationId}`;
}

function secureTokenEquals(a: string, b: string): boolean {
	const ha = createHash('sha256').update(a).digest();
	const hb = createHash('sha256').update(b).digest();
	return timingSafeEqual(ha, hb);
}

function parseDispatchContext(raw: string): CueEscalationDispatchContext {
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === 'object') {
			return parsed as CueEscalationDispatchContext;
		}
	} catch {
		/* fall through to empty fallback */
	}
	return { prompt: '' };
}

/**
 * Resolve the policy-owning session ID for waiver binding and audit records.
 * On cross-session fan-out (agent A owns a subscription that executes on agent B),
 * policy evaluation binds to agent A (`dispatchPolicy.sourceSessionId`), while
 * `row.sessionId` remains target agent B for queue execution.
 */
function resolvePolicySessionId(
	targetSessionId: string,
	dispatchCtx: CueEscalationDispatchContext
): string {
	const sourceSessionId = dispatchCtx.dispatchPolicy?.sourceSessionId;
	return typeof sourceSessionId === 'string' && sourceSessionId.length > 0
		? sourceSessionId
		: targetSessionId;
}

/**
 * Resolve the policy-owning project root for waiver binding.
 */
function resolvePolicyProjectRoot(dispatchCtx: CueEscalationDispatchContext): string | undefined {
	const sourceProjectRoot = dispatchCtx.dispatchPolicy?.sourceProjectRoot;
	return typeof sourceProjectRoot === 'string' && sourceProjectRoot.length > 0
		? sourceProjectRoot
		: dispatchCtx.projectRoot;
}

function stripGuardBypassFromQueueRecord(record: CueQueuedEventRecord): CueQueuedEventRecord {
	try {
		const parsedEvent = JSON.parse(record.eventJson) as CueEvent;
		const payload =
			parsedEvent && parsedEvent.payload && typeof parsedEvent.payload === 'object'
				? (parsedEvent.payload as Record<string, unknown>)
				: null;
		if (!payload || payload.approvedGuardKind === undefined) return record;
		const { approvedGuardKind: _stripped, ...restPayload } = payload;
		return {
			...record,
			eventJson: JSON.stringify({
				...parsedEvent,
				payload: restPayload,
			}),
		};
	} catch {
		return record;
	}
}

function parseViolation(raw: string): CuePolicyViolation {
	return JSON.parse(raw) as CuePolicyViolation;
}

function recordToSummary(record: CuePendingEscalationRecord): CuePendingEscalationSummary {
	return {
		escalationId: record.escalationId,
		correlationToken: record.correlationToken,
		policyId: record.policyId,
		tier: record.tier,
		chokePoint: record.chokePoint,
		sessionId: record.sessionId,
		subscriptionName: record.subscriptionName,
		...(record.pipelineName ? { pipelineName: record.pipelineName } : {}),
		status: record.status,
		violation: parseViolation(record.violationJson),
		createdAt: record.createdAt,
		expiresAt: record.expiresAt,
	};
}

function buildEscalationQueueRecord(
	row: CuePendingEscalationRecord,
	dispatchCtx: CueEscalationDispatchContext,
	waiver: CueWaiverRecord,
	now: number,
	overrideValue?: unknown,
	options: { allowGuardBypass?: boolean } = {}
): CueQueuedEventRecord {
	const parsedEvent = JSON.parse(row.eventJson) as CueEvent;
	const allowGuardBypass = options.allowGuardBypass !== false;
	const resumedEvent: CueEvent & { [DISPATCH_POLICY_KEY]?: CueDispatchPolicyContext } = {
		...parsedEvent,
		payload: {
			...(parsedEvent.payload ?? {}),
			escalationApproved: true,
			approvedEscalationId: row.escalationId,
			policyReceiptId: waiver.receiptId,
			waiverId: waiver.waiverId,
			policyId: row.policyId,
			...(waiver.expiresAt !== null ? { approvedWaiverExpiresAt: waiver.expiresAt } : {}),
			...(allowGuardBypass && dispatchCtx.guardKind
				? { approvedGuardKind: dispatchCtx.guardKind }
				: {}),
			...(overrideValue !== undefined ? { policyOverrideValue: overrideValue } : {}),
		},
		...(dispatchCtx.dispatchPolicy ? { [DISPATCH_POLICY_KEY]: dispatchCtx.dispatchPolicy } : {}),
	};

	return {
		id: escalationQueueRowId(row.escalationId),
		sessionId: row.sessionId,
		subscriptionName: row.subscriptionName,
		eventJson: JSON.stringify(resumedEvent),
		prompt: dispatchCtx.prompt ?? '',
		outputPrompt: dispatchCtx.outputPrompt ?? null,
		cliOutputJson: dispatchCtx.cliOutput ? JSON.stringify(dispatchCtx.cliOutput) : null,
		action: dispatchCtx.action ?? null,
		commandJson: dispatchCtx.command ? JSON.stringify(dispatchCtx.command) : null,
		chainDepth: dispatchCtx.chainDepth ?? 0,
		queuedAt: now,
		chainRootId: dispatchCtx.chainRootId ?? null,
		parentEventId: dispatchCtx.parentEventId ?? null,
		autoRunJson: dispatchCtx.autoRun ? JSON.stringify(dispatchCtx.autoRun) : null,
		notifyJson: dispatchCtx.notify ? JSON.stringify(dispatchCtx.notify) : null,
		turnSettingsJson: dispatchCtx.turnSettings ? JSON.stringify(dispatchCtx.turnSettings) : null,
	};
}

/**
 * Build a canonical `CuePolicyViolation` for a runtime boundary hit using the
 * shared policy registry so UI modals, Escalation Drawer, and CLI JSON share
 * one authoritative shape.
 */
export function buildRuntimeEscalationViolation(params: {
	policyId: string;
	message: string;
	subscriptionName: string;
	sessionName?: string;
	triggerSource?: string;
	currentValue?: unknown;
	limitValue?: unknown;
	configHash?: string;
	subscriptionHash?: string;
	contentHash?: string;
	remediationSummary?: string;
	blastRadius?: Partial<CueBlastRadiusPreview>;
}): CuePolicyViolation {
	const rule = getCuePolicyRule(params.policyId);
	const tier = rule ? rule.tier : 2;
	const allowedScopes = rule ? [...rule.allowedScopes] : ['once' as const];
	const maxDurationMs = rule
		? (getMaxDurationForScope(rule, 'duration') ?? rule.maxDurationMs)
		: null;
	const requireConfirmPhrase = rule?.requireConfirmPhrase ?? false;
	const expectedConfirmPhrase =
		rule && requireConfirmPhrase
			? formatCueConfirmPhrase(rule, params.subscriptionName || 'cue')
			: undefined;
	const requireReason = rule?.requireReason ?? tier === 3;
	const minReasonLength = rule?.minReasonLength;
	const cliCommand =
		rule && rule.overridable
			? buildPastedCommand([
					'maestro-cli cue policy waive',
					params.policyId,
					`--scope ${allowedScopes[0] ?? 'once'}`,
					'--subscription',
					{ value: params.subscriptionName },
					...(requireReason ? ['--reason "<explain why>"'] : []),
					...(expectedConfirmPhrase ? ['--confirm-phrase', { value: expectedConfirmPhrase }] : []),
				])
			: undefined;

	return {
		policyId: params.policyId,
		tier,
		outcome: 'escalate',
		code: 'CUE_POLICY_BLOCKED',
		message: params.message,
		overridable: rule?.overridable ?? true,
		allowedScopes,
		maxDurationMs,
		requireConfirmPhrase,
		...(expectedConfirmPhrase !== undefined ? { expectedConfirmPhrase } : {}),
		requireReason,
		...(minReasonLength !== undefined ? { minReasonLength } : {}),
		...(params.currentValue !== undefined ? { currentValue: params.currentValue } : {}),
		...(params.limitValue !== undefined ? { limitValue: params.limitValue } : {}),
		enterpriseLocked: false,
		...(params.configHash !== undefined ? { configHash: params.configHash } : {}),
		...(params.subscriptionHash !== undefined ? { subscriptionHash: params.subscriptionHash } : {}),
		...(params.contentHash !== undefined ? { contentHash: params.contentHash } : {}),
		blastRadius: {
			summary: params.blastRadius?.summary ?? params.message,
			affectedAgents:
				params.blastRadius?.affectedAgents ?? (params.sessionName ? [params.sessionName] : []),
			affectedSubscriptions: params.blastRadius?.affectedSubscriptions ?? [params.subscriptionName],
			...(params.triggerSource ? { triggerSource: params.triggerSource } : {}),
			...params.blastRadius,
		},
		remediation: {
			summary:
				params.remediationSummary ??
				`Approve this escalation or grant a scoped waiver for ${params.policyId}.`,
			...(cliCommand ? { cliCommand } : {}),
		},
	};
}

export class CueEscalationGate implements CueEscalationGateAdapter {
	private readonly getPolicyServiceFn: () => Promise<CuePolicyService> | CuePolicyService;
	private readonly getDb: () => Database.Database | null;
	/** True on a host with nobody to ask, where every boundary hit is refused. */
	readonly headless: boolean;
	private readonly isDraining: () => boolean;
	private readonly now: () => number;
	private readonly onLog?: (level: MainLogLevel, message: string, data?: CueLogPayload) => void;
	private readonly onEscalationOpened?: (summary: CuePendingEscalationSummary) => void;
	private readonly onEscalationResolved?: (event: CueEscalationResolvedPayload) => void;
	private readonly onExternalNotification?: (notification: CueExternalNotification) => void;
	private readonly onApprovedQueued?: (info: CueEscalationApprovedQueueInfo) => void;
	private readonly onApplyRuntimeOverride?: (info: CueEscalationApprovedQueueInfo) => void;
	private readonly appliedRecoveredEscalationIds = new Set<string>();
	private readonly inactiveGuardBypassEscalationIds = new Set<string>();
	private readonly verifyHashes?: (
		row: CuePendingEscalationRecord
	) => Promise<{ ok: boolean; reason?: string }> | { ok: boolean; reason?: string };
	private readonly beforePhase3Commit?: (info: {
		escalationId: string;
		waiver: CueWaiverRecord;
	}) => void | Promise<void>;

	constructor(options: CueEscalationGateOptions) {
		this.getPolicyServiceFn =
			typeof options.policyService === 'function'
				? options.policyService
				: () => options.policyService as CuePolicyService;
		this.getDb = options.getDb ?? getCueDbHandle;
		this.headless = options.headless === true;
		this.isDraining = options.isDraining ?? (() => false);
		this.now = options.now ?? (() => Date.now());
		this.onLog = options.onLog;
		this.onEscalationOpened = options.onEscalationOpened;
		this.onEscalationResolved = options.onEscalationResolved;
		this.onExternalNotification = options.onExternalNotification;
		this.onApprovedQueued = options.onApprovedQueued;
		this.onApplyRuntimeOverride = options.onApplyRuntimeOverride;
		this.verifyHashes = options.verifyHashes;
		this.beforePhase3Commit = options.beforePhase3Commit;
	}

	private async resolvePolicyService(): Promise<CuePolicyService> {
		return await this.getPolicyServiceFn();
	}

	private requireDb(): Database.Database {
		const db = this.getDb();
		if (!db) {
			throw new CuePolicyError(
				'CUE_ESCALATION_EXPIRED',
				'Cue database is not initialized; pending escalations are unavailable.'
			);
		}
		return db;
	}

	private loadPendingEscalationForResolution(
		db: Database.Database,
		escalationId: string,
		correlationToken: string,
		now: number
	): CuePendingEscalationRecord {
		this.expireStale(now);
		const row = getPendingEscalation(escalationId, db);
		if (!row) {
			throw new CuePolicyError(
				'CUE_ESCALATION_EXPIRED',
				`Pending escalation "${escalationId}" was not found or has already expired.`
			);
		}
		if (row.status === 'expired' || row.expiresAt <= now) {
			if (row.status === 'pending') this.expireStale(now);
			throw new CuePolicyError(
				'CUE_ESCALATION_EXPIRED',
				`Pending escalation "${escalationId}" has expired.`
			);
		}
		if (row.status !== 'pending') {
			throw new CuePolicyError(
				'CUE_ESCALATION_CONFLICT',
				`Escalation "${escalationId}" is already ${row.status}.`
			);
		}
		if (!correlationToken || !secureTokenEquals(correlationToken, row.correlationToken)) {
			throw new CuePolicyError(
				'CUE_ESCALATION_CONFLICT',
				`Invalid correlation token for escalation "${escalationId}".`
			);
		}
		return row;
	}

	private throwEscalationCasConflict(db: Database.Database, escalationId: string): never {
		const fresh = getPendingEscalation(escalationId, db);
		if (!fresh || fresh.status === 'expired' || fresh.expiresAt <= this.now()) {
			throw new CuePolicyError(
				'CUE_ESCALATION_EXPIRED',
				`Pending escalation "${escalationId}" has expired.`
			);
		}
		throw new CuePolicyError(
			'CUE_ESCALATION_CONFLICT',
			`Escalation "${escalationId}" is already ${fresh.status}.`
		);
	}

	private notifyEscalationResolved(event: CueEscalationResolvedPayload): void {
		try {
			this.onEscalationResolved?.(event);
		} catch {
			/* UI push hook is best-effort */
		}
	}

	private async appendApprovalAudit(
		service: CuePolicyService,
		row: CuePendingEscalationRecord,
		waiver: CueWaiverRecord,
		policySessionId: string,
		actorSurface: Parameters<CuePolicyService['appendPolicyAudit']>[0]['actorSurface'],
		overrideValue: unknown,
		extraDetails?: Record<string, string | number | boolean | null>
	): Promise<void> {
		await service.appendPolicyAudit({
			kind: 'escalation_approved',
			policyId: row.policyId,
			tier: row.tier,
			chokePoint: 'escalation-resolve',
			actorSurface,
			waiverId: waiver.waiverId,
			escalationId: row.escalationId,
			sessionId: waiver.sessionId ?? policySessionId,
			subscriptionName: row.subscriptionName,
			details: {
				scope: waiver.scope,
				expiresAt: waiver.expiresAt,
				overrideValue:
					typeof overrideValue === 'number' ||
					typeof overrideValue === 'string' ||
					typeof overrideValue === 'boolean'
						? overrideValue
						: null,
				confirmPhraseVerified: waiver.confirmPhraseVerified,
				...extraDetails,
				...(policySessionId !== row.sessionId ? { targetSessionId: row.sessionId } : {}),
			},
		});
	}

	private async appendBestEffortAudit(
		input: Parameters<CuePolicyService['appendPolicyAudit']>[0]
	): Promise<string | undefined> {
		try {
			const service = await this.resolvePolicyService();
			const audit = await service.appendPolicyAudit(input);
			return audit.receiptId;
		} catch {
			return undefined;
		}
	}

	/**
	 * Handle a runtime Tier 1/2/3 boundary hit:
	 * - Standalone headless mode: fails closed immediately (`recordBlock`).
	 * - Desktop interactive mode: parks durably (`parkEscalation`) without holding locks.
	 */
	async parkOrBlock(input: CueEscalationParkInput): Promise<CueEscalationParkResult> {
		if (this.headless) {
			return this.recordBlock(input);
		}
		return this.parkEscalation(input);
	}

	/**
	 * Refuse a run without asking anybody: every boundary hit on the headless
	 * engine, and a runaway chain on the desktop. Never parks, never waits, holds
	 * zero locks. Writes `cue_events(blocked_policy)`, records policy audit, emits
	 * the `policyBlocked` structured log, and forwards structured metadata to
	 * `--notify-webhook`.
	 */
	async recordBlock(
		input: CueEscalationParkInput
	): Promise<{ outcome: 'blocked'; policyReceiptId?: string }> {
		const eventRowId = randomUUID();
		const policySessionId = resolvePolicySessionId(input.sessionId, input.dispatchContext);
		const policyReceiptId = await this.appendBestEffortAudit({
			kind: 'policy_blocked',
			policyId: input.policyId,
			tier: input.tier,
			chokePoint: input.chokePoint,
			actorSurface: this.headless ? 'standalone-engine' : 'system',
			runId: eventRowId,
			sessionId: policySessionId,
			subscriptionName: input.subscriptionName,
			details: {
				headlessFailClosed: this.headless,
				guardKind: input.guardKind ?? input.dispatchContext.guardKind ?? null,
				code: input.violation.code,
				...(policySessionId !== input.sessionId ? { targetSessionId: input.sessionId } : {}),
			},
		});

		safeRecordCueEvent({
			id: eventRowId,
			type: input.event.type,
			triggerName: input.event.triggerName,
			sessionId: input.sessionId,
			subscriptionName: input.subscriptionName,
			status: 'blocked_policy',
			payload: JSON.stringify({
				policyBlocked: true,
				headless: this.headless,
				policyId: input.policyId,
				tier: input.tier,
				guardKind: input.guardKind ?? input.dispatchContext.guardKind ?? null,
				message: input.violation.message,
			}),
			pipelineId: input.pipelineName ?? null,
			chainRootId: input.dispatchContext.chainRootId ?? null,
			parentEventId: input.dispatchContext.parentEventId ?? null,
			policyReceiptId: policyReceiptId ?? null,
			policyId: input.policyId,
		});

		this.onLog?.(
			'warn',
			`[CUE] "${input.subscriptionName}" blocked by policy ${input.policyId}${this.headless ? ' (headless fail-closed)' : ''}: ${input.violation.message}`,
			{
				type: 'policyBlocked',
				policyId: input.policyId,
				tier: input.tier,
				sessionId: input.sessionId,
				subscriptionName: input.subscriptionName,
				...(policyReceiptId ? { policyReceiptId } : {}),
				message: input.violation.message,
			}
		);

		try {
			this.onExternalNotification?.({
				type: 'cue.policy_blocked',
				agent: {
					id: input.sessionId,
					name: input.sessionName ?? input.sessionId,
					toolType: input.toolType ?? 'unknown',
				},
				subscription: input.subscriptionName,
				pipeline: input.pipelineName ?? null,
				runId: eventRowId,
				title: `${input.sessionName ?? input.sessionId}: policy blocked (${input.policyId})`,
				message: input.violation.message,
				sticky: true,
				escalation: {
					policyId: input.policyId,
					tier: input.tier,
					chokePoint: input.chokePoint,
					...((input.guardKind ?? input.dispatchContext.guardKind)
						? { guardKind: input.guardKind ?? input.dispatchContext.guardKind }
						: {}),
					overridable: input.violation.overridable,
					...(policyReceiptId ? { policyReceiptId } : {}),
					...(input.violation.remediation?.cliCommand
						? { cliCommand: input.violation.remediation.cliCommand }
						: {}),
				},
			});
		} catch {
			/* webhook notification is best-effort by contract */
		}

		return {
			outcome: 'blocked',
			...(policyReceiptId ? { policyReceiptId } : {}),
		};
	}

	/**
	 * Desktop interactive park path: durably persists the escalation with a
	 * single-use correlation token and 7-day TTL, writes `cue_events(paused_policy)`,
	 * emits `policyEscalation` + `onEscalationOpened`, and releases all locks immediately.
	 */
	async parkEscalation(
		input: CueEscalationParkInput
	): Promise<{ outcome: 'escalated'; escalation: CuePendingEscalationSummary }> {
		const db = this.requireDb();
		const now = this.now();
		const ttlMs =
			typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
				? Math.floor(input.ttlMs)
				: ESCALATION_DEFAULT_TTL_MS;
		const escalationId = randomUUID();
		const correlationToken = randomBytes(24).toString('hex');
		const eventRowId = randomUUID();
		const guardKind = input.guardKind ?? input.dispatchContext.guardKind;

		const dispatchContext: CueEscalationDispatchContext = {
			...input.dispatchContext,
			...(input.projectRoot && !input.dispatchContext.projectRoot
				? { projectRoot: input.projectRoot }
				: {}),
			...(guardKind ? { guardKind } : {}),
			queuedAt: input.dispatchContext.queuedAt ?? now,
			eventRowId,
		};

		const record: CuePendingEscalationRecord = {
			escalationId,
			correlationToken,
			policyId: input.policyId,
			tier: input.tier,
			chokePoint: input.chokePoint,
			sessionId: input.sessionId,
			subscriptionName: input.subscriptionName,
			pipelineName: input.pipelineName ?? null,
			status: 'pending',
			pendingWaiverId: null,
			eventJson: JSON.stringify(input.event),
			dispatchContextJson: JSON.stringify(dispatchContext),
			violationJson: JSON.stringify(input.violation),
			configHash: input.configHash ?? input.violation.configHash ?? null,
			subscriptionHash: input.subscriptionHash ?? input.violation.subscriptionHash ?? null,
			contentHash: input.contentHash ?? input.violation.contentHash ?? null,
			policyReceiptId: null,
			createdAt: now,
			expiresAt: now + ttlMs,
			resolvedAt: null,
		};

		// A capped polling subscription waits on one approval, rather than opening
		// another audit record and alert on every heartbeat. Keep the original TTL
		// and dispatch: changed work or policy bindings must get their own approval.
		// Cost cap, rate limit and circuit breaker all stay shut across ticks
		// (issue #2381); `max_chain_runs` is per chain root and never coalesces.
		if (
			guardKind &&
			COALESCED_HEARTBEAT_GUARD_KINDS.has(guardKind) &&
			input.event.type === 'time.heartbeat'
		) {
			const { queuedAt: _queuedAt, eventRowId: _eventRowId, ...work } = dispatchContext;
			const pending = listPendingEscalationRows(
				{
					status: 'pending',
					unexpiredAt: now,
					sessionId: input.sessionId,
					subscriptionName: input.subscriptionName,
					policyId: input.policyId,
				},
				db
			).find((row) => {
				if (
					row.tier !== record.tier ||
					row.chokePoint !== record.chokePoint ||
					row.pipelineName !== record.pipelineName ||
					row.configHash !== record.configHash ||
					row.subscriptionHash !== record.subscriptionHash ||
					row.contentHash !== record.contentHash
				)
					return false;
				const event = JSON.parse(row.eventJson) as CueEvent;
				const {
					queuedAt: _oldQueuedAt,
					eventRowId: _oldEventRowId,
					...oldWork
				} = parseDispatchContext(row.dispatchContextJson);
				return (
					event.type === input.event.type &&
					event.triggerName === input.event.triggerName &&
					canonicalJson(event.payload) === canonicalJson(input.event.payload) &&
					canonicalJson(oldWork) === canonicalJson(work)
				);
			});
			if (pending) return { outcome: 'escalated', escalation: recordToSummary(pending) };
		}

		insertPendingEscalation(record, db);

		const policySessionId = resolvePolicySessionId(input.sessionId, dispatchContext);
		const openedReceiptId = await this.appendBestEffortAudit({
			kind: 'escalation_opened',
			policyId: input.policyId,
			tier: input.tier,
			chokePoint: input.chokePoint,
			actorSurface: 'system',
			escalationId,
			runId: eventRowId,
			sessionId: policySessionId,
			subscriptionName: input.subscriptionName,
			details: {
				expiresAt: record.expiresAt,
				guardKind: guardKind ?? null,
				...(policySessionId !== input.sessionId ? { targetSessionId: input.sessionId } : {}),
			},
		});

		safeRecordCueEvent({
			id: eventRowId,
			type: input.event.type,
			triggerName: input.event.triggerName,
			sessionId: input.sessionId,
			subscriptionName: input.subscriptionName,
			status: 'paused_policy',
			payload: JSON.stringify({
				policyEscalated: true,
				escalationId,
				policyId: input.policyId,
				tier: input.tier,
				guardKind: guardKind ?? null,
				message: input.violation.message,
			}),
			pipelineId: input.pipelineName ?? null,
			chainRootId: dispatchContext.chainRootId ?? null,
			parentEventId: dispatchContext.parentEventId ?? null,
			policyReceiptId: openedReceiptId ?? null,
			policyId: input.policyId,
		});

		const summary = recordToSummary(record);
		this.onLog?.(
			'warn',
			`[CUE] "${input.subscriptionName}" paused for policy escalation (${input.policyId}): ${input.violation.message}`,
			{
				type: 'policyEscalation',
				escalation: summary,
			}
		);
		try {
			this.onEscalationOpened?.(summary);
		} catch {
			/* UI push hook is best-effort */
		}

		return { outcome: 'escalated', escalation: summary };
	}

	/**
	 * Lazily transition any `pending` rows with `expires_at <= now` to `'expired'`.
	 * Invoked synchronously on every read/resolve call AND periodically by
	 * `CueCleanupService.sweep()` every 10 heartbeat ticks (~5m).
	 */
	expireStale(now: number = this.now()): number {
		const db = this.getDb();
		if (!db) return 0;
		const expired = expireStalePendingEscalations(now, db);
		for (const row of expired) {
			this.notifyEscalationResolved({ escalationId: row.escalationId, status: 'expired' });
			const expiredDispatchCtx = parseDispatchContext(row.dispatchContextJson);
			const expiredPolicySessionId = resolvePolicySessionId(row.sessionId, expiredDispatchCtx);
			void this.appendBestEffortAudit({
				kind: 'escalation_expired',
				policyId: row.policyId,
				tier: row.tier,
				chokePoint: 'escalation-resolve',
				actorSurface: 'system',
				escalationId: row.escalationId,
				sessionId: expiredPolicySessionId,
				subscriptionName: row.subscriptionName,
				details: {
					expiredAt: now,
					originalExpiresAt: row.expiresAt,
					...(expiredPolicySessionId !== row.sessionId ? { targetSessionId: row.sessionId } : {}),
				},
			});
		}
		return expired.length;
	}

	/** List live (`status = 'pending' AND expires_at > now`) escalations. */
	async listPending(): Promise<CuePendingEscalationSummary[]> {
		const db = this.getDb();
		if (!db) return [];
		const now = this.now();
		this.expireStale(now);
		const rows = listPendingEscalationRows({ status: 'pending', unexpiredAt: now }, db);
		return rows.map(recordToSummary);
	}

	/**
	 * 2-Phase Crash-Safe Approval (`PM-03`):
	 *   Phase 1: CAS `pending -> approving` in `cue.db` (checks `!isDraining()` and `expires_at > now`).
	 *   Phase 2: Idempotent waiver + audit commit to `policy-receipts.sqlite`.
	 *   Phase 3: Single atomic `cue.db` TX mirroring `cue_policy_waivers`, transitioning
	 *            `approving -> approved`, and inserting into `cuePhysicalTable(db, 'cue_event_queue')`.
	 */
	async approveEscalation(input: CueEscalationApproveInput): Promise<CueEscalationResolveResult> {
		if (this.isDraining()) {
			throw new CuePolicyError(
				'CUE_ESCALATION_CONFLICT',
				'Cannot approve escalation while Cue engine is draining.'
			);
		}

		const db = this.requireDb();
		const now = this.now();
		const row = this.loadPendingEscalationForResolution(
			db,
			input.escalationId,
			input.correlationToken,
			now
		);

		if (this.verifyHashes) {
			const hashCheck = await this.verifyHashes(row);
			if (!hashCheck.ok) {
				throw new CuePolicyError(
					'CUE_WAIVER_INVALID',
					hashCheck.reason ??
						`Configuration or subscription hashes drifted since escalation "${row.escalationId}" was parked.`
				);
			}
		}

		const dispatchCtx = parseDispatchContext(row.dispatchContextJson);
		const policySessionId = resolvePolicySessionId(row.sessionId, dispatchCtx);
		const policyProjectRoot = resolvePolicyProjectRoot(dispatchCtx);
		const waiverId = computeDeterministicEscalationWaiverId(row.escalationId, row.correlationToken);
		const service = await this.resolvePolicyService();

		// Validate ceiling, actor restrictions, scope, TTL, overrideValue bounds,
		// Tier 3 reason >= 8 chars, Tier 3 confirm phrase, and anchor strength BEFORE Phase 1.
		// Bind the waiver to the policy-owning session/projectRoot (agent A on cross-session
		// fan-out) while keeping `row.sessionId` (agent B) as the queued execution target.
		const prepared = await service.prepareWaiver({
			policyId: row.policyId,
			scope: input.scope,
			actorSurface: input.actorSurface,
			actorId: input.actorId,
			durationMs: input.durationMs,
			overrideValue: input.overrideValue,
			...(dispatchCtx.guardKind === 'max_chain_runs' ? { overrideBoundsKind: 'chain-runs' } : {}),
			reason: input.reason,
			confirmPhrase: input.confirmPhrase,
			targetLabel: row.subscriptionName,
			projectRoot: policyProjectRoot,
			sessionId: policySessionId,
			subscriptionName: row.subscriptionName,
			pipelineName: row.pipelineName ?? undefined,
			configHash: row.configHash ?? undefined,
			subscriptionHash: row.subscriptionHash ?? undefined,
			contentHash: row.contentHash ?? undefined,
			waiverId,
			chokePoint: 'escalation-resolve',
		});

		// Phase 1: Synchronous CAS TX (`pending -> approving`) checking `!isDraining()` and `expires_at > now`.
		const casChanges = db.transaction(() => {
			if (this.isDraining()) {
				throw new CuePolicyError(
					'CUE_ESCALATION_CONFLICT',
					'Cannot approve escalation while Cue engine is draining.'
				);
			}
			const casNow = this.now();
			const res = db
				.prepare(
					`UPDATE cue_pending_escalations
					 SET status = 'approving', pending_waiver_id = ?
					 WHERE escalation_id = ?
					   AND correlation_token = ?
					   AND status = 'pending'
					   AND expires_at > ?`
				)
				.run(waiverId, row.escalationId, row.correlationToken, casNow);
			return res.changes;
		})();

		if (casChanges !== 1) {
			this.throwEscalationCasConflict(db, row.escalationId);
		}

		// Phase 2: Idempotent commit to `policy-receipts.sqlite` BEFORE Phase 3 side effects (`INV-CUE-POL-05`).
		let storedWaiver: CueWaiverRecord;
		try {
			storedWaiver = await service.putWaiverLedgerOnly(prepared.record);
			await this.appendApprovalAudit(
				service,
				row,
				storedWaiver,
				policySessionId,
				input.actorSurface,
				input.overrideValue
			);
		} catch (err) {
			// Only revert Phase 1 back to 'pending' when a successful ledger lookup
			// confirms the waiver did NOT commit. If the lookup itself fails, ledger
			// status is unknown so retain 'approving' for later deterministic recovery.
			let confirmedAbsent = false;
			try {
				confirmedAbsent = (await service.getLedgerWaiver(waiverId)) === null;
			} catch {
				confirmedAbsent = false;
			}
			if (confirmedAbsent) {
				db.prepare(
					`UPDATE cue_pending_escalations
					 SET status = 'pending', pending_waiver_id = NULL
					 WHERE escalation_id = ? AND status = 'approving' AND pending_waiver_id = ?`
				).run(row.escalationId, waiverId);
			}
			throw err;
		}

		if (this.beforePhase3Commit) {
			await this.beforePhase3Commit({
				escalationId: row.escalationId,
				waiver: storedWaiver,
			});
		}

		// Re-read the ledger after async awaits (`appendPolicyAudit` / `beforePhase3Commit`)
		// so a concurrent revocation is never overwritten by the earlier Phase 2 snapshot.
		// Never fall back to the pre-await `storedWaiver` as active if the ledger read fails
		// or returns null (a concurrent `revokeWaiver` may have written the ledger before its
		// mirror update). Rethrowing on read error preserves `'approving'` for `reconcileInFlight`.
		let freshLedger: CueWaiverRecord | null;
		try {
			freshLedger = await service.getLedgerWaiver(waiverId);
		} catch (err) {
			void captureException(err, {
				operation: 'cue.escalation.approvePostPhase2WaiverCheck',
				extra: { escalationId: row.escalationId, waiverId },
			});
			throw err;
		}
		const preCommitWaiver: CueWaiverRecord = freshLedger ?? storedWaiver;

		// Phase 3: Single atomic `cue.db` TX: mirror waiver + `approving -> approved` + queue insert.
		const resolvedAt = this.now();
		const preCommitStatus = freshLedger
			? this.getActiveRecoveredWaiverLifetime(freshLedger, resolvedAt)
			: ({ active: false } as const);
		const queueRecord = buildEscalationQueueRecord(
			row,
			dispatchCtx,
			preCommitWaiver,
			resolvedAt,
			input.overrideValue,
			{ allowGuardBypass: preCommitStatus.active }
		);
		const phase3 = this.commitPhase3Transaction(db, row, preCommitWaiver, queueRecord, resolvedAt, {
			mirrorWaiver: freshLedger !== null,
		});
		const queuedEntryId = phase3.rowId;
		const waiverActiveAfterCommit = preCommitStatus.active && !phase3.mirrorRevoked;
		if (!waiverActiveAfterCommit) {
			this.inactiveGuardBypassEscalationIds.add(row.escalationId);
			this.appliedRecoveredEscalationIds.add(row.escalationId);
		}

		this.notifyEscalationResolved({
			escalationId: row.escalationId,
			status: 'approved',
			policyReceiptId: preCommitWaiver.receiptId,
		});

		// Drain queue outside TX (skipped cleanly if draining; the durable queue row replays on next start).
		if (!this.isDraining()) {
			try {
				this.onApprovedQueued?.({
					sessionId: row.sessionId,
					...(dispatchCtx.dispatchPolicy?.sourceSessionId
						? { sourceSessionId: dispatchCtx.dispatchPolicy.sourceSessionId }
						: {}),
					queueRowId: queueRecord.id,
					escalationId: row.escalationId,
					policyId: row.policyId,
					subscriptionName: row.subscriptionName,
					...(waiverActiveAfterCommit
						? {
								guardKind: dispatchCtx.guardKind,
								overrideValue: input.overrideValue,
								durationMs: input.durationMs,
							}
						: {}),
					chainRootId: dispatchCtx.chainRootId,
					...(preCommitWaiver.expiresAt !== null ? { expiresAt: preCommitWaiver.expiresAt } : {}),
					waiverId: preCommitWaiver.waiverId,
					policyReceiptId: preCommitWaiver.receiptId,
				});
			} catch {
				/* live drain nudge is best-effort; queue row is already durable */
			}
		}

		if (waiverActiveAfterCommit && preCommitWaiver.scope === 'subscription') {
			this.releaseCoveredEscalations(db, row, preCommitWaiver);
		}

		return {
			ok: true,
			escalationId: row.escalationId,
			status: 'approved',
			policyReceiptId: preCommitWaiver.receiptId,
			waiverId: preCommitWaiver.waiverId,
			queuedEntryId,
		};
	}

	/**
	 * Queue the other full-access runs of a job once that job is approved, so one
	 * answer covers all of them. Each run passes the normal policy check again
	 * when it starts, and the new waiver is what lets it through.
	 */
	private releaseCoveredEscalations(
		db: Database.Database,
		approved: CuePendingEscalationRecord,
		waiver: CueWaiverRecord
	): void {
		const approvedCtx = parseDispatchContext(approved.dispatchContextJson);
		if (approvedCtx.guardKind !== 'unattended_full_access') return;
		const policySessionId = resolvePolicySessionId(approved.sessionId, approvedCtx);
		const resolvedAt = this.now();
		const siblings = listPendingEscalationRows(
			{
				status: 'pending',
				unexpiredAt: resolvedAt,
				subscriptionName: approved.subscriptionName,
				policyId: approved.policyId,
			},
			db
		);
		for (const row of siblings) {
			const dispatchCtx = parseDispatchContext(row.dispatchContextJson);
			if (
				row.subscriptionHash !== approved.subscriptionHash ||
				resolvePolicySessionId(row.sessionId, dispatchCtx) !== policySessionId ||
				resolvePolicyProjectRoot(dispatchCtx) !== resolvePolicyProjectRoot(approvedCtx)
			) {
				continue;
			}
			const queueRecord = buildEscalationQueueRecord(
				row,
				dispatchCtx,
				waiver,
				resolvedAt,
				undefined,
				{ allowGuardBypass: false }
			);
			try {
				const released = db.transaction(() => {
					const { changes } = db
						.prepare(
							`UPDATE cue_pending_escalations
							 SET status = 'approved', policy_receipt_id = ?, resolved_at = ?
							 WHERE escalation_id = ? AND status = 'pending' AND expires_at > ?`
						)
						.run(waiver.receiptId, resolvedAt, row.escalationId, resolvedAt);
					if (changes !== 1) return false;
					insertQueuedEventIfAbsent(queueRecord, db);
					return true;
				})();
				if (!released) continue;
			} catch (err) {
				// The run stays in the list, so the user can still approve it by itself.
				void captureException(err, {
					operation: 'cue.escalation.releaseCovered',
					extra: { escalationId: row.escalationId, waiverId: waiver.waiverId },
				});
				continue;
			}
			this.notifyEscalationResolved({
				escalationId: row.escalationId,
				status: 'approved',
				policyReceiptId: waiver.receiptId,
			});
			if (this.isDraining()) continue;
			try {
				this.onApprovedQueued?.({
					sessionId: row.sessionId,
					...(dispatchCtx.dispatchPolicy?.sourceSessionId
						? { sourceSessionId: dispatchCtx.dispatchPolicy.sourceSessionId }
						: {}),
					queueRowId: queueRecord.id,
					escalationId: row.escalationId,
					policyId: row.policyId,
					subscriptionName: row.subscriptionName,
					chainRootId: dispatchCtx.chainRootId,
					waiverId: waiver.waiverId,
					policyReceiptId: waiver.receiptId,
				});
			} catch {
				/* live drain nudge is best-effort; queue row is already durable */
			}
		}
	}

	private readMirrorRevocationState(
		db: Database.Database,
		waiverId: string
	): { revokedAt: number | null; revokedBy?: string; revokeReason?: string } | null {
		const row = db
			.prepare(`SELECT revoked_at, record_json FROM cue_policy_waivers WHERE waiver_id = ?`)
			.get(waiverId) as { revoked_at: number | null; record_json: string } | undefined;
		if (!row) return null;
		let revokedBy: string | undefined;
		let revokeReason: string | undefined;
		let jsonRevokedAt: number | null = null;
		try {
			const parsed = JSON.parse(row.record_json) as Partial<CueWaiverRecord>;
			if (typeof parsed.revokedAt === 'number') jsonRevokedAt = parsed.revokedAt;
			if (typeof parsed.revokedBy === 'string') revokedBy = parsed.revokedBy;
			if (typeof parsed.revokeReason === 'string') revokeReason = parsed.revokeReason;
		} catch {
			/* ignore malformed record_json; column value still authoritative */
		}
		return {
			revokedAt: row.revoked_at ?? jsonRevokedAt,
			...(revokedBy !== undefined ? { revokedBy } : {}),
			...(revokeReason !== undefined ? { revokeReason } : {}),
		};
	}

	private stripGuardBypassInQueueRow(
		db: Database.Database,
		queueRowId: string,
		escalationId: string
	): void {
		try {
			const qRow = db
				.prepare(`SELECT event_json FROM cue_event_queue WHERE id = ?`)
				.get(queueRowId) as { event_json: string } | undefined;
			if (!qRow) return;
			const parsedEvent = JSON.parse(qRow.event_json) as CueEvent;
			const payload =
				parsedEvent && parsedEvent.payload && typeof parsedEvent.payload === 'object'
					? (parsedEvent.payload as Record<string, unknown>)
					: null;
			if (!payload || payload.approvedGuardKind === undefined) return;
			const { approvedGuardKind: _stripped, ...restPayload } = payload;
			const sanitizedEvent = {
				...parsedEvent,
				payload: restPayload,
			};
			updateQueuedEventJson(queueRowId, JSON.stringify(sanitizedEvent), db);
		} catch (err) {
			void captureException(err, {
				operation: 'cue.escalation.stripInactiveGuardBypass',
				extra: { escalationId, queueRowId },
			});
		}
	}

	private commitPhase3Transaction(
		db: Database.Database,
		row: CuePendingEscalationRecord,
		waiver: CueWaiverRecord,
		queueRecord: CueQueuedEventRecord,
		resolvedAt: number,
		options: { mirrorWaiver?: boolean } = {}
	): { rowId: number; mirrorRevoked: boolean } {
		return db.transaction(() => {
			let effectiveWaiver = waiver;
			let effectiveQueueRecord = queueRecord;
			let mirrorRevoked = waiver.revokedAt !== null;

			// Never reinstate a waiver that was already revoked in cue_policy_waivers.
			const existingMirror = this.readMirrorRevocationState(db, waiver.waiverId);
			if (existingMirror && existingMirror.revokedAt !== null) {
				mirrorRevoked = true;
				if (effectiveWaiver.revokedAt === null) {
					effectiveWaiver = {
						...effectiveWaiver,
						revokedAt: existingMirror.revokedAt,
						...(existingMirror.revokedBy !== undefined
							? { revokedBy: existingMirror.revokedBy }
							: {}),
						...(existingMirror.revokeReason !== undefined
							? { revokeReason: existingMirror.revokeReason }
							: {}),
					};
				}
			}

			if (mirrorRevoked) {
				effectiveQueueRecord = stripGuardBypassFromQueueRecord(effectiveQueueRecord);
			}

			if (options.mirrorWaiver !== false) {
				upsertCuePolicyWaiverRow(effectiveWaiver, db);
			}
			const updated = db
				.prepare(
					`UPDATE cue_pending_escalations
					 SET status = 'approved', policy_receipt_id = ?, resolved_at = ?
					 WHERE escalation_id = ? AND status = 'approving'`
				)
				.run(effectiveWaiver.receiptId, resolvedAt, row.escalationId);
			if (updated.changes !== 1) {
				throw new CuePolicyError(
					'CUE_ESCALATION_CONFLICT',
					`Escalation "${row.escalationId}" left 'approving' state before Phase 3 commit.`
				);
			}
			const insertRes = insertQueuedEventIfAbsent(effectiveQueueRecord, db);
			return { rowId: insertRes.rowId, mirrorRevoked };
		})();
	}

	/**
	 * Abort a parked escalation via its single-use `correlationToken`.
	 * Safe to invoke from Desktop UI, local CLI, or remote web-desktop.
	 */
	async abortEscalation(input: CueEscalationAbortInput): Promise<CueEscalationResolveResult> {
		const db = this.requireDb();
		const now = this.now();
		const row = this.loadPendingEscalationForResolution(
			db,
			input.escalationId,
			input.correlationToken,
			now
		);

		const changes = db
			.prepare(
				`UPDATE cue_pending_escalations
				 SET status = 'aborted', resolved_at = ?
				 WHERE escalation_id = ?
				   AND correlation_token = ?
				   AND status = 'pending'
				   AND expires_at > ?`
			)
			.run(now, row.escalationId, row.correlationToken, now).changes;

		if (changes !== 1) {
			this.throwEscalationCasConflict(db, row.escalationId);
		}

		const abortDispatchCtx = parseDispatchContext(row.dispatchContextJson);
		const abortPolicySessionId = resolvePolicySessionId(row.sessionId, abortDispatchCtx);
		const policyReceiptId = await this.appendBestEffortAudit({
			kind: 'escalation_aborted',
			policyId: row.policyId,
			tier: row.tier,
			chokePoint: 'escalation-resolve',
			actorSurface: input.actorSurface,
			escalationId: row.escalationId,
			sessionId: abortPolicySessionId,
			subscriptionName: row.subscriptionName,
			details: {
				reason: input.reason?.trim() || `Aborted via ${input.actorSurface}`,
				...(abortPolicySessionId !== row.sessionId ? { targetSessionId: row.sessionId } : {}),
			},
		});
		if (policyReceiptId) {
			try {
				db.prepare(
					`UPDATE cue_pending_escalations SET policy_receipt_id = ? WHERE escalation_id = ?`
				).run(policyReceiptId, row.escalationId);
			} catch {
				/* best-effort receipt link on abort */
			}
		}

		this.notifyEscalationResolved({
			escalationId: row.escalationId,
			status: 'aborted',
			...(policyReceiptId ? { policyReceiptId } : {}),
		});

		return {
			ok: true,
			escalationId: row.escalationId,
			status: 'aborted',
			...(policyReceiptId ? { policyReceiptId } : {}),
		};
	}

	private async hasApprovalAudit(
		service: CuePolicyService,
		escalationId: string,
		waiverId: string,
		policyId: string
	): Promise<boolean> {
		let cursor: string | undefined;
		for (;;) {
			const page = await service.listAudit({
				kind: 'escalation_approved',
				policyId,
				limit: 100,
				cursor,
			});
			if (page.events.some((ev) => ev.escalationId === escalationId && ev.waiverId === waiverId)) {
				return true;
			}
			if (!page.nextCursor) return false;
			cursor = page.nextCursor;
		}
	}

	/**
	 * Find a granted waiver that already covers a runtime cost-cap or rate-limit
	 * hit, so the engine can lift the guard instead of parking an escalation
	 * (issue #2381). Only timed waivers count: a `once` waiver belongs to an
	 * approval, and an untimed scope cannot back a lift that must end. The
	 * evaluation skips both kinds before it picks a match, so an untimed waiver
	 * listed first cannot hide a timed one.
	 */
	async findGuardWaiver(input: {
		policyId: string;
		sessionId: string;
		subscriptionName: string;
		pipelineName?: string;
		projectRoot?: string;
	}): Promise<{ waiverId: string; expiresAt: number } | null> {
		let service: CuePolicyService;
		try {
			service = await this.resolvePolicyService();
		} catch {
			return null;
		}
		const digests = input.projectRoot
			? savedSubscriptionDigests(service, input.policyId, input.projectRoot, input.subscriptionName)
			: {};
		const decision = await service.evaluateAction({
			policyId: input.policyId,
			chokePoint: 'execute',
			timedWaiversOnly: true,
			sessionId: input.sessionId,
			subscriptionName: input.subscriptionName,
			...(input.pipelineName ? { pipelineName: input.pipelineName } : {}),
			...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
			...digests,
		});
		if (!decision.allowed) return null;
		const now = this.now();
		for (const applied of decision.evaluation.appliedWaivers) {
			if (applied.expiresAt === null || applied.expiresAt <= now) continue;
			return { waiverId: applied.waiverId, expiresAt: applied.expiresAt };
		}
		return null;
	}

	/**
	 * Verify at admission time whether an escalation-approved queued run's guard
	 * bypass is still backed by an active (unrevoked, unexpired) waiver.
	 * Preserves the queued run itself: returning `false` routes the run through
	 * normal runtime-guard admission rather than bypassing guards or deleting it.
	 */
	isGuardBypassActive(info: {
		escalationId?: string;
		waiverId?: string;
		approvedWaiverExpiresAt?: number;
	}): boolean {
		if (info.escalationId && this.inactiveGuardBypassEscalationIds.has(info.escalationId)) {
			return false;
		}
		const now = this.now();
		if (typeof info.approvedWaiverExpiresAt === 'number' && info.approvedWaiverExpiresAt <= now) {
			return false;
		}
		if (info.waiverId) {
			const db = this.getDb();
			if (!db) {
				return false;
			}
			try {
				const row = db
					.prepare(`SELECT revoked_at, expires_at FROM cue_policy_waivers WHERE waiver_id = ?`)
					.get(info.waiverId) as
					| { revoked_at: number | null; expires_at: number | null }
					| undefined;
				if (!row) return false;
				if (row.revoked_at !== null) return false;
				if (row.expires_at !== null && row.expires_at <= now) return false;
				return true;
			} catch (err) {
				void captureException(err, {
					operation: 'cue.escalation.isGuardBypassActive',
					extra: {
						escalationId: info.escalationId,
						waiverId: info.waiverId,
					},
				});
				return false;
			}
		}
		return true;
	}

	private getActiveRecoveredWaiverLifetime(
		waiver: CueWaiverRecord | null,
		now: number
	): { active: true; durationMs?: number; expiresAt?: number } | { active: false } {
		if (!waiver) return { active: false };
		if (waiver.revokedAt !== null) return { active: false };
		if (waiver.expiresAt !== null) {
			if (waiver.expiresAt <= now) return { active: false };
			return {
				active: true,
				durationMs: Math.max(1, waiver.expiresAt - now),
				expiresAt: waiver.expiresAt,
			};
		}
		return { active: true };
	}

	private async resolveRecoveredQueueWaiver(
		service: CuePolicyService,
		db: Database.Database,
		escalationId: string,
		policyId: string,
		waiverId: string | undefined,
		policyReceiptId: string
	): Promise<CueWaiverRecord | null> {
		let waiver: CueWaiverRecord | null = null;
		if (waiverId) {
			waiver = await service.getLedgerWaiver(waiverId);
		} else {
			const escRow = getPendingEscalation(escalationId, db);
			if (escRow) {
				const candidateWaiverId =
					escRow.pendingWaiverId ??
					computeDeterministicEscalationWaiverId(escRow.escalationId, escRow.correlationToken);
				waiver = await service.getLedgerWaiver(candidateWaiverId);
			}
			if (!waiver && policyReceiptId) {
				const candidates = await service.listWaivers({
					...(policyId ? { policyId } : {}),
				});
				waiver = candidates.find((w) => w.receiptId === policyReceiptId) ?? null;
			}
		}
		if (!waiver) return null;
		if (policyReceiptId && waiver.receiptId !== policyReceiptId) return null;
		return waiver;
	}

	private applyRecoveredOverride(info: CueEscalationApprovedQueueInfo): void {
		if (this.appliedRecoveredEscalationIds.has(info.escalationId)) return;
		this.appliedRecoveredEscalationIds.add(info.escalationId);
		const recoveredInfo: CueEscalationApprovedQueueInfo = {
			...info,
			applyOverrideOnly: true,
		};
		try {
			if (this.onApplyRuntimeOverride) {
				this.onApplyRuntimeOverride(recoveredInfo);
			} else if (!this.isDraining()) {
				this.onApprovedQueued?.(recoveredInfo);
			}
		} catch {
			/* best-effort runtime override re-application during recovery */
		}
	}

	/**
	 * Startup crash recovery (`PM-03`): inspect any rows stuck in `'approving'`
	 * from a prior process crash and reconcile deterministically against
	 * `policy-receipts.sqlite`:
	 * - If the ledger holds `pending_waiver_id`, repair any missing `escalation_approved`
	 *   audit entry idempotently, complete Phase 3 (mirror waiver + mark `'approved'` +
	 *   insert into `cue_event_queue`), and re-apply the stored runtime override effect
	 *   only if the saved waiver is still active (passing its remaining lifetime).
	 * - Otherwise revert to `'pending'` (or `'expired'` if `expires_at <= now`).
	 * Also re-applies runtime overrides for already-approved queued runs awaiting
	 * startup restore (gated on an active, unrevoked, unexpired ledger waiver)
	 * and expires any stale `'pending'` rows.
	 */
	async reconcileInFlight(): Promise<CueEscalationReconcileSummary> {
		const db = this.getDb();
		if (!db) return { completed: 0, reverted: 0, expired: 0 };

		const now = this.now();
		const inFlight = listPendingEscalationRows({ status: 'approving' }, db);
		let completed = 0;
		let reverted = 0;
		let expired = 0;
		let resolvedService: CuePolicyService | null = null;
		const getService = async (): Promise<CuePolicyService> => {
			if (!resolvedService) {
				resolvedService = await this.resolvePolicyService();
			}
			return resolvedService;
		};

		if (inFlight.length > 0) {
			const service = await getService();
			for (const row of inFlight) {
				const pendingWaiverId =
					row.pendingWaiverId ??
					computeDeterministicEscalationWaiverId(row.escalationId, row.correlationToken);
				try {
					const initialLedgerWaiver = await service.getLedgerWaiver(pendingWaiverId);
					if (initialLedgerWaiver) {
						const dispatchCtx = parseDispatchContext(row.dispatchContextJson);
						const policySessionId = resolvePolicySessionId(row.sessionId, dispatchCtx);

						// If Phase 2 committed the waiver but failed before appending the
						// `escalation_approved` audit record, repair it idempotently before Phase 3.
						const auditExists = await this.hasApprovalAudit(
							service,
							row.escalationId,
							initialLedgerWaiver.waiverId,
							row.policyId
						);
						if (!auditExists) {
							await this.appendApprovalAudit(
								service,
								row,
								initialLedgerWaiver,
								policySessionId,
								initialLedgerWaiver.actorSurface,
								initialLedgerWaiver.overrideValue,
								{ repairedOnReconcile: true }
							);
						}

						// Re-read the authoritative ledger waiver AFTER all async awaits
						// (`hasApprovalAudit` / `appendPolicyAudit`) and before Phase 3 commit so a
						// concurrent `revokeWaiver` is never overwritten with a stale snapshot.
						const preCommitLedgerWaiver = await service.getLedgerWaiver(pendingWaiverId);
						const ledgerWaiver = preCommitLedgerWaiver ?? initialLedgerWaiver;
						const applyNow = this.now();
						const preCommitStatus = this.getActiveRecoveredWaiverLifetime(
							preCommitLedgerWaiver,
							applyNow
						);
						const queueRecord = buildEscalationQueueRecord(
							row,
							dispatchCtx,
							ledgerWaiver,
							applyNow,
							ledgerWaiver.overrideValue,
							{ allowGuardBypass: preCommitStatus.active }
						);
						const phase3 = this.commitPhase3Transaction(
							db,
							row,
							ledgerWaiver,
							queueRecord,
							applyNow,
							{ mirrorWaiver: preCommitLedgerWaiver !== null }
						);
						completed++;

						// Cross-store verification: `policy-receipts.sqlite` and `cue.db` are separate
						// stores, so re-read the authoritative ledger AFTER Phase 3 commits and BEFORE
						// applying any runtime override. If revoked/inactive, immediately sync the
						// revocation into `cue.db`, strip the queued guard bypass, and skip override.
						let postCommitWaiver: CueWaiverRecord | null;
						try {
							postCommitWaiver = await service.getLedgerWaiver(pendingWaiverId);
						} catch (err) {
							void captureException(err, {
								operation: 'cue.escalation.reconcilePostCommitWaiver',
								extra: { escalationId: row.escalationId, waiverId: pendingWaiverId },
							});
							postCommitWaiver = null;
						}
						let mirrorNowRevoked = phase3.mirrorRevoked;
						if (!mirrorNowRevoked) {
							try {
								mirrorNowRevoked =
									this.readMirrorRevocationState(db, pendingWaiverId)?.revokedAt != null;
							} catch (err) {
								void captureException(err, {
									operation: 'cue.escalation.reconcilePostCommitMirrorCheck',
									extra: { escalationId: row.escalationId, waiverId: pendingWaiverId },
								});
								mirrorNowRevoked = true;
							}
						}
						const postCommitNow = this.now();
						const postCommitStatus = mirrorNowRevoked
							? ({ active: false } as const)
							: this.getActiveRecoveredWaiverLifetime(postCommitWaiver, postCommitNow);

						// Re-apply the stored runtime override effect only while the saved waiver
						// remains active (not revoked and not expired), using its absolute expiry.
						if (postCommitStatus.active && postCommitWaiver) {
							const parsedQueuedEvent = JSON.parse(queueRecord.eventJson) as CueEvent;
							const storedOverride =
								parsedQueuedEvent.payload && typeof parsedQueuedEvent.payload === 'object'
									? (parsedQueuedEvent.payload as Record<string, unknown>).policyOverrideValue
									: undefined;
							this.applyRecoveredOverride({
								sessionId: row.sessionId,
								...(dispatchCtx.dispatchPolicy?.sourceSessionId
									? { sourceSessionId: dispatchCtx.dispatchPolicy.sourceSessionId }
									: {}),
								queueRowId: queueRecord.id,
								escalationId: row.escalationId,
								policyId: row.policyId,
								subscriptionName: row.subscriptionName,
								guardKind: dispatchCtx.guardKind,
								chainRootId: dispatchCtx.chainRootId,
								overrideValue: storedOverride ?? postCommitWaiver.overrideValue,
								...(postCommitStatus.durationMs !== undefined
									? { durationMs: postCommitStatus.durationMs }
									: {}),
								...(postCommitStatus.expiresAt !== undefined
									? { expiresAt: postCommitStatus.expiresAt }
									: {}),
								waiverId: postCommitWaiver.waiverId,
								policyReceiptId: postCommitWaiver.receiptId,
							});
						} else {
							if (postCommitWaiver && postCommitWaiver.revokedAt !== null) {
								try {
									upsertCuePolicyWaiverRow(postCommitWaiver, db);
								} catch (err) {
									void captureException(err, {
										operation: 'cue.escalation.syncRevokedWaiverMirror',
										extra: { escalationId: row.escalationId, waiverId: pendingWaiverId },
									});
								}
							}
							this.inactiveGuardBypassEscalationIds.add(row.escalationId);
							this.appliedRecoveredEscalationIds.add(row.escalationId);
							this.stripGuardBypassInQueueRow(db, queueRecord.id, row.escalationId);
						}

						try {
							this.onEscalationResolved?.({
								escalationId: row.escalationId,
								status: 'approved',
								policyReceiptId: ledgerWaiver.receiptId,
							});
						} catch {
							/* best-effort */
						}
					} else if (row.expiresAt <= now) {
						db.prepare(
							`UPDATE cue_pending_escalations
							 SET status = 'expired', pending_waiver_id = NULL, resolved_at = ?
							 WHERE escalation_id = ? AND status = 'approving'`
						).run(now, row.escalationId);
						expired++;
						try {
							this.onEscalationResolved?.({
								escalationId: row.escalationId,
								status: 'expired',
							});
						} catch {
							/* best-effort */
						}
					} else {
						db.prepare(
							`UPDATE cue_pending_escalations
							 SET status = 'pending', pending_waiver_id = NULL
							 WHERE escalation_id = ? AND status = 'approving'`
						).run(row.escalationId);
						reverted++;
					}
				} catch (err) {
					void captureException(err, {
						operation: 'cue.escalation.reconcileApprovingRow',
						extra: { escalationId: row.escalationId, waiverId: pendingWaiverId },
					});
					continue;
				}
			}
		}

		// Also re-apply runtime override effects for any already-approved escalation
		// queue rows still pending startup restore (e.g. crash after Phase 3 commit),
		// gated on an active, unrevoked, unexpired ledger waiver with remaining TTL.
		try {
			const pendingApprovedRows = db
				.prepare(
					`SELECT id, session_id, subscription_name, event_json, chain_root_id
					 FROM cue_event_queue
					 WHERE id LIKE 'esc-q-%'`
				)
				.all() as Array<{
				id: string;
				session_id: string;
				subscription_name: string;
				event_json: string;
				chain_root_id: string | null;
			}>;
			if (pendingApprovedRows.length > 0) {
				const service = await getService();
				for (const qRow of pendingApprovedRows) {
					let parsedEvent: CueEvent | null = null;
					try {
						parsedEvent = JSON.parse(qRow.event_json) as CueEvent;
					} catch {
						parsedEvent = null;
					}
					const payload =
						parsedEvent && parsedEvent.payload && typeof parsedEvent.payload === 'object'
							? (parsedEvent.payload as Record<string, unknown>)
							: null;
					if (!payload || payload.escalationApproved !== true) continue;
					const escalationId =
						typeof payload.approvedEscalationId === 'string'
							? payload.approvedEscalationId
							: qRow.id.slice('esc-q-'.length);
					if (this.appliedRecoveredEscalationIds.has(escalationId)) continue;
					const policyId = typeof payload.policyId === 'string' ? payload.policyId : '';
					const policyReceiptId =
						typeof payload.policyReceiptId === 'string' ? payload.policyReceiptId : '';
					const waiverId =
						typeof payload.waiverId === 'string' && payload.waiverId.length > 0
							? payload.waiverId
							: undefined;
					let ledgerWaiver: CueWaiverRecord | null;
					try {
						ledgerWaiver = await this.resolveRecoveredQueueWaiver(
							service,
							db,
							escalationId,
							policyId,
							waiverId,
							policyReceiptId
						);
					} catch (err) {
						void captureException(err, {
							operation: 'cue.escalation.reconcileQueueWaiver',
							extra: { escalationId, queueRowId: qRow.id, policyId },
						});
						continue;
					}
					const applyNow = this.now();
					let mirrorRevoked = false;
					if (ledgerWaiver) {
						try {
							mirrorRevoked =
								this.readMirrorRevocationState(db, ledgerWaiver.waiverId)?.revokedAt != null;
						} catch (err) {
							void captureException(err, {
								operation: 'cue.escalation.reconcileQueueMirrorCheck',
								extra: { escalationId, waiverId: ledgerWaiver.waiverId },
							});
							mirrorRevoked = true;
						}
					}
					const waiverStatus = mirrorRevoked
						? ({ active: false } as const)
						: this.getActiveRecoveredWaiverLifetime(ledgerWaiver, applyNow);
					if (!waiverStatus.active || !ledgerWaiver) {
						if (ledgerWaiver && ledgerWaiver.revokedAt !== null) {
							try {
								upsertCuePolicyWaiverRow(ledgerWaiver, db);
							} catch (err) {
								void captureException(err, {
									operation: 'cue.escalation.syncRevokedWaiverMirror',
									extra: { escalationId, waiverId: ledgerWaiver.waiverId },
								});
							}
						}
						this.inactiveGuardBypassEscalationIds.add(escalationId);
						this.appliedRecoveredEscalationIds.add(escalationId);
						// Preserve the committed approval and queued run, but strip any stale
						// guard-bypass marker so admission enforces normal runtime guards.
						this.stripGuardBypassInQueueRow(db, qRow.id, escalationId);
						continue;
					}
					const rawDispatchPolicy = (parsedEvent as unknown as Record<string, unknown> | null)?.[
						DISPATCH_POLICY_KEY
					];
					const sourceSessionId =
						rawDispatchPolicy &&
						typeof rawDispatchPolicy === 'object' &&
						typeof (rawDispatchPolicy as CueDispatchPolicyContext).sourceSessionId === 'string'
							? (rawDispatchPolicy as CueDispatchPolicyContext).sourceSessionId
							: undefined;
					const guardKind =
						typeof payload.approvedGuardKind === 'string'
							? (payload.approvedGuardKind as CueEscalationGuardKind)
							: undefined;
					const overrideValue = payload.policyOverrideValue;
					this.applyRecoveredOverride({
						sessionId: qRow.session_id,
						...(sourceSessionId ? { sourceSessionId } : {}),
						queueRowId: qRow.id,
						escalationId,
						policyId,
						subscriptionName: qRow.subscription_name,
						guardKind,
						chainRootId: qRow.chain_root_id ?? undefined,
						overrideValue,
						...(waiverStatus.durationMs !== undefined
							? { durationMs: waiverStatus.durationMs }
							: {}),
						...(waiverStatus.expiresAt !== undefined ? { expiresAt: waiverStatus.expiresAt } : {}),
						waiverId: ledgerWaiver.waiverId,
						policyReceiptId: policyReceiptId || ledgerWaiver.receiptId,
					});
				}
			}
		} catch {
			/* queue table may be absent in minimal unit tests */
		}

		expired += this.expireStale(now);
		return { completed, reverted, expired };
	}
}
