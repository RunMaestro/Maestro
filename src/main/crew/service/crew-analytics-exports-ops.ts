/**
 * Dossiers, Spotlights, Diff Attribution, Local Analytics, Model Efficacy,
 * Standup Digests, Executive Reviews, Yearbook Cards, and Playbook Export operations
 * extracted from `CrewService`.
 *
 * 100% Electron-free. Enforces compartment walls, `INV-CREW-FUN-01`, and DLP scrubbing.
 */

import * as path from 'path';
import type {
	CrewAnalyticsRequest,
	CrewDiffAttributionRequest,
	CrewDossierExportRequest,
	CrewDossierExportResult,
	CrewDossierRequest,
	CrewExecutiveReviewRequest,
	CrewHighlightsRequest,
	CrewModelEfficacyRequest,
	CrewRefreshHighlightRequest,
	CrewStandupDigestRequest,
	CrewTrophiesRequest,
	CrewYearbookRequest,
} from '../../../shared/crew/ipc';
import type {
	CrewChemistryReport,
	CrewContributionHighlight,
	CrewContributionHorizon,
	CrewDiffAttributionMap,
	CrewDossier,
	CrewDossierCollaborator,
	CrewExecutiveReview,
	CrewGraphModel,
	CrewModelEfficacyReport,
	CrewModelProfileMutationReceipt,
	CrewModelProfilePatchRequest,
	CrewModelProfileResetRequest,
	CrewPersonaProfile,
	CrewPlaybookExportReceipt,
	CrewPlaybookExportRequest,
	CrewQuadrantReport,
	CrewStandupDigest,
	CrewTrophyCase,
	CrewWindowMode,
	CrewYearbookCard,
} from '../../../shared/crew/types';
import {
	computeChemistryMatrix,
	computeEfficiencyQuadrant,
	isCompartmentAllowed,
} from '../analytics-engine';
import { extractBanterWorkspaceHash } from '../banter-engine';
import {
	buildEmptyAuditedMetrics,
	computeModelEfficacyFsStamp,
	filterModelRunsForScopeAndCompartment,
	filterRawSessionsForScopeAndCompartment,
	mergeAndDeduplicateLiveModelRuns,
	renderDossierExportResult,
	type WorkspaceEnclaveMeta,
} from '../crew-service-helpers';
import { resolveDiffAttribution } from '../diff-attribution';
import { scanWorkspaceFlashMobs, type ParsedFlashMobBoard } from '../ingestors/board-parser';
import { synthesizeLiveModelRuns } from '../ingestors/live-model-efficacy-synthesizer';
import { hashWorkspacePath, safeWorkspaceLabel } from '../ingestors/maestro-session-tap';
import {
	readCrewModelRuns,
	readCrewRawSessions,
	readUserModelProfiles,
	resetUserModelProfile,
	writeUserModelProfilePatch,
} from '../ingestors/model-efficacy-reader';
import {
	readWorkspaceWaveTelemetry,
	type CrewWaveTelemetryEvent,
} from '../ingestors/wave-telemetry-reader';
import { computeModelEfficacyReport } from '../model-efficacy-engine';
import { exportCrewDagAsPlaybookAsync } from '../playbook-exporter';
import { generateStandupDigest } from '../standup-service';
import { evaluatePersonaTrophyCase } from '../trophy-evaluator';
import { generateExecutiveReview, generateYearbookCard } from '../yearbook-generator';
import type { CrewServiceContext, WorkspaceRuntimeData } from './crew-service-context';

// ---------------------------------------------------------------------------
// Dossiers & Spotlights
// ---------------------------------------------------------------------------

/**
 * Compute real observed teammate collaborations strictly from parsed FlashMob board
 * handoffs, verifier reviews, and shared multi-persona runs (zero fabricated counts).
 */
