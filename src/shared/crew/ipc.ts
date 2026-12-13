/**
 * Typed IPC channel registry and WebSocket bridge envelopes for Maestro Crew (`com.maestro.crew`).
 *
 * Pure and bundle-safe (zero Electron, zero Node, zero React imports) so main, preload,
 * renderer, web-desktop, and `maestro-cli` share identical wire contracts.
 */

import type {
	CrewAnalyticsHorizon,
	CrewBanterKind,
	CrewBurnAnomalyAlert,
	CrewContributionHorizon,
	CrewExecutiveReviewFormat,
	CrewFileAttribution,
	CrewLocalInferenceConfig,
	CrewLocalInferenceProtocol,
	CrewModelEfficacyLens,
	CrewPostureAutonomyLevel,
	CrewRigorLevel,
	CrewSettings,
	CrewSetupInstallOptions,
	CrewSquadDraftPreset,
	CrewSquadVerificationMode,
	CrewWindowMode,
	CrewWorkspaceScope,
	CrewYearbookFormat,
	CrewYearbookHorizon,
} from './types';

// ---------------------------------------------------------------------------
// IPC Request/Reply Channels & Push Event Channels
// ---------------------------------------------------------------------------

/**
 * Floor #7 (P0): Desktop-only Federation Crew Mirror IPC channels.
 * MUST remain ABSENT from `bridgeDenyList.ts` and registered with `markDesktopOnlyChannel`.
 */
export const CREW_FEDERATION_IPC_CHANNELS = {
	federationPeers: 'crew:federation-peers',
	federationSnapshot: 'crew:federation-snapshot',
} as const;

export const CREW_CONTROL_IPC_CHANNELS = {
	draftSquad: 'crew:draft-squad',
	pushbackList: 'crew:pushback-list',
	pushbackResolve: 'crew:pushback-resolve',
	postureGet: 'crew:posture-get',
	postureSet: 'crew:posture-set',
	meterGet: 'crew:meter-get',
	watchdogAck: 'crew:watchdog-ack',
} as const;

export const CREW_ANALYTICS_IPC_CHANNELS = {
	diffAttribution: 'crew:diff-attribution',
	validateRepoFilePath: 'crew:validate-repo-file-path',
	analyticsQuadrant: 'crew:analytics-quadrant',
	analyticsChemistry: 'crew:analytics-chemistry',
	trophies: 'crew:trophies',
} as const;

/**
 * Model Efficacy analytics (read) and desktop-only harness profile mutations.
 * `modelProfileUpdate` and `modelProfileReset` MUST be registered with `markDesktopOnlyChannel()`,
 * MUST stay in `CREW_AGENT_BLOCKED_WS_ACTIONS`, and MUST remain absent from `bridgeDenyList.ts`.
 */
export const CREW_MODEL_EFFICACY_IPC_CHANNELS = {
	modelEfficacy: 'crew:model-efficacy',
	modelProfileUpdate: 'crew:model-profile-update',
	modelProfileReset: 'crew:model-profile-reset',
} as const;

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
	flashmobConfigGet: 'crew:flashmob-config-get',
	flashmobConfigSet: 'crew:flashmob-config-set',
	probeLocalInference: 'crew:probe-local-inference',
	chaosDrill: 'crew:chaos-drill',
	refresh: 'crew:refresh',
	setVisibility: 'crew:set-visibility',
	resolveWorkspaceHash: 'crew:resolve-workspace-hash',
	setupStatus: 'crew:setup-status',
	setupPreview: 'crew:setup-preview',
	setupInstall: 'crew:setup-install',
	setupUpdate: 'crew:setup-update',
	setupValidate: 'crew:setup-validate',
	setupCancel: 'crew:setup-cancel',
	...CREW_CONTROL_IPC_CHANNELS,
	...CREW_ANALYTICS_IPC_CHANNELS,
	...CREW_MODEL_EFFICACY_IPC_CHANNELS,
	standupDigest: 'crew:standup-digest',
	exportPlaybook: 'crew:export-playbook',
	exportReview: 'crew:export-review',
	exportYearbook: 'crew:export-yearbook',
	packsList: 'crew:packs-list',
	packOptIn: 'crew:pack-opt-in',
	packOptOut: 'crew:pack-opt-out',
	...CREW_FEDERATION_IPC_CHANNELS,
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
	sanitized?: boolean;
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

