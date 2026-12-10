/**
 * Typed IPC channel registry and WebSocket bridge envelopes for Maestro Crew (`com.maestro.crew`).
 *
 * Pure and bundle-safe (zero Electron, zero Node, zero React imports) so main, preload,
 * renderer, web-desktop, and `maestro-cli` share identical wire contracts.
 */

import type {
	CrewAnalyticsHorizon,
	CrewBanterEvent,
	CrewBanterKind,
	CrewBurnAnomalyAlert,
	CrewChaosDrillReport,
	CrewChemistryReport,
	CrewContributionHighlight,
	CrewContributionHorizon,
	CrewDiffAttributionMap,
	CrewDossier,
	CrewExecutiveReview,
	CrewExecutiveReviewFormat,
	CrewFederationPeerSnapshot,
	CrewFederationPeerSummary,
	CrewFileAttribution,
	CrewGraphModel,
	CrewLocalInferenceConfig,
	CrewLocalInferenceProbeResult,
	CrewLocalInferenceProtocol,
	CrewMeterSnapshot,
	CrewPersonaPackSummary,
	CrewPersonaProfile,
	CrewPlaybookExportReceipt,
	CrewPlaybookExportRequest,
	CrewPostureAutonomyLevel,
	CrewPostureConfig,
	CrewPushbackItem,
	CrewPushbackReceipt,
	CrewPushbackResolveRequest,
	CrewQuadrantReport,
	CrewRigorLevel,
	CrewRosterAction,
	CrewSafeRepoPathCheckResult,
	CrewSettings,
	CrewSetupInstallOptions,
	CrewSetupInstallPlan,
	CrewSetupProgressEvent,
	CrewSetupReadiness,
	CrewSetupValidationReceipt,
	CrewSquadDraft,
	CrewSquadDraftPreset,
	CrewSquadVerificationMode,
	CrewStandupDigest,
	CrewStateDelta,
	CrewStatusSummary,
	CrewTaskSession,
	CrewTrophyCase,
	CrewWindowMode,
	CrewWorkspaceScope,
	CrewYearbookCard,
	CrewYearbookFormat,
	CrewYearbookHorizon,
} from './types';

// ---------------------------------------------------------------------------
// IPC Request/Reply Channels & Push Event Channels
// ---------------------------------------------------------------------------

export const CREW_IPC_CHANNELS = {
	status: 'crew:status',
	roster: 'crew:roster',
	dossier: 'crew:dossier',
	dossierExport: 'crew:dossier-export',
	highlights: 'crew:highlights',
	refreshHighlight: 'crew:refresh-highlight',
	tasks: 'crew:tasks',
	taskGraph: 'crew:task-graph',
	diagramExport: 'crew:diagram-export',
	rosterAction: 'crew:roster-action',
	banter: 'crew:banter',
	banterHistory: 'crew:banter-history',
	settingsGet: 'crew:settings-get',
	settingsSet: 'crew:settings-set',
	probeLocalInference: 'crew:probe-local-inference',
	chaosDrill: 'crew:chaos-drill',
	refresh: 'crew:refresh',
	setVisibility: 'crew:set-visibility',
	setupStatus: 'crew:setup-status',
	setupPreview: 'crew:setup-preview',
	setupInstall: 'crew:setup-install',
	setupUpdate: 'crew:setup-update',
	setupValidate: 'crew:setup-validate',
	setupCancel: 'crew:setup-cancel',
	draftSquad: 'crew:draft-squad',
	pushbackList: 'crew:pushback-list',
	pushbackResolve: 'crew:pushback-resolve',
	postureGet: 'crew:posture-get',
	postureSet: 'crew:posture-set',
	meterGet: 'crew:meter-get',
	watchdogAck: 'crew:watchdog-ack',
	diffAttribution: 'crew:diff-attribution',
	validateRepoFilePath: 'crew:validate-repo-file-path',
	analyticsQuadrant: 'crew:analytics-quadrant',
	analyticsChemistry: 'crew:analytics-chemistry',
	trophies: 'crew:trophies',
	standupDigest: 'crew:standup-digest',
	exportPlaybook: 'crew:export-playbook',
	exportReview: 'crew:export-review',
	exportYearbook: 'crew:export-yearbook',
	packsList: 'crew:packs-list',
	packOptIn: 'crew:pack-opt-in',
	packOptOut: 'crew:pack-opt-out',
	federationPeers: 'crew:federation-peers',
	federationSnapshot: 'crew:federation-snapshot',
} as const;