function computeRealCollaborators(
	ctx: CrewServiceContext,
	personaId: string,
	roster: readonly CrewPersonaProfile[],
	scope: { workspaceHash?: string; workspaceScope?: 'current' | 'all' }
): CrewDossierCollaborator[] {
	const ledger = ctx.getLedgerForCompartment(null);
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		null,
		ledger
	);
	const targetWsHash =
		scope.workspaceScope === 'all'
			? null
			: (scope.workspaceHash ?? allowedWorkspaces[0]?.workspaceHash ?? null);
	const rosterById = new Map(roster.map((p) => [p.id.toLowerCase(), p]));
	const stats = new Map<
		string,
		{ handoffs: number; verifications: number; passed: number; evaluated: number }
	>();

	const bump = (
		otherId: string,
		delta: { handoffs?: number; verifications?: number; passed?: number; evaluated?: number }
	) => {
		const clean = otherId.trim().toLowerCase();
		if (!clean || clean === personaId || clean === 'coordinator' || clean === 'monitor') return;
		const cur = stats.get(clean) ?? { handoffs: 0, verifications: 0, passed: 0, evaluated: 0 };
		cur.handoffs += delta.handoffs ?? 0;
		cur.verifications += delta.verifications ?? 0;
		cur.passed += delta.passed ?? 0;
		cur.evaluated += delta.evaluated ?? 0;
		stats.set(clean, cur);
	};

	const resolveHandle = (
		raw: string,
		briefs: Record<string, { personaName: string | null }>
	): string | null => {
		const key = raw.trim().replace(/^@/, '').toLowerCase();
		if (!key || key === 'coordinator' || key === 'monitor' || key === 'all' || key === 'user') {
			return null;
		}
		const briefName = briefs[key]?.personaName?.trim().toLowerCase();
		if (briefName && rosterById.has(briefName)) return briefName;
		for (const knownId of rosterById.keys()) {
			if (key === knownId || key.startsWith(`${knownId}-`) || key.endsWith(`-${knownId}`)) {
				return knownId;
			}
		}
		return null;
	};

	for (const ws of allowedWorkspaces) {
		if (targetWsHash !== null && ws.workspaceHash !== targetWsHash) continue;
		for (const board of ws.boards) {
			const participantsOnBoard = new Set<string>();
			for (const [handle, brief] of Object.entries(board.briefs)) {
				const pid = resolveHandle(handle, board.briefs) ?? brief.personaName?.toLowerCase() ?? null;
				if (pid && rosterById.has(pid)) participantsOnBoard.add(pid);
			}

			// Direct post-to-post handoffs and verifier reviews
			for (const post of board.posts) {
				const fromPid = resolveHandle(post.from, board.briefs);
				const toPid = resolveHandle(post.to, board.briefs);
				if (!fromPid || !toPid || fromPid === toPid) continue;
				if (fromPid !== personaId && toPid !== personaId) continue;

				const otherId = fromPid === personaId ? toPid : fromPid;
				const isEval =
					post.verdict === 'pass' || post.verdict === 'reject' || post.verdict === 'blocked';
				bump(otherId, {
					handoffs: 1,
					verifications: isEval ? 1 : 0,
					passed: post.verdict === 'pass' ? 1 : 0,
					evaluated: isEval ? 1 : 0,
				});
			}

			// Co-participation on the same FlashMob effort (when no direct post between them)
			if (participantsOnBoard.has(personaId)) {
				for (const otherId of participantsOnBoard) {
					if (otherId !== personaId && !stats.has(otherId)) {
						bump(otherId, { handoffs: 1 });
					}
				}
			}
		}
	}

	return Array.from(stats.entries())
		.map(([otherId, rec]) => {
			const prof = rosterById.get(otherId);
			return {
				personaId: otherId,
				displayName: prof?.displayName ?? otherId,
				squad: prof?.squad ?? 'build',
				handoffs: rec.handoffs,
				verifications: rec.verifications,
				firstPassRatePct: rec.evaluated > 0 ? Math.round((rec.passed / rec.evaluated) * 100) : null,
			};
		})
		.sort(
			(a, b) =>
				b.verifications - a.verifications ||
				b.handoffs - a.handoffs ||
				a.displayName.localeCompare(b.displayName)
		)
		.slice(0, 8);
}

export async function getDossierOp(
	ctx: CrewServiceContext,
	req: CrewDossierRequest
): Promise<CrewDossier> {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const personaId = req.personaId.trim().toLowerCase();
	const roster = ctx.buildMergedRoster({
		workspaceHash: req.workspaceHash,
		workspaceScope: req.workspaceScope,
	});
	const profile = roster.find((p) => p.id === personaId);
	if (!profile) {
		throw new Error(`Unknown Crew persona: "${req.personaId}"`);
	}

	const unified = ctx.getUnifiedTelemetry({
		workspaceHash: req.workspaceHash,
		workspaceScope: req.workspaceScope,
	});
	const personaData = unified.byPersona[personaId];
	const settings = ctx.readSettingsInternal();
	const windowMode: CrewWindowMode = req.windowMode ?? settings.defaultWindowMode;
	const workspaceScopeKey = req.workspaceScope === 'all' ? 'all' : (req.workspaceHash ?? 'current');

	const highlights = await ctx.spotlightEngine.computeAllHorizons(personaData, {
		personaId,
		windowMode,
		workspaceScopeKey,
		sanitized: req.sanitized ?? false,
		allowAiPolish: settings.spotlightAiPolishEnabled,
		nowMs: ctx.now(),
	});

	const commercialLedger = ctx.getLedgerForCompartment(null);
	const withheldHashes = ctx.collectWithheldRegulatedWorkspaceHashes(commercialLedger);
	const socialStats = ctx.rosterService.getSocialStats(personaId, 20, {
		excludeWorkspaceHashes: withheldHashes,
	});
	const collaborators = computeRealCollaborators(ctx, personaId, roster, {
		workspaceHash: req.workspaceHash,
		workspaceScope: req.workspaceScope ?? settings.workspaceScope,
	});
	const dossier: CrewDossier = {
		profile,
		provenanceSources: personaData?.provenanceSources ?? [],
		gateLedgerBadge: personaData?.gateLedgerBadge ?? 'UNVERIFIED',
		auditedMetrics: personaData?.auditedMetrics ?? buildEmptyAuditedMetrics(),
		socialStats,
		highlights,
		recentEfforts: personaData?.recentEfforts ?? [],
		collaborators,
		sanitized: req.sanitized ?? false,
	};

	return ctx.scrub(dossier, req.sanitized ?? false, req.workspaceHash);
}

export async function exportDossierOp(
	ctx: CrewServiceContext,
	req: CrewDossierExportRequest
): Promise<CrewDossierExportResult> {
	ctx.requireCrew();
	const dossier = await getDossierOp(ctx, {
		personaId: req.personaId,
		horizon: req.horizon,
		windowMode: req.windowMode,
		workspaceHash: req.workspaceHash,
		workspaceScope: req.workspaceScope,
		sanitized: req.sanitized === true,
	});
	return renderDossierExportResult(dossier, req, ctx.now());
}

