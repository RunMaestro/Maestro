/**
 * Pure, bundle-safe TypeScript contracts for Maestro Crew (`com.maestro.crew`).
 *
 * Reconciled against board.md Post #18 and Post #19:
 * - Zero Electron, zero Node `fs`, zero React imports.
 * - `personaId` is always an open `string` (validated at runtime by `CREW_PERSONA_ID_RE`),
 *   never a closed union, so dynamic registry and DomainCraft personas load cleanly.
 * - Hard `INV-CREW-FUN-01` DTO separation between `CrewDossier.auditedMetrics` and
 *   `CrewDossier.socialStats`.
 * - `workspace_root_canonical` is explicitly omitted from every shared DTO type (INV-13).
 */

import type { DirectorNotesNarrative } from '../directorNotesNarrative';
import {
	CREW_ANALYTICS_HORIZONS,
	CREW_ANTIGRAVITY_MODES,
	CREW_BANTER_KINDS,
	CREW_BANTER_LEVELS,
	CREW_CANONICAL_TROPHY_IDS,
	CREW_CONTRIBUTION_HORIZONS,
	CREW_DIFF_PROVENANCES,
	CREW_POSTURE_AUTONOMY_LEVELS,
	CREW_PUSHBACK_ACTIONS,
	CREW_PUSHBACK_SEVERITIES,
	CREW_PUSHBACK_STATUSES,
	CREW_REVIEW_EXPORT_FORMATS,
	CREW_SAMPLE_TIERS,
	CREW_SETUP_PHASES,
	CREW_SETUP_PRESETS,
	CREW_SQUAD_DRAFT_PRESETS,
	CREW_SQUAD_VERIFICATION_MODES,
	CREW_WINDOW_MODES,
	CREW_YEARBOOK_EXPORT_FORMATS,
	CREW_YEARBOOK_HORIZONS,
	FORBIDDEN_CREW_DTO_KEYS,
	PLAYBOOK_UNTRUSTED_HEADER,
	YEARBOOK_WATERCOOLER_BADGE,
} from './constants';

// ---------------------------------------------------------------------------
// Core Enum / Primitive Unions
// ---------------------------------------------------------------------------

export type CrewDataProvenance = 'crew_ledger' | 'flashmob_telemetry' | 'maestro_live' | 'merged';

export type CrewContributionHorizon = (typeof CREW_CONTRIBUTION_HORIZONS)[number];

export type CrewWindowMode = (typeof CREW_WINDOW_MODES)[number];

export type CrewBanterLevel = (typeof CREW_BANTER_LEVELS)[number];

export type CrewBanterKind = (typeof CREW_BANTER_KINDS)[number];

export type CrewSampleTier = (typeof CREW_SAMPLE_TIERS)[number];

export type CrewPersonaKind =
	| 'core'
	| 'specialist'
	| 'domaincraft'
	| 'session_ephemeral'
	| 'plugin_pack';

export type CrewEngagementStatus =
	| 'idle'
	| 'hired'
	| 'engaged'
	| 'verifying'
	| 'blocked'
	| 'benched';

export type CrewRigorLevel = 'lite' | 'full' | 'paranoid' | 'off';

export type CrewAutonomyLevel = 'autopilot' | 'critical_only' | 'strategic' | 'boardroom';

export type CrewGateAuditState = 'pass' | 'fail' | 'unknown';

export type CrewGateLedgerBadge = 'BULLETPROOF' | 'FAULT' | 'UNVERIFIED';

export type CrewCisWeightProfile = 'standard_delivery' | 'gate_specialist';

export type CrewAcceptanceAuthority = 'executive' | 'rainmaker';

export type CrewWorkspaceScope = 'current' | 'all';

// ---------------------------------------------------------------------------
// Persona Profile & Roster
// ---------------------------------------------------------------------------

export interface CrewAlterEgo {
	id: string;
	name: string;
}

export interface CrewPersonaProfile {
	/** Open persona ID validated by `CREW_PERSONA_ID_RE` (never a closed union). */
	id: string;
	handle: string;
	displayName: string;
	version: string;
	kind: CrewPersonaKind;
	squad: string;
	roleSummary: string;
	wireEnvelope: string | null;
	storeFile: string | null;
	skills: string[];
	gates: string[];
	pushbackDomain: string;
	alterEgos: CrewAlterEgo[];
	activeAlterEgoId: string | null;
	avatarDataUrl: string | null;
	accentColor: string;
	installed: boolean;
	hired: boolean;
	engagementStatus: CrewEngagementStatus;
	/** Read-only posture badge in MVP (editable writes deferred to Phase 2). */
	rigorLevel: CrewRigorLevel;
	banterLevel: CrewBanterLevel;
	nickname: string | null;
	source: 'crew_registry' | 'workspace_manifest' | 'plugin_pack' | 'builtin_fallback' | 'ephemeral';
	/** Optional provenance for Tier-0 community plugin persona packs (Floor #8). */
	packProvenance?: {
		pluginId: string;
		packId: string;
		trustStatus: CrewPersonaPackTrustStatus;
		badge: 'Community / Unverified' | 'Verified Plugin';
	} | null;
}

// ---------------------------------------------------------------------------
// Live Task Session & Graph / UML Model
// ---------------------------------------------------------------------------

export interface CrewBoardAuditGates {
	disjointOwnership: CrewGateAuditState;
	verified1to4: CrewGateAuditState;
	idempotentBoard: CrewGateAuditState;
}

export interface CrewTaskSession {
	taskId: string;
	workspaceHash: string;
	/** Basename / display label only (INV-13: no raw canonical workspace path). */
	workspaceLabel: string;
	maestroSessionId: string | null;
	maestroTabId: string | null;
	flashmobSlug: string | null;
	effortId: string | null;
	provenance: CrewDataProvenance;
	title: string;
	promptPreview: string;
	status: 'queued' | 'running' | 'waiting_review' | 'completed' | 'blocked' | 'failed';
	progressPct: number;
	engagedPersonaIds: string[];
	hiredPersonaIds: string[];
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	costUsd: number | null;
	vvProduced: number;
	startedAtMs: number;
	updatedAtMs: number;
	endedAtMs: number | null;
	boardAuditGates: CrewBoardAuditGates;
	gateLedgerBadge: CrewGateLedgerBadge;
}

export type CrewNodeStatus =
	| 'queued'
	| 'dispatched'
	| 'working'
	| 'in_review'
	| 'changes_requested'
	| 'verified'
	| 'blocked'
	| 'failed';

export interface CrewGraphNode {
	id: string;
	personaId: string | null;
	displayName: string;
	role: string;
	kind: 'coordinator' | 'worker' | 'verifier' | 'monitor';
	status: CrewNodeStatus;
	progressPct: number;
	ownedPaths: string[];
	checksHandles: string[];
	waveNumber: number;
	layer: number;
	laneIndex: number;
	tokensTotal: number;
	costUsd: number | null;
	vvProduced: number;
	reviewRounds: number;
	maxReviewRounds: number;
	lastActivityAtMs: number | null;
	clusterId: string | null;
}

