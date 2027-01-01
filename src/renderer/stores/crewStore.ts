/**
 * crewStore - Zustand store for Maestro Crew (`com.maestro.crew`) renderer state.
 *
 * Subscribes to `window.maestro.crew.onStateChanged` and `window.maestro.crew.onSetupProgress`,
 * manages active tab, selected task/persona/node, workspace scope (`current` default vs explicit
 * `all` opt-in), Sanitized Share mode, docked/floating pop-out state, time-travel replay `atStep`,
 * lazily-imported sandboxed Sample Run preview (`crewDemoFixtures.ts`), and visibility pause calls
 * (`window.maestro.crew.setVisibility`).
 *
 * Zero-footprint invariants:
 * - Zero top-level `localStorage` reads at module import time (preferences hydrate lazily via
 *   `hydrateStoredPreferences()` when Crew UI mounts).
 * - Demo fixtures live in `./crewDemoFixtures` and are dynamically imported ONLY when a Sample Run
 *   is started.
 */

import { create } from 'zustand';
import type {
	CrewAnalyticsHorizon,
	CrewBanterEvent,
	CrewBanterKind,
	CrewChaosDrillReport,
	CrewContributionHorizon,
	CrewDossier,
	CrewFederationPeerSnapshot,
	CrewFederationPeerSummary,
	CrewGraphModel,
	CrewLocalInferenceProbeResult,
	CrewMeterSnapshot,
	CrewModelEfficacyLens,
	CrewModelEfficacyReport,
	CrewModelEfficacySubView,
	CrewModelProfileMutationReceipt,
	CrewModelProfilePatchRequest,
	CrewModelProfileResetRequest,
	CrewPersonaProfile,
	CrewPostureConfig,
	CrewPushbackItem,
	CrewPushbackReceipt,
	CrewPushbackResolveRequest,
	CrewRosterAction,
	CrewSettings,
	CrewSetupInstallOptions,
	CrewSetupInstallPlan,
	CrewSetupProgressEvent,
	CrewSetupReadiness,
	CrewSetupValidationReceipt,
	CrewSquadDraft,
	CrewStateDelta,
	CrewStatusSummary,
	CrewTaskSession,
	CrewWindowMode,
	CrewWorkspaceScope,
} from '../../shared/crew/types';
import type {
	CrewDiagramExportResult,
	CrewDossierExportResult,
	CrewDraftSquadRequest,
	CrewLocalInferenceProbeRequest,
	CrewModelEfficacyRequest,
	CrewPostureSetRequest,
	CrewSettingsPatch,
	CrewSetupUpdateOptions,
	CrewWatchdogAckRequest,
} from '../../shared/crew/ipc';
import type { ModalPosition } from '../utils/modalSizing';
import { safeStorageGet, safeStorageSet } from '../utils/safeLocalStorage';

export type CrewModalTab = 'stage' | 'roster' | 'models' | 'watercooler';
export type CrewDiagramView = 'sequence' | 'activity';
export type CrewChoreographyLayout = 'atelier' | 'pneumatic' | 'score' | 'diorama';

export const CREW_CHOREOGRAPHY_LAYOUTS: readonly CrewChoreographyLayout[] = [
	'atelier',
	'pneumatic',
	'score',
	'diorama',
] as const;

export const CREW_TX_VISUAL_LAYOUT_KEY = 'maestro.crew.txVisualLayout';
export const CREW_TX_VISUAL_COLLAPSED_KEY = 'maestro.crew.txVisualCollapsed';

export interface CrewPokeBubble {
	personaId: string;
	displayName: string;
	text: string;
	createdAtMs: number;
}

export type CrewModelEfficacyDrawerState =
	| { kind: 'cell'; modelKey: string; bucketId: string }
	| { kind: 'tuning'; focusModelId?: string };

const CREW_FLOATING_KEY = 'maestro.crew.floating';
const CREW_FLOAT_POS_KEY = 'maestro.crew.floatingPosition';
const SAMPLE_TASK_ID = 'sample-flashmob-preview';

type CrewBridge = NonNullable<NonNullable<typeof window.maestro>['crew']>;
type CrewDemoFixturesModule = typeof import('./crewDemoFixtures');

let loadedDemoFixtures: CrewDemoFixturesModule | null = null;
let demoFixturesPromise: Promise<CrewDemoFixturesModule> | null = null;

function loadDemoFixtures(): Promise<CrewDemoFixturesModule> {
	if (loadedDemoFixtures) return Promise.resolve(loadedDemoFixtures);
	if (!demoFixturesPromise) {
		demoFixturesPromise = import('./crewDemoFixtures')
			.then((mod) => {
				loadedDemoFixtures = mod;
				return mod;
			})
			.catch((err) => {
				demoFixturesPromise = null;
				throw err;
			});
	}
	return demoFixturesPromise;
}

// Monotonic request sequence counters so out-of-order IPC responses never overwrite newer state.
let snapshotReqSeq = 0;
let statusReqSeq = 0;
let taskGraphReqSeq = 0;
let dossierReqSeq = 0;
let federationPeerReqSeq = 0;
let modelEfficacySeq = 0;
let pushbacksReqSeq = 0;
let postureReqSeq = 0;
let postureSaveReqSeq = 0;
let meterReqSeq = 0;
let draftReqSeq = 0;

// Lazy preference hydration state (avoids any top-level localStorage reads at import time).
let preferencesHydrated = false;
const dirtyPreferences = {
	floating: false,
	floatingPosition: false,
	txVisualLayout: false,
	txVisualCollapsed: false,
};

/**
 * Deterministic filter signature for a Model Efficacy request/report so UI views can retain
 * same-filter reports during refreshes while never showing a mismatched-filter report under
 * newly selected filters.
 */
export function buildModelEfficacyFilterKey(params: {
	horizon: CrewAnalyticsHorizon;
	lens: CrewModelEfficacyLens;
	groupVersions: boolean;
	workspaceScope: CrewWorkspaceScope;
	workspaceHash?: string;
}): string {
	return [
		params.horizon,
		params.lens,
		params.groupVersions ? 'grouped' : 'split',
		params.workspaceScope,
		params.workspaceScope === 'all' ? '*' : (params.workspaceHash ?? ''),
	].join('::');
}

const modelEfficacyReportFilterKeys = new WeakMap<CrewModelEfficacyReport, string>();

/** Return the recorded filter signature for a report fetched via `loadModelEfficacy`, if any. */
export function getModelEfficacyReportFilterKey(
	report: CrewModelEfficacyReport | null
): string | null {
	if (!report) return null;
	return modelEfficacyReportFilterKeys.get(report) ?? null;
}

function isCrewChoreographyLayout(value: unknown): value is CrewChoreographyLayout {
	return (
		typeof value === 'string' && (CREW_CHOREOGRAPHY_LAYOUTS as readonly string[]).includes(value)
	);
}

function safeReadStorage(key: string): string | null {
	try {
		return safeStorageGet(key);
	} catch {
		return null;
	}
}

export function readStoredTxVisualLayout(): CrewChoreographyLayout {
	const raw = safeReadStorage(CREW_TX_VISUAL_LAYOUT_KEY);
	return isCrewChoreographyLayout(raw) ? raw : 'score';
}

export function readStoredTxVisualCollapsed(): boolean {
	return safeReadStorage(CREW_TX_VISUAL_COLLAPSED_KEY) === 'true';
}

function readStoredFloating(): boolean {
	return safeReadStorage(CREW_FLOATING_KEY) === 'true';
}

function readStoredFloatPosition(): ModalPosition | null {
	const raw = safeReadStorage(CREW_FLOAT_POS_KEY);
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<ModalPosition>;
		if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
			return { x: parsed.x, y: parsed.y };
		}
	} catch {
		// Ignore malformed stored coordinates.
	}
	return null;
}

function getCrewBridge(): CrewBridge | null {
	if (typeof window === 'undefined') return null;
	return window.maestro?.crew ?? null;
}

function formatErrorMessage(err: unknown, stripIpcPrefix = false): string {
	const raw = err instanceof Error ? err.message : String(err);
	if (!stripIpcPrefix) return raw;
	return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim() || raw;
}

/**
 * Unified typed IPC bridge executor for Crew store actions.
 * Centralizes `window.maestro.crew` availability checks, optional method guards,
 * `try/catch/finally` error formatting, and fallback returns across all Crew actions.
 */
async function withCrewBridge<K extends keyof CrewBridge, R>(
	method: K | null,
	run: (bridge: CrewBridge) => Promise<R>,
	options: {
		fallback: R | (() => R);
		onMissing?: () => void;
		onError?: (err: unknown, message: string) => R | void;
		stripIpcPrefix?: boolean;
		onFinally?: () => void;
	}
): Promise<R> {
	const resolveFallback = (): R =>
		typeof options.fallback === 'function' ? (options.fallback as () => R)() : options.fallback;

	const bridge = getCrewBridge();
	if (!bridge || (method !== null && typeof bridge[method] !== 'function')) {
		options.onMissing?.();
		return resolveFallback();
	}
	try {
		return await run(bridge);
	} catch (err) {
		const message = formatErrorMessage(err, options.stripIpcPrefix);
		const handled = options.onError?.(err, message);
		return handled !== undefined ? handled : resolveFallback();
	} finally {
		options.onFinally?.();
	}
}

export interface CrewStoreState {
	// UI navigation & selections
	activeTab: CrewModalTab;
	selectedTaskId: string | null;
	selectedLiveSessionId: string | null;
	selectedSessionRosterMemberId: string | null;
	selectedPersonaId: string | null;
	dossierModalPersonaId: string | null;
	standupModalOpen: boolean;
	yearbookModalOpen: boolean;
	selectedNodeId: string | null;
	diagramView: CrewDiagramView;
	atStep: number | null;
	workspaceScope: CrewWorkspaceScope;
	workspaceHash: string | undefined;
	sanitizedShareMode: boolean;
	floating: boolean;
	floatingPosition: ModalPosition | null;
	txVisualLayout: CrewChoreographyLayout;
	txVisualCollapsed: boolean;
	sampleRunActive: boolean;
	visibilityPaused: boolean;

