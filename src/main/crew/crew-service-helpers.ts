/**
 * Cohesive pure & stateless helper module extracted from `CrewService` (`crew-service.ts`).
 *
 * 100% Electron-free; holds bounded dedup structures, empty metric scaffolds, FS stamp
 * fingerprinting, enclave metadata indexing, dossier export formatting, explicit task
 * completion status resolution, and Model Efficacy compartment/provenance filtering.
 */

import * as fs from 'fs';
import * as path from 'path';
import { CREW_CONTRIBUTION_HORIZONS } from '../../shared/crew/constants';
import type { CrewDossierExportRequest, CrewDossierExportResult } from '../../shared/crew/ipc';
import {
	stripSocialStatsForExecutiveExport,
	type CrewDossier,
	type CrewDossierAuditedMetrics,
	type CrewGraphModel,
	type CrewModelRunRecord,
	type CrewTaskSession,
	type CrewWorkspaceScope,
} from '../../shared/crew/types';
import { formatCost } from '../../shared/formatters';
import { isCompartmentAllowed, isRegulatedCompliancePosture } from './crew-math-utils';
import { CREW_REDACTION_VERIFIED_STAMP, redactCrewText } from './dlp-redactor';
import type { CrewLedgerSnapshot } from './ingestors/crew-ledger-reader';
import {
	extractFlashmobSlugFromRun,
	resolveTrustedRunWorkspaceHash16,
} from './ingestors/live-model-efficacy-synthesizer';
import type { CrewRawSessionRecord } from './ingestors/model-efficacy-reader';
import type { WatchedWorkspaceTarget } from './ingestors/workspace-watcher';

// ---------------------------------------------------------------------------
// Bounded LRU/FIFO Deduplication Set (Memory-Leak Guard)
// ---------------------------------------------------------------------------

export const DEFAULT_MAX_NOTIFIED_ENTITIES = 2_000;

/**
 * Bounded insertion-ordered deduplication set with LRU recency refresh and oldest-entry eviction.
 * Prevents unbounded heap growth on long-running Maestro sessions.
 */
export class BoundedDedupSet {
	private readonly entries = new Set<string>();
	private readonly maxSize: number;

	constructor(maxSize = DEFAULT_MAX_NOTIFIED_ENTITIES) {
		this.maxSize = Math.max(16, Math.floor(maxSize));
	}

	get size(): number {
		return this.entries.size;
	}

	has(key: string): boolean {
		if (!this.entries.has(key)) return false;
		// Refresh LRU recency on hit
		this.entries.delete(key);
		this.entries.add(key);
		return true;
	}

