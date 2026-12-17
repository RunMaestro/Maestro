/**
 * Local Run Ledger Sync, Telemetry Unification, Task Session Projection, and Diagram Export
 * operations extracted from `CrewService`.
 *
 * 100% Electron-free. Enforces compartment walls and deterministic task graph projection.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
	buildBoardRosterKindMap,
	buildCrewHandleResolverContext,
	classifyBoardPostForTelemetry,
	formatTierBBoardLocalRunId,
} from '../../../shared/crew/handleResolver';
import type {
	CrewDiagramExportRequest,
	CrewDiagramExportResult,
	CrewTaskGraphRequest,
	CrewTasksFilter,
} from '../../../shared/crew/ipc';
import type { CrewGraphModel, CrewTaskSession } from '../../../shared/crew/types';
import { isMacOS, isWindows } from '../../../shared/platformDetection';
import type { CrewLocalPersonaRunRow } from '../crew-cache-db';
import { resolveCrewConfigDir, type CrewLedgerSnapshot } from '../crew-ledger-types';
import { round2 } from '../crew-math-utils';
import { resolveCrewGraphTaskStatus } from '../crew-service-helpers';
import { redactCrewText } from '../dlp-redactor';
import {
	exportCrewGraphToMermaid,
	exportCrewGraphToSvg,
	projectCrewTaskGraph,
} from '../projection-engine';
import {
	computeEffectiveVerifiedValue,
	unifyCrewTelemetry,
	type UnifierWorkspaceInput,
	type UnifyCrewTelemetryOutput,
} from '../unifier';
import type { CrewServiceContext } from './crew-service-context';

/**
 * Stable 16-hex identifier derived from the canonical active `$CREW_CONFIG_DIR` path so switching
 * `configDirOverride` namespaces Tier A cache rows cleanly without cross-config ID collisions.
 */
export function getActiveLedgerSourceKeyOp(ctx: CrewServiceContext): string {
	const resolvedConfigDir = resolveCrewConfigDir(ctx.getEffectiveConfigDirOverride() ?? undefined);
	let canonicalDir = path.resolve(resolvedConfigDir);
	try {
		canonicalDir = fs.realpathSync(canonicalDir);
	} catch {
		// Directory may not exist yet
	}
	const normalizedPath = isWindows() || isMacOS() ? canonicalDir.toLowerCase() : canonicalDir;
	return crypto.createHash('sha256').update(normalizedPath).digest('hex').slice(0, 16);
}

function computeLocalRunSyncFingerprint(ctx: CrewServiceContext): string {
	const ledgerSourceKey = getActiveLedgerSourceKeyOp(ctx);
	const cachedLedger = ctx.getCachedLedger();
	const ledgerKey = cachedLedger
		? `${cachedLedger.ledgerStatus}:${cachedLedger.queriedAtMs}:${cachedLedger.personaRunStats.length}`
		: 'none';
	const cachedMaestroStats = ctx.getCachedMaestroStats();
	const statsKey = cachedMaestroStats
		? `${cachedMaestroStats.status}:${cachedMaestroStats.conservation.totalQueryEventsRead}:${cachedMaestroStats.attributedTurns.length}:${cachedMaestroStats.conservation.attributedTokens}`
		: 'none';
	return `${ctx.cacheDb.path}|${ledgerSourceKey}|${ledgerKey}|${ctx.getLastWorkspaceTargetsKey()}|${ctx.getLastWorkspaceFsStamp()}|${statsKey}`;
}

/**
 * Persist every observed run across Tier A (injected in-memory ledger snapshots), Tier B
 * (FlashMob `wave-telemetry.sqlite` & `board.md`), and Tier C (Maestro `stats.db` attributed turns)
 * into local `crew_persona_runs_local` in a single batched SQLite transaction, skipping redundant
 * re-syncs when inputs are unchanged.
 */