	// Local filter & popover state (wired into CrewModal's 5-rung Escape ladder)
	boardFilterQuery: string;
	boardPersonaFilter: string | null;
	rosterFilterQuery: string;
	rosterSquadFilter: string;
	activePokeBubble: CrewPokeBubble | null;

	// Server-backed Crew state
	status: CrewStatusSummary | null;
	roster: CrewPersonaProfile[];
	tasks: CrewTaskSession[];
	graph: CrewGraphModel | null;
	/** Sanitization mode that produced `graph` (`null` for synthetic sample or unloaded). */
	graphSanitized: boolean | null;
	dossier: CrewDossier | null;
	dossierHorizon: CrewContributionHorizon;
	dossierWindowMode: CrewWindowMode;
	userModifiedWorkspaceScope: boolean;
	userModifiedDossierWindowMode: boolean;
	banterHistory: CrewBanterEvent[];
	settings: CrewSettings | null;
	setupReadiness: CrewSetupReadiness | null;
	setupProgress: CrewSetupProgressEvent | null;
	setupValidation: CrewSetupValidationReceipt | null;
	setupPlan: CrewSetupInstallPlan | null;
	chaosDrillReport: CrewChaosDrillReport | null;
	localInferenceProbe: CrewLocalInferenceProbeResult | null;

	// Loading & error states
	loading: boolean;
	graphLoading: boolean;
	dossierLoading: boolean;
	setupLoading: boolean;
	setupInstalling: boolean;
	localInferenceProbing: boolean;
	error: string | null;
	graphError: string | null;
	dossierError: string | null;
	setupError: string | null;
	setupLastOperation: 'install' | 'update' | null;
	setupLastUpdateOpts: CrewSetupUpdateOptions | null;
	setupBannerDismissed: boolean;
	localInferenceError: string | null;

	// UI state mutations
	hydrateStoredPreferences: () => void;
	setActiveTab: (tab: CrewModalTab) => void;
	setSelectedTaskId: (taskId: string | null) => void;
	setSelectedLiveSessionId: (sessionId: string | null) => void;
	setSelectedSessionRosterMemberId: (memberId: string | null) => void;
	setSelectedPersonaId: (personaId: string | null) => void;
	setDossierModalPersonaId: (personaId: string | null) => void;
	setStandupModalOpen: (open: boolean) => void;
	setYearbookModalOpen: (open: boolean) => void;
	setSelectedNodeId: (nodeId: string | null) => void;
	setDiagramView: (view: CrewDiagramView) => void;
	setAtStep: (step: number | null) => void;
	setWorkspaceScope: (scope: CrewWorkspaceScope) => void;
	setWorkspaceHash: (hash: string | undefined) => void;
	setSanitizedShareMode: (enabled: boolean) => void;
	setFloating: (floating: boolean) => void;
	setFloatingPosition: (position: ModalPosition | null) => void;
	setTxVisualLayout: (layout: CrewChoreographyLayout) => void;
	setTxVisualCollapsed: (collapsed: boolean) => void;
	startSampleRun: () => Promise<void>;
	setSampleRunActive: (active: boolean) => void;
	setBoardFilterQuery: (query: string) => void;
	setBoardPersonaFilter: (personaId: string | null) => void;
	setRosterFilterQuery: (query: string) => void;
	setRosterSquadFilter: (squad: string) => void;
	setActivePokeBubble: (bubble: CrewPokeBubble | null) => void;
	setDossierHorizon: (horizon: CrewContributionHorizon) => void;
	setDossierWindowMode: (mode: CrewWindowMode) => void;
	setSetupBannerDismissed: (dismissed: boolean) => void;

	// IPC actions
	loadSnapshot: (options?: { preserveScope?: boolean }) => Promise<void>;
	loadStatus: () => Promise<CrewStatusSummary | null>;
	loadTaskGraph: (taskId: string, atStep?: number | null) => Promise<void>;
	loadDossier: (
		personaId: string,
		horizon?: CrewContributionHorizon,
		windowMode?: CrewWindowMode
	) => Promise<void>;
	refreshHighlight: (
		personaId: string,
		horizon: CrewContributionHorizon,
		ai?: boolean
	) => Promise<void>;
	applyRosterAction: (action: CrewRosterAction) => Promise<CrewPersonaProfile | null>;
	triggerBanter: (
		kind: CrewBanterKind,
		personaId?: string,
		targetPersonaId?: string,
		ai?: boolean,
		userMessage?: string
	) => Promise<CrewBanterEvent | null>;
	loadBanterHistory: (personaId?: string, limit?: number) => Promise<void>;
	loadSettings: () => Promise<void>;
	updateSettings: (patch: CrewSettingsPatch) => Promise<CrewSettings | null>;
	probeLocalInference: (
		req?: CrewLocalInferenceProbeRequest
	) => Promise<CrewLocalInferenceProbeResult | null>;
	exportDiagram: (
		taskId: string,
		format: 'json' | 'mermaid' | 'svg'
	) => Promise<CrewDiagramExportResult | null>;
	exportDossier: (
		personaId: string,
		format?: 'md' | 'json',
		includeBanter?: boolean
	) => Promise<CrewDossierExportResult | null>;
	runChaosDrill: () => Promise<CrewChaosDrillReport | null>;
	forceRefresh: () => Promise<void>;
	setVisibility: (paused: boolean, options?: { skipRefresh?: boolean }) => Promise<void>;

	// Setup actions
	loadSetupStatus: () => Promise<CrewSetupReadiness | null>;
	previewSetupInstall: (
		opts?: Partial<CrewSetupInstallOptions>
	) => Promise<CrewSetupInstallPlan | null>;
	installCrew: (
		opts?: Partial<CrewSetupInstallOptions>
	) => Promise<CrewSetupValidationReceipt | null>;
	updateCrew: (opts?: CrewSetupUpdateOptions) => Promise<CrewSetupValidationReceipt | null>;
	validateCrewSetup: () => Promise<CrewSetupValidationReceipt | null>;
	cancelSetupInstall: () => Promise<boolean>;

	// Phase 6 Control Loop & Watchdog state (CP-07-04)
	activeDraft: CrewSquadDraft | null;
	activeDraftScopeKey: string | null;
	inactiveComposerDrafts: ReadonlyMap<string, CrewSquadDraft>;
	draftLoading: boolean;
	draftError: string | null;
	draftIntentSeq: number;
	pushbacks: CrewPushbackItem[];
	pushbacksLoading: boolean;
	resolvingPushbackId: string | null;
	lastPushbackReceipt: CrewPushbackReceipt | null;
	focusedPushbackId: string | null;
	posture: CrewPostureConfig | null;
	postureLoading: boolean;
	postureSaving: boolean;
	postureError: string | null;
	meterSnapshot: CrewMeterSnapshot | null;

	// Phase 9 Cross-Machine Read-Only Federation Crew Mirror (Floor #7, memory-only)
	federationPeers: CrewFederationPeerSummary[];
	selectedPeerId: string | null;
	federationSnapshot: CrewFederationPeerSnapshot | null;
	federationLoading: boolean;

	// Model Efficacy analytics & desktop-only harness profile overrides (CREW-ME-02 / ME-03)
	modelEfficacy: CrewModelEfficacyReport | null;
	modelEfficacyFilterKey: string | null;
	modelEfficacyLoading: boolean;
	modelEfficacyError: string | null;
	modelEfficacyLens: CrewModelEfficacyLens;
	modelEfficacyHorizon: CrewAnalyticsHorizon;
	modelEfficacyGroupVersions: boolean;
	modelEfficacySubView: CrewModelEfficacySubView;
	modelEfficacyBucketFilter: string;
	modelEfficacyDrawer: CrewModelEfficacyDrawerState | null;
	modelProfileSaving: boolean;

	// Phase 6 Control Loop & Watchdog actions
	switchComposerDraftScope: (scopeKey: string) => void;
	requestDraftSquad: (req: CrewDraftSquadRequest) => Promise<CrewSquadDraft | null>;
	setActiveDraft: (draft: CrewSquadDraft | null) => void;
	setDraftPreamble: (preamble: string) => void;
	clearActiveDraft: () => void;
	loadPushbacks: (includeResolved?: boolean) => Promise<CrewPushbackItem[]>;
	resolvePushback: (req: CrewPushbackResolveRequest) => Promise<CrewPushbackReceipt | null>;
	setFocusedPushbackId: (pushbackId: string | null) => void;
	loadPosture: (workspaceId?: string) => Promise<CrewPostureConfig | null>;
	setPosture: (req: CrewPostureSetRequest) => Promise<CrewPostureConfig | null>;
	loadMeter: () => Promise<CrewMeterSnapshot | null>;
	acknowledgeWatchdogAlert: (req: CrewWatchdogAckRequest) => Promise<boolean>;

	// Phase 9 Federation mirror read-only actions
	loadFederationPeers: () => Promise<CrewFederationPeerSummary[]>;
	selectFederationPeer: (peerId: string | null) => Promise<CrewFederationPeerSnapshot | null>;

	// Model Efficacy actions (CREW-ME-02 / ME-03)
	setModelEfficacyLens: (lens: CrewModelEfficacyLens) => void;
	setModelEfficacyHorizon: (horizon: CrewAnalyticsHorizon) => void;
	setModelEfficacyGroupVersions: (groupVersions: boolean) => void;
	setModelEfficacySubView: (subView: CrewModelEfficacySubView) => void;
	setModelEfficacyBucketFilter: (bucketId: string) => void;
	setModelEfficacyDrawer: (drawer: CrewModelEfficacyDrawerState | null) => void;
	loadModelEfficacy: (
		overrides?: Partial<CrewModelEfficacyRequest>
	) => Promise<CrewModelEfficacyReport | null>;
	updateModelProfile: (
		req: CrewModelProfilePatchRequest
	) => Promise<CrewModelProfileMutationReceipt>;
	resetModelProfile: (
		req: string | CrewModelProfileResetRequest
	) => Promise<CrewModelProfileMutationReceipt>;