export async function getHighlightsOp(
	ctx: CrewServiceContext,
	req: CrewHighlightsRequest
): Promise<Record<CrewContributionHorizon, CrewContributionHighlight>> {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const personaId = req.personaId.trim().toLowerCase();
	const unified = ctx.getUnifiedTelemetry({
		workspaceHash: req.workspaceHash,
		workspaceScope: req.workspaceScope,
	});
	const settings = ctx.readSettingsInternal();
	const all = await ctx.spotlightEngine.computeAllHorizons(unified.byPersona[personaId], {
		personaId,
		windowMode: req.windowMode ?? settings.defaultWindowMode,
		workspaceScopeKey: req.workspaceScope === 'all' ? 'all' : (req.workspaceHash ?? 'current'),
		sanitized: req.sanitized ?? false,
		allowAiPolish: settings.spotlightAiPolishEnabled,
		nowMs: ctx.now(),
	});
	return ctx.scrub(all, req.sanitized ?? false, req.workspaceHash);
}

export async function refreshHighlightOp(
	ctx: CrewServiceContext,
	req: CrewRefreshHighlightRequest
): Promise<CrewContributionHighlight> {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const personaId = req.personaId.trim().toLowerCase();
	const sanitized = req.sanitized === true;
	const unified = ctx.getUnifiedTelemetry({
		workspaceHash: req.workspaceHash,
		workspaceScope: req.workspaceScope,
	});
	const settings = ctx.readSettingsInternal();
	const hl = await ctx.spotlightEngine.computeHighlight(unified.byPersona[personaId], {
		personaId,
		horizon: req.horizon,
		windowMode: req.windowMode ?? settings.defaultWindowMode,
		workspaceScopeKey: req.workspaceScope === 'all' ? 'all' : (req.workspaceHash ?? 'current'),
		sanitized,
		allowAiPolish: req.ai ?? settings.spotlightAiPolishEnabled,
		forceRefreshAi: req.ai === true,
		nowMs: ctx.now(),
	});
	ctx.scheduleDelta({ kind: 'dossier_invalidated', personaId });
	return ctx.scrub(hl, sanitized, req.workspaceHash);
}

export function pinHighlightOp(
	ctx: CrewServiceContext,
	personaId: string,
	horizon: CrewContributionHorizon,
	candidateId: string | null,
	opts: { windowMode?: CrewWindowMode; workspaceScopeKey?: string } = {}
): void {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	ctx.spotlightEngine.pinHighlight(personaId.trim().toLowerCase(), horizon, candidateId, {
		...opts,
		nowMs: ctx.now(),
	});
	ctx.scheduleDelta({ kind: 'dossier_invalidated', personaId: personaId.trim().toLowerCase() });
}

// ---------------------------------------------------------------------------
// Diff Attribution & Local Analytics
// ---------------------------------------------------------------------------

export async function getDiffAttributionOp(
	ctx: CrewServiceContext,
	req: CrewDiffAttributionRequest = {}
): Promise<CrewDiffAttributionMap> {
	ctx.requireCrew();
	const ledger = ctx.ensureAnalyticsInputsLoaded();
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);
	const cachedWorkspaces = ctx.getCachedWorkspaces();
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(cachedWorkspaces, null, ledger);

	const explicitCwd = typeof req.cwd === 'string' && req.cwd.trim() ? path.resolve(req.cwd) : null;
	const explicitHashParam =
		typeof req.workspaceHash === 'string' && req.workspaceHash.trim()
			? req.workspaceHash.trim()
			: null;
	const explicitHash = explicitCwd ? hashWorkspacePath(explicitCwd) : explicitHashParam;
	const hasExplicitTarget = explicitCwd !== null || explicitHash !== null;

	const matchedWorkspace =
		cachedWorkspaces.find(
			(w) =>
				(explicitCwd && path.resolve(w.workspaceRoot) === explicitCwd) ||
				(explicitHash && w.workspaceHash === explicitHash)
		) ?? (hasExplicitTarget ? undefined : allowedWorkspaces[0]);

	const workspaceRoot = explicitCwd ?? matchedWorkspace?.workspaceRoot;
	const workspaceHash =
		explicitHash ??
		matchedWorkspace?.workspaceHash ??
		(workspaceRoot ? hashWorkspacePath(workspaceRoot) : 'unknown-workspace');
	const workspaceLabel =
		matchedWorkspace?.workspaceLabel ??
		(workspaceRoot ? safeWorkspaceLabel(workspaceRoot) : 'workspace');

	const workspaceAllowed = ctx.isWorkspaceAllowedForCompartment(workspaceHash, null, wsEnclaveMeta);

	let boards = workspaceAllowed ? (matchedWorkspace?.boards ?? []) : [];
	let waveTelemetry = workspaceAllowed ? (matchedWorkspace?.waveTelemetry ?? []) : [];
	if (workspaceAllowed && !matchedWorkspace && workspaceRoot) {
		try {
			boards = scanWorkspaceFlashMobs(workspaceRoot).boards;
		} catch {
			boards = [];
		}
		try {
			waveTelemetry = readWorkspaceWaveTelemetry(workspaceRoot).events;
		} catch {
			waveTelemetry = [];
		}
	}

	return resolveDiffAttribution({
		workspaceRoot: workspaceAllowed ? workspaceRoot : undefined,
		workspaceHash,
		workspaceLabel: workspaceAllowed ? workspaceLabel : 'workspace',
		ref: req.ref ?? null,
		files: workspaceAllowed ? req.files : [],
		boards,
		ledger: workspaceAllowed ? ledger : null,
		waveTelemetry,
		sanitized: req.sanitized === true,
		nowMs: ctx.now(),
	});
}

