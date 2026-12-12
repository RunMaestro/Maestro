/**
 * @vitest-environment jsdom
 */

import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	CREW_TX_VISUAL_COLLAPSED_KEY,
	CREW_TX_VISUAL_LAYOUT_KEY,
	buildSampleCrewGraph,
	buildSampleCrewRoster,
	buildSampleCrewTask,
	readStoredTxVisualCollapsed,
	readStoredTxVisualLayout,
	useCrewStore,
} from '../../../renderer/stores/crewStore';
import {
	clearCrewWorkspaceHashCache,
	computeCrewWorkspaceHash,
	normalizeWorkspacePathForHash,
} from '../../../renderer/utils/crewWorkspaceHash';
import type {
	CrewBanterEvent,
	CrewChaosDrillReport,
	CrewDossier,
	CrewFederationPeerSnapshot,
	CrewFederationPeerSummary,
	CrewGraphModel,
	CrewLocalInferenceProbeResult,
	CrewMeterSnapshot,
	CrewModelEfficacyReport,
	CrewModelProfileMutationReceipt,
	CrewPersonaProfile,
	CrewPostureConfig,
	CrewPushbackItem,
	CrewPushbackReceipt,
	CrewSettings,
	CrewSetupInstallPlan,
	CrewSetupProgressEvent,
	CrewSetupReadiness,
	CrewSetupValidationReceipt,
	CrewSquadDraft,
	CrewStateDelta,
	CrewStatusSummary,
	CrewTaskSession,
} from '../../../shared/crew/types';

function makeProfile(id = 'neckbeard'): CrewPersonaProfile {
	return {
		id,
		handle: id === 'neckbeard' ? 'NeckBeard' : id,
		displayName: id === 'neckbeard' ? 'NeckBeard' : id,
		version: '1.0.0',
		kind: 'core',
		squad: 'build',
		roleSummary: 'Core engineering correctness',
		wireEnvelope: '[NECKBEARD-DONE]',
		storeFile: '.neckbeard.json',
		skills: [id],
		gates: ['Safe', 'Fast', 'Done'],
		pushbackDomain: 'engineering_correctness',
		alterEgos: [{ id: 'ashy-larry', name: 'Ashy Larry' }],
		activeAlterEgoId: 'ashy-larry',
		avatarDataUrl: null,
		accentColor: '1',
		installed: true,
		hired: true,
		engagementStatus: 'engaged',
		rigorLevel: 'full',
		banterLevel: 'playful',
		nickname: null,
		source: 'builtin_fallback',
	};
}

function makeSettings(overrides: Partial<CrewSettings> = {}): CrewSettings {
	return {
		configDirOverride: null,
		workspaceScope: 'current',
		defaultBanterLevel: 'playful',
		defaultWindowMode: 'rolling',
		spotlightAiPolishEnabled: false,
		spotlightProvider: 'auto',
		showLiveStatusBarChip: true,
		powerUserMode: false,
		customDraftDirectiveTemplate: null,
		localInference: {
			enabled: false,
			protocol: 'ollama',
			endpoint: 'http://127.0.0.1:11434',
			model: '',
		},
		...overrides,
	};
}

function makeTask(taskId = 'task-1'): CrewTaskSession {
	const base = buildSampleCrewTask();
	return { ...base, taskId, title: 'Real FlashMob Task' };
}

function makeGraph(taskId = 'task-1'): CrewGraphModel {
	const sample = buildSampleCrewGraph(null);
	return {
		...sample,
		taskId,
		nodes: sample.nodes.map((n) => (n.personaId === 'neckbeard' ? { ...n, status: 'blocked' } : n)),
	};
}

function makeDossier(personaId = 'neckbeard'): CrewDossier {
	return {
		profile: makeProfile(personaId),
		horizon: 'week',
		windowMode: 'rolling',
		workspaceScope: 'current',
		sanitized: false,
		kpis: {
			auditedVv: 12,
			verifiedRunsCount: 6,
			sampleTier: 'developing',
			firstPassGateRatePct: 83.3,
			firstPassWilsonCi: { lowPct: 43.6, highPct: 97.0 },
			vvPerDollar: 24,
			vvPerMillionBillableTokens: 180,
			grossVvPerMillionTokens: 120,
			totalBillableTokens: 66_000,
			totalGrossTokens: 100_000,
			totalCostUsd: 0.5,
			pricedTurnCoveragePct: 100,
			cacheHitPct: 40,
			invLlm07ChurnCount: 0,
			specialtyCounters: [],
		},
		trendPoints: [],
		latencyStats: {
			sampleCount: 6,
			p50Ms: 1200,
			iqrMs: 400,
			p95Ms: null,
		},
		teammates: [],
		highlights: {},
		watercoolerStats: {
			nonVvWatermark: 'Watercooler - Non-VV',
			kudosCount: 1,
			pokeCount: 2,
			roastCount: 0,
			pipCount: 0,
			recentKudos: [],
		},
		gateLedgerBadge: 'BULLETPROOF',
	};
}

function makeModelEfficacyReport(
	overrides: Partial<CrewModelEfficacyReport> = {}
): CrewModelEfficacyReport {
	return {
		generatedAtMs: 1_700_000_000_000,
		horizon: 'all',
		lens: 'domain',
		groupVersions: true,
		workspaceScope: 'current',
		enclaveNotice: null,
		dataSource: 'sqlite',
		totalRuns: 6,
		modelsTracked: 1,
		untaggedRunCount: 0,
		untaggedSharePct: 0,
		populatedBucketCount: 1,
		isSparseCoverage: false,
		buckets: [],
		byModel: [],
		cells: {},
		fleetStatsByBucket: {},
		leadersByBucket: {},
		workTracks: [],
		paretoByAxis: {
			costPerPass: {
				xAxis: 'costPerPass',
				lowerXBetter: true,
				points: [],
				frontierModelKeysPassRate: [],
				frontierModelKeysFirstPass: [],
				bench: [],
			},
			vvuPerDollar: {
				xAxis: 'vvuPerDollar',
				lowerXBetter: false,
				points: [],
				frontierModelKeysPassRate: [],
				frontierModelKeysFirstPass: [],
				bench: [],
			},
			medianSpeed: {
				xAxis: 'medianSpeed',
				lowerXBetter: true,
				points: [],
				frontierModelKeysPassRate: [],
				frontierModelKeysFirstPass: [],
				bench: [],
			},
			vvuPerMtok: {
				xAxis: 'vvuPerMtok',
				lowerXBetter: false,
				points: [],
				frontierModelKeysPassRate: [],
				frontierModelKeysFirstPass: [],
				bench: [],
			},
		},
		topologyComparisons: [],
		sliceDegradation: [],
		verifierFamilies: [],
		verifierPairs: [],
		crossFamilyLift: {
			crossFamilyCatchRatePct: null,
			sameFamilyCatchRatePct: null,
			crossFamilySlices: 0,
			sameFamilySlices: 0,
		},
		personaLanes: [],
		sessionFootprint: [],
		userProfiles: {},
		recommendations: [],
		warnings: [],
		...overrides,
	};
}

