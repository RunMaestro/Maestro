/**
 * Phase 2D: Single Electron-Free `CrewService` Facade (`src/main/crew/crew-service.ts`).
 *
 * Backs BOTH desktop IPC (`src/main/ipc/handlers/crew.ts`) and `maestro-cli` / WS bridge
 * (`src/main/web-server/handlers/messageHandlers/crew.ts`) for every read, write, and
 * One-Click Setup verb.
 *
 * Hard Invariants Enforced:
 * - 100% Electron-free (zero `electron` imports).
 * - Live `requireCrew()` Encore gate (`requireEncoreFeature(settingsStore, 'crew', 'CrewDisabled')`)
 *   checked on EVERY method call.
 * - Every outgoing string/DTO passed through `dlp-redactor.ts` (`redactCrewPayload`), with
 *   `--sanitized` codename transform when requested and zero `workspace_root_canonical`.
 * - `INV-CREW-FUN-01` firewall: executive dossier exports omit `socialStats` by default and
 *   include them ONLY under a clearly labeled Non-Audited appendix when `includeBanter: true`.
 * - Coalesced `onChange` emitter throttled at `250ms` (`<= 4 Hz`) with `<= 256 KB` payload cap;
 *   pauses live watcher & delta broadcasts when hidden/blurred (`setVisibilityPaused(true)`).
 * - On `start()` / enable: runs ONLY the read-only `checkReadiness()` probe (NEVER silently installs!).
 * - On `stopAll()`: synchronously closes watchers, timers, SQLite read handles, active setup
 *   installs, and cache handles (`0` leaked handles).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	CREW_CONTRIBUTION_HORIZONS,
	IPC_THROTTLE_MS,
	isValidCrewPersonaId,
	MAX_IPC_PAYLOAD_BYTES,
	normalizeCrewPostureAutonomy,
} from '../../shared/crew/constants';
import {
	buildBoardRosterKindMap,
	buildCrewHandleResolverContext,
	classifyBoardPostForTelemetry,
	findBoardBriefCaseInsensitive,
	formatTierBBoardLocalRunId,
	resolveCrewHandleToPersonaId,
	type CrewPersonaHandleDescriptor,
} from '../../shared/crew/handleResolver';
import { validateCrewDirectiveTemplate } from '../../shared/crew/promptGuardrails';
import type {
	CrewAnalyticsRequest,
	CrewBanterHistoryFilter,
	CrewBanterRequest,
	CrewDiagramExportRequest,
	CrewDiagramExportResult,
	CrewDiffAttributionRequest,
	CrewDossierExportRequest,
	CrewDossierExportResult,
	CrewDossierRequest,
	CrewDraftSquadRequest,
	CrewExecutiveReviewRequest,
	CrewFederationSnapshotRequest,
	CrewHighlightsRequest,
	CrewLocalInferenceProbeRequest,
	CrewMeterRequest,
	CrewModelEfficacyRequest,
	CrewPersonaPackToggleRequest,
	CrewPostureGetRequest,
	CrewPostureSetRequest,
	CrewPushbackListRequest,
	CrewRefreshHighlightRequest,
	CrewRosterFilter,
	CrewSettingsPatch,
	CrewSetupCancelResult,
	CrewSetupUpdateOptions,
	CrewStandupDigestRequest,
	CrewStatusRequest,
	CrewTaskGraphRequest,
	CrewTasksFilter,
	CrewTrophiesRequest,
	CrewValidateRepoFilePathRequest,
	CrewWatchdogAckRequest,
	CrewWatchdogAckResult,
	CrewYearbookRequest,
} from '../../shared/crew/ipc';
import {
	stripSocialStatsForExecutiveExport,
	type CrewBanterEvent,
	type CrewBanterLevel,
	type CrewBurnAnomalyAlert,
	type CrewChaosDrillReport,
	type CrewChemistryReport,
	type CrewContributionHighlight,
	type CrewContributionHorizon,
	type CrewDiffAttributionMap,
	type CrewDossier,
	type CrewDossierAuditedMetrics,
	type CrewDossierCollaborator,
	type CrewEngagementStatus,
	type CrewExecutiveReview,
	type CrewFederationPeerSnapshot,
	type CrewFederationPeerSummary,
	type CrewFlashMobRuntimeConfig,
	type CrewFlashMobRuntimeConfigPatch,
	type CrewGraphModel,
	type CrewLocalInferenceProbeResult,
	type CrewMeterSnapshot,
	type CrewModelEfficacyReport,
	type CrewModelProfileMutationReceipt,
	type CrewModelProfilePatchRequest,
	type CrewModelProfileResetRequest,
	type CrewPersonaPackSummary,
	type CrewPersonaPackTrustStatus,
	type CrewPersonaProfile,
	type CrewPlaybookExportReceipt,
	type CrewPlaybookExportRequest,
	type CrewPostureConfig,
	type CrewPushbackItem,
	type CrewPushbackReceipt,
	type CrewPushbackResolveRequest,
	type CrewPushbackSeverity,
	type CrewPushbackStatus,
	type CrewQuadrantReport,
	type CrewRosterAction,
	type CrewSafeRepoPathCheckResult,
	type CrewSettings,
	type CrewSetupInstallOptions,
	type CrewSetupInstallPlan,
	type CrewSetupProgressEvent,
	type CrewSetupReadiness,
	type CrewSetupValidationReceipt,
	type CrewSquadDraft,
	type CrewStandupDigest,
	type CrewStateDelta,
	type CrewStatusSummary,
	type CrewTaskSession,
	type CrewTrophyCase,
	type CrewWindowMode,
	type CrewYearbookCard,
} from '../../shared/crew/types';
import {
	isEncoreFeatureEnabled,
	requireEncoreFeature,
	type EncoreSettingsReader,
} from '../../shared/encoreFeatureDefaults';
import { serializedJsonByteLength } from '../../shared/jsonUtils';
import type { CrewPersonaPackContribution } from '../../shared/plugins/contributions';
import type { NotificationHistoryRecord } from '../../shared/notificationHistory';
import {
	computeChemistryMatrix,
	computeEfficiencyQuadrant,
	isCompartmentAllowed,
	isRegulatedCompliancePosture,
} from './analytics-engine';
import {
	CrewAnomalyWatchdog,
	type WatchdogBaselineSample,
	type WatchdogEvaluateTurnInput,
	type WatchdogEvaluationResult,
} from './anomaly-watchdog';
import {
	CrewBanterEngine,
	extractBanterWorkspaceHash,
	type ZeroToolSynthesizer,
} from './banter-engine';
import { runCrewChaosDrill } from './chaos-drill';
import {
	buildLocalCrewMirrorEgressPayload,
	FederationCrewMirror,
	type FederationPeerClientSource,
} from './federation-crew-mirror';
import { CrewCacheDB, type CrewLocalPersonaRunRow } from './crew-cache-db';
import {
	buildPushbackStatusArgv,
	buildScrubbedCrewCliEnv,
	CREW_PENDING_AUDIT_FILENAME,
	CREW_UNRESOLVED_TIMEOUTS_FILENAME,
	CrewCliBridge,
	defaultCrewCliExecRunner,
	resolveCrewBinary,
	type CrewCliExecRunner,
	type CrewCliTimeoutReconcileResult,
	type CrewCliTimeoutReconcileStatus,
} from './crew-cli-bridge';
import {
	CrewSetupService,
	validateSafeReposDir,
	type CrewCommandRunner,
} from './crew-setup-service';
import { resolveDiffAttribution, resolveSafeRepoFilePath } from './diff-attribution';
import { CREW_REDACTION_VERIFIED_STAMP, redactCrewPayload, redactCrewText } from './dlp-redactor';
import { scanWorkspaceFlashMobs, type ParsedFlashMobBoard } from './ingestors/board-parser';
import {
	readFlashMobRuntimeConfig,
	writeFlashMobRuntimeConfig,
} from './ingestors/flashmob-config-store';
import {
	CrewLedgerReader,
	resolveCrewConfigDir,
	type CrewLedgerSnapshot,
} from './ingestors/crew-ledger-reader';
import {
	readCrewModelRuns,
	readCrewRawSessions,
	readUserModelProfiles,
	resetUserModelProfile,
	writeUserModelProfilePatch,
} from './ingestors/model-efficacy-reader';
import { synthesizeLiveModelRuns } from './ingestors/live-model-efficacy-synthesizer';
import {
	applyLocalRepoAlterEgoArtwork,
	readCrewRegistry,
	type CrewPluginPersonaPackEntry,
	type CrewRasterArtworkEncoder,
} from './ingestors/crew-registry-reader';
import {
	hashWorkspacePath,
	MaestroSessionTap,
	safeWorkspaceLabel,
	type MaestroTapCallbacks,
	type TierCStatsSnapshot,
} from './ingestors/maestro-session-tap';
import { readWorkspaceSidecars, type WorkspaceSidecarsSnapshot } from './ingestors/sidecar-reader';
import {
	readWorkspaceWaveTelemetry,
	type CrewWaveTelemetryEvent,
} from './ingestors/wave-telemetry-reader';
import { CrewWorkspaceWatcher, type WatchedWorkspaceTarget } from './ingestors/workspace-watcher';
import {
	assertLoopbackInferenceEndpoint,
	DEFAULT_CREW_LOCAL_INFERENCE_CONFIG,
	normalizeCrewLocalInferenceConfig,
	probeLoopbackLocalInference,
} from './local-inference';
import { computeModelEfficacyReport } from './model-efficacy-engine';
import {
	exportCrewGraphToMermaid,
	exportCrewGraphToSvg,
	projectCrewTaskGraph,
} from './projection-engine';
import {
	CrewRosterService,
	extractReadOnlyPostureBadges,
	type AddKudosOptions,
} from './roster-service';
import { dispatchAwardToCrewReinforcement } from './reward-reinforcement-bridge';
import { CrewSpotlightEngine } from './spotlight-engine';
import { SquadDraftService, type HistoricalSliceWeightSample } from './squad-draft-service';
import { exportCrewDagAsPlaybookAsync } from './playbook-exporter';
import { generateStandupDigest, type StandupAiPolishDeps } from './standup-service';
import { evaluatePersonaTrophyCase } from './trophy-evaluator';
import {
	computeEffectiveVerifiedValue,
	unifyCrewTelemetry,
	type UnifierWorkspaceInput,
	type UnifyCrewTelemetryOutput,
} from './unifier';
import { generateExecutiveReview, generateYearbookCard } from './yearbook-generator';

// ---------------------------------------------------------------------------
// Constants & Types
// ---------------------------------------------------------------------------

const CREW_SETTINGS_KEY = 'crewSettings';

export const DEFAULT_CREW_SETTINGS: CrewSettings = {
	configDirOverride: null,
	reposDirOverride: null,
	defaultBanterLevel: 'playful',
	banterMode: 'deterministic',
	spotlightAiPolishEnabled: false,
	spotlightProvider: 'auto',
	localInference: { ...DEFAULT_CREW_LOCAL_INFERENCE_CONFIG },
	powerUserMode: false,
	customDraftDirectiveTemplate: null,
	workspaceScope: 'current',
	defaultWindowMode: 'rolling',
	autonomyLevel: 'strategic',
	showLiveStatusBarChip: true,
	notifyOnGateRejection: true,
};

export interface CrewSettingsStore extends EncoreSettingsReader {
	set(key: string, value: unknown): void;
}

export interface CrewRegisteredPersonaPackSource {
	pack: CrewPersonaPackContribution;
	pluginName: string;
	trustStatus: CrewPersonaPackTrustStatus;
	pluginEnabled: boolean;
}

export interface CrewServiceOptions {
	settingsStore: CrewSettingsStore;
	/** Optional explicit path for `<userData>/crew-cache.sqlite`. */
	cacheDbPath?: string;
	/** Optional explicit Maestro `userData` directory (defaults to `path.dirname(cacheDb.path)`). */
	userDataDir?: string;
	/** Optional Stage 2 zero-tool AI polish dependencies for Shift Handoff standup. */
	standupAiPolishDeps?: StandupAiPolishDeps;
	/** Optional explicit path for Maestro `stats.db` (read-only). */
	statsDbPath?: string;
	/** Optional override for `$CREW_CONFIG_DIR`. */
	configDirOverride?: string | null;
	/** Optional override for CrewFlashMob repos dir. */
	reposDirOverride?: string | null;
	/** Optional host-provided raster artwork encoder/downscaler (e.g. Electron `nativeImage`), keeping `CrewService` Electron-free. */
	encodeRasterArtwork?: CrewRasterArtworkEncoder;
	/** Optional home directory override (useful in tests). */
	homeDir?: string;
	/** Optional provider returning currently active local Maestro workspaces. */
	getActiveWorkspaces?: () => readonly WatchedWorkspaceTarget[];
	/** Optional provider returning detected local Maestro AI provider IDs. */
	getDetectedProviders?: () => readonly string[];
	/** Optional Tier-0 community plugin persona packs. */
	getPluginPersonaPacks?: () => readonly CrewPluginPersonaPackEntry[];
	/** Optional provider returning installed Tier-0 `crewPersonaPacks` with signature trust metadata. */
	getRegisteredPersonaPacks?: () => readonly CrewRegisteredPersonaPackSource[];
	/** Optional provider returning connected read-only SSH-forwarded Federation peer clients (Floor #7). */
	getFederationPeerClients?: () => readonly FederationPeerClientSource[];
	/** Optional injectable live Maestro ProcessManager / HistoryManager callbacks. */
	tapCallbacks?: MaestroTapCallbacks;
	/** Optional fail-closed zero-tool AI synthesizer adapter. */
	synthesizer?: ZeroToolSynthesizer | null;
	/** Optional command runner override for `CrewSetupService` (useful in tests). */
	setupCommandRunner?: CrewCommandRunner;
	/** Optional exec runner override for `CrewCliBridge` pushback dispatch (useful in tests). */
	cliBridgeExecRunner?: CrewCliExecRunner;
	/** Optional explicit non-symlink `crew` binary path override for `CrewCliBridge`. */
	crewBinaryPath?: string | null;
	/** Optional host notification sink mirroring open pushbacks and watchdog alerts into Notification Center. */
	pushNotification?: (record: NotificationHistoryRecord) => void;
	/** Optional flag to skip watching `$CREW_CONFIG_DIR/ledger.db-wal` in tests. */
	watchLedgerWal?: boolean;
	/**
	 * Strictly read-only mirror mode (used by headless `maestro-cli host` mirror provider).
	 * Never opens or creates `crew-cache.sqlite` for writes while still discovering live
	 * workspace boards and enforcing the commercial enclave compartment wall.
	 */
	readOnly?: boolean;
	/** Coalescing throttle interval in ms (clamped >= IPC_THROTTLE_MS = 250ms). */
	throttleMs?: number;
	/** Optional clock override. */
	now?: () => number;
}

interface WorkspaceRuntimeData {
	workspaceId: string;
	workspaceRoot: string;
	workspaceHash: string;
	workspaceLabel: string;
	boards: ParsedFlashMobBoard[];
	waveTelemetry: CrewWaveTelemetryEvent[];
	sidecars: WorkspaceSidecarsSnapshot | null;
}

// ---------------------------------------------------------------------------
// Empty Metrics Helper
// ---------------------------------------------------------------------------