export function getEfficiencyQuadrantOp(
	ctx: CrewServiceContext,
	req: CrewAnalyticsRequest = {}
): CrewQuadrantReport {
	ctx.requireCrew();
	const requestedEnclaveId = req.enclaveId?.trim() || null;
	const ledger = ctx.ensureAnalyticsInputsLoaded(requestedEnclaveId);
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		requestedEnclaveId,
		ledger
	);

	const settings = ctx.readSettingsInternal();
	const workspaceScope =
		req.allWorkspaces === true
			? 'all'
			: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
	const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
	const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);

	const catalog = new Map<string, { displayName: string; squad: string }>();
	for (const p of ctx.buildMergedRoster({}, { skipSync: true })) {
		catalog.set(p.id, { displayName: p.displayName, squad: p.squad });
	}

	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);
	const cachedMaestroStats = ctx.getCachedMaestroStats();
	const scopedMaestroStats = cachedMaestroStats
		? {
				...cachedMaestroStats,
				attributedTurns: cachedMaestroStats.attributedTurns.filter((t) =>
					ctx.isWorkspaceAllowedForCompartment(t.workspaceHash, requestedEnclaveId, wsEnclaveMeta)
				),
			}
		: null;

	return computeEfficiencyQuadrant({
		ledger,
		workspaces: allowedWorkspaces.map((w) => ({
			workspaceHash: w.workspaceHash,
			workspaceLabel: w.workspaceLabel,
			boards: w.boards,
			waveTelemetry: w.waveTelemetry,
		})),
		maestroStats: scopedMaestroStats,
		personaCatalog: catalog,
		workspaceHash,
		workspaceScope,
		allWorkspaces: req.allWorkspaces === true,
		enclaveId: requestedEnclaveId,
		horizon: req.horizon ?? '1m',
		windowMode: req.windowMode ?? settings.defaultWindowMode ?? 'rolling',
		sanitized: req.sanitized === true,
		nowMs: ctx.now(),
	});
}

export function getChemistryMatrixOp(
	ctx: CrewServiceContext,
	req: CrewAnalyticsRequest = {}
): CrewChemistryReport {
	ctx.requireCrew();
	const requestedEnclaveId = req.enclaveId?.trim() || null;
	const ledger = ctx.ensureAnalyticsInputsLoaded(requestedEnclaveId);
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		requestedEnclaveId,
		ledger
	);

	const settings = ctx.readSettingsInternal();
	const workspaceScope =
		req.allWorkspaces === true
			? 'all'
			: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
	const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
	const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);

	return computeChemistryMatrix({
		ledger,
		workspaces: allowedWorkspaces.map((w) => ({
			workspaceHash: w.workspaceHash,
			workspaceLabel: w.workspaceLabel,
			boards: w.boards,
			waveTelemetry: w.waveTelemetry,
		})),
		workspaceHash,
		workspaceScope,
		allWorkspaces: req.allWorkspaces === true,
		enclaveId: requestedEnclaveId,
		horizon: req.horizon ?? '1m',
		windowMode: req.windowMode ?? settings.defaultWindowMode ?? 'rolling',
		sanitized: req.sanitized === true,
		nowMs: ctx.now(),
	});
}

export function getTrophyCaseOp(ctx: CrewServiceContext, req: CrewTrophiesRequest): CrewTrophyCase {
	ctx.requireCrew();
	const requestedEnclaveId = req.enclaveId?.trim() || null;
	const ledger = ctx.ensureAnalyticsInputsLoaded(requestedEnclaveId);
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		requestedEnclaveId,
		ledger
	);

	const settings = ctx.readSettingsInternal();
	const workspaceScope =
		req.allWorkspaces === true
			? 'all'
			: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
	const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
	const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);

	// Trophies are earned from FlashMob runs Maestro has cached (board verdicts + wave telemetry).
	// Bring the cache up to date first; the sync is a no-op when nothing changed.
	ctx.syncLocalRunLedger(false, requestedEnclaveId);
	const localRuns = ctx.cacheDb.isOpen()
		? ctx.cacheDb.listLocalPersonaRuns({
				limit: 2000,
				enclaveId: requestedEnclaveId,
				excludeWorkspaceHashes:
					requestedEnclaveId === null
						? ctx.collectWithheldRegulatedWorkspaceHashes(ledger)
						: undefined,
				activeLedgerSourceKey: ctx.getActiveLedgerSourceKey(),
			})
		: [];

	return evaluatePersonaTrophyCase({
		personaId: req.personaId,
		ledger,
		localRuns,
		workspaces: allowedWorkspaces.map((w) => ({
			workspaceHash: w.workspaceHash,
			workspaceLabel: w.workspaceLabel,
			boards: w.boards,
			waveTelemetry: w.waveTelemetry,
		})),
		workspaceHash,
		workspaceScope,
		allWorkspaces: req.allWorkspaces === true,
		enclaveId: requestedEnclaveId,
		sanitized: req.sanitized === true,
		nowMs: ctx.now(),
	});
}