export function syncLocalRunLedgerOp(
	ctx: CrewServiceContext,
	force = false,
	requestedEnclaveId: string | null = null
): void {
	if (ctx.readOnly || !ctx.cacheDb.isOpen()) return;
	// Never write enclave-scoped runs into the shared commercial local run cache.
	if (requestedEnclaveId !== null) return;
	const commercialLedger = ctx.getLedgerForCompartment(null);
	const fingerprint = computeLocalRunSyncFingerprint(ctx);
	if (!force && ctx.getLastLocalRunSyncFingerprint() === fingerprint) {
		return;
	}
	const nowMs = ctx.now();
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(commercialLedger);
	const isCommercialWorkspace = (wsHash: string): boolean =>
		ctx.isWorkspaceAllowedForCompartment(wsHash, null, wsEnclaveMeta);
	const batch: CrewLocalPersonaRunRow[] = [];

	// 1. Tier A (injected in-memory ledger snapshot, commercial compartment only)
	const ledgerSourceKey = getActiveLedgerSourceKeyOp(ctx);
	if (commercialLedger.ledgerStatus === 'connected' && commercialLedger.activeEnclaveId === null) {
		const effortsById = new Map(commercialLedger.efforts.map((e) => [e.effortId, e]));
		const runsById = new Map(commercialLedger.runs.map((r) => [r.runId, r]));

		for (const stat of commercialLedger.personaRunStats) {
			const personaId = stat.personaId.trim().toLowerCase();
			if (!personaId) continue;
			const effort = stat.effortId ? effortsById.get(stat.effortId) : undefined;
			if (effort?.enclaveId) continue;
			const linkedRun = stat.runId ? runsById.get(stat.runId) : undefined;
			const workflowMode: 'standard' | 'fast' =
				stat.workflowMode === 'fast' || linkedRun?.workflowMode === 'fast' ? 'fast' : 'standard';
			const effectiveVv = computeEffectiveVerifiedValue({
				valueScore: stat.effectiveVerifiedValueVv || stat.rawVerifiedValueVv,
				gatePassed: stat.gatePassed,
				acceptedBy: stat.acceptedBy,
				isRetryChurn: stat.isRetryChurn,
				workflowMode,
			});
			const wsHash = effort?.workspaceHash ?? 'ledger-workspace';
			if (!isCommercialWorkspace(wsHash)) continue;
			const wsLabel = effort?.workspaceLabel ?? 'Workspace';
			const localRunId = `tierA:${ledgerSourceKey}:${stat.statId}`;
			batch.push({
				localRunId,
				taskId: stat.runId ?? stat.effortId,
				idempotencyKey: stat.idempotencyKey ?? localRunId,
				personaId,
				enclaveId: null,
				workspaceHash: wsHash,
				workspaceLabel: wsLabel,
				effortId: stat.effortId,
				effortLabel: effort?.title ?? '',
				flashmobSlug: null,
				sliceId: stat.sliceId ?? linkedRun?.sliceId ?? null,
				summary: stat.currentFocus || effort?.title || 'Crew Ledger Run',
				sourceTier: 'A',
				workflowMode,
				acceptedBy: stat.acceptedBy,
				tokensInput: stat.tokensInput,
				tokensOutput: stat.tokensOutput,
				tokensCacheRead: stat.tokensCacheRead,
				tokensCacheWrite: stat.tokensCacheWrite,
				costUsd: stat.costUsd,
				durationMs:
					linkedRun?.endedAtMs && linkedRun.startedAtMs
						? Math.max(0, linkedRun.endedAtMs - linkedRun.startedAtMs)
						: 0,
				verifiedValueVv: effectiveVv,
				gatePassed: stat.gatePassed,
				isRetryChurn: stat.isRetryChurn,
				bloatCutUsd: stat.bloatCutUsd,
				slicesVerified: stat.slicesVerified,
				frictionRemoved: stat.frictionRemoved,
				vectorsBlocked: stat.vectorsBlocked,
				invariantsLocked: 0,
				rootCausesResolved: 0,
				liveGlassProofs: 0,
				openCriticalRisks: stat.openCriticalRisks,
				receiptsJson: '[]',
				createdAtMs: stat.createdAtMs || nowMs,
			});
		}
	}

	// 2. Tier B (FlashMob workspaces: wave-telemetry.sqlite + verified board.md posts)
	const commercialWorkspaces = ctx
		.getCachedWorkspaces()
		.filter((ws) => isCommercialWorkspace(ws.workspaceHash));
	const handleResolverCtx = commercialWorkspaces.some((ws) => ws.boards.length > 0)
		? buildCrewHandleResolverContext({
				knownPersonas: ctx.loadKnownPersonaDescriptors(),
			})
		: null;

	for (const ws of commercialWorkspaces) {
		const boardBySlug = new Map(ws.boards.map((b) => [b.slug, b]));
		const coveredBoardSlugs = new Set<string>();

		for (const ev of ws.waveTelemetry) {
			const personaId = ev.personaId.trim().toLowerCase();
			if (!personaId) continue;
			coveredBoardSlugs.add(ev.flashmobSlug);
			const board = boardBySlug.get(ev.flashmobSlug);
			const boardGatesOk = board
				? board.auditGates.disjointOwnership !== 'fail' &&
					board.auditGates.verified1to4 !== 'fail' &&
					board.auditGates.idempotentBoard !== 'fail'
				: true;
			const checkerIsDistinct =
				ev.checkerHandle !== null && ev.checkerHandle.trim().toLowerCase() !== personaId;
			const slicePassed = ev.checkerVerdict === 'pass' && checkerIsDistinct && boardGatesOk;
			const explicitPost = board?.posts.find(
				(p) =>
					p.explicitVvAward !== null &&
					(p.from.toLowerCase().includes(personaId) || p.to.toLowerCase().includes(personaId))
			);
			const vv =
				slicePassed && explicitPost?.explicitVvAward && ev.retryCount === 0
					? explicitPost.explicitVvAward.vv
					: 0;
			const localRunId = `tierB:wave:${ws.workspaceHash}:${ev.flashmobSlug}:${ev.sliceId}:w${ev.waveNumber}:${personaId}`;
			batch.push({
				localRunId,
				taskId: `${ws.workspaceHash}:${ev.flashmobSlug}`,
				idempotencyKey: localRunId,
				personaId,
				workspaceHash: ws.workspaceHash,
				workspaceLabel: ws.workspaceLabel,
				effortId: `flashmob:${ev.flashmobSlug}`,
				effortLabel: board?.plan?.title ?? ev.flashmobSlug,
				flashmobSlug: ev.flashmobSlug,
				sliceId: ev.sliceId || null,
				summary: `FlashMob ${ev.flashmobSlug} slice ${ev.sliceId}`,
				sourceTier: 'B',
				workflowMode: 'standard',
				acceptedBy: explicitPost?.explicitVvAward?.acceptedBy ?? null,
				tokensInput: ev.tokensInput,
				tokensOutput: ev.tokensOutput,
				tokensCacheRead: ev.tokensCacheRead,
				tokensCacheWrite: 0,
				costUsd: ev.estimatedCostUsd,
				durationMs: Math.max(0, ev.latencyMs),
				verifiedValueVv: vv,
				gatePassed: slicePassed,
				isRetryChurn: ev.retryCount > 0,
				bloatCutUsd: 0,
				slicesVerified: slicePassed ? 1 : 0,
				frictionRemoved: 0,
				vectorsBlocked: 0,
				invariantsLocked: 0,
				rootCausesResolved: 0,
				liveGlassProofs: 0,
				openCriticalRisks: 0,
				receiptsJson: '[]',
				createdAtMs: ev.recordedAtMs || nowMs,
			});
		}

		// Also persist board.md explicit VV awards / passed slices when wave-telemetry.sqlite is absent
		for (const board of ws.boards) {
			if (coveredBoardSlugs.has(board.slug)) continue;
			const boardGatesOk =
				board.auditGates.disjointOwnership !== 'fail' &&
				board.auditGates.verified1to4 !== 'fail' &&
				board.auditGates.idempotentBoard !== 'fail';
			const rosterKindMap = buildBoardRosterKindMap(board);
			for (const post of board.posts) {
				if (post.verdict !== 'pass' && !post.explicitVvAward) continue;
				const classified = classifyBoardPostForTelemetry(board, post, {
					context: handleResolverCtx ?? undefined,
					rosterKindByHandle: rosterKindMap,
				});
				if (classified.kind === 'skip') continue;
				// Only verifier reviews can mark a slice gatePassed; worker self-posts
				// without explicit VV awards are never persisted as verified runs.
				if (classified.kind === 'worker_post' && !post.explicitVvAward) continue;
				const personaId = classified.workerPersonaId;
				if (!personaId) continue;
				const gatePassed =
					classified.kind === 'verifier_review' && post.verdict === 'pass' && boardGatesOk;
				const vv = gatePassed && post.explicitVvAward ? post.explicitVvAward.vv : 0;
				const localRunId = formatTierBBoardLocalRunId(
					ws.workspaceHash,
					board.slug,
					post.postNumber,
					personaId
				);
				batch.push({
					localRunId,
					taskId: `${ws.workspaceHash}:${board.slug}`,
					idempotencyKey: localRunId,
					personaId,
					workspaceHash: ws.workspaceHash,
					workspaceLabel: ws.workspaceLabel,
					effortId: `flashmob:${board.slug}`,
					effortLabel: board.plan?.title ?? board.slug,
					flashmobSlug: board.slug,
					sliceId: classified.workerHandle,
					summary: post.body.slice(0, 140),
					sourceTier: 'B',
					workflowMode: 'standard',
					acceptedBy: post.explicitVvAward?.acceptedBy ?? null,
					tokensInput: 0,
					tokensOutput: 0,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: null,
					durationMs: 0,
					verifiedValueVv: vv,
					gatePassed,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: gatePassed ? 1 : 0,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					invariantsLocked: 0,
					rootCausesResolved: 0,
					liveGlassProofs: 0,
					openCriticalRisks: 0,
					receiptsJson: '[]',
					createdAtMs: post.timestampMs ?? board.updatedAtMs ?? nowMs,
				});
			}
		}

		// 2c. Public `.rainmaker.json` delivered verified backlog items (INV-LLM-07 compliant)
		const verifiedRmItems = ws.sidecars?.rainmaker?.verifiedItems ?? [];
		for (const item of verifiedRmItems) {
			if (item.assignedTo.length === 0 || item.valueScore <= 0) continue;
			const perPersonaVv = Math.round((item.valueScore / item.assignedTo.length) * 100) / 100;
			if (perPersonaVv <= 0) continue;
			for (const personaId of item.assignedTo) {
				const localRunId = `tierB:rainmaker:${ws.workspaceHash}:${item.id}:${personaId}`;
				batch.push({
					localRunId,
					taskId: `rainmaker:${ws.workspaceHash}:${item.id}`,
					idempotencyKey: localRunId,
					personaId,
					workspaceHash: ws.workspaceHash,
					workspaceLabel: ws.workspaceLabel,
					effortId: `rainmaker:${ws.workspaceHash}`,
					effortLabel: ws.sidecars?.rainmaker?.activeOutcome ?? ws.workspaceLabel,
					flashmobSlug: null,
					sliceId: item.id,
					summary: item.title,
					sourceTier: 'B',
					workflowMode: 'standard',
					acceptedBy: 'rainmaker',
					tokensInput: 0,
					tokensOutput: 0,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: null,
					durationMs: 0,
					verifiedValueVv: perPersonaVv,
					gatePassed: true,
					isRetryChurn: false,
					bloatCutUsd: 0,
					slicesVerified: 1,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					invariantsLocked: 0,
					rootCausesResolved: 0,
					liveGlassProofs: 0,
					openCriticalRisks: 0,
					receiptsJson: '[]',
					createdAtMs: item.deliveredAtMs ?? nowMs,
				});
			}
		}

		// 2d. Public `.measureup.json` standalone verified baseline (only when no per-item RainMaker breakdown)
		const muTotal = ws.sidecars?.measureup?.verifiedValueTotal ?? 0;
		if (muTotal > 0 && verifiedRmItems.length === 0) {
			const localRunId = `tierB:measureup:${ws.workspaceHash}:baseline:measureup`;
			batch.push({
				localRunId,
				taskId: `measureup:${ws.workspaceHash}`,
				idempotencyKey: localRunId,
				personaId: 'measureup',
				workspaceHash: ws.workspaceHash,
				workspaceLabel: ws.workspaceLabel,
				effortId: `measureup:${ws.workspaceHash}`,
				effortLabel: ws.workspaceLabel,
				flashmobSlug: null,
				sliceId: 'baseline',
				summary: 'MeasureUp verified value baseline',
				sourceTier: 'B',
				workflowMode: 'standard',
				acceptedBy: 'rainmaker',
				tokensInput: 0,
				tokensOutput: 0,
				tokensCacheRead: 0,
				tokensCacheWrite: 0,
				costUsd: null,
				durationMs: 0,
				verifiedValueVv: muTotal,
				gatePassed: true,
				isRetryChurn: false,
				bloatCutUsd: 0,
				slicesVerified: 1,
				frictionRemoved: 0,
				vectorsBlocked: 0,
				invariantsLocked: 0,
				rootCausesResolved: 0,
				liveGlassProofs: 0,
				openCriticalRisks: 0,
				receiptsJson: '[]',
				createdAtMs: ws.sidecars?.measureup?.updatedAtMs ?? nowMs,
			});
		}
	}

	// 3. Tier C (Maestro `stats.db` attributed turns -> strictly 0.0 VV, INV-14)
	const cachedMaestroStats = ctx.getCachedMaestroStats();
	if (cachedMaestroStats && cachedMaestroStats.status === 'ok') {
		for (const turn of cachedMaestroStats.attributedTurns) {
			const personaId = turn.personaId.trim().toLowerCase();
			if (!personaId) continue;
			if (!isCommercialWorkspace(turn.workspaceHash)) continue;
			const localRunId = `tierC:stats:${turn.sessionId}:${turn.startTimeMs}:${personaId}`;
			batch.push({
				localRunId,
				taskId: turn.sessionId,
				idempotencyKey: localRunId,
				personaId,
				enclaveId: null,
				workspaceHash: turn.workspaceHash,
				workspaceLabel: turn.workspaceLabel,
				effortId: null,
				effortLabel: '',
				flashmobSlug: null,
				sliceId: null,
				summary: `Maestro ${turn.agentType} turn`,
				sourceTier: 'C',
				workflowMode: 'standard',
				acceptedBy: null,
				tokensInput: turn.tokensInput,
				tokensOutput: turn.tokensOutput,
				tokensCacheRead: turn.tokensCacheRead,
				tokensCacheWrite: turn.tokensCacheWrite,
				costUsd: turn.costUsd,
				durationMs: turn.durationMs,
				verifiedValueVv: 0,
				gatePassed: false,
				isRetryChurn: false,
				bloatCutUsd: 0,
				slicesVerified: 0,
				frictionRemoved: 0,
				vectorsBlocked: 0,
				invariantsLocked: 0,
				rootCausesResolved: 0,
				liveGlassProofs: 0,
				openCriticalRisks: 0,
				receiptsJson: '[]',
				createdAtMs: turn.startTimeMs || nowMs,
			});
		}
	}

	try {
		ctx.cacheDb.purgeLegacyUnscopedTierARuns();
		ctx.cacheDb.upsertLocalPersonaRunsBatch(batch);
		ctx.setLastLocalRunSyncFingerprint(fingerprint);
	} catch {
		// Best-effort batched local persistence
	}
}

