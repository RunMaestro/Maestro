/**
 * Narrow internal context shared between `CrewService` and its modularized operation
 * handlers under `src/main/crew/service/`.
 *
 * 100% Electron-free. Keeps cross-domain dependencies acyclic while preserving exact
 * `CrewService` state and Encore/DLP invariants.
 */

import type { CrewPersonaHandleDescriptor } from '../../../shared/crew/handleResolver';
import type {
	CrewMeterRequest,
	CrewPostureGetRequest,
	CrewPushbackListRequest,
	CrewRosterFilter,
	CrewTaskGraphRequest,
	CrewTasksFilter,
} from '../../../shared/crew/ipc';
import type {
	CrewContributionHorizon,
	CrewGraphModel,
	CrewMeterSnapshot,
	CrewModelEfficacyReport,
	CrewPersonaPackTrustStatus,
	CrewPersonaProfile,
	CrewPostureConfig,
	CrewPushbackItem,
	CrewSettings,
	CrewStateDelta,
	CrewTaskSession,
	CrewWindowMode,
} from '../../../shared/crew/types';
import type { NotificationHistoryRecord } from '../../../shared/notificationHistory';
import type { CrewPersonaPackContribution } from '../../../shared/plugins/contributions';
import type { CrewAnomalyWatchdog } from '../anomaly-watchdog';
import type { CrewBanterEngine } from '../banter-engine';
import type { CrewCacheDB } from '../crew-cache-db';
import type { CrewCliBridge, CrewCliExecRunner } from '../crew-cli-bridge';
import type { CrewLedgerSnapshot } from '../crew-ledger-types';
import type { BoundedDedupSet, WorkspaceEnclaveMeta } from '../crew-service-helpers';
import type { FederationCrewMirror } from '../federation-crew-mirror';
import type { ParsedFlashMobBoard } from '../ingestors/board-parser';
import type {
	CrewPluginPersonaPackEntry,
	CrewRasterArtworkEncoder,
} from '../ingestors/crew-registry-reader';
import type { MaestroSessionTap, TierCStatsSnapshot } from '../ingestors/maestro-session-tap';
import type { WorkspaceSidecarsSnapshot } from '../ingestors/sidecar-reader';
import type { CrewWaveTelemetryEvent } from '../ingestors/wave-telemetry-reader';
import type { CrewRosterService } from '../roster-service';
import type { CrewSpotlightEngine } from '../spotlight-engine';
import type { SquadDraftService } from '../squad-draft-service';
import type { StandupAiPolishDeps } from '../standup-service';
import type { UnifyCrewTelemetryOutput } from '../unifier';

export interface CrewRegisteredPersonaPackSource {
	pack: CrewPersonaPackContribution;
	pluginName: string;
	trustStatus: CrewPersonaPackTrustStatus;
	pluginEnabled: boolean;
}

export interface WorkspaceRuntimeData {
	workspaceId: string;
	workspaceRoot: string;
	workspaceHash: string;
	workspaceLabel: string;
	boards: ParsedFlashMobBoard[];
	waveTelemetry: CrewWaveTelemetryEvent[];
	sidecars: WorkspaceSidecarsSnapshot | null;
}

export interface CachedModelEfficacyState {
	key: string;
	fsStamp: string;
	report: CrewModelEfficacyReport;
}

export interface CrewScrubOptions {
	redactPaths?: boolean;
	redactEmails?: boolean;
}

export interface CrewServiceContext {
	readonly cacheDb: CrewCacheDB;
	readonly sessionTap: MaestroSessionTap;
	readonly rosterService: CrewRosterService;
	readonly banterEngine: CrewBanterEngine;
	readonly spotlightEngine: CrewSpotlightEngine;
	readonly anomalyWatchdog: CrewAnomalyWatchdog;
	readonly squadDraftService: SquadDraftService;
	readonly federationMirror: FederationCrewMirror;
	readonly getCliBridge: () => CrewCliBridge;
	readonly cliBridgeExecRunner?: CrewCliExecRunner;
	readonly crewBinaryPath?: string | null;
	readonly homeDir: string;
	readonly explicitUserDataDir: string | null;
	readonly encodeRasterArtwork?: CrewRasterArtworkEncoder;
	readonly standupAiPolishDeps?: StandupAiPolishDeps;
	readonly readOnly: boolean;
	readonly pushNotification?: (record: NotificationHistoryRecord) => void;
	readonly notifiedEntities: BoundedDedupSet;
	readonly getPluginPersonaPacks: () => readonly CrewPluginPersonaPackEntry[];
	readonly getRegisteredPersonaPacks: () => readonly CrewRegisteredPersonaPackSource[];
	readonly now: () => number;