/**
 * Floor #7 (P0): Desktop-only Federation Crew Mirror IPC channels.
 * MUST remain ABSENT from `bridgeDenyList.ts` and registered with `markDesktopOnlyChannel`.
 */
export const CREW_FEDERATION_IPC_CHANNELS = {
	federationPeers: 'crew:federation-peers',
	federationSnapshot: 'crew:federation-snapshot',
} as const;

export type CrewIpcChannel = (typeof CREW_IPC_CHANNELS)[keyof typeof CREW_IPC_CHANNELS];

export const CREW_IPC_EVENTS = {
	stateChanged: 'crew:state-changed',
	setupProgress: 'crew:setup-progress',
} as const;

export type CrewIpcEventChannel = (typeof CREW_IPC_EVENTS)[keyof typeof CREW_IPC_EVENTS];

// ---------------------------------------------------------------------------
// Request / Response Payload Types
// ---------------------------------------------------------------------------

export interface CrewStatusRequest {
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
}

export interface CrewRosterFilter {
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	installedOnly?: boolean;
	squad?: string;
}

export interface CrewDossierRequest {
	personaId: string;
	horizon?: CrewContributionHorizon;
	windowMode?: CrewWindowMode;
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	sanitized?: boolean;
}

export interface CrewDossierExportRequest {
	personaId: string;
	horizon?: CrewContributionHorizon;
	windowMode?: CrewWindowMode;
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	format?: 'md' | 'json';
	includeBanter?: boolean;
	sanitized?: boolean;
}

export interface CrewDossierExportResult {
	personaId: string;
	format: 'md' | 'json';
	includeBanter: boolean;
	sanitized: boolean;
	content: string;
	generatedAtMs: number;
}

export interface CrewHighlightsRequest {
	personaId: string;
	horizon?: CrewContributionHorizon;
	windowMode?: CrewWindowMode;
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	sanitized?: boolean;
}

export interface CrewRefreshHighlightRequest {
	personaId: string;
	horizon: CrewContributionHorizon;
	windowMode?: CrewWindowMode;
	ai?: boolean;
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
}

export interface CrewTasksFilter {
	activeOnly?: boolean;
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	limit?: number;
}

export interface CrewTaskGraphRequest {
	taskId: string;
	atStep?: number;
	sanitized?: boolean;
}

export interface CrewDiagramExportRequest {
	taskId: string;
	view?: 'sequence' | 'activity';
	format: 'json' | 'mermaid' | 'svg';
	atStep?: number;
	sanitized?: boolean;
}

export interface CrewDiagramExportResult {
	taskId: string;
	view: 'sequence' | 'activity';
	format: 'json' | 'mermaid' | 'svg';
	sanitized: boolean;
	content: string;
	generatedAtMs: number;
}

export interface CrewBanterRequest {
	kind: CrewBanterKind;
	personaId?: string;
	targetPersonaId?: string;
	workspaceHash?: string;
	ai?: boolean;
	/** Optional user message or conversation starter for interactive Watercooler rapport chat. */
	userMessage?: string;
}

export interface CrewBanterHistoryFilter {
	personaId?: string;
	limit?: number;
}

export type CrewSettingsPatch = Partial<Omit<CrewSettings, 'autonomyLevel' | 'localInference'>> & {
	localInference?: Partial<CrewLocalInferenceConfig>;
};

export interface CrewLocalInferenceProbeRequest {
	endpoint?: string;
	protocol?: CrewLocalInferenceProtocol;
	model?: string;
}

export interface CrewSetupUpdateOptions {
	harnesses?: string[];
	allHarnesses?: boolean;
	antigravityMode?: CrewSetupInstallOptions['antigravityMode'];
	reposDir?: string;
	dryRun?: boolean;
}