	// Event bridge
	handleStateDelta: (delta: CrewStateDelta) => void;
	handleSetupProgress: (event: CrewSetupProgressEvent) => void;
	subscribeToEvents: () => () => void;
}

/**
 * Sanitized Share Mode is a persisted Crew setting (`crew settings set sanitizedShareMode`, or
 * the switch in Crew settings). The store field mirrors it so Export, diagrams, and analytics
 * follow the saved choice; a change reloads the open graph and dossier in the new mode.
 */
function mirrorSanitizedShareModeSetting(
	get: () => CrewStoreState,
	settings: CrewSettings | null | undefined
): void {
	if (!settings || typeof settings.sanitizedShareMode !== 'boolean') return;
	if (get().sanitizedShareMode !== settings.sanitizedShareMode) {
		get().setSanitizedShareMode(settings.sanitizedShareMode);
	}
}

export function crewDraftForScope(
	state: Pick<CrewStoreState, 'activeDraft' | 'activeDraftScopeKey' | 'inactiveComposerDrafts'>,
	scopeKey: string
): CrewSquadDraft | null {
	return state.activeDraftScopeKey === scopeKey
		? state.activeDraft
		: (state.inactiveComposerDrafts.get(scopeKey) ?? null);
}

export const useCrewStore = create<CrewStoreState>((set, get) => ({
	activeTab: 'stage',
	selectedTaskId: null,
	selectedLiveSessionId: null,
	selectedSessionRosterMemberId: null,
	selectedPersonaId: null,
	dossierModalPersonaId: null,
	standupModalOpen: false,
	yearbookModalOpen: false,
	selectedNodeId: null,
	diagramView: 'sequence',
	atStep: null,
	workspaceScope: 'current',
	workspaceHash: undefined,
	sanitizedShareMode: false,
	floating: false,
	floatingPosition: null,
	txVisualLayout: 'score',
	txVisualCollapsed: false,
	sampleRunActive: false,
	visibilityPaused: false,

	boardFilterQuery: '',
	boardPersonaFilter: null,
	rosterFilterQuery: '',
	rosterSquadFilter: 'all',
	activePokeBubble: null,

	status: null,
	roster: [],
	tasks: [],
	graph: null,
	graphSanitized: null,
	dossier: null,
	dossierHorizon: 'week',
	dossierWindowMode: 'rolling',
	userModifiedWorkspaceScope: false,
	userModifiedDossierWindowMode: false,
	banterHistory: [],
	settings: null,
	setupReadiness: null,
	setupProgress: null,
	setupValidation: null,
	setupPlan: null,
	chaosDrillReport: null,
	localInferenceProbe: null,

	loading: false,
	graphLoading: false,
	dossierLoading: false,
	setupLoading: false,
	setupInstalling: false,
	localInferenceProbing: false,
	error: null,
	graphError: null,
	dossierError: null,
	setupError: null,
	setupLastOperation: null,
	setupLastUpdateOpts: null,
	setupBannerDismissed: false,
	localInferenceError: null,

	activeDraft: null,
	activeDraftScopeKey: null,
	inactiveComposerDrafts: new Map(),
	draftLoading: false,
	draftError: null,
	draftIntentSeq: 0,
	pushbacks: [],
	pushbacksLoading: false,
	resolvingPushbackId: null,
	lastPushbackReceipt: null,
	focusedPushbackId: null,
	posture: null,
	postureLoading: false,
	postureSaving: false,
	postureError: null,
	meterSnapshot: null,
	federationPeers: [],
	selectedPeerId: null,
	federationSnapshot: null,
	federationLoading: false,

	modelEfficacy: null,
	modelEfficacyFilterKey: null,
	modelEfficacyLoading: false,
	modelEfficacyError: null,
	modelEfficacyLens: 'domain',
	modelEfficacyHorizon: 'all',
	modelEfficacyGroupVersions: true,
	modelEfficacySubView: 'profiles',
	modelEfficacyBucketFilter: 'all',
	modelEfficacyDrawer: null,
	modelProfileSaving: false,

	hydrateStoredPreferences: () => {
		if (preferencesHydrated) return;
		preferencesHydrated = true;
		set((prev) => ({
			floating: dirtyPreferences.floating ? prev.floating : readStoredFloating(),
			floatingPosition: dirtyPreferences.floatingPosition
				? prev.floatingPosition
				: readStoredFloatPosition(),
			txVisualLayout: dirtyPreferences.txVisualLayout
				? prev.txVisualLayout
				: readStoredTxVisualLayout(),
			txVisualCollapsed: dirtyPreferences.txVisualCollapsed
				? prev.txVisualCollapsed
				: readStoredTxVisualCollapsed(),
		}));
	},

	setActiveTab: (tab) => set({ activeTab: tab }),

	setSelectedLiveSessionId: (sessionId) => set({ selectedLiveSessionId: sessionId }),

	setSelectedSessionRosterMemberId: (memberId) => set({ selectedSessionRosterMemberId: memberId }),

	setSelectedTaskId: (taskId) => {
		set({ selectedTaskId: taskId, selectedNodeId: null, atStep: null });
		if (taskId) {
			void get().loadTaskGraph(taskId, null);
		} else {
			taskGraphReqSeq += 1;
			set({ graph: null, graphSanitized: null, graphLoading: false, graphError: null });
		}
	},

	setSelectedPersonaId: (personaId) => {
		set({ selectedPersonaId: personaId });
		if (personaId) {
			void get().loadDossier(personaId);
		}
	},

	setDossierModalPersonaId: (personaId) => {
		set({ dossierModalPersonaId: personaId });
		if (personaId) {
			void get().loadDossier(personaId);
		}
	},

	setStandupModalOpen: (open) => {
		set({ standupModalOpen: open });
	},

	setYearbookModalOpen: (open) => {
		set({ yearbookModalOpen: open });
	},

	setSelectedNodeId: (nodeId) => set({ selectedNodeId: nodeId }),

	setDiagramView: (view) => set({ diagramView: view }),

	setAtStep: (step) => {
		const state = get();
		set({ atStep: step });
		if (state.sampleRunActive) {
			if (loadedDemoFixtures) {
				set({ graph: loadedDemoFixtures.buildSampleCrewGraph(step) });
				return;
			}
			const reqSeq = ++taskGraphReqSeq;
			void loadDemoFixtures().then((fixtures) => {
				if (reqSeq !== taskGraphReqSeq || !get().sampleRunActive) return;
				set({ graph: fixtures.buildSampleCrewGraph(get().atStep) });
			});
			return;
		}
		if (state.selectedTaskId) {
			void get().loadTaskGraph(state.selectedTaskId, step);
		}
	},

	setWorkspaceScope: (scope) => {
		const prev = get();
		snapshotReqSeq += 1;
		statusReqSeq += 1;
		taskGraphReqSeq += 1;
		dossierReqSeq += 1;
		modelEfficacySeq += 1;
		pushbacksReqSeq += 1;
		meterReqSeq += 1;
		set({
			workspaceScope: scope,
			userModifiedWorkspaceScope: true,
			selectedNodeId: null,
			atStep: null,
			graph: prev.sampleRunActive ? prev.graph : null,
			graphSanitized: prev.sampleRunActive ? prev.graphSanitized : null,
			graphLoading: false,
			graphError: null,
			dossier: null,
			dossierLoading: false,
			dossierError: null,
			pushbacks: [],
			pushbacksLoading: false,
			meterSnapshot: null,
			modelEfficacy: prev.activeTab === 'models' ? prev.modelEfficacy : null,
			modelEfficacyFilterKey: prev.activeTab === 'models' ? prev.modelEfficacyFilterKey : null,
			modelEfficacyLoading: false,
			modelEfficacyError: null,
		});
		void get().loadSnapshot({ preserveScope: true });
		const state = get();
		const dossierId = state.dossierModalPersonaId ?? state.selectedPersonaId;
		if (dossierId) {
			void get().loadDossier(dossierId);
		}
		if (state.activeTab === 'models') {
			void get().loadModelEfficacy();
		}
		void get().loadPushbacks();
		void get().loadMeter();
	},

	setWorkspaceHash: (hash) => {
		if (get().workspaceHash === hash) return;
		const prevState = get();
		const activeTab = prevState.activeTab;
		const isCurrentScope = prevState.workspaceScope === 'current';
		modelEfficacySeq += 1;
		postureReqSeq += 1;
		if (isCurrentScope) {
			snapshotReqSeq += 1;
			statusReqSeq += 1;
			taskGraphReqSeq += 1;
			dossierReqSeq += 1;
			pushbacksReqSeq += 1;
			meterReqSeq += 1;
		}
		set((prev) => ({
			workspaceHash: hash,
			posture: null,
			postureLoading: false,
			postureError: null,
			...(isCurrentScope
				? {
						status: null,
						tasks: [],
						selectedTaskId: prev.sampleRunActive ? prev.selectedTaskId : null,
						selectedNodeId: prev.sampleRunActive ? prev.selectedNodeId : null,
						atStep: prev.sampleRunActive ? prev.atStep : null,
						graph: prev.sampleRunActive ? prev.graph : null,
						graphSanitized: prev.sampleRunActive ? prev.graphSanitized : null,
						graphLoading: false,
						graphError: null,
						dossier: null,
						dossierLoading: false,
						dossierError: null,
						pushbacks: [],
						pushbacksLoading: false,
						meterSnapshot: null,
					}
				: {}),
			modelEfficacy: activeTab === 'models' ? prev.modelEfficacy : null,
			modelEfficacyFilterKey: activeTab === 'models' ? prev.modelEfficacyFilterKey : null,
			modelEfficacyLoading: false,
			modelEfficacyError: null,
		}));
		if (isCurrentScope) {
			const dossierId = get().dossierModalPersonaId ?? get().selectedPersonaId;
			if (dossierId) {
				void get().loadDossier(dossierId);
			}
		}
		if (activeTab === 'models') {
			void get().loadModelEfficacy();
		}
	},

	setSanitizedShareMode: (enabled) => {
		const prev = get();
		const modeChanged = prev.sanitizedShareMode !== enabled;
		const incompatibleDossier = prev.dossier !== null && prev.dossier.sanitized !== enabled;
		const incompatibleGraph =
			!prev.sampleRunActive &&
			prev.graph !== null &&
			(enabled ? prev.graphSanitized !== true : prev.graphSanitized === true);
		if (modeChanged || incompatibleDossier || incompatibleGraph) {
			taskGraphReqSeq += 1;
			dossierReqSeq += 1;
		}
		set({
			sanitizedShareMode: enabled,
			...(modeChanged || incompatibleGraph
				? {
						graph: prev.sampleRunActive ? prev.graph : null,
						graphSanitized: prev.sampleRunActive ? prev.graphSanitized : null,
						graphLoading: false,
						graphError: null,
					}
				: {}),
			...(modeChanged || incompatibleDossier
				? {
						dossier: null,
						dossierLoading: false,
						dossierError: null,
					}
				: {}),
		});
		const state = get();
		if (!state.sampleRunActive && state.selectedTaskId) {
			void get().loadTaskGraph(state.selectedTaskId, state.atStep);
		}
		const dossierId = state.dossierModalPersonaId ?? state.selectedPersonaId;
		if (dossierId) {
			void get().loadDossier(dossierId);
		}
	},

	setFloating: (floating) => {
		dirtyPreferences.floating = true;
		safeStorageSet(CREW_FLOATING_KEY, String(floating));
		set({ floating });
	},

	setFloatingPosition: (position) => {
		dirtyPreferences.floatingPosition = true;
		if (position) {
			safeStorageSet(CREW_FLOAT_POS_KEY, JSON.stringify(position));
		}
		set({ floatingPosition: position });
	},

	setTxVisualLayout: (layout) => {
		dirtyPreferences.txVisualLayout = true;
		const validated: CrewChoreographyLayout = isCrewChoreographyLayout(layout) ? layout : 'score';
		safeStorageSet(CREW_TX_VISUAL_LAYOUT_KEY, validated);
		set({ txVisualLayout: validated });
	},

	setTxVisualCollapsed: (collapsed) => {
		dirtyPreferences.txVisualCollapsed = true;
		safeStorageSet(CREW_TX_VISUAL_COLLAPSED_KEY, String(collapsed));
		set({ txVisualCollapsed: collapsed });
	},

	startSampleRun: async () => {
		const reqSeq = ++taskGraphReqSeq;
		set({
			sampleRunActive: true,
			selectedTaskId: SAMPLE_TASK_ID,
			atStep: null,
			selectedNodeId: null,
			graphLoading: !loadedDemoFixtures,
			graphError: null,
		});
		try {
			const fixtures = await loadDemoFixtures();
			if (reqSeq !== taskGraphReqSeq || !get().sampleRunActive) return;
			const sampleTask = fixtures.buildSampleCrewTask();
			set({
				sampleRunActive: true,
				selectedTaskId: sampleTask.taskId,
				graph: fixtures.buildSampleCrewGraph(get().atStep),
				graphSanitized: null,
				graphLoading: false,
				graphError: null,
			});
		} catch (err) {
			if (reqSeq !== taskGraphReqSeq || !get().sampleRunActive) return;
			set({
				graphLoading: false,
				graphError: formatErrorMessage(err),
			});
		}
	},

	setSampleRunActive: (active) => {
		if (active) {
			if (loadedDemoFixtures) {
				taskGraphReqSeq += 1;
				const sampleTask = loadedDemoFixtures.buildSampleCrewTask();
				set({
					sampleRunActive: true,
					selectedTaskId: sampleTask.taskId,
					atStep: null,
					selectedNodeId: null,
					graph: loadedDemoFixtures.buildSampleCrewGraph(null),
					graphSanitized: null,
					graphLoading: false,
					graphError: null,
				});
				return;
			}
			void get().startSampleRun();
		} else {
			taskGraphReqSeq += 1;
			const tasks = get().tasks;
			const firstRealId = tasks[0]?.taskId ?? null;
			set({
				sampleRunActive: false,
				selectedTaskId: firstRealId,
				atStep: null,
				selectedNodeId: null,
				graph: null,
				graphSanitized: null,
				graphLoading: false,
				graphError: null,
			});
			if (firstRealId) {
				void get().loadTaskGraph(firstRealId, null);
			}
		}
	},

	setBoardFilterQuery: (query) => set({ boardFilterQuery: query }),
	setBoardPersonaFilter: (personaId) => set({ boardPersonaFilter: personaId }),
	setRosterFilterQuery: (query) => set({ rosterFilterQuery: query }),
	setRosterSquadFilter: (squad) => set({ rosterSquadFilter: squad }),
	setActivePokeBubble: (bubble) => set({ activePokeBubble: bubble }),

	setDossierHorizon: (horizon) => {
		set({ dossierHorizon: horizon });
		const state = get();
		const target = state.dossierModalPersonaId ?? state.selectedPersonaId;
		if (target) {
			void get().loadDossier(target, horizon, state.dossierWindowMode);
		}
	},

	setDossierWindowMode: (mode) => {
		set({ dossierWindowMode: mode, userModifiedDossierWindowMode: true });
		const state = get();
		const target = state.dossierModalPersonaId ?? state.selectedPersonaId;
		if (target) {
			void get().loadDossier(target, state.dossierHorizon, mode);
		}
	},

	setSetupBannerDismissed: (dismissed) => set({ setupBannerDismissed: dismissed }),

	loadSnapshot: async (options) => {
		const reqSeq = ++snapshotReqSeq;
		const {
			workspaceScope: initialScope,
			workspaceHash,
			selectedTaskId,
			sampleRunActive,
			settings: existingSettings,
		} = get();
		const shouldHydrateSettings = existingSettings === null && options?.preserveScope !== true;

		await withCrewBridge(
			null,
			async (bridge) => {
				set({ loading: true, error: null });
				const [initialStatus, initialRoster, initialTasks, settings, banterHistory] =
					await Promise.all([
						bridge.getStatus({ workspaceScope: initialScope, workspaceHash }),
						bridge.getRoster({ workspaceScope: initialScope, workspaceHash }),
						bridge.listTasks({ workspaceScope: initialScope, workspaceHash, limit: 50 }),
						bridge.getSettings(),
						bridge.getBanterHistory({ limit: 25 }),
					]);
				if (reqSeq !== snapshotReqSeq) return;

				let status = initialStatus;
				let roster = initialRoster;
				let tasks = initialTasks;

				let effectiveScope = initialScope;
				let hydratedScope = false;
				let hydratedWindowMode: CrewWindowMode | undefined;
				if (shouldHydrateSettings && settings) {
					const liveBeforeHydrate = get();
					if (
						!liveBeforeHydrate.userModifiedWorkspaceScope &&
						(settings.workspaceScope === 'all' || settings.workspaceScope === 'current')
					) {
						effectiveScope = settings.workspaceScope;
						hydratedScope = true;
					}
					if (
						!liveBeforeHydrate.userModifiedDossierWindowMode &&
						(settings.defaultWindowMode === 'calendar' || settings.defaultWindowMode === 'rolling')
					) {
						hydratedWindowMode = settings.defaultWindowMode;
					}
					if (effectiveScope !== initialScope) {
						const reScopedHash = get().workspaceHash;
						[status, roster, tasks] = await Promise.all([
							bridge.getStatus({ workspaceScope: effectiveScope, workspaceHash: reScopedHash }),
							bridge.getRoster({ workspaceScope: effectiveScope, workspaceHash: reScopedHash }),
							bridge.listTasks({
								workspaceScope: effectiveScope,
								workspaceHash: reScopedHash,
								limit: 50,
							}),
						]);
						if (reqSeq !== snapshotReqSeq) return;
					}
				}

				const liveState = get();
				statusReqSeq += 1;
				const effectiveSelectedTaskId = liveState.sampleRunActive
					? liveState.selectedTaskId
					: selectedTaskId && tasks.some((t) => t.taskId === selectedTaskId)
						? selectedTaskId
						: (tasks[0]?.taskId ?? null);

				set((prev) => {
					const syncedDossier =
						prev.dossier && !prev.dossier.sanitized && !prev.sanitizedShareMode
							? (() => {
									const refreshed = roster.find(
										(p) => p.id.toLowerCase() === prev.dossier!.profile.id.toLowerCase()
									);
									return refreshed ? { ...prev.dossier, profile: refreshed } : prev.dossier;
								})()
							: prev.dossier;
					return {
						status,
						roster,
						dossier: syncedDossier,
						tasks,
						settings,
						...(hydratedScope && !prev.userModifiedWorkspaceScope
							? { workspaceScope: effectiveScope }
							: {}),
						...(hydratedWindowMode && !prev.userModifiedDossierWindowMode
							? { dossierWindowMode: hydratedWindowMode }
							: {}),
						banterHistory,
						selectedTaskId: effectiveSelectedTaskId,
						loading: false,
						error: null,
					};
				});
				mirrorSanitizedShareModeSetting(get, settings);

				if (!sampleRunActive && !get().sampleRunActive && effectiveSelectedTaskId) {
					await get().loadTaskGraph(effectiveSelectedTaskId, get().atStep);
				} else if (!sampleRunActive && !get().sampleRunActive) {
					taskGraphReqSeq += 1;
					set({ graph: null, graphSanitized: null, graphLoading: false, graphError: null });
				}
			},
			{
				fallback: undefined,
				onMissing: () => set({ loading: false }),
				onError: (_err, message) => {
					if (reqSeq !== snapshotReqSeq) return;
					set({ loading: false, error: message });
				},
			}
		);
	},

	loadStatus: async () => {
		const reqSeq = ++statusReqSeq;
		return withCrewBridge(
			'getStatus',
			async (bridge) => {
				const status = await bridge.getStatus({
					workspaceScope: get().workspaceScope,
					workspaceHash: get().workspaceHash,
				});
				if (reqSeq !== statusReqSeq) return get().status;
				set({ status });
				return status;
			},
			{
				fallback: null,
				onError: () => get().status,
			}
		);
	},

	loadTaskGraph: async (taskId, atStep) => {
		if (get().sampleRunActive && taskId === SAMPLE_TASK_ID) {
			const reqSeq = ++taskGraphReqSeq;
			const fixtures = await loadDemoFixtures();
			if (reqSeq !== taskGraphReqSeq || !get().sampleRunActive) return;
			set({
				graph: fixtures.buildSampleCrewGraph(atStep ?? null),
				graphSanitized: null,
				graphLoading: false,
				graphError: null,
			});
			return;
		}
		const reqSeq = ++taskGraphReqSeq;
		const reqSanitized = get().sanitizedShareMode;
		const effectiveStep = atStep === undefined ? get().atStep : atStep;

		await withCrewBridge(
			null,
			async (bridge) => {
				const prev = get();
				const clearIncompatibleGraph =
					!prev.sampleRunActive &&
					prev.graph !== null &&
					(reqSanitized ? prev.graphSanitized !== true : prev.graphSanitized === true);
				set({
					graphLoading: true,
					graphError: null,
					...(clearIncompatibleGraph ? { graph: null, graphSanitized: null } : {}),
				});
				const graph = await bridge.getTaskGraph({
					taskId,
					atStep: effectiveStep ?? undefined,
					sanitized: reqSanitized,
				});
				if (reqSeq !== taskGraphReqSeq || get().sanitizedShareMode !== reqSanitized) return;
				set({ graph, graphSanitized: reqSanitized, graphLoading: false, graphError: null });
			},
			{
				fallback: undefined,
				onError: (_err, message) => {
					if (reqSeq !== taskGraphReqSeq) return;
					set({ graphLoading: false, graphError: message });
				},
			}
		);
	},

	loadDossier: async (personaId, horizon, windowMode) => {
		const reqSeq = ++dossierReqSeq;
		const state = get();
		const nextHorizon = horizon ?? state.dossierHorizon;
		const nextMode = windowMode ?? state.dossierWindowMode;

		await withCrewBridge(
			null,
			async (bridge) => {
				const clearIncompatibleDossier =
					state.dossier !== null &&
					(state.dossier.profile.id !== personaId ||
						state.dossier.sanitized !== state.sanitizedShareMode);
				set({
					dossierLoading: true,
					dossierError: null,
					...(clearIncompatibleDossier ? { dossier: null } : {}),
				});
				const dossier = await bridge.getDossier({
					personaId,
					horizon: nextHorizon,
					windowMode: nextMode,
					workspaceScope: state.workspaceScope,
					workspaceHash: state.workspaceHash,
					sanitized: state.sanitizedShareMode,
				});
				if (reqSeq !== dossierReqSeq) return;
				set({
					dossier,
					dossierHorizon: nextHorizon,
					dossierWindowMode: nextMode,
					dossierLoading: false,
					dossierError: null,
				});
			},
			{
				fallback: undefined,
				onError: (_err, message) => {
					if (reqSeq !== dossierReqSeq) return;
					set({ dossierLoading: false, dossierError: message });
				},
			}
		);
	},

	refreshHighlight: async (personaId, horizon, ai = false) => {
		const state = get();
		const reqWindowMode = state.dossierWindowMode;
		const reqWorkspaceScope = state.workspaceScope;
		const reqWorkspaceHash = state.workspaceHash;
		const reqSanitized = state.sanitizedShareMode;

		await withCrewBridge(
			null,
			async (bridge) => {
				const updated = await bridge.refreshHighlight({
					personaId,
					horizon,
					windowMode: reqWindowMode,
					ai,
					workspaceScope: reqWorkspaceScope,
					workspaceHash: reqWorkspaceHash,
					sanitized: reqSanitized,
				});
				set((prev) => {
					if (
						!prev.dossier ||
						prev.dossier.profile.id !== personaId ||
						prev.dossierWindowMode !== reqWindowMode ||
						prev.workspaceScope !== reqWorkspaceScope ||
						prev.workspaceHash !== reqWorkspaceHash ||
						prev.sanitizedShareMode !== reqSanitized ||
						(updated.windowMode && updated.windowMode !== prev.dossierWindowMode)
					) {
						return prev;
					}
					return {
						dossier: {
							...prev.dossier,
							highlights: {
								...prev.dossier.highlights,
								[horizon]: updated,
							},
						},
					};
				});
			},
			{
				fallback: undefined,
				onError: (_err, message) => {
					const curr = get();
					if (
						curr.dossier?.profile.id === personaId &&
						curr.dossierWindowMode === reqWindowMode &&
						curr.workspaceScope === reqWorkspaceScope &&
						curr.workspaceHash === reqWorkspaceHash &&
						curr.sanitizedShareMode === reqSanitized
					) {
						set({ dossierError: message });
					}
				},
			}
		);
	},

	applyRosterAction: async (action) =>
		withCrewBridge(
			null,
			async (bridge) => {
				const state = get();
				const enrichedAction: CrewRosterAction =
					action.action === 'pinHighlight'
						? {
								...action,
								windowMode: action.windowMode ?? state.dossierWindowMode,
								workspaceScope: action.workspaceScope ?? state.workspaceScope,
								workspaceHash: action.workspaceHash ?? state.workspaceHash,
								workspaceScopeKey:
									action.workspaceScopeKey ??
									(state.workspaceScope === 'all' ? 'all' : (state.workspaceHash ?? 'current')),
							}
						: action;
				const updatedProfile = await bridge.applyRosterAction(enrichedAction);
				let shouldReloadSanitizedDossier = false;
				set((prev) => {
					const matchesOpenDossier =
						prev.dossier !== null && prev.dossier.profile.id === updatedProfile.id;
					const isSanitizedDossier = Boolean(prev.dossier?.sanitized || prev.sanitizedShareMode);
					if (matchesOpenDossier && isSanitizedDossier) {
						shouldReloadSanitizedDossier = true;
					}
					return {
						roster: prev.roster.some((p) => p.id === updatedProfile.id)
							? prev.roster.map((p) => (p.id === updatedProfile.id ? updatedProfile : p))
							: [...prev.roster, updatedProfile],
						dossier:
							matchesOpenDossier && !isSanitizedDossier
								? { ...prev.dossier!, profile: updatedProfile }
								: prev.dossier,
					};
				});
				if (
					action.action === 'kudos' ||
					action.action === 'pinHighlight' ||
					shouldReloadSanitizedDossier
				) {
					const targetId = get().dossierModalPersonaId ?? get().selectedPersonaId;
					if (targetId === action.personaId) {
						void get().loadDossier(targetId);
					}
				}
				return updatedProfile;
			},
			{
				fallback: null,
				onError: (_err, message) => {
					set({ error: message });
				},
			}
		),

	triggerBanter: async (kind, personaId, targetPersonaId, ai = false, userMessage) =>
		withCrewBridge(
			null,
			async (bridge) => {
				const event = await bridge.triggerBanter({
					kind,
					personaId,
					targetPersonaId,
					workspaceHash: get().workspaceHash,
					ai,
					...(userMessage ? { userMessage } : {}),
				});
				set((prev) => ({
					banterHistory: [event, ...prev.banterHistory].slice(0, 50),
				}));
				if (kind === 'poke') {
					const profile = get().roster.find((p) => p.id === event.personaId);
					set({
						activePokeBubble: {
							personaId: event.personaId,
							displayName: profile?.displayName ?? event.personaId,
							text: event.reply,
							createdAtMs: event.createdAtMs,
						},
					});
				}
				return event;
			},
			{
				fallback: null,
				onError: (_err, message) => {
					set({ error: message });
				},
			}
		),

	loadBanterHistory: async (personaId, limit = 25) => {
		await withCrewBridge(
			null,
			async (bridge) => {
				const history = await bridge.getBanterHistory({ personaId, limit });
				set({ banterHistory: history });
			},
			{ fallback: undefined }
		);
	},

	loadSettings: async () => {
		await withCrewBridge(
			null,
			async (bridge) => {
				const settings = await bridge.getSettings();
				const prev = get();
				const isInitialHydration = prev.settings === null;
				const shouldHydrateScope =
					isInitialHydration &&
					!prev.userModifiedWorkspaceScope &&
					(settings.workspaceScope === 'all' || settings.workspaceScope === 'current');
				const shouldHydrateWindowMode =
					isInitialHydration &&
					!prev.userModifiedDossierWindowMode &&
					(settings.defaultWindowMode === 'calendar' || settings.defaultWindowMode === 'rolling');
				const nextScope = shouldHydrateScope ? settings.workspaceScope : prev.workspaceScope;
				const nextWindowMode = shouldHydrateWindowMode
					? settings.defaultWindowMode
					: prev.dossierWindowMode;
				const scopeChanged = nextScope !== prev.workspaceScope;
				const windowModeChanged = nextWindowMode !== prev.dossierWindowMode;

				if (scopeChanged) {
					snapshotReqSeq += 1;
					statusReqSeq += 1;
					taskGraphReqSeq += 1;
					dossierReqSeq += 1;
					modelEfficacySeq += 1;
					pushbacksReqSeq += 1;
					meterReqSeq += 1;
				} else if (windowModeChanged) {
					dossierReqSeq += 1;
				}

				set((current) => ({
					settings,
					...(shouldHydrateScope ? { workspaceScope: nextScope } : {}),
					...(shouldHydrateWindowMode ? { dossierWindowMode: nextWindowMode } : {}),
					...(scopeChanged
						? {
								status: null,
								tasks: [],
								selectedTaskId: current.sampleRunActive ? current.selectedTaskId : null,
								selectedNodeId: current.sampleRunActive ? current.selectedNodeId : null,
								atStep: current.sampleRunActive ? current.atStep : null,
								graph: current.sampleRunActive ? current.graph : null,
								graphSanitized: current.sampleRunActive ? current.graphSanitized : null,
								graphLoading: false,
								graphError: null,
								dossier: null,
								dossierLoading: false,
								dossierError: null,
								pushbacks: [],
								pushbacksLoading: false,
								meterSnapshot: null,
								modelEfficacy: current.activeTab === 'models' ? current.modelEfficacy : null,
								modelEfficacyFilterKey:
									current.activeTab === 'models' ? current.modelEfficacyFilterKey : null,
								modelEfficacyLoading: false,
								modelEfficacyError: null,
							}
						: windowModeChanged
							? {
									dossier: null,
									dossierLoading: false,
									dossierError: null,
								}
							: {}),
				}));
				mirrorSanitizedShareModeSetting(get, settings);

				const next = get();
				const dossierId = next.dossierModalPersonaId ?? next.selectedPersonaId;
				if (scopeChanged) {
					void next.loadSnapshot({ preserveScope: true });
					if (dossierId) {
						void next.loadDossier(dossierId);
					}
					if (next.activeTab === 'models') {
						void next.loadModelEfficacy();
					}
					void next.loadPushbacks();
					void next.loadMeter();
				} else if (windowModeChanged && dossierId) {
					void next.loadDossier(dossierId, next.dossierHorizon, nextWindowMode);
				}
			},
			{ fallback: undefined }
		);
	},

	updateSettings: async (patch) =>
		withCrewBridge(
			null,
			async (bridge) => {
				const prev = get();
				const updated = await bridge.updateSettings(patch);
				const scopeChanged = updated.workspaceScope !== prev.workspaceScope;
				const windowModeChanged = updated.defaultWindowMode !== prev.dossierWindowMode;
				if (scopeChanged) {
					taskGraphReqSeq += 1;
					dossierReqSeq += 1;
					modelEfficacySeq += 1;
					pushbacksReqSeq += 1;
					meterReqSeq += 1;
				} else if (windowModeChanged) {
					dossierReqSeq += 1;
				}
				set((current) => ({
					settings: updated,
					workspaceScope: updated.workspaceScope,
					dossierWindowMode: updated.defaultWindowMode,
					...(scopeChanged
						? {
								selectedNodeId: null,
								atStep: null,
								graph: current.sampleRunActive ? current.graph : null,
								graphSanitized: current.sampleRunActive ? current.graphSanitized : null,
								graphLoading: false,
								graphError: null,
								dossier: null,
								dossierLoading: false,
								dossierError: null,
								pushbacks: [],
								pushbacksLoading: false,
								meterSnapshot: null,
								modelEfficacy: current.activeTab === 'models' ? current.modelEfficacy : null,
								modelEfficacyFilterKey:
									current.activeTab === 'models' ? current.modelEfficacyFilterKey : null,
								modelEfficacyLoading: false,
								modelEfficacyError: null,
							}
						: windowModeChanged
							? {
									dossier: null,
									dossierLoading: false,
									dossierError: null,
								}
							: {}),
				}));
				mirrorSanitizedShareModeSetting(get, updated);
				const next = get();
				const dossierId = next.dossierModalPersonaId ?? next.selectedPersonaId;
				if (scopeChanged) {
					void next.loadSnapshot({ preserveScope: true });
					if (dossierId) {
						void next.loadDossier(dossierId);
					}
					if (next.activeTab === 'models') {
						void next.loadModelEfficacy();
					}
					void next.loadPushbacks();
					void next.loadMeter();
				} else if (windowModeChanged && dossierId) {
					void next.loadDossier(dossierId, next.dossierHorizon, updated.defaultWindowMode);
				}
				return updated;
			},
			{
				fallback: null,
				onError: (_err, message) => {
					set({ error: message });
				},
			}
		),

	exportDiagram: async (taskId, format) =>
		withCrewBridge(
			null,
			(bridge) =>
				bridge.exportDiagram({
					taskId,
					view: get().diagramView,
					format,
					atStep: get().atStep ?? undefined,
					sanitized: get().sanitizedShareMode,
				}),
			{
				fallback: null,
				onError: (_err, message) => {
					set({ graphError: message });
				},
			}
		),

	exportDossier: async (personaId, format = 'md', includeBanter = false) =>
		withCrewBridge(
			null,
			(bridge) => {
				const state = get();
				return bridge.exportDossier({
					personaId,
					horizon: state.dossierHorizon,
					windowMode: state.dossierWindowMode,
					workspaceScope: state.workspaceScope,
					workspaceHash: state.workspaceHash,
					format,
					includeBanter,
					sanitized: state.sanitizedShareMode,
				});
			},
			{
				fallback: null,
				onError: (_err, message) => {
					set({ dossierError: message });
				},
			}
		),

	runChaosDrill: async () =>
		withCrewBridge(
			null,
			async (bridge) => {
				const report = await bridge.runChaosDrill();
				set({ chaosDrillReport: report });
				return report;
			},
			{
				fallback: null,
				onError: (_err, message) => {
					set({ error: message });
				},
			}
		),

	probeLocalInference: async (req) =>
		withCrewBridge(
			'probeLocalInference',
			async (bridge) => {
				set({ localInferenceProbing: true, localInferenceError: null });
				const result = await bridge.probeLocalInference!(req);
				set({
					localInferenceProbe: result,
					localInferenceProbing: false,
					localInferenceError: result.reachable ? null : (result.error ?? null),
				});
				return result;
			},
			{
				fallback: null,
				stripIpcPrefix: true,
				onError: (_err, message) => {
					set({
						localInferenceProbe: null,
						localInferenceProbing: false,
						localInferenceError: message,
					});
				},
			}
		),

	forceRefresh: async () => {
		await withCrewBridge(
			null,
			async (bridge) => {
				set({ loading: true, error: null });
				await bridge.refresh();
				await get().loadSnapshot();
				if (get().activeTab === 'models') {
					await get().loadModelEfficacy();
				}
			},
			{
				fallback: undefined,
				onError: (_err, message) => {
					set({ loading: false, error: message });
				},
			}
		);
	},

	setVisibility: async (paused, options) => {
		const wasPaused = get().visibilityPaused;
		set({ visibilityPaused: paused });
		const dispatched = await withCrewBridge(
			'setVisibility',
			async (bridge) => {
				await bridge.setVisibility!({ paused });
				return true;
			},
			{ fallback: false }
		);
		if (!dispatched) return;
		if (wasPaused && !paused && !get().visibilityPaused && options?.skipRefresh !== true) {
			// Refresh stale caches upon resuming from hidden/blurred visibility pause.
			const state = get();
			void state.loadSnapshot({ preserveScope: true });
			const dossierId = state.dossierModalPersonaId ?? state.selectedPersonaId;
			if (dossierId) {
				void state.loadDossier(dossierId);
			}
			if (state.activeTab === 'models') {
				void state.loadModelEfficacy();
			}
			void state.loadPushbacks();
			void state.loadMeter();
		}
	},

	loadSetupStatus: async () =>
		withCrewBridge(
			'getSetupStatus',
			async (bridge) => {
				set({ setupLoading: true, setupError: null });
				const readiness = await bridge.getSetupStatus!();
				set({ setupReadiness: readiness, setupLoading: false, setupError: null });
				return readiness;
			},
			{
				fallback: null,
				stripIpcPrefix: true,
				onError: (_err, message) => {
					set({ setupLoading: false, setupError: message });
				},
			}
		),

	previewSetupInstall: async (opts) =>
		withCrewBridge(
			'previewSetupInstall',
			async (bridge) => {
				set({ setupLoading: true, setupError: null });
				const plan = await bridge.previewSetupInstall!(opts);
				set({ setupPlan: plan, setupLoading: false, setupError: null });
				return plan;
			},
			{
				fallback: null,
				stripIpcPrefix: true,
				onError: (_err, message) => {
					set({ setupLoading: false, setupError: message });
				},
			}
		),

	installCrew: async (opts) =>
		withCrewBridge(
			'installCrew',
			async (bridge) => {
				set({
					setupInstalling: true,
					setupError: null,
					setupLastOperation: 'install',
					setupLastUpdateOpts: null,
					setupBannerDismissed: false,
				});
				const receipt = await bridge.installCrew!(opts);
				set({
					setupValidation: receipt,
					setupReadiness: receipt.readiness,
					setupInstalling: false,
					setupError: receipt.passed ? null : receipt.summary,
					...(receipt.passed ? { setupLastOperation: null } : {}),
				});
				void get().loadSnapshot();
				return receipt;
			},
			{
				fallback: null,
				stripIpcPrefix: true,
				onError: (_err, message) => {
					set({ setupInstalling: false, setupError: message });
				},
			}
		),

	updateCrew: async (opts) =>
		withCrewBridge(
			'updateCrew',
			async (bridge) => {
				set({
					setupInstalling: true,
					setupError: null,
					setupLastOperation: 'update',
					setupLastUpdateOpts: opts ? { ...opts } : null,
					setupBannerDismissed: false,
				});
				const receipt = await bridge.updateCrew!(opts);
				set({
					setupValidation: receipt,
					setupReadiness: receipt.readiness,
					setupInstalling: false,
					setupError: receipt.passed ? null : receipt.summary,
					...(receipt.passed ? { setupLastOperation: null, setupLastUpdateOpts: null } : {}),
				});
				void get().loadSnapshot();
				return receipt;
			},
			{
				fallback: null,
				stripIpcPrefix: true,
				onError: (_err, message) => {
					set({ setupInstalling: false, setupError: message });
				},
			}
		),

	validateCrewSetup: async () =>
		withCrewBridge(
			'validateCrewSetup',
			async (bridge) => {
				set({ setupLoading: true, setupError: null });
				const receipt = await bridge.validateCrewSetup!();
				set({
					setupValidation: receipt,
					setupReadiness: receipt.readiness,
					setupLoading: false,
					setupError: receipt.passed ? null : receipt.summary,
				});
				return receipt;
			},
			{
				fallback: null,
				stripIpcPrefix: true,
				onError: (_err, message) => {
					set({ setupLoading: false, setupError: message });
				},
			}
		),

	cancelSetupInstall: async () =>
		withCrewBridge(
			'cancelSetupInstall',
			async (bridge) => {
				const res = await bridge.cancelSetupInstall!();
				if (res.cancelled) {
					set({ setupInstalling: false });
				}
				return res.cancelled;
			},
			{ fallback: false }
		),

	// Phase 6 Control Loop & Watchdog actions
	switchComposerDraftScope: (scopeKey) => {
		const state = get();
		if (scopeKey === state.activeDraftScopeKey) return;

		const inactiveComposerDrafts = new Map(state.inactiveComposerDrafts);
		if (state.activeDraftScopeKey && state.activeDraft) {
			inactiveComposerDrafts.set(state.activeDraftScopeKey, state.activeDraft);
		}
		const activeDraft = inactiveComposerDrafts.get(scopeKey) ?? null;
		inactiveComposerDrafts.delete(scopeKey);

		set({
			activeDraftScopeKey: scopeKey,
			inactiveComposerDrafts,
			activeDraft,
			draftLoading: false,
			draftError: null,
			draftIntentSeq: ++draftReqSeq,
		});
	},

	requestDraftSquad: async (req) => {
		const reqSeq = ++draftReqSeq;
		return withCrewBridge(
			'draftSquad',
			async (bridge) => {
				set({ draftLoading: true, draftError: null, draftIntentSeq: reqSeq });
				const draft = await bridge.draftSquad!({
					workspaceHash: get().workspaceHash,
					...req,
				});
				if (reqSeq !== draftReqSeq) return null;
				set({ activeDraft: draft, draftLoading: false, draftError: null });
				return draft;
			},
			{
				fallback: null,
				onMissing: () => set({ draftLoading: false, draftError: null, draftIntentSeq: reqSeq }),
				onError: (_err, message) => {
					if (reqSeq !== draftReqSeq) return null;
					set({ activeDraft: null, draftLoading: false, draftError: message });
					return null;
				},
			}
		);
	},

	setActiveDraft: (draft) => {
		const nextSeq = ++draftReqSeq;
		set({ activeDraft: draft, draftLoading: false, draftError: null, draftIntentSeq: nextSeq });
	},

	setDraftPreamble: (preamble) =>
		set((state) => (state.activeDraft ? { activeDraft: { ...state.activeDraft, preamble } } : {})),

	clearActiveDraft: () => {
		const nextSeq = ++draftReqSeq;
		set({ activeDraft: null, draftLoading: false, draftError: null, draftIntentSeq: nextSeq });
	},

	loadPushbacks: async (includeResolved = false) => {
		const reqSeq = ++pushbacksReqSeq;
		return withCrewBridge(
			'listPushbacks',
			async (bridge) => {
				set({ pushbacksLoading: true });
				const items = await bridge.listPushbacks!({
					workspaceHash: get().workspaceHash,
					workspaceScope: get().workspaceScope,
					includeResolved,
				});
				if (reqSeq !== pushbacksReqSeq) return get().pushbacks;
				set({ pushbacks: items, pushbacksLoading: false });
				return items;
			},
			{
				fallback: () => [],
				onError: () => {
					if (reqSeq === pushbacksReqSeq) {
						set({ pushbacksLoading: false });
					}
					return get().pushbacks;
				},
			}
		);
	},

	resolvePushback: async (req) =>
		withCrewBridge(
			'resolvePushback',
			async (bridge) => {
				const resolvingKey = `${req.workspaceHash ?? ''}:${req.pushbackId}`;
				set({ resolvingPushbackId: resolvingKey });
				const receipt = await bridge.resolvePushback!(req);
				set((state) => {
					if (!receipt.ok) {
						return { resolvingPushbackId: null, lastPushbackReceipt: receipt };
					}
					const matchesTarget = (pb: CrewPushbackItem): boolean =>
						pb.pushbackId === req.pushbackId &&
						(!req.workspaceHash || !pb.workspaceHash || pb.workspaceHash === req.workspaceHash);
					const nextPushbacks = state.pushbacks.map((pb) =>
						matchesTarget(pb)
							? {
									...pb,
									status: receipt.status,
									resolutionReason: receipt.reasonRedacted,
									resolutionSource: receipt.persistedTo === 'none' ? null : receipt.persistedTo,
									resolvedAtMs: receipt.resolvedAtMs,
								}
							: pb
					);
					// Optimistic live UML node flip from blocked -> verified (approve) or working (override)
					// Strictly limited to the resolved pushback's live task graph (never replay or another task).
					let nextGraph = state.graph;
					const matchedPushback = state.pushbacks.find(matchesTarget);
					const targetTaskId = receipt.item?.taskId ?? matchedPushback?.taskId ?? null;
					const isLiveMatchingGraph =
						Boolean(state.graph) &&
						!state.sampleRunActive &&
						state.atStep === null &&
						targetTaskId !== null &&
						state.graph!.taskId === targetTaskId &&
						(state.selectedTaskId === null || state.selectedTaskId === targetTaskId);
					if (isLiveMatchingGraph && state.graph) {
						const targetPersona =
							receipt.item?.personaId ?? matchedPushback?.personaId ?? req.personaId;
						if (targetPersona) {
							nextGraph = {
								...state.graph,
								nodes: state.graph.nodes.map((node) =>
									node.personaId === targetPersona && node.status === 'blocked'
										? { ...node, status: req.action === 'approve' ? 'verified' : 'working' }
										: node
								),
							};
						}
					}
					return {
						resolvingPushbackId: null,
						lastPushbackReceipt: receipt,
						pushbacks: nextPushbacks,
						graph: nextGraph,
					};
				});
				return receipt;
			},
			{
				fallback: null,
				onError: (_err, message) => {
					set({ resolvingPushbackId: null });
					return {
						ok: false,
						journalId: null,
						pushbackId: req.pushbackId,
						action: req.action,
						status: 'open',
						persistedTo: 'none',
						crewCliSynced: false,
						cliExitCode: null,
						reasonRedacted: null,
						actor: 'human-desktop',
						resolvedAtMs: Date.now(),
						item: null,
						errorCode: 'CLI_ERROR',
						error: message,
					};
				},
			}
		),

	setFocusedPushbackId: (pushbackId) => set({ focusedPushbackId: pushbackId }),

	loadPosture: async (workspaceId) => {
		const reqSeq = ++postureReqSeq;
		const targetWorkspaceId = workspaceId ?? get().workspaceHash;
		return withCrewBridge(
			'getPosture',
			async (bridge) => {
				set((prev) => ({
					postureLoading: true,
					postureError: null,
					...(prev.posture &&
					targetWorkspaceId !== undefined &&
					prev.posture.workspaceId !== targetWorkspaceId
						? { posture: null }
						: {}),
				}));
				const posture = await bridge.getPosture!({
					workspaceId: targetWorkspaceId,
				});
				if (reqSeq !== postureReqSeq) return get().posture;
				if (workspaceId === undefined && targetWorkspaceId !== get().workspaceHash) {
					return get().posture;
				}
				set({ posture, postureLoading: false, postureError: null });
				return posture;
			},
			{
				fallback: null,
				onError: (_err, message) => {
					if (reqSeq !== postureReqSeq) return get().posture;
					if (workspaceId === undefined && targetWorkspaceId !== get().workspaceHash) {
						return null;
					}
					set({ postureLoading: false, postureError: message });
					return null;
				},
			}
		);
	},

	setPosture: async (req) => {
		const targetWorkspaceId = req.workspaceId ?? get().workspaceHash;
		const saveSeq = ++postureSaveReqSeq;
		const startReadSeq = postureReqSeq;
		return withCrewBridge(
			'setPosture',
			async (bridge) => {
				set({ postureSaving: true, postureError: null });
				const updated = await bridge.setPosture!({
					...req,
					workspaceId: targetWorkspaceId,
				});
				const isSameWorkspace = get().workspaceHash === targetWorkspaceId;
				if (isSameWorkspace) {
					// Only invalidate older reads for the same workspace; never cancel a newer read.
					if (postureReqSeq === startReadSeq) {
						postureReqSeq += 1;
					}
					if (saveSeq === postureSaveReqSeq) {
						set({ posture: updated, postureSaving: false, postureError: null });
					}
				} else if (saveSeq === postureSaveReqSeq) {
					set({ postureSaving: false });
				}
				return updated;
			},
			{
				fallback: null,
				onError: (_err, message) => {
					const isSameWorkspace = get().workspaceHash === targetWorkspaceId;
					if (saveSeq === postureSaveReqSeq) {
						set({
							postureSaving: false,
							...(isSameWorkspace ? { postureError: message } : {}),
						});
					}
					return null;
				},
			}
		);
	},

	loadMeter: async () => {
		const reqSeq = ++meterReqSeq;
		return withCrewBridge(
			'getMeter',
			async (bridge) => {
				const snapshot = await bridge.getMeter!({
					workspaceId: get().workspaceHash,
					workspaceScope: get().workspaceScope,
				});
				if (reqSeq !== meterReqSeq) return get().meterSnapshot;
				set({ meterSnapshot: snapshot });
				return snapshot;
			},
			{
				fallback: null,
				onError: () => get().meterSnapshot,
			}
		);
	},

	acknowledgeWatchdogAlert: async (req) =>
		withCrewBridge(
			'acknowledgeWatchdogAlert',
			async (bridge) => {
				const res = await bridge.acknowledgeWatchdogAlert!(req);
				if (res.acknowledged) {
					set((state) => ({
						meterSnapshot: state.meterSnapshot
							? {
									...state.meterSnapshot,
									alerts: state.meterSnapshot.alerts.map((a) =>
										a.alertId === req.alertId ? { ...a, acknowledged: true } : a
									),
								}
							: null,
					}));
				}
				return res.acknowledged;
			},
			{ fallback: false }
		),

	loadFederationPeers: async () =>
		withCrewBridge(
			'listFederationPeers',
			async (bridge) => {
				const peers = await bridge.listFederationPeers!();
				set({ federationPeers: peers });
				return peers;
			},
			{
				fallback: () => [],
				onError: () => get().federationPeers,
			}
		),

	selectFederationPeer: async (peerId) => {
		const reqSeq = ++federationPeerReqSeq;
		if (!peerId) {
			set({ selectedPeerId: null, federationSnapshot: null, federationLoading: false });
			return null;
		}
		const peerChanged = get().selectedPeerId !== peerId;
		set((prev) => ({
			selectedPeerId: peerId,
			federationSnapshot: peerChanged ? null : prev.federationSnapshot,
			federationLoading: true,
		}));
		return withCrewBridge(
			'getFederationSnapshot',
			async (bridge) => {
				const snapshot = await bridge.getFederationSnapshot!({ peerId });
				if (reqSeq !== federationPeerReqSeq) return get().federationSnapshot;
				set({ federationSnapshot: snapshot, federationLoading: false });
				return snapshot;
			},
			{
				fallback: null,
				onMissing: () => {
					if (reqSeq === federationPeerReqSeq) {
						set({ federationLoading: false });
					}
				},
				onError: () => {
					if (reqSeq === federationPeerReqSeq) {
						set({ federationLoading: false });
					}
					return get().federationSnapshot;
				},
			}
		);
	},

	setModelEfficacyLens: (lens) => {
		set((prev) => ({
			modelEfficacyLens: lens,
			modelEfficacyBucketFilter: 'all',
			modelEfficacyDrawer:
				prev.modelEfficacyDrawer?.kind === 'cell' && prev.modelEfficacyDrawer.bucketId !== 'ALL'
					? null
					: prev.modelEfficacyDrawer,
		}));
		void get().loadModelEfficacy({ lens });
	},

	setModelEfficacyHorizon: (horizon) => {
		set({ modelEfficacyHorizon: horizon });
		void get().loadModelEfficacy({ horizon });
	},

	setModelEfficacyGroupVersions: (groupVersions) => {
		set({ modelEfficacyGroupVersions: groupVersions });
		void get().loadModelEfficacy({ groupVersions });
	},

	setModelEfficacySubView: (subView) => set({ modelEfficacySubView: subView }),

	setModelEfficacyBucketFilter: (bucketId) => set({ modelEfficacyBucketFilter: bucketId || 'all' }),

	setModelEfficacyDrawer: (drawer) => set({ modelEfficacyDrawer: drawer }),

	loadModelEfficacy: async (overrides) => {
		const reqSeq = ++modelEfficacySeq;
		const state = get();
		const lens = overrides?.lens ?? state.modelEfficacyLens;
		const horizon = overrides?.horizon ?? state.modelEfficacyHorizon;
		const groupVersions = overrides?.groupVersions ?? state.modelEfficacyGroupVersions;
		const workspaceScope = overrides?.workspaceScope ?? state.workspaceScope;
		const workspaceHash =
			overrides && 'workspaceHash' in overrides ? overrides.workspaceHash : state.workspaceHash;
		const requestFilterKey = buildModelEfficacyFilterKey({
			horizon,
			lens,
			groupVersions,
			workspaceScope,
			workspaceHash,
		});

		set({
			modelEfficacyLens: lens,
			modelEfficacyHorizon: horizon,
			modelEfficacyGroupVersions: groupVersions,
			modelEfficacyLoading: true,
			modelEfficacyError: null,
		});

		return withCrewBridge(
			'getModelEfficacy',
			async (bridge) => {
				const report = await bridge.getModelEfficacy!({
					...overrides,
					lens,
					horizon,
					groupVersions,
					workspaceScope,
					workspaceHash,
				});
				if (reqSeq !== modelEfficacySeq) return get().modelEfficacy;
				modelEfficacyReportFilterKeys.set(report, requestFilterKey);
				set({
					modelEfficacy: report,
					modelEfficacyFilterKey: requestFilterKey,
					modelEfficacyLoading: false,
					modelEfficacyError: null,
				});
				return report;
			},
			{
				fallback: null,
				stripIpcPrefix: true,
				onMissing: () => {
					if (reqSeq === modelEfficacySeq) {
						set({ modelEfficacyLoading: false });
					}
				},
				onError: (_err, message) => {
					if (reqSeq !== modelEfficacySeq) return null;
					set({ modelEfficacyLoading: false, modelEfficacyError: message });
					return null;
				},
			}
		);
	},

	updateModelProfile: async (req) => {
		const missingError = 'Model profile updates are only available on desktop.';
		const makeErrorReceipt = (error: string): CrewModelProfileMutationReceipt => ({
			ok: false,
			action: 'update',
			modelKey: req.modelKey,
			profile: null,
			previousProfile: null,
			updatedAt: new Date().toISOString(),
			error,
		});
		return withCrewBridge(
			'updateModelProfile',
			async (bridge) => {
				set({ modelProfileSaving: true, modelEfficacyError: null });
				const receipt = await bridge.updateModelProfile!(req);
				if (!receipt.ok) {
					set({ modelEfficacyError: receipt.error ?? null });
					return receipt;
				}
				set({ modelEfficacyError: null });
				await get().loadModelEfficacy();
				return receipt;
			},
			{
				fallback: () => makeErrorReceipt(missingError),
				stripIpcPrefix: true,
				onMissing: () => set({ modelProfileSaving: false, modelEfficacyError: missingError }),
				onError: (_err, message) => {
					set({ modelEfficacyError: message });
					return makeErrorReceipt(message);
				},
				onFinally: () => set({ modelProfileSaving: false }),
			}
		);
	},

	resetModelProfile: async (req) => {
		const normalizedReq: CrewModelProfileResetRequest =
			typeof req === 'string' ? { modelKey: req } : req;
		const modelKey = normalizedReq.modelKey;
		const missingError = 'Model profile resets are only available on desktop.';
		const makeErrorReceipt = (error: string): CrewModelProfileMutationReceipt => ({
			ok: false,
			action: 'reset',
			modelKey,
			profile: null,
			previousProfile: null,
			removed: false,
			updatedAt: new Date().toISOString(),
			error,
		});
		return withCrewBridge(
			'resetModelProfile',
			async (bridge) => {
				set({ modelProfileSaving: true, modelEfficacyError: null });
				const receipt = await bridge.resetModelProfile!(normalizedReq);
				if (!receipt.ok) {
					set({ modelEfficacyError: receipt.error ?? null });
					return receipt;
				}
				set({ modelEfficacyError: null });
				await get().loadModelEfficacy();
				return receipt;
			},
			{
				fallback: () => makeErrorReceipt(missingError),
				stripIpcPrefix: true,
				onMissing: () => set({ modelProfileSaving: false, modelEfficacyError: missingError }),
				onError: (_err, message) => {
					set({ modelEfficacyError: message });
					return makeErrorReceipt(message);
				},
				onFinally: () => set({ modelProfileSaving: false }),
			}
		);
	},

	handleStateDelta: (delta) => {
		const state = get();
		if (state.visibilityPaused) return;
		if (delta.kind === 'setup_updated') {
			void state.loadSetupStatus();
			return;
		}
		if (delta.kind === 'banter_added') {
			void state.loadBanterHistory();
			return;
		}
		if (delta.kind === 'pushback_updated') {
			void state.loadPushbacks();
			return;
		}
		if (delta.kind === 'posture_updated') {
			void state.loadPosture();
			return;
		}
		if (delta.kind === 'anomaly_alert') {
			void state.loadMeter();
			return;
		}
		if (delta.kind === 'graph_updated') {
			if (!state.sampleRunActive && state.atStep === null) {
				void state.loadSnapshot();
			}
			if (state.activeTab === 'models') {
				void state.loadModelEfficacy();
			}
			return;
		}
		if (delta.kind === 'dossier_invalidated') {
			const activeDossierId = state.dossierModalPersonaId ?? state.selectedPersonaId;
			if (activeDossierId && (!delta.personaId || delta.personaId === activeDossierId)) {
				void state.loadDossier(activeDossierId);
			}
			if (state.activeTab === 'models') {
				void state.loadModelEfficacy();
			}
			return;
		}
		void state.loadSnapshot();
		void state.loadFederationPeers();
		if (state.selectedPeerId) {
			void state.selectFederationPeer(state.selectedPeerId);
		}
		if (state.activeTab === 'models') {
			void state.loadModelEfficacy();
		}
	},

	handleSetupProgress: (event) => {
		set({
			setupProgress: event,
			setupInstalling:
				event.phase !== 'ready' && event.phase !== 'failed' && event.phase !== 'cancelled',
			setupError: event.error ?? null,
		});
	},

	subscribeToEvents: () => {
		const bridge = getCrewBridge();
		if (!bridge) return () => {};
		const unsubState = bridge.onStateChanged((delta) => {
			get().handleStateDelta(delta);
		});
		const unsubSetup = bridge.onSetupProgress((event) => {
			get().handleSetupProgress(event);
		});
		return () => {
			unsubState();
			unsubSetup();
		};
	},
}));

// Tree-shakable pure re-exports so lazy views and existing tests keep working without
// pulling demo fixtures into bundles that only import `useCrewStore`.
export {
	buildSampleCrewGraph,
	buildSampleCrewRoster,
	buildSampleCrewTask,
} from './crewDemoFixtures';