// ---------------------------------------------------------------------------
// Model Efficacy Analytics & Harness Profile Overrides (CREW-ME-02)
// ---------------------------------------------------------------------------

function collectScopedWorkspacesForModelEfficacy(
	ctx: CrewServiceContext,
	workspaceScope: 'current' | 'all',
	workspaceHash: string | null,
	requestedEnclaveId: string | null,
	wsEnclaveMeta: Map<string, WorkspaceEnclaveMeta>
): WorkspaceRuntimeData[] {
	const scopedWorkspaces: WorkspaceRuntimeData[] = [];
	for (const ws of ctx.getCachedWorkspaces()) {
		if (workspaceScope === 'current' && workspaceHash && ws.workspaceHash !== workspaceHash) {
			continue;
		}
		if (
			!ctx.isWorkspaceAllowedForCompartment(ws.workspaceHash, requestedEnclaveId, wsEnclaveMeta)
		) {
			continue;
		}
		scopedWorkspaces.push(ws);
	}
	return scopedWorkspaces;
}

export function getModelEfficacyReportOp(
	ctx: CrewServiceContext,
	options: CrewModelEfficacyRequest = {}
): CrewModelEfficacyReport {
	ctx.requireCrew();
	const requestedEnclaveId = options.enclaveId?.trim() || null;
	const ledger = ctx.ensureAnalyticsInputsLoaded(requestedEnclaveId);

	const settings = ctx.readSettingsInternal();
	const workspaceScope =
		options.allWorkspaces === true
			? 'all'
			: (options.workspaceScope ?? settings.workspaceScope ?? 'current');
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);
	const compartmentWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		requestedEnclaveId,
		ledger
	);
	const defaultWsHash = compartmentWorkspaces[0]?.workspaceHash ?? null;
	const workspaceHash = workspaceScope === 'all' ? null : (options.workspaceHash ?? defaultWsHash);
	const horizon = options.horizon ?? 'all';
	const lens = options.lens ?? 'domain';
	const groupVersions = options.groupVersions ?? true;
	const configDir = ctx.resolveEffectiveConfigDir();

	const scopedWorkspaces = collectScopedWorkspacesForModelEfficacy(
		ctx,
		workspaceScope,
		workspaceHash,
		requestedEnclaveId,
		wsEnclaveMeta
	);
	const waveTelemetry: CrewWaveTelemetryEvent[] = [];
	let scopedBoardCount = 0;
	for (const ws of scopedWorkspaces) {
		scopedBoardCount += ws.boards.length;
		for (const ev of ws.waveTelemetry) {
			waveTelemetry.push(ev);
		}
	}

	const fsStamp = `${computeModelEfficacyFsStamp(configDir)}::ws=${ctx.getLastWorkspaceFsStamp()}::wt=${waveTelemetry.length}::bd=${scopedBoardCount}`;
	const cacheKey = JSON.stringify({
		configDir,
		horizon,
		lens,
		groupVersions,
		workspaceScope,
		workspaceHash,
		requestedEnclaveId,
	});
	const cached = ctx.getCachedModelEfficacy();
	if (cached && cached.key === cacheKey && cached.fsStamp === fsStamp) {
		return cached.report;
	}

	const runsSnap = readCrewModelRuns(configDir);
	const rawSessionsSnap = readCrewRawSessions(configDir);
	const profilesSnap = readUserModelProfiles(configDir);

	// Enforce regulated enclave compartment wall AND workspace scoping on SQLite model_runs
	// (keeping hashless historical workspace runs out of workspace-attributed totals).
	const activeWsHash16 = workspaceHash ? workspaceHash.trim().toLowerCase().slice(0, 16) : null;
	const scopedSqliteRuns = filterModelRunsForScopeAndCompartment(runsSnap.runs, {
		workspaceScope,
		activeWsHash16,
		requestedEnclaveId,
		wsEnclaveMeta,
	});

	// Enforce the same compartment wall and workspace scoping on raw sessions_cache rows
	// so sessionFootprint totals never cross enclaves or workspaces.
	const scopedRawSessions = filterRawSessionsForScopeAndCompartment(rawSessionsSnap.sessions, {
		workspaceScope,
		activeWsHash16,
		requestedEnclaveId,
		wsEnclaveMeta,
	});

	const authorizedWorkspaceHashes = new Set<string>();
	for (const ws of scopedWorkspaces) {
		const norm = ws.workspaceHash.trim().toLowerCase().slice(0, 16);
		if (norm) authorizedWorkspaceHashes.add(norm);
	}
	for (const [ws16, meta] of wsEnclaveMeta) {
		if (!isCompartmentAllowed(meta, requestedEnclaveId)) continue;
		if (workspaceScope === 'current' && activeWsHash16 && ws16 !== activeWsHash16) continue;
		authorizedWorkspaceHashes.add(ws16);
	}

	// Synthesize live FlashMob runs (deduplicated against authoritative SQLite rows)
	const synthesizedLiveRuns = synthesizeLiveModelRuns({
		existingRuns: scopedSqliteRuns,
		workspaces: scopedWorkspaces.map((ws) => ({
			workspaceHash: ws.workspaceHash,
			workspaceLabel: ws.workspaceLabel,
			boards: ws.boards,
		})),
		sessions: scopedRawSessions,
		nowMs: ctx.now(),
	});

	const mergedRuns = mergeAndDeduplicateLiveModelRuns(scopedSqliteRuns, synthesizedLiveRuns);
	const effectiveDataSource =
		runsSnap.source !== 'empty'
			? runsSnap.source
			: synthesizedLiveRuns.length > 0
				? rawSessionsSnap.source !== 'empty'
					? rawSessionsSnap.source
					: 'json'
				: 'empty';

	const report = computeModelEfficacyReport({
		runs: mergedRuns,
		waveTelemetry,
		rawSessions: scopedRawSessions,
		workspaceHash,
		allowedWorkspaceHashes:
			requestedEnclaveId !== null || workspaceScope === 'current'
				? authorizedWorkspaceHashes
				: undefined,
		enclaveId: requestedEnclaveId,
		userProfiles: profilesSnap.profiles,
		horizon,
		lens,
		groupVersions,
		workspaceScope,
		dataSource: effectiveDataSource,
		nowMs: ctx.now(),
	});

	const readerWarnings: string[] = [];
	if (runsSnap.status !== 'ok' && runsSnap.status !== 'missing' && runsSnap.errorDetail) {
		readerWarnings.push(`model_runs reader (${runsSnap.status}): ${runsSnap.errorDetail}`);
	}
	if (
		rawSessionsSnap.status !== 'ok' &&
		rawSessionsSnap.status !== 'missing' &&
		rawSessionsSnap.errorDetail
	) {
		readerWarnings.push(
			`sessions_cache reader (${rawSessionsSnap.status}): ${rawSessionsSnap.errorDetail}`
		);
	}
	if (
		profilesSnap.status !== 'ok' &&
		profilesSnap.status !== 'missing' &&
		profilesSnap.errorDetail
	) {
		readerWarnings.push(
			`model-profiles.json reader (${profilesSnap.status}): ${profilesSnap.errorDetail}`
		);
	}
	if (readerWarnings.length > 0) {
		report.warnings = [...report.warnings, ...readerWarnings];
	}

	const hasTransientReadFailure =
		runsSnap.status === 'busy' ||
		runsSnap.status === 'error' ||
		rawSessionsSnap.status === 'busy' ||
		rawSessionsSnap.status === 'error' ||
		profilesSnap.status === 'busy' ||
		profilesSnap.status === 'error';

	const scrubbed = ctx.scrub(report, false);
	if (!hasTransientReadFailure) {
		ctx.setCachedModelEfficacy({
			key: cacheKey,
			fsStamp,
			report: scrubbed,
		});
	}
	return scrubbed;
}