	add(key: string): void {
		if (this.entries.has(key)) {
			this.entries.delete(key);
			this.entries.add(key);
			return;
		}
		this.entries.add(key);
		while (this.entries.size > this.maxSize) {
			const oldest = this.entries.values().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	clear(): void {
		this.entries.clear();
	}
}

// ---------------------------------------------------------------------------
// Empty Metrics Scaffold
// ---------------------------------------------------------------------------

export function buildEmptyAuditedMetrics(): CrewDossierAuditedMetrics {
	return {
		runsCount: 0,
		verifiedRunsCount: 0,
		runsByTier: { tierA: 0, tierB: 0, tierC: 0 },
		slicesOwned: 0,
		verificationsPerformed: 0,
		distinctEfforts: 0,
		milestonesTouched: 0,
		activeHours: null,
		tokensInput: 0,
		tokensOutput: 0,
		tokensCacheRead: 0,
		tokensCacheWrite: 0,
		grossTokens: 0,
		billableTokens: 0,
		cacheHitPct: null,
		cacheSavingsUsd: null,
		totalCostUsd: null,
		totalAuditedVv: 0,
		vvPerUsd: null,
		vvPerMillionBillableTokens: null,
		vvPerMillionGrossTokens: null,
		deliveryPaceVvPerHr: null,
		firstPassGateRatePct: null,
		firstPassGatePassedCount: 0,
		firstPassGateEvaluatedCount: 0,
		wilson95Ci: null,
		sampleTier: 'no_data',
		pricedTurnCoveragePct: null,
		pricedTurnsCount: 0,
		totalTurnsCount: 0,
		retryChurnRunsCount: 0,
		retryChurnRatePct: null,
		retryTokenWastePct: null,
		avgReviewRounds: null,
		maxReviewRounds: 0,
		openCriticalRisks: 0,
		latencyDistribution: {
			sampleCount: 0,
			p50Ms: null,
			p25Ms: null,
			p75Ms: null,
			iqrMs: null,
			p95Ms: null,
			minMs: null,
			maxMs: null,
			source: 'none',
		},
		unverifiedRunsCount: 0,
		unverifiedCostUsd: null,
		specialtyCounters: {
			bloatCutUsd: 0,
			slicesVerified: 0,
			frictionRemoved: 0,
			vectorsBlocked: 0,
			invariantsLocked: 0,
			rootCausesResolved: 0,
			liveGlassProofs: 0,
		},
		firstSeenAtMs: null,
		lastActiveAtMs: null,
	};
}

// ---------------------------------------------------------------------------
// Filesystem Fingerprinting & Enclave Metadata Helpers
// ---------------------------------------------------------------------------

/**
 * Lightweight stat fingerprint over active workspace FlashMob boards, plans, telemetry,
 * and root persona sidecars so any disk edit invalidates cached workspace data immediately.
 */
export function computeWorkspaceFsStamp(targets: readonly WatchedWorkspaceTarget[]): string {
	const parts: string[] = [];
	const statToken = (filePath: string): string => {
		try {
			const st = fs.statSync(filePath);
			return `${Math.trunc(st.mtimeMs)}:${st.size}`;
		} catch {
			return '0';
		}
	};

	for (const t of targets) {
		const root = t.workspaceRoot;
		parts.push(`${t.workspaceId}|${root}`);
		const fmRoot = path.join(root, '.crew', 'flashmob');
		try {
			const entries = fs
				.readdirSync(fmRoot, { withFileTypes: true })
				.filter((d) => d.isDirectory())
				.map((d) => d.name)
				.sort()
				.slice(0, 64);
			parts.push(`fm:${entries.length}`);
			for (const slug of entries) {
				const dir = path.join(fmRoot, slug);
				parts.push(
					`${slug}:${statToken(path.join(dir, 'board.md'))}:${statToken(path.join(dir, 'plan.json'))}`
				);
			}
		} catch {
			parts.push('fm:none');
		}
		parts.push(
			`wt:${statToken(path.join(root, '.local', 'wave-telemetry.sqlite'))}:${statToken(path.join(root, '.local', 'wave-telemetry.sqlite-wal'))}`
		);
		parts.push(
			`sc:${statToken(path.join(root, '.rainmaker.json'))}:${statToken(path.join(root, '.measureup.json'))}:${statToken(path.join(root, '.crew.json'))}`
		);
	}
	return parts.join(';');
}

export function computeModelEfficacyFsStamp(configDir: string): string {
	const targets = [
		path.join(configDir, 'telemetry', 'crew-hq.sqlite'),
		path.join(configDir, 'telemetry', 'crew-hq.sqlite-wal'),
		path.join(configDir, 'telemetry', 'model-runs.json'),
		path.join(configDir, 'telemetry', 'sessions-cache.json'),
		path.join(configDir, 'model-profiles.json'),
	];
	const parts: string[] = [];
	for (const filePath of targets) {
		try {
			const st = fs.lstatSync(filePath);
			parts.push(`${st.size}:${Math.trunc(st.mtimeMs)}`);
		} catch {
			parts.push('missing');
		}
	}
	return parts.join('|');
}

export interface WorkspaceEnclaveMeta {
	enclaveId: string | null;
	compliancePosture: string | null;
}

export function buildWorkspaceEnclaveMetaMap(
	ledger: CrewLedgerSnapshot | null
): Map<string, WorkspaceEnclaveMeta> {
	const teamById = new Map((ledger?.teams ?? []).map((t) => [t.teamId, t]));
	const wsEnclaveMeta = new Map<string, WorkspaceEnclaveMeta>();
	for (const effort of ledger?.efforts ?? []) {
		const team = effort.teamId ? teamById.get(effort.teamId) : undefined;
		const effEnclave = effort.enclaveId ?? team?.enclaveId ?? null;
		const effPosture = team?.compliancePosture ?? null;
		const trimmedHash = effort.workspaceHash.trim();
		const lowerHash = trimmedHash.toLowerCase();
		const keys = Array.from(
			new Set([trimmedHash, lowerHash, lowerHash.slice(0, 16)].filter(Boolean))
		);
		for (const key of keys) {
			const existing = wsEnclaveMeta.get(key);
			const existingRegulated =
				existing !== undefined &&
				(existing.enclaveId !== null || isRegulatedCompliancePosture(existing.compliancePosture));
			const nextRegulated = effEnclave !== null || isRegulatedCompliancePosture(effPosture);
			if (!existing) {
				wsEnclaveMeta.set(key, {
					enclaveId: effEnclave,
					compliancePosture: effPosture,
				});
			} else if (nextRegulated) {
				wsEnclaveMeta.set(key, {
					enclaveId: effEnclave ?? existing.enclaveId ?? null,
					compliancePosture: isRegulatedCompliancePosture(effPosture)
						? effPosture
						: (existing.compliancePosture ?? effPosture ?? null),
				});
			} else if (!existingRegulated && effPosture !== null) {
				wsEnclaveMeta.set(key, {
					enclaveId: existing.enclaveId,
					compliancePosture: effPosture,
				});
			}
		}
	}
	for (const withheldHash of ledger?.withheldRegulatedWorkspaceHashes ?? []) {
		const trimmed = withheldHash.trim();
		if (!trimmed) continue;
		const lower = trimmed.toLowerCase();
		const shortKey = lower.slice(0, 16);
		const withheldMeta: WorkspaceEnclaveMeta = {
			enclaveId: '__withheld_regulated__',
			compliancePosture: 'regulated_custom',
		};
		for (const key of new Set([trimmed, lower, shortKey])) {
			if (!key) continue;
			wsEnclaveMeta.set(key, withheldMeta);
		}
	}
	return wsEnclaveMeta;
}

// ---------------------------------------------------------------------------
// Explicit Task Completion Status Resolution (CodeRabbit I4)
// ---------------------------------------------------------------------------

/**
 * Derive `CrewTaskSession['status']` from explicit completion semantics (`activePhaseLabel`
 * and verified segment status) rather than rounded display progress percentages.
 */
export function resolveCrewGraphTaskStatus(
	graph: Pick<CrewGraphModel, 'activePhaseLabel' | 'overallProgressPct' | 'segments'>
): CrewTaskSession['status'] {
	const isExplicitlyCompleted =
		graph.activePhaseLabel === 'Completed' &&
		(graph.segments.length === 0 || graph.segments.every((seg) => seg.status === 'verified'));
	if (isExplicitlyCompleted) {
		return 'completed';
	}
	if (graph.activePhaseLabel.includes('Blocked')) {
		return 'blocked';
	}
	if (graph.activePhaseLabel.includes('Verifying') || graph.activePhaseLabel.includes('Critic')) {
		return 'waiting_review';
	}
	if (graph.overallProgressPct > 0 || graph.activePhaseLabel === 'Active Execution') {
		return 'running';
	}
	return 'queued';
}

// ---------------------------------------------------------------------------
// Model Efficacy Provenance & Compartment Filtering (CodeRabbit I1)
// ---------------------------------------------------------------------------

export function filterModelRunsForScopeAndCompartment(
	runs: readonly CrewModelRunRecord[],
	options: {
		workspaceScope: CrewWorkspaceScope;
		activeWsHash16: string | null;
		requestedEnclaveId: string | null;
		wsEnclaveMeta: ReadonlyMap<string, WorkspaceEnclaveMeta>;
	}
): CrewModelRunRecord[] {
	const { workspaceScope, activeWsHash16, requestedEnclaveId, wsEnclaveMeta } = options;
	return runs.filter((r) => {
		const runWs16 = resolveTrustedRunWorkspaceHash16(r);
		if (requestedEnclaveId !== null) {
			// Explicit regulated enclave view: only include runs tagged to workspaces in this enclave
			if (!runWs16) return false;
			const meta = wsEnclaveMeta.get(runWs16) ?? {
				enclaveId: null,
				compliancePosture: null,
			};
			if (!isCompartmentAllowed(meta, requestedEnclaveId)) return false;
			return !(workspaceScope === 'current' && activeWsHash16 && runWs16 !== activeWsHash16);
		}
		// Commercial compartment: exclude any run tagged to a regulated-enclave workspace
		if (runWs16) {
			const meta = wsEnclaveMeta.get(runWs16) ?? {
				enclaveId: null,
				compliancePosture: null,
			};
			if (!isCompartmentAllowed(meta, null)) return false;
		}
		if (workspaceScope === 'current' && activeWsHash16) {
			// Keep hashless historical workspace runs (live_flashmob / live_session / manual) out of
			// workspace-attributed totals; only global benchmarks lack a workspace hash.
			const isGlobalBenchmark = !r.runSource || r.runSource === 'benchmark';
			return runWs16 ? runWs16 === activeWsHash16 : isGlobalBenchmark;
		}
		return true;
	});
}

export function filterRawSessionsForScopeAndCompartment(
	sessions: readonly CrewRawSessionRecord[],
	options: {
		workspaceScope: CrewWorkspaceScope;
		activeWsHash16: string | null;
		requestedEnclaveId: string | null;
		wsEnclaveMeta: ReadonlyMap<string, WorkspaceEnclaveMeta>;
	}
): CrewRawSessionRecord[] {
	const { workspaceScope, activeWsHash16, requestedEnclaveId, wsEnclaveMeta } = options;
	return sessions.filter((s) => {
		const sessionWs16 = s.workspaceHash ? s.workspaceHash.trim().toLowerCase().slice(0, 16) : '';
		if (requestedEnclaveId !== null) {
			if (!sessionWs16) return false;
			const meta = wsEnclaveMeta.get(sessionWs16) ?? {
				enclaveId: null,
				compliancePosture: null,
			};
			if (!isCompartmentAllowed(meta, requestedEnclaveId)) return false;
			return !(workspaceScope === 'current' && activeWsHash16 && sessionWs16 !== activeWsHash16);
		}
		if (sessionWs16) {
			const meta = wsEnclaveMeta.get(sessionWs16) ?? {
				enclaveId: null,
				compliancePosture: null,
			};
			if (!isCompartmentAllowed(meta, null)) return false;
		}
		if (workspaceScope === 'current' && activeWsHash16) {
			return Boolean(sessionWs16) && sessionWs16 === activeWsHash16;
		}
		return true;
	});
}

/**
 * Prevent hashless legacy `live_flashmob` SQLite rows from double-counting alongside
 * freshly synthesized live board rows for the same FlashMob slug.
 */
export function mergeAndDeduplicateLiveModelRuns(
	scopedSqliteRuns: readonly CrewModelRunRecord[],
	synthesizedLiveRuns: readonly CrewModelRunRecord[]
): CrewModelRunRecord[] {
	if (synthesizedLiveRuns.length === 0) {
		return [...scopedSqliteRuns];
	}
	const synthesizedSlugs = new Set<string>();
	for (const syn of synthesizedLiveRuns) {
		const slug = extractFlashmobSlugFromRun(syn);
		if (slug) synthesizedSlugs.add(slug);
	}
	const dedupedSqlite = scopedSqliteRuns.filter((r) => {
		if (r.runSource !== 'live_flashmob') return true;
		const resolvedWs = resolveTrustedRunWorkspaceHash16(r);
		if (resolvedWs) return true;
		const slug = extractFlashmobSlugFromRun(r);
		return !slug || !synthesizedSlugs.has(slug);
	});
	return [...dedupedSqlite, ...synthesizedLiveRuns];
}

// ---------------------------------------------------------------------------
// Executive Dossier Export Formatter
// ---------------------------------------------------------------------------

export function renderDossierExportResult(
	dossier: CrewDossier,
	req: Pick<CrewDossierExportRequest, 'format' | 'includeBanter' | 'sanitized'>,
	generatedAtMs: number
): CrewDossierExportResult {
	const format = req.format ?? 'md';
	const includeBanter = req.includeBanter === true;
	const sanitized = req.sanitized === true;

	if (format === 'json') {
		const exportObj = includeBanter
			? {
					...dossier,
					...(sanitized ? { redactionStamp: CREW_REDACTION_VERIFIED_STAMP } : {}),
				}
			: {
					...stripSocialStatsForExecutiveExport(dossier),
					...(sanitized ? { redactionStamp: CREW_REDACTION_VERIFIED_STAMP } : {}),
				};
		return {
			personaId: dossier.profile.id,
			format: 'json',
			includeBanter,
			sanitized,
			content: redactCrewText(JSON.stringify(exportObj, null, 2), { preserveNewlines: true }).text,
			generatedAtMs,
		};
	}

	const m = dossier.auditedMetrics;
	const lines: string[] = [
		`# Crew Dossier: ${dossier.profile.displayName} (${dossier.profile.handle})`,
		...(sanitized ? [`> ${CREW_REDACTION_VERIFIED_STAMP} (Sanitized Share Card)`] : []),
		'',
		'## Audited Performance KPIs',
		`- **Total Audited VV:** ${m.totalAuditedVv.toFixed(2)}`,
		`- **First-Pass Gate Rate:** ${m.firstPassGateRatePct !== null ? `${m.firstPassGateRatePct.toFixed(1)}% (${m.firstPassGatePassedCount}/${m.firstPassGateEvaluatedCount})` : 'n/a'}`,
		`- **VV / USD:** ${m.vvPerUsd !== null ? m.vvPerUsd.toFixed(2) : 'n/a'}`,
		`- **Billable Tokens:** ${m.billableTokens.toLocaleString()} (Gross: ${m.grossTokens.toLocaleString()})`,
		`- **Total Cost USD:** ${m.totalCostUsd !== null ? formatCost(m.totalCostUsd) : 'n/a'}`,
		`- **Sample Tier:** ${m.sampleTier} (n=${m.verifiedRunsCount} verified runs)`,
		`- **Open Critical Risks:** ${m.openCriticalRisks}`,
		'',
		'## 5-Horizon Contribution Spotlights',
	];

	for (const h of CREW_CONTRIBUTION_HORIZONS) {
		const hl = dossier.highlights[h];
		lines.push(
			`- **${h.toUpperCase()}:** ${hl.title}${hl.cisScore !== null ? ` (CIS ${hl.cisScore})` : ''} - ${hl.summary}`
		);
	}

	if (includeBanter) {
		lines.push('');
		lines.push('## Team Banter & Commendations (Non-Audited)');
		lines.push(`- **Kudos Count (Non-VV):** ${dossier.socialStats.kudosCount}`);
		lines.push(`- **Roasts Survived (Non-VV):** ${dossier.socialStats.roastsSurvivedCount}`);
		if (dossier.socialStats.managerStamp) {
			lines.push(
				`- **Manager Stamp (Non-VV):** ${dossier.socialStats.managerStamp.label} - ${dossier.socialStats.managerStamp.note}`
			);
		}
	}

	return {
		personaId: dossier.profile.id,
		format: 'md',
		includeBanter,
		sanitized,
		content: redactCrewText(lines.join('\n'), { preserveNewlines: true }).text,
		generatedAtMs,
	};
}
