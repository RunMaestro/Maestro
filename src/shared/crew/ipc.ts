/**
 * Typed IPC channel registry and WebSocket bridge envelopes for Maestro Crew (`com.maestro.crew`).
 *
 * Pure and bundle-safe (zero Electron, zero Node, zero React imports) so main, preload,
 * renderer, web-desktop, and `maestro-cli` share identical wire contracts.
 */

import type {
	CrewBanterEvent,
	CrewBanterKind,
	CrewChaosDrillReport,
	CrewContributionHighlight,
	CrewContributionHorizon,
	CrewDossier,
	CrewGraphModel,
	CrewPersonaProfile,
	CrewRosterAction,
	CrewSettings,
	CrewSetupInstallOptions,
	CrewSetupInstallPlan,
	CrewSetupProgressEvent,
	CrewSetupReadiness,
	CrewSetupValidationReceipt,
	CrewStateDelta,
	CrewStatusSummary,
	CrewTaskSession,
	CrewWindowMode,
	CrewWorkspaceScope,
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
	chaosDrill: 'crew:chaos-drill',
	refresh: 'crew:refresh',
	setVisibility: 'crew:set-visibility',
	setupStatus: 'crew:setup-status',
	setupPreview: 'crew:setup-preview',
	setupInstall: 'crew:setup-install',
	setupUpdate: 'crew:setup-update',
	setupValidate: 'crew:setup-validate',
	setupCancel: 'crew:setup-cancel',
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
}

export interface CrewBanterHistoryFilter {
	personaId?: string;
	limit?: number;
}

export type CrewSettingsPatch = Partial<Omit<CrewSettings, 'autonomyLevel'>>;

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