export function getUnifiedTelemetryOp(
	ctx: CrewServiceContext,
	filter: { workspaceHash?: string; workspaceScope?: 'current' | 'all' } = {}
): UnifyCrewTelemetryOutput {
	ctx.ensureCacheOpen();
	const ledger = ctx.getLedgerForCompartment(null);
	ctx.ensureFreshWorkspaceData();
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		null,
		ledger
	);
	const withheldHashes = ctx.collectWithheldRegulatedWorkspaceHashes(ledger);
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);

	if (!ctx.getCachedMaestroStats()) {
		const persistedAttributions = ctx.cacheDb.isOpen()
			? ctx.cacheDb.listSessionAttributions({ limit: 500 })
			: [];
		ctx.setCachedMaestroStats(
			ctx.sessionTap.readStatsTelemetrySnapshot({
				explicitAttributions: persistedAttributions,
			})
		);
	}
	syncLocalRunLedgerOp(ctx, false, null);

	const settings = ctx.readSettingsInternal();
	const effectiveScope = filter.workspaceScope ?? settings.workspaceScope;
	const defaultWsHash =
		filter.workspaceHash ??
		(effectiveScope === 'current' ? allowedWorkspaces[0]?.workspaceHash : undefined);

	const wsInputs: UnifierWorkspaceInput[] = allowedWorkspaces.map((w) => ({
		workspaceHash: w.workspaceHash,
		workspaceLabel: w.workspaceLabel,
		boards: w.boards,
		waveTelemetry: w.waveTelemetry,
		sidecars: w.sidecars,
	}));

	const cachedMaestroStats = ctx.getCachedMaestroStats();
	const commercialMaestroStats = cachedMaestroStats
		? {
				...cachedMaestroStats,
				attributedTurns: cachedMaestroStats.attributedTurns.filter((t) =>
					ctx.isWorkspaceAllowedForCompartment(t.workspaceHash, null, wsEnclaveMeta)
				),
			}
		: null;

	const activeLedgerSourceKey = getActiveLedgerSourceKeyOp(ctx);
	const localRuns = ctx.cacheDb.isOpen()
		? ctx.cacheDb.listLocalPersonaRuns({
				limit: 500,
				enclaveId: null,
				excludeWorkspaceHashes: withheldHashes,
				activeLedgerSourceKey,
			})
		: [];

	return unifyCrewTelemetry({
		ledger,
		workspaces: wsInputs,
		maestroStats: commercialMaestroStats,
		localRuns,
		workspaceHash: defaultWsHash,
		workspaceScope: effectiveScope,
		allWorkspaces: effectiveScope === 'all',
		knownPersonas: ctx.loadKnownPersonaDescriptors(),
		nowMs: ctx.now(),
	});
}