export type CrewEdgeKind =
	| 'brief'
	| 'owns_slice'
	| 'verifies'
	| 'depends_on'
	| 'handoff'
	| 'review_pass'
	| 'review_reject'
	| 'pushback'
	| 'sync';

export interface CrewGraphEdge {
	id: string;
	fromNodeId: string;
	toNodeId: string;
	kind: CrewEdgeKind;
	label: string;
	active: boolean;
	postNumber: number | null;
	timestampMs: number | null;
}

export interface CrewSequenceStep {
	stepIndex: number;
	postNumber: number | null;
	fromNodeId: string;
	toNodeId: string;
	kind: CrewEdgeKind | 'banter' | 'tool_event';
	wireTag: string | null;
	summary: string;
	verdict: 'pass' | 'reject' | 'info' | 'blocked';
	timestampMs: number | null;
	latencyMs: number | null;
}

export interface CrewProgressSegment {
	nodeId: string;
	personaId: string | null;
	label: string;
	status: CrewNodeStatus;
	weight: number;
	completionPct: number;
}

export interface CrewGraphOverflowCluster {
	clusterId: string;
	label: string;
	phase: string;
	memberNodeIds: string[];
	memberCount: number;
	status: CrewNodeStatus;
	expanded: boolean;
}

export interface CrewGraphModel {
	taskId: string;
	revision: number;
	generatedAtMs: number;
	overallProgressPct: number;
	activePhaseLabel: string;
	/** Step index when replaying history (`null` means live head). */
	atStep: number | null;
	/** Total available sequence steps for time-travel replay scrubbing. */
	totalSteps: number;
	/** Live 3-gate board-audit health pills surfaced beside the progress bar. */
	boardAuditGates: CrewBoardAuditGates;
	segments: CrewProgressSegment[];
	nodes: CrewGraphNode[];
	edges: CrewGraphEdge[];
	sequenceSteps: CrewSequenceStep[];
	overflowClusters: CrewGraphOverflowCluster[];
	truncated: {
		nodesOmitted: number;
		edgesOmitted: number;
		stepsOmitted: number;
	};
	boardParseWarning: string | null;
}

// ---------------------------------------------------------------------------
// Audited Dossier Metrics vs. Social Stats (INV-CREW-FUN-01 Hard Separation)
// ---------------------------------------------------------------------------

export interface CrewLatencyDistribution {
	sampleCount: number;
	p50Ms: number | null;
	p25Ms: number | null;
	p75Ms: number | null;
	iqrMs: number | null;
	/** Gated at `sampleCount >= 20`; `null` when underpowered. */
	p95Ms: number | null;
	minMs: number | null;
	maxMs: number | null;
	source: 'raw_turns' | 'run_level_p95' | 'none';
}

export interface CrewSpecialtyCounters {
	bloatCutUsd: number;
	slicesVerified: number;
	frictionRemoved: number;
	vectorsBlocked: number;
	invariantsLocked: number;
	rootCausesResolved: number;
	liveGlassProofs: number;
}

/**
 * Strictly audited quantitative KPIs (INV-CREW-FUN-01).
 * Cost, VV yield, and rate fields are nullable so `n = 0` or unpriced turns
 * never render fabricated `0` or `$0.00` values.
 * Cross-team VV lives on Team/Fleet rollups and is never folded into a single
 * persona's `totalAuditedVv` or `vvPerUsd`.
 */
export interface CrewDossierAuditedMetrics {
	runsCount: number;
	verifiedRunsCount: number;
	runsByTier: {
		tierA: number;
		tierB: number;
		tierC: number;
	};
	slicesOwned: number;
	verificationsPerformed: number;
	distinctEfforts: number;
	milestonesTouched: number;
	activeHours: number | null;
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	grossTokens: number;
	billableTokens: number;
	cacheHitPct: number | null;
	cacheSavingsUsd: number | null;
	totalCostUsd: number | null;
	totalAuditedVv: number;
	vvPerUsd: number | null;
	vvPerMillionBillableTokens: number | null;
	vvPerMillionGrossTokens: number | null;
	deliveryPaceVvPerHr: number | null;
	firstPassGateRatePct: number | null;
	firstPassGatePassedCount: number;
	firstPassGateEvaluatedCount: number;
	wilson95Ci: [number, number] | null;
	sampleTier: CrewSampleTier;
	pricedTurnCoveragePct: number | null;
	pricedTurnsCount: number;
	totalTurnsCount: number;
	retryChurnRunsCount: number;
	retryChurnRatePct: number | null;
	retryTokenWastePct: number | null;
	avgReviewRounds: number | null;
	maxReviewRounds: number;
	/** Point-in-time gauge: latest stat_id per active effort only (never summed over history). */
	openCriticalRisks: number;
	latencyDistribution: CrewLatencyDistribution;
	unverifiedRunsCount: number;
	unverifiedCostUsd: number | null;
	specialtyCounters: CrewSpecialtyCounters;
	firstSeenAtMs: number | null;
	lastActiveAtMs: number | null;
}

export interface CrewManagerStamp {
	stampId: string;
	label: string;
	note: string;
	/** Always true so UI and exports explicitly distinguish Non-VV fun stamps. */
	nonVvBadge: true;
	createdAtMs: number;
}

export interface CrewCommendation {
	commendationId: string;
	personaId: string;
	workspaceHash: string | null;
	taskId: string | null;
	note: string;
	nonVvBadge: true;
	createdAtMs: number;
}

export interface CrewBanterEvent {
	banterId: string;
	personaId: string;
	alterEgoId: string | null;
	kind: CrewBanterKind;
	mode: 'deterministic' | 'ai_spiced';
	promptLabel: string;
	/** Plain-text reply capped at `MAX_BANTER_CHARS` (280 chars). */
	reply: string;
	receiptRefs: string[];
	nonVvBadge: true;
	createdAtMs: number;
}

/**
 * Strictly non-audited social and playful metrics (INV-CREW-FUN-01).
 * Never enters VV accounting, CIS ranking, or default executive exports.
 */
export interface CrewDossierSocialStats {
	kudosCount: number;
	roastsSurvivedCount: number;
	banterCount: number;
	managerStamp: CrewManagerStamp | null;
	commendations: CrewCommendation[];
	recentBanter: CrewBanterEvent[];
}

export interface CrewDossierEffortSummary {
	effortId: string;
	title: string;
	/** Basename / label only (INV-13). */
	projectName: string;
	status: string;
	runs: number;
	vvProduced: number;
	tokensTotal: number;
	costUsd: number | null;
	lastActiveAtMs: number;
}

// ---------------------------------------------------------------------------
// 5-Horizon Contribution Spotlight Contracts
// ---------------------------------------------------------------------------

/**
 * Verifiable evidence receipt with INV-13 basename-only fields
 * (zero raw host paths or canonical workspace roots).
 */
