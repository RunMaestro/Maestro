/**
 * crewStore - Zustand store for Maestro Crew (`com.maestro.crew`) renderer state.
 *
 * Subscribes to `window.maestro.crew.onStateChanged` and `window.maestro.crew.onSetupProgress`,
 * manages active tab, selected task/persona/node, workspace scope (`current` default vs explicit
 * `all` opt-in), Sanitized Share mode, docked/floating pop-out state, time-travel replay `atStep`,
 * sandboxed Sample Run preview, and visibility pause calls (`window.maestro.crew.setVisibility`).
 */

import { create } from 'zustand';
import type {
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
	CrewPostureSetRequest,
	CrewSettingsPatch,
	CrewSetupUpdateOptions,
	CrewWatchdogAckRequest,
} from '../../shared/crew/ipc';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../shared/crew/constants';
import type { ModalPosition } from '../utils/modalSizing';
import { safeStorageGet, safeStorageSet } from '../utils/safeLocalStorage';

export type CrewModalTab = 'stage' | 'roster' | 'watercooler';
export type CrewDiagramView = 'sequence' | 'activity';

export interface CrewPokeBubble {
	personaId: string;
	displayName: string;
	text: string;
	createdAtMs: number;
}

const CREW_FLOATING_KEY = 'maestro.crew.floating';
const CREW_FLOAT_POS_KEY = 'maestro.crew.floatingPosition';

function readStoredFloating(): boolean {
	return safeStorageGet(CREW_FLOATING_KEY) === 'true';
}