function createMockCrewBridge() {
	let stateCb: ((delta: CrewStateDelta) => void) | null = null;
	let setupCb: ((ev: CrewSetupProgressEvent) => void) | null = null;
	const unsubState = vi.fn();
	const unsubSetup = vi.fn();

	const status: CrewStatusSummary = {
		enabled: true,
		installed: true,
		activeTaskCount: 1,
		engagedPersonaCount: 3,
		totalPersonaCount: 15,
		ledgerConnected: false,
		openPushbackCount: 0,
		activeWatchdogAlertCount: 0,
		lastRefreshedAtMs: Date.now(),
	};

	const readiness: CrewSetupReadiness = {
		ready: true,
		checkedAtMs: Date.now(),
		hasGit: true,
		hasNode18Plus: true,
		nodeVersion: 'v22.10.0',
		cliInstalled: true,
		cliVersion: '1.2.0',
		repoInstalled: true,
		installedPersonaIds: ['neckbeard', 'hipster'],
		expectedPersonaCount: 15,
		harnesses: [],
		antigravityDriftDetected: false,
		ledgerDbPresent: false,
		missingComponents: [],
		recommendedPreset: 'all',
	};

	const validationReceipt: CrewSetupValidationReceipt = {
		passed: true,
		summary: 'All checks passed',
		checkedAtMs: Date.now(),
		readiness,
		checks: [],
	};

	const bridge = {
		getStatus: vi.fn().mockResolvedValue(status),
		getRoster: vi.fn().mockResolvedValue([makeProfile('neckbeard'), makeProfile('hipster')]),
		listTasks: vi.fn().mockResolvedValue([makeTask('task-1')]),
		getTaskGraph: vi.fn().mockResolvedValue(makeGraph('task-1')),
		getDossier: vi.fn().mockResolvedValue(makeDossier('neckbeard')),
		refreshHighlight: vi.fn().mockResolvedValue({
			horizon: 'week',
			status: 'verified',
			summary: 'Polished summary',
			aiPolished: true,
			cisScore: 0.92,
			cisProfile: 'standard_delivery',
			vvAwarded: 12,
			winner: null,
			runnersUp: [],
		}),
		applyRosterAction: vi
			.fn()
			.mockResolvedValue({ ...makeProfile('neckbeard'), nickname: 'Larry' }),
		triggerBanter: vi.fn().mockResolvedValue({
			id: 'banter-1',
			kind: 'poke',
			personaId: 'neckbeard',
			targetPersonaId: null,
			reply: 'Tests are green.',
			aiGenerated: false,
			createdAtMs: 123456,
		} satisfies CrewBanterEvent),
		getBanterHistory: vi.fn().mockResolvedValue([]),
		getSettings: vi.fn().mockResolvedValue(makeSettings()),
		updateSettings: vi.fn().mockImplementation(async (patch) => makeSettings(patch)),
		probeLocalInference: vi.fn().mockResolvedValue({
			reachable: true,
			protocol: 'ollama',
			endpoint: 'http://127.0.0.1:11434',
			models: ['qwen3:latest'],
			latencyMs: 18,
			error: null,
		} satisfies CrewLocalInferenceProbeResult),
		exportDiagram: vi.fn().mockResolvedValue({
			format: 'mermaid',
			content: 'sequenceDiagram\nA->>B: hi',
			sanitized: false,
		}),
		exportDossier: vi.fn().mockResolvedValue({
			format: 'md',
			content: '# Dossier',
			sanitized: false,
		}),
		runChaosDrill: vi.fn().mockResolvedValue({
			passed: true,
			summary: '5/5 passed',
			durationMs: 22,
			checks: [{ id: 'wal', label: 'WAL', passed: true, detail: 'ok' }],
		} satisfies CrewChaosDrillReport),
		refresh: vi.fn().mockResolvedValue(undefined),
		setVisibility: vi.fn().mockResolvedValue(undefined),
		getSetupStatus: vi.fn().mockResolvedValue(readiness),
		previewSetupInstall: vi.fn().mockResolvedValue({
			preset: 'all',
			actions: [],
			targetDirs: [],
			dryRun: true,
		} satisfies CrewSetupInstallPlan),
		installCrew: vi.fn().mockResolvedValue(validationReceipt),
		updateCrew: vi.fn().mockResolvedValue(validationReceipt),
		validateCrewSetup: vi.fn().mockResolvedValue(validationReceipt),
		cancelSetupInstall: vi.fn().mockResolvedValue({ cancelled: true }),
		draftSquad: vi.fn().mockResolvedValue({
			presetId: 'founding-5',
			personas: ['neckbeard', 'hipster'],
			targetMode: 'composer',
			preamble: '[CREW-DRAFT preset=founding-5 personas=neckbeard,hipster]',
			estimatedTokens: 12_000,
			estimatedCostUsd: 0.12,
			verificationMode: 'full_3_gate_flashmob',
			historicalSamples: 0,
		} satisfies CrewSquadDraft),
		listPushbacks: vi.fn().mockResolvedValue([
			{
				pushbackId: 'pb-1',
				taskId: 'task-1',
				personaId: 'neckbeard',
				displayName: 'NeckBeard',
				domain: 'engineering_correctness',
				severity: 'critical',
				status: 'open',
				summary: 'Needs origin check',
				evidenceSnippet: 'pkce.ts',
				workspaceLabel: 'repo',
				createdAtMs: 1000,
				resolutionReason: null,
				resolutionSource: null,
				resolvedAtMs: null,
			} satisfies CrewPushbackItem,
		]),
		resolvePushback: vi.fn().mockResolvedValue({
			ok: true,
			journalId: 'j-1',
			pushbackId: 'pb-1',
			action: 'approve',
			status: 'approved',
			persistedTo: 'local_journal',
			crewCliSynced: false,
			cliExitCode: null,
			reasonRedacted: 'Approved',
			actor: 'human-desktop',
			resolvedAtMs: 2000,
			item: null,
		} satisfies CrewPushbackReceipt),
		getPosture: vi.fn().mockResolvedValue({
			rigor: 'full',
			autonomy: 'critical-only',
			workspaceId: 'ws-1',
			source: 'default',
			updatedAtMs: 1000,
		} satisfies CrewPostureConfig),
		setPosture: vi.fn().mockResolvedValue({
			rigor: 'paranoid',
			autonomy: 'boardroom',
			workspaceId: 'ws-1',
			source: 'override',
			updatedAtMs: 2000,
		} satisfies CrewPostureConfig),
		getMeter: vi.fn().mockResolvedValue({
			meters: [],
			alerts: [
				{
					alertId: 'alert-1',
					kind: 'token_spike',
					severity: 'warning',
					personaId: 'neckbeard',
					runOrSliceKey: 'slice-1',
					workspaceId: 'ws-1',
					summary: 'Token spike',
					billableTokens: 40_000,
					baselineP50Tokens: 10_000,
					acknowledged: false,
					createdAtMs: 1000,
				},
			],
		} satisfies CrewMeterSnapshot),
		acknowledgeWatchdogAlert: vi.fn().mockResolvedValue({ acknowledged: true }),
		listFederationPeers: vi.fn().mockResolvedValue([
			{
				peerId: 'peer-1',
				hostLabel: 'mini-mac',
				online: true,
				offline: false,
				stale: false,
				latencyMs: 14,
				activeTaskCount: 1,
				lastSyncedAtMs: 1000,
			} satisfies CrewFederationPeerSummary,
		]),
		getFederationSnapshot: vi.fn().mockResolvedValue({
			peerId: 'peer-1',
			hostLabel: 'mini-mac',
			roster: [makeProfile('hipster')],
			tasks: [makeTask('peer-task-1')],
			graphsByTaskId: {},
			fetchedAtMs: 2000,
		} satisfies CrewFederationPeerSnapshot),
		getModelEfficacy: vi.fn().mockResolvedValue(makeModelEfficacyReport()),
		updateModelProfile: vi.fn().mockResolvedValue({
			ok: true,
			action: 'update',
			modelKey: 'claude-opus-4-6',
			profile: { promptWeight: 'lean' },
			previousProfile: null,
			updatedAt: '2026-12-10T00:00:00.000Z',
		} satisfies CrewModelProfileMutationReceipt),
		resetModelProfile: vi.fn().mockResolvedValue({
			ok: true,
			action: 'reset',
			modelKey: 'claude-opus-4-6',
			profile: null,
			previousProfile: { promptWeight: 'lean' },
			removed: true,
			updatedAt: '2026-12-10T00:00:00.000Z',
		} satisfies CrewModelProfileMutationReceipt),
		onStateChanged: vi.fn((cb: (delta: CrewStateDelta) => void) => {
			stateCb = cb;
			return unsubState;
		}),
		onSetupProgress: vi.fn((cb: (ev: CrewSetupProgressEvent) => void) => {
			setupCb = cb;
			return unsubSetup;
		}),
	};

	return {
		bridge,
		unsubState,
		unsubSetup,
		emitState: (delta: CrewStateDelta) => stateCb?.(delta),
		emitSetup: (ev: CrewSetupProgressEvent) => setupCb?.(ev),
	};
}