export interface CrewContributionReceipt {
	receiptId: string;
	sourceTier: 'A' | 'B';
	sourceKind: CrewDataProvenance;
	effortId: string | null;
	effortTitle: string;
	/** Basename only (INV-13). */
	projectName: string;
	runId: string | null;
	statId: number | null;
	flashmobSlug: string | null;
	postNumber: number | null;
	sliceId: string | null;
	milestoneId: string | null;
	releaseVersion: string | null;
	commitSha: string | null;
	vvAwarded: number;
	vvTier: 'tier_a_ledger' | 'tier_b_board' | 'unscored_board_approved';
	tokensUsed: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		billable: number;
	};
	costUsd: number | null;
	retryCount: number;
	gatePassed: boolean;
	acceptedBy: CrewAcceptanceAuthority | null;
	checkerHandle: string | null;
	vibesSealVerified: boolean | null;
	domainSignals: Partial<CrewSpecialtyCounters>;
	timestampMs: number;
	/** Bounded <= 240 chars, DLP-sanitized. */
	evidenceSnippet: string;
}

export interface CrewContributionScoreBreakdown {
	totalCis: number;
	weightProfile: CrewCisWeightProfile;
	sVv: number;
	sEffort: number;
	sLeverage: number;
	sEfficiency: number;
	candidateCountInWindow: number;
	tieBreakerUsed: string | null;
}

export interface CrewContributionRunnerUp {
	rank: 2 | 3;
	candidateId: string;
	title: string;
	cisScore: number;
	weightProfile: CrewCisWeightProfile;
	vvAwarded: number;
	receipt: CrewContributionReceipt;
}

export type CrewContributionHighlightStatus =
	| 'verified_highlight'
	| 'unverified_activity_only'
	| 'no_activity';

export interface CrewContributionHighlight {
	personaId: string;
	horizon: CrewContributionHorizon;
	windowMode: CrewWindowMode;
	windowStartMs: number;
	windowEndMs: number;
	timezone: string;
	status: CrewContributionHighlightStatus;
	candidateId: string | null;
	title: string;
	effortTitle: string | null;
	summary: string;
	whyItMattered: string;
	cisScore: number | null;
	weightProfile: CrewCisWeightProfile | null;
	scoreBreakdown: CrewContributionScoreBreakdown | null;
	receipt: CrewContributionReceipt | null;
	runnersUp: CrewContributionRunnerUp[];
	pinned: boolean;
	pinnedCandidateId: string | null;
	narrativeSource: 'deterministic' | 'ai_cached';
	aiModelUsed: string | null;
	fingerprintHash: string | null;
	computedAtMs: number;
	unverifiedRunsCount: number;
	unverifiedTokens: number;
	nearestVerifiedHorizon: CrewContributionHorizon | null;
	sampleNote: 'single_candidate_in_window' | null;
}

export interface CrewDossier {
	profile: CrewPersonaProfile;
	provenanceSources: CrewDataProvenance[];
	/** Strictly audited performance & VV KPIs (INV-CREW-FUN-01). */
	auditedMetrics: CrewDossierAuditedMetrics;
	/** Strictly isolated non-VV kudos, banter, and manager stamp (INV-CREW-FUN-01). */
	socialStats: CrewDossierSocialStats;
	highlights: Record<CrewContributionHorizon, CrewContributionHighlight>;
	recentEfforts: CrewDossierEffortSummary[];
	sanitized: boolean;
}

/** Executive export DTO with `socialStats` structurally omitted (INV-CREW-FUN-01). */
export type CrewExecutiveDossierExport = Omit<CrewDossier, 'socialStats'>;

// ---------------------------------------------------------------------------
// Roster Actions, Settings, Status, Chaos Drill & Live Deltas
// ---------------------------------------------------------------------------

export type CrewRosterAction =
	| { action: 'hire'; personaId: string; scopeKey?: string }
	| { action: 'bench'; personaId: string; scopeKey?: string }
	| { action: 'setAlterEgo'; personaId: string; alterEgoId: string; scopeKey?: string }
	| { action: 'setBanterLevel'; personaId: string; banterLevel: CrewBanterLevel; scopeKey?: string }
	| { action: 'setNickname'; personaId: string; nickname: string | null; scopeKey?: string }
	| {
			action: 'kudos';
			personaId: string;
			note: string;
			stamp?: 'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted' | null;
			taskId?: string;
			workspaceHash?: string;
	  }
	| {
			action: 'pinHighlight';
			personaId: string;
			horizon: CrewContributionHorizon;
			candidateId: string | null;
	  };

export interface CrewSettings {
	configDirOverride: string | null;
	reposDirOverride: string | null;
	defaultBanterLevel: CrewBanterLevel;
	banterMode: 'deterministic' | 'ai_spiced';
	spotlightAiPolishEnabled: boolean;
	spotlightProvider: string;
	workspaceScope: CrewWorkspaceScope;
	defaultWindowMode: CrewWindowMode;
	/** Read-only posture badge in MVP (editable writes deferred to Phase 2). */
	autonomyLevel: CrewAutonomyLevel;
	showLiveStatusBarChip: boolean;
	notifyOnGateRejection: boolean;
}

export interface CrewChaosDrillCheck {
	id: string;
	label: string;
	passed: boolean;
	detail: string;
	durationMs: number;
}

export interface CrewChaosDrillReport {
	passed: boolean;
	ranAtMs: number;
	durationMs: number;
	checks: CrewChaosDrillCheck[];
	summary: string;
}

export interface CrewStatusSummary {
	enabled: boolean;
	setupReady: boolean;
	watchedWorkspaceCount: number;
	activeTaskCount: number;
	hiredPersonaCount: number;
	engagedPersonaCount: number;
	ledgerConnected: boolean;
	reconciliation: {
		totalReconciledTokens: number;
		totalReconciledCostUsd: number | null;
		suppressedDuplicateTokens: number;
		totalAuditedVv: number;
		crossTeamVvGiven: number;
		crossTeamVvReceived: number;
	};
	updatedAtMs: number;
}

export interface CrewStateDelta {
	revision: number;
	timestampMs: number;
	kind:
		| 'snapshot'
		| 'task_updated'
		| 'graph_updated'
		| 'roster_updated'
		| 'dossier_invalidated'
		| 'banter_added'
		| 'setup_updated'
		| 'pushback_updated'
		| 'posture_updated'
		| 'anomaly_alert';
	taskId?: string;
	personaId?: string;
}

// ---------------------------------------------------------------------------
// Enablement Readiness & One-Click Install Contracts (board.md Post #19)
// ---------------------------------------------------------------------------

export type CrewMissingComponentKind =
	| 'prereq'
	| 'cli'
	| 'repo'
	| 'persona'
	| 'harness'
	| 'antigravity_drift'
	| 'doctor';

export interface CrewMissingComponent {
	id: string;
	kind: CrewMissingComponentKind;
	label: string;
	detail: string;
	required: boolean;
}

export interface CrewHarnessSyncStatus {
	harnessId: string;
	detected: boolean;
	synced: boolean;
	mode?: CrewAntigravityMode;
	detail?: string;
}