export function listTasksForCompartmentOp(
	ctx: CrewServiceContext,
	filter: CrewTasksFilter,
	requestedEnclaveId: string | null,
	ledger: CrewLedgerSnapshot | null
): CrewTaskSession[] {
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		requestedEnclaveId,
		ledger
	);
	const tasks: CrewTaskSession[] = [];
	const settings = ctx.readSettingsInternal();
	const scope = filter.workspaceScope ?? settings.workspaceScope;
	const targetHash =
		scope === 'all' ? null : (filter.workspaceHash ?? allowedWorkspaces[0]?.workspaceHash ?? null);

	const existingTasksById = new Map(
		ctx.cacheDb.isOpen()
			? ctx.cacheDb.listTaskSessions({ limit: 500 }).map((row) => [row.taskId, row])
			: []
	);
	const knownPersonas = ctx.loadKnownPersonaDescriptors();
	for (const ws of allowedWorkspaces) {
		if (targetHash !== null && ws.workspaceHash !== targetHash) continue;
		for (const board of ws.boards) {
			const boardWave = ws.waveTelemetry.filter((e) => e.flashmobSlug === board.slug);
			const graph = projectCrewTaskGraph({
				taskId: `${ws.workspaceHash}:${board.slug}`,
				workspaceHash: ws.workspaceHash,
				workspaceLabel: ws.workspaceLabel,
				board,
				waveTelemetry: boardWave,
				sidecars: ws.sidecars,
				knownPersonas,
			});
			const status: CrewTaskSession['status'] = resolveCrewGraphTaskStatus(graph);

			const engagedPersonaIds = Array.from(
				new Set(
					graph.nodes
						.map((n) => n.personaId)
						.filter((id): id is string => typeof id === 'string' && id.length > 0)
				)
			);
			const hasFault =
				board.auditGates.disjointOwnership === 'fail' ||
				board.auditGates.verified1to4 === 'fail' ||
				board.auditGates.idempotentBoard === 'fail';

			const boardVvProduced = hasFault
				? 0
				: round2(
						board.posts.reduce(
							(sum, p) =>
								sum + (p.verdict === 'pass' && p.explicitVvAward ? p.explicitVvAward.vv : 0),
							0
						)
					);
			const postTimestamps = board.posts
				.map((p) => p.timestampMs)
				.filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > 0);
			const waveTimestamps = boardWave
				.map((ev) => ev.recordedAtMs)
				.filter((ts) => Number.isFinite(ts) && ts > 0);
			const allKnownTimestamps = [
				...postTimestamps,
				...waveTimestamps,
				...(typeof board.updatedAtMs === 'number' &&
				Number.isFinite(board.updatedAtMs) &&
				board.updatedAtMs > 0
					? [board.updatedAtMs]
					: []),
			];
			const existingCachedTask = existingTasksById.get(graph.taskId);
			const derivedUpdatedAtMs =
				allKnownTimestamps.length > 0
					? Math.max(...allKnownTimestamps)
					: (existingCachedTask?.updatedAtMs ?? 0);
			const startCandidates = [
				...postTimestamps,
				...waveTimestamps,
				...(typeof board.createdAtMs === 'number' &&
				Number.isFinite(board.createdAtMs) &&
				board.createdAtMs > 0
					? [board.createdAtMs]
					: []),
				...(derivedUpdatedAtMs > 0 ? [derivedUpdatedAtMs] : []),
			];
			const derivedStartedAtMs =
				startCandidates.length > 0
					? Math.min(...startCandidates)
					: (existingCachedTask?.startedAtMs ?? derivedUpdatedAtMs);
			const derivedEndedAtMs = status === 'completed' ? derivedUpdatedAtMs : null;
			const taskObj: CrewTaskSession = {
				taskId: graph.taskId,
				workspaceHash: ws.workspaceHash,
				workspaceLabel: ws.workspaceLabel,
				maestroSessionId: ws.workspaceId || null,
				maestroTabId: null,
				flashmobSlug: board.slug,
				effortId: null,
				provenance: 'flashmob_telemetry',
				title: board.plan?.title ?? board.slug,
				promptPreview: board.posts[0]?.body.slice(0, 140) ?? '',
				status,
				progressPct: graph.overallProgressPct,
				engagedPersonaIds,
				hiredPersonaIds: engagedPersonaIds,
				tokensInput: 0,
				tokensOutput: 0,
				tokensCacheRead: 0,
				tokensCacheWrite: 0,
				costUsd: null,
				vvProduced: boardVvProduced,
				startedAtMs: derivedStartedAtMs,
				updatedAtMs: derivedUpdatedAtMs,
				endedAtMs: derivedEndedAtMs,
				boardAuditGates: board.auditGates,
				gateLedgerBadge: hasFault ? 'FAULT' : status === 'completed' ? 'BULLETPROOF' : 'UNVERIFIED',
				...(board.turnCapAlerts && board.turnCapAlerts.length > 0
					? { turnCapAlerts: board.turnCapAlerts.map((alert) => ({ ...alert })) }
					: {}),
			};
			tasks.push(taskObj);
			if (!ctx.readOnly && requestedEnclaveId === null && ctx.cacheDb.isOpen()) {
				try {
					ctx.cacheDb.upsertTaskSession({
						taskId: taskObj.taskId,
						workspaceHash: taskObj.workspaceHash,
						workspaceLabel: taskObj.workspaceLabel,
						maestroSessionId: taskObj.maestroSessionId,
						maestroTabId: taskObj.maestroTabId,
						flashmobSlug: taskObj.flashmobSlug,
						effortId: taskObj.effortId,
						sourceKind: 'flashmob_telemetry',
						title: taskObj.title,
						promptPreview: taskObj.promptPreview,
						status: taskObj.status,
						progressPct: taskObj.progressPct,
						engagedPersonasJson: JSON.stringify(taskObj.engagedPersonaIds),
						graphSnapshotJson: '{}',
						tokensInput: taskObj.tokensInput,
						tokensOutput: taskObj.tokensOutput,
						tokensCacheRead: taskObj.tokensCacheRead,
						tokensCacheWrite: taskObj.tokensCacheWrite,
						costUsd: taskObj.costUsd,
						vvProduced: taskObj.vvProduced,
						startedAtMs: taskObj.startedAtMs,
						updatedAtMs: taskObj.updatedAtMs,
						endedAtMs: taskObj.endedAtMs,
					});
				} catch {
					// Best-effort local task session persistence
				}
			}
		}
	}

	const filtered = filter.activeOnly
		? tasks.filter((t) => t.status !== 'completed' && t.status !== 'failed')
		: tasks;
	const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));
	return ctx.scrub(filtered.slice(0, limit), false);
}