export interface CrewSetupCancelResult {
	cancelled: boolean;
}

export interface CrewSetVisibilityRequest {
	paused: boolean;
}

export interface CrewSetVisibilityResult {
	paused: boolean;
}

// ---------------------------------------------------------------------------
// Phase 6 Operational Control Loop & Watchdog Wire Contracts (CP-07-01)
// ---------------------------------------------------------------------------

export const CREW_CONTROL_IPC_CHANNELS = {
	draftSquad: 'crew:draft-squad',
	pushbackList: 'crew:pushback-list',
	pushbackResolve: 'crew:pushback-resolve',
	postureGet: 'crew:posture-get',
	postureSet: 'crew:posture-set',
	meterGet: 'crew:meter-get',
	watchdogAck: 'crew:watchdog-ack',
	diffAttribution: 'crew:diff-attribution',
	validateRepoFilePath: 'crew:validate-repo-file-path',
	analyticsQuadrant: 'crew:analytics-quadrant',
	analyticsChemistry: 'crew:analytics-chemistry',
	trophies: 'crew:trophies',
} as const;

export type CrewControlIpcChannel =
	(typeof CREW_CONTROL_IPC_CHANNELS)[keyof typeof CREW_CONTROL_IPC_CHANNELS];

export const CREW_CONTROL_WS_ACTIONS = [
	'draftSquad',
	'pushbackList',
	'pushbackResolve',
	'postureGet',
	'postureSet',
	'rigorSet',
	'autonomySet',
	'meterGet',
	'watchdogAck',
	'diffAttribution',
	'validateRepoFilePath',
	'analyticsQuadrant',
	'analyticsChemistry',
	'trophies',
] as const;

export type CrewControlWsAction = (typeof CREW_CONTROL_WS_ACTIONS)[number];

/**
 * EdgeLord Floor #6 & Floor #9 (P0): Mutation / Auto Run write actions strictly blocked
 * when invoked by an agent-spawned CLI client (`hostCallerRuns.isRunClient(client) === true`).
 */
export const CREW_AGENT_BLOCKED_WS_ACTIONS = [
	'pushbackResolve',
	'postureSet',
	'rigorSet',
	'autonomySet',
	'exportPlaybook',
	'packOptIn',
	'packOptOut',
	'setupInstall',
	'setupUpdate',
	'setupPreview',
	'settingsSet',
	'rosterAction',
] as const;

export interface CrewDraftSquadRequest {
	presetId?: CrewSquadDraftPreset;
	personas?: string[];
	alterEgoSelections?: Record<string, string>;
	rigorOverrides?: Record<string, CrewRigorLevel>;
	autonomy?: CrewPostureAutonomyLevel;
	verificationMode?: CrewSquadVerificationMode;
	expectedWaves?: number;
	targetMode?: 'composer' | 'autorun';
	workspaceHash?: string;
}

export interface CrewPushbackListRequest {
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	includeResolved?: boolean;
}

export interface CrewPostureGetRequest {
	workspaceId?: string;
	personaId?: string;
}

export interface CrewPostureSetRequest {
	workspaceId?: string;
	personaId?: string;
	rigor?: CrewRigorLevel;
	autonomy?: CrewPostureAutonomyLevel;
	clearOverride?: boolean;
	confirmedEscalation?: boolean;
}

export interface CrewMeterRequest {
	workspaceId?: string;
	workspaceScope?: CrewWorkspaceScope;
	personaId?: string;
	includeAcknowledged?: boolean;
}

export interface CrewWatchdogAckRequest {
	alertId: string;
	runOrSliceKey?: string;
	personaId?: string;
	workspaceId?: string;
}

export interface CrewWatchdogAckResult {
	acknowledged: boolean;
	alertId: string;
}