export interface CrewSetupReadiness {
	ready: boolean;
	checkedAtMs: number;
	hasGit: boolean;
	hasNode18Plus: boolean;
	nodeVersion: string | null;
	cliInstalled: boolean;
	cliVersion: string | null;
	repoInstalled: boolean;
	installedPersonaIds: string[];
	expectedPersonaCount: number;
	harnesses: CrewHarnessSyncStatus[];
	antigravityDriftDetected: boolean;
	ledgerDbPresent: boolean;
	missingComponents: CrewMissingComponent[];
}

export type CrewSetupPreset = (typeof CREW_SETUP_PRESETS)[number];

export type CrewAntigravityMode = (typeof CREW_ANTIGRAVITY_MODES)[number];

export interface CrewSetupInstallOptions {
	preset: CrewSetupPreset;
	personas?: string[];
	harnesses?: string[];
	allHarnesses?: boolean;
	antigravityMode: CrewAntigravityMode;
	reposDir?: string;
	dryRun?: boolean;
}

export type CrewSetupPhase = (typeof CREW_SETUP_PHASES)[number];

export interface CrewSetupProgressEvent {
	phase: CrewSetupPhase;
	percent: number;
	stepLabel: string;
	logTail: string[];
	timestampMs: number;
	error?: string;
}

export interface CrewSetupValidationCheck {
	id: string;
	label: string;
	passed: boolean;
	detail: string;
}

export interface CrewSetupValidationReceipt {
	passed: boolean;
	validatedAtMs: number;
	checks: CrewSetupValidationCheck[];
	readiness: CrewSetupReadiness;
	chaosDrill: CrewChaosDrillReport | null;
	summary: string;
}

export interface CrewSetupInstallPlan {
	options: CrewSetupInstallOptions;
	/** Basename / safe display label of target repo directory (never leaked raw secrets). */
	repoTargetLabel: string;
	personasToInstall: string[];
	harnessesToConfigure: string[];
	steps: string[];
	dryRun: true;
}

// ---------------------------------------------------------------------------
// Phase 6 Operational Control Loop & Cost Brake Contracts (expansion-board.md Post #18)
// ---------------------------------------------------------------------------

/** Canonical editable Autonomy level (matches Crew EscalationThreshold). */
export type CrewPostureAutonomyLevel = (typeof CREW_POSTURE_AUTONOMY_LEVELS)[number];

export type CrewSquadDraftPreset = (typeof CREW_SQUAD_DRAFT_PRESETS)[number];

export type CrewSquadVerificationMode = (typeof CREW_SQUAD_VERIFICATION_MODES)[number];

export type CrewSquadDraftPersonaRole =
	| 'writer'
	| 'verifier'
	| 'auditor'
	| 'coordinator'
	| 'specialist';

export interface CrewSquadDraftPersonaWeight {
	personaId: string;
	role: CrewSquadDraftPersonaRole;
	factor: number;
	basis: 'historical_median' | 'role_prior';
	sampleN: number;
}

/**
 * Transparent pre-flight relative token weight estimate (`1.0x`..`3x+`).
 * Never emits a fabricated point USD prediction (Floor #10 & MeasureUp Section 6).
 */
export interface CrewRelativeWeightEstimate {
	label: 'Estimated Relative Weight';
	relativeWeight: number;
	weightTier: 'light' | 'moderate' | 'heavy' | 'swarm';
	confidence: 'historical' | 'mixed' | 'heuristic_prior';
	verificationMode: CrewSquadVerificationMode;
	verificationMultiplier: number;
	expectedWaves: number;
	waveMultiplier: number;
	historicalMedianTokensPerSlice: number | null;
	personas: CrewSquadDraftPersonaWeight[];
	historicalCostBandNote: string | null;
	disclaimer: string;
}

export interface CrewSquadDraft {
	presetId: CrewSquadDraftPreset;
	/** Validated canonical persona slugs (`1 <= personas.length <= 8`). */
	personas: string[];
	alterEgoSelections?: Record<string, string>;
	rigorOverrides?: Record<string, CrewRigorLevel>;
	autonomy?: CrewPostureAutonomyLevel;
	verificationMode: CrewSquadVerificationMode;
	expectedWaves: number;
	targetMode: 'composer' | 'autorun';
	weightEstimate: CrewRelativeWeightEstimate;
	/** Visible, inspectable host-templated `[CREW-DRAFT]` prompt preamble (<= 1024 bytes). */
	preamble: string;
	workspaceHash?: string;
	generatedAtMs: number;
}

export type CrewPushbackSeverity = (typeof CREW_PUSHBACK_SEVERITIES)[number];

export type CrewPushbackAction = (typeof CREW_PUSHBACK_ACTIONS)[number];

export type CrewPushbackStatus = (typeof CREW_PUSHBACK_STATUSES)[number];

export interface CrewPushbackItem {
	pushbackId: string;
	taskId: string;
	effortId: string | null;
	workspaceHash: string;
	/** Basename / display label only (INV-13). */
	workspaceLabel: string;
	personaId: string;
	severity: CrewPushbackSeverity;
	/** True for SafeGate / hard-block cards: strictly non-overridable (Floor #6). */
	safeGateHardBlock: boolean;
	title: string;
	askSummary: string;
	recommendedCall: string;
	status: CrewPushbackStatus;
	resolutionReason: string | null;
	resolutionSource: 'crew_cli' | 'maestro_local_journal' | null;
	createdAtMs: number;
	resolvedAtMs: number | null;
}

export interface CrewPushbackResolveRequest {
	pushbackId: string;
	action: CrewPushbackAction;
	reason?: string;
	/** Optimistic concurrency guard: pushback must still be `'open'`. */
	expectedStatus: 'open';
	personaId?: string;
	effortId?: string;
	workspaceHash?: string;
	severity?: CrewPushbackSeverity;
	safeGateHardBlock?: boolean;
}

export type CrewPushbackErrorCode =
	| 'SAFEGATE_NON_OVERRIDABLE'
	| 'CONFLICT'
	| 'INVALID_INPUT'
	| 'NOT_FOUND'
	| 'CLI_ERROR'
	| 'TIMEOUT'
	| 'POLICY_DENIED';

export interface CrewPushbackReceipt {
	ok: boolean;
	journalId: string | null;
	pushbackId: string;
	action: CrewPushbackAction;
	status: CrewPushbackStatus;
	persistedTo: 'crew_cli' | 'maestro_local_journal' | 'none';
	crewCliSynced: boolean;
	cliExitCode: number | null;
	reasonRedacted: string | null;
	actor: string;
	resolvedAtMs: number;
	item: CrewPushbackItem | null;
	errorCode?: CrewPushbackErrorCode;
	error?: string;
}

export interface CrewPostureConfig {
	workspaceId: string;
	rigor: CrewRigorLevel;
	autonomy: CrewPostureAutonomyLevel;
	personaRigorOverrides: Record<string, CrewRigorLevel>;
	persistenceTarget: 'maestro-cache' | 'crew-cli';
	source: 'maestro_override' | 'crew_workspace_policy' | 'default';
	updatedAtMs: number | null;
	updatedBy: string | null;
}