export function updateModelProfileOp(
	ctx: CrewServiceContext,
	req: CrewModelProfilePatchRequest
): CrewModelProfileMutationReceipt {
	ctx.requireCrew();
	const configDir = ctx.resolveEffectiveConfigDir();
	const hasOptions = req.replace !== undefined || req.expectedUpdatedAt !== undefined;
	const writeFn = writeUserModelProfilePatch as (
		dir: string,
		key: string,
		patch: CrewModelProfilePatchRequest['patch'],
		options?: { replace?: boolean; expectedUpdatedAt?: string | null }
	) => CrewModelProfileMutationReceipt;
	const receipt = hasOptions
		? writeFn(configDir, req.modelKey, req.patch, {
				replace: req.replace,
				expectedUpdatedAt: req.expectedUpdatedAt,
			})
		: writeUserModelProfilePatch(configDir, req.modelKey, req.patch);
	ctx.setCachedModelEfficacy(null);
	ctx.scheduleDelta({ kind: 'snapshot' });
	return ctx.scrub(receipt, false);
}

export function resetModelProfileOp(
	ctx: CrewServiceContext,
	req: string | CrewModelProfileResetRequest,
	options?: { expectedUpdatedAt?: string | null }
): CrewModelProfileMutationReceipt {
	ctx.requireCrew();
	const configDir = ctx.resolveEffectiveConfigDir();
	const modelKey = typeof req === 'string' ? req : req.modelKey;
	const expectedUpdatedAt =
		typeof req === 'string' ? options?.expectedUpdatedAt : req.expectedUpdatedAt;
	const receipt =
		expectedUpdatedAt !== undefined
			? resetUserModelProfile(configDir, modelKey, { expectedUpdatedAt })
			: resetUserModelProfile(configDir, modelKey);
	ctx.setCachedModelEfficacy(null);
	ctx.scheduleDelta({ kind: 'snapshot' });
	return ctx.scrub(receipt, false);
}

// ---------------------------------------------------------------------------
// Phase 8 Workflow Reuse & Sanitized Executive Exports (CP-09-02)
// ---------------------------------------------------------------------------

