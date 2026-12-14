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

import * as os from 'os';
import * as path from 'path';
import { IPC_THROTTLE_MS, MAX_IPC_PAYLOAD_BYTES } from '../../shared/crew/constants';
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
import type {
	CrewBanterEvent,
	CrewBanterLevel,
	CrewChaosDrillReport,
	CrewChemistryReport,
	CrewContributionHighlight,
	CrewContributionHorizon,
	CrewDiffAttributionMap,
	CrewDossier,
	CrewExecutiveReview,
	CrewFederationPeerSnapshot,
	CrewFederationPeerSummary,
	CrewFlashMobRuntimeConfig,
	CrewFlashMobRuntimeConfigPatch,
	CrewGraphModel,
	CrewLocalInferenceProbeResult,
	CrewMeterSnapshot,
	CrewModelEfficacyReport,
	CrewModelProfileMutationReceipt,
	CrewModelProfilePatchRequest,
	CrewModelProfileResetRequest,
	CrewPersonaPackSummary,
	CrewPersonaProfile,
	CrewPlaybookExportReceipt,
	CrewPlaybookExportRequest,
	CrewPostureConfig,
	CrewPushbackItem,
	CrewPushbackReceipt,
	CrewPushbackResolveRequest,
	CrewQuadrantReport,
	CrewRosterAction,
	CrewSafeRepoPathCheckResult,
	CrewSettings,
	CrewSetupInstallOptions,
	CrewSetupInstallPlan,
	CrewSetupProgressEvent,
	CrewSetupReadiness,
	CrewSetupValidationReceipt,
	CrewSquadDraft,
	CrewStandupDigest,
	CrewStateDelta,
	CrewStatusSummary,
	CrewTaskSession,
	CrewTrophyCase,
	CrewWindowMode,
	CrewYearbookCard,
} from '../../shared/crew/types';
import { isEncoreFeatureEnabled, requireEncoreFeature } from '../../shared/encoreFeatureDefaults';
import { serializedJsonByteLength } from '../../shared/jsonUtils';
import type { NotificationHistoryRecord } from '../../shared/notificationHistory';
import { isCompartmentAllowed } from './analytics-engine';
import {
	CrewAnomalyWatchdog,
	type WatchdogBaselineSample,
	type WatchdogEvaluateTurnInput,
	type WatchdogEvaluationResult,
} from './anomaly-watchdog';
import { CrewBanterEngine, type ZeroToolSynthesizer } from './banter-engine';
import { runCrewChaosDrill } from './chaos-drill';
import { CrewCacheDB } from './crew-cache-db';
import {
	CREW_PENDING_AUDIT_FILENAME,
	CREW_UNRESOLVED_TIMEOUTS_FILENAME,
	CrewCliBridge,
	type CrewCliExecRunner,
	type CrewCliTimeoutReconcileResult,
} from './crew-cli-bridge';
import {
	createEmptyCrewLedgerSnapshot,
	resolveCrewConfigDir,
	type CrewLedgerSnapshot,
} from './crew-ledger-types';
import {
	BoundedDedupSet,
	buildWorkspaceEnclaveMetaMap,
	computeWorkspaceFsStamp,
	DEFAULT_MAX_NOTIFIED_ENTITIES,
	type WorkspaceEnclaveMeta,
} from './crew-service-helpers';
import { CrewSetupService, type CrewCommandRunner } from './crew-setup-service';
import { resolveSafeRepoFilePath } from './diff-attribution';
import { redactCrewPayload } from './dlp-redactor';
import { FederationCrewMirror, type FederationPeerClientSource } from './federation-crew-mirror';
import { scanWorkspaceFlashMobs } from './ingestors/board-parser';
import type {
	CrewPluginPersonaPackEntry,
	CrewRasterArtworkEncoder,
} from './ingestors/crew-registry-reader';
import {
	readFlashMobRuntimeConfig,
	writeFlashMobRuntimeConfig,
} from './ingestors/flashmob-config-store';
import {
	hashWorkspacePath,
	MaestroSessionTap,
	safeWorkspaceLabel,
	type MaestroTapCallbacks,
	type TierCStatsSnapshot,
} from './ingestors/maestro-session-tap';
import { readWorkspaceSidecars } from './ingestors/sidecar-reader';
import { readWorkspaceWaveTelemetry } from './ingestors/wave-telemetry-reader';
import { CrewWorkspaceWatcher, type WatchedWorkspaceTarget } from './ingestors/workspace-watcher';
import {
	CrewRosterService,
	extractReadOnlyPostureBadges,
	type AddKudosOptions,
} from './roster-service';
import {
	exportDagAsPlaybookOp,
	exportDossierOp,
	exportExecutiveReviewOp,
	exportYearbookOp,
	getChemistryMatrixOp,
	getDiffAttributionOp,
	getDossierOp,
	getEfficiencyQuadrantOp,
	getHighlightsOp,
	getModelEfficacyReportOp,
	getStandupDigestOp,
	getTrophyCaseOp,
	pinHighlightOp,
	refreshHighlightOp,
	resetModelProfileOp,
	updateModelProfileOp,
} from './service/crew-analytics-exports-ops';
import {
	acknowledgeWatchdogAlertOp,
	collectPushbackItemsOp,
	draftSquadOp,
	evaluateWatchdogTurnOp,
	getMeterOp,
	getPostureOp,
	listPushbacksOp,
	mirrorWatchdogNotificationOp,
	probeAuthoritativePushbackTimeoutStatusOp,
	reconcilePushbackTimeoutOp,
	resolvePushbackOp,
	setPostureOp,
} from './service/crew-control-ops';
import {
	buildLocalMirrorEgressSnapshotOp,
	getFederationPeerSnapshotOp,
	listFederationPeersOp,
} from './service/crew-federation-ops';
import type {
	CachedModelEfficacyState,
	CrewRegisteredPersonaPackSource,
	CrewScrubOptions,
	CrewServiceContext,
	WorkspaceRuntimeData,
} from './service/crew-service-context';
import {
	applyCrewSettingsPatch,
	readCrewSettings,
	type CrewSettingsStore,
} from './service/crew-settings-ops';
import {
	addPersonaKudosOp,
	applyRosterActionOp,
	benchPersonaOp,
	buildMergedRosterOp,
	getBanterHistoryOp,
	hirePersonaOp,
	listPersonaPacksOp,
	loadKnownPersonaDescriptorsOp,
	probeLocalInferenceOp,
	setPersonaAlterEgoOp,
	setPersonaBanterLevelOp,
	setPersonaNicknameOp,
	setPersonaPackOptInOp,
	triggerBanterOp,
} from './service/crew-social-ops';
import {
	exportDiagramOp,
	getActiveLedgerSourceKeyOp,
	getTaskGraphForCompartmentOp,
	getUnifiedTelemetryOp,
	listTasksForCompartmentOp,
	syncLocalRunLedgerOp,
} from './service/crew-telemetry-sync-ops';
import { CrewSpotlightEngine } from './spotlight-engine';
import { SquadDraftService } from './squad-draft-service';
import type { StandupAiPolishDeps } from './standup-service';