function buildEmptyAuditedMetrics(): CrewDossierAuditedMetrics {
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
// CrewService
// ---------------------------------------------------------------------------

export class CrewService {
	private readonly settingsStore: CrewSettingsStore;
	private readonly cacheDb: CrewCacheDB;
	private ledgerReader: CrewLedgerReader;
	private readonly sessionTap: MaestroSessionTap;
	private watcher: CrewWorkspaceWatcher;
	private readonly rosterService: CrewRosterService;
	private readonly banterEngine: CrewBanterEngine;
	private readonly spotlightEngine: CrewSpotlightEngine;
	private setupService: CrewSetupService;
	private cliBridge: CrewCliBridge;
	private readonly anomalyWatchdog: CrewAnomalyWatchdog;
	private readonly squadDraftService: SquadDraftService;
	private readonly federationMirror: FederationCrewMirror;

	private readonly getActiveWorkspaces: () => readonly WatchedWorkspaceTarget[];
	private readonly getDetectedProviders?: () => readonly string[];
	private readonly getPluginPersonaPacks: () => readonly CrewPluginPersonaPackEntry[];
	private readonly getRegisteredPersonaPacks: () => readonly CrewRegisteredPersonaPackSource[];
	private readonly pushNotification?: (record: NotificationHistoryRecord) => void;
	private readonly notifiedEntities = new Set<string>();
	private readonly throttleMs: number;
	private readonly now: () => number;
	private readonly explicitUserDataDir: string | null;
	private readonly encodeRasterArtwork?: CrewRasterArtworkEncoder;
	private readonly homeDir: string;
	private readonly standupAiPolishDeps?: StandupAiPolishDeps;
	private readonly watchLedgerWal: boolean;
	private readonly readOnly: boolean;
	private readonly setupCommandRunner?: CrewCommandRunner;
	private readonly cliBridgeExecRunner?: CrewCliExecRunner;
	private readonly crewBinaryPath?: string | null;
	private effectiveConfigDirOverride: string | null;
	private effectiveReposDirOverride: string | null;

	private started = false;
	private disposed = false;
	private lifecycleEpoch = 0;
	private stoppingPromise: Promise<void> | null = null;
	private visibilityPaused = false;
	private revision = 0;
	private lastReadiness: CrewSetupReadiness | null = null;
	private cachedLedger: CrewLedgerSnapshot | null = null;
	private cachedMaestroStats: TierCStatsSnapshot | null = null;
	private cachedWorkspaces: WorkspaceRuntimeData[] = [];
	private cachedModelEfficacy: {
		key: string;
		fsStamp: string;
		report: CrewModelEfficacyReport;
	} | null = null;
	private lastWorkspaceFsStamp = '';
	private lastWorkspaceTargetsKey = '';
	private lastLocalRunSyncFingerprint: string | null = null;

	private readonly changeListeners = new Set<(delta: CrewStateDelta) => void>();
	private readonly setupProgressListeners = new Set<(event: CrewSetupProgressEvent) => void>();
	private readonly pendingDeltas = new Map<CrewStateDelta['kind'], CrewStateDelta>();
	private deltaTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(options: CrewServiceOptions) {
		this.settingsStore = options.settingsStore;
		this.getActiveWorkspaces = options.getActiveWorkspaces ?? (() => []);
		this.getDetectedProviders = options.getDetectedProviders;
		this.getPluginPersonaPacks = options.getPluginPersonaPacks ?? (() => []);
		this.getRegisteredPersonaPacks = options.getRegisteredPersonaPacks ?? (() => []);
		this.pushNotification = options.pushNotification;
		this.throttleMs = Math.max(IPC_THROTTLE_MS, options.throttleMs ?? IPC_THROTTLE_MS);
		this.now = options.now ?? (() => Date.now());
		this.explicitUserDataDir = options.userDataDir ?? null;
		this.encodeRasterArtwork = options.encodeRasterArtwork;
		this.homeDir = options.homeDir ?? os.homedir();
		this.standupAiPolishDeps = options.standupAiPolishDeps;
		this.watchLedgerWal = options.watchLedgerWal ?? true;
		this.readOnly = options.readOnly === true;
		this.setupCommandRunner = options.setupCommandRunner;
		this.cliBridgeExecRunner = options.cliBridgeExecRunner;
		this.crewBinaryPath = options.crewBinaryPath;

		const persisted = this.readSettingsInternal();
		this.effectiveConfigDirOverride =
			options.configDirOverride ?? persisted.configDirOverride ?? null;
		this.effectiveReposDirOverride = options.reposDirOverride ?? persisted.reposDirOverride ?? null;
		const configDir = this.effectiveConfigDirOverride ?? undefined;
		const reposDir = this.effectiveReposDirOverride ?? undefined;

		this.cacheDb = new CrewCacheDB(options.cacheDbPath);
		this.ledgerReader = new CrewLedgerReader({ configDirOverride: configDir });
		this.sessionTap = new MaestroSessionTap({
			statsDbPath: options.statsDbPath,
			statsDbAllowedRoot:
				this.explicitUserDataDir ??
				(options.statsDbPath ? path.dirname(path.resolve(options.statsDbPath)) : undefined),
			callbacks: options.tapCallbacks,
			onAttribution: (attr) => {
				if (this.disposed) return;
				this.cachedMaestroStats = null;
				if (!this.readOnly && this.cacheDb.isOpen()) {
					try {
						this.cacheDb.upsertSessionAttribution(attr);
						const ledger = this.getLedgerForCompartment(null);
						const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);
						if (this.isWorkspaceAllowedForCompartment(attr.workspaceHash, null, wsEnclaveMeta)) {
							const matchedWs = this.cachedWorkspaces.find(
								(w) => w.workspaceHash === attr.workspaceHash
							);
							this.cacheDb.upsertLocalPersonaRun({
								localRunId: `tierC:live:${attr.sessionId}:${attr.personaId.toLowerCase()}`,
								taskId: attr.sessionId,
								idempotencyKey: `tierC:live:${attr.sessionId}:${attr.personaId.toLowerCase()}`,
								personaId: attr.personaId.toLowerCase(),
								enclaveId: null,
								workspaceHash: attr.workspaceHash,
								workspaceLabel: matchedWs?.workspaceLabel ?? '',
								effortId: null,
								effortLabel: '',
								flashmobSlug: null,
								sliceId: null,
								summary: `Live Maestro session attribution (${attr.source})`,
								sourceTier: 'C',
								workflowMode: 'standard',
								acceptedBy: null,
								tokensInput: 0,
								tokensOutput: 0,
								tokensCacheRead: 0,
								tokensCacheWrite: 0,
								costUsd: null,
								durationMs: 0,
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
								createdAtMs: attr.createdAtMs,
							});
							this.lastLocalRunSyncFingerprint = null;
						}
					} catch {
						// Best-effort attribution & local run persistence
					}
				}
				this.scheduleDelta({ kind: 'task_updated', personaId: attr.personaId });
			},
			onAttributionEnded: (attr) => {
				if (this.disposed) return;
				this.cachedMaestroStats = null;
				try {
					this.anomalyWatchdog.cancelSlice({
						workspaceId: attr.workspaceHash,
						personaId: attr.personaId,
						runOrSliceKeyPrefix: `${attr.sessionId}:${attr.tabId ?? 'default'}:`,
					});
				} catch {
					// Best-effort stall timer cleanup
				}
				if (!this.readOnly && this.cacheDb.isOpen()) {
					try {
						this.cacheDb.upsertSessionAttribution(attr);
					} catch {
						// Best-effort closed attribution persistence
					}
				}
			},
			onTurnTelemetry: (turn) => {
				if (this.disposed) return;
				if (!isEncoreFeatureEnabled(this.settingsStore, 'crew')) return;
				try {
					const ledger = this.getLedgerForCompartment(null);
					const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);
					const meta = this.resolveWorkspaceEnclaveMeta(turn.workspaceHash, wsEnclaveMeta);
					this.evaluateWatchdogTurn({
						runOrSliceKey: turn.runOrSliceKey,
						personaId: turn.personaId,
						workspaceId: turn.workspaceHash,
						enclaveId: meta.enclaveId,
						compliancePosture: meta.compliancePosture,
						turnIndexInRun: turn.turnIndexInRun,
						observedTurnBillable: turn.observedTurnBillable,
						attemptCount: turn.attemptCount,
						retryCount: turn.retryCount,
						verifiedValueVv: turn.verifiedValueVv ?? 0,
						runTurns: turn.runTurns,
						nowMs: turn.timestampMs,
					});
				} catch {
					// Best-effort non-blocking watchdog evaluation
				}
			},
		});

		this.watcher = this.createWatcher(configDir);

		this.rosterService = new CrewRosterService(this.cacheDb);
		this.banterEngine = new CrewBanterEngine({
			cacheDb: this.cacheDb,
			synthesizer: options.synthesizer,
		});
		this.spotlightEngine = new CrewSpotlightEngine({
			cacheDb: this.cacheDb,
			synthesizer: options.synthesizer,
		});
		this.setupService = this.createSetupService(configDir, reposDir);
		this.cliBridge = this.createCliBridge(configDir);
		this.anomalyWatchdog = new CrewAnomalyWatchdog({
			cacheDb: this.cacheDb,
			now: this.now,
			onAlert: (alert) => {
				if (this.disposed) return;
				if (!isEncoreFeatureEnabled(this.settingsStore, 'crew')) return;
				try {
					this.mirrorWatchdogNotification(alert);
					this.scheduleDelta({
						kind: 'anomaly_alert',
						personaId: alert.personaId,
						taskId: alert.runOrSliceKey,
					});
				} catch {
					// Best-effort non-blocking watchdog notification
				}
			},
		});
		this.squadDraftService = new SquadDraftService({
			now: this.now,
		});

		this.federationMirror = new FederationCrewMirror({
			getPeerClients: options.getFederationPeerClients,
			now: this.now,
			onChange: () => {
				if (!this.started || this.disposed) return;
				this.scheduleDelta({ kind: 'task_updated' });
			},
		});
	}

	private createWatcher(configDir: string | undefined): CrewWorkspaceWatcher {
		return new CrewWorkspaceWatcher({
			configDirOverride: configDir,
			watchLedgerWal: this.watchLedgerWal,
			onChange: (ev) => {
				if (!this.started || this.disposed) return;
				this.lastLocalRunSyncFingerprint = null;
				this.cachedModelEfficacy = null;
				if (ev.kind === 'ledger') {
					this.cachedLedger = null;
					this.scheduleDelta({ kind: 'dossier_invalidated' });
				} else {
					try {
						this.collectWorkspaceRuntimeData();
						this.syncLocalRunLedger(true);
					} catch {
						// Best-effort live workspace rescan
					}
					this.scheduleDelta({ kind: 'graph_updated', taskId: ev.workspaceHash });
				}
			},
		});
	}

	private createSetupService(
		configDir: string | undefined,
		reposDir: string | undefined
	): CrewSetupService {
		return new CrewSetupService({
			homeDir: this.homeDir,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			readOnly: this.readOnly,
			commandRunner: this.setupCommandRunner,
			getDetectedProviders: this.getDetectedProviders,
			runChaosDrill: () => runCrewChaosDrill({ now: this.now }),
			now: this.now,
		});
	}

	private resolvePendingAuditRecoveryPath(): string | null {
		if (this.readOnly) {
			return null;
		}
		const dbPath = typeof this.cacheDb.path === 'string' ? this.cacheDb.path.trim() : '';
		if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')) {
			return null;
		}
		return path.join(path.dirname(path.resolve(dbPath)), CREW_PENDING_AUDIT_FILENAME);
	}

	private resolveUnresolvedTimeoutsPath(): string | null {
		if (this.readOnly) {
			return null;
		}
		const dbPath = typeof this.cacheDb.path === 'string' ? this.cacheDb.path.trim() : '';
		if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')) {
			return null;
		}
		return path.join(path.dirname(path.resolve(dbPath)), CREW_UNRESOLVED_TIMEOUTS_FILENAME);
	}

	private reconcilePendingAuditBestEffort(): void {
		if (this.readOnly || !this.cacheDb.isOpen()) {
			return;
		}
		try {
			this.cliBridge.reconcilePendingAuditJournal();
		} catch {
			// Best-effort durable audit journal reconciliation
		}
	}

	/**
	 * Authoritative timeout reconciliation probe used by `CrewCliBridge`.
	 * Refreshes local workspace/ledger state and queries `crew --json mission status --card=<id>`
	 * read-only, releasing a timeout block ONLY when the external authoritative status confirms
	 * the card is still open / uncommitted. Keeps ambiguous or unreachable outcomes fail-closed.
	 */
	private async probeAuthoritativePushbackTimeoutStatus(
		configDir: string | undefined,
		pushbackId: string,
		_timedOutAtMs: number,
		workspaceId?: string
	): Promise<CrewCliTimeoutReconcileStatus> {
		try {
			this.cachedLedger = this.ledgerReader.readSnapshot();
			this.collectWorkspaceRuntimeData();
		} catch {
			// Continue to authoritative CLI probe if local refresh fails
		}

		const allMatchingIdCards = this.collectPushbackItems({
			includeResolved: true,
			workspaceScope: 'all',
		}).filter((item) => item.pushbackId === pushbackId);
		const matchingCards = allMatchingIdCards.filter(
			(item) => !workspaceId || item.workspaceHash === workspaceId
		);
		if (matchingCards.some((item) => item.status !== 'open')) {
			return 'committed';
		}

		const distinctWorkspacesForId = new Set(
			allMatchingIdCards.map((item) => item.workspaceHash).filter(Boolean)
		);
		const isMultiWorkspaceCardId = distinctWorkspacesForId.size > 1;

		const binaryCheck = resolveCrewBinary(this.crewBinaryPath);
		if (!binaryCheck.ok || !binaryCheck.resolvedPath) {
			return 'unknown';
		}

		const effectiveConfigDir = resolveCrewConfigDir(configDir);
		const runner = this.cliBridgeExecRunner ?? defaultCrewCliExecRunner;
		const res = await runner(
			binaryCheck.resolvedPath,
			buildPushbackStatusArgv(pushbackId, workspaceId),
			{
				env: buildScrubbedCrewCliEnv(effectiveConfigDir),
				timeoutMs: 5_000,
				maxBuffer: 64 * 1024,
				shell: false,
			}
		);
		if (res.timedOut || res.notFound || res.exitCode !== 0) {
			return 'unknown';
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(res.stdout.trim());
		} catch {
			return 'unknown';
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return 'unknown';
		}
		const rec = parsed as Record<string, unknown>;
		const cardObj =
			rec.card && typeof rec.card === 'object' && !Array.isArray(rec.card)
				? (rec.card as Record<string, unknown>)
				: rec.pushback && typeof rec.pushback === 'object' && !Array.isArray(rec.pushback)
					? (rec.pushback as Record<string, unknown>)
					: rec;

		const rawRespWorkspace =
			typeof cardObj.workspaceHash === 'string'
				? cardObj.workspaceHash
				: typeof cardObj.workspaceId === 'string'
					? cardObj.workspaceId
					: typeof cardObj.workspace === 'string'
						? cardObj.workspace
						: typeof rec.workspaceHash === 'string'
							? rec.workspaceHash
							: typeof rec.workspaceId === 'string'
								? rec.workspaceId
								: typeof rec.workspace === 'string'
									? rec.workspace
									: '';
		const respWorkspace = rawRespWorkspace.trim();
		if (workspaceId && respWorkspace && respWorkspace !== workspaceId) {
			return 'unknown';
		}
		if (isMultiWorkspaceCardId && (!workspaceId || respWorkspace !== workspaceId)) {
			// Multiple workspaces share this card ID; do not treat an unscoped CLI status
			// response as authoritative for releasing or confirming this workspace's timeout.
			return 'unknown';
		}

		if (rec.committed === true) {
			return 'committed';
		}
		if (rec.committed === false) {
			return 'not_committed';
		}
		const statusVal = typeof cardObj.status === 'string' ? cardObj.status.trim().toLowerCase() : '';
		if (statusVal === 'open' || statusVal === 'pending') {
			return 'not_committed';
		}
		if (
			statusVal === 'approved' ||
			statusVal === 'overridden' ||
			statusVal === 'guidance_sent' ||
			statusVal === 'resolved' ||
			statusVal === 'closed' ||
			statusVal === 'deferred'
		) {
			return 'committed';
		}
		return 'unknown';
	}

	private createCliBridge(configDir: string | undefined): CrewCliBridge {
		return new CrewCliBridge({
			cacheDb: this.cacheDb,
			configDir,
			crewBinaryPath: this.crewBinaryPath,
			pendingAuditRecoveryPath: this.resolvePendingAuditRecoveryPath(),
			unresolvedTimeoutsPath: this.resolveUnresolvedTimeoutsPath(),
			execRunner: this.cliBridgeExecRunner,
			resolvePushbackMatches: (pushbackId, workspaceHash) => {
				const all = this.collectPushbackItems({ includeResolved: true, workspaceScope: 'all' });
				const matches = all.filter((p) => p.pushbackId === pushbackId);
				if (workspaceHash) {
					return matches.filter((p) => p.workspaceHash === workspaceHash);
				}
				return matches;
			},
			reconcileTimeoutStatus: (pushbackId, timedOutAtMs, workspaceId) =>
				this.probeAuthoritativePushbackTimeoutStatus(
					configDir,
					pushbackId,
					timedOutAtMs,
					workspaceId
				),
			now: this.now,
		});
	}

	private reloadPathBoundSubsystems(options: {
		configDirChanged: boolean;
		reposDirChanged: boolean;
	}): void {
		const configDir = this.effectiveConfigDirOverride ?? undefined;
		const reposDir = this.effectiveReposDirOverride ?? undefined;

		if (options.configDirChanged) {
			this.ledgerReader.close();
			this.ledgerReader = new CrewLedgerReader({ configDirOverride: configDir });
			this.cachedLedger = null;
			this.cachedModelEfficacy = null;
			this.cliBridge = this.createCliBridge(configDir);
			this.reconcilePendingAuditBestEffort();

			this.watcher.stopAll();
			this.watcher = this.createWatcher(configDir);
			if (this.started && !this.disposed) {
				this.watcher.setWorkspaces(this.getActiveWorkspaces());
				if (this.visibilityPaused) {
					this.watcher.pause();
				}
			}
		}

		if (options.configDirChanged || options.reposDirChanged) {
			this.setupService.cancelInstall();
			this.setupService = this.createSetupService(configDir, reposDir);
			this.lastReadiness = null;
			this.lastLocalRunSyncFingerprint = null;
		}
	}

	// -----------------------------------------------------------------------
	// Encore Live Gate & Lifecycle
	// -----------------------------------------------------------------------

	/** Enforce live `encoreFeatures.crew` Encore flag on every method call. */
	private requireCrew(): void {
		requireEncoreFeature(this.settingsStore, 'crew', 'CrewDisabled');
	}

	private ensureCacheOpen(): void {
		if (this.readOnly) return;
		if (!this.cacheDb.isOpen()) {
			this.cacheDb.initialize();
			this.reconcilePendingAuditBestEffort();
		}
	}

	/**
	 * Load the ledger snapshot for a specific compartment without letting an enclave-scoped read
	 * overwrite the shared commercial `this.cachedLedger` snapshot.
	 */
	private getLedgerForCompartment(requestedEnclaveId: string | null = null): CrewLedgerSnapshot {
		const normalized = requestedEnclaveId?.trim() || null;
		if (normalized === null) {
			if (!this.cachedLedger || this.cachedLedger.activeEnclaveId !== null) {
				this.cachedLedger = this.ledgerReader.readSnapshot({ enclaveId: null });
			}
			return this.cachedLedger;
		}
		return this.ledgerReader.readSnapshot({ enclaveId: normalized });
	}

	private collectWithheldRegulatedWorkspaceHashes(
		ledger: CrewLedgerSnapshot | null = this.cachedLedger
	): Set<string> {
		const withheld = new Set<string>();
		const addHash = (raw: string | null | undefined): void => {
			if (!raw) return;
			const trimmed = raw.trim();
			if (!trimmed) return;
			withheld.add(trimmed);
			const lower = trimmed.toLowerCase();
			withheld.add(lower);
			withheld.add(lower.slice(0, 16));
		};
		for (const h of ledger?.withheldRegulatedWorkspaceHashes ?? []) {
			addHash(h);
		}
		const metaMap = this.buildWorkspaceEnclaveMetaMap(ledger);
		for (const [key, meta] of metaMap.entries()) {
			if (!isCompartmentAllowed(meta, null)) {
				addHash(key);
			}
		}
		return withheld;
	}

	private resolveWorkspaceEnclaveMeta(
		workspaceHash: string,
		wsEnclaveMeta: Map<string, { enclaveId: string | null; compliancePosture: string | null }>
	): { enclaveId: string | null; compliancePosture: string | null } {
		const clean = workspaceHash.trim();
		const lower = clean.toLowerCase();
		const shortKey = lower.slice(0, 16);
		let commercialFallback: { enclaveId: string | null; compliancePosture: string | null } | null =
			null;
		for (const key of new Set([clean, lower, shortKey])) {
			if (!key) continue;
			const meta = wsEnclaveMeta.get(key);
			if (!meta) continue;
			if (!isCompartmentAllowed(meta, null)) {
				return meta;
			}
			if (!commercialFallback) {
				commercialFallback = meta;
			}
		}
		return commercialFallback ?? { enclaveId: null, compliancePosture: null };
	}

	private isWorkspaceAllowedForCompartment(
		workspaceHash: string,
		requestedEnclaveId: string | null,
		wsEnclaveMeta: Map<string, { enclaveId: string | null; compliancePosture: string | null }>
	): boolean {
		const clean = workspaceHash.trim();
		const lower = clean.toLowerCase();
		const shortKey = lower.slice(0, 16);
		let matchedAny = false;
		for (const key of new Set([clean, lower, shortKey])) {
			if (!key) continue;
			const meta = wsEnclaveMeta.get(key);
			if (!meta) continue;
			matchedAny = true;
			if (!isCompartmentAllowed(meta, requestedEnclaveId)) {
				return false;
			}
		}
		if (!matchedAny) {
			return isCompartmentAllowed({ enclaveId: null, compliancePosture: null }, requestedEnclaveId);
		}
		return true;
	}

	private filterWorkspacesForCompartment(
		workspaces: readonly WorkspaceRuntimeData[],
		requestedEnclaveId: string | null,
		ledger: CrewLedgerSnapshot | null
	): WorkspaceRuntimeData[] {
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);
		return workspaces.filter((ws) =>
			this.isWorkspaceAllowedForCompartment(ws.workspaceHash, requestedEnclaveId, wsEnclaveMeta)
		);
	}

	isStarted(): boolean {
		return this.started;
	}

	/**
	 * Current service lifecycle state:
	 * - `'running'`: active observer started
	 * - `'stopping'`: teardown requested while an active setup child is still cleaning up
	 * - `'stopped'`: fully torn down with zero active handles or setup child processes
	 */
	getLifecycleState(): 'stopped' | 'running' | 'stopping' {
		if (this.started) return 'running';
		if (this.stoppingPromise !== null || this.setupService.isInstallInFlight()) {
			return 'stopping';
		}
		return 'stopped';
	}

	isStopping(): boolean {
		return this.getLifecycleState() === 'stopping';
	}

	/**
	 * Resolves immediately when idle/stopped, or once any in-flight setup child cleanup finishes.
	 */
	waitForStop(): Promise<void> {
		return this.stoppingPromise ?? this.setupService.waitForInstallCleanup();
	}

	isVisibilityPaused(): boolean {
		return this.visibilityPaused;
	}

	/** Diagnostic handle counters used by tests & supervisor to verify 0 leaked handles. */
	getOpenHandleCounts(): {
		watchers: number;
		ledgerOpen: boolean;
		cacheOpen: boolean;
		tapAttached: boolean;
		deltaTimerActive: boolean;
		installInFlight: boolean;
	} {
		return {
			watchers: this.watcher.getActiveHandleCount(),
			ledgerOpen: this.ledgerReader.isOpen(),
			cacheOpen: this.cacheDb.isOpen(),
			tapAttached: this.sessionTap.isAttached(),
			deltaTimerActive: this.deltaTimer !== null,
			installInFlight: this.setupService.isInstallInFlight(),
		};
	}

	/**
	 * Start supervised Crew background observation.
	 * Post #19 Hard Rule: On enable, runs ONLY the fast read-only `checkReadiness()` probe
	 * (NEVER silently clones repos or installs personas/harnesses).
	 */
	async start(): Promise<CrewSetupReadiness | null> {
		this.requireCrew();
		const startEpoch = ++this.lifecycleEpoch;
		if (this.stoppingPromise !== null || this.setupService.isInstallInFlight()) {
			await this.waitForStop();
			if (this.lifecycleEpoch !== startEpoch) {
				return null;
			}
			this.requireCrew();
		}
		this.ensureCacheOpen();
		this.reconcilePendingAuditBestEffort();
		this.disposed = false;
		this.visibilityPaused = false;
		this.watcher.resume();
		this.federationMirror.setVisibilityPaused(false);
		this.sessionTap.attach();
		this.watcher.setWorkspaces(this.getActiveWorkspaces());
		this.federationMirror.start();
		this.started = true;

		// Read-only readiness probe ONLY (zero network, zero disk mutation)
		const readiness = await this.setupService.checkReadiness();
		if (!this.started || this.disposed || this.lifecycleEpoch !== startEpoch) {
			return null;
		}
		this.lastReadiness = readiness;
		this.scheduleDelta({ kind: 'setup_updated' });
		return this.lastReadiness;
	}

	/**
	 * Tear down EVERY watcher, timer, read-only SQLite handle, live tap, and local cache handle.
	 * When idle, transitions immediately to `'stopped'` (`0` leaked handles). When an active setup
	 * install child is in flight, aborts it and remains `'stopping'` until child cleanup completes
	 * (`waitForStop()`).
	 */
	stopAll(): void {
		this.started = false;
		this.disposed = true;
		this.visibilityPaused = false;
		this.lifecycleEpoch += 1;
		this.lastLocalRunSyncFingerprint = null;
		this.cachedModelEfficacy = null;
		if (this.deltaTimer !== null) {
			clearTimeout(this.deltaTimer);
			this.deltaTimer = null;
		}
		this.pendingDeltas.clear();
		this.watcher.stopAll();
		this.sessionTap.stopAll();
		this.ledgerReader.close();
		const cancelRes = this.setupService.cancelInstall();
		if (cancelRes.cancelled || this.setupService.isInstallInFlight()) {
			const cleanupPromise = this.setupService.waitForInstallCleanup().finally(() => {
				if (this.stoppingPromise === cleanupPromise) {
					this.stoppingPromise = null;
				}
			});
			this.stoppingPromise = cleanupPromise;
		}
		this.anomalyWatchdog.clearRuntimeState();
		this.federationMirror.stop();
		this.notifiedEntities.clear();
		this.reconcilePendingAuditBestEffort();
		this.cacheDb.close();
	}

	/**
	 * Pause or resume live watcher & coalesced `onChange` broadcasts when hidden/blurred.
	 */
	setVisibilityPaused(paused: boolean): void {
		this.requireCrew();
		this.visibilityPaused = paused;
		this.federationMirror.setVisibilityPaused(paused);
		if (paused) {
			this.watcher.pause();
			if (this.deltaTimer !== null) {
				clearTimeout(this.deltaTimer);
				this.deltaTimer = null;
			}
		} else {
			this.lastWorkspaceFsStamp = '';
			if (this.started) {
				this.watcher.setWorkspaces(this.getActiveWorkspaces());
			}
			this.watcher.resume();
			if (this.pendingDeltas.size > 0) {
				this.flushPendingDelta();
			}
		}
	}

	/** Subscribe to coalesced (`<= 4 Hz` / `250ms`, `<= 256 KB`) state change notifications. */
	onChange(listener: (delta: CrewStateDelta) => void): () => void {
		this.changeListeners.add(listener);
		return () => {
			this.changeListeners.delete(listener);
		};
	}

	/** Subscribe to phased One-Click Setup progress events (`crew:setup-progress`). */
	onSetupProgress(listener: (event: CrewSetupProgressEvent) => void): () => void {
		this.setupProgressListeners.add(listener);
		return () => {
			this.setupProgressListeners.delete(listener);
		};
	}

	/** Trigger an immediate coalesced delta (or queue while hidden/blurred). */
	private scheduleDelta(partial: Omit<CrewStateDelta, 'revision' | 'timestampMs'>): void {
		if (this.disposed) return;
		this.revision += 1;
		const candidate: CrewStateDelta = {
			revision: this.revision,
			timestampMs: this.now(),
			...partial,
		};

		// Enforce <= 256 KB IPC payload ceiling (EdgeLord Floor #5)
		const byteLen = serializedJsonByteLength(candidate);
		const delta: CrewStateDelta =
			byteLen === null || byteLen > MAX_IPC_PAYLOAD_BYTES
				? {
						revision: candidate.revision,
						timestampMs: candidate.timestampMs,
						kind: 'snapshot',
					}
				: candidate;

		if (delta.kind === 'snapshot') {
			// A full snapshot supersedes redundant snapshot-scoped kinds while keeping
			// independent side-channel kinds (pushbacks, posture, alerts, banter, setup, dossier).
			this.pendingDeltas.delete('task_updated');
			this.pendingDeltas.delete('graph_updated');
			this.pendingDeltas.delete('roster_updated');
			this.pendingDeltas.set('snapshot', delta);
		} else {
			const existing = this.pendingDeltas.get(delta.kind);
			if (existing) {
				const merged: CrewStateDelta = {
					revision: delta.revision,
					timestampMs: delta.timestampMs,
					kind: delta.kind,
					...(existing.personaId && existing.personaId === delta.personaId
						? { personaId: delta.personaId }
						: {}),
					...(existing.taskId && existing.taskId === delta.taskId ? { taskId: delta.taskId } : {}),
				};
				this.pendingDeltas.set(delta.kind, merged);
			} else {
				this.pendingDeltas.set(delta.kind, delta);
			}
		}

		if (this.visibilityPaused) {
			return;
		}
		if (this.deltaTimer !== null) {
			return;
		}
		this.deltaTimer = setTimeout(() => {
			this.deltaTimer = null;
			this.flushPendingDelta();
		}, this.throttleMs);
		if (typeof this.deltaTimer.unref === 'function') {
			this.deltaTimer.unref();
		}
	}

	private flushPendingDelta(): void {
		if (this.disposed || this.visibilityPaused || this.pendingDeltas.size === 0) return;
		const batch = Array.from(this.pendingDeltas.values()).sort((a, b) => a.revision - b.revision);
		this.pendingDeltas.clear();
		for (const item of batch) {
			const scrubbed = this.scrub(item, false);
			for (const listener of this.changeListeners) {
				try {
					listener(scrubbed);
				} catch {
					// Isolate listener faults
				}
			}
		}
	}

	private emitSetupProgress(event: CrewSetupProgressEvent): void {
		const scrubbed = this.scrub(event, false, undefined, { redactPaths: false });
		for (const listener of this.setupProgressListeners) {
			try {
				listener(scrubbed);
			} catch {
				// Isolate listener faults
			}
		}
	}

	// -----------------------------------------------------------------------
	// Internal Data Ingestion & Unification
	// -----------------------------------------------------------------------

	private scrub<T>(
		payload: T,
		sanitized = false,
		workspaceHashSeed?: string,
		options: { redactPaths?: boolean; redactEmails?: boolean } = {}
	): T {
		// Never mangle the user's own local desktop UI with [REDACTED_PATH] / [REDACTED_EMAIL].
		// Explicit share/export calls pass `sanitized: true` (or call `redactCrewPayload` directly),
		// which enforces full path + email + codename redaction.
		return redactCrewPayload(payload, {
			sanitized,
			workspaceHashSeed,
			nowMs: this.now(),
			redactPaths: sanitized ? true : (options.redactPaths ?? false),
			redactEmails: sanitized ? true : (options.redactEmails ?? false),
		}).data;
	}

	private readSettingsInternal(): CrewSettings {
		const raw = this.settingsStore.get(CREW_SETTINGS_KEY);
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			return { ...DEFAULT_CREW_SETTINGS };
		}
		const rec = raw as Partial<CrewSettings>;
		return {
			configDirOverride:
				typeof rec.configDirOverride === 'string' && rec.configDirOverride.trim()
					? rec.configDirOverride.trim()
					: null,
			reposDirOverride:
				typeof rec.reposDirOverride === 'string' && rec.reposDirOverride.trim()
					? rec.reposDirOverride.trim()
					: null,
			defaultBanterLevel:
				rec.defaultBanterLevel === 'off' ||
				rec.defaultBanterLevel === 'playful' ||
				rec.defaultBanterLevel === 'unhinged-lite'
					? rec.defaultBanterLevel
					: DEFAULT_CREW_SETTINGS.defaultBanterLevel,
			banterMode:
				rec.banterMode === 'ai_spiced' || rec.banterMode === 'deterministic'
					? rec.banterMode
					: DEFAULT_CREW_SETTINGS.banterMode,
			spotlightAiPolishEnabled: Boolean(rec.spotlightAiPolishEnabled),
			spotlightProvider:
				typeof rec.spotlightProvider === 'string' && rec.spotlightProvider.trim()
					? rec.spotlightProvider.trim()
					: DEFAULT_CREW_SETTINGS.spotlightProvider,
			localInference: normalizeCrewLocalInferenceConfig(
				rec.localInference,
				DEFAULT_CREW_LOCAL_INFERENCE_CONFIG
			),
			powerUserMode: Boolean(rec.powerUserMode),
			customDraftDirectiveTemplate: (() => {
				if (typeof rec.customDraftDirectiveTemplate !== 'string') return null;
				const validated = validateCrewDirectiveTemplate(rec.customDraftDirectiveTemplate);
				return validated.ok ? validated.normalized : null;
			})(),
			workspaceScope: rec.workspaceScope === 'all' ? 'all' : 'current',
			defaultWindowMode: rec.defaultWindowMode === 'calendar' ? 'calendar' : 'rolling',
			autonomyLevel: DEFAULT_CREW_SETTINGS.autonomyLevel,
			showLiveStatusBarChip:
				typeof rec.showLiveStatusBarChip === 'boolean'
					? rec.showLiveStatusBarChip
					: DEFAULT_CREW_SETTINGS.showLiveStatusBarChip,
			notifyOnGateRejection:
				typeof rec.notifyOnGateRejection === 'boolean'
					? rec.notifyOnGateRejection
					: DEFAULT_CREW_SETTINGS.notifyOnGateRejection,
		};
	}

	/**
	 * Lightweight stat fingerprint over active workspace FlashMob boards, plans, telemetry,
	 * and root persona sidecars so any disk edit (even while Crew HQ was parked or unfocused)
	 * immediately invalidates `cachedWorkspaces` without redundant full re-parses when unchanged.
	 */
	private computeWorkspaceFsStamp(targets: readonly WatchedWorkspaceTarget[]): string {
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

	private collectWorkspaceRuntimeData(): WorkspaceRuntimeData[] {
		const targets = this.getActiveWorkspaces();
		const targetsKey = targets.map((t) => `${t.workspaceId}:${t.workspaceRoot}`).join('|');
		if (this.started && targetsKey !== this.lastWorkspaceTargetsKey) {
			this.watcher.setWorkspaces(targets);
		}
		const fsStamp = this.computeWorkspaceFsStamp(targets);
		const out: WorkspaceRuntimeData[] = [];
		for (const t of targets) {
			const wsHash = hashWorkspacePath(t.workspaceRoot);
			const wsLabel = safeWorkspaceLabel(t.workspaceRoot);
			const scan = scanWorkspaceFlashMobs(t.workspaceRoot);
			const wave = readWorkspaceWaveTelemetry(t.workspaceRoot);
			const sidecars = readWorkspaceSidecars(t.workspaceRoot);
			out.push({
				workspaceId: t.workspaceId,
				workspaceRoot: t.workspaceRoot,
				workspaceHash: wsHash,
				workspaceLabel: wsLabel,
				boards: scan.boards,
				waveTelemetry: wave.events,
				sidecars,
			});
		}
		this.cachedWorkspaces = out;
		this.lastWorkspaceTargetsKey = targetsKey;
		this.lastWorkspaceFsStamp = fsStamp;
		return out;
	}

	private ensureFreshWorkspaceData(force = false): WorkspaceRuntimeData[] {
		const targets = this.getActiveWorkspaces();
		if (targets.length === 0) {
			if (this.cachedWorkspaces.length > 0 || this.lastWorkspaceTargetsKey !== '') {
				this.cachedWorkspaces = [];
				this.lastWorkspaceTargetsKey = '';
				this.lastWorkspaceFsStamp = '';
				if (this.started) {
					this.watcher.setWorkspaces([]);
				}
			}
			return this.cachedWorkspaces;
		}
		const targetsKey = targets.map((t) => `${t.workspaceId}:${t.workspaceRoot}`).join('|');
		const fsStamp = this.computeWorkspaceFsStamp(targets);
		if (
			force ||
			this.cachedWorkspaces.length === 0 ||
			targetsKey !== this.lastWorkspaceTargetsKey ||
			fsStamp !== this.lastWorkspaceFsStamp
		) {
			return this.collectWorkspaceRuntimeData();
		}
		return this.cachedWorkspaces;
	}

	/**
	 * Stable 16-hex identifier derived from the canonical active `ledger.db` path so switching
	 * `configDirOverride` namespaces Tier A cache rows cleanly without cross-ledger ID collisions.
	 */
	private getActiveLedgerSourceKey(): string {
		const resolvedConfigDir = resolveCrewConfigDir(this.effectiveConfigDirOverride ?? undefined);
		let canonicalDir = path.resolve(resolvedConfigDir);
		try {
			canonicalDir = fs.realpathSync(canonicalDir);
		} catch {
			// Directory may not exist yet
		}
		const canonicalLedgerPath = path.join(canonicalDir, 'ledger.db');
		const normalizedPath =
			process.platform === 'win32' || process.platform === 'darwin'
				? canonicalLedgerPath.toLowerCase()
				: canonicalLedgerPath;
		return crypto.createHash('sha256').update(normalizedPath).digest('hex').slice(0, 16);
	}

	private computeLocalRunSyncFingerprint(): string {
		const ledgerSourceKey = this.getActiveLedgerSourceKey();
		const ledgerKey = this.cachedLedger
			? `${this.cachedLedger.ledgerStatus}:${this.cachedLedger.queriedAtMs}:${this.cachedLedger.personaRunStats.length}`
			: 'none';
		const statsKey = this.cachedMaestroStats
			? `${this.cachedMaestroStats.status}:${this.cachedMaestroStats.conservation.totalQueryEventsRead}:${this.cachedMaestroStats.attributedTurns.length}:${this.cachedMaestroStats.conservation.attributedTokens}`
			: 'none';
		return `${this.cacheDb.path}|${ledgerSourceKey}|${ledgerKey}|${this.lastWorkspaceTargetsKey}|${this.lastWorkspaceFsStamp}|${statsKey}`;
	}

	/**
	 * Persist every observed run across Tier A (`ledger.db`), Tier B (FlashMob `wave-telemetry.sqlite`
	 * & `board.md`), and Tier C (Maestro `stats.db` attributed turns) into local `crew_persona_runs_local`
	 * in a single batched SQLite transaction, skipping redundant re-syncs when inputs are unchanged.
	 */
	private syncLocalRunLedger(force = false, requestedEnclaveId: string | null = null): void {
		if (this.readOnly || !this.cacheDb.isOpen()) return;
		// Never write enclave-scoped runs into the shared commercial local run cache.
		if (requestedEnclaveId !== null) return;
		const commercialLedger = this.getLedgerForCompartment(null);
		const fingerprint = this.computeLocalRunSyncFingerprint();
		if (!force && this.lastLocalRunSyncFingerprint === fingerprint) {
			return;
		}
		const nowMs = this.now();
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(commercialLedger);
		const isCommercialWorkspace = (wsHash: string): boolean =>
			this.isWorkspaceAllowedForCompartment(wsHash, null, wsEnclaveMeta);
		const batch: CrewLocalPersonaRunRow[] = [];

		// 1. Tier A (`ledger.db` persona_run_stats, commercial compartment only)
		const ledgerSourceKey = this.getActiveLedgerSourceKey();
		if (
			commercialLedger.ledgerStatus === 'connected' &&
			commercialLedger.activeEnclaveId === null
		) {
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
		const commercialWorkspaces = this.cachedWorkspaces.filter((ws) =>
			isCommercialWorkspace(ws.workspaceHash)
		);
		const handleResolverCtx = commercialWorkspaces.some((ws) => ws.boards.length > 0)
			? buildCrewHandleResolverContext({
					knownPersonas: this.loadKnownPersonaDescriptors(),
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
		if (this.cachedMaestroStats && this.cachedMaestroStats.status === 'ok') {
			for (const turn of this.cachedMaestroStats.attributedTurns) {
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
			this.cacheDb.purgeLegacyUnscopedTierARuns();
			this.cacheDb.upsertLocalPersonaRunsBatch(batch);
			this.lastLocalRunSyncFingerprint = fingerprint;
		} catch {
			// Best-effort batched local persistence
		}
	}

	private getUnifiedTelemetry(
		filter: { workspaceHash?: string; workspaceScope?: 'current' | 'all' } = {}
	): UnifyCrewTelemetryOutput {
		this.ensureCacheOpen();
		const ledger = this.getLedgerForCompartment(null);
		this.ensureFreshWorkspaceData();
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			null,
			ledger
		);
		const withheldHashes = this.collectWithheldRegulatedWorkspaceHashes(ledger);
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);

		if (!this.cachedMaestroStats) {
			const persistedAttributions = this.cacheDb.isOpen()
				? this.cacheDb.listSessionAttributions({ limit: 500 })
				: [];
			this.cachedMaestroStats = this.sessionTap.readStatsTelemetrySnapshot({
				explicitAttributions: persistedAttributions,
			});
		}
		this.syncLocalRunLedger(false, null);

		const settings = this.readSettingsInternal();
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

		const commercialMaestroStats = this.cachedMaestroStats
			? {
					...this.cachedMaestroStats,
					attributedTurns: this.cachedMaestroStats.attributedTurns.filter((t) =>
						this.isWorkspaceAllowedForCompartment(t.workspaceHash, null, wsEnclaveMeta)
					),
				}
			: null;

		const activeLedgerSourceKey = this.getActiveLedgerSourceKey();
		const localRuns = this.cacheDb.isOpen()
			? this.cacheDb.listLocalPersonaRuns({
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
			knownPersonas: this.loadKnownPersonaDescriptors(),
			nowMs: this.now(),
		});
	}

	private loadKnownPersonaDescriptors(): CrewPersonaHandleDescriptor[] {
		const registry = readCrewRegistry({
			configDirOverride: this.effectiveConfigDirOverride,
			pluginPersonaPacks: this.cacheDb.isOpen()
				? this.collectOptedInPluginPersonaEntries()
				: [...this.getPluginPersonaPacks()],
		});
		return registry.personas.map((p) => ({
			id: p.id,
			handle: p.handle,
			displayName: p.displayName,
			alterEgos: p.alterEgos,
		}));
	}

	private collectOptedInPluginPersonaEntries(): CrewPluginPersonaPackEntry[] {
		const entries: CrewPluginPersonaPackEntry[] = [...this.getPluginPersonaPacks()];
		const optInMap = new Map(
			(this.cacheDb.isOpen() ? this.cacheDb.listPersonaPackOptIns() : []).map((row) => [
				row.packId,
				row,
			])
		);
		const seenPackIds = new Set<string>();
		for (const source of this.getRegisteredPersonaPacks()) {
			if (source.trustStatus === 'invalid') continue;
			if (seenPackIds.has(source.pack.id)) continue;
			seenPackIds.add(source.pack.id);
			const optRow = optInMap.get(source.pack.id);
			// Floor #8: unsigned/untrusted Tier-0 crewPersonaPacks NEVER auto-enable;
			// require explicit persisted opt-in in crew-cache.sqlite.
			const isActive =
				source.trustStatus === 'trusted'
					? source.pluginEnabled && optRow?.optedIn !== false
					: optRow?.optedIn === true;
			if (!isActive) continue;

			for (const persona of source.pack.personas) {
				entries.push({
					id: persona.localId,
					handle: persona.handle ?? persona.displayName,
					displayName: persona.displayName,
					squad: persona.squad ?? 'domaincraft',
					roleSummary: persona.roleSummary ?? '',
					accentColor: persona.accentColor,
					badgeIcon: persona.badgeIcon,
					alterEgos: persona.alterEgos,
					pluginId: source.pack.pluginId,
					packId: source.pack.id,
					trustStatus: source.trustStatus,
					optedIn: true,
				});
			}
		}
		return entries;
	}

	private buildMergedRoster(
		filter: CrewRosterFilter = {},
		options: { skipSync?: boolean } = {}
	): CrewPersonaProfile[] {
		this.ensureCacheOpen();
		const settings = this.readSettingsInternal();
		const effectiveReposDir =
			this.effectiveReposDirOverride ??
			path.join(this.homeDir, '.local', 'share', 'crew-flashmob', 'repos');
		const registry = readCrewRegistry({
			configDirOverride: this.effectiveConfigDirOverride,
			encodeRasterArtwork: this.encodeRasterArtwork,
			pluginPersonaPacks: this.collectOptedInPluginPersonaEntries(),
		});

		const effectiveScope = filter.workspaceScope ?? settings.workspaceScope;
		const targetWorkspaceHash = (filter.workspaceHash ?? '').trim();

		// Sync and attach real locally persisted VVU stats per agent (commercial compartment only)
		const ledger = this.getLedgerForCompartment(null);
		this.ensureFreshWorkspaceData();
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			null,
			ledger
		);
		const withheldHashes = this.collectWithheldRegulatedWorkspaceHashes(ledger);
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);

		const engagedMap: Record<string, CrewEngagementStatus> = {};
		for (const obs of this.sessionTap.getRecentObservations(50)) {
			if (!this.isWorkspaceAllowedForCompartment(obs.workspaceHash, null, wsEnclaveMeta)) continue;
			if (effectiveScope === 'current') {
				if (!targetWorkspaceHash || obs.workspaceHash !== targetWorkspaceHash) continue;
			}
			engagedMap[obs.personaId] = 'engaged';
		}

		const activeSidecars =
			effectiveScope === 'current'
				? targetWorkspaceHash
					? (allowedWorkspaces.find((w) => w.workspaceHash === targetWorkspaceHash)?.sidecars ??
						null)
					: null
				: (allowedWorkspaces[0]?.sidecars ?? null);

		let profiles: CrewPersonaProfile[];
		if (this.cacheDb.isOpen()) {
			profiles = this.rosterService.mergeRosterProfiles(registry.personas, {
				scopeKey: targetWorkspaceHash || undefined,
				defaultBanterLevel: settings.defaultBanterLevel,
				engagedStatusByPersona: engagedMap,
				sidecars: activeSidecars,
			});
		} else {
			const posture = extractReadOnlyPostureBadges(activeSidecars);
			const activeSquadSet = new Set(
				(activeSidecars?.crewConfig?.activeSquad ?? []).map((s) => s.trim().toLowerCase())
			);
			profiles = registry.personas.map((profile) => {
				const hired =
					activeSquadSet.size > 0
						? activeSquadSet.has(profile.id)
						: profile.hired || profile.installed;
				const liveStatus = engagedMap[profile.id];
				const engagementStatus: CrewEngagementStatus = !hired
					? 'benched'
					: (liveStatus ?? (hired ? 'hired' : 'idle'));
				return {
					...profile,
					hired,
					engagementStatus,
					banterLevel: settings.defaultBanterLevel ?? profile.banterLevel,
					rigorLevel: posture.rigorLevel,
				};
			});
		}

		// Resolve alter-ego-specific portraits AFTER merging persisted roster preferences so
		// switching any persona between male/female alter-egos immediately updates avatarDataUrl
		// across Roster, Dossier, Watercooler, Studio Diorama, Transactions, and CLI/WS.
		profiles = applyLocalRepoAlterEgoArtwork(profiles, {
			reposDir: effectiveReposDir,
			polarity: 'dark',
			encodeRasterArtwork: this.encodeRasterArtwork,
		});

		if (!this.cachedMaestroStats) {
			const persistedAttributions = this.cacheDb.isOpen()
				? this.cacheDb.listSessionAttributions({ limit: 500 })
				: [];
			this.cachedMaestroStats = this.sessionTap.readStatsTelemetrySnapshot({
				explicitAttributions: persistedAttributions,
			});
		}
		if (!options.skipSync) {
			this.syncLocalRunLedger(false, null);
		}
		const activeLedgerSourceKey = this.getActiveLedgerSourceKey();
		const vvuByPersona = this.cacheDb.isOpen()
			? effectiveScope === 'current'
				? targetWorkspaceHash
					? this.cacheDb.getPersonaVvuSummaryMap({
							workspaceHash: targetWorkspaceHash,
							enclaveId: null,
							excludeWorkspaceHashes: withheldHashes,
							activeLedgerSourceKey,
						})
					: {}
				: this.cacheDb.getPersonaVvuSummaryMap({
						enclaveId: null,
						excludeWorkspaceHashes: withheldHashes,
						activeLedgerSourceKey,
					})
			: {};
		profiles = profiles.map((p) => ({
			...p,
			vvuStats: vvuByPersona[p.id.toLowerCase()] ?? {
				totalVvu: 0,
				runsCount: 0,
				projectsCount: 0,
				sparkline: [],
				lastRunAtMs: null,
			},
		}));

		if (filter.installedOnly) {
			profiles = profiles.filter((p) => p.installed);
		}
		if (filter.squad) {
			const sq = filter.squad.trim().toLowerCase();
			profiles = profiles.filter((p) => p.squad.toLowerCase() === sq);
		}
		return profiles;
	}

	// -----------------------------------------------------------------------
	// Public Service API (All Encore-Gated & DLP-Scrubbed)
	// -----------------------------------------------------------------------

	async getStatus(req: CrewStatusRequest = {}): Promise<CrewStatusSummary> {
		this.requireCrew();
		this.ensureCacheOpen();
		const unified = this.getUnifiedTelemetry(req);
		const roster = this.buildMergedRoster({
			workspaceHash: req.workspaceHash,
			workspaceScope: req.workspaceScope,
		});
		const tasks = this.listTasks({
			workspaceHash: req.workspaceHash,
			workspaceScope: req.workspaceScope,
		});
		const activeTaskCount = tasks.filter(
			(t) => t.status === 'running' || t.status === 'waiting_review' || t.status === 'queued'
		).length;

		const summary: CrewStatusSummary = {
			enabled: true,
			setupReady: this.lastReadiness?.ready ?? false,
			watchedWorkspaceCount: this.watcher.getWatchedWorkspaceIds().length,
			activeTaskCount,
			hiredPersonaCount: roster.filter((p) => p.hired).length,
			engagedPersonaCount: roster.filter(
				(p) => p.engagementStatus === 'engaged' || p.engagementStatus === 'verifying'
			).length,
			ledgerConnected: this.cachedLedger?.ledgerStatus === 'connected',
			reconciliation: {
				totalReconciledTokens: unified.reconciliation.totalReconciledTokens,
				totalReconciledCostUsd: unified.reconciliation.totalReconciledCostUsd,
				suppressedDuplicateTokens: unified.reconciliation.suppressedDuplicateTokens,
				totalAuditedVv: unified.reconciliation.totalAuditedVv,
				crossTeamVvGiven: unified.reconciliation.crossTeamVvGiven,
				crossTeamVvReceived: unified.reconciliation.crossTeamVvReceived,
			},
			updatedAtMs: this.now(),
		};

		return this.scrub(summary, false);
	}

	getRoster(filter: CrewRosterFilter = {}): CrewPersonaProfile[] {
		this.requireCrew();
		return this.scrub(this.buildMergedRoster(filter), false);
	}

	listRoster(filter: CrewRosterFilter = {}): CrewPersonaProfile[] {
		return this.getRoster(filter);
	}

	async getDossier(req: CrewDossierRequest): Promise<CrewDossier> {
		this.requireCrew();
		this.ensureCacheOpen();
		const personaId = req.personaId.trim().toLowerCase();
		const roster = this.buildMergedRoster({
			workspaceHash: req.workspaceHash,
			workspaceScope: req.workspaceScope,
		});
		const profile = roster.find((p) => p.id === personaId);
		if (!profile) {
			throw new Error(`Unknown Crew persona: "${req.personaId}"`);
		}

		const unified = this.getUnifiedTelemetry({
			workspaceHash: req.workspaceHash,
			workspaceScope: req.workspaceScope,
		});
		const personaData = unified.byPersona[personaId];
		const settings = this.readSettingsInternal();
		const windowMode: CrewWindowMode = req.windowMode ?? settings.defaultWindowMode;
		const workspaceScopeKey =
			req.workspaceScope === 'all' ? 'all' : (req.workspaceHash ?? 'current');

		const highlights = await this.spotlightEngine.computeAllHorizons(personaData, {
			personaId,
			windowMode,
			workspaceScopeKey,
			sanitized: req.sanitized ?? false,
			allowAiPolish: settings.spotlightAiPolishEnabled,
			nowMs: this.now(),
		});

		const commercialLedger = this.getLedgerForCompartment(null);
		const withheldHashes = this.collectWithheldRegulatedWorkspaceHashes(commercialLedger);
		const socialStats = this.rosterService.getSocialStats(personaId, 20, {
			excludeWorkspaceHashes: withheldHashes,
		});
		const collaborators = this.computeRealCollaborators(personaId, roster, {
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

		return this.scrub(dossier, req.sanitized ?? false, req.workspaceHash);
	}

	/**
	 * Compute real observed teammate collaborations strictly from parsed FlashMob board
	 * handoffs, verifier reviews, and shared multi-persona runs (zero fabricated counts).
	 */
	private computeRealCollaborators(
		personaId: string,
		roster: readonly CrewPersonaProfile[],
		scope: { workspaceHash?: string; workspaceScope?: 'current' | 'all' }
	): CrewDossierCollaborator[] {
		const ledger = this.getLedgerForCompartment(null);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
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
					const pid =
						resolveHandle(handle, board.briefs) ?? brief.personaName?.toLowerCase() ?? null;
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
					firstPassRatePct:
						rec.evaluated > 0 ? Math.round((rec.passed / rec.evaluated) * 100) : null,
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

	/**
	 * Export a persona dossier as Markdown or JSON.
	 * Enforces `INV-CREW-FUN-01`: omits `socialStats` by default; includes banter/kudos ONLY
	 * when `includeBanter: true` under a clearly labeled Non-Audited section.
	 */
	async exportDossier(req: CrewDossierExportRequest): Promise<CrewDossierExportResult> {
		this.requireCrew();
		const format = req.format ?? 'md';
		const includeBanter = req.includeBanter === true;
		const sanitized = req.sanitized === true;
		const dossier = await this.getDossier({
			personaId: req.personaId,
			horizon: req.horizon,
			windowMode: req.windowMode,
			workspaceHash: req.workspaceHash,
			workspaceScope: req.workspaceScope,
			sanitized,
		});

		const generatedAtMs = this.now();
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
				content: redactCrewText(JSON.stringify(exportObj, null, 2), { preserveNewlines: true })
					.text,
				generatedAtMs,
			};
		}

		// Markdown Executive Dossier Export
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
			`- **Total Cost USD:** ${m.totalCostUsd !== null ? `$${m.totalCostUsd.toFixed(2)}` : 'n/a'}`,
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

	async getHighlights(
		req: CrewHighlightsRequest
	): Promise<Record<CrewContributionHorizon, CrewContributionHighlight>> {
		this.requireCrew();
		this.ensureCacheOpen();
		const personaId = req.personaId.trim().toLowerCase();
		const unified = this.getUnifiedTelemetry({
			workspaceHash: req.workspaceHash,
			workspaceScope: req.workspaceScope,
		});
		const settings = this.readSettingsInternal();
		const all = await this.spotlightEngine.computeAllHorizons(unified.byPersona[personaId], {
			personaId,
			windowMode: req.windowMode ?? settings.defaultWindowMode,
			workspaceScopeKey: req.workspaceScope === 'all' ? 'all' : (req.workspaceHash ?? 'current'),
			sanitized: req.sanitized ?? false,
			allowAiPolish: settings.spotlightAiPolishEnabled,
			nowMs: this.now(),
		});
		return this.scrub(all, req.sanitized ?? false, req.workspaceHash);
	}

	async refreshHighlight(req: CrewRefreshHighlightRequest): Promise<CrewContributionHighlight> {
		this.requireCrew();
		this.ensureCacheOpen();
		const personaId = req.personaId.trim().toLowerCase();
		const sanitized = req.sanitized === true;
		const unified = this.getUnifiedTelemetry({
			workspaceHash: req.workspaceHash,
			workspaceScope: req.workspaceScope,
		});
		const settings = this.readSettingsInternal();
		const hl = await this.spotlightEngine.computeHighlight(unified.byPersona[personaId], {
			personaId,
			horizon: req.horizon,
			windowMode: req.windowMode ?? settings.defaultWindowMode,
			workspaceScopeKey: req.workspaceScope === 'all' ? 'all' : (req.workspaceHash ?? 'current'),
			sanitized,
			allowAiPolish: req.ai ?? settings.spotlightAiPolishEnabled,
			forceRefreshAi: req.ai === true,
			nowMs: this.now(),
		});
		this.scheduleDelta({ kind: 'dossier_invalidated', personaId });
		return this.scrub(hl, sanitized, req.workspaceHash);
	}

	pinHighlight(
		personaId: string,
		horizon: CrewContributionHorizon,
		candidateId: string | null,
		opts: { windowMode?: CrewWindowMode; workspaceScopeKey?: string } = {}
	): void {
		this.requireCrew();
		this.ensureCacheOpen();
		this.spotlightEngine.pinHighlight(personaId.trim().toLowerCase(), horizon, candidateId, {
			...opts,
			nowMs: this.now(),
		});
		this.scheduleDelta({ kind: 'dossier_invalidated', personaId: personaId.trim().toLowerCase() });
	}

	listTasks(filter: CrewTasksFilter = {}): CrewTaskSession[] {
		this.requireCrew();
		this.ensureCacheOpen();
		this.ensureFreshWorkspaceData();
		const ledger = this.getLedgerForCompartment(null);
		return this.listTasksForCompartment(filter, null, ledger);
	}

	private listTasksForCompartment(
		filter: CrewTasksFilter,
		requestedEnclaveId: string | null,
		ledger: CrewLedgerSnapshot | null
	): CrewTaskSession[] {
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			requestedEnclaveId,
			ledger
		);
		const tasks: CrewTaskSession[] = [];
		const settings = this.readSettingsInternal();
		const scope = filter.workspaceScope ?? settings.workspaceScope;
		const targetHash =
			scope === 'all'
				? null
				: (filter.workspaceHash ?? allowedWorkspaces[0]?.workspaceHash ?? null);

		const existingTasksById = new Map(
			this.cacheDb.isOpen()
				? this.cacheDb.listTaskSessions({ limit: 500 }).map((row) => [row.taskId, row])
				: []
		);
		const knownPersonas = this.loadKnownPersonaDescriptors();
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
				const status: CrewTaskSession['status'] =
					graph.overallProgressPct >= 100
						? 'completed'
						: graph.activePhaseLabel.includes('Blocked')
							? 'blocked'
							: graph.activePhaseLabel.includes('Verifying') ||
								  graph.activePhaseLabel.includes('Critic')
								? 'waiting_review'
								: graph.overallProgressPct > 0
									? 'running'
									: 'queued';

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
					: Math.round(
							board.posts.reduce(
								(sum, p) =>
									sum + (p.verdict === 'pass' && p.explicitVvAward ? p.explicitVvAward.vv : 0),
								0
							) * 100
						) / 100;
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
					gateLedgerBadge: hasFault
						? 'FAULT'
						: status === 'completed'
							? 'BULLETPROOF'
							: 'UNVERIFIED',
				};
				tasks.push(taskObj);
				if (!this.readOnly && requestedEnclaveId === null && this.cacheDb.isOpen()) {
					try {
						this.cacheDb.upsertTaskSession({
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
		return this.scrub(filtered.slice(0, limit), false);
	}

	getTaskGraph(req: CrewTaskGraphRequest): CrewGraphModel | null {
		this.requireCrew();
		this.ensureCacheOpen();
		this.ensureFreshWorkspaceData();
		const ledger = this.getLedgerForCompartment(null);
		return this.getTaskGraphForCompartment(req, null, ledger);
	}

	private getTaskGraphForCompartment(
		req: CrewTaskGraphRequest,
		requestedEnclaveId: string | null,
		ledger: CrewLedgerSnapshot | null
	): CrewGraphModel | null {
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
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
							knownPersonas: this.loadKnownPersonaDescriptors(),
						},
						{
							atStep: req.atStep,
							sanitized: req.sanitized ?? false,
							revision: this.revision,
							nowMs: this.now(),
						}
					);
				}
			}
		}
		return null;
	}

	getDiagram(req: CrewTaskGraphRequest): CrewGraphModel | null {
		return this.getTaskGraph(req);
	}

	exportDiagram(req: CrewDiagramExportRequest): CrewDiagramExportResult {
		this.requireCrew();
		const view = req.view ?? 'activity';
		const sanitized = req.sanitized ?? false;
		const model = this.getTaskGraph({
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
			generatedAtMs: this.now(),
		};
	}

	// -----------------------------------------------------------------------
	// Roster Management Verbs
	// -----------------------------------------------------------------------

	hire(personaId: string, workspaceId?: string): CrewPersonaProfile {
		this.requireCrew();
		this.ensureCacheOpen();
		this.rosterService.hire(personaId, workspaceId, this.now());
		this.scheduleDelta({ kind: 'roster_updated', personaId });
		return this.requirePersonaProfile(personaId, workspaceId);
	}

	bench(personaId: string, workspaceId?: string): CrewPersonaProfile {
		this.requireCrew();
		this.ensureCacheOpen();
		this.rosterService.bench(personaId, workspaceId, this.now());
		this.scheduleDelta({ kind: 'roster_updated', personaId });
		return this.requirePersonaProfile(personaId, workspaceId);
	}

	setAlterEgo(personaId: string, variant: string, workspaceId?: string): CrewPersonaProfile {
		this.requireCrew();
		this.ensureCacheOpen();
		const profile = this.requirePersonaProfile(personaId, workspaceId);
		this.rosterService.setAlterEgo(personaId, variant, profile, workspaceId, this.now());
		this.scheduleDelta({ kind: 'roster_updated', personaId });
		return this.requirePersonaProfile(personaId, workspaceId);
	}

	setNickname(
		personaId: string,
		nickname: string | null,
		workspaceId?: string
	): CrewPersonaProfile {
		this.requireCrew();
		this.ensureCacheOpen();
		this.rosterService.setNickname(personaId, nickname, workspaceId, this.now());
		this.scheduleDelta({ kind: 'roster_updated', personaId });
		return this.requirePersonaProfile(personaId, workspaceId);
	}

	setBanterLevel(
		personaId: string,
		level: CrewBanterLevel,
		workspaceId?: string
	): CrewPersonaProfile {
		this.requireCrew();
		this.ensureCacheOpen();
		this.rosterService.setBanterLevel(personaId, level, workspaceId, this.now());
		this.scheduleDelta({ kind: 'roster_updated', personaId });
		return this.requirePersonaProfile(personaId, workspaceId);
	}

	async addKudos(
		personaId: string,
		note: string,
		options: AddKudosOptions = {}
	): Promise<CrewPersonaProfile> {
		this.requireCrew();
		this.ensureCacheOpen();
		const effectiveReposDir =
			this.effectiveReposDirOverride ??
			path.join(this.homeDir, '.local', 'share', 'crew-flashmob', 'repos');

		// Enrich task context from Maestro's known tasks & local runs when the user picked a task
		const trimmedTaskId = options.taskId?.trim() || null;
		let resolvedTaskTitle = options.taskTitle?.trim() || null;
		let resolvedFlashmobSlug: string | null = null;
		let resolvedWorkSummary: string | null = null;
		let resolvedWorkspaceHash = options.workspaceHash?.trim() || null;
		const commercialLedger = this.getLedgerForCompartment(null);
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(commercialLedger);
		if (
			resolvedWorkspaceHash &&
			!this.isWorkspaceAllowedForCompartment(resolvedWorkspaceHash, null, wsEnclaveMeta)
		) {
			throw new Error('Cannot record commercial Crew kudos for a regulated enclave workspace.');
		}

		if (trimmedTaskId) {
			const matchedTask = this.listTasks({}).find((t) => t.taskId === trimmedTaskId) ?? null;
			if (matchedTask) {
				if (!resolvedTaskTitle) resolvedTaskTitle = matchedTask.title;
				resolvedFlashmobSlug = matchedTask.flashmobSlug ?? null;
				if (!resolvedWorkspaceHash) resolvedWorkspaceHash = matchedTask.workspaceHash;
			}
			const withheldHashes = this.collectWithheldRegulatedWorkspaceHashes(commercialLedger);
			const matchingRuns = this.cacheDb
				.listLocalPersonaRuns({
					personaId: personaId.trim().toLowerCase(),
					enclaveId: null,
					excludeWorkspaceHashes: withheldHashes,
					activeLedgerSourceKey: this.getActiveLedgerSourceKey(),
					limit: 50,
				})
				.filter((r) => r.taskId === trimmedTaskId || r.effortId === trimmedTaskId);
			if (matchingRuns.length > 0) {
				if (!resolvedTaskTitle && matchingRuns[0].effortLabel) {
					resolvedTaskTitle = matchingRuns[0].effortLabel;
				}
				if (!resolvedFlashmobSlug && matchingRuns[0].flashmobSlug) {
					resolvedFlashmobSlug = matchingRuns[0].flashmobSlug;
				}
				resolvedWorkSummary = matchingRuns[0].summary || null;
			}
		}

		if (
			resolvedWorkspaceHash &&
			!this.isWorkspaceAllowedForCompartment(resolvedWorkspaceHash, null, wsEnclaveMeta)
		) {
			throw new Error('Cannot record commercial Crew kudos for a regulated enclave workspace.');
		}

		// Validate and persist the commendation FIRST so invalid personaId/note/stamp inputs
		// throw immediately and never spawn external reinforcement scripts.
		const { commendation } = this.rosterService.addKudos(personaId, note, {
			...options,
			taskId: trimmedTaskId,
			taskTitle: resolvedTaskTitle,
			workspaceHash: resolvedWorkspaceHash,
			nowMs: this.now(),
		});

		// Asynchronously forward into the installed Crew persona's existing 3-tier memory & GRPO
		// self-learning engine (strictly non-VV per INV-CREW-FUN-01; gracefully reports `not_installed`).
		const rawReinforcement = await dispatchAwardToCrewReinforcement({
			personaId,
			stamp: options.stamp ?? null,
			note,
			taskId: trimmedTaskId,
			taskTitle: resolvedTaskTitle,
			flashmobSlug: resolvedFlashmobSlug,
			workSummary: resolvedWorkSummary,
			reposDir: effectiveReposDir,
			configDirOverride: this.effectiveConfigDirOverride,
			homeDir: this.homeDir,
		});
		const reinforcement = this.scrub(rawReinforcement, false);
		this.rosterService.updateKudosReinforcement(commendation.commendationId, reinforcement);

		this.scheduleDelta({ kind: 'roster_updated', personaId });
		const profile = this.requirePersonaProfile(personaId, resolvedWorkspaceHash ?? undefined);
		return this.scrub({ ...profile, lastRewardReinforcement: reinforcement }, false);
	}

	async applyRosterAction(action: CrewRosterAction): Promise<CrewPersonaProfile> {
		this.requireCrew();
		switch (action.action) {
			case 'hire':
				return this.hire(action.personaId, action.scopeKey);
			case 'bench':
				return this.bench(action.personaId, action.scopeKey);
			case 'setAlterEgo':
				return this.setAlterEgo(action.personaId, action.alterEgoId, action.scopeKey);
			case 'setBanterLevel':
				return this.setBanterLevel(action.personaId, action.banterLevel, action.scopeKey);
			case 'setNickname':
				return this.setNickname(action.personaId, action.nickname, action.scopeKey);
			case 'kudos':
				return this.addKudos(action.personaId, action.note, {
					stamp: action.stamp,
					taskId: action.taskId,
					taskTitle: action.taskTitle,
					workspaceHash: action.workspaceHash,
				});
			case 'pinHighlight': {
				const settings = this.readSettingsInternal();
				const windowMode = action.windowMode ?? settings.defaultWindowMode;
				const workspaceScopeKey =
					action.workspaceScopeKey?.trim() ||
					(action.workspaceScope === 'all'
						? 'all'
						: action.workspaceScope === 'current'
							? action.workspaceHash?.trim() || 'current'
							: action.workspaceHash?.trim() ||
								(settings.workspaceScope === 'all' ? 'all' : 'current'));
				this.pinHighlight(action.personaId, action.horizon, action.candidateId, {
					windowMode,
					workspaceScopeKey,
				});
				return this.requirePersonaProfile(action.personaId, action.workspaceHash);
			}
		}
	}

	private requirePersonaProfile(personaId: string, scopeKey?: string): CrewPersonaProfile {
		const id = personaId.trim().toLowerCase();
		const match = this.buildMergedRoster({ workspaceHash: scopeKey }).find((p) => p.id === id);
		if (!match) {
			throw new Error(`Unknown Crew persona: "${personaId}"`);
		}
		return this.scrub(match, false);
	}

	// -----------------------------------------------------------------------
	// Playful Banter & Watercooler Verbs (INV-CREW-FUN-01)
	// -----------------------------------------------------------------------

	private readPersonaSkillVoiceExcerpt(personaId: string): string | null {
		if (!isValidCrewPersonaId(personaId)) return null;
		const home = this.homeDir;
		const candidates = [
			path.join(home, '.gemini', 'config', 'plugins', personaId, 'skills', personaId, 'SKILL.md'),
			path.join(home, '.claude', 'skills', personaId, 'SKILL.md'),
			path.join(home, '.codex', 'skills', personaId, 'SKILL.md'),
		];
		for (const candidate of candidates) {
			try {
				if (!fs.existsSync(candidate)) continue;
				const stat = fs.lstatSync(candidate);
				if (!stat.isFile() || stat.size <= 0 || stat.size > 64 * 1024) continue;
				const raw = fs.readFileSync(candidate, 'utf8');
				// Strip YAML frontmatter if present and keep concise voice/mission excerpt
				const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
				if (body.length > 0) {
					return body.slice(0, 1200);
				}
			} catch {
				// Best-effort read-only lookup
			}
		}
		return null;
	}

	async triggerBanter(req: CrewBanterRequest): Promise<CrewBanterEvent> {
		this.requireCrew();
		this.ensureCacheOpen();
		const ledger = this.getLedgerForCompartment(null);
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			null,
			ledger
		);
		const requestedWorkspaceHash = req.workspaceHash?.trim() || null;
		if (
			requestedWorkspaceHash !== null &&
			!this.isWorkspaceAllowedForCompartment(requestedWorkspaceHash, null, wsEnclaveMeta)
		) {
			throw new Error(
				'Crew Watercooler banter is blocked for regulated enclave workspaces in commercial mode.'
			);
		}
		const roster = this.buildMergedRoster({
			workspaceHash: requestedWorkspaceHash ?? undefined,
		});
		const persona = req.personaId
			? roster.find((p) => p.id === req.personaId?.trim().toLowerCase())
			: (roster.find((p) => p.hired) ?? roster[0]);
		if (!persona) {
			throw new Error(`Unknown Crew persona for banter: "${req.personaId ?? ''}"`);
		}
		const targetPersona = req.targetPersonaId
			? (roster.find((p) => p.id === req.targetPersonaId?.trim().toLowerCase()) ?? null)
			: null;

		const settings = this.readSettingsInternal();
		const unified = this.getUnifiedTelemetry({
			workspaceHash: requestedWorkspaceHash ?? undefined,
		});
		const metrics = unified.byPersona[persona.id]?.auditedMetrics ?? null;
		const userMessage = typeof req.userMessage === 'string' ? req.userMessage.trim() : '';
		const isInteractiveChat = req.kind === 'watercooler' && userMessage.length > 0;
		const matchedWorkspace = requestedWorkspaceHash
			? (allowedWorkspaces.find((w) => w.workspaceHash === requestedWorkspaceHash) ?? null)
			: (allowedWorkspaces[0] ?? null);
		const effectiveWorkspaceHash =
			requestedWorkspaceHash ?? matchedWorkspace?.workspaceHash ?? null;
		if (
			effectiveWorkspaceHash !== null &&
			!this.isWorkspaceAllowedForCompartment(effectiveWorkspaceHash, null, wsEnclaveMeta)
		) {
			throw new Error(
				'Crew Watercooler banter is blocked for regulated enclave workspaces in commercial mode.'
			);
		}
		const workspaceContext = matchedWorkspace?.workspaceLabel ?? null;

		const recentTurns = isInteractiveChat
			? this.cacheDb
					.listBanterHistory(persona.id, 50)
					.map((b) => {
						let receiptRefs: string[] = [];
						try {
							const parsed: unknown = JSON.parse(b.receiptRefsJson);
							if (Array.isArray(parsed)) {
								receiptRefs = parsed.filter((x): x is string => typeof x === 'string');
							}
						} catch {
							receiptRefs = [];
						}
						return {
							promptLabel: b.promptLabel,
							reply: b.reply,
							workspaceHash: extractBanterWorkspaceHash(receiptRefs),
							receiptRefs,
						};
					})
					.filter((turn) => {
						if (
							turn.workspaceHash !== null &&
							!this.isWorkspaceAllowedForCompartment(turn.workspaceHash, null, wsEnclaveMeta)
						) {
							return false;
						}
						return effectiveWorkspaceHash !== null
							? turn.workspaceHash === effectiveWorkspaceHash
							: turn.workspaceHash === null;
					})
					.slice(0, 4)
					.reverse()
			: undefined;
		const aiBanterOptedIn = settings.banterMode === 'ai_spiced' || settings.localInference.enabled;
		const requestAi = aiBanterOptedIn && (req.ai === true || settings.localInference.enabled);
		const skillVoiceExcerpt = requestAi ? this.readPersonaSkillVoiceExcerpt(persona.id) : null;

		const result = await this.banterEngine.generate({
			kind: req.kind,
			persona,
			targetPersona,
			metrics,
			globalBanterLevel: settings.defaultBanterLevel,
			allowAiBanter: aiBanterOptedIn,
			requestAi,
			userMessage: userMessage || null,
			skillVoiceExcerpt,
			recentTurns,
			workspaceHash: effectiveWorkspaceHash,
			workspaceContext,
			nowMs: this.now(),
		});

		if (!result.ok) {
			throw new Error(result.detail);
		}

		this.scheduleDelta({ kind: 'banter_added', personaId: persona.id });
		return this.scrub(result.event, false);
	}

	getBanterHistory(filter: CrewBanterHistoryFilter = {}): CrewBanterEvent[] {
		this.requireCrew();
		this.ensureCacheOpen();
		const ledger = this.getLedgerForCompartment(null);
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);
		const requestedLimit = Math.max(1, Math.min(filter.limit ?? 50, 500));
		const fetchLimit = Math.min(500, Math.max(requestedLimit * 4, 100));
		const rows = this.cacheDb.listBanterHistory(filter.personaId, fetchLimit);
		const events: CrewBanterEvent[] = [];
		for (const b of rows) {
			let receiptRefs: string[] = [];
			try {
				const parsed: unknown = JSON.parse(b.receiptRefsJson);
				if (Array.isArray(parsed)) {
					receiptRefs = parsed.filter((x): x is string => typeof x === 'string');
				}
			} catch {
				receiptRefs = [];
			}
			const banterWorkspaceHash = extractBanterWorkspaceHash(receiptRefs);
			if (
				banterWorkspaceHash !== null &&
				!this.isWorkspaceAllowedForCompartment(banterWorkspaceHash, null, wsEnclaveMeta)
			) {
				continue;
			}
			events.push({
				banterId: b.banterId,
				personaId: b.personaId,
				alterEgoId: b.alterEgoId,
				kind: b.kind,
				mode: b.mode,
				promptLabel: b.promptLabel,
				reply: b.reply,
				receiptRefs,
				nonVvBadge: true,
				createdAtMs: b.createdAtMs,
			});
			if (events.length >= requestedLimit) break;
		}
		return this.scrub(events, false);
	}

	getWatercooler(filter: CrewBanterHistoryFilter = {}): CrewBanterEvent[] {
		return this.getBanterHistory(filter);
	}

	// -----------------------------------------------------------------------
	// Settings, Chaos Drill & Refresh
	// -----------------------------------------------------------------------

	getSettings(): CrewSettings {
		this.requireCrew();
		const settings = this.readSettingsInternal();
		const posture = extractReadOnlyPostureBadges(this.cachedWorkspaces[0]?.sidecars ?? null, {
			autonomyLevel: settings.autonomyLevel,
		});
		return this.scrub({ ...settings, autonomyLevel: posture.autonomyLevel }, false, undefined, {
			redactPaths: false,
		});
	}

	updateSettings(
		patch: CrewSettingsPatch,
		options: { caller?: 'desktop' | 'cli' | 'web' } = {}
	): CrewSettings {
		this.requireCrew();
		const caller = options.caller ?? 'desktop';
		const hasPathOverrideMutation =
			patch.configDirOverride !== undefined || patch.reposDirOverride !== undefined;
		if (caller !== 'desktop' && hasPathOverrideMutation) {
			throw new Error('Refused Crew path-override mutation from non-desktop caller');
		}

		let validatedConfigDirOverride: string | null | undefined;
		if (patch.configDirOverride !== undefined) {
			if (patch.configDirOverride === null) {
				validatedConfigDirOverride = null;
			} else if (typeof patch.configDirOverride !== 'string') {
				throw new Error('Invalid configDirOverride: must be a string or null');
			} else {
				const trimmed = patch.configDirOverride.trim();
				if (trimmed.length === 0) {
					validatedConfigDirOverride = null;
				} else {
					const check = validateSafeReposDir(trimmed, { homeDir: this.homeDir });
					if (!check.ok) {
						throw new Error(`Invalid configDirOverride: ${check.reason}`);
					}
					validatedConfigDirOverride = check.resolvedPath;
				}
			}
		}

		let validatedReposDirOverride: string | null | undefined;
		if (patch.reposDirOverride !== undefined) {
			if (patch.reposDirOverride === null) {
				validatedReposDirOverride = null;
			} else if (typeof patch.reposDirOverride !== 'string') {
				throw new Error('Invalid reposDirOverride: must be a string or null');
			} else {
				const trimmed = patch.reposDirOverride.trim();
				if (trimmed.length === 0) {
					validatedReposDirOverride = null;
				} else {
					const check = validateSafeReposDir(trimmed, { homeDir: this.homeDir });
					if (!check.ok) {
						throw new Error(`Invalid reposDirOverride: ${check.reason}`);
					}
					validatedReposDirOverride = check.resolvedPath;
				}
			}
		}

		const current = this.readSettingsInternal();
		const next: CrewSettings = {
			...current,
			...(validatedConfigDirOverride !== undefined
				? { configDirOverride: validatedConfigDirOverride }
				: {}),
			...(validatedReposDirOverride !== undefined
				? { reposDirOverride: validatedReposDirOverride }
				: {}),
			...(patch.defaultBanterLevel !== undefined
				? { defaultBanterLevel: patch.defaultBanterLevel }
				: {}),
			...(patch.banterMode !== undefined ? { banterMode: patch.banterMode } : {}),
			...(patch.spotlightAiPolishEnabled !== undefined
				? { spotlightAiPolishEnabled: patch.spotlightAiPolishEnabled }
				: {}),
			...(patch.spotlightProvider !== undefined
				? { spotlightProvider: patch.spotlightProvider }
				: {}),
			...(patch.localInference !== undefined
				? {
						localInference: (() => {
							if (
								typeof patch.localInference?.endpoint === 'string' &&
								patch.localInference.endpoint.trim().length > 0
							) {
								// Enforce loopback-only SSRF guard before persisting.
								assertLoopbackInferenceEndpoint(patch.localInference.endpoint);
							}
							return normalizeCrewLocalInferenceConfig(
								{ ...current.localInference, ...patch.localInference },
								current.localInference
							);
						})(),
					}
				: {}),
			...(patch.powerUserMode !== undefined ? { powerUserMode: Boolean(patch.powerUserMode) } : {}),
			...(patch.customDraftDirectiveTemplate !== undefined
				? {
						customDraftDirectiveTemplate: (() => {
							if (patch.customDraftDirectiveTemplate === null) return null;
							const check = validateCrewDirectiveTemplate(patch.customDraftDirectiveTemplate);
							if (!check.ok) {
								throw new Error(check.errors[0] ?? 'Invalid Crew directive template.');
							}
							return check.normalized;
						})(),
					}
				: {}),
			...(patch.workspaceScope !== undefined ? { workspaceScope: patch.workspaceScope } : {}),
			...(patch.defaultWindowMode !== undefined
				? { defaultWindowMode: patch.defaultWindowMode }
				: {}),
			...(patch.showLiveStatusBarChip !== undefined
				? { showLiveStatusBarChip: patch.showLiveStatusBarChip }
				: {}),
			...(patch.notifyOnGateRejection !== undefined
				? { notifyOnGateRejection: patch.notifyOnGateRejection }
				: {}),
			// Autonomy remains strictly read-only in MVP
			autonomyLevel: current.autonomyLevel,
		};
		this.settingsStore.set(CREW_SETTINGS_KEY, next);
		const prevConfigDir = this.effectiveConfigDirOverride;
		const prevReposDir = this.effectiveReposDirOverride;
		if (validatedConfigDirOverride !== undefined) {
			this.effectiveConfigDirOverride = validatedConfigDirOverride;
		}
		if (validatedReposDirOverride !== undefined) {
			this.effectiveReposDirOverride = validatedReposDirOverride;
		}
		const configDirChanged = this.effectiveConfigDirOverride !== prevConfigDir;
		const reposDirChanged = this.effectiveReposDirOverride !== prevReposDir;
		if (configDirChanged || reposDirChanged) {
			this.reloadPathBoundSubsystems({ configDirChanged, reposDirChanged });
		}
		this.scheduleDelta({ kind: 'snapshot' });
		return this.scrub(next, false, undefined, { redactPaths: false });
	}

	/**
	 * Read CrewFlashMob v0.8.4+ runtime configuration (`turn-cap.json`, `auto-update.json`,
	 * `user-style.json`) from `$CREW_CONFIG_DIR`.
	 */
	getFlashMobConfig(): CrewFlashMobRuntimeConfig {
		this.requireCrew();
		const configDir = this.resolveEffectiveConfigDir();
		const config = readFlashMobRuntimeConfig(configDir);
		return this.scrub(config, false, undefined, { redactPaths: false });
	}

	/**
	 * Atomically validate and persist CrewFlashMob v0.8.4+ runtime configuration patches
	 * into `$CREW_CONFIG_DIR/{turn-cap,auto-update,user-style}.json`.
	 */
	updateFlashMobConfig(
		patch: CrewFlashMobRuntimeConfigPatch,
		actor = 'human-desktop'
	): CrewFlashMobRuntimeConfig {
		this.requireCrew();
		if (typeof actor === 'string' && actor.trim().toLowerCase().startsWith('agent')) {
			throw new Error('POLICY_DENIED: Agent callers cannot mutate CrewFlashMob runtime config');
		}
		const configDir = this.resolveEffectiveConfigDir();
		const updated = writeFlashMobRuntimeConfig(configDir, patch ?? {});
		this.cachedModelEfficacy = null;
		this.scheduleDelta({ kind: 'snapshot' });
		return this.scrub(updated, false, undefined, { redactPaths: false });
	}

	async probeLocalInference(
		req: CrewLocalInferenceProbeRequest = {}
	): Promise<CrewLocalInferenceProbeResult> {
		this.requireCrew();
		const settings = this.readSettingsInternal();
		const res = await probeLoopbackLocalInference({
			endpoint: req.endpoint ?? settings.localInference.endpoint,
			protocol: req.protocol ?? settings.localInference.protocol,
			model: req.model ?? settings.localInference.model,
		});
		return this.scrub(res, false, undefined, { redactPaths: false });
	}

	async runChaosDrill(): Promise<CrewChaosDrillReport> {
		this.requireCrew();
		const report = await runCrewChaosDrill({ now: this.now });
		return this.scrub(report, false);
	}

	async refresh(): Promise<CrewStatusSummary> {
		this.requireCrew();
		this.ensureCacheOpen();
		this.lastLocalRunSyncFingerprint = null;
		this.cachedModelEfficacy = null;
		this.cachedLedger = this.ledgerReader.readSnapshot();
		this.collectWorkspaceRuntimeData();
		const persistedAttributions = this.cacheDb.listSessionAttributions({ limit: 500 });
		this.cachedMaestroStats = this.sessionTap.readStatsTelemetrySnapshot({
			explicitAttributions: persistedAttributions,
		});
		this.syncLocalRunLedger(true);
		this.watcher.setWorkspaces(this.getActiveWorkspaces());
		this.lastReadiness = await this.setupService.checkReadiness();
		this.scheduleDelta({ kind: 'snapshot' });
		return this.getStatus();
	}

	// -----------------------------------------------------------------------
	// Enablement Readiness & One-Click Setup Verbs (Post #19)
	// -----------------------------------------------------------------------

	async getSetupStatus(): Promise<CrewSetupReadiness> {
		this.requireCrew();
		this.lastReadiness = await this.setupService.checkReadiness();
		return this.scrub(this.lastReadiness, false, undefined, { redactPaths: false });
	}

	async previewSetupInstall(opts: CrewSetupInstallOptions): Promise<CrewSetupInstallPlan> {
		this.requireCrew();
		const plan = await this.setupService.previewInstall(opts);
		return this.scrub(plan, false, undefined, { redactPaths: false });
	}

	async installCrew(opts: CrewSetupInstallOptions): Promise<CrewSetupValidationReceipt> {
		this.requireCrew();
		if (this.isStopping()) {
			throw new Error(
				'Previous Crew setup operation is still stopping; wait for cleanup to complete'
			);
		}
		const receipt = await this.setupService.install(opts, (ev) => this.emitSetupProgress(ev));
		this.lastReadiness = receipt.readiness;
		this.scheduleDelta({ kind: 'setup_updated' });
		return this.scrub(receipt, false, undefined, { redactPaths: false });
	}

	async updateCrew(opts?: CrewSetupUpdateOptions): Promise<CrewSetupValidationReceipt> {
		this.requireCrew();
		if (this.isStopping()) {
			throw new Error(
				'Previous Crew setup operation is still stopping; wait for cleanup to complete'
			);
		}
		const receipt = await this.setupService.update(opts, (ev) => this.emitSetupProgress(ev));
		this.lastReadiness = receipt.readiness;
		this.scheduleDelta({ kind: 'setup_updated' });
		return this.scrub(receipt, false, undefined, { redactPaths: false });
	}

	async validateCrewSetup(): Promise<CrewSetupValidationReceipt> {
		this.requireCrew();
		const receipt = await this.setupService.validate();
		this.lastReadiness = receipt.readiness;
		this.scheduleDelta({ kind: 'setup_updated' });
		return this.scrub(receipt, false, undefined, { redactPaths: false });
	}

	cancelSetupInstall(): CrewSetupCancelResult {
		this.requireCrew();
		return this.setupService.cancelInstall();
	}

	// -----------------------------------------------------------------------
	// Phase 6 Operational Control Loop & Cost Brake Verbs (CP-07-03)
	// -----------------------------------------------------------------------

	/**
	 * Build a validated pre-flight squad draft with `Estimated Relative Weight`
	 * and visible host-templated `[CREW-DRAFT]` prompt preamble.
	 */
	draftSquad(req: CrewDraftSquadRequest = {}): CrewSquadDraft {
		this.requireCrew();
		this.ensureCacheOpen();

		const workspaceId = req.workspaceHash ?? this.cachedWorkspaces[0]?.workspaceHash ?? 'default';
		const effectivePosture = this.getPosture({ workspaceId });

		const historicalSlices: HistoricalSliceWeightSample[] = [];
		const unified = this.getUnifiedTelemetry({
			workspaceHash: req.workspaceHash,
			workspaceScope: req.workspaceHash ? 'current' : 'all',
		});
		for (const personaResult of Object.values(unified.byPersona)) {
			for (const candidate of personaResult.candidates) {
				if (candidate.billableTokens > 0) {
					historicalSlices.push({
						personaId: candidate.personaId,
						billableTokens: candidate.billableTokens,
						costUsd: candidate.costUsd,
						timestampMs: candidate.timestampMs,
						retryChurn: candidate.retryCount > 0,
						reviewRounds: Math.max(1, candidate.retryCount + 1),
					});
				}
			}
		}

		const settings = this.readSettingsInternal();
		const draft = this.squadDraftService.createDraft({
			presetId: req.presetId,
			personas: req.personas,
			alterEgoSelections: req.alterEgoSelections,
			rigorOverrides: req.rigorOverrides ?? effectivePosture.personaRigorOverrides,
			autonomy: req.autonomy ?? effectivePosture.autonomy,
			verificationMode: req.verificationMode,
			expectedWaves: req.expectedWaves,
			targetMode: req.targetMode,
			workspaceHash: req.workspaceHash,
			historicalSlices,
			customDirectiveTemplate: settings.powerUserMode
				? settings.customDraftDirectiveTemplate
				: null,
			nowMs: this.now(),
		});

		return this.scrub(draft, false);
	}

	/**
	 * List open (or all) `[CREW-PUSHBACK]` decision cards extracted from watched
	 * FlashMob boards and joined against Maestro's append-only `crew_decision_journal`.
	 * Mirrors newly discovered open pushback cards into Maestro's Notification Center.
	 */
	listPushbacks(req: CrewPushbackListRequest = {}): CrewPushbackItem[] {
		this.requireCrew();
		this.ensureCacheOpen();
		this.ensureFreshWorkspaceData();
		const items = this.collectPushbackItems(req);
		for (const item of items) {
			if (item.status === 'open') {
				this.mirrorPushbackNotification(item);
			}
		}
		return this.scrub(items, false);
	}

	/**
	 * Resolve a `[CREW-PUSHBACK]` decision card via `CrewCliBridge` (`execFile`, `shell: false`,
	 * SafeGate lock, DLP scrubbing, append-only `crew_decision_journal` fallback).
	 */
	async resolvePushback(
		req: CrewPushbackResolveRequest,
		actor = 'human-desktop'
	): Promise<CrewPushbackReceipt> {
		this.requireCrew();
		this.ensureCacheOpen();
		this.ensureFreshWorkspaceData(true);
		const receipt = await this.cliBridge.resolvePushback(req, actor);
		if (receipt.ok) {
			this.scheduleDelta({
				kind: 'pushback_updated',
				taskId: receipt.item?.taskId,
				personaId: receipt.item?.personaId,
			});
		}
		return this.scrub(receipt, false);
	}

	/**
	 * Authoritatively reconcile an unresolved pushback timeout marker on the active CLI bridge.
	 */
	async reconcilePushbackTimeout(
		pushbackId: string,
		workspaceHash?: string | null
	): Promise<CrewCliTimeoutReconcileResult> {
		this.requireCrew();
		this.ensureCacheOpen();
		return this.cliBridge.reconcileUnresolvedTimeout(pushbackId, undefined, workspaceHash);
	}

	/**
	 * Read effective workspace Rigor & Autonomy posture (combining Maestro `crew-cache.sqlite` v2
	 * overrides with read-only workspace sidecar defaults; never mutates external Crew files).
	 */
	getPosture(req: CrewPostureGetRequest = {}): CrewPostureConfig {
		this.requireCrew();
		this.ensureCacheOpen();
		const workspaceId =
			(req.workspaceId ?? '').trim() || this.cachedWorkspaces[0]?.workspaceHash || 'default';
		const matchingWs =
			this.cachedWorkspaces.find((w) => w.workspaceHash === workspaceId) ??
			this.cachedWorkspaces[0];
		const readOnlyBadges = extractReadOnlyPostureBadges(matchingWs?.sidecars ?? null, {
			autonomyLevel: this.readSettingsInternal().autonomyLevel,
		});
		const posture = this.cliBridge.getPosture(workspaceId, {
			rigor: readOnlyBadges.rigorLevel,
			autonomy: normalizeCrewPostureAutonomy(readOnlyBadges.autonomyLevel, 'critical-only'),
			source: matchingWs?.sidecars?.crewConfig ? 'crew_workspace_policy' : 'default',
		});
		return this.scrub(posture, false);
	}

	/**
	 * Persist editable Rigor and/or Autonomy posture overrides strictly in Maestro's
	 * `crew-cache.sqlite` v2 (`crew_posture_overrides`).
	 */
	async setPosture(
		req: CrewPostureSetRequest,
		actor = 'human-desktop'
	): Promise<CrewPostureConfig> {
		this.requireCrew();
		this.ensureCacheOpen();
		const workspaceId =
			(req.workspaceId ?? '').trim() || this.cachedWorkspaces[0]?.workspaceHash || 'default';
		const matchingWs =
			this.cachedWorkspaces.find((w) => w.workspaceHash === workspaceId) ??
			this.cachedWorkspaces[0];
		const readOnlyBadges = extractReadOnlyPostureBadges(matchingWs?.sidecars ?? null, {
			autonomyLevel: this.readSettingsInternal().autonomyLevel,
		});
		const updated = await this.cliBridge.setPosture(
			{
				workspaceId,
				personaId: req.personaId,
				rigor: req.rigor,
				autonomy: req.autonomy,
				clearOverride: req.clearOverride,
				actor,
			},
			{
				rigor: readOnlyBadges.rigorLevel,
				autonomy: normalizeCrewPostureAutonomy(readOnlyBadges.autonomyLevel, 'critical-only'),
				source: matchingWs?.sidecars?.crewConfig ? 'crew_workspace_policy' : 'default',
			}
		);
		this.scheduleDelta({
			kind: 'posture_updated',
			personaId: req.personaId,
		});
		return this.scrub(updated, false);
	}

	/**
	 * Return active `[crew-meter]` live cost/token projections and non-blocking Watchdog alerts.
	 */
	getMeter(req: CrewMeterRequest = {}): CrewMeterSnapshot {
		this.requireCrew();
		this.ensureCacheOpen();
		this.anomalyWatchdog.evaluateStalls(this.now());
		const ledger = this.getLedgerForCompartment(null);
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);
		const filterWorkspace = req.workspaceScope === 'all' ? undefined : req.workspaceId;
		const meters = this.anomalyWatchdog
			.getMeters({
				workspaceId: filterWorkspace,
				personaId: req.personaId,
			})
			.filter((m) => this.isWorkspaceAllowedForCompartment(m.workspaceId, null, wsEnclaveMeta));
		const alerts = this.anomalyWatchdog
			.getAlerts({
				workspaceId: filterWorkspace,
				personaId: req.personaId,
				includeAcknowledged: req.includeAcknowledged === true,
			})
			.filter(
				(a) =>
					!a.enclaveId && this.isWorkspaceAllowedForCompartment(a.workspaceId, null, wsEnclaveMeta)
			);
		return this.scrub(
			{
				meters,
				alerts,
				updatedAtMs: this.now(),
			},
			false
		);
	}

	/**
	 * Evaluate a live turn against the rolling 30d per-persona baseline and `INV-LLM-07` rules,
	 * mirroring any fired alert into Maestro's Notification Center and emitting `anomaly_alert`.
	 */
	evaluateWatchdogTurn(
		input: Omit<WatchdogEvaluateTurnInput, 'baselineSamples'> & {
			baselineSamples?: readonly WatchdogBaselineSample[];
		}
	): WatchdogEvaluationResult {
		this.requireCrew();
		this.ensureCacheOpen();
		const baselineSamples =
			input.baselineSamples ?? this.collectWatchdogBaselineSamples(input.workspaceId);
		const result = this.anomalyWatchdog.evaluateTurn({
			...input,
			baselineSamples,
		});
		if (result.alert) {
			this.mirrorWatchdogNotification(result.alert);
			this.scheduleDelta({
				kind: 'anomaly_alert',
				personaId: result.alert.personaId,
				taskId: result.alert.runOrSliceKey,
			});
		}
		return result;
	}

	/** Acknowledge/snooze a Watchdog alert for the rest of its active run. */
	acknowledgeWatchdogAlert(req: CrewWatchdogAckRequest): CrewWatchdogAckResult {
		this.requireCrew();
		this.ensureCacheOpen();
		const acknowledged = this.anomalyWatchdog.acknowledgeAlert(req.alertId, {
			runOrSliceKey: req.runOrSliceKey,
			personaId: req.personaId,
			workspaceId: req.workspaceId,
		});
		if (acknowledged) {
			this.scheduleDelta({
				kind: 'anomaly_alert',
				personaId: req.personaId,
				taskId: req.runOrSliceKey,
			});
		}
		return { acknowledged, alertId: req.alertId };
	}

	private collectWatchdogBaselineSamples(workspaceId?: string): WatchdogBaselineSample[] {
		const samples: WatchdogBaselineSample[] = [];
		const unified = this.getUnifiedTelemetry({
			workspaceHash: workspaceId,
			workspaceScope: workspaceId ? 'current' : 'all',
		});
		for (const personaResult of Object.values(unified.byPersona)) {
			for (const c of personaResult.candidates) {
				if (c.billableTokens > 0) {
					samples.push({
						personaId: c.personaId,
						workspaceId: c.workspaceHash,
						billableTokens: c.billableTokens,
						timestampMs: c.timestampMs,
					});
				}
			}
		}
		return samples;
	}

	private collectPushbackItems(
		req: CrewPushbackListRequest = {},
		requestedEnclaveId: string | null = null,
		ledgerOverride?: CrewLedgerSnapshot | null
	): CrewPushbackItem[] {
		const settings = this.readSettingsInternal();
		const effectiveScope = req.workspaceScope ?? settings.workspaceScope;
		const targetWs = (req.workspaceHash ?? '').trim();
		// Fail closed when `workspaceScope === 'current'` and no `workspaceHash` is provided,
		// preventing cross-workspace pushback leakage.
		if (effectiveScope === 'current' && !targetWs) {
			return [];
		}
		const ledger = ledgerOverride ?? this.getLedgerForCompartment(requestedEnclaveId);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			requestedEnclaveId,
			ledger
		);
		const items: CrewPushbackItem[] = [];
		const handleResolverCtx = buildCrewHandleResolverContext({
			knownPersonas: this.loadKnownPersonaDescriptors(),
		});

		for (const ws of allowedWorkspaces) {
			if (effectiveScope === 'current' && ws.workspaceHash !== targetWs) continue;
			for (const board of ws.boards) {
				const taskId = `${ws.workspaceHash}:${board.slug}`;
				for (const post of board.posts) {
					const hasPushbackTag = post.wireTags.some((tag) =>
						tag.toUpperCase().includes('PUSHBACK')
					);
					if (!hasPushbackTag) continue;

					const idMatch = /\bid=([A-Za-z0-9][A-Za-z0-9._:-]{0,63})\b/.exec(post.body);
					const pushbackId = idMatch
						? idMatch[1]
						: `PB-${board.slug}-${post.postNumber}`.slice(0, 64);

					const lowerBody = post.body.toLowerCase();
					const severityAttrMatch = /\bseverity=([a-z][a-z0-9_-]{0,31})\b/i.exec(post.body);
					const severityAttr = severityAttrMatch?.[1]?.toLowerCase() ?? null;
					const safeGateHardBlock =
						severityAttr === 'hard-block' ||
						severityAttr === 'hard_block' ||
						lowerBody.includes('safegate') ||
						lowerBody.includes('safe_gate') ||
						lowerBody.includes('hard-block') ||
						lowerBody.includes('hard_block');
					const severity: CrewPushbackSeverity = safeGateHardBlock
						? 'hard-block'
						: severityAttr === 'strategic' || lowerBody.includes('strategic')
							? 'strategic'
							: 'critical';

					const brief = findBoardBriefCaseInsensitive(board.briefs, post.from);
					const resolvedPersona = resolveCrewHandleToPersonaId(post.from, {
						briefPersonaName: brief?.personaName ?? null,
						context: handleResolverCtx,
					});
					const rawFrom = post.from.trim().toLowerCase();
					const personaId =
						resolvedPersona ?? (isValidCrewPersonaId(rawFrom) ? rawFrom : 'edgelord');

					const journal = this.cacheDb.isOpen()
						? this.cacheDb.getLatestDecisionForPushback(pushbackId, ws.workspaceHash)
						: null;
					const status: CrewPushbackStatus = journal
						? journal.action === 'approve'
							? 'approved'
							: journal.action === 'override'
								? 'overridden'
								: 'guidance_sent'
						: 'open';

					if (!req.includeResolved && status !== 'open') continue;

					const lines = post.body
						.split(/\r?\n/)
						.map((l) => l.trim())
						.filter(Boolean);
					const summaryLine =
						lines.find((l) => !l.startsWith('[')) ?? lines[0] ?? 'Crew pushback raised.';

					items.push({
						pushbackId,
						taskId,
						effortId: board.slug,
						workspaceHash: ws.workspaceHash,
						workspaceLabel: ws.workspaceLabel,
						personaId,
						severity,
						safeGateHardBlock,
						title: `${personaId} pushback (${board.slug} #${post.postNumber})`,
						askSummary: redactCrewText(summaryLine.slice(0, 240)).text,
						recommendedCall: safeGateHardBlock
							? 'Approve SafeGate block (non-overridable).'
							: 'Review evidence and Approve or Override with reason.',
						status,
						resolutionReason: journal?.reasonRedacted ?? null,
						resolutionSource: journal?.persistedTo ?? null,
						createdAtMs: post.timestampMs ?? board.updatedAtMs ?? this.now(),
						resolvedAtMs: journal?.createdAtMs ?? null,
					});
				}
			}
		}

		// Sort hard-block first, then critical, then strategic, then newest first
		const severityRank: Record<CrewPushbackSeverity, number> = {
			'hard-block': 0,
			critical: 1,
			strategic: 2,
		};
		return items.sort(
			(a, b) => severityRank[a.severity] - severityRank[b.severity] || b.createdAtMs - a.createdAtMs
		);
	}

	private mirrorPushbackNotification(item: CrewPushbackItem): void {
		if (!this.pushNotification) return;
		const dedupKey = `pushback:${item.pushbackId}`;
		if (this.notifiedEntities.has(dedupKey)) return;
		this.notifiedEntities.add(dedupKey);

		const isHardBlock = item.safeGateHardBlock || item.severity === 'hard-block';
		const title = redactCrewText(`Crew Pushback: ${item.personaId}`).text;
		const message = redactCrewText(item.askSummary.slice(0, 240)).text;
		this.pushNotification({
			id: `crew-pushback-${item.pushbackId}`,
			color: isHardBlock ? 'red' : 'orange',
			type: isHardBlock ? 'error' : 'warning',
			title,
			message,
			project: item.workspaceLabel,
			timestamp: this.now(),
			read: false,
			actionLabel: 'Review Pushback',
			actionUrl: `maestro://crew/stage?pushback=${encodeURIComponent(item.pushbackId)}`,
		});
	}

	private mirrorWatchdogNotification(alert: CrewBurnAnomalyAlert): void {
		if (!this.pushNotification) return;
		const dedupKey = `watchdog:${alert.alertId}`;
		if (this.notifiedEntities.has(dedupKey)) return;
		this.notifiedEntities.add(dedupKey);

		const isCritical = alert.severity === 'critical';
		const reasonText =
			alert.invLlm07Reason ??
			`Turn burned ${alert.observedTurnBillable.toLocaleString()} billable tokens (${alert.triggeredRules.join(', ')})`;
		this.pushNotification({
			id: `crew-watchdog-${alert.alertId}`,
			color: isCritical ? 'red' : 'yellow',
			type: isCritical ? 'error' : 'warning',
			title: redactCrewText(`Crew Watchdog: ${alert.personaId}`).text,
			message: redactCrewText(reasonText.slice(0, 240)).text,
			project: alert.workspaceId,
			timestamp: alert.emittedAtMs,
			read: false,
			actionLabel: 'Inspect Meter',
			actionUrl: `maestro://crew/stage?watchdog=${encodeURIComponent(alert.alertId)}`,
		});
	}

	// -----------------------------------------------------------------------
	// Phase 7 Local Analytics, Diff Attribution & Trophy Case (CP-08-03)
	// -----------------------------------------------------------------------

	private ensureAnalyticsInputsLoaded(enclaveId?: string | null): CrewLedgerSnapshot {
		this.ensureCacheOpen();
		const ledger = this.getLedgerForCompartment(enclaveId ?? null);
		this.ensureFreshWorkspaceData();
		if (!this.cachedMaestroStats) {
			const persistedAttributions = this.cacheDb.isOpen()
				? this.cacheDb.listSessionAttributions({ limit: 500 })
				: [];
			this.cachedMaestroStats = this.sessionTap.readStatsTelemetrySnapshot({
				explicitAttributions: persistedAttributions,
			});
		}
		return ledger;
	}

	/**
	 * Resolve bounded per-file Crew attribution (`ledger_verified` > `board_slice` >
	 * `git_trailer_unverified` > `unattributed`) for a workspace/ref (`<= 200` files).
	 */
	async getDiffAttribution(req: CrewDiffAttributionRequest = {}): Promise<CrewDiffAttributionMap> {
		this.requireCrew();
		const ledger = this.ensureAnalyticsInputsLoaded();
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			null,
			ledger
		);

		const explicitCwd =
			typeof req.cwd === 'string' && req.cwd.trim() ? path.resolve(req.cwd) : null;
		const explicitHashParam =
			typeof req.workspaceHash === 'string' && req.workspaceHash.trim()
				? req.workspaceHash.trim()
				: null;
		const explicitHash = explicitCwd ? hashWorkspacePath(explicitCwd) : explicitHashParam;
		const hasExplicitTarget = explicitCwd !== null || explicitHash !== null;

		const matchedWorkspace =
			this.cachedWorkspaces.find(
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

		const workspaceAllowed = this.isWorkspaceAllowedForCompartment(
			workspaceHash,
			null,
			wsEnclaveMeta
		);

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
			nowMs: this.now(),
		});
	}

	/** Verify Crew Encore feature is enabled (used by IPC handlers before remote/auxiliary probes). */
	assertCrewEnabled(): void {
		this.requireCrew();
	}

	/**
	 * Floor #11 canonical repo-root containment guard before opening diff files in preview.
	 */
	validateRepoFilePath(req: CrewValidateRepoFilePathRequest): CrewSafeRepoPathCheckResult {
		this.requireCrew();
		return resolveSafeRepoFilePath(req.repoRoot, req.relPath);
	}

	/**
	 * Compute `$0` local Cost-to-VV Efficiency Quadrant report.
	 */
	getEfficiencyQuadrant(req: CrewAnalyticsRequest = {}): CrewQuadrantReport {
		this.requireCrew();
		const requestedEnclaveId = req.enclaveId?.trim() || null;
		const ledger = this.ensureAnalyticsInputsLoaded(requestedEnclaveId);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			requestedEnclaveId,
			ledger
		);

		const settings = this.readSettingsInternal();
		const workspaceScope =
			req.allWorkspaces === true
				? 'all'
				: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
		const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
		const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);

		const catalog = new Map<string, { displayName: string; squad: string }>();
		for (const p of this.buildMergedRoster({}, { skipSync: true })) {
			catalog.set(p.id, { displayName: p.displayName, squad: p.squad });
		}

		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);
		const scopedMaestroStats = this.cachedMaestroStats
			? {
					...this.cachedMaestroStats,
					attributedTurns: this.cachedMaestroStats.attributedTurns.filter((t) =>
						this.isWorkspaceAllowedForCompartment(
							t.workspaceHash,
							requestedEnclaveId,
							wsEnclaveMeta
						)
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
			nowMs: this.now(),
		});
	}

	/**
	 * Compute `$0` local Writer x Verifier Team Chemistry & Friction Matrix report.
	 */
	getChemistryMatrix(req: CrewAnalyticsRequest = {}): CrewChemistryReport {
		this.requireCrew();
		const requestedEnclaveId = req.enclaveId?.trim() || null;
		const ledger = this.ensureAnalyticsInputsLoaded(requestedEnclaveId);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			requestedEnclaveId,
			ledger
		);

		const settings = this.readSettingsInternal();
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
			nowMs: this.now(),
		});
	}

	/**
	 * Compute the 5 canonical evidence-grounded personal records/milestones for a persona.
	 */
	getTrophyCase(req: CrewTrophiesRequest): CrewTrophyCase {
		this.requireCrew();
		const requestedEnclaveId = req.enclaveId?.trim() || null;
		const ledger = this.ensureAnalyticsInputsLoaded(requestedEnclaveId);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			requestedEnclaveId,
			ledger
		);

		const settings = this.readSettingsInternal();
		const workspaceScope =
			req.allWorkspaces === true
				? 'all'
				: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
		const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
		const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);

		return evaluatePersonaTrophyCase({
			personaId: req.personaId,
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
			sanitized: req.sanitized === true,
			nowMs: this.now(),
		});
	}

	// -----------------------------------------------------------------------
	// Model Efficacy Analytics & Harness Profile Overrides (CREW-ME-02)
	// -----------------------------------------------------------------------

	private resolveEffectiveConfigDir(): string {
		return resolveCrewConfigDir(this.effectiveConfigDirOverride);
	}

	private computeModelEfficacyFsStamp(configDir: string): string {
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

	private buildWorkspaceEnclaveMetaMap(
		ledger: CrewLedgerSnapshot | null = this.cachedLedger
	): Map<string, { enclaveId: string | null; compliancePosture: string | null }> {
		const teamById = new Map((ledger?.teams ?? []).map((t) => [t.teamId, t]));
		const wsEnclaveMeta = new Map<
			string,
			{ enclaveId: string | null; compliancePosture: string | null }
		>();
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
			const withheldMeta = {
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

	private collectScopedWorkspacesForModelEfficacy(
		workspaceScope: 'current' | 'all',
		workspaceHash: string | null,
		requestedEnclaveId: string | null,
		wsEnclaveMeta: Map<string, { enclaveId: string | null; compliancePosture: string | null }>
	): WorkspaceRuntimeData[] {
		const scopedWorkspaces: WorkspaceRuntimeData[] = [];
		for (const ws of this.cachedWorkspaces) {
			if (workspaceScope === 'current' && workspaceHash && ws.workspaceHash !== workspaceHash) {
				continue;
			}
			if (
				!this.isWorkspaceAllowedForCompartment(ws.workspaceHash, requestedEnclaveId, wsEnclaveMeta)
			) {
				continue;
			}
			scopedWorkspaces.push(ws);
		}
		return scopedWorkspaces;
	}

	/**
	 * Compute `$0` local Model Efficacy report from `crew-hq.sqlite` (or JSON fallbacks),
	 * `sessions_cache`, `model-profiles.json`, live watched FlashMob boards, and scoped
	 * workspace `waveTelemetry`.
	 * Every outgoing report passes through `this.scrub()` for DLP safety.
	 */
	getModelEfficacyReport(options: CrewModelEfficacyRequest = {}): CrewModelEfficacyReport {
		this.requireCrew();
		const requestedEnclaveId = options.enclaveId?.trim() || null;
		const ledger = this.ensureAnalyticsInputsLoaded(requestedEnclaveId);

		const settings = this.readSettingsInternal();
		const workspaceScope =
			options.allWorkspaces === true
				? 'all'
				: (options.workspaceScope ?? settings.workspaceScope ?? 'current');
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);
		const compartmentWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			requestedEnclaveId,
			ledger
		);
		const defaultWsHash = compartmentWorkspaces[0]?.workspaceHash ?? null;
		const workspaceHash =
			workspaceScope === 'all' ? null : (options.workspaceHash ?? defaultWsHash);
		const horizon = options.horizon ?? 'all';
		const lens = options.lens ?? 'domain';
		const groupVersions = options.groupVersions ?? true;
		const configDir = this.resolveEffectiveConfigDir();

		const scopedWorkspaces = this.collectScopedWorkspacesForModelEfficacy(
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

		const fsStamp = `${this.computeModelEfficacyFsStamp(configDir)}::ws=${this.lastWorkspaceFsStamp}::wt=${waveTelemetry.length}::bd=${scopedBoardCount}`;
		const cacheKey = JSON.stringify({
			configDir,
			horizon,
			lens,
			groupVersions,
			workspaceScope,
			workspaceHash,
			requestedEnclaveId,
		});
		if (
			this.cachedModelEfficacy &&
			this.cachedModelEfficacy.key === cacheKey &&
			this.cachedModelEfficacy.fsStamp === fsStamp
		) {
			return this.cachedModelEfficacy.report;
		}

		const runsSnap = readCrewModelRuns(configDir);
		const rawSessionsSnap = readCrewRawSessions(configDir);
		const profilesSnap = readUserModelProfiles(configDir);

		// Enforce regulated enclave compartment wall AND workspace scoping on SQLite model_runs
		const activeWsHash16 = workspaceHash ? workspaceHash.trim().toLowerCase().slice(0, 16) : null;
		const scopedSqliteRuns = runsSnap.runs.filter((r) => {
			const runWs16 = r.workspaceHash ? r.workspaceHash.trim().toLowerCase().slice(0, 16) : '';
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
				return !runWs16 || runWs16 === activeWsHash16;
			}
			return true;
		});

		// Enforce the same compartment wall and workspace scoping on raw sessions_cache rows
		// so sessionFootprint totals never cross enclaves or workspaces.
		const scopedRawSessions = rawSessionsSnap.sessions.filter((s) => {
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
			nowMs: this.now(),
		});

		const mergedRuns =
			synthesizedLiveRuns.length > 0
				? [...scopedSqliteRuns, ...synthesizedLiveRuns]
				: scopedSqliteRuns;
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
			nowMs: this.now(),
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

		const scrubbed = this.scrub(report, false);
		this.cachedModelEfficacy = {
			key: cacheKey,
			fsStamp,
			report: scrubbed,
		};
		return scrubbed;
	}

	/**
	 * Atomically validate and persist a harness profile override to `$CREW_CONFIG_DIR/model-profiles.json`.
	 * Invalidates cached model efficacy state so subsequent reads immediately reflect the change.
	 */
	updateModelProfile(req: CrewModelProfilePatchRequest): CrewModelProfileMutationReceipt {
		this.requireCrew();
		const configDir = this.resolveEffectiveConfigDir();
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
		this.cachedModelEfficacy = null;
		this.scheduleDelta({ kind: 'snapshot' });
		return this.scrub(receipt, false);
	}

	/**
	 * Atomically remove a custom harness profile override from `$CREW_CONFIG_DIR/model-profiles.json`.
	 * Invalidates cached model efficacy state so subsequent reads immediately reflect the change.
	 */
	resetModelProfile(
		req: string | CrewModelProfileResetRequest,
		options?: { expectedUpdatedAt?: string | null }
	): CrewModelProfileMutationReceipt {
		this.requireCrew();
		const configDir = this.resolveEffectiveConfigDir();
		const modelKey = typeof req === 'string' ? req : req.modelKey;
		const expectedUpdatedAt =
			typeof req === 'string' ? options?.expectedUpdatedAt : req.expectedUpdatedAt;
		const receipt =
			expectedUpdatedAt !== undefined
				? resetUserModelProfile(configDir, modelKey, { expectedUpdatedAt })
				: resetUserModelProfile(configDir, modelKey);
		this.cachedModelEfficacy = null;
		this.scheduleDelta({ kind: 'snapshot' });
		return this.scrub(receipt, false);
	}

	// -----------------------------------------------------------------------
	// Phase 8 Workflow Reuse & Sanitized Executive Exports (CP-09-02)
	// -----------------------------------------------------------------------

	/**
	 * Generate a Shift Handoff / Crew Standup digest (`$0` deterministic default;
	 * optional fail-closed zero-tool AI polish via `requireDisabledTools: true`).
	 */
	async getStandupDigest(req: CrewStandupDigestRequest = {}): Promise<CrewStandupDigest> {
		this.requireCrew();
		const requestedEnclaveId = req.enclaveId?.trim() || null;
		const ledger = this.ensureAnalyticsInputsLoaded(requestedEnclaveId);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			requestedEnclaveId,
			ledger
		);
		const withheldHashes =
			requestedEnclaveId === null
				? this.collectWithheldRegulatedWorkspaceHashes(ledger)
				: undefined;
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);

		const settings = this.readSettingsInternal();
		const workspaceScope =
			req.allWorkspaces === true
				? 'all'
				: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
		const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
		const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);

		const tasks = this.listTasksForCompartment(
			{
				workspaceHash: workspaceHash ?? undefined,
				workspaceScope,
				limit: 50,
			},
			requestedEnclaveId,
			ledger
		);
		const pushbacks = this.scrub(
			this.collectPushbackItems(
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
		const rawAlerts = this.anomalyWatchdog.getAlerts({
			workspaceId: workspaceScope === 'all' ? undefined : (workspaceHash ?? undefined),
			includeAcknowledged: false,
		});
		const scopedAlerts = this.scrub(
			rawAlerts.filter((alert) => {
				if (requestedEnclaveId === null) {
					return (
						!alert.enclaveId &&
						this.isWorkspaceAllowedForCompartment(alert.workspaceId, null, wsEnclaveMeta)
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
			const g = this.getTaskGraphForCompartment(
				{ taskId: t.taskId, sanitized: req.sanitized === true },
				requestedEnclaveId,
				ledger
			);
			if (g) graphs.push(g);
		}
		const localRuns = this.cacheDb.isOpen()
			? this.cacheDb.listLocalPersonaRuns({
					limit: 500,
					enclaveId: requestedEnclaveId,
					excludeWorkspaceHashes: withheldHashes,
					activeLedgerSourceKey: this.getActiveLedgerSourceKey(),
				})
			: [];
		const scopedMaestroStats = this.cachedMaestroStats
			? {
					...this.cachedMaestroStats,
					attributedTurns: this.cachedMaestroStats.attributedTurns.filter((t) =>
						this.isWorkspaceAllowedForCompartment(
							t.workspaceHash,
							requestedEnclaveId,
							wsEnclaveMeta
						)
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
			nowMs: this.now(),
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
			aiPolishDeps: this.standupAiPolishDeps,
		});
	}

	/**
	 * Export a completed passing Crew DAG into a safe Draft Auto Run Playbook (Floor #9).
	 * Strictly Draft-only (`draftOnly: true, autoRunBlocked: true`), never auto-launches.
	 */
	async exportDagAsPlaybook(req: CrewPlaybookExportRequest): Promise<CrewPlaybookExportReceipt> {
		this.requireCrew();
		const ledger = this.ensureAnalyticsInputsLoaded(null);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			null,
			ledger
		);

		const tasks = this.listTasks({ workspaceScope: 'all', limit: 200 });
		const task = tasks.find((t) => t.taskId === req.taskId) ?? null;
		const graph = task
			? this.getTaskGraph({ taskId: task.taskId, sanitized: req.sanitized === true })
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

		const userDataDir = this.explicitUserDataDir ?? path.dirname(this.cacheDb.path);

		return await exportCrewDagAsPlaybookAsync({
			...req,
			task,
			graph,
			board: matchingBoard,
			boardWorkspaceHash: matchingBoardWorkspaceHash,
			userDataDir,
			nowMs: this.now(),
		});
	}

	/**
	 * Generate a strictly audited Executive Impact Review (`md` or `json`) across `1W | 1M | 1Q | 1Y`.
	 */
	exportExecutiveReview(req: CrewExecutiveReviewRequest = {}): CrewExecutiveReview {
		this.requireCrew();
		const requestedEnclaveId = req.enclaveId?.trim() || null;
		const ledger = this.ensureAnalyticsInputsLoaded(requestedEnclaveId);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			requestedEnclaveId,
			ledger
		);
		const withheldHashes =
			requestedEnclaveId === null
				? this.collectWithheldRegulatedWorkspaceHashes(ledger)
				: undefined;
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);

		const settings = this.readSettingsInternal();
		const workspaceScope =
			req.allWorkspaces === true
				? 'all'
				: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
		const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
		const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);
		const localRuns = this.cacheDb.isOpen()
			? this.cacheDb.listLocalPersonaRuns({
					limit: 500,
					enclaveId: requestedEnclaveId,
					excludeWorkspaceHashes: withheldHashes,
					activeLedgerSourceKey: this.getActiveLedgerSourceKey(),
				})
			: [];
		const scopedMaestroStats = this.cachedMaestroStats
			? {
					...this.cachedMaestroStats,
					attributedTurns: this.cachedMaestroStats.attributedTurns.filter((t) =>
						this.isWorkspaceAllowedForCompartment(
							t.workspaceHash,
							requestedEnclaveId,
							wsEnclaveMeta
						)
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
			nowMs: this.now(),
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

	/**
	 * Generate a Crew Yearbook Card (`md`, `svg`, or `json`) across `1W | 1M | 1Q | 1Y`.
	 * Defaults to `sanitized: true` with `REDACTION VERIFIED` watermark and strict
	 * `Watercooler · Non-VV` Blooper separation (`INV-CREW-FUN-01`).
	 */
	exportYearbook(req: CrewYearbookRequest = {}): CrewYearbookCard {
		this.requireCrew();
		const requestedEnclaveId = req.enclaveId?.trim() || null;
		const ledger = this.ensureAnalyticsInputsLoaded(requestedEnclaveId);
		const allowedWorkspaces = this.filterWorkspacesForCompartment(
			this.cachedWorkspaces,
			requestedEnclaveId,
			ledger
		);
		const withheldHashes =
			requestedEnclaveId === null
				? this.collectWithheldRegulatedWorkspaceHashes(ledger)
				: undefined;
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);

		const settings = this.readSettingsInternal();
		const workspaceScope =
			req.allWorkspaces === true
				? 'all'
				: (req.workspaceScope ?? settings.workspaceScope ?? 'current');
		const defaultWsHash = allowedWorkspaces[0]?.workspaceHash ?? null;
		const workspaceHash = workspaceScope === 'all' ? null : (req.workspaceHash ?? defaultWsHash);
		const localRuns = this.cacheDb.isOpen()
			? this.cacheDb.listLocalPersonaRuns({
					limit: 500,
					enclaveId: requestedEnclaveId,
					excludeWorkspaceHashes: withheldHashes,
					activeLedgerSourceKey: this.getActiveLedgerSourceKey(),
				})
			: [];
		const banterHistory = this.cacheDb.isOpen()
			? this.cacheDb.listBanterHistory(undefined, 100).filter((b) => {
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
							this.isWorkspaceAllowedForCompartment(banterWsHash, null, wsEnclaveMeta)
						);
					}
					return (
						banterWsHash !== null &&
						this.isWorkspaceAllowedForCompartment(banterWsHash, requestedEnclaveId, wsEnclaveMeta)
					);
				})
			: [];
		const includeBlooper =
			req.includeBlooper !== undefined ? req.includeBlooper : settings.defaultBanterLevel !== 'off';
		const scopedMaestroStats = this.cachedMaestroStats
			? {
					...this.cachedMaestroStats,
					attributedTurns: this.cachedMaestroStats.attributedTurns.filter((t) =>
						this.isWorkspaceAllowedForCompartment(
							t.workspaceHash,
							requestedEnclaveId,
							wsEnclaveMeta
						)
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
			nowMs: this.now(),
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

	// -----------------------------------------------------------------------
	// Phase 9: Tier-0 Community Persona Flavor Packs (Floor #8)
	// -----------------------------------------------------------------------

	private toPersonaPackSummary(
		source: CrewRegisteredPersonaPackSource,
		optInRow: { optedIn: boolean; updatedAtMs: number } | undefined
	): CrewPersonaPackSummary {
		const optedIn = optInRow?.optedIn === true;
		const active =
			source.trustStatus === 'invalid'
				? false
				: source.trustStatus === 'trusted'
					? source.pluginEnabled && optInRow?.optedIn !== false
					: optedIn;
		return {
			packId: source.pack.id,
			localId: source.pack.localId,
			pluginId: source.pack.pluginId,
			pluginName: source.pluginName,
			label: source.pack.label,
			...(source.pack.description ? { description: source.pack.description } : {}),
			trustStatus: source.trustStatus,
			provenanceBadge:
				source.trustStatus === 'trusted' ? 'Verified Plugin' : 'Community / Unverified',
			optedIn,
			active,
			personaCount: source.pack.personas.length,
			personas: source.pack.personas.map((persona) => {
				const allBanter = Object.values(persona.banter).flatMap((lines) => lines ?? []);
				return {
					id: persona.id,
					localId: persona.localId,
					displayName: persona.displayName,
					accentColor: persona.accentColor,
					badgeIcon: {
						path: persona.badgeIcon.path,
						viewBox: persona.badgeIcon.viewBox,
					},
					banterCount: allBanter.length,
					sampleBanter: allBanter.slice(0, 3),
				};
			}),
			updatedAtMs: optInRow?.updatedAtMs ?? null,
		};
	}

	/**
	 * List all installed Tier-0 `crewPersonaPacks` with Floor #8 trust provenance and
	 * persisted explicit opt-in state from `crew-cache.sqlite`.
	 */
	listPersonaPacks(): CrewPersonaPackSummary[] {
		this.requireCrew();
		this.ensureCacheOpen();
		const optInMap = new Map(this.cacheDb.listPersonaPackOptIns().map((row) => [row.packId, row]));
		const summaries = this.getRegisteredPersonaPacks()
			.filter((source) => source.trustStatus !== 'invalid')
			.map((source) => this.toPersonaPackSummary(source, optInMap.get(source.pack.id)));
		return this.scrub(summaries, false);
	}

	/**
	 * Explicitly opt in or opt out a Tier-0 `crewPersonaPacks` pack in `crew-cache.sqlite` (Floor #8).
	 */
	setPersonaPackOptIn(
		req: CrewPersonaPackToggleRequest,
		optedIn: boolean,
		updatedBy = 'human-desktop'
	): CrewPersonaPackSummary {
		this.requireCrew();
		this.ensureCacheOpen();
		const packId = typeof req?.packId === 'string' ? req.packId.trim() : '';
		if (!packId) {
			throw new Error('packId is required');
		}
		const source = this.getRegisteredPersonaPacks().find((entry) => entry.pack.id === packId);
		if (!source) {
			throw new Error(`Crew persona pack not found: ${packId}`);
		}
		if (source.trustStatus === 'invalid') {
			throw new Error(
				`Crew persona pack "${packId}" has an invalid signature and cannot be enabled`
			);
		}
		const row = this.cacheDb.setPersonaPackOptIn({
			packId: source.pack.id,
			pluginId: source.pack.pluginId,
			optedIn,
			updatedAtMs: this.now(),
			updatedBy,
		});
		this.scheduleDelta({ kind: 'roster_updated' });
		return this.scrub(this.toPersonaPackSummary(source, row), false);
	}

	// -----------------------------------------------------------------------
	// Phase 9: Cross-Machine Read-Only Federation Crew Mirror (Floor #7)
	// -----------------------------------------------------------------------

	/** List configured/connected remote hosted peers (memory-only, read-only). */
	listFederationPeers(): CrewFederationPeerSummary[] {
		this.requireCrew();
		return this.federationMirror.listPeers();
	}

	/**
	 * Fetch or return the memory-only read-only Crew snapshot for one hosted remote peer.
	 * NEVER persists to `crew-cache.sqlite` and performs zero remote write RPCs (Floor #7).
	 */
	async getFederationPeerSnapshot(
		req: CrewFederationSnapshotRequest
	): Promise<CrewFederationPeerSnapshot | null> {
		this.requireCrew();
		const peerId = typeof req?.peerId === 'string' ? req.peerId.trim() : '';
		if (!peerId) {
			throw new Error('peerId is required');
		}
		const cached = this.federationMirror.getPeerSnapshot(peerId);
		if (cached && !cached.stale && !cached.offline) {
			return cached;
		}
		// Refresh on-demand via pollAllPeers if this peer is connected
		await this.federationMirror.pollAllPeers();
		return this.federationMirror.getPeerSnapshot(peerId);
	}

	/** Direct access to the memory-only `FederationCrewMirror` instance (for tests/diagnostics). */
	getFederationMirror(): FederationCrewMirror {
		return this.federationMirror;
	}

	/**
	 * Build a bounded (`<= 256 KB`), DLP-scrubbed, commercial-only Crew mirror snapshot
	 * for egress over Maestro's authenticated SSH-forwarded WS host (`CrewMirrorProvider`).
	 */
	buildLocalMirrorEgressSnapshot(
		options: {
			maxTasks?: number;
			includeRoster?: boolean;
		} = {}
	): Record<string, unknown> {
		this.requireCrew();
		const ledger = this.getLedgerForCompartment(null);
		const wsEnclaveMeta = this.buildWorkspaceEnclaveMetaMap(ledger);
		const tasks = this.listTasks({ limit: options.maxTasks ?? 16, workspaceScope: 'all' }).filter(
			(task) => this.isWorkspaceAllowedForCompartment(task.workspaceHash, null, wsEnclaveMeta)
		);
		const roster =
			options.includeRoster === false
				? []
				: this.buildMergedRoster({ workspaceScope: 'all' }, { skipSync: this.readOnly });
		const meter = this.getMeter({ includeAcknowledged: false, workspaceScope: 'all' });
		const commercialAlerts = meter.alerts.filter(
			(alert) =>
				!alert.enclaveId &&
				this.isWorkspaceAllowedForCompartment(alert.workspaceId, null, wsEnclaveMeta)
		);
		const graphsByTaskId: Record<string, CrewGraphModel> = {};
		for (const task of tasks.slice(0, 8)) {
			const graph = this.getTaskGraph({ taskId: task.taskId, sanitized: true });
			if (graph) {
				graphsByTaskId[task.taskId] = graph;
			}
		}
		return buildLocalCrewMirrorEgressPayload({
			tasks,
			roster,
			alerts: commercialAlerts,
			graphsByTaskId,
			maxTasks: options.maxTasks,
			includeRoster: options.includeRoster,
			nowMs: this.now(),
		});
	}
}

/**
 * Convenience helper to compute the canonical workspace hash for a local path without Electron.
 */
export function resolveCrewWorkspaceHash(workspaceRoot: string): string {
	return hashWorkspacePath(path.resolve(workspaceRoot));
}

// ---------------------------------------------------------------------------
// Process-Wide Electron-Free Singleton Accessors
// ---------------------------------------------------------------------------

let activeCrewService: CrewService | null = null;
const crewServiceChangeListeners = new Set<(service: CrewService | null) => void>();

function notifyCrewServiceChanged(service: CrewService | null): void {
	for (const listener of crewServiceChangeListeners) {
		try {
			listener(service);
		} catch {
			// Isolate listener faults
		}
	}
}

/** Subscribe to process-wide `CrewService` singleton init/replace/reset transitions. */
export function onCrewServiceChanged(listener: (service: CrewService | null) => void): () => void {
	crewServiceChangeListeners.add(listener);
	return () => {
		crewServiceChangeListeners.delete(listener);
	};
}

/** Initialize (or replace) the single process-wide `CrewService` instance. */
export function initCrewService(options: CrewServiceOptions): CrewService {
	if (activeCrewService) {
		activeCrewService.stopAll();
	}
	activeCrewService = new CrewService(options);
	notifyCrewServiceChanged(activeCrewService);
	return activeCrewService;
}

/** Return the active `CrewService` singleton, or `null` if not yet initialized. */
export function getCrewService(): CrewService | null {
	return activeCrewService;
}

/** Override the active `CrewService` singleton (useful in bootstrap and tests). */
export function setCrewService(service: CrewService | null): void {
	activeCrewService = service;
	notifyCrewServiceChanged(activeCrewService);
}

/** Synchronously stop and clear the singleton (for tests and shutdown). */
export function resetCrewServiceForTests(): void {
	if (activeCrewService) {
		activeCrewService.stopAll();
		activeCrewService = null;
		notifyCrewServiceChanged(null);
	}
}