export type CrewWatchdogRuleId =
	| 'iqr_outlier'
	| 'p95_tail_spike'
	| 'inv_llm_07_retry_loop'
	| 'inv_llm_07_slice_stall';

export type CrewMeterPricingStatus = 'priced' | 'unpriced_model';

export interface CrewLiveMeter {
	runOrSliceKey: string;
	personaId: string;
	workspaceId: string;
	kTurns: number;
	elapsedActiveMs: number;
	observedBillableTokens: number;
	billableTokensPerMin: number | null;
	projectedNext3TurnsBillable: number;
	pricingStatus: CrewMeterPricingStatus;
	/** Strictly `null` whenever model pricing is unpriced (never fake `$0.00`). */
	estimatedCostUsd: number | null;
	observedCostUsd: number | null;
	costBurnRateUsdPerHr: number | null;
	projectedNext3TurnsCostUsd: number | null;
	updatedAtMs: number;
}

export interface CrewBurnAnomalyAlert {
	alertId: string;
	runOrSliceKey: string;
	personaId: string;
	workspaceId: string;
	severity: 'warning' | 'critical';
	triggeredRules: CrewWatchdogRuleId[];
	/** Structured INV-LLM-07 churn reason when retry/stall fired, else `null`. */
	invLlm07Reason: string | null;
	baselineN: number;
	baselineP50Billable: number | null;
	baselineEffectiveIqr: number | null;
	iqrThresholdBillable: number | null;
	p95ThresholdBillable: number | null;
	observedTurnBillable: number;
	attemptCount: number;
	stallDurationMs: number | null;
	meter: CrewLiveMeter;
	acknowledged: boolean;
	emittedAtMs: number;
}

export interface CrewMeterSnapshot {
	meters: CrewLiveMeter[];
	alerts: CrewBurnAnomalyAlert[];
	updatedAtMs: number;
}

// ---------------------------------------------------------------------------
// Phase 7 Local Analytics, Diff Attribution & Trophy Contracts (CP-08-01 / 02)
// ---------------------------------------------------------------------------

/** Diff-to-persona provenance tier in strict descending precedence (Floor #11). */
export type CrewDiffProvenance = (typeof CREW_DIFF_PROVENANCES)[number];

export type CrewDiffVerifierVerdict = 'pass' | 'reject' | 'pending' | null;

export type CrewDiffUnattributedReason =
	| 'no_matching_evidence'
	| 'ambiguous_multi_owner'
	| 'bare_timestamp_rejected'
	| 'multi_persona_commit'
	| 'file_cap_exceeded'
	| 'invalid_path';

export interface CrewFileAttribution {
	/** POSIX-normalized repo-relative path (zero host path prefix; INV-13). */
	relPath: string;
	provenance: CrewDiffProvenance;
	authorPersonaId?: string | null;
	verifierPersonaId?: string | null;
	verifierVerdict?: CrewDiffVerifierVerdict;
	receiptRef?: string | null;
	flashmobSlug?: string | null;
	boardPostNumber?: number | null;
	commitSha?: string | null;
	commitSubject?: string | null;
	unattributedReason?: CrewDiffUnattributedReason | null;
	/** Diagnostic sanitized trailer personas when multiple personas appeared on one commit. */
	trailerPersonas?: string[];
}

export interface CrewDiffAttributionMap {
	workspaceHash: string;
	/** Basename / display label only (INV-13). */
	workspaceLabel: string;
	ref: string | null;
	headSha: string | null;
	generatedAtMs: number;
	sanitized: boolean;
	fileCap: number;
	totalFilesInspected: number;
	truncatedCount: number;
	files: Record<string, CrewFileAttribution>;
}

export type CrewSafeRepoPathFailureReason =
	| 'invalid_path'
	| 'absolute_path'
	| 'traversal'
	| 'url_scheme'
	| 'symlink'
	| 'outside_root'
	| 'missing'
	| 'io_error';

export interface CrewSafeRepoPathCheckResult {
	ok: boolean;
	relPath: string;
	resolvedPath?: string;
	reason?: CrewSafeRepoPathFailureReason;
	detail?: string;
}

export type CrewAnalyticsHorizon = (typeof CREW_ANALYTICS_HORIZONS)[number];

export interface CrewAnalyticsScopeMeta {
	workspaceScope: CrewWorkspaceScope;
	workspaceHash: string | null;
	enclaveId: string | null;
	enclaveIsolationNotice: string | null;
	regulatedRowsWithheldCount: number;
	poisonedRowsRejectedCount: number;
	horizon: CrewAnalyticsHorizon;
	windowMode: CrewWindowMode;
	windowStartMs: number | null;
	windowEndMs: number;
}

export type CrewQuadrantXAxisMode = 'vv_per_dollar' | 'vv_per_1m_billable_tokens';

export type CrewQuadrantArchetype =
	| 'surgical_ace'
	| 'heavy_lifter'
	| 'volatile_bargain'
	| 'retry_burner';

export type CrewQuadrantBenchReason =
	| 'insufficient_verified_runs'
	| 'unscored_vv_only'
	| 'tier_c_unverified_only'
	| 'missing_token_telemetry'
	| 'no_activity';

export interface CrewQuadrantPoint {
	personaId: string;
	displayName: string;
	squad: string;
	nEvaluated: number;
	scoredVvEligibleSlices: number;
	sampleTier: 'developing' | 'established';
	xValue: number;
	vvPerDollar: number | null;
	vvPer1mBillableTokens: number | null;
	firstPassGateRatePct: number;
	firstPassWilson95CiPct: [number, number];
	totalAuditedVv: number;
	/** Cost strictly scoped to `scoredVvEligibleSlices` (never dragged down by unscored Tier B/C). */
	scoredCostUsd: number | null;
	/** Billable tokens strictly scoped to `scoredVvEligibleSlices`. */
	scoredBillableTokens: number;
	pricedTurnCoveragePct: number;
	archetype: CrewQuadrantArchetype;
	/** Radius scaled by `sqrt(totalAuditedVv)` so bubble area is proportional to direct audited VV. */
	bubbleRadiusPx: number;
	zeroVvIndicator: boolean;
}

export interface CrewQuadrantBenchEntry {
	personaId: string;
	displayName: string;
	squad: string;
	nEvaluated: number;
	scoredVvEligibleSlices: number;
	tierCUnverifiedTurns: number;
	firstPassGateRatePct: number | null;
	totalAuditedVv: number;
	scoredCostUsd: number | null;
	benchReason: CrewQuadrantBenchReason;
}

export interface CrewQuadrantOverflowBucket {
	omittedPersonaCount: number;
	totalAuditedVv: number;
	totalEvaluatedSlices: number;
}

export interface CrewQuadrantReport {
	scope: CrewAnalyticsScopeMeta;
	xAxisMode: CrewQuadrantXAxisMode;
	xAxisFallbackReason: 'priced_turn_coverage_below_80pct' | 'unpriced_eligible_persona' | null;
	fleetPricedTurnCoveragePct: number | null;
	thresholdMode: 'no_eligible_personas' | 'absolute_small_fleet' | 'bounded_fleet_median';
	xThreshold: number | null;
	yThresholdPct: number;
	maxPointsCap: number;
	points: CrewQuadrantPoint[];
	overflowBucket: CrewQuadrantOverflowBucket | null;
	lowSampleBench: CrewQuadrantBenchEntry[];
	sanitized: boolean;
	generatedAtMs: number;
}