export async function getStandupDigestOp(
	ctx: CrewServiceContext,
	req: CrewStandupDigestRequest = {}
): Promise<CrewStandupDigest> {
	ctx.requireCrew();
	const requestedEnclaveId = req.enclaveId?.trim() || null;
	const ledger = ctx.ensureAnalyticsInputsLoaded(requestedEnclaveId);
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		requestedEnclaveId,
		ledger
	);
	const withheldHashes =
		requestedEnclaveId === null ? ctx.collectWithheldRegulatedWorkspaceHashes(ledger) : undefined;
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);

	const settings = ctx.readSettingsInternal();
	const workspaceScope =
		req.allWorkspaces === true
			? 'all'
			: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
	const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
	const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);

	const tasks = ctx.listTasksForCompartment(
		{
			workspaceHash: workspaceHash ?? undefined,
			workspaceScope,
			limit: 50,
		},
		requestedEnclaveId,
		ledger
	);
	const pushbacks = ctx.scrub(
		ctx.collectPushbackItems(
			{
				workspaceHash: workspaceHash ?? undefined,
				workspaceScope,
				includeResolved: true,
			},
			requestedEnclaveId,
			ledger
		),
		false
	);
	const rawAlerts = ctx.anomalyWatchdog.getAlerts({
		workspaceId: workspaceScope === 'all' ? undefined : (workspaceHash ?? undefined),
		includeAcknowledged: false,
	});
	const scopedAlerts = ctx.scrub(
		rawAlerts.filter((alert) => {
			if (requestedEnclaveId === null) {
				return (
					!alert.enclaveId &&
					ctx.isWorkspaceAllowedForCompartment(alert.workspaceId, null, wsEnclaveMeta)
				);
			}
			// Require the alert's own recorded enclaveId to match the requested enclave so
			// older commercial alerts (enclaveId == null) are never admitted via later workspace metadata.
			return (alert.enclaveId?.trim() || null) === requestedEnclaveId;
		}),
		false
	);
	const graphs: CrewGraphModel[] = [];
	for (const t of tasks.slice(0, 12)) {
		const g = ctx.getTaskGraphForCompartment(
			{ taskId: t.taskId, sanitized: req.sanitized === true },
			requestedEnclaveId,
			ledger
		);
		if (g) graphs.push(g);
	}
	const localRuns = ctx.cacheDb.isOpen()
		? ctx.cacheDb.listLocalPersonaRuns({
				limit: 500,
				enclaveId: requestedEnclaveId,
				excludeWorkspaceHashes: withheldHashes,
				activeLedgerSourceKey: ctx.getActiveLedgerSourceKey(),
			})
		: [];
	const cachedMaestroStats = ctx.getCachedMaestroStats();
	const scopedMaestroStats = cachedMaestroStats
		? {
				...cachedMaestroStats,
				attributedTurns: cachedMaestroStats.attributedTurns.filter((t) =>
					ctx.isWorkspaceAllowedForCompartment(t.workspaceHash, requestedEnclaveId, wsEnclaveMeta)
				),
			}
		: null;

	return generateStandupDigest({
		days: req.days,
		aiPolish: req.aiPolish === true,
		sanitized: req.sanitized === true,
		workspaceHash,
		workspaceScope,
		allWorkspaces: req.allWorkspaces === true,
		enclaveId: requestedEnclaveId,
		nowMs: ctx.now(),
		ledger,
		workspaces: allowedWorkspaces.map((w) => ({
			workspaceHash: w.workspaceHash,
			workspaceLabel: w.workspaceLabel,
			boards: w.boards,
			waveTelemetry: w.waveTelemetry,
			sidecars: w.sidecars,
		})),
		maestroStats: scopedMaestroStats,
		localRuns,
		tasks,
		pushbacks,
		watchdogAlerts: scopedAlerts,
		graphs,
		aiPolishDeps: ctx.standupAiPolishDeps,
	});
}

export async function exportDagAsPlaybookOp(
	ctx: CrewServiceContext,
	req: CrewPlaybookExportRequest
): Promise<CrewPlaybookExportReceipt> {
	ctx.requireCrew();
	const ledger = ctx.ensureAnalyticsInputsLoaded(null);
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		null,
		ledger
	);

	const tasks = ctx.listTasks({ workspaceScope: 'all', limit: 200 });
	const task = tasks.find((t) => t.taskId === req.taskId) ?? null;
	const graph = task
		? ctx.getTaskGraph({ taskId: task.taskId, sanitized: req.sanitized === true })
		: null;

	let matchingBoard: ParsedFlashMobBoard | null = null;
	let matchingBoardWorkspaceHash: string | null = null;
	if (task?.flashmobSlug && task.workspaceHash) {
		const matchingWs = allowedWorkspaces.find((ws) => ws.workspaceHash === task.workspaceHash);
		if (matchingWs) {
			const found = matchingWs.boards.find((b) => b.slug === task.flashmobSlug);
			if (found) {
				matchingBoard = found;
				matchingBoardWorkspaceHash = matchingWs.workspaceHash;
			}
		}
	}

	const userDataDir = ctx.explicitUserDataDir ?? path.dirname(ctx.cacheDb.path);

	return await exportCrewDagAsPlaybookAsync({
		...req,
		task,
		graph,
		board: matchingBoard,
		boardWorkspaceHash: matchingBoardWorkspaceHash,
		userDataDir,
		nowMs: ctx.now(),
	});
}