describe('crewStore', () => {
	const originalMaestro = (window as unknown as { maestro?: unknown }).maestro;

	beforeEach(() => {
		localStorage.clear();
		useCrewStore.setState({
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
			workspaceHash: 'ws-1',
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
			modelEfficacy: null,
			modelEfficacyLoading: false,
			modelEfficacyError: null,
			modelEfficacyLens: 'domain',
			modelEfficacyHorizon: 'all',
			modelEfficacyGroupVersions: true,
			modelEfficacySubView: 'profiles',
			modelProfileSaving: false,
		});
	});

	afterEach(() => {
		(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
		vi.restoreAllMocks();
	});

	it('persists layout, collapse, floating state, and rejects invalid layout keys', () => {
		expect(readStoredTxVisualLayout()).toBe('score');
		expect(readStoredTxVisualCollapsed()).toBe(false);

		useCrewStore.getState().setTxVisualLayout('diorama');
		expect(useCrewStore.getState().txVisualLayout).toBe('diorama');
		expect(localStorage.getItem(CREW_TX_VISUAL_LAYOUT_KEY)).toBe('diorama');
		expect(readStoredTxVisualLayout()).toBe('diorama');

		useCrewStore.getState().setTxVisualLayout('invalid' as never);
		expect(useCrewStore.getState().txVisualLayout).toBe('score');

		useCrewStore.getState().setTxVisualCollapsed(true);
		expect(useCrewStore.getState().txVisualCollapsed).toBe(true);
		expect(localStorage.getItem(CREW_TX_VISUAL_COLLAPSED_KEY)).toBe('true');
		expect(readStoredTxVisualCollapsed()).toBe(true);

		useCrewStore.getState().setFloating(true);
		useCrewStore.getState().setFloatingPosition({ x: 120, y: 80 });
		expect(useCrewStore.getState().floating).toBe(true);
		expect(useCrewStore.getState().floatingPosition).toEqual({ x: 120, y: 80 });
	});

	it('builds sandboxed sample roster, task, and step-sliced sample graph', () => {
		const roster = buildSampleCrewRoster();
		expect(roster.length).toBeGreaterThanOrEqual(15);
		expect(roster.some((p) => p.id === 'hipster' && p.engagementStatus === 'engaged')).toBe(true);

		useCrewStore.getState().setSampleRunActive(true);
		expect(useCrewStore.getState().sampleRunActive).toBe(true);
		expect(useCrewStore.getState().graph?.sequenceSteps.length).toBeGreaterThan(5);

		useCrewStore.getState().setAtStep(3);
		expect(useCrewStore.getState().graph?.sequenceSteps.length).toBe(3);

		useCrewStore.getState().setSampleRunActive(false);
		expect(useCrewStore.getState().sampleRunActive).toBe(false);
		expect(useCrewStore.getState().graph).toBeNull();
	});

	it('loads snapshot, task graph, dossier, highlights, roster actions, banter, exports, and handles errors', async () => {
		const { bridge } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		await useCrewStore.getState().loadSnapshot();
		expect(useCrewStore.getState().tasks).toHaveLength(1);
		expect(useCrewStore.getState().selectedTaskId).toBe('task-1');
		expect(useCrewStore.getState().graph?.taskId).toBe('task-1');

		await useCrewStore.getState().loadDossier('neckbeard', 'month', 'calendar');
		expect(useCrewStore.getState().dossier?.profile.id).toBe('neckbeard');
		expect(useCrewStore.getState().dossierHorizon).toBe('month');
		expect(useCrewStore.getState().dossierWindowMode).toBe('calendar');

		await useCrewStore.getState().refreshHighlight('neckbeard', 'week', true);
		expect(useCrewStore.getState().dossier?.highlights.week?.summary).toBe('Polished summary');

		useCrewStore.getState().setSelectedPersonaId('neckbeard');
		const updatedProfile = await useCrewStore.getState().applyRosterAction({
			personaId: 'neckbeard',
			action: 'setNickname',
			nickname: 'Larry',
		});
		expect(updatedProfile?.nickname).toBe('Larry');
		expect(useCrewStore.getState().dossier?.profile.nickname).toBe('Larry');

		// Kudos action triggers dossier reload for active persona
		bridge.getDossier.mockClear();
		await useCrewStore.getState().applyRosterAction({
			personaId: 'neckbeard',
			action: 'kudos',
			kudosNote: 'Solid tests',
		});
		expect(bridge.getDossier).toHaveBeenCalledTimes(1);

		const banter = await useCrewStore.getState().triggerBanter('poke', 'neckbeard');
		expect(banter?.reply).toBe('Tests are green.');
		expect(useCrewStore.getState().activePokeBubble?.displayName).toBe('NeckBeard');

		const exportedDiag = await useCrewStore.getState().exportDiagram('task-1', 'mermaid');
		expect(exportedDiag?.format).toBe('mermaid');

		const exportedDos = await useCrewStore.getState().exportDossier('neckbeard', 'md', false);
		expect(exportedDos?.format).toBe('md');

		const drill = await useCrewStore.getState().runChaosDrill();
		expect(drill?.passed).toBe(true);

		const probe = await useCrewStore.getState().probeLocalInference();
		expect(probe?.reachable).toBe(true);

		await useCrewStore.getState().updateSettings({ defaultBanterLevel: 'off' });
		expect(useCrewStore.getState().settings?.defaultBanterLevel).toBe('off');

		await useCrewStore.getState().forceRefresh();
		expect(bridge.refresh).toHaveBeenCalledTimes(1);

		await useCrewStore.getState().setVisibility(true);
		expect(useCrewStore.getState().visibilityPaused).toBe(true);
		expect(bridge.setVisibility).toHaveBeenCalledWith({ paused: true });

		// Error paths
		bridge.getTaskGraph.mockRejectedValueOnce(new Error('graph boom'));
		await useCrewStore.getState().loadTaskGraph('task-1', null);
		expect(useCrewStore.getState().graphError).toBe('graph boom');

		bridge.getDossier.mockRejectedValueOnce(new Error('dossier boom'));
		await useCrewStore.getState().loadDossier('neckbeard');
		expect(useCrewStore.getState().dossierError).toBe('dossier boom');

		bridge.probeLocalInference.mockRejectedValueOnce(
			new Error("Error invoking remote method 'crew:probe': Error: loopback only")
		);
		const failedProbe = await useCrewStore.getState().probeLocalInference();
		expect(failedProbe).toBeNull();
		expect(useCrewStore.getState().localInferenceError).toBe('loopback only');
	});

	it('handles setup lifecycle, Phase 6 control loop, watchdog ack, and Federation peers', async () => {
		const { bridge } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		await useCrewStore.getState().loadSnapshot();
		const readiness = await useCrewStore.getState().loadSetupStatus();
		expect(readiness?.ready).toBe(true);

		const plan = await useCrewStore.getState().previewSetupInstall({ preset: 'founding-5' });
		expect(plan?.dryRun).toBe(true);

		const installRes = await useCrewStore.getState().installCrew({ preset: 'all' });
		expect(installRes?.passed).toBe(true);

		const updateRes = await useCrewStore.getState().updateCrew();
		expect(updateRes?.passed).toBe(true);

		const validateRes = await useCrewStore.getState().validateCrewSetup();
		expect(validateRes?.passed).toBe(true);

		useCrewStore.setState({ setupInstalling: true });
		expect(await useCrewStore.getState().cancelSetupInstall()).toBe(true);
		expect(useCrewStore.getState().setupInstalling).toBe(false);

		const draft = await useCrewStore.getState().requestDraftSquad({
			presetId: 'founding-5',
			targetMode: 'composer',
		});
		expect(draft?.personas).toContain('neckbeard');
		useCrewStore.getState().setDraftPreamble('[CREW-DRAFT custom]');
		expect(useCrewStore.getState().activeDraft?.preamble).toBe('[CREW-DRAFT custom]');
		useCrewStore.getState().clearActiveDraft();
		expect(useCrewStore.getState().activeDraft).toBeNull();

		const pbs = await useCrewStore.getState().loadPushbacks();
		expect(pbs).toHaveLength(1);
		const receipt = await useCrewStore.getState().resolvePushback({
			pushbackId: 'pb-1',
			action: 'approve',
			personaId: 'neckbeard',
		});
		expect(receipt?.ok).toBe(true);
		expect(useCrewStore.getState().pushbacks[0]?.status).toBe('approved');
		expect(
			useCrewStore.getState().graph?.nodes.find((n) => n.personaId === 'neckbeard')?.status
		).toBe('verified');

		const posture = await useCrewStore.getState().loadPosture();
		expect(posture?.rigor).toBe('full');
		const nextPosture = await useCrewStore.getState().setPosture({ rigor: 'paranoid' });
		expect(nextPosture?.rigor).toBe('paranoid');

		const meter = await useCrewStore.getState().loadMeter();
		expect(meter?.alerts).toHaveLength(1);
		const acked = await useCrewStore.getState().acknowledgeWatchdogAlert({
			alertId: 'alert-1',
			runOrSliceKey: 'slice-1',
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
		});
		expect(acked).toBe(true);
		expect(useCrewStore.getState().meterSnapshot?.alerts[0]?.acknowledged).toBe(true);

		const peers = await useCrewStore.getState().loadFederationPeers();
		expect(peers).toHaveLength(1);
		const peerSnap = await useCrewStore.getState().selectFederationPeer('peer-1');
		expect(peerSnap?.hostLabel).toBe('mini-mac');
		await useCrewStore.getState().selectFederationPeer(null);
		expect(useCrewStore.getState().selectedPeerId).toBeNull();
	});

	it('routes IPC state deltas & setup progress events and pauses while hidden', async () => {
		const { bridge, emitState, emitSetup, unsubState, unsubSetup } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		const unsubscribe = useCrewStore.getState().subscribeToEvents();
		useCrewStore.setState({ selectedPersonaId: 'neckbeard' });

		emitState({ kind: 'setup_updated' });
		emitState({ kind: 'banter_added' });
		emitState({ kind: 'pushback_updated' });
		emitState({ kind: 'posture_updated' });
		emitState({ kind: 'anomaly_alert' });
		emitState({ kind: 'dossier_invalidated', personaId: 'neckbeard' });
		emitState({ kind: 'graph_updated' });

		expect(bridge.getSetupStatus).toHaveBeenCalledTimes(1);
		expect(bridge.getBanterHistory).toHaveBeenCalledTimes(2);
		expect(bridge.listPushbacks).toHaveBeenCalledTimes(1);
		expect(bridge.getPosture).toHaveBeenCalledTimes(1);
		expect(bridge.getMeter).toHaveBeenCalledTimes(1);
		expect(bridge.getDossier).toHaveBeenCalledTimes(1);
		expect(bridge.getStatus).toHaveBeenCalledTimes(1);

		emitSetup({
			phase: 'downloading',
			progressPct: 45,
			message: 'Downloading CrewFlashMob',
			logLine: 'clone ok',
			error: null,
			timestampMs: Date.now(),
		});
		expect(useCrewStore.getState().setupInstalling).toBe(true);
		emitSetup({
			phase: 'ready',
			progressPct: 100,
			message: 'Done',
			logLine: null,
			error: null,
			timestampMs: Date.now(),
		});
		expect(useCrewStore.getState().setupInstalling).toBe(false);

		// Visibility pause suppresses deltas
		useCrewStore.setState({ visibilityPaused: true });
		bridge.getSetupStatus.mockClear();
		emitState({ kind: 'setup_updated' });
		expect(bridge.getSetupStatus).not.toHaveBeenCalled();

		unsubscribe();
		expect(unsubState).toHaveBeenCalledTimes(1);
		expect(unsubSetup).toHaveBeenCalledTimes(1);
	});

	it('propagates female alter-ego avatarDataUrl and alterEgoId consistently across roster, open dossier, and sample run preview', async () => {
		const { bridge } = createMockCrewBridge();
		const femaleAvatar = 'data:image/png;base64,ZmVtYWxlLXBvcnRyYWl0';
		const updatedHipster: CrewPersonaProfile = {
			...makeProfile('hipster'),
			alterEgos: [
				{ id: 'samuel', name: 'Slick Samuel' },
				{ id: 'samantha', name: 'Slick Samantha' },
			],
			activeAlterEgoId: 'samantha',
			avatarDataUrl: femaleAvatar,
		};
		bridge.applyRosterAction.mockResolvedValueOnce(updatedHipster);
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		await useCrewStore.getState().loadSnapshot();
		await useCrewStore.getState().loadDossier('hipster');
		// Seed dossier with hipster profile so we verify live dossier sync
		useCrewStore.setState((prev) => ({
			dossier: prev.dossier ? { ...prev.dossier, profile: makeProfile('hipster') } : prev.dossier,
		}));

		const result = await useCrewStore.getState().applyRosterAction({
			action: 'setAlterEgo',
			personaId: 'hipster',
			alterEgoId: 'samantha',
		});

		expect(result?.activeAlterEgoId).toBe('samantha');
		expect(result?.avatarDataUrl).toBe(femaleAvatar);

		const state = useCrewStore.getState();
		const rosterHipster = state.roster.find((p) => p.id === 'hipster');
		expect(rosterHipster?.activeAlterEgoId).toBe('samantha');
		expect(rosterHipster?.avatarDataUrl).toBe(femaleAvatar);
		expect(state.dossier?.profile.activeAlterEgoId).toBe('samantha');
		expect(state.dossier?.profile.avatarDataUrl).toBe(femaleAvatar);

		const sampleRoster = buildSampleCrewRoster(state.roster);
		const sampleHipster = sampleRoster.find((p) => p.id === 'hipster');
		expect(sampleHipster?.activeAlterEgoId).toBe('samantha');
		expect(sampleHipster?.avatarDataUrl).toBe(femaleAvatar);
		expect(sampleHipster?.alterEgos.map((a) => a.id)).toEqual(['samuel', 'samantha']);
	});

	it('computes WebCrypto workspaceHash matching Node sha256(path.resolve) and enforces 1-based sample atStep replay', async () => {
		clearCrewWorkspaceHashCache();
		const normalized = normalizeWorkspacePathForHash('/Users/demo/repos/../repos/maestro/');
		expect(normalized).toBe('/Users/demo/repos/maestro');

		const webHash = await computeCrewWorkspaceHash('/Users/demo/repos/maestro/');
		const nodeHash = crypto
			.createHash('sha256')
			.update('/Users/demo/repos/maestro')
			.digest('hex')
			.slice(0, 16);
		expect(webHash).toBe(nodeHash);

		useCrewStore.getState().setWorkspaceHash(webHash);
		expect(useCrewStore.getState().workspaceHash).toBe(nodeHash);

		// 1-based atStep contract on buildSampleCrewGraph: 0 clamps to 1 (non-empty), 1..14 exact
		const step0 = buildSampleCrewGraph(0);
		const step1 = buildSampleCrewGraph(1);
		const step14 = buildSampleCrewGraph(14);
		expect(step0.atStep).toBe(1);
		expect(step0.sequenceSteps).toHaveLength(1);
		expect(step0.sequenceSteps[0].stepIndex).toBe(1);
		expect(step1.atStep).toBe(1);
		expect(step1.sequenceSteps).toHaveLength(1);
		expect(step14.atStep).toBe(14);
		expect(step14.sequenceSteps).toHaveLength(14);
		expect(step14.sequenceSteps[13].stepIndex).toBe(14);
	});

	it('guards loadSnapshot, loadTaskGraph, loadDossier, and selectFederationPeer with monotonic sequence checks against out-of-order responses', async () => {
		const { bridge } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		// 1. loadTaskGraph: stale response #1 resolves AFTER newer response #2 -> #2 wins
		let resolveGraph1!: (g: CrewGraphModel) => void;
		let resolveGraph2!: (g: CrewGraphModel) => void;
		bridge.getTaskGraph
			.mockImplementationOnce(
				() =>
					new Promise<CrewGraphModel>((r) => {
						resolveGraph1 = r;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<CrewGraphModel>((r) => {
						resolveGraph2 = r;
					})
			);
		const pGraph1 = useCrewStore.getState().loadTaskGraph('task-old', null);
		const pGraph2 = useCrewStore.getState().loadTaskGraph('task-new', null);
		resolveGraph2(makeGraph('task-new'));
		await pGraph2;
		resolveGraph1(makeGraph('task-old'));
		await pGraph1;
		expect(useCrewStore.getState().graph?.taskId).toBe('task-new');

		// 2. loadDossier: stale response #1 resolves AFTER newer response #2 -> #2 wins
		let resolveDos1!: (d: CrewDossier) => void;
		let resolveDos2!: (d: CrewDossier) => void;
		bridge.getDossier
			.mockImplementationOnce(
				() =>
					new Promise<CrewDossier>((r) => {
						resolveDos1 = r;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<CrewDossier>((r) => {
						resolveDos2 = r;
					})
			);
		const pDos1 = useCrewStore.getState().loadDossier('hipster');
		const pDos2 = useCrewStore.getState().loadDossier('neckbeard');
		resolveDos2(makeDossier('neckbeard'));
		await pDos2;
		resolveDos1(makeDossier('hipster'));
		await pDos1;
		expect(useCrewStore.getState().dossier?.profile.id).toBe('neckbeard');

		// 3. selectFederationPeer: stale response for peer-old resolves AFTER peer-new -> peer-new wins
		let resolvePeer1!: (s: CrewFederationPeerSnapshot) => void;
		let resolvePeer2!: (s: CrewFederationPeerSnapshot) => void;
		bridge.getFederationSnapshot
			.mockImplementationOnce(
				() =>
					new Promise<CrewFederationPeerSnapshot>((r) => {
						resolvePeer1 = r;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<CrewFederationPeerSnapshot>((r) => {
						resolvePeer2 = r;
					})
			);
		const pPeer1 = useCrewStore.getState().selectFederationPeer('peer-old');
		const pPeer2 = useCrewStore.getState().selectFederationPeer('peer-new');
		resolvePeer2({
			peerId: 'peer-new',
			hostLabel: 'new-host',
			roster: [],
			tasks: [],
			graphsByTaskId: {},
			fetchedAtMs: 2000,
		} as unknown as CrewFederationPeerSnapshot);
		await pPeer2;
		resolvePeer1({
			peerId: 'peer-old',
			hostLabel: 'old-host',
			roster: [],
			tasks: [],
			graphsByTaskId: {},
			fetchedAtMs: 1000,
		} as unknown as CrewFederationPeerSnapshot);
		await pPeer1;
		expect(useCrewStore.getState().federationSnapshot?.peerId).toBe('peer-new');

		// 4. loadSnapshot: stale snapshot #1 resolves AFTER snapshot #2 -> #2 wins
		let resolveTasks1!: (t: CrewTaskSession[]) => void;
		let resolveTasks2!: (t: CrewTaskSession[]) => void;
		bridge.listTasks
			.mockImplementationOnce(
				() =>
					new Promise<CrewTaskSession[]>((r) => {
						resolveTasks1 = r;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<CrewTaskSession[]>((r) => {
						resolveTasks2 = r;
					})
			);
		useCrewStore.setState({ settings: makeSettings() });
		const pSnap1 = useCrewStore.getState().loadSnapshot();
		const pSnap2 = useCrewStore.getState().loadSnapshot();
		resolveTasks2([makeTask('task-latest')]);
		await pSnap2;
		resolveTasks1([makeTask('task-stale')]);
		await pSnap1;
		expect(useCrewStore.getState().tasks.map((t) => t.taskId)).toEqual(['task-latest']);
	});

	it('hydrates persisted workspaceScope & defaultWindowMode in loadSnapshot(), invalidates caches on setWorkspaceScope & visibility resume, and enriches pinHighlight', async () => {
		const { bridge } = createMockCrewBridge();
		bridge.getSettings.mockResolvedValue(
			makeSettings({ workspaceScope: 'all', defaultWindowMode: 'calendar' })
		);
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		// 1. Initial loadSnapshot hydrates persisted workspaceScope='all' and defaultWindowMode='calendar'
		await useCrewStore.getState().loadSnapshot();
		expect(useCrewStore.getState().workspaceScope).toBe('all');
		expect(useCrewStore.getState().dossierWindowMode).toBe('calendar');
		expect(bridge.listTasks).toHaveBeenLastCalledWith(
			expect.objectContaining({ workspaceScope: 'all' })
		);

		// 2. applyRosterAction('pinHighlight') forwards active windowMode and workspaceScopeKey
		bridge.applyRosterAction.mockClear();
		await useCrewStore.getState().applyRosterAction({
			action: 'pinHighlight',
			personaId: 'neckbeard',
			horizon: 'week',
			candidateId: 'cand-9',
		});
		expect(bridge.applyRosterAction).toHaveBeenCalledWith(
			expect.objectContaining({
				action: 'pinHighlight',
				windowMode: 'calendar',
				workspaceScope: 'all',
				workspaceScopeKey: 'all',
			})
		);

		// 3. setWorkspaceScope invalidates dependent caches and triggers reload
		useCrewStore.setState({
			dossier: makeDossier('neckbeard'),
			selectedPersonaId: 'neckbeard',
			graph: makeGraph('task-1'),
			pushbacks: [
				{
					pushbackId: 'stale-pb',
					personaId: 'neckbeard',
					severity: 'critical',
					status: 'open',
					createdAtMs: 1,
				} as unknown as CrewPushbackItem,
			],
		});
		bridge.listPushbacks.mockClear();
		bridge.getMeter.mockClear();
		bridge.getDossier.mockClear();
		useCrewStore.getState().setWorkspaceScope('current');
		expect(useCrewStore.getState().workspaceScope).toBe('current');
		expect(useCrewStore.getState().graph).toBeNull();
		expect(useCrewStore.getState().dossier).toBeNull();
		expect(useCrewStore.getState().pushbacks).toEqual([]);
		expect(bridge.listPushbacks).toHaveBeenCalledTimes(1);
		expect(bridge.getMeter).toHaveBeenCalledTimes(1);
		expect(bridge.getDossier).toHaveBeenCalledTimes(1);

		// 4. Resuming from visibility pause refreshes snapshot, dossier, pushbacks, and meter
		await useCrewStore.getState().setVisibility(true);
		bridge.getStatus.mockClear();
		bridge.getDossier.mockClear();
		bridge.listPushbacks.mockClear();
		bridge.getMeter.mockClear();
		await useCrewStore.getState().setVisibility(false);
		expect(bridge.getStatus).toHaveBeenCalledTimes(1);
		expect(bridge.getDossier).toHaveBeenCalledTimes(1);
		expect(bridge.listPushbacks).toHaveBeenCalledTimes(1);
		expect(bridge.getMeter).toHaveBeenCalledTimes(1);
	});

	it('ME-02-02: guards loadModelEfficacy with monotonic sequence checks, reloads on workspace scope/hash changes when activeTab=models, and handles profile mutations & errors', async () => {
		const { bridge } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		// 1. Default Model Efficacy state & activeTab='models'
		useCrewStore.getState().setActiveTab('models');
		expect(useCrewStore.getState().activeTab).toBe('models');
		expect(useCrewStore.getState().modelEfficacyLens).toBe('domain');
		expect(useCrewStore.getState().modelEfficacyHorizon).toBe('all');
		expect(useCrewStore.getState().modelEfficacyGroupVersions).toBe(true);
		expect(useCrewStore.getState().modelEfficacySubView).toBe('profiles');

		// 2. Monotonic sequence guard: stale slow lens reply cannot overwrite newer taskShape reply
		let resolveOld!: (r: CrewModelEfficacyReport) => void;
		let resolveNew!: (r: CrewModelEfficacyReport) => void;
		bridge.getModelEfficacy
			.mockImplementationOnce(
				() =>
					new Promise<CrewModelEfficacyReport>((r) => {
						resolveOld = r;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<CrewModelEfficacyReport>((r) => {
						resolveNew = r;
					})
			);

		const pOld = useCrewStore.getState().loadModelEfficacy({ lens: 'domain', horizon: '1w' });
		const pNew = useCrewStore
			.getState()
			.loadModelEfficacy({ lens: 'taskShape', horizon: '1m', groupVersions: false });

		resolveNew(
			makeModelEfficacyReport({
				lens: 'taskShape',
				horizon: '1m',
				groupVersions: false,
				totalRuns: 42,
			})
		);
		await pNew;
		resolveOld(makeModelEfficacyReport({ lens: 'domain', horizon: '1w', totalRuns: 3 }));
		await pOld;

		expect(useCrewStore.getState().modelEfficacy?.lens).toBe('taskShape');
		expect(useCrewStore.getState().modelEfficacy?.totalRuns).toBe(42);
		expect(useCrewStore.getState().modelEfficacyLens).toBe('taskShape');
		expect(useCrewStore.getState().modelEfficacyHorizon).toBe('1m');
		expect(useCrewStore.getState().modelEfficacyGroupVersions).toBe(false);
		expect(useCrewStore.getState().modelEfficacyLoading).toBe(false);

		// 3. Changing workspaceScope and workspaceHash while activeTab='models' reloads modelEfficacy
		bridge.getModelEfficacy.mockClear();
		useCrewStore.getState().setWorkspaceScope('all');
		expect(bridge.getModelEfficacy).toHaveBeenCalledWith(
			expect.objectContaining({ workspaceScope: 'all' })
		);

		bridge.getModelEfficacy.mockClear();
		useCrewStore.getState().setWorkspaceHash('ws-2');
		expect(bridge.getModelEfficacy).toHaveBeenCalledWith(
			expect.objectContaining({ workspaceHash: 'ws-2' })
		);

		// Changing workspaceScope while on another tab clears modelEfficacy without fetching
		useCrewStore.getState().setActiveTab('stage');
		bridge.getModelEfficacy.mockClear();
		useCrewStore.getState().setWorkspaceScope('current');
		expect(useCrewStore.getState().modelEfficacy).toBeNull();
		expect(bridge.getModelEfficacy).not.toHaveBeenCalled();

		// 4. updateModelProfile & resetModelProfile refresh modelEfficacy and surface structured errors
		useCrewStore.getState().setActiveTab('models');
		bridge.getModelEfficacy.mockClear();
		const updated = await useCrewStore.getState().updateModelProfile({
			modelKey: 'claude-opus-4-6',
			patch: { promptWeight: 'lean' },
		});
		expect(updated.ok).toBe(true);
		expect(useCrewStore.getState().modelProfileSaving).toBe(false);
		expect(bridge.getModelEfficacy).toHaveBeenCalledTimes(1);

		bridge.getModelEfficacy.mockClear();
		const resetRes = await useCrewStore.getState().resetModelProfile('claude-opus-4-6');
		expect(resetRes.ok).toBe(true);
		expect(resetRes.previousProfile).toEqual({ promptWeight: 'lean' });
		expect(bridge.getModelEfficacy).toHaveBeenCalledTimes(1);

		// Rejected IPC returns structured { ok: false, error } without throwing
		bridge.updateModelProfile.mockRejectedValueOnce(
			new Error("Error invoking remote method 'crew:model-profile-update': Error: invalid patch")
		);
		const failedUpdate = await useCrewStore.getState().updateModelProfile({
			modelKey: 'claude-opus-4-6',
			patch: { promptWeight: 'lean' },
		});
		expect(failedUpdate.ok).toBe(false);
		expect(failedUpdate.error).toBe('invalid patch');
		expect(useCrewStore.getState().modelEfficacyError).toBe('invalid patch');
		expect(useCrewStore.getState().modelProfileSaving).toBe(false);

		bridge.resetModelProfile.mockRejectedValueOnce(new Error('disk readonly'));
		const failedReset = await useCrewStore.getState().resetModelProfile('claude-opus-4-6');
		expect(failedReset.ok).toBe(false);
		expect(failedReset.error).toBe('disk readonly');
		expect(useCrewStore.getState().modelEfficacyError).toBe('disk readonly');
		expect(useCrewStore.getState().modelProfileSaving).toBe(false);
	});

	it('refreshes Model Efficacy on live state deltas when activeTab=models and not paused', () => {
		const { bridge } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		useCrewStore.setState({
			activeTab: 'models',
			visibilityPaused: false,
			sampleRunActive: false,
			atStep: null,
			selectedPersonaId: 'neckbeard',
		});

		bridge.getModelEfficacy.mockClear();
		useCrewStore.getState().handleStateDelta({
			revision: 1,
			timestampMs: 1000,
			kind: 'task_updated',
		});
		expect(bridge.getModelEfficacy).toHaveBeenCalledTimes(1);

		bridge.getModelEfficacy.mockClear();
		useCrewStore.getState().handleStateDelta({
			revision: 2,
			timestampMs: 2000,
			kind: 'graph_updated',
		});
		expect(bridge.getModelEfficacy).toHaveBeenCalledTimes(1);

		bridge.getModelEfficacy.mockClear();
		useCrewStore.getState().handleStateDelta({
			revision: 3,
			timestampMs: 3000,
			kind: 'dossier_invalidated',
			personaId: 'neckbeard',
		});
		expect(bridge.getModelEfficacy).toHaveBeenCalledTimes(1);

		// Does not refresh when visibilityPaused is true
		bridge.getModelEfficacy.mockClear();
		useCrewStore.setState({ visibilityPaused: true });
		useCrewStore.getState().handleStateDelta({
			revision: 4,
			timestampMs: 4000,
			kind: 'task_updated',
		});
		expect(bridge.getModelEfficacy).not.toHaveBeenCalled();

		// Does not refresh Model Efficacy when on another tab
		bridge.getModelEfficacy.mockClear();
		useCrewStore.setState({ visibilityPaused: false, activeTab: 'stage' });
		useCrewStore.getState().handleStateDelta({
			revision: 5,
			timestampMs: 5000,
			kind: 'task_updated',
		});
		expect(bridge.getModelEfficacy).not.toHaveBeenCalled();
	});

	it('resets stranded dossierLoading and modelEfficacyLoading when workspace scope/hash invalidates in-flight requests', async () => {
		const { bridge } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		let resolveDossier!: (d: CrewDossier) => void;
		let resolveEfficacy!: (r: CrewModelEfficacyReport) => void;
		bridge.getDossier.mockImplementationOnce(
			() =>
				new Promise<CrewDossier>((r) => {
					resolveDossier = r;
				})
		);
		bridge.getModelEfficacy.mockImplementationOnce(
			() =>
				new Promise<CrewModelEfficacyReport>((r) => {
					resolveEfficacy = r;
				})
		);

		useCrewStore.setState({
			activeTab: 'stage',
			selectedPersonaId: null,
			dossierModalPersonaId: null,
		});

		const pendingDossier = useCrewStore.getState().loadDossier('neckbeard');
		const pendingEfficacy = useCrewStore.getState().loadModelEfficacy();
		expect(useCrewStore.getState().dossierLoading).toBe(true);
		expect(useCrewStore.getState().modelEfficacyLoading).toBe(true);

		// Switching workspaceScope while neither dossier nor models tab is active invalidates both in-flight calls
		useCrewStore.getState().setWorkspaceScope('all');
		expect(useCrewStore.getState().dossierLoading).toBe(false);
		expect(useCrewStore.getState().modelEfficacyLoading).toBe(false);

		resolveDossier(makeDossier('neckbeard'));
		resolveEfficacy(makeModelEfficacyReport({ totalRuns: 99 }));
		await Promise.all([pendingDossier, pendingEfficacy]);

		expect(useCrewStore.getState().dossier).toBeNull();
		expect(useCrewStore.getState().modelEfficacy).toBeNull();
		expect(useCrewStore.getState().dossierLoading).toBe(false);
		expect(useCrewStore.getState().modelEfficacyLoading).toBe(false);

		// setWorkspaceHash while not on models tab also clears stranded modelEfficacyLoading
		let resolveEfficacy2!: (r: CrewModelEfficacyReport) => void;
		bridge.getModelEfficacy.mockImplementationOnce(
			() =>
				new Promise<CrewModelEfficacyReport>((r) => {
					resolveEfficacy2 = r;
				})
		);
		const pendingEfficacy2 = useCrewStore.getState().loadModelEfficacy();
		expect(useCrewStore.getState().modelEfficacyLoading).toBe(true);
		useCrewStore.getState().setWorkspaceHash('ws-next');
		expect(useCrewStore.getState().modelEfficacyLoading).toBe(false);
		resolveEfficacy2(makeModelEfficacyReport({ totalRuns: 77 }));
		await pendingEfficacy2;
		expect(useCrewStore.getState().modelEfficacy).toBeNull();
	});

	it('rejects stale out-of-order responses in loadPushbacks, loadPosture, and loadMeter', async () => {
		const { bridge } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		// 1. loadPushbacks seq guard
		let resolvePbOld!: (items: CrewPushbackItem[]) => void;
		let resolvePbNew!: (items: CrewPushbackItem[]) => void;
		bridge.listPushbacks
			.mockImplementationOnce(
				() =>
					new Promise<CrewPushbackItem[]>((r) => {
						resolvePbOld = r;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<CrewPushbackItem[]>((r) => {
						resolvePbNew = r;
					})
			);
		const pbOld = useCrewStore.getState().loadPushbacks();
		const pbNew = useCrewStore.getState().loadPushbacks();
		const freshPb = [{ pushbackId: 'pb-fresh', status: 'open' } as unknown as CrewPushbackItem];
		const stalePb = [{ pushbackId: 'pb-stale', status: 'open' } as unknown as CrewPushbackItem];
		resolvePbNew(freshPb);
		await pbNew;
		resolvePbOld(stalePb);
		await pbOld;
		expect(useCrewStore.getState().pushbacks).toEqual(freshPb);
		expect(useCrewStore.getState().pushbacksLoading).toBe(false);

		// 2. loadPosture seq guard
		let resolvePostureOld!: (p: CrewPostureConfig) => void;
		let resolvePostureNew!: (p: CrewPostureConfig) => void;
		bridge.getPosture
			.mockImplementationOnce(
				() =>
					new Promise<CrewPostureConfig>((r) => {
						resolvePostureOld = r;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<CrewPostureConfig>((r) => {
						resolvePostureNew = r;
					})
			);
		const posOld = useCrewStore.getState().loadPosture('ws-old');
		const posNew = useCrewStore.getState().loadPosture('ws-new');
		const freshPosture: CrewPostureConfig = {
			rigor: 'fast',
			autonomy: 'hands-off',
			workspaceId: 'ws-new',
			source: 'workspace',
			updatedAtMs: 2000,
		};
		const stalePosture: CrewPostureConfig = {
			rigor: 'full',
			autonomy: 'pair',
			workspaceId: 'ws-old',
			source: 'workspace',
			updatedAtMs: 1000,
		};
		resolvePostureNew(freshPosture);
		await posNew;
		resolvePostureOld(stalePosture);
		await posOld;
		expect(useCrewStore.getState().posture).toEqual(freshPosture);

		// 3. loadMeter seq guard
		let resolveMeterOld!: (m: CrewMeterSnapshot) => void;
		let resolveMeterNew!: (m: CrewMeterSnapshot) => void;
		bridge.getMeter
			.mockImplementationOnce(
				() =>
					new Promise<CrewMeterSnapshot>((r) => {
						resolveMeterOld = r;
					})
			)
			.mockImplementationOnce(
				() =>
					new Promise<CrewMeterSnapshot>((r) => {
						resolveMeterNew = r;
					})
			);
		const meterOld = useCrewStore.getState().loadMeter();
		const meterNew = useCrewStore.getState().loadMeter();
		const freshMeter = {
			meters: [],
			alerts: [],
			updatedAtMs: 2000,
		} as unknown as CrewMeterSnapshot;
		const staleMeter = {
			meters: [],
			alerts: [],
			updatedAtMs: 1000,
		} as unknown as CrewMeterSnapshot;
		resolveMeterNew(freshMeter);
		await meterNew;
		resolveMeterOld(staleMeter);
		await meterOld;
		expect(useCrewStore.getState().meterSnapshot).toEqual(freshMeter);
	});

	it('refreshes dependent slices when updateSettings changes workspaceScope or defaultWindowMode', async () => {
		const { bridge } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		useCrewStore.setState({
			activeTab: 'models',
			workspaceScope: 'current',
			dossierWindowMode: 'rolling',
			selectedPersonaId: 'neckbeard',
			dossier: makeDossier('neckbeard'),
		});

		bridge.getStatus.mockClear();
		bridge.getDossier.mockClear();
		bridge.getModelEfficacy.mockClear();
		bridge.listPushbacks.mockClear();
		bridge.getMeter.mockClear();

		await useCrewStore.getState().updateSettings({ workspaceScope: 'all' });
		expect(useCrewStore.getState().workspaceScope).toBe('all');
		expect(bridge.getStatus).toHaveBeenCalledTimes(1);
		expect(bridge.getDossier).toHaveBeenCalledTimes(1);
		expect(bridge.getModelEfficacy).toHaveBeenCalledTimes(1);
		expect(bridge.listPushbacks).toHaveBeenCalledTimes(1);
		expect(bridge.getMeter).toHaveBeenCalledTimes(1);

		bridge.getDossier.mockClear();
		bridge.getStatus.mockClear();
		bridge.updateSettings.mockResolvedValueOnce(
			makeSettings({ workspaceScope: 'all', defaultWindowMode: 'calendar' })
		);
		await useCrewStore.getState().updateSettings({ defaultWindowMode: 'calendar' });
		expect(useCrewStore.getState().dossierWindowMode).toBe('calendar');
		expect(bridge.getDossier).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', windowMode: 'calendar' })
		);
		expect(bridge.getStatus).not.toHaveBeenCalled();
	});

	it('discards late requestDraftSquad replies after clearActiveDraft (Greptile P2 #5)', async () => {
		const { bridge } = createMockCrewBridge();
		let resolveDraft: ((value: CrewSquadDraft) => void) | null = null;
		bridge.draftSquad.mockImplementationOnce(
			() =>
				new Promise<CrewSquadDraft>((resolve) => {
					resolveDraft = resolve;
				})
		);
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		const pending = useCrewStore.getState().requestDraftSquad({
			presetId: 'founding-5',
			targetMode: 'composer',
		});
		expect(useCrewStore.getState().draftLoading).toBe(true);

		// User clicks Off before the draft request resolves
		useCrewStore.getState().clearActiveDraft();
		expect(useCrewStore.getState().activeDraft).toBeNull();
		expect(useCrewStore.getState().draftLoading).toBe(false);

		resolveDraft?.({
			presetId: 'founding-5',
			personas: ['neckbeard', 'edgelord'],
			preamble: '[CREW-DRAFT preset=founding-5]',
			autonomy: 'critical-only',
			verificationMode: 'full_3_gate_flashmob',
			expectedWaves: 1,
			targetMode: 'composer',
			generatedAtMs: Date.now(),
			weightEstimate: {
				label: 'Estimated Relative Weight',
				relativeWeight: 2.1,
				weightTier: 'moderate',
				confidence: 'heuristic_prior',
				verificationMode: 'full_3_gate_flashmob',
				verificationMultiplier: 1.35,
				expectedWaves: 1,
				waveMultiplier: 1,
				historicalMedianTokensPerSlice: null,
				personas: [],
				historicalCostBandNote: null,
				disclaimer: 'Estimated prior',
			},
		});

		const returned = await pending;
		expect(returned).toBeNull();
		expect(useCrewStore.getState().activeDraft).toBeNull();
		expect(useCrewStore.getState().draftLoading).toBe(false);
	});

	it('clears previous peer snapshot on peer switch and refreshes selected peer snapshot on task_updated delta', async () => {
		const { bridge } = createMockCrewBridge();
		const snapA = {
			peerId: 'peer-a',
			hostLabel: 'Host A',
			fetchedAtMs: 1000,
			stale: false,
			offline: false,
			tasks: [],
			roster: [],
			graphsByTaskId: {},
		};
		const snapB = {
			peerId: 'peer-b',
			hostLabel: 'Host B',
			fetchedAtMs: 2000,
			stale: false,
			offline: false,
			tasks: [],
			roster: [],
			graphsByTaskId: {},
		};
		let resolvePeerB: ((val: typeof snapB) => void) | null = null;
		bridge.getFederationSnapshot.mockImplementation(async ({ peerId }: { peerId: string }) => {
			if (peerId === 'peer-a') return snapA;
			return new Promise((resolve) => {
				resolvePeerB = resolve;
			});
		});
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		await useCrewStore.getState().selectFederationPeer('peer-a');
		expect(useCrewStore.getState().federationSnapshot?.peerId).toBe('peer-a');

		// Switching to peer-b clears peer-a snapshot immediately before peer-b resolves
		const switchPromise = useCrewStore.getState().selectFederationPeer('peer-b');
		expect(useCrewStore.getState().selectedPeerId).toBe('peer-b');
		expect(useCrewStore.getState().federationSnapshot).toBeNull();
		resolvePeerB?.(snapB);
		await switchPromise;
		expect(useCrewStore.getState().federationSnapshot?.peerId).toBe('peer-b');

		// Incoming task_updated mirror delta refreshes federation peers and selected snapshot
		bridge.listFederationPeers.mockClear();
		bridge.getFederationSnapshot.mockClear();
		bridge.getFederationSnapshot.mockResolvedValueOnce({ ...snapB, fetchedAtMs: 3000 });
		useCrewStore.getState().handleStateDelta({ kind: 'task_updated', taskId: 'task-1' });
		await Promise.resolve();
		await Promise.resolve();
		expect(bridge.listFederationPeers).toHaveBeenCalledTimes(1);
		expect(bridge.getFederationSnapshot).toHaveBeenCalledWith({ peerId: 'peer-b' });
	});

	it('binds posture save completion to the initiating workspace without cancelling a newer workspace read', async () => {
		const { bridge } = createMockCrewBridge();
		let resolveSaveA: ((val: CrewPostureConfig) => void) | null = null;
		let resolveReadB: ((val: CrewPostureConfig) => void) | null = null;
		bridge.setPosture.mockImplementationOnce(
			() =>
				new Promise<CrewPostureConfig>((resolve) => {
					resolveSaveA = resolve;
				})
		);
		bridge.getPosture.mockImplementationOnce(
			() =>
				new Promise<CrewPostureConfig>((resolve) => {
					resolveReadB = resolve;
				})
		);
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		useCrewStore.setState({ workspaceHash: 'hash-a', posture: null });
		const saveA = useCrewStore.getState().setPosture({ rigor: 'paranoid' });

		// User switches to workspace B and starts B's read before A's save resolves
		useCrewStore.setState({ workspaceHash: 'hash-b' });
		const readB = useCrewStore.getState().loadPosture('hash-b');

		resolveSaveA?.({
			workspaceId: 'hash-a',
			autonomy: 'critical-only',
			rigor: 'paranoid',
			personaRigorOverrides: {},
			updatedAtMs: 1000,
		});
		await saveA;
		// A's stale posture must not replace workspace B's display
		expect(useCrewStore.getState().posture).toBeNull();

		resolveReadB?.({
			workspaceId: 'hash-b',
			autonomy: 'boardroom',
			rigor: 'lite',
			personaRigorOverrides: {},
			updatedAtMs: 2000,
		});
		await readB;
		expect(useCrewStore.getState().posture?.workspaceId).toBe('hash-b');
		expect(useCrewStore.getState().posture?.rigor).toBe('lite');
	});

	it('limits optimistic pushback graph updates to the resolved pushback live task and reloads roster dossier on workspaceHash change', async () => {
		const { bridge } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		await useCrewStore.getState().loadSnapshot();
		await useCrewStore.getState().loadPushbacks();

		// Switch selected graph to a different task with the same blocked persona
		useCrewStore.setState((prev) => ({
			selectedTaskId: 'task-other',
			graph: prev.graph ? { ...prev.graph, taskId: 'task-other' } : null,
		}));
		await useCrewStore.getState().resolvePushback({
			pushbackId: 'pb-1',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'neckbeard',
		});
		// Must NOT patch task-other's blocked node
		expect(
			useCrewStore.getState().graph?.nodes.find((n) => n.personaId === 'neckbeard')?.status
		).toBe('blocked');

		// Changing workspaceHash under current scope clears stale dossier and reloads selectedPersonaId
		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'hash-1',
			selectedPersonaId: 'neckbeard',
			dossierModalPersonaId: null,
			dossier: makeDossier('neckbeard'),
		});
		bridge.getDossier.mockClear();
		useCrewStore.getState().setWorkspaceHash('hash-2');
		expect(useCrewStore.getState().dossier).toBeNull();
		expect(bridge.getDossier).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', workspaceHash: 'hash-2' })
		);
	});

	it('discards refreshHighlight results when windowMode or workspaceScope changes mid-flight and folds Windows drive letters in workspace hash', async () => {
		const { bridge } = createMockCrewBridge();
		let resolveHighlight: ((val: unknown) => void) | null = null;
		bridge.refreshHighlight.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveHighlight = resolve;
				})
		);
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		const baseDossier = makeDossier('neckbeard');
		useCrewStore.setState({
			workspaceScope: 'all',
			dossierWindowMode: 'rolling',
			dossier: baseDossier,
		});

		const pending = useCrewStore.getState().refreshHighlight('neckbeard', 'week', true);
		useCrewStore.setState({ dossierWindowMode: 'calendar' });

		resolveHighlight?.({
			horizon: 'week',
			windowMode: 'rolling',
			headline: 'Stale rolling headline',
			summary: 'Should be ignored',
		});
		await pending;
		expect(useCrewStore.getState().dossier?.highlights.week?.headline).not.toBe(
			'Stale rolling headline'
		);

		// Windows drive-letter folding matches Node host hashWorkspacePath and prefers explicit host hash
		expect(normalizeWorkspacePathForHash('C:\\Users\\Demo\\repo\\')).toBe('c:\\Users\\Demo\\repo');
		const upperHash = await computeCrewWorkspaceHash('C:\\Users\\Demo\\repo');
		const lowerHash = await computeCrewWorkspaceHash('c:\\Users\\Demo\\repo');
		expect(upperHash).toBe(lowerHash);
		expect(await computeCrewWorkspaceHash('/symlink/path', 'deadbeef12345678')).toBe(
			'deadbeef12345678'
		);
	});

	it('forwards sanitizedShareMode to bridge.refreshHighlight during Re-evaluate', async () => {
		const { bridge } = createMockCrewBridge();
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'hash-sanitized',
			dossierWindowMode: 'rolling',
			sanitizedShareMode: true,
			dossier: makeDossier('neckbeard'),
		});

		await useCrewStore.getState().refreshHighlight('neckbeard', 'week', false);
		expect(bridge.refreshHighlight).toHaveBeenCalledWith(
			expect.objectContaining({
				personaId: 'neckbeard',
				horizon: 'week',
				workspaceHash: 'hash-sanitized',
				sanitized: true,
			})
		);

		bridge.refreshHighlight.mockClear();
		useCrewStore.setState({ sanitizedShareMode: false });
		await useCrewStore.getState().refreshHighlight('neckbeard', 'week', false);
		expect(bridge.refreshHighlight).toHaveBeenCalledWith(
			expect.objectContaining({
				personaId: 'neckbeard',
				horizon: 'week',
				sanitized: false,
			})
		);
	});

	it('keeps modelProfileSaving true until loadModelEfficacy finishes refreshing, records modelEfficacyFilterKey, and clears stale posture on workspaceHash change', async () => {
		const { bridge } = createMockCrewBridge();
		let resolveRefresh: ((val: unknown) => void) | null = null;
		const refreshedReport = {
			generatedAtMs: 2_000,
			horizon: '1w' as const,
			lens: 'domain' as const,
			groupVersions: true,
			workspaceScope: 'current' as const,
			enclaveNotice: null,
			dataSource: 'empty' as const,
			totalRuns: 0,
			modelsTracked: 0,
			untaggedRunCount: 0,
			untaggedSharePct: 0,
			populatedBucketCount: 0,
			isSparseCoverage: false,
			buckets: [],
			byModel: [],
			cells: {},
			fleetStatsByBucket: {},
			leadersByBucket: {},
			workTracks: [],
			paretoByAxis: {} as never,
			topologyComparisons: [],
			sliceDegradation: [],
			verifierFamilies: [],
			verifierPairs: [],
			crossFamilyLift: {
				crossFamilyCatchRatePct: null,
				sameFamilyCatchRatePct: null,
				crossFamilySlices: 0,
				sameFamilySlices: 0,
			},
			personaLanes: [],
			sessionFootprint: [],
			userProfiles: {},
			recommendations: [],
			warnings: [],
		};
		bridge.getModelEfficacy.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveRefresh = resolve;
				})
		);
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		useCrewStore.setState({
			modelEfficacyHorizon: '1w',
			modelEfficacyLens: 'domain',
			modelEfficacyGroupVersions: true,
			workspaceScope: 'current',
			workspaceHash: 'ws-a',
			posture: {
				workspaceId: 'ws-a',
				rigor: 'full',
				autonomy: 'critical-only',
				personaRigorOverrides: {},
				persistenceTarget: 'maestro-cache',
				source: 'override',
				updatedAtMs: 1000,
				updatedBy: 'human',
			},
		});

		const savePromise = useCrewStore.getState().updateModelProfile({
			modelKey: 'claude-sonnet-4-6',
			patch: { promptWeight: 'lean' },
			expectedUpdatedAt: null,
		});

		// Wait for bridge.updateModelProfile to resolve and trigger loadModelEfficacy
		await Promise.resolve();
		await Promise.resolve();
		expect(bridge.getModelEfficacy).toHaveBeenCalledTimes(1);
		// modelProfileSaving MUST still be true while loadModelEfficacy refresh is in flight
		expect(useCrewStore.getState().modelProfileSaving).toBe(true);

		resolveRefresh?.(refreshedReport);
		const receipt = await savePromise;
		expect(receipt.ok).toBe(true);
		expect(useCrewStore.getState().modelProfileSaving).toBe(false);
		expect(useCrewStore.getState().modelEfficacyFilterKey).toBe(
			'1w::domain::grouped::current::ws-a'
		);

		// Switching workspaceHash clears workspace A's stale posture immediately
		useCrewStore.getState().setWorkspaceHash('ws-b');
		expect(useCrewStore.getState().posture).toBeNull();
	});

	it('retires unsanitized dossier and task graph immediately when enabling Share Mode and never restores them on fetch failure', async () => {
		const { bridge } = createMockCrewBridge();
		let rejectDossier: ((err: Error) => void) | null = null;
		let rejectGraph: ((err: Error) => void) | null = null;
		bridge.getDossier.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					rejectDossier = reject;
				})
		);
		bridge.getTaskGraph.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					rejectGraph = reject;
				})
		);
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		const unsanitizedDossier = makeDossier({ sanitized: false });
		const unsanitizedGraph = makeGraph({ taskId: 'task-share-1' });
		useCrewStore.setState({
			sanitizedShareMode: false,
			sampleRunActive: false,
			selectedTaskId: 'task-share-1',
			selectedPersonaId: 'neckbeard',
			dossierModalPersonaId: null,
			dossier: unsanitizedDossier,
			graph: unsanitizedGraph,
			dossierError: null,
			graphError: null,
		});

		useCrewStore.getState().setSanitizedShareMode(true);

		// Immediately retired while sanitized fetches are still pending
		expect(useCrewStore.getState().sanitizedShareMode).toBe(true);
		expect(useCrewStore.getState().dossier).toBeNull();
		expect(useCrewStore.getState().graph).toBeNull();
		expect(useCrewStore.getState().dossierLoading).toBe(true);
		expect(useCrewStore.getState().graphLoading).toBe(true);
		expect(bridge.getDossier).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', sanitized: true })
		);
		expect(bridge.getTaskGraph).toHaveBeenCalledWith(
			expect.objectContaining({ taskId: 'task-share-1', sanitized: true })
		);

		rejectDossier?.(new Error('Sanitized dossier IPC failed'));
		rejectGraph?.(new Error('Sanitized graph IPC failed'));
		await Promise.resolve();
		await Promise.resolve();

		// Errors are preserved and unsanitized data is never restored
		expect(useCrewStore.getState().dossier).toBeNull();
		expect(useCrewStore.getState().graph).toBeNull();
		expect(useCrewStore.getState().dossierError).toContain('Sanitized dossier IPC failed');
		expect(useCrewStore.getState().graphError).toContain('Sanitized graph IPC failed');
	});

	it('invalidates current-workspace tasks, pushbacks, meter, and graph when workspaceHash changes while preserving All Workspaces data', async () => {
		const { bridge } = createMockCrewBridge();
		let resolveLatePushbacks: ((items: CrewPushbackItem[]) => void) | null = null;
		let resolveLateMeter: ((snap: CrewMeterSnapshot) => void) | null = null;
		bridge.listPushbacks.mockImplementationOnce(
			() =>
				new Promise<CrewPushbackItem[]>((resolve) => {
					resolveLatePushbacks = resolve;
				})
		);
		bridge.getMeter.mockImplementationOnce(
			() =>
				new Promise<CrewMeterSnapshot>((resolve) => {
					resolveLateMeter = resolve;
				})
		);
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		const wsATask = makeTask({ taskId: 'task-ws-a', workspaceHash: 'ws-a' });
		const wsAGraph = makeGraph({ taskId: 'task-ws-a' });
		const wsAPushback: CrewPushbackItem = {
			pushbackId: 'PB-A',
			taskId: 'task-ws-a',
			personaId: 'edgelord',
			workspaceHash: 'ws-a',
			title: 'Workspace A Pushback',
			askSummary: 'Review WS-A',
			recommendedCall: 'Approve',
			severity: 'warn',
			safeGateHardBlock: false,
			status: 'open',
			createdAtMs: 1_750_000_000_000,
			resolvedAtMs: null,
			resolutionReason: null,
			resolutionSource: null,
		};
		const wsAMeter: CrewMeterSnapshot = {
			generatedAtMs: 1_750_000_000_000,
			meters: [],
			alerts: [],
		};

		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'ws-a',
			sampleRunActive: false,
			tasks: [wsATask],
			selectedTaskId: 'task-ws-a',
			graph: wsAGraph,
			graphSanitized: false,
			pushbacks: [wsAPushback],
			meterSnapshot: wsAMeter,
		});

		// Start slow WS-A requests, then switch to WS-B before they resolve
		const latePushbackPromise = useCrewStore.getState().loadPushbacks();
		const lateMeterPromise = useCrewStore.getState().loadMeter();

		useCrewStore.getState().setWorkspaceHash('ws-b');

		// Workspace A data must be cleared immediately in Current Workspace scope
		expect(useCrewStore.getState().workspaceHash).toBe('ws-b');
		expect(useCrewStore.getState().tasks).toEqual([]);
		expect(useCrewStore.getState().pushbacks).toEqual([]);
		expect(useCrewStore.getState().meterSnapshot).toBeNull();
		expect(useCrewStore.getState().graph).toBeNull();
		expect(useCrewStore.getState().selectedTaskId).toBeNull();

		// Late WS-A responses must NOT overwrite WS-B state
		resolveLatePushbacks?.([wsAPushback]);
		resolveLateMeter?.(wsAMeter);
		await latePushbackPromise;
		await lateMeterPromise;
		expect(useCrewStore.getState().pushbacks).toEqual([]);
		expect(useCrewStore.getState().meterSnapshot).toBeNull();

		// In All Workspaces scope, switching workspaceHash must preserve valid All Workspaces data
		useCrewStore.setState({
			workspaceScope: 'all',
			workspaceHash: 'ws-b',
			tasks: [wsATask],
			selectedTaskId: 'task-ws-a',
			graph: wsAGraph,
			pushbacks: [wsAPushback],
			meterSnapshot: wsAMeter,
		});
		useCrewStore.getState().setWorkspaceHash('ws-c');
		expect(useCrewStore.getState().tasks).toHaveLength(1);
		expect(useCrewStore.getState().pushbacks).toHaveLength(1);
		expect(useCrewStore.getState().meterSnapshot).toEqual(wsAMeter);
		expect(useCrewStore.getState().graph).toEqual(wsAGraph);
	});

	it('never overwrites a sanitized dossier profile with ordinary roster profiles on snapshot or roster mutation', async () => {
		const { bridge } = createMockCrewBridge();
		const ordinaryProfile: CrewPersonaProfile = {
			...makeProfile('neckbeard'),
			roleSummary: 'SECRET_INTERNAL_ROLE_DETAIL',
			nickname: 'InternalNick',
		};
		const sanitizedDossier: CrewDossier = {
			...makeDossier('neckbeard'),
			sanitized: true,
			profile: {
				...makeProfile('neckbeard'),
				roleSummary: '[REDACTED_ROLE]',
				nickname: null,
			},
		};
		bridge.getRoster.mockResolvedValue([ordinaryProfile]);
		bridge.applyRosterAction.mockResolvedValue(ordinaryProfile);
		bridge.getDossier.mockResolvedValue(sanitizedDossier);
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		useCrewStore.setState({
			sanitizedShareMode: true,
			selectedPersonaId: 'neckbeard',
			dossier: sanitizedDossier,
			roster: [ordinaryProfile],
		});

		await useCrewStore.getState().loadSnapshot({ preserveScope: true });
		expect(useCrewStore.getState().dossier?.sanitized).toBe(true);
		expect(useCrewStore.getState().dossier?.profile.roleSummary).toBe('[REDACTED_ROLE]');

		await useCrewStore.getState().applyRosterAction({
			action: 'hire',
			personaId: 'neckbeard',
		});
		expect(useCrewStore.getState().dossier?.sanitized).toBe(true);
		expect(useCrewStore.getState().dossier?.profile.roleSummary).toBe('[REDACTED_ROLE]');
		expect(bridge.getDossier).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', sanitized: true })
		);
	});

	it('does not let loadSettings silently overwrite live user-changed workspaceScope or dossierWindowMode', async () => {
		const { bridge } = createMockCrewBridge();
		bridge.getSettings.mockResolvedValue({
			enabled: true,
			autonomyLevel: 'critical_only',
			defaultBanterLevel: 'playful',
			banterMode: 'deterministic',
			workspaceScope: 'current',
			defaultWindowMode: 'rolling',
			spotlightAiPolishEnabled: false,
			spotlightProvider: 'auto',
			localInference: {
				enabled: false,
				protocol: 'ollama',
				endpoint: 'http://127.0.0.1:11434',
				model: '',
				timeoutMs: 8000,
			},
			enclaveMode: false,
		});
		(window as unknown as { maestro: { crew: typeof bridge } }).maestro = { crew: bridge };

		useCrewStore.setState({
			settings: null,
			workspaceScope: 'current',
			dossierWindowMode: 'rolling',
			userModifiedWorkspaceScope: false,
			userModifiedDossierWindowMode: false,
		});

		// User explicitly switches live filters before opening Settings
		useCrewStore.getState().setWorkspaceScope('all');
		useCrewStore.getState().setDossierWindowMode('calendar');

		await useCrewStore.getState().loadSettings();

		expect(useCrewStore.getState().workspaceScope).toBe('all');
		expect(useCrewStore.getState().dossierWindowMode).toBe('calendar');
		expect(useCrewStore.getState().settings?.workspaceScope).toBe('current');
	});
});