export interface CrewResolveWorkspaceHashRequest {
	workspacePath: string;
	isRemote?: boolean;
}

export interface CrewResolveWorkspaceHashResult {
	workspaceHash: string | null;
}

// ---------------------------------------------------------------------------
// Phase 6 Operational Control Loop & Watchdog Wire Contracts (CP-07-01)
// ---------------------------------------------------------------------------

/**
 * EdgeLord Floor #6 & Floor #9 (P0): Mutation, Auto Run write, host-probe, and self-test actions
 * strictly blocked when invoked by an agent-spawned CLI client (`hostCallerRuns.isRunClient(client) === true`).
 */
export const CREW_AGENT_BLOCKED_WS_ACTIONS = [
	'pushbackResolve',
	'postureSet',
	'rigorSet',
	'autonomySet',
	'watchdogAck',
	'exportPlaybook',
	'packOptIn',
	'packOptOut',
	'setupInstall',
	'setupUpdate',
	'setupPreview',
	'setupCancel',
	'settingsSet',
	'rosterAction',
	'modelProfileUpdate',
	'modelProfileReset',
	'flashmobConfigSet',
	'validateRepoFilePath',
	'chaosDrill',
] as const;

/**
 * EdgeLord Floor #6 & Floor #9 (P0): Matching IPC bridge channel deny list for agent-spawned
 * callers (`bridge.invoke`), kept in lockstep with `CREW_AGENT_BLOCKED_WS_ACTIONS`.
 */
export const CREW_AGENT_BLOCKED_IPC_CHANNELS = [
	CREW_CONTROL_IPC_CHANNELS.pushbackResolve,
	CREW_CONTROL_IPC_CHANNELS.postureSet,
	'crew:rigor-set',
	'crew:autonomy-set',
	CREW_CONTROL_IPC_CHANNELS.watchdogAck,
	CREW_IPC_CHANNELS.exportPlaybook,
	CREW_IPC_CHANNELS.packOptIn,
	CREW_IPC_CHANNELS.packOptOut,
	CREW_IPC_CHANNELS.setupInstall,
	CREW_IPC_CHANNELS.setupUpdate,
	CREW_IPC_CHANNELS.setupPreview,
	CREW_IPC_CHANNELS.setupCancel,
	CREW_IPC_CHANNELS.settingsSet,
	CREW_IPC_CHANNELS.rosterAction,
	CREW_MODEL_EFFICACY_IPC_CHANNELS.modelProfileUpdate,
	CREW_MODEL_EFFICACY_IPC_CHANNELS.modelProfileReset,
	CREW_IPC_CHANNELS.flashmobConfigSet,
	CREW_ANALYTICS_IPC_CHANNELS.validateRepoFilePath,
	CREW_IPC_CHANNELS.chaosDrill,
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

export type { CrewBurnAnomalyAlert, CrewFileAttribution };

// ---------------------------------------------------------------------------
// Phase 7 Local Analytics, Diff Attribution & Trophy Wire Contracts (CP-08-01)
// ---------------------------------------------------------------------------

export const CREW_MODEL_EFFICACY_WS_ACTIONS = [
	'modelEfficacy',
	'modelProfileUpdate',
	'modelProfileReset',
] as const;

export interface CrewModelEfficacyRequest {
	horizon?: CrewAnalyticsHorizon;
	lens?: CrewModelEfficacyLens;
	groupVersions?: boolean;
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	allWorkspaces?: boolean;
	enclaveId?: string | null;
}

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
	/** Optional SSH remote ID when validating a path on a pinned remote host. */
	sshRemoteId?: string;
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

// ---------------------------------------------------------------------------
// Phase 8 Workflow Reuse & Sanitized Executive Export Wire Contracts (CP-09-01)
// ---------------------------------------------------------------------------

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

export interface CrewPersonaPackToggleRequest {
	packId: string;
}

export interface CrewFederationSnapshotRequest {
	peerId: string;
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
	'flashmobConfigGet',
	'flashmobConfigSet',
	'chaosDrill',
	'refresh',
	'resolveWorkspaceHash',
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
	...CREW_MODEL_EFFICACY_WS_ACTIONS,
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