export interface CrewControlIpcChannelMap {
	[CREW_CONTROL_IPC_CHANNELS.draftSquad]: {
		request: CrewDraftSquadRequest;
		response: CrewSquadDraft;
	};
	[CREW_CONTROL_IPC_CHANNELS.pushbackList]: {
		request: CrewPushbackListRequest | undefined;
		response: CrewPushbackItem[];
	};
	[CREW_CONTROL_IPC_CHANNELS.pushbackResolve]: {
		request: CrewPushbackResolveRequest;
		response: CrewPushbackReceipt;
	};
	[CREW_CONTROL_IPC_CHANNELS.postureGet]: {
		request: CrewPostureGetRequest | undefined;
		response: CrewPostureConfig;
	};
	[CREW_CONTROL_IPC_CHANNELS.postureSet]: {
		request: CrewPostureSetRequest;
		response: CrewPostureConfig;
	};
	[CREW_CONTROL_IPC_CHANNELS.meterGet]: {
		request: CrewMeterRequest | undefined;
		response: CrewMeterSnapshot;
	};
	[CREW_CONTROL_IPC_CHANNELS.watchdogAck]: {
		request: CrewWatchdogAckRequest;
		response: CrewWatchdogAckResult;
	};
}

export type { CrewBurnAnomalyAlert, CrewFileAttribution };

// ---------------------------------------------------------------------------
// Phase 7 Local Analytics, Diff Attribution & Trophy Wire Contracts (CP-08-01)
// ---------------------------------------------------------------------------

export const CREW_ANALYTICS_IPC_CHANNELS = {
	diffAttribution: 'crew:diff-attribution',
	validateRepoFilePath: 'crew:validate-repo-file-path',
	analyticsQuadrant: 'crew:analytics-quadrant',
	analyticsChemistry: 'crew:analytics-chemistry',
	trophies: 'crew:trophies',
} as const;

export type CrewAnalyticsIpcChannel =
	(typeof CREW_ANALYTICS_IPC_CHANNELS)[keyof typeof CREW_ANALYTICS_IPC_CHANNELS];

export const CREW_ANALYTICS_WS_ACTIONS = [
	'diffAttribution',
	'validateRepoFilePath',
	'analyticsQuadrant',
	'analyticsChemistry',
	'trophies',
] as const;

export type CrewAnalyticsWsAction = (typeof CREW_ANALYTICS_WS_ACTIONS)[number];

export interface CrewDiffAttributionRequest {
	workspaceHash?: string;
	cwd?: string;
	ref?: string;
	files?: string[];
	sanitized?: boolean;
}

export interface CrewValidateRepoFilePathRequest {
	repoRoot: string;
	relPath: string;
}

export interface CrewAnalyticsRequest {
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	allWorkspaces?: boolean;
	enclaveId?: string | null;
	horizon?: CrewAnalyticsHorizon;
	windowMode?: CrewWindowMode;
	sanitized?: boolean;
}

export interface CrewTrophiesRequest {
	personaId: string;
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	allWorkspaces?: boolean;
	enclaveId?: string | null;
	sanitized?: boolean;
}

export interface CrewAnalyticsIpcChannelMap {
	[CREW_ANALYTICS_IPC_CHANNELS.diffAttribution]: {
		request: CrewDiffAttributionRequest | undefined;
		response: CrewDiffAttributionMap;
	};
	[CREW_ANALYTICS_IPC_CHANNELS.validateRepoFilePath]: {
		request: CrewValidateRepoFilePathRequest;
		response: CrewSafeRepoPathCheckResult;
	};
	[CREW_ANALYTICS_IPC_CHANNELS.analyticsQuadrant]: {
		request: CrewAnalyticsRequest | undefined;
		response: CrewQuadrantReport;
	};
	[CREW_ANALYTICS_IPC_CHANNELS.analyticsChemistry]: {
		request: CrewAnalyticsRequest | undefined;
		response: CrewChemistryReport;
	};
	[CREW_ANALYTICS_IPC_CHANNELS.trophies]: {
		request: CrewTrophiesRequest;
		response: CrewTrophyCase;
	};
}

// ---------------------------------------------------------------------------
// Phase 8 Workflow Reuse & Sanitized Executive Export Wire Contracts (CP-09-01)
// ---------------------------------------------------------------------------

export const CREW_EXPORT_IPC_CHANNELS = {
	standupDigest: 'crew:standup-digest',
	exportPlaybook: 'crew:export-playbook',
	exportReview: 'crew:export-review',
	exportYearbook: 'crew:export-yearbook',
} as const;