export function getTaskGraphForCompartmentOp(
	ctx: CrewServiceContext,
	req: CrewTaskGraphRequest,
	requestedEnclaveId: string | null,
	ledger: CrewLedgerSnapshot | null
): CrewGraphModel | null {
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		requestedEnclaveId,
		ledger
	);
	for (const ws of allowedWorkspaces) {
		for (const board of ws.boards) {
			const candidateTaskId = `${ws.workspaceHash}:${board.slug}`;
			if (
				candidateTaskId === req.taskId ||
				`flashmob:${candidateTaskId}` === req.taskId ||
				board.slug === req.taskId
			) {
				return projectCrewTaskGraph(
					{
						taskId: candidateTaskId,
						workspaceHash: ws.workspaceHash,
						workspaceLabel: ws.workspaceLabel,
						board,
						waveTelemetry: ws.waveTelemetry.filter((e) => e.flashmobSlug === board.slug),
						sidecars: ws.sidecars,
						knownPersonas: ctx.loadKnownPersonaDescriptors(),
					},
					{
						atStep: req.atStep,
						sanitized: req.sanitized ?? false,
						revision: ctx.getRevision(),
						nowMs: ctx.now(),
					}
				);
			}
		}
	}
	return null;
}

export function exportDiagramOp(
	ctx: CrewServiceContext,
	req: CrewDiagramExportRequest
): CrewDiagramExportResult {
	ctx.requireCrew();
	const view = req.view ?? 'activity';
	const sanitized = req.sanitized ?? false;
	const model = ctx.getTaskGraph({
		taskId: req.taskId,
		atStep: req.atStep,
		sanitized,
	});
	if (!model) {
		throw new Error(`Crew task graph not found for taskId "${req.taskId}"`);
	}

	let content: string;
	if (req.format === 'json') {
		content = redactCrewText(JSON.stringify(model, null, 2), { preserveNewlines: true }).text;
	} else if (req.format === 'mermaid') {
		content = exportCrewGraphToMermaid(model, { view, sanitized });
	} else {
		content = exportCrewGraphToSvg(model, { view, sanitized });
	}

	return {
		taskId: model.taskId,
		view,
		format: req.format,
		sanitized,
		content,
		generatedAtMs: ctx.now(),
	};
}