	// Dynamic state accessors
	readonly getEffectiveConfigDirOverride: () => string | null;
	readonly getEffectiveReposDirOverride: () => string | null;
	readonly resolveEffectiveConfigDir: () => string;
	readonly getRevision: () => number;
	readonly getCachedWorkspaces: () => readonly WorkspaceRuntimeData[];
	readonly getLastWorkspaceFsStamp: () => string;
	readonly getLastWorkspaceTargetsKey: () => string;
	readonly getCachedLedger: () => CrewLedgerSnapshot | null;
	readonly setCachedLedger: (ledger: CrewLedgerSnapshot | null) => void;
	readonly getCachedMaestroStats: () => TierCStatsSnapshot | null;
	readonly setCachedMaestroStats: (stats: TierCStatsSnapshot | null) => void;
	readonly getLastLocalRunSyncFingerprint: () => string | null;
	readonly setLastLocalRunSyncFingerprint: (fp: string | null) => void;
	readonly getCachedModelEfficacy: () => CachedModelEfficacyState | null;
	readonly setCachedModelEfficacy: (state: CachedModelEfficacyState | null) => void;

	// Core CrewService invariants & primitives
	readonly requireCrew: () => void;
	readonly ensureCacheOpen: () => void;
	readonly readSettingsInternal: () => CrewSettings;
	readonly scrub: <T>(
		payload: T,
		sanitized?: boolean,
		workspaceHashSeed?: string,
		options?: CrewScrubOptions
	) => T;
	readonly scheduleDelta: (partial: Omit<CrewStateDelta, 'revision' | 'timestampMs'>) => void;
	readonly readLedgerSnapshot: (enclaveId: string | null) => CrewLedgerSnapshot;
	readonly getLedgerForCompartment: (requestedEnclaveId?: string | null) => CrewLedgerSnapshot;
	readonly collectWithheldRegulatedWorkspaceHashes: (
		ledger?: CrewLedgerSnapshot | null
	) => Set<string>;
	readonly isWorkspaceAllowedForCompartment: (
		workspaceHash: string,
		requestedEnclaveId: string | null,
		wsEnclaveMeta: Map<string, WorkspaceEnclaveMeta>
	) => boolean;
	readonly filterWorkspacesForCompartment: (
		workspaces: readonly WorkspaceRuntimeData[],
		requestedEnclaveId: string | null,
		ledger: CrewLedgerSnapshot | null
	) => WorkspaceRuntimeData[];
	readonly buildWorkspaceEnclaveMetaMap: (
		ledger?: CrewLedgerSnapshot | null
	) => Map<string, WorkspaceEnclaveMeta>;
	readonly collectWorkspaceRuntimeData: () => WorkspaceRuntimeData[];
	readonly ensureFreshWorkspaceData: (force?: boolean) => WorkspaceRuntimeData[];
	readonly ensureAnalyticsInputsLoaded: (enclaveId?: string | null) => CrewLedgerSnapshot;

	// Cross-domain delegates
	readonly getActiveLedgerSourceKey: () => string;
	readonly syncLocalRunLedger: (force?: boolean, requestedEnclaveId?: string | null) => void;
	readonly getUnifiedTelemetry: (filter?: {
		workspaceHash?: string;
		workspaceScope?: 'current' | 'all';
	}) => UnifyCrewTelemetryOutput;
	readonly loadKnownPersonaDescriptors: () => CrewPersonaHandleDescriptor[];
	readonly buildMergedRoster: (
		filter?: CrewRosterFilter,
		options?: { skipSync?: boolean }
	) => CrewPersonaProfile[];
	readonly listTasks: (filter?: CrewTasksFilter) => CrewTaskSession[];
	readonly listTasksForCompartment: (
		filter: CrewTasksFilter,
		requestedEnclaveId: string | null,
		ledger: CrewLedgerSnapshot | null
	) => CrewTaskSession[];
	readonly getTaskGraph: (req: CrewTaskGraphRequest) => CrewGraphModel | null;
	readonly getTaskGraphForCompartment: (
		req: CrewTaskGraphRequest,
		requestedEnclaveId: string | null,
		ledger: CrewLedgerSnapshot | null
	) => CrewGraphModel | null;
	readonly collectPushbackItems: (
		req?: CrewPushbackListRequest,
		requestedEnclaveId?: string | null,
		ledgerOverride?: CrewLedgerSnapshot | null
	) => CrewPushbackItem[];
	readonly getPosture: (req?: CrewPostureGetRequest) => CrewPostureConfig;
	readonly getMeter: (req?: CrewMeterRequest) => CrewMeterSnapshot;
	readonly pinHighlight: (
		personaId: string,
		horizon: CrewContributionHorizon,
		candidateId: string | null,
		opts?: { windowMode?: CrewWindowMode; workspaceScopeKey?: string }
	) => void;
}