export type CrewExportIpcChannel =
	(typeof CREW_EXPORT_IPC_CHANNELS)[keyof typeof CREW_EXPORT_IPC_CHANNELS];

export const CREW_EXPORT_WS_ACTIONS = [
	'standupDigest',
	'exportPlaybook',
	'exportReview',
	'exportYearbook',
] as const;

export type CrewExportWsAction = (typeof CREW_EXPORT_WS_ACTIONS)[number];

export interface CrewStandupDigestRequest {
	days?: number;
	aiPolish?: boolean;
	sanitized?: boolean;
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	allWorkspaces?: boolean;
	enclaveId?: string | null;
}

export interface CrewExecutiveReviewRequest {
	horizon?: CrewYearbookHorizon;
	windowMode?: CrewWindowMode;
	format?: CrewExecutiveReviewFormat;
	sanitized?: boolean;
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	allWorkspaces?: boolean;
	enclaveId?: string | null;
	allowEnclaveSanitized?: boolean;
}

export interface CrewYearbookRequest {
	horizon?: CrewYearbookHorizon;
	windowMode?: CrewWindowMode;
	format?: CrewYearbookFormat;
	/** Yearbook defaults to `sanitized: true` (Floor #9 / Privacy invariant). */
	sanitized?: boolean;
	includeBlooper?: boolean;
	themePolarity?: 'dark' | 'light';
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	allWorkspaces?: boolean;
	enclaveId?: string | null;
	allowEnclaveSanitized?: boolean;
}

export interface CrewExportIpcChannelMap {
	[CREW_EXPORT_IPC_CHANNELS.standupDigest]: {
		request: CrewStandupDigestRequest | undefined;
		response: CrewStandupDigest;
	};
	[CREW_EXPORT_IPC_CHANNELS.exportPlaybook]: {
		request: CrewPlaybookExportRequest;
		response: CrewPlaybookExportReceipt;
	};
	[CREW_EXPORT_IPC_CHANNELS.exportReview]: {
		request: CrewExecutiveReviewRequest | undefined;
		response: CrewExecutiveReview;
	};
	[CREW_EXPORT_IPC_CHANNELS.exportYearbook]: {
		request: CrewYearbookRequest | undefined;
		response: CrewYearbookCard;
	};
}

export interface CrewPersonaPackToggleRequest {
	packId: string;
}

export interface CrewFederationSnapshotRequest {
	peerId: string;
}