export type { CrewRegisteredPersonaPackSource } from './service/crew-service-context';
export { DEFAULT_CREW_SETTINGS, type CrewSettingsStore } from './service/crew-settings-ops';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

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
	/** @deprecated Retained for call-site compatibility; no-op since Crew Desktop ledger watching is disabled. */
	watchLedgerWal?: boolean;
	/**
	 * Optional pure in-memory `CrewLedgerSnapshot` override (or compartment resolver) for tests.
	 * Maestro never opens or reads any Crew Desktop ledger database on disk.
	 */
	ledgerSnapshotOverride?:
		| CrewLedgerSnapshot
		| ((enclaveId: string | null, configDir: string) => CrewLedgerSnapshot)
		| null;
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

// ---------------------------------------------------------------------------
// CrewService
// ---------------------------------------------------------------------------

export class CrewService {
	private readonly settingsStore: CrewSettingsStore;
	private readonly cacheDb: CrewCacheDB;
	private readonly ledgerSnapshotOverride?: CrewServiceOptions['ledgerSnapshotOverride'];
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
	private readonly ctx: CrewServiceContext;

	private readonly getActiveWorkspaces: () => readonly WatchedWorkspaceTarget[];
	private readonly getDetectedProviders?: () => readonly string[];
	private readonly getPluginPersonaPacks: () => readonly CrewPluginPersonaPackEntry[];
	private readonly getRegisteredPersonaPacks: () => readonly CrewRegisteredPersonaPackSource[];
	private readonly pushNotification?: (record: NotificationHistoryRecord) => void;
	private readonly notifiedEntities = new BoundedDedupSet(DEFAULT_MAX_NOTIFIED_ENTITIES);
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
	private cachedModelEfficacy: CachedModelEfficacyState | null = null;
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
		this.watchLedgerWal = options.watchLedgerWal ?? false;
		this.ledgerSnapshotOverride = options.ledgerSnapshotOverride;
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
		this.anomalyWatchdog = new CrewAnomalyWatchdog({
			cacheDb: this.cacheDb,
			now: this.now,
			onAlert: (alert) => {
				if (this.disposed) return;
				if (!isEncoreFeatureEnabled(this.settingsStore, 'crew')) return;
				try {
					mirrorWatchdogNotificationOp(this.ctx, alert);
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

		this.ctx = this.buildServiceContext();
		this.cliBridge = this.createCliBridge(configDir);
	}

	private buildServiceContext(): CrewServiceContext {
		return {
			cacheDb: this.cacheDb,
			sessionTap: this.sessionTap,
			rosterService: this.rosterService,
			banterEngine: this.banterEngine,
			spotlightEngine: this.spotlightEngine,
			anomalyWatchdog: this.anomalyWatchdog,
			squadDraftService: this.squadDraftService,
			federationMirror: this.federationMirror,
			getCliBridge: () => this.cliBridge,
			cliBridgeExecRunner: this.cliBridgeExecRunner,
			crewBinaryPath: this.crewBinaryPath,
			homeDir: this.homeDir,
			explicitUserDataDir: this.explicitUserDataDir,
			encodeRasterArtwork: this.encodeRasterArtwork,
			standupAiPolishDeps: this.standupAiPolishDeps,
			readOnly: this.readOnly,
			pushNotification: this.pushNotification,
			notifiedEntities: this.notifiedEntities,
			getPluginPersonaPacks: this.getPluginPersonaPacks,
			getRegisteredPersonaPacks: this.getRegisteredPersonaPacks,
			now: this.now,

			getEffectiveConfigDirOverride: () => this.effectiveConfigDirOverride,
			getEffectiveReposDirOverride: () => this.effectiveReposDirOverride,
			resolveEffectiveConfigDir: () => this.resolveEffectiveConfigDir(),
			getRevision: () => this.revision,
			getCachedWorkspaces: () => this.cachedWorkspaces,
			getLastWorkspaceFsStamp: () => this.lastWorkspaceFsStamp,
			getLastWorkspaceTargetsKey: () => this.lastWorkspaceTargetsKey,
			getCachedLedger: () => this.cachedLedger,
			setCachedLedger: (ledger) => {
				this.cachedLedger = ledger;
			},
			getCachedMaestroStats: () => this.cachedMaestroStats,
			setCachedMaestroStats: (stats) => {
				this.cachedMaestroStats = stats;
			},
			getLastLocalRunSyncFingerprint: () => this.lastLocalRunSyncFingerprint,
			setLastLocalRunSyncFingerprint: (fp) => {
				this.lastLocalRunSyncFingerprint = fp;
			},
			getCachedModelEfficacy: () => this.cachedModelEfficacy,
			setCachedModelEfficacy: (state) => {
				this.cachedModelEfficacy = state;
			},

			requireCrew: () => this.requireCrew(),
			ensureCacheOpen: () => this.ensureCacheOpen(),
			readSettingsInternal: () => this.readSettingsInternal(),
			scrub: <T>(
				payload: T,
				sanitized?: boolean,
				workspaceHashSeed?: string,
				options?: CrewScrubOptions
			) => this.scrub(payload, sanitized, workspaceHashSeed, options),
			scheduleDelta: (partial) => this.scheduleDelta(partial),
			readLedgerSnapshot: (enclaveId) => this.readLedgerSnapshot(enclaveId),
			getLedgerForCompartment: (requestedEnclaveId) =>
				this.getLedgerForCompartment(requestedEnclaveId),
			collectWithheldRegulatedWorkspaceHashes: (ledger) =>
				this.collectWithheldRegulatedWorkspaceHashes(ledger),
			isWorkspaceAllowedForCompartment: (workspaceHash, requestedEnclaveId, wsEnclaveMeta) =>
				this.isWorkspaceAllowedForCompartment(workspaceHash, requestedEnclaveId, wsEnclaveMeta),
			filterWorkspacesForCompartment: (workspaces, requestedEnclaveId, ledger) =>
				this.filterWorkspacesForCompartment(workspaces, requestedEnclaveId, ledger),
			buildWorkspaceEnclaveMetaMap: (ledger) => this.buildWorkspaceEnclaveMetaMap(ledger),
			collectWorkspaceRuntimeData: () => this.collectWorkspaceRuntimeData(),
			ensureFreshWorkspaceData: (force) => this.ensureFreshWorkspaceData(force),
			ensureAnalyticsInputsLoaded: (enclaveId) => this.ensureAnalyticsInputsLoaded(enclaveId),

			getActiveLedgerSourceKey: () => getActiveLedgerSourceKeyOp(this.ctx),
			syncLocalRunLedger: (force, requestedEnclaveId) =>
				syncLocalRunLedgerOp(this.ctx, force, requestedEnclaveId),
			getUnifiedTelemetry: (filter) => getUnifiedTelemetryOp(this.ctx, filter),
			loadKnownPersonaDescriptors: () => loadKnownPersonaDescriptorsOp(this.ctx),
			buildMergedRoster: (filter, options) => buildMergedRosterOp(this.ctx, filter, options),
			listTasks: (filter) => this.listTasks(filter),
			listTasksForCompartment: (filter, requestedEnclaveId, ledger) =>
				listTasksForCompartmentOp(this.ctx, filter, requestedEnclaveId, ledger),
			getTaskGraph: (req) => this.getTaskGraph(req),
			getTaskGraphForCompartment: (req, requestedEnclaveId, ledger) =>
				getTaskGraphForCompartmentOp(this.ctx, req, requestedEnclaveId, ledger),
			collectPushbackItems: (req, requestedEnclaveId, ledgerOverride) =>
				collectPushbackItemsOp(this.ctx, req, requestedEnclaveId, ledgerOverride),
			getPosture: (req) => this.getPosture(req),
			getMeter: (req) => this.getMeter(req),
			pinHighlight: (personaId, horizon, candidateId, opts) =>
				this.pinHighlight(personaId, horizon, candidateId, opts),
		};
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
						syncLocalRunLedgerOp(this.ctx, true);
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

	private createCliBridge(configDir: string | undefined): CrewCliBridge {
		return new CrewCliBridge({
			cacheDb: this.cacheDb,
			configDir,
			crewBinaryPath: this.crewBinaryPath,
			pendingAuditRecoveryPath: this.resolvePendingAuditRecoveryPath(),
			unresolvedTimeoutsPath: this.resolveUnresolvedTimeoutsPath(),
			execRunner: this.cliBridgeExecRunner,
			resolvePushbackMatches: (pushbackId, workspaceHash) => {
				const all = collectPushbackItemsOp(this.ctx, {
					includeResolved: true,
					workspaceScope: 'all',
				});
				const matches = all.filter((p) => p.pushbackId === pushbackId);
				if (workspaceHash) {
					return matches.filter((p) => p.workspaceHash === workspaceHash);
				}
				return matches;
			},
			reconcileTimeoutStatus: (pushbackId, timedOutAtMs, workspaceId) =>
				probeAuthoritativePushbackTimeoutStatusOp(
					this.ctx,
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
	// Encore Live Gate, Compartment Helpers & Lifecycle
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

	private resolveEffectiveConfigDir(): string {
		return resolveCrewConfigDir(this.effectiveConfigDirOverride);
	}

	private readLedgerSnapshot(enclaveId: string | null): CrewLedgerSnapshot {
		if (typeof this.ledgerSnapshotOverride === 'function') {
			const configDir = resolveCrewConfigDir(this.effectiveConfigDirOverride ?? undefined);
			return this.ledgerSnapshotOverride(enclaveId, configDir);
		}
		if (this.ledgerSnapshotOverride) {
			return this.ledgerSnapshotOverride;
		}
		return createEmptyCrewLedgerSnapshot(enclaveId, this.now());
	}

	/**
	 * Load the ledger snapshot for a specific compartment without letting an enclave-scoped read
	 * overwrite the shared commercial `this.cachedLedger` snapshot.
	 */
	private getLedgerForCompartment(requestedEnclaveId: string | null = null): CrewLedgerSnapshot {
		const normalized = requestedEnclaveId?.trim() || null;
		if (normalized === null) {
			if (!this.cachedLedger || this.cachedLedger.activeEnclaveId !== null) {
				this.cachedLedger = this.readLedgerSnapshot(null);
			}
			return this.cachedLedger;
		}
		return this.readLedgerSnapshot(normalized);
	}

	private buildWorkspaceEnclaveMetaMap(
		ledger: CrewLedgerSnapshot | null = this.cachedLedger
	): Map<string, WorkspaceEnclaveMeta> {
		return buildWorkspaceEnclaveMetaMap(ledger);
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
		wsEnclaveMeta: Map<string, WorkspaceEnclaveMeta>
	): WorkspaceEnclaveMeta {
		const clean = workspaceHash.trim();
		const lower = clean.toLowerCase();
		const shortKey = lower.slice(0, 16);
		let commercialFallback: WorkspaceEnclaveMeta | null = null;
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
		wsEnclaveMeta: Map<string, WorkspaceEnclaveMeta>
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
			ledgerOpen: false,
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
	// Internal DLP Scrubbing, Settings & Workspace Runtime Discovery
	// -----------------------------------------------------------------------

	private scrub<T>(
		payload: T,
		sanitized = false,
		workspaceHashSeed?: string,
		options: CrewScrubOptions = {}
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
		return readCrewSettings(this.settingsStore);
	}

	private collectWorkspaceRuntimeData(): WorkspaceRuntimeData[] {
		const targets = this.getActiveWorkspaces();
		const targetsKey = targets.map((t) => `${t.workspaceId}:${t.workspaceRoot}`).join('|');
		if (this.started && targetsKey !== this.lastWorkspaceTargetsKey) {
			this.watcher.setWorkspaces(targets);
		}
		const fsStamp = computeWorkspaceFsStamp(targets);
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
		const fsStamp = computeWorkspaceFsStamp(targets);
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

	// -----------------------------------------------------------------------
	// Public Service API (All Encore-Gated & DLP-Scrubbed)
	// -----------------------------------------------------------------------

	async getStatus(req: CrewStatusRequest = {}): Promise<CrewStatusSummary> {
		this.requireCrew();
		this.ensureCacheOpen();
		const unified = getUnifiedTelemetryOp(this.ctx, req);
		const roster = buildMergedRosterOp(this.ctx, {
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
		return this.scrub(buildMergedRosterOp(this.ctx, filter), false);
	}

	listRoster(filter: CrewRosterFilter = {}): CrewPersonaProfile[] {
		return this.getRoster(filter);
	}

	async getDossier(req: CrewDossierRequest): Promise<CrewDossier> {
		return getDossierOp(this.ctx, req);
	}

	/**
	 * Export a persona dossier as Markdown or JSON.
	 * Enforces `INV-CREW-FUN-01`: omits `socialStats` by default; includes banter/kudos ONLY
	 * when `includeBanter: true` under a clearly labeled Non-Audited section.
	 */
	async exportDossier(req: CrewDossierExportRequest): Promise<CrewDossierExportResult> {
		return exportDossierOp(this.ctx, req);
	}

	async getHighlights(
		req: CrewHighlightsRequest
	): Promise<Record<CrewContributionHorizon, CrewContributionHighlight>> {
		return getHighlightsOp(this.ctx, req);
	}

	async refreshHighlight(req: CrewRefreshHighlightRequest): Promise<CrewContributionHighlight> {
		return refreshHighlightOp(this.ctx, req);
	}

	pinHighlight(
		personaId: string,
		horizon: CrewContributionHorizon,
		candidateId: string | null,
		opts: { windowMode?: CrewWindowMode; workspaceScopeKey?: string } = {}
	): void {
		pinHighlightOp(this.ctx, personaId, horizon, candidateId, opts);
	}

	listTasks(filter: CrewTasksFilter = {}): CrewTaskSession[] {
		this.requireCrew();
		this.ensureCacheOpen();
		this.ensureFreshWorkspaceData();
		const ledger = this.getLedgerForCompartment(null);
		return listTasksForCompartmentOp(this.ctx, filter, null, ledger);
	}

	getTaskGraph(req: CrewTaskGraphRequest): CrewGraphModel | null {
		this.requireCrew();
		this.ensureCacheOpen();
		this.ensureFreshWorkspaceData();
		const ledger = this.getLedgerForCompartment(null);
		return getTaskGraphForCompartmentOp(this.ctx, req, null, ledger);
	}

	getDiagram(req: CrewTaskGraphRequest): CrewGraphModel | null {
		return this.getTaskGraph(req);
	}

	exportDiagram(req: CrewDiagramExportRequest): CrewDiagramExportResult {
		return exportDiagramOp(this.ctx, req);
	}

	// -----------------------------------------------------------------------
	// Roster Management, Kudos & Playful Banter Verbs (INV-CREW-FUN-01)
	// -----------------------------------------------------------------------

	hire(personaId: string, workspaceId?: string): CrewPersonaProfile {
		return hirePersonaOp(this.ctx, personaId, workspaceId);
	}

	bench(personaId: string, workspaceId?: string): CrewPersonaProfile {
		return benchPersonaOp(this.ctx, personaId, workspaceId);
	}

	setAlterEgo(personaId: string, variant: string, workspaceId?: string): CrewPersonaProfile {
		return setPersonaAlterEgoOp(this.ctx, personaId, variant, workspaceId);
	}

	setNickname(
		personaId: string,
		nickname: string | null,
		workspaceId?: string
	): CrewPersonaProfile {
		return setPersonaNicknameOp(this.ctx, personaId, nickname, workspaceId);
	}

	setBanterLevel(
		personaId: string,
		level: CrewBanterLevel,
		workspaceId?: string
	): CrewPersonaProfile {
		return setPersonaBanterLevelOp(this.ctx, personaId, level, workspaceId);
	}

	async addKudos(
		personaId: string,
		note: string,
		options: AddKudosOptions = {}
	): Promise<CrewPersonaProfile> {
		return addPersonaKudosOp(this.ctx, personaId, note, options);
	}

	async applyRosterAction(action: CrewRosterAction): Promise<CrewPersonaProfile> {
		return applyRosterActionOp(this.ctx, action);
	}

	async triggerBanter(req: CrewBanterRequest): Promise<CrewBanterEvent> {
		return triggerBanterOp(this.ctx, req);
	}

	getBanterHistory(filter: CrewBanterHistoryFilter = {}): CrewBanterEvent[] {
		return getBanterHistoryOp(this.ctx, filter);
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
		const { next, validatedConfigDirOverride, validatedReposDirOverride } = applyCrewSettingsPatch(
			this.settingsStore,
			patch,
			{ caller: options.caller ?? 'desktop', homeDir: this.homeDir }
		);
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
		return probeLocalInferenceOp(this.ctx, req);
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
		this.cachedLedger = this.readLedgerSnapshot(null);
		this.collectWorkspaceRuntimeData();
		const persistedAttributions = this.cacheDb.listSessionAttributions({ limit: 500 });
		this.cachedMaestroStats = this.sessionTap.readStatsTelemetrySnapshot({
			explicitAttributions: persistedAttributions,
		});
		syncLocalRunLedgerOp(this.ctx, true);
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

	draftSquad(req: CrewDraftSquadRequest = {}): CrewSquadDraft {
		return draftSquadOp(this.ctx, req);
	}

	listPushbacks(req: CrewPushbackListRequest = {}): CrewPushbackItem[] {
		return listPushbacksOp(this.ctx, req);
	}

	async resolvePushback(
		req: CrewPushbackResolveRequest,
		actor = 'human-desktop'
	): Promise<CrewPushbackReceipt> {
		return resolvePushbackOp(this.ctx, req, actor);
	}

	async reconcilePushbackTimeout(
		pushbackId: string,
		workspaceHash?: string | null
	): Promise<CrewCliTimeoutReconcileResult> {
		return reconcilePushbackTimeoutOp(this.ctx, pushbackId, workspaceHash);
	}

	getPosture(req: CrewPostureGetRequest = {}): CrewPostureConfig {
		return getPostureOp(this.ctx, req);
	}

	async setPosture(
		req: CrewPostureSetRequest,
		actor = 'human-desktop'
	): Promise<CrewPostureConfig> {
		return setPostureOp(this.ctx, req, actor);
	}

	getMeter(req: CrewMeterRequest = {}): CrewMeterSnapshot {
		return getMeterOp(this.ctx, req);
	}

	evaluateWatchdogTurn(
		input: Omit<WatchdogEvaluateTurnInput, 'baselineSamples'> & {
			baselineSamples?: readonly WatchdogBaselineSample[];
		}
	): WatchdogEvaluationResult {
		return evaluateWatchdogTurnOp(this.ctx, input);
	}

	acknowledgeWatchdogAlert(req: CrewWatchdogAckRequest): CrewWatchdogAckResult {
		return acknowledgeWatchdogAlertOp(this.ctx, req);
	}

	// -----------------------------------------------------------------------
	// Phase 7-8 Local Analytics, Diff Attribution, Model Efficacy & Exports
	// -----------------------------------------------------------------------

	async getDiffAttribution(req: CrewDiffAttributionRequest = {}): Promise<CrewDiffAttributionMap> {
		return getDiffAttributionOp(this.ctx, req);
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

	getEfficiencyQuadrant(req: CrewAnalyticsRequest = {}): CrewQuadrantReport {
		return getEfficiencyQuadrantOp(this.ctx, req);
	}

	getChemistryMatrix(req: CrewAnalyticsRequest = {}): CrewChemistryReport {
		return getChemistryMatrixOp(this.ctx, req);
	}

	getTrophyCase(req: CrewTrophiesRequest): CrewTrophyCase {
		return getTrophyCaseOp(this.ctx, req);
	}

	getModelEfficacyReport(options: CrewModelEfficacyRequest = {}): CrewModelEfficacyReport {
		return getModelEfficacyReportOp(this.ctx, options);
	}

	updateModelProfile(req: CrewModelProfilePatchRequest): CrewModelProfileMutationReceipt {
		return updateModelProfileOp(this.ctx, req);
	}

	resetModelProfile(
		req: string | CrewModelProfileResetRequest,
		options?: { expectedUpdatedAt?: string | null }
	): CrewModelProfileMutationReceipt {
		return resetModelProfileOp(this.ctx, req, options);
	}

	async getStandupDigest(req: CrewStandupDigestRequest = {}): Promise<CrewStandupDigest> {
		return getStandupDigestOp(this.ctx, req);
	}

	async exportDagAsPlaybook(req: CrewPlaybookExportRequest): Promise<CrewPlaybookExportReceipt> {
		return exportDagAsPlaybookOp(this.ctx, req);
	}

	exportExecutiveReview(req: CrewExecutiveReviewRequest = {}): CrewExecutiveReview {
		return exportExecutiveReviewOp(this.ctx, req);
	}

	exportYearbook(req: CrewYearbookRequest = {}): CrewYearbookCard {
		return exportYearbookOp(this.ctx, req);
	}

	// -----------------------------------------------------------------------
	// Phase 9: Tier-0 Community Persona Packs & Federation Mirror (Floors #7-#8)
	// -----------------------------------------------------------------------

	listPersonaPacks(): CrewPersonaPackSummary[] {
		return listPersonaPacksOp(this.ctx);
	}

	setPersonaPackOptIn(
		req: CrewPersonaPackToggleRequest,
		optedIn: boolean,
		updatedBy = 'human-desktop'
	): CrewPersonaPackSummary {
		return setPersonaPackOptInOp(this.ctx, req, optedIn, updatedBy);
	}

	listFederationPeers(): CrewFederationPeerSummary[] {
		return listFederationPeersOp(this.ctx);
	}

	async getFederationPeerSnapshot(
		req: CrewFederationSnapshotRequest
	): Promise<CrewFederationPeerSnapshot | null> {
		return getFederationPeerSnapshotOp(this.ctx, req);
	}

	/** Direct access to the memory-only `FederationCrewMirror` instance (for tests/diagnostics). */
	getFederationMirror(): FederationCrewMirror {
		return this.federationMirror;
	}

	buildLocalMirrorEgressSnapshot(
		options: {
			maxTasks?: number;
			includeRoster?: boolean;
		} = {}
	): Record<string, unknown> {
		return buildLocalMirrorEgressSnapshotOp(this.ctx, options);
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