function readStoredFloatPosition(): ModalPosition | null {
	const raw = safeStorageGet(CREW_FLOAT_POS_KEY);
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

function getCrewBridge() {
	if (typeof window === 'undefined') return null;
	return window.maestro?.crew ?? null;
}

function formatSetupIpcError(err: unknown): string {
	const raw = err instanceof Error ? err.message : String(err);
	return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim() || raw;
}

/** Sandboxed sample roster used strictly in the empty-state Sample Run preview. */
export function buildSampleCrewRoster(): CrewPersonaProfile[] {
	const sampleIds = ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'];
	return CREW_BUILTIN_PERSONA_CATALOG.map((entry, idx) => {
		const engaged = sampleIds.includes(entry.id);
		return {
			id: entry.id,
			handle: entry.handle,
			displayName: entry.displayName,
			version: 'sample',
			kind: entry.kind,
			squad: entry.squad,
			roleSummary: entry.roleSummary,
			wireEnvelope: entry.wireEnvelope,
			storeFile: entry.storeFile,
			skills: [entry.id],
			gates: [...entry.gates],
			pushbackDomain: entry.pushbackDomain,
			alterEgos: entry.alterEgos.map((a) => ({ ...a })),
			activeAlterEgoId: entry.alterEgos[0]?.id ?? null,
			avatarDataUrl: null,
			accentColor: String(idx),
			installed: engaged,
			hired: engaged,
			engagementStatus:
				entry.id === 'hipster' || entry.id === 'neckbeard'
					? 'engaged'
					: entry.id === 'edgelord'
						? 'verifying'
						: engaged
							? 'hired'
							: 'idle',
			rigorLevel: 'full',
			banterLevel: 'playful',
			nickname: null,
			source: 'builtin_fallback',
		};
	});
}

/** Sandboxed sample task used strictly when the user clicks Preview Sample Run. */
export function buildSampleCrewTask(): CrewTaskSession {
	const now = Date.now();
	return {
		taskId: 'sample-flashmob-preview',
		workspaceHash: 'sample-workspace',
		workspaceLabel: 'sample-workspace (Sample)',
		maestroSessionId: null,
		maestroTabId: null,
		flashmobSlug: 'sample-crew-run',
		effortId: 'sample-effort-1',
		provenance: 'flashmob_telemetry',
		title: 'Sample FlashMob: Build Resilient Payment Webhook Handler',
		promptPreview: 'Design, implement, verify, and red-team idempotent webhook processing.',
		status: 'running',
		progressPct: 68,
		engagedPersonaIds: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
		hiredPersonaIds: ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
		tokensInput: 31_400,
		tokensOutput: 12_800,
		tokensCacheRead: 18_000,
		tokensCacheWrite: 4_200,
		costUsd: 0.34,
		vvProduced: 38,
		startedAtMs: now - 245_000,
		updatedAtMs: now - 2_000,
		endedAtMs: null,
		boardAuditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
		gateLedgerBadge: 'BULLETPROOF',
	};
}

/** Sandboxed sample UML graph used strictly for the empty-state Sample Run preview. */
export function buildSampleCrewGraph(atStep: number | null = null): CrewGraphModel {
	const now = Date.now();
	const allSteps: CrewGraphModel['sequenceSteps'] = [
		{
			stepIndex: 0,
			postNumber: 1,
			fromNodeId: 'coordinator',
			toNodeId: 'rainmaker',
			kind: 'brief',
			wireTag: '[RAINMAKER-TASK]',
			summary: 'Scope webhook idempotency cutline and drop speculative replay UI.',
			verdict: 'pass',
			timestampMs: now - 220_000,
			latencyMs: 14_200,
		},
		{
			stepIndex: 1,
			postNumber: 2,
			fromNodeId: 'rainmaker',
			toNodeId: 'propellerhead',
			kind: 'handoff',
			wireTag: '[PROPELLERHEAD-SPEC]',
			summary: 'Partitioned disjoint slices: signature verifier, ledger write, status view.',
			verdict: 'pass',
			timestampMs: now - 180_000,
			latencyMs: 18_500,
		},
		{
			stepIndex: 2,
			postNumber: 3,
			fromNodeId: 'propellerhead',
			toNodeId: 'neckbeard',
			kind: 'owns_slice',
			wireTag: '[NECKBEARD-DONE]',
			summary: 'Implemented constant-time HMAC validation and SQLite idempotency key.',
			verdict: 'pass',
			timestampMs: now - 115_000,
			latencyMs: 32_100,
		},
		{
			stepIndex: 3,
			postNumber: 4,
			fromNodeId: 'propellerhead',
			toNodeId: 'hipster',
			kind: 'owns_slice',
			wireTag: '[HIPSTER-VERIFIED]',
			summary: 'Built accessible delivery status drawer with all 5 UI states.',
			verdict: 'info',
			timestampMs: now - 64_000,
			latencyMs: 24_800,
		},
		{
			stepIndex: 4,
			postNumber: 5,
			fromNodeId: 'edgelord',
			toNodeId: 'neckbeard',
			kind: 'review_reject',
			wireTag: '[EDGELORD-REPORT]',
			summary: 'Round 1 pushback: replay timestamp window lacked skew clamp.',
			verdict: 'reject',
			timestampMs: now - 35_000,
			latencyMs: 11_400,
		},
		{
			stepIndex: 5,
			postNumber: 6,
			fromNodeId: 'neckbeard',
			toNodeId: 'edgelord',
			kind: 'review_pass',
			wireTag: '[NECKBEARD-DONE]',
			summary: 'Round 2 fix: enforced 300s clock-skew ceiling with hostile unit tests.',
			verdict: 'pass',
			timestampMs: now - 8_000,
			latencyMs: 9_600,
		},
	];

	const clampedStep =
		atStep === null ? null : Math.max(0, Math.min(allSteps.length - 1, Math.floor(atStep)));
	const visibleSteps = clampedStep === null ? allSteps : allSteps.slice(0, clampedStep + 1);
	const progressPct =
		clampedStep === null ? 68 : Math.round(((clampedStep + 1) / allSteps.length) * 100);

	return {
		taskId: 'sample-flashmob-preview',
		revision: 1,
		generatedAtMs: now,
		overallProgressPct: progressPct,
		activePhaseLabel: clampedStep === null ? 'Verify & Red-Team' : `Replay Step ${clampedStep + 1}`,
		atStep: clampedStep,
		totalSteps: allSteps.length,
		boardAuditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
		segments: [
			{
				nodeId: 'rainmaker',
				personaId: 'rainmaker',
				label: 'Scope (RainMaker)',
				status: 'verified',
				weight: 1,
				completionPct: 100,
			},
			{
				nodeId: 'propellerhead',
				personaId: 'propellerhead',
				label: 'Plan (PropellerHead)',
				status: 'verified',
				weight: 1,
				completionPct: 100,
			},
			{
				nodeId: 'neckbeard',
				personaId: 'neckbeard',
				label: 'Core Build (NeckBeard)',
				status: clampedStep !== null && clampedStep < 5 ? 'changes_requested' : 'verified',
				weight: 2,
				completionPct: clampedStep !== null && clampedStep < 5 ? 70 : 100,
			},
			{
				nodeId: 'hipster',
				personaId: 'hipster',
				label: 'UX Glass (Hipster)',
				status: 'working',
				weight: 1,
				completionPct: 65,
			},
			{
				nodeId: 'edgelord',
				personaId: 'edgelord',
				label: 'Red-Team (EdgeLord)',
				status: 'in_review',
				weight: 1,
				completionPct: 50,
			},
		],
		nodes: [
			{
				id: 'coordinator',
				personaId: 'headhoncho',
				displayName: 'HeadHoncho',
				role: 'Coordinator',
				kind: 'coordinator',
				status: 'verified',
				progressPct: 100,
				ownedPaths: ['.crew/flashmob/sample-crew-run/board.md'],
				checksHandles: [],
				waveNumber: 1,
				layer: 0,
				laneIndex: 0,
				tokensTotal: 3200,
				costUsd: 0.03,
				vvProduced: 0,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 220_000,
				clusterId: null,
			},
			{
				id: 'rainmaker',
				personaId: 'rainmaker',
				displayName: 'RainMaker',
				role: 'Value & Scope',
				kind: 'worker',
				status: 'verified',
				progressPct: 100,
				ownedPaths: ['docs/webhook-scope.md'],
				checksHandles: [],
				waveNumber: 1,
				layer: 1,
				laneIndex: 1,
				tokensTotal: 6400,
				costUsd: 0.05,
				vvProduced: 8,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 180_000,
				clusterId: null,
			},
			{
				id: 'propellerhead',
				personaId: 'propellerhead',
				displayName: 'PropellerHead',
				role: 'Architecture DAG',
				kind: 'worker',
				status: 'verified',
				progressPct: 100,
				ownedPaths: ['src/webhooks/contracts.ts'],
				checksHandles: [],
				waveNumber: 1,
				layer: 1,
				laneIndex: 2,
				tokensTotal: 8100,
				costUsd: 0.07,
				vvProduced: 10,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 140_000,
				clusterId: null,
			},
			{
				id: 'neckbeard',
				personaId: 'neckbeard',
				displayName: 'NeckBeard',
				role: 'HMAC & Ledger',
				kind: 'worker',
				status: clampedStep !== null && clampedStep < 5 ? 'changes_requested' : 'verified',
				progressPct: clampedStep !== null && clampedStep < 5 ? 70 : 100,
				ownedPaths: ['src/webhooks/hmac.ts', 'src/webhooks/idempotency.ts'],
				checksHandles: [],
				waveNumber: 2,
				layer: 2,
				laneIndex: 3,
				tokensTotal: 14_900,
				costUsd: 0.11,
				vvProduced: 14,
				reviewRounds: 2,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 8_000,
				clusterId: null,
			},
			{
				id: 'hipster',
				personaId: 'hipster',
				displayName: 'Hipster',
				role: 'Status Drawer UX',
				kind: 'worker',
				status: 'working',
				progressPct: 65,
				ownedPaths: ['src/renderer/WebhookStatusDrawer.tsx'],
				checksHandles: [],
				waveNumber: 2,
				layer: 2,
				laneIndex: 4,
				tokensTotal: 7800,
				costUsd: 0.05,
				vvProduced: 6,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 12_000,
				clusterId: null,
			},
			{
				id: 'edgelord',
				personaId: 'edgelord',
				displayName: 'EdgeLord',
				role: 'Red-Team Gate',
				kind: 'verifier',
				status: 'in_review',
				progressPct: 50,
				ownedPaths: [],
				checksHandles: ['neckbeard', 'hipster'],
				waveNumber: 2,
				layer: 3,
				laneIndex: 5,
				tokensTotal: 3800,
				costUsd: 0.03,
				vvProduced: 0,
				reviewRounds: 2,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 4_000,
				clusterId: null,
			},
		],
		edges: [
			{
				id: 'e-1',
				fromNodeId: 'coordinator',
				toNodeId: 'rainmaker',
				kind: 'brief',
				label: '[RAINMAKER-TASK]',
				active: clampedStep === 0,
				postNumber: 1,
				timestampMs: now - 220_000,
			},
			{
				id: 'e-2',
				fromNodeId: 'rainmaker',
				toNodeId: 'propellerhead',
				kind: 'handoff',
				label: '[PROPELLERHEAD-SPEC]',
				active: clampedStep === 1,
				postNumber: 2,
				timestampMs: now - 180_000,
			},
			{
				id: 'e-3',
				fromNodeId: 'propellerhead',
				toNodeId: 'neckbeard',
				kind: 'owns_slice',
				label: 'Slice: HMAC',
				active: clampedStep === 2,
				postNumber: 3,
				timestampMs: now - 115_000,
			},
			{
				id: 'e-4',
				fromNodeId: 'propellerhead',
				toNodeId: 'hipster',
				kind: 'owns_slice',
				label: 'Slice: UX Drawer',
				active: clampedStep === null || clampedStep === 3,
				postNumber: 4,
				timestampMs: now - 64_000,
			},
			{
				id: 'e-5',
				fromNodeId: 'edgelord',
				toNodeId: 'neckbeard',
				kind: 'review_reject',
				label: 'R1 Pushback',
				active: clampedStep === 4,
				postNumber: 5,
				timestampMs: now - 35_000,
			},
			{
				id: 'e-6',
				fromNodeId: 'neckbeard',
				toNodeId: 'edgelord',
				kind: 'review_pass',
				label: 'R2 Verified',
				active: clampedStep === null || clampedStep === 5,
				postNumber: 6,
				timestampMs: now - 8_000,
			},
		],
		sequenceSteps: visibleSteps,
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
		boardParseWarning: null,
	};
}

export interface CrewStoreState {
	// UI navigation & selections
	activeTab: CrewModalTab;
	selectedTaskId: string | null;
	selectedLiveSessionId: string | null;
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
	dossier: CrewDossier | null;
	dossierHorizon: CrewContributionHorizon;
	dossierWindowMode: CrewWindowMode;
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
	localInferenceError: string | null;

	// UI state mutations
	setActiveTab: (tab: CrewModalTab) => void;
	setSelectedTaskId: (taskId: string | null) => void;
	setSelectedLiveSessionId: (sessionId: string | null) => void;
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
	setSampleRunActive: (active: boolean) => void;
	setBoardFilterQuery: (query: string) => void;
	setBoardPersonaFilter: (personaId: string | null) => void;
	setRosterFilterQuery: (query: string) => void;
	setRosterSquadFilter: (squad: string) => void;
	setActivePokeBubble: (bubble: CrewPokeBubble | null) => void;
	setDossierHorizon: (horizon: CrewContributionHorizon) => void;
	setDossierWindowMode: (mode: CrewWindowMode) => void;

	// IPC actions
	loadSnapshot: () => Promise<void>;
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
	setVisibility: (paused: boolean) => Promise<void>;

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
	draftLoading: boolean;
	draftError: string | null;
	pushbacks: CrewPushbackItem[];
	pushbacksLoading: boolean;
	resolvingPushbackId: string | null;
	lastPushbackReceipt: CrewPushbackReceipt | null;
	focusedPushbackId: string | null;
	posture: CrewPostureConfig | null;
	postureSaving: boolean;
	postureError: string | null;
	meterSnapshot: CrewMeterSnapshot | null;

	// Phase 9 Cross-Machine Read-Only Federation Crew Mirror (Floor #7, memory-only)
	federationPeers: CrewFederationPeerSummary[];
	selectedPeerId: string | null;
	federationSnapshot: CrewFederationPeerSnapshot | null;
	federationLoading: boolean;

	// Phase 6 Control Loop & Watchdog actions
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

	// Event bridge
	handleStateDelta: (delta: CrewStateDelta) => void;
	handleSetupProgress: (event: CrewSetupProgressEvent) => void;
	subscribeToEvents: () => () => void;
}

export const useCrewStore = create<CrewStoreState>((set, get) => ({
	activeTab: 'stage',
	selectedTaskId: null,
	selectedLiveSessionId: null,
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
	floating: readStoredFloating(),
	floatingPosition: readStoredFloatPosition(),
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
	dossier: null,
	dossierHorizon: 'week',
	dossierWindowMode: 'rolling',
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
	localInferenceError: null,

	activeDraft: null,
	draftLoading: false,
	draftError: null,
	pushbacks: [],
	pushbacksLoading: false,
	resolvingPushbackId: null,
	lastPushbackReceipt: null,
	focusedPushbackId: null,
	posture: null,
	postureSaving: false,
	postureError: null,
	meterSnapshot: null,
	federationPeers: [],
	selectedPeerId: null,
	federationSnapshot: null,
	federationLoading: false,

	setActiveTab: (tab) => set({ activeTab: tab }),

	setSelectedLiveSessionId: (sessionId) => set({ selectedLiveSessionId: sessionId }),

	setSelectedTaskId: (taskId) => {
		set({ selectedTaskId: taskId, selectedNodeId: null, atStep: null });
		if (taskId) {
			void get().loadTaskGraph(taskId, null);
		} else {
			set({ graph: null, graphError: null });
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
			set({ graph: buildSampleCrewGraph(step) });
			return;
		}
		if (state.selectedTaskId) {
			void get().loadTaskGraph(state.selectedTaskId, step);
		}
	},

	setWorkspaceScope: (scope) => {
		set({ workspaceScope: scope });
		void get().loadSnapshot();
	},

	setWorkspaceHash: (hash) => set({ workspaceHash: hash }),

	setSanitizedShareMode: (enabled) => {
		set({ sanitizedShareMode: enabled });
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
		safeStorageSet(CREW_FLOATING_KEY, String(floating));
		set({ floating });
	},

	setFloatingPosition: (position) => {
		if (position) {
			safeStorageSet(CREW_FLOAT_POS_KEY, JSON.stringify(position));
		}
		set({ floatingPosition: position });
	},

	setSampleRunActive: (active) => {
		if (active) {
			const sampleTask = buildSampleCrewTask();
			set({
				sampleRunActive: true,
				selectedTaskId: sampleTask.taskId,
				atStep: null,
				selectedNodeId: null,
				graph: buildSampleCrewGraph(null),
				graphError: null,
			});
		} else {
			const tasks = get().tasks;
			const firstRealId = tasks[0]?.taskId ?? null;
			set({
				sampleRunActive: false,
				selectedTaskId: firstRealId,
				atStep: null,
				selectedNodeId: null,
				graph: null,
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
		set({ dossierWindowMode: mode });
		const state = get();
		const target = state.dossierModalPersonaId ?? state.selectedPersonaId;
		if (target) {
			void get().loadDossier(target, state.dossierHorizon, mode);
		}
	},

	loadSnapshot: async () => {
		const bridge = getCrewBridge();
		if (!bridge) {
			set({ loading: false });
			return;
		}
		const { workspaceScope, workspaceHash, selectedTaskId, sampleRunActive } = get();
		set({ loading: true, error: null });
		try {
			const [status, roster, tasks, settings, banterHistory] = await Promise.all([
				bridge.getStatus({ workspaceScope, workspaceHash }),
				bridge.getRoster({ workspaceScope, workspaceHash }),
				bridge.listTasks({ workspaceScope, workspaceHash, limit: 50 }),
				bridge.getSettings(),
				bridge.getBanterHistory({ limit: 25 }),
			]);

			const nextSelectedTaskId = sampleRunActive
				? selectedTaskId
				: selectedTaskId && tasks.some((t) => t.taskId === selectedTaskId)
					? selectedTaskId
					: (tasks[0]?.taskId ?? null);

			set({
				status,
				roster,
				tasks,
				settings,
				banterHistory,
				selectedTaskId: nextSelectedTaskId,
				loading: false,
				error: null,
			});

			if (!sampleRunActive && nextSelectedTaskId) {
				await get().loadTaskGraph(nextSelectedTaskId, get().atStep);
			} else if (!sampleRunActive) {
				set({ graph: null, graphError: null });
			}
		} catch (err) {
			set({
				loading: false,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	},

	loadTaskGraph: async (taskId, atStep) => {
		if (get().sampleRunActive && taskId === 'sample-flashmob-preview') {
			set({ graph: buildSampleCrewGraph(atStep ?? null), graphLoading: false, graphError: null });
			return;
		}
		const bridge = getCrewBridge();
		if (!bridge) return;
		const effectiveStep = atStep === undefined ? get().atStep : atStep;
		set({ graphLoading: true, graphError: null });
		try {
			const graph = await bridge.getTaskGraph({
				taskId,
				atStep: effectiveStep ?? undefined,
				sanitized: get().sanitizedShareMode,
			});
			set({ graph, graphLoading: false, graphError: null });
		} catch (err) {
			set({
				graphLoading: false,
				graphError: err instanceof Error ? err.message : String(err),
			});
		}
	},

	loadDossier: async (personaId, horizon, windowMode) => {
		const bridge = getCrewBridge();
		if (!bridge) return;
		const state = get();
		const nextHorizon = horizon ?? state.dossierHorizon;
		const nextMode = windowMode ?? state.dossierWindowMode;
		set({ dossierLoading: true, dossierError: null });
		try {
			const dossier = await bridge.getDossier({
				personaId,
				horizon: nextHorizon,
				windowMode: nextMode,
				workspaceScope: state.workspaceScope,
				workspaceHash: state.workspaceHash,
				sanitized: state.sanitizedShareMode,
			});
			set({
				dossier,
				dossierHorizon: nextHorizon,
				dossierWindowMode: nextMode,
				dossierLoading: false,
				dossierError: null,
			});
		} catch (err) {
			set({
				dossierLoading: false,
				dossierError: err instanceof Error ? err.message : String(err),
			});
		}
	},

	refreshHighlight: async (personaId, horizon, ai = false) => {
		const bridge = getCrewBridge();
		if (!bridge) return;
		const state = get();
		try {
			const updated = await bridge.refreshHighlight({
				personaId,
				horizon,
				windowMode: state.dossierWindowMode,
				ai,
				workspaceScope: state.workspaceScope,
				workspaceHash: state.workspaceHash,
			});
			set((prev) => {
				if (!prev.dossier || prev.dossier.profile.id !== personaId) return prev;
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
		} catch (err) {
			set({ dossierError: err instanceof Error ? err.message : String(err) });
		}
	},

	applyRosterAction: async (action) => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		try {
			const updatedProfile = await bridge.applyRosterAction(action);
			set((prev) => ({
				roster: prev.roster.some((p) => p.id === updatedProfile.id)
					? prev.roster.map((p) => (p.id === updatedProfile.id ? updatedProfile : p))
					: [...prev.roster, updatedProfile],
				dossier:
					prev.dossier && prev.dossier.profile.id === updatedProfile.id
						? { ...prev.dossier, profile: updatedProfile }
						: prev.dossier,
			}));
			if (action.action === 'kudos' || action.action === 'pinHighlight') {
				const targetId = get().dossierModalPersonaId ?? get().selectedPersonaId;
				if (targetId === action.personaId) {
					void get().loadDossier(targetId);
				}
			}
			return updatedProfile;
		} catch (err) {
			set({ error: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	triggerBanter: async (kind, personaId, targetPersonaId, ai = false, userMessage) => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		try {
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
		} catch (err) {
			set({ error: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	loadBanterHistory: async (personaId, limit = 25) => {
		const bridge = getCrewBridge();
		if (!bridge) return;
		try {
			const history = await bridge.getBanterHistory({ personaId, limit });
			set({ banterHistory: history });
		} catch {
			// Preserve prior history on transient fetch failure.
		}
	},

	loadSettings: async () => {
		const bridge = getCrewBridge();
		if (!bridge) return;
		try {
			const settings = await bridge.getSettings();
			set({
				settings,
				workspaceScope: settings.workspaceScope,
				dossierWindowMode: settings.defaultWindowMode,
			});
		} catch {
			// Keep existing settings if IPC is unavailable.
		}
	},

	updateSettings: async (patch) => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		try {
			const updated = await bridge.updateSettings(patch);
			set({
				settings: updated,
				workspaceScope: updated.workspaceScope,
				dossierWindowMode: updated.defaultWindowMode,
			});
			return updated;
		} catch (err) {
			set({ error: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	exportDiagram: async (taskId, format) => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		try {
			return await bridge.exportDiagram({
				taskId,
				view: get().diagramView,
				format,
				atStep: get().atStep ?? undefined,
				sanitized: get().sanitizedShareMode,
			});
		} catch (err) {
			set({ graphError: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	exportDossier: async (personaId, format = 'md', includeBanter = false) => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		const state = get();
		try {
			return await bridge.exportDossier({
				personaId,
				horizon: state.dossierHorizon,
				windowMode: state.dossierWindowMode,
				workspaceScope: state.workspaceScope,
				workspaceHash: state.workspaceHash,
				format,
				includeBanter,
				sanitized: state.sanitizedShareMode,
			});
		} catch (err) {
			set({ dossierError: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	runChaosDrill: async () => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		try {
			const report = await bridge.runChaosDrill();
			set({ chaosDrillReport: report });
			return report;
		} catch (err) {
			set({ error: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	probeLocalInference: async (req) => {
		const bridge = getCrewBridge();
		if (!bridge?.probeLocalInference) return null;
		set({ localInferenceProbing: true, localInferenceError: null });
		try {
			const result = await bridge.probeLocalInference(req);
			set({
				localInferenceProbe: result,
				localInferenceProbing: false,
				localInferenceError: result.reachable ? null : (result.error ?? null),
			});
			return result;
		} catch (err) {
			set({
				localInferenceProbing: false,
				localInferenceError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	forceRefresh: async () => {
		const bridge = getCrewBridge();
		if (!bridge) return;
		set({ loading: true, error: null });
		try {
			await bridge.refresh();
			await get().loadSnapshot();
		} catch (err) {
			set({
				loading: false,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	},

	setVisibility: async (paused) => {
		set({ visibilityPaused: paused });
		const bridge = getCrewBridge();
		if (!bridge?.setVisibility) return;
		try {
			await bridge.setVisibility({ paused });
		} catch {
			// Ignore when Crew is disabled or preload lacks setVisibility.
		}
	},

	loadSetupStatus: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.getSetupStatus) return null;
		set({ setupLoading: true, setupError: null });
		try {
			const readiness = await bridge.getSetupStatus();
			set({ setupReadiness: readiness, setupLoading: false, setupError: null });
			return readiness;
		} catch (err) {
			set({
				setupLoading: false,
				setupError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	previewSetupInstall: async (opts) => {
		const bridge = getCrewBridge();
		if (!bridge?.previewSetupInstall) return null;
		set({ setupLoading: true, setupError: null });
		try {
			const plan = await bridge.previewSetupInstall(opts);
			set({ setupPlan: plan, setupLoading: false, setupError: null });
			return plan;
		} catch (err) {
			set({
				setupLoading: false,
				setupError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	installCrew: async (opts) => {
		const bridge = getCrewBridge();
		if (!bridge?.installCrew) return null;
		set({ setupInstalling: true, setupError: null });
		try {
			const receipt = await bridge.installCrew(opts);
			set({
				setupValidation: receipt,
				setupReadiness: receipt.readiness,
				setupInstalling: false,
				setupError: receipt.passed ? null : receipt.summary,
			});
			void get().loadSnapshot();
			return receipt;
		} catch (err) {
			set({
				setupInstalling: false,
				setupError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	updateCrew: async (opts) => {
		const bridge = getCrewBridge();
		if (!bridge?.updateCrew) return null;
		set({ setupInstalling: true, setupError: null });
		try {
			const receipt = await bridge.updateCrew(opts);
			set({
				setupValidation: receipt,
				setupReadiness: receipt.readiness,
				setupInstalling: false,
				setupError: receipt.passed ? null : receipt.summary,
			});
			void get().loadSnapshot();
			return receipt;
		} catch (err) {
			set({
				setupInstalling: false,
				setupError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	validateCrewSetup: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.validateCrewSetup) return null;
		set({ setupLoading: true, setupError: null });
		try {
			const receipt = await bridge.validateCrewSetup();
			set({
				setupValidation: receipt,
				setupReadiness: receipt.readiness,
				setupLoading: false,
				setupError: receipt.passed ? null : receipt.summary,
			});
			return receipt;
		} catch (err) {
			set({
				setupLoading: false,
				setupError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	cancelSetupInstall: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.cancelSetupInstall) return false;
		try {
			const res = await bridge.cancelSetupInstall();
			if (res.cancelled) {
				set({ setupInstalling: false });
			}
			return res.cancelled;
		} catch {
			return false;
		}
	},

	// Phase 6 Control Loop & Watchdog actions
	requestDraftSquad: async (req) => {
		const bridge = getCrewBridge();
		if (!bridge?.draftSquad) return null;
		set({ draftLoading: true, draftError: null });
		try {
			const draft = await bridge.draftSquad({
				workspaceHash: get().workspaceHash,
				...req,
			});
			set({ activeDraft: draft, draftLoading: false, draftError: null });
			return draft;
		} catch (err) {
			set({
				draftLoading: false,
				draftError: err instanceof Error ? err.message : String(err),
			});
			return null;
		}
	},

	setActiveDraft: (draft) => set({ activeDraft: draft, draftError: null }),

	setDraftPreamble: (preamble) =>
		set((state) => (state.activeDraft ? { activeDraft: { ...state.activeDraft, preamble } } : {})),

	clearActiveDraft: () => set({ activeDraft: null, draftError: null }),

	loadPushbacks: async (includeResolved = false) => {
		const bridge = getCrewBridge();
		if (!bridge?.listPushbacks) return [];
		set({ pushbacksLoading: true });
		try {
			const items = await bridge.listPushbacks({
				workspaceHash: get().workspaceHash,
				workspaceScope: get().workspaceScope,
				includeResolved,
			});
			set({ pushbacks: items, pushbacksLoading: false });
			return items;
		} catch {
			set({ pushbacksLoading: false });
			return get().pushbacks;
		}
	},

	resolvePushback: async (req) => {
		const bridge = getCrewBridge();
		if (!bridge?.resolvePushback) return null;
		set({ resolvingPushbackId: req.pushbackId });
		try {
			const receipt = await bridge.resolvePushback(req);
			set((state) => {
				if (!receipt.ok) {
					return { resolvingPushbackId: null, lastPushbackReceipt: receipt };
				}
				const nextPushbacks = state.pushbacks.map((pb) =>
					pb.pushbackId === req.pushbackId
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
				let nextGraph = state.graph;
				if (state.graph) {
					const targetPersona =
						receipt.item?.personaId ??
						state.pushbacks.find((pb) => pb.pushbackId === req.pushbackId)?.personaId ??
						req.personaId;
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
		} catch (err) {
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
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},

	setFocusedPushbackId: (pushbackId) => set({ focusedPushbackId: pushbackId }),

	loadPosture: async (workspaceId) => {
		const bridge = getCrewBridge();
		if (!bridge?.getPosture) return null;
		try {
			const posture = await bridge.getPosture({
				workspaceId: workspaceId ?? get().workspaceHash,
			});
			set({ posture, postureError: null });
			return posture;
		} catch (err) {
			set({ postureError: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	setPosture: async (req) => {
		const bridge = getCrewBridge();
		if (!bridge?.setPosture) return null;
		set({ postureSaving: true, postureError: null });
		try {
			const updated = await bridge.setPosture({
				workspaceId: req.workspaceId ?? get().workspaceHash,
				...req,
			});
			set({ posture: updated, postureSaving: false, postureError: null });
			return updated;
		} catch (err) {
			set({
				postureSaving: false,
				postureError: err instanceof Error ? err.message : String(err),
			});
			return null;
		}
	},

	loadMeter: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.getMeter) return null;
		try {
			const snapshot = await bridge.getMeter({
				workspaceId: get().workspaceHash,
				workspaceScope: get().workspaceScope,
			});
			set({ meterSnapshot: snapshot });
			return snapshot;
		} catch {
			return get().meterSnapshot;
		}
	},

	acknowledgeWatchdogAlert: async (req) => {
		const bridge = getCrewBridge();
		if (!bridge?.acknowledgeWatchdogAlert) return false;
		try {
			const res = await bridge.acknowledgeWatchdogAlert(req);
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
		} catch {
			return false;
		}
	},

	loadFederationPeers: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.listFederationPeers) return [];
		try {
			const peers = await bridge.listFederationPeers();
			set({ federationPeers: peers });
			return peers;
		} catch {
			return get().federationPeers;
		}
	},

	selectFederationPeer: async (peerId) => {
		if (!peerId) {
			set({ selectedPeerId: null, federationSnapshot: null, federationLoading: false });
			return null;
		}
		set({ selectedPeerId: peerId, federationLoading: true });
		const bridge = getCrewBridge();
		if (!bridge?.getFederationSnapshot) {
			set({ federationLoading: false });
			return null;
		}
		try {
			const snapshot = await bridge.getFederationSnapshot({ peerId });
			set({ federationSnapshot: snapshot, federationLoading: false });
			return snapshot;
		} catch {
			set({ federationLoading: false });
			return get().federationSnapshot;
		}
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
			return;
		}
		if (delta.kind === 'dossier_invalidated') {
			const activeDossierId = state.dossierModalPersonaId ?? state.selectedPersonaId;
			if (activeDossierId && (!delta.personaId || delta.personaId === activeDossierId)) {
				void state.loadDossier(activeDossierId);
			}
			return;
		}
		void state.loadSnapshot();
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