export type CrewRubberStampStatus =
	| 'insufficient_sample'
	| 'active_gatekeeping'
	| 'low_friction_check_rigor'
	| 'confirmed_rubber_stamp';

export interface CrewChemistryPairCell {
	writerPersonaId: string;
	verifierPersonaId: string;
	sharedSlices: number;
	approvedSlices: number;
	acceptedSlices: number;
	firstPassSlices: number;
	rejectedSlices: number;
	meetsEarlySignal: boolean;
	meetsMinSample: boolean;
	sampleTier: 'insufficient' | 'early_signal' | 'developing' | 'established';
	provenanceBreakdown: {
		tierBExplicitSlices: number;
		tierACooccurrenceSlices: number;
	};
	pairFirstPassRatePct: number | null;
	pairFirstPassWilson95CiPct: [number, number] | null;
	pairRejectionRatePct: number | null;
	avgReviewRounds: number | null;
	crossFamilySlices: number;
	crossFamilyDefectCatchRatePct: number | null;
	crossFamilyWilson95CiPct: [number, number] | null;
	crossFamilySampleAdequate: boolean;
	sameFamilySlices: number;
	sameFamilyDefectCatchRatePct: number | null;
	unverifiedModelFamilySlices: number;
	combinedCostPerAcceptedSliceUsd: number | null;
	combinedBillableTokensPerAcceptedSlice: number | null;
	costCompleteness: 'writer_and_verifier' | 'writer_only' | 'unpriced';
	pairPricedCoveragePct: number | null;
	rubberStampStatus: CrewRubberStampStatus;
	rubberStampBadge: 'Rubber-Stamp Alert' | 'Low-Friction / Check Rigor' | null;
	downstreamDefectCanonicalIds: string[];
	sameFamilyEchoChamber: boolean;
	receiptRefs: string[];
}

export interface CrewVerifierRigorSummary {
	verifierPersonaId: string;
	evaluatedSlices: number;
	approvedSlices: number;
	rejectedSlices: number;
	rejectionRatePct: number | null;
	rubberStampStatus: CrewRubberStampStatus;
	rubberStampBadge: 'Rubber-Stamp Alert' | 'Low-Friction / Check Rigor' | null;
	downstreamDefectCanonicalIds: string[];
	sameFamilyEchoChamber: boolean;
}

export interface CrewChemistryReport {
	scope: CrewAnalyticsScopeMeta;
	maxPersonasCap: number;
	maxCellsCap: number;
	uiDefaultCap: number;
	writers: string[];
	verifiers: string[];
	omittedPersonaCount: number;
	omittedCellCount: number;
	cells: CrewChemistryPairCell[];
	verifierRigor: CrewVerifierRigorSummary[];
	bestDuo: { writerPersonaId: string; verifierPersonaId: string; reason: string } | null;
	highestFrictionPair: {
		writerPersonaId: string;
		verifierPersonaId: string;
		reason: string;
	} | null;
	selfChecksExcludedCount: number;
	unmatchedMultiVerifierMilestones: number;
	sanitized: boolean;
	generatedAtMs: number;
}

export type CrewTrophyId = (typeof CREW_CANONICAL_TROPHY_IDS)[number];

export interface CrewTrophyRecord {
	trophyId: CrewTrophyId;
	title: string;
	description: string;
	unlocked: boolean;
	unlockedAtMs: number | null;
	currentValue: number | null;
	targetValue: number | null;
	unit: 'slices' | 'usd' | 'vectors' | 'vv_per_1m_billable_tokens' | 'pct_and_usd';
	progressPct: number;
	/** Capped strictly at `<= 25` receipt IDs (Floor #12). */
	proofIds: string[];
	totalQualifyingReceipts: number;
	proofHash: string | null;
	/** Basename-only project names (INV-13). */
	projectNames: string[];
	summaryLine: string;
	winningCanonicalId: string | null;
}

export interface CrewTrophyCase {
	personaId: string;
	scope: CrewAnalyticsScopeMeta;
	trophies: CrewTrophyRecord[];
	unlockedCount: number;
	totalCount: 5;
	sanitized: boolean;
	generatedAtMs: number;
}

// ---------------------------------------------------------------------------
// Phase 8 Workflow Reuse & Sanitized Executive Export Contracts (CP-09-01)
// ---------------------------------------------------------------------------

export type CrewYearbookHorizon = (typeof CREW_YEARBOOK_HORIZONS)[number];

export type CrewExecutiveReviewFormat = (typeof CREW_REVIEW_EXPORT_FORMATS)[number];

export type CrewYearbookFormat = (typeof CREW_YEARBOOK_EXPORT_FORMATS)[number];

export interface CrewStandupEffortHighlight {
	effortId: string;
	title: string;
	/** Basename / codename only (INV-13). */
	projectName: string;
	auditedVv: number;
	verifiedSlices: number;
	receiptIds: string[];
}

export interface CrewStandupPushbackSummary {
	pushbackId: string;
	personaId: string;
	title: string;
	severity: CrewPushbackSeverity;
	safeGateHardBlock: boolean;
}

export interface CrewStandupWatchdogFlag {
	alertId: string;
	personaId: string;
	severity: 'warning' | 'critical';
	triggeredRules: CrewWatchdogRuleId[];
	summary: string;
}

export interface CrewStandupNextSlice {
	sliceId: string;
	title: string;
	ownerPersonaId: string | null;
	status: string;
}

export interface CrewStandupDigest {
	days: number;
	sinceWindow: string;
	windowStartMs: number;
	windowEndMs: number;
	workspaceScope: CrewWorkspaceScope;
	workspaceHash: string | null;
	enclaveId: string | null;
	enclaveIsolationNotice: string | null;
	sanitized: boolean;
	narrativeSource: 'deterministic' | 'ai_zero_tool';
	aiRequested: boolean;
	aiFallbackReason: string | null;
	/** Directly compatible with Maestro Director's Notes `RichOverview`. */
	narrative: DirectorNotesNarrative;
	markdown: string;
	stats: {
		auditedVvDelta: number;
		verifiedSlices: number;
		completedEfforts: number;
		openPushbacks: number;
		resolvedPushbacks: number;
		activeAnomalies: number;
		openCriticalRisks: number;
		queuedSlices: number;
	};
	topEfforts: CrewStandupEffortHighlight[];
	openPushbackItems: CrewStandupPushbackSummary[];
	activeWatchdogFlags: CrewStandupWatchdogFlag[];
	nextUpSlices: CrewStandupNextSlice[];
	redactionStamp: {
		status: 'REDACTION VERIFIED';
		sanitized: boolean;
		redactionCount: number;
		verifiedAtMs: number;
	};
	generatedAtMs: number;
}