export interface CrewIpcChannelMap {
	[CREW_IPC_CHANNELS.status]: {
		request: CrewStatusRequest | undefined;
		response: CrewStatusSummary;
	};
	[CREW_IPC_CHANNELS.roster]: {
		request: CrewRosterFilter | undefined;
		response: CrewPersonaProfile[];
	};
	[CREW_IPC_CHANNELS.dossier]: {
		request: CrewDossierRequest;
		response: CrewDossier;
	};
	[CREW_IPC_CHANNELS.dossierExport]: {
		request: CrewDossierExportRequest;
		response: CrewDossierExportResult;
	};
	[CREW_IPC_CHANNELS.highlights]: {
		request: CrewHighlightsRequest;
		response: Record<CrewContributionHorizon, CrewContributionHighlight>;
	};
	[CREW_IPC_CHANNELS.refreshHighlight]: {
		request: CrewRefreshHighlightRequest;
		response: CrewContributionHighlight;
	};
	[CREW_IPC_CHANNELS.tasks]: {
		request: CrewTasksFilter | undefined;
		response: CrewTaskSession[];
	};
	[CREW_IPC_CHANNELS.taskGraph]: {
		request: CrewTaskGraphRequest;
		response: CrewGraphModel | null;
	};
	[CREW_IPC_CHANNELS.diagramExport]: {
		request: CrewDiagramExportRequest;
		response: CrewDiagramExportResult;
	};
	[CREW_IPC_CHANNELS.rosterAction]: {
		request: CrewRosterAction;
		response: CrewPersonaProfile;
	};
	[CREW_IPC_CHANNELS.banter]: {
		request: CrewBanterRequest;
		response: CrewBanterEvent;
	};
	[CREW_IPC_CHANNELS.banterHistory]: {
		request: CrewBanterHistoryFilter | undefined;
		response: CrewBanterEvent[];
	};
	[CREW_IPC_CHANNELS.settingsGet]: {
		request: undefined;
		response: CrewSettings;
	};
	[CREW_IPC_CHANNELS.settingsSet]: {
		request: CrewSettingsPatch;
		response: CrewSettings;
	};
	[CREW_IPC_CHANNELS.probeLocalInference]: {
		request: CrewLocalInferenceProbeRequest | undefined;
		response: CrewLocalInferenceProbeResult;
	};
	[CREW_IPC_CHANNELS.chaosDrill]: {
		request: undefined;
		response: CrewChaosDrillReport;
	};
	[CREW_IPC_CHANNELS.refresh]: {
		request: undefined;
		response: CrewStatusSummary;
	};
	[CREW_IPC_CHANNELS.setVisibility]: {
		request: CrewSetVisibilityRequest;
		response: CrewSetVisibilityResult;
	};
	[CREW_IPC_CHANNELS.setupStatus]: {
		request: undefined;
		response: CrewSetupReadiness;
	};
	[CREW_IPC_CHANNELS.setupPreview]: {
		request: CrewSetupInstallOptions;
		response: CrewSetupInstallPlan;
	};
	[CREW_IPC_CHANNELS.setupInstall]: {
		request: CrewSetupInstallOptions;
		response: CrewSetupValidationReceipt;
	};
	[CREW_IPC_CHANNELS.setupUpdate]: {
		request: CrewSetupUpdateOptions | undefined;
		response: CrewSetupValidationReceipt;
	};
	[CREW_IPC_CHANNELS.setupValidate]: {
		request: undefined;
		response: CrewSetupValidationReceipt;
	};
	[CREW_IPC_CHANNELS.setupCancel]: {
		request: undefined;
		response: CrewSetupCancelResult;
	};
	[CREW_IPC_CHANNELS.draftSquad]: {
		request: CrewDraftSquadRequest;
		response: CrewSquadDraft;
	};
	[CREW_IPC_CHANNELS.pushbackList]: {
		request: CrewPushbackListRequest | undefined;
		response: CrewPushbackItem[];
	};
	[CREW_IPC_CHANNELS.pushbackResolve]: {
		request: CrewPushbackResolveRequest;
		response: CrewPushbackReceipt;
	};
	[CREW_IPC_CHANNELS.postureGet]: {
		request: CrewPostureGetRequest | undefined;
		response: CrewPostureConfig;
	};
	[CREW_IPC_CHANNELS.postureSet]: {
		request: CrewPostureSetRequest;
		response: CrewPostureConfig;
	};
	[CREW_IPC_CHANNELS.meterGet]: {
		request: CrewMeterRequest | undefined;
		response: CrewMeterSnapshot;
	};
	[CREW_IPC_CHANNELS.watchdogAck]: {
		request: CrewWatchdogAckRequest;
		response: CrewWatchdogAckResult;
	};
	[CREW_IPC_CHANNELS.diffAttribution]: {
		request: CrewDiffAttributionRequest | undefined;
		response: CrewDiffAttributionMap;
	};
	[CREW_IPC_CHANNELS.validateRepoFilePath]: {
		request: CrewValidateRepoFilePathRequest;
		response: CrewSafeRepoPathCheckResult;
	};
	[CREW_IPC_CHANNELS.analyticsQuadrant]: {
		request: CrewAnalyticsRequest | undefined;
		response: CrewQuadrantReport;
	};
	[CREW_IPC_CHANNELS.analyticsChemistry]: {
		request: CrewAnalyticsRequest | undefined;
		response: CrewChemistryReport;
	};
	[CREW_IPC_CHANNELS.trophies]: {
		request: CrewTrophiesRequest;
		response: CrewTrophyCase;
	};
	[CREW_IPC_CHANNELS.standupDigest]: {
		request: CrewStandupDigestRequest | undefined;
		response: CrewStandupDigest;
	};
	[CREW_IPC_CHANNELS.exportPlaybook]: {
		request: CrewPlaybookExportRequest;
		response: CrewPlaybookExportReceipt;
	};
	[CREW_IPC_CHANNELS.exportReview]: {
		request: CrewExecutiveReviewRequest | undefined;
		response: CrewExecutiveReview;
	};
	[CREW_IPC_CHANNELS.exportYearbook]: {
		request: CrewYearbookRequest | undefined;
		response: CrewYearbookCard;
	};
	[CREW_IPC_CHANNELS.packsList]: {
		request: undefined;
		response: CrewPersonaPackSummary[];
	};
	[CREW_IPC_CHANNELS.packOptIn]: {
		request: CrewPersonaPackToggleRequest;
		response: CrewPersonaPackSummary;
	};
	[CREW_IPC_CHANNELS.packOptOut]: {
		request: CrewPersonaPackToggleRequest;
		response: CrewPersonaPackSummary;
	};
	[CREW_IPC_CHANNELS.federationPeers]: {
		request: undefined;
		response: CrewFederationPeerSummary[];
	};
	[CREW_IPC_CHANNELS.federationSnapshot]: {
		request: CrewFederationSnapshotRequest;
		response: CrewFederationPeerSnapshot | null;
	};
}