export function exportExecutiveReviewOp(
	ctx: CrewServiceContext,
	req: CrewExecutiveReviewRequest = {}
): CrewExecutiveReview {
	ctx.requireCrew();
	const requestedEnclaveId = req.enclaveId?.trim() || null;
	const ledger = ctx.ensureAnalyticsInputsLoaded(requestedEnclaveId);
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		requestedEnclaveId,
		ledger
	);
	const withheldHashes =
		requestedEnclaveId === null ? ctx.collectWithheldRegulatedWorkspaceHashes(ledger) : undefined;
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);

	const settings = ctx.readSettingsInternal();
	const workspaceScope =
		req.allWorkspaces === true
			? 'all'
			: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
	const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
	const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);
	const localRuns = ctx.cacheDb.isOpen()
		? ctx.cacheDb.listLocalPersonaRuns({
				limit: 500,
				enclaveId: requestedEnclaveId,
				excludeWorkspaceHashes: withheldHashes,
				activeLedgerSourceKey: ctx.getActiveLedgerSourceKey(),
			})
		: [];
	const cachedMaestroStats = ctx.getCachedMaestroStats();
	const scopedMaestroStats = cachedMaestroStats
		? {
				...cachedMaestroStats,
				attributedTurns: cachedMaestroStats.attributedTurns.filter((t) =>
					ctx.isWorkspaceAllowedForCompartment(t.workspaceHash, requestedEnclaveId, wsEnclaveMeta)
				),
			}
		: null;

	return generateExecutiveReview({
		horizon: req.horizon ?? '1q',
		windowMode: req.windowMode ?? settings.defaultWindowMode ?? 'rolling',
		format: req.format ?? 'md',
		sanitized: req.sanitized === true,
		workspaceHash,
		workspaceScope,
		allWorkspaces: req.allWorkspaces === true,
		enclaveId: requestedEnclaveId,
		allowEnclaveSanitized: req.allowEnclaveSanitized === true,
		nowMs: ctx.now(),
		ledger,
		workspaces: allowedWorkspaces.map((w) => ({
			workspaceHash: w.workspaceHash,
			workspaceLabel: w.workspaceLabel,
			boards: w.boards,
			waveTelemetry: w.waveTelemetry,
		})),
		maestroStats: scopedMaestroStats,
		localRuns,
	});
}

export function exportYearbookOp(
	ctx: CrewServiceContext,
	req: CrewYearbookRequest = {}
): CrewYearbookCard {
	ctx.requireCrew();
	const requestedEnclaveId = req.enclaveId?.trim() || null;
	const ledger = ctx.ensureAnalyticsInputsLoaded(requestedEnclaveId);
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		requestedEnclaveId,
		ledger
	);
	const withheldHashes =
		requestedEnclaveId === null ? ctx.collectWithheldRegulatedWorkspaceHashes(ledger) : undefined;
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);

	const settings = ctx.readSettingsInternal();
	const workspaceScope =
		req.allWorkspaces === true
			? 'all'
			: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
	const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
	const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);
	const localRuns = ctx.cacheDb.isOpen()
		? ctx.cacheDb.listLocalPersonaRuns({
				limit: 500,
				enclaveId: requestedEnclaveId,
				excludeWorkspaceHashes: withheldHashes,
				activeLedgerSourceKey: ctx.getActiveLedgerSourceKey(),
			})
		: [];
	const banterHistory = ctx.cacheDb.isOpen()
		? ctx.cacheDb.listBanterHistory(undefined, 100).filter((b) => {
				let receiptRefs: string[] = [];
				try {
					const parsed: unknown = JSON.parse(b.receiptRefsJson);
					if (Array.isArray(parsed)) {
						receiptRefs = parsed.filter((x): x is string => typeof x === 'string');
					}
				} catch {
					receiptRefs = [];
				}
				const banterWsHash = extractBanterWorkspaceHash(receiptRefs);
				if (requestedEnclaveId === null) {
					return (
						banterWsHash === null ||
						ctx.isWorkspaceAllowedForCompartment(banterWsHash, null, wsEnclaveMeta)
					);
				}
				return (
					banterWsHash !== null &&
					ctx.isWorkspaceAllowedForCompartment(banterWsHash, requestedEnclaveId, wsEnclaveMeta)
				);
			})
		: [];
	const includeBlooper =
		req.includeBlooper !== undefined ? req.includeBlooper : settings.defaultBanterLevel !== 'off';
	const cachedMaestroStats = ctx.getCachedMaestroStats();
	const scopedMaestroStats = cachedMaestroStats
		? {
				...cachedMaestroStats,
				attributedTurns: cachedMaestroStats.attributedTurns.filter((t) =>
					ctx.isWorkspaceAllowedForCompartment(t.workspaceHash, requestedEnclaveId, wsEnclaveMeta)
				),
			}
		: null;

	return generateYearbookCard({
		horizon: req.horizon ?? '1q',
		windowMode: req.windowMode ?? settings.defaultWindowMode ?? 'rolling',
		format: req.format ?? 'md',
		sanitized: req.sanitized !== false,
		includeBlooper,
		themePolarity: req.themePolarity ?? 'dark',
		workspaceHash,
		workspaceScope,
		allWorkspaces: req.allWorkspaces === true,
		enclaveId: requestedEnclaveId,
		allowEnclaveSanitized: req.allowEnclaveSanitized === true,
		nowMs: ctx.now(),
		ledger,
		workspaces: allowedWorkspaces.map((w) => ({
			workspaceHash: w.workspaceHash,
			workspaceLabel: w.workspaceLabel,
			boards: w.boards,
			waveTelemetry: w.waveTelemetry,
		})),
		maestroStats: scopedMaestroStats,
		localRuns,
		banterHistory,
	});
}