export type CrewPlaybookExportErrorCode =
	| 'INVALID_SESSION_ID'
	| 'INVALID_FILENAME'
	| 'PATH_TRAVERSAL'
	| 'SYMLINK_REJECTED'
	| 'TASK_NOT_FOUND'
	| 'TASK_NOT_PASSING'
	| 'POLICY_DENIED'
	| 'IO_ERROR';

export interface CrewPlaybookExportRequest {
	taskId: string;
	sessionId?: string;
	playbookName?: string;
	targetFolder?: string;
	outputPath?: string;
	dryRun?: boolean;
	sanitized?: boolean;
}

export interface CrewPlaybookExportFile {
	filename: string;
	relativePath: string;
	taskCount: number;
	strippedMarkersCount: number;
	neutralizedCheckboxesCount: number;
	previewMarkdown: string;
}

export interface CrewPlaybookExportReceipt {
	ok: boolean;
	/** Floor #9 P0: exported playbooks ALWAYS open in Draft review mode and NEVER auto-run. */
	draftOnly: true;
	autoRunBlocked: true;
	untrustedBanner: typeof PLAYBOOK_UNTRUSTED_HEADER;
	dryRun: boolean;
	taskId: string;
	sessionId: string | null;
	playbookId: string | null;
	playbookName: string;
	targetFolder: string | null;
	writtenFiles: CrewPlaybookExportFile[];
	totalTasks: number;
	strippedMarkersCount: number;
	neutralizedCheckboxesCount: number;
	redactedCount: number;
	generatedAtMs: number;
	errorCode?: CrewPlaybookExportErrorCode;
	error?: string;
}

export type CrewPeriodDeltaStatus =
	| 'available'
	| 'insufficient_baseline'
	| 'unpriced_period'
	| 'zero_denominator';

export interface CrewPeriodDelta {
	metricKey: string;
	label: string;
	currentValue: number | null;
	previousValue: number | null;
	deltaStatus: CrewPeriodDeltaStatus;
	deltaAbs: number | null;
	deltaPct: number | null;
	currentSampleN: number;
	previousSampleN: number;
	displayText: string;
}

export interface CrewExecutiveReviewPersonaRow {
	personaId: string;
	displayName: string;
	squad: string;
	nEvaluated: number;
	scoredSlices: number;
	sampleTier: CrewSampleTier;
	totalAuditedVv: number;
	firstPassGateRatePct: number | null;
	firstPassWilson95CiPct: [number, number] | null;
	vvPerDollar: number | null;
	yieldVvPer1mBillableTokens: number | null;
	totalCostUsd: number | null;
	billableTokens: number;
}

export interface CrewExecutiveReview {
	scope: CrewAnalyticsScopeMeta;
	horizon: CrewYearbookHorizon;
	windowLabel: string;
	sanitized: boolean;
	dlpRedactorVersion: string;
	watermark: string | null;
	headline: {
		totalAuditedVv: number;
		crossTeamVvGiven: number;
		crossTeamVvReceived: number;
		verifiedEfforts: number;
		verifiedSlices: number;
		scoredSlices: number;
		firstPassGateRatePct: number | null;
		firstPassWilson95CiPct: [number, number] | null;
		totalCostUsd: number | null;
		vvPerDollar: number | null;
		yieldVvPer1mBillableTokens: number | null;
		costPerVerifiedSliceUsd: number | null;
		cacheSavingsUsd: number;
		retryTokenWastePct: number | null;
		pricedTurnCoveragePct: number | null;
		totalBillableTokens: number;
		openCriticalRisks: number;
	};
	periodDeltas: CrewPeriodDelta[];
	scorecard: CrewExecutiveReviewPersonaRow[];
	topContributions: Array<{
		personaId: string;
		displayName: string;
		title: string;
		projectName: string;
		vvDelivered: number;
		cisScore: number;
		receiptIds: string[];
	}>;
	quadrantSummary: {
		xAxisMode: CrewQuadrantXAxisMode;
		totalEligible: number;
		benchCount: number;
		archetypes: Record<CrewQuadrantArchetype, number>;
	};
	topChemistryDuos: Array<{
		writerPersonaId: string;
		verifierPersonaId: string;
		sharedSlices: number;
		pairFirstPassRatePct: number | null;
		crossFamilyDefectCatchRatePct: number | null;
		rubberStampBadge: 'Rubber-Stamp Alert' | 'Low-Friction / Check Rigor' | null;
	}>;
	reconciliation: {
		tierATokens: number;
		tierBUnmatchedTokens: number;
		tierCUnmatchedTokens: number;
		unattributedDirectHarnessCostUsd: number | null;
		suppressedDupTokens: number;
		enclaveCompartment: string;
	};
	format: CrewExecutiveReviewFormat;
	renderedContent: string;
	generatedAtMs: number;
}

export type CrewYearbookAwardId =
	| 'hall_of_fame_team_mvp'
	| 'hall_of_fame_top_contribution'
	| 'hall_of_fame_biggest_scope_cut'
	| 'hall_of_fame_most_brutal_save';

export interface CrewYearbookAuditedAward {
	awardId: CrewYearbookAwardId;
	awardTitle: string;
	status: 'awarded' | 'no_qualifying_candidate';
	personaId: string | null;
	displayName: string | null;
	metricSummary: string;
	score: number | null;
	proofCanonicalIds: string[];
	proof: Record<string, unknown> | null;
}

export interface CrewYearbookBlooperAward {
	awardId: 'watercooler_blooper_award';
	badge: typeof YEARBOOK_WATERCOOLER_BADGE;
	sectionKind: 'watercooler_non_vv';
	affectsVv: false;
	affectsRankings: false;
	status: 'awarded' | 'clean_period_no_bloopers';
	personaId: string | null;
	displayName: string | null;
	factKind: 'retry_loop' | 'token_outlier' | 'wasted_retry_burn' | 'watercooler_banter' | null;
	canonicalId: string | null;
	retryCount: number | null;
	billableTokens: number | null;
	baselineP50Billable: number | null;
	wastedCostUsd: number | null;
	/** Plain text <= 280 chars, zero Markdown images. */
	roastLine: string | null;
}

export interface CrewYearbookCard {
	scope: CrewAnalyticsScopeMeta;
	horizon: CrewYearbookHorizon;
	windowLabel: string;
	format: CrewYearbookFormat;
	sanitized: boolean;
	dlpRedactorVersion: string;
	watermark: string | null;
	svgThemePolarity: 'dark' | 'light';
	headline: {
		verifiedEfforts: number;
		auditedVv: number;
		totalCostUsd: number | null;
		firstPassGateRatePct: number | null;
		vvPerDollar: number | null;
		yieldVvPer1mBillableTokens: number | null;
		totalBillableTokens: number;
	};
	periodDeltas: CrewPeriodDelta[];
	/** Strictly audited Hall of Fame awards (never polluted by Watercooler/Blooper). */
	hallOfFame: CrewYearbookAuditedAward[];
	/** INV-CREW-FUN-01: strictly isolated from `hallOfFame` and audited KPIs. */
	watercoolerAwards: {
		included: boolean;
		badge: typeof YEARBOOK_WATERCOOLER_BADGE;
		blooperAward: CrewYearbookBlooperAward | null;
	};
	renderedContent: string;
	generatedAtMs: number;
}