export interface CrewIpcEventPayloadMap {
	[CREW_IPC_EVENTS.stateChanged]: CrewStateDelta;
	[CREW_IPC_EVENTS.setupProgress]: CrewSetupProgressEvent;
}

// ---------------------------------------------------------------------------
// WebSocket Bridge Envelopes (`crew_command` / `crew_result`)
// ---------------------------------------------------------------------------

export const CREW_WS_COMMAND_TYPE = 'crew_command' as const;
export const CREW_WS_RESULT_TYPE = 'crew_result' as const;

export const CREW_WS_ACTIONS = [
	'status',
	'roster',
	'dossier',
	'dossierExport',
	'highlights',
	'refreshHighlight',
	'tasks',
	'taskGraph',
	'diagramExport',
	'rosterAction',
	'banter',
	'banterHistory',
	'settingsGet',
	'settingsSet',
	'chaosDrill',
	'refresh',
	'setupStatus',
	'setupPreview',
	'setupInstall',
	'setupUpdate',
	'setupValidate',
	'setupCancel',
	'draftSquad',
	'pushbackList',
	'pushbackResolve',
	'postureGet',
	'postureSet',
	'rigorSet',
	'autonomySet',
	'meterGet',
	'watchdogAck',
	'diffAttribution',
	'validateRepoFilePath',
	'analyticsQuadrant',
	'analyticsChemistry',
	'trophies',
	'standupDigest',
	'exportPlaybook',
	'exportReview',
	'exportYearbook',
	'packsList',
	'packOptIn',
	'packOptOut',
	'federationPeers',
	'federationSnapshot',
] as const;

export type CrewWsCommandAction = (typeof CREW_WS_ACTIONS)[number];

/** Runtime guard validating an incoming WebSocket `crew_command` action name. */
export function isCrewWsCommandAction(value: unknown): value is CrewWsCommandAction {
	return typeof value === 'string' && (CREW_WS_ACTIONS as readonly string[]).includes(value);
}

/** Outbound request envelope from `maestro-cli` or web-desktop over the Maestro WebSocket bridge. */
export interface CrewWsCommandEnvelope<TParams = Record<string, unknown>> {
	type: typeof CREW_WS_COMMAND_TYPE;
	action: CrewWsCommandAction;
	requestId?: string;
	params?: TParams;
}

/** Reply envelope returned by the Maestro WebSocket bridge for a `crew_command`. */
export type CrewWsResultEnvelope<TData = unknown> =
	| {
			type: typeof CREW_WS_RESULT_TYPE;
			requestId?: string;
			success: true;
			data: TData;
	  }
	| {
			type: typeof CREW_WS_RESULT_TYPE;
			requestId?: string;
			success: false;
			error: string;
			code?: string;
	  };
