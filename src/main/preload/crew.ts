/**
 * Preload API for Maestro Crew (`window.maestro.crew`, Phase 3-A).
 *
 * Mirrors every channel in `CREW_IPC_CHANNELS` and push event in `CREW_IPC_EVENTS`
 * from `src/shared/crew/ipc.ts`. All channels are Encore-gated in the main process
 * on `encoreFeatures.crew` (rejecting with `'CrewDisabled'` while off).
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import {
	CREW_IPC_CHANNELS,
	CREW_IPC_EVENTS,
	type CrewAnalyticsRequest,
	type CrewBanterHistoryFilter,
	type CrewBanterRequest,
	type CrewDiagramExportRequest,
	type CrewDiagramExportResult,
	type CrewDiffAttributionRequest,
	type CrewDossierExportRequest,
	type CrewDossierExportResult,
	type CrewDossierRequest,
	type CrewDraftSquadRequest,
	type CrewExecutiveReviewRequest,
	type CrewFederationSnapshotRequest,
	type CrewHighlightsRequest,
	type CrewLocalInferenceProbeRequest,
	type CrewMeterRequest,
	type CrewModelEfficacyRequest,
	type CrewPersonaPackToggleRequest,
	type CrewPostureGetRequest,
	type CrewPostureSetRequest,
	type CrewPushbackListRequest,
	type CrewRefreshHighlightRequest,
	type CrewResolveWorkspaceHashRequest,
	type CrewResolveWorkspaceHashResult,
	type CrewRosterFilter,
	type CrewSetVisibilityRequest,
	type CrewSetVisibilityResult,
	type CrewSettingsPatch,
	type CrewSetupCancelResult,
	type CrewSetupUpdateOptions,
	type CrewStandupDigestRequest,
	type CrewStatusRequest,
	type CrewTaskGraphRequest,
	type CrewTasksFilter,
	type CrewTrophiesRequest,
	type CrewValidateRepoFilePathRequest,
	type CrewWatchdogAckRequest,
	type CrewWatchdogAckResult,
	type CrewYearbookRequest,
} from '../../shared/crew/ipc';
import type {
	CrewBanterEvent,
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
	CrewYearbookCard,
} from '../../shared/crew/types';

/** Creates the Maestro Crew API namespace exposed as `window.maestro.crew`. */
export function createCrewApi() {
	return {
		/** High-level Crew plugin & reconciliation status summary. */
		getStatus: (req?: CrewStatusRequest): Promise<CrewStatusSummary> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.status, req),

		/** Merged roster of Crew personas with hired/benched and live engagement state. */
		getRoster: (filter?: CrewRosterFilter): Promise<CrewPersonaProfile[]> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.roster, filter),

		/** Full persona dossier fusing audited KPIs, 5-horizon highlights, and non-VV social stats. */
		getDossier: (req: CrewDossierRequest): Promise<CrewDossier> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.dossier, req),

		/** Export persona dossier as Markdown or JSON (INV-CREW-FUN-01 executive firewall). */
		exportDossier: (req: CrewDossierExportRequest): Promise<CrewDossierExportResult> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.dossierExport, req),

		/** Compute all 5 contribution spotlight horizons for a persona. */
		getHighlights: (
			req: CrewHighlightsRequest
		): Promise<Record<CrewContributionHorizon, CrewContributionHighlight>> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.highlights, req),

		/** Re-evaluate one spotlight horizon (with optional fail-closed zero-tool AI polish). */
		refreshHighlight: (req: CrewRefreshHighlightRequest): Promise<CrewContributionHighlight> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.refreshHighlight, req),

		/** List discovered Crew / FlashMob task sessions. */
		listTasks: (filter?: CrewTasksFilter): Promise<CrewTaskSession[]> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.tasks, filter),

		/** Project deterministic live progress & UML graph for one task (supports `atStep` replay). */
		getTaskGraph: (req: CrewTaskGraphRequest): Promise<CrewGraphModel | null> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.taskGraph, req),

		/** Export a task diagram as JSON, Mermaid `.mmd`, or safe XML-escaped standalone SVG. */
		exportDiagram: (req: CrewDiagramExportRequest): Promise<CrewDiagramExportResult> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.diagramExport, req),

		/** Apply an explicit roster mutation (`hire`, `bench`, `setAlterEgo`, `setNickname`, `setBanterLevel`, `kudos`, `pinHighlight`). */
		applyRosterAction: (action: CrewRosterAction): Promise<CrewPersonaProfile> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.rosterAction, action),

		/** Trigger a playful banter interaction (`poke`, `roast`, `hype`, `pip`, `watercooler`). */
		triggerBanter: (req: CrewBanterRequest): Promise<CrewBanterEvent> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.banter, req),

		/** Retrieve recent watercooler / banter history. */
		getBanterHistory: (filter?: CrewBanterHistoryFilter): Promise<CrewBanterEvent[]> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.banterHistory, filter),

		/** Read Crew plugin settings (with read-only posture badge). */
		getSettings: (): Promise<CrewSettings> => ipcRenderer.invoke(CREW_IPC_CHANNELS.settingsGet),

		/** Update mutable Crew plugin settings. */
		updateSettings: (patch: CrewSettingsPatch): Promise<CrewSettings> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.settingsSet, patch),

		/** Read CrewFlashMob runtime config (`turn-cap.json`, `auto-update.json`, `user-style.json`). */
		getFlashMobConfig: (): Promise<CrewFlashMobRuntimeConfig> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.flashmobConfigGet),

		/** Atomically validate and update CrewFlashMob runtime config files (desktop-only). */
		updateFlashMobConfig: (
			patch: CrewFlashMobRuntimeConfigPatch
		): Promise<CrewFlashMobRuntimeConfig> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.flashmobConfigSet, patch),

		/** Probe a loopback Ollama or OpenAI-compatible local inference endpoint for available models. */
		probeLocalInference: (
			req?: CrewLocalInferenceProbeRequest
		): Promise<CrewLocalInferenceProbeResult> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.probeLocalInference, req),

		/** Execute the ephemeral Chaos Drill adversarial security self-test. */
		runChaosDrill: (): Promise<CrewChaosDrillReport> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.chaosDrill),

		/** Force a fresh ingestion snapshot across ledger, workspaces, and Maestro stats. */
		refresh: (): Promise<CrewStatusSummary> => ipcRenderer.invoke(CREW_IPC_CHANNELS.refresh),

		/** Resolve a canonical 16-hex-char Crew workspace hash on the host (never touches local fs when `isRemote: true`). */
		resolveWorkspaceHash: (
			req: CrewResolveWorkspaceHashRequest
		): Promise<CrewResolveWorkspaceHashResult> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.resolveWorkspaceHash, req),

		/** Pause or resume live watchers and coalesced broadcasts when the Crew UI is parked/blurred. */
		setVisibility: (req: CrewSetVisibilityRequest): Promise<CrewSetVisibilityResult> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.setVisibility, req),

		/** Fast, zero-network read-only readiness probe listing any missing Crew components. */
		getSetupStatus: (): Promise<CrewSetupReadiness> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.setupStatus),

		/** Dry-run preview of target repos, personas, and harness config paths without mutating disk. */
		previewSetupInstall: (opts?: Partial<CrewSetupInstallOptions>): Promise<CrewSetupInstallPlan> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.setupPreview, {
				preset: 'all',
				antigravityMode: 'skills',
				...opts,
			}),

		/** Run host-owned One-Click Crew install (`shell: false`) followed by end-to-end validation. */
		installCrew: (opts?: Partial<CrewSetupInstallOptions>): Promise<CrewSetupValidationReceipt> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.setupInstall, {
				preset: 'all',
				antigravityMode: 'skills',
				...opts,
			}),

		/** Fast-forward update local CrewFlashMob checkout and re-sync selected harnesses. */
		updateCrew: (opts?: CrewSetupUpdateOptions): Promise<CrewSetupValidationReceipt> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.setupUpdate, opts),

		/** Run post-install validation (`doctor`, `status`, `plan`, and `chaos-drill`). */
		validateCrewSetup: (): Promise<CrewSetupValidationReceipt> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.setupValidate),

		/** Cancel an in-flight One-Click Crew install/update via `AbortController`. */
		cancelSetupInstall: (): Promise<CrewSetupCancelResult> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.setupCancel),

		/** Compute a validated pre-flight squad draft with Estimated Relative Weight & `[CREW-DRAFT]` preamble. */
		draftSquad: (req?: CrewDraftSquadRequest): Promise<CrewSquadDraft> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.draftSquad, req),

		/** List open (or all) `[CREW-PUSHBACK]` decision cards. */
		listPushbacks: (req?: CrewPushbackListRequest): Promise<CrewPushbackItem[]> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.pushbackList, req),

		/** Resolve a `[CREW-PUSHBACK]` card via the single-writer Crew CLI bridge (with local journal fallback). */
		resolvePushback: (req: CrewPushbackResolveRequest): Promise<CrewPushbackReceipt> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.pushbackResolve, req),

		/** Read effective workspace Rigor & Autonomy posture overrides. */
		getPosture: (req?: CrewPostureGetRequest): Promise<CrewPostureConfig> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.postureGet, req),

		/** Persist editable workspace or per-persona Rigor/Autonomy overrides in Maestro cache. */
		setPosture: (req: CrewPostureSetRequest): Promise<CrewPostureConfig> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.postureSet, req),

		/** Read live `[crew-meter]` cost/token projections and Watchdog burn/INV-LLM-07 alerts. */
		getMeter: (req?: CrewMeterRequest): Promise<CrewMeterSnapshot> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.meterGet, req),

		/** Acknowledge/snooze a Watchdog alert for the remainder of its active run. */
		acknowledgeWatchdogAlert: (req: CrewWatchdogAckRequest): Promise<CrewWatchdogAckResult> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.watchdogAck, req),

		/** Resolve per-file Crew attribution for a git diff (Floor #11, <= 200 files). */
		getDiffAttribution: (req?: CrewDiffAttributionRequest): Promise<CrewDiffAttributionMap> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.diffAttribution, req),

		/** Canonical repo-root containment check before opening diff files in preview (Floor #11). */
		validateRepoFilePath: (
			req: CrewValidateRepoFilePathRequest
		): Promise<CrewSafeRepoPathCheckResult> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.validateRepoFilePath, req),

		/** Compute `$0` local Cost-to-VV Efficiency Quadrant scatter report. */
		getEfficiencyQuadrant: (req?: CrewAnalyticsRequest): Promise<CrewQuadrantReport> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.analyticsQuadrant, req),

		/** Compute `$0` local Writer x Verifier Chemistry & Friction Matrix report. */
		getChemistryMatrix: (req?: CrewAnalyticsRequest): Promise<CrewChemistryReport> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.analyticsChemistry, req),

		/** Compute the 5 canonical receipt-backed personal records/milestones for a persona. */
		getTrophyCase: (req: CrewTrophiesRequest): Promise<CrewTrophyCase> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.trophies, req),

		/** Compute `$0` local Model Efficacy analytics report across Work Domains or Task Shapes. */
		getModelEfficacy: (req?: CrewModelEfficacyRequest): Promise<CrewModelEfficacyReport> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.modelEfficacy, req),

		/** Atomically validate and persist a harness profile override (desktop-only). */
		updateModelProfile: (
			req: CrewModelProfilePatchRequest
		): Promise<CrewModelProfileMutationReceipt> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.modelProfileUpdate, req),

		/** Atomically reset a custom harness profile override (desktop-only). */
		resetModelProfile: (
			req: string | CrewModelProfileResetRequest
		): Promise<CrewModelProfileMutationReceipt> =>
			ipcRenderer.invoke(
				CREW_IPC_CHANNELS.modelProfileReset,
				typeof req === 'string' ? { modelKey: req } : req
			),

		/** Generate `$0` deterministic Shift Handoff / Crew Standup digest (optional zero-tool AI polish). */
		getStandupDigest: (req?: CrewStandupDigestRequest): Promise<CrewStandupDigest> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.standupDigest, req),

		/** Export a completed passing Crew DAG to a Draft Auto Run Playbook (Floor #9; never auto-runs). */
		exportDagAsPlaybook: (req: CrewPlaybookExportRequest): Promise<CrewPlaybookExportReceipt> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.exportPlaybook, req),

		/** Generate a strictly audited Executive Impact Review (`md` or `json`) across `1W | 1M | 1Q | 1Y`. */
		exportExecutiveReview: (req?: CrewExecutiveReviewRequest): Promise<CrewExecutiveReview> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.exportReview, req),

		/** Generate a Crew Yearbook Card (`md`, `svg`, or `json`; defaults to `sanitized: true`). */
		exportYearbook: (req?: CrewYearbookRequest): Promise<CrewYearbookCard> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.exportYearbook, req),

		/** List installed Tier-0 `crewPersonaPacks` with Floor #8 provenance and opt-in state. */
		listPersonaPacks: (): Promise<CrewPersonaPackSummary[]> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.packsList),

		/** Explicitly opt in a Tier-0 community `crewPersonaPacks` pack in `crew-cache.sqlite`. */
		optInPersonaPack: (req: CrewPersonaPackToggleRequest): Promise<CrewPersonaPackSummary> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.packOptIn, req),

		/** Explicitly opt out a Tier-0 community `crewPersonaPacks` pack in `crew-cache.sqlite`. */
		optOutPersonaPack: (req: CrewPersonaPackToggleRequest): Promise<CrewPersonaPackSummary> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.packOptOut, req),

		/** List read-only hosted remote peers (desktop-only, Floor #7). */
		listFederationPeers: (): Promise<CrewFederationPeerSummary[]> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.federationPeers),

		/** Fetch bounded memory-only read-only Crew snapshot for one hosted remote peer (desktop-only, Floor #7). */
		getFederationSnapshot: (
			req: CrewFederationSnapshotRequest
		): Promise<CrewFederationPeerSnapshot | null> =>
			ipcRenderer.invoke(CREW_IPC_CHANNELS.federationSnapshot, req),

		/** Subscribe to coalesced (`<= 4 Hz` / `250ms`) Crew state delta pushes. Returns unsubscribe fn. */
		onStateChanged: (handler: (delta: CrewStateDelta) => void): (() => void) =>
			subscribeIpc(CREW_IPC_EVENTS.stateChanged, handler),

		/** Subscribe to phased One-Click Crew setup progress events. Returns unsubscribe fn. */
		onSetupProgress: (handler: (event: CrewSetupProgressEvent) => void): (() => void) =>
			subscribeIpc(CREW_IPC_EVENTS.setupProgress, handler),
	};
}

export type CrewApi = ReturnType<typeof createCrewApi>;