// ---------------------------------------------------------------------------
// INV-CREW-FUN-01 & INV-13 Runtime Firewall Helpers
// ---------------------------------------------------------------------------

/**
 * Strip `socialStats` from a `CrewDossier` for default executive exports
 * (INV-CREW-FUN-01). Returns a shallow-cloned object without the social rail.
 */
export function stripSocialStatsForExecutiveExport(
	dossier: CrewDossier
): CrewExecutiveDossierExport {
	const { socialStats: _omitted, ...audited } = dossier;
	return audited;
}

/**
 * Runtime verification that a `CrewDossier` preserves the INV-CREW-FUN-01
 * firewall between `auditedMetrics` and `socialStats`.
 */
export function isCrewDossierFirewallIntact(dossier: CrewDossier): boolean {
	const auditedObj = dossier.auditedMetrics as unknown as Record<string, unknown>;
	const socialObj = dossier.socialStats as unknown as Record<string, unknown>;
	const socialOnlyKeys = [
		'kudosCount',
		'roastsSurvivedCount',
		'banterCount',
		'managerStamp',
		'commendations',
		'recentBanter',
	];
	const auditedOnlyKeys = [
		'totalAuditedVv',
		'vvPerUsd',
		'vvPerMillionBillableTokens',
		'vvPerMillionGrossTokens',
		'firstPassGateRatePct',
		'wilson95Ci',
		'totalCostUsd',
	];
	if (socialOnlyKeys.some((key) => key in auditedObj)) return false;
	if (auditedOnlyKeys.some((key) => key in socialObj)) return false;
	if (dossier.socialStats.managerStamp && dossier.socialStats.managerStamp.nonVvBadge !== true) {
		return false;
	}
	if (dossier.socialStats.commendations.some((c) => c.nonVvBadge !== true)) return false;
	if (dossier.socialStats.recentBanter.some((b) => b.nonVvBadge !== true)) return false;
	return true;
}

// ---------------------------------------------------------------------------
// Phase 9 Tier-0 Community Persona Flavor Packs (Floor #8)
// ---------------------------------------------------------------------------

export type CrewPersonaPackTrustStatus = 'trusted' | 'unsigned' | 'untrusted' | 'invalid';

export interface CrewPersonaPackPersonaPreview {
	id: string;
	localId: string;
	displayName: string;
	accentColor: string;
	badgeIcon: {
		path: string;
		viewBox: string;
	};
	banterCount: number;
	sampleBanter: string[];
}

export interface CrewPersonaPackSummary {
	packId: string;
	localId: string;
	pluginId: string;
	pluginName: string;
	label: string;
	description?: string;
	trustStatus: CrewPersonaPackTrustStatus;
	/** Floor #8: unsigned/untrusted community packs always carry `Community / Unverified`. */
	provenanceBadge: 'Community / Unverified' | 'Verified Plugin';
	/** Persisted explicit user opt-in in `crew-cache.sqlite`. */
	optedIn: boolean;
	/** True when actively merged into Crew Composer & banter (requires explicit opt-in if unsigned/untrusted). */
	active: boolean;
	personaCount: number;
	personas: CrewPersonaPackPersonaPreview[];
	updatedAtMs: number | null;
}

// ---------------------------------------------------------------------------
// Phase 9 Cross-Machine Read-Only Federation Crew Mirror (Floor #7)
// ---------------------------------------------------------------------------

export const CREW_FEDERATION_MAX_FRAME_BYTES = 256 * 1024;
export const CREW_FEDERATION_MAX_NODES = 64;
export const CREW_FEDERATION_MAX_EDGES = 256;
export const CREW_FEDERATION_MAX_PEERS = 8;
export const CREW_FEDERATION_MIN_PEER_INTERVAL_MS = 1000;
export const CREW_FEDERATION_MIN_AGGREGATE_INTERVAL_MS = 250;
export const CREW_FEDERATION_STALE_MS = 15_000;

export const CREW_MIRROR_REQUEST_TYPE = 'crew_mirror_request' as const;
export const CREW_MIRROR_RESULT_TYPE = 'crew_mirror_result' as const;

export type CrewFederationPeerConnectionState = 'connected' | 'stale' | 'offline' | 'unsupported';

export interface CrewFederationPeerSummary {
	/** Authoritative local SSH remote peer ID (stamped locally, never trusted from remote). */
	peerId: string;
	/** Friendly local host label (e.g. `studio-mac`). */
	hostLabel: string;
	connectionState: CrewFederationPeerConnectionState;
	stale: boolean;
	offline: boolean;
	/** Floor #7: Federation Crew mirrors are strictly read-only (zero remote write RPCs). */
	readOnly: true;
	latencyMs: number | null;
	lastSyncedAtMs: number | null;
	activeTaskCount: number;
	alertCount: number;
	error?: string;
}

export interface CrewFederationPeerSnapshot {
	/** Authoritative local SSH remote peer ID (stamped locally, never trusted from remote). */
	peerId: string;
	/** Friendly local host label (e.g. `studio-mac`). */
	hostLabel: string;
	connectionState: CrewFederationPeerConnectionState;
	stale: boolean;
	offline: boolean;
	/** Floor #7: strictly read-only mirror (never written to local `crew-cache.sqlite`). */
	readOnly: true;
	latencyMs: number | null;
	syncedAtMs: number | null;
	/** Bounded, DLP-scrubbed remote Crew tasks (zero `workspace_root_canonical`). */
	tasks: CrewTaskSession[];
	/** Bounded, DLP-scrubbed remote Crew roster (<= 64). */
	roster: CrewPersonaProfile[];
	/** Bounded, DLP-scrubbed remote burn/INV-LLM-07 alerts. */
	alerts: CrewBurnAnomalyAlert[];
	/** Bounded per-task graphs enforcing total nodes <= 64 and total edges <= 256 across snapshot. */
	graphsByTaskId: Record<string, CrewGraphModel>;
	/** Count of non-commercial / regulated enclave records quarantined on ingress. */
	quarantinedEnclaveCount: number;
	error?: string;
}

/**
 * Recursively scan any DTO payload to confirm forbidden canonical workspace root keys
 * (`workspace_root_canonical`, `workspaceRootCanonical`) never leak across IPC/WS/CLI (INV-13).
 */
export function hasForbiddenCrewDtoKeys(value: unknown, seen = new Set<unknown>()): boolean {
	if (value === null || typeof value !== 'object') return false;
	if (seen.has(value)) return false;
	seen.add(value);
	if (Array.isArray(value)) {
		return value.some((item) => hasForbiddenCrewDtoKeys(item, seen));
	}
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (FORBIDDEN_CREW_DTO_KEYS.includes(key)) return true;
		if (hasForbiddenCrewDtoKeys(entry, seen)) return true;
	}
	return false;
}
