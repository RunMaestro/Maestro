import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetStore } from '../../helpers/resetStores';
import {
	buildSampleCrewGraph,
	buildSampleCrewRoster,
	buildSampleCrewTask,
} from '../../../renderer/stores/crewDemoFixtures';
import {
	CREW_TX_VISUAL_COLLAPSED_KEY,
	CREW_TX_VISUAL_LAYOUT_KEY,
	readStoredTxVisualCollapsed,
	readStoredTxVisualLayout,
	useCrewStore,
} from '../../../renderer/stores/crewStore';
import type {
	CrewBanterEvent,
	CrewChaosDrillReport,
	CrewContributionHighlight,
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

function createDeferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makeProfile(
	id = 'neckbeard',
	overrides: Partial<CrewPersonaProfile> = {}
): CrewPersonaProfile {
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
		...overrides,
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
	} as CrewSettings;
}

function makeTask(taskId = 'task-1', overrides: Partial<CrewTaskSession> = {}): CrewTaskSession {
	return { ...buildSampleCrewTask(), taskId, title: 'Real FlashMob Task', ...overrides };
}

function makeGraph(taskId = 'task-1'): CrewGraphModel {
	const sample = buildSampleCrewGraph(null);
	return {
		...sample,
		taskId,
		nodes: sample.nodes.map((n) => (n.personaId === 'neckbeard' ? { ...n, status: 'blocked' } : n)),
	};
}

function makeDossier(personaId = 'neckbeard', overrides: Partial<CrewDossier> = {}): CrewDossier {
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
		latencyStats: { sampleCount: 6, p50Ms: 1200, iqrMs: 400, p95Ms: null },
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
		...overrides,
	};
}

function makeModelEfficacyReport(
	overrides: Partial<CrewModelEfficacyReport> = {}
): CrewModelEfficacyReport {
	const emptyAxis = (
		xAxis: 'costPerPass' | 'vvuPerDollar' | 'medianSpeed' | 'vvuPerMtok',
		lowerXBetter: boolean
	) => ({
		xAxis,
		lowerXBetter,
		points: [],
		frontierModelKeysPassRate: [],
		frontierModelKeysFirstPass: [],
		bench: [],
	});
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
			costPerPass: emptyAxis('costPerPass', true),
			vvuPerDollar: emptyAxis('vvuPerDollar', false),
			medianSpeed: emptyAxis('medianSpeed', true),
			vvuPerMtok: emptyAxis('vvuPerMtok', false),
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

function makePushback(overrides: Partial<CrewPushbackItem> = {}): CrewPushbackItem {
	return {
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
		...overrides,
	} as CrewPushbackItem;
}

function makeDraft(overrides: Partial<CrewSquadDraft> = {}): CrewSquadDraft {
	return {
		presetId: 'founding-5',
		personas: ['neckbeard', 'hipster'],
		targetMode: 'composer',
		preamble: '[CREW-DRAFT preset=founding-5 personas=neckbeard,hipster]',
		verificationMode: 'full_3_gate_flashmob',
		...overrides,
	} as CrewSquadDraft;
}

function setupCrewMocks() {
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
		lastRefreshedAtMs: 1_750_000_000_000,
	} as CrewStatusSummary;

	const readiness: CrewSetupReadiness = {
		ready: true,
		checkedAtMs: 1_750_000_000_000,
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
	} as CrewSetupReadiness;

	const validationReceipt: CrewSetupValidationReceipt = {
		passed: true,
		summary: 'All checks passed',
		checkedAtMs: 1_750_000_000_000,
		readiness,
		checks: [],
	};

	const crew = window.maestro.crew;
	vi.mocked(crew.getStatus).mockReset().mockResolvedValue(status);
	vi.mocked(crew.getRoster)
		.mockReset()
		.mockResolvedValue([makeProfile('neckbeard'), makeProfile('hipster')]);
	vi.mocked(crew.listTasks)
		.mockReset()
		.mockResolvedValue([makeTask('task-1')]);
	vi.mocked(crew.getTaskGraph).mockReset().mockResolvedValue(makeGraph('task-1'));
	vi.mocked(crew.getDossier).mockReset().mockResolvedValue(makeDossier('neckbeard'));
	vi.mocked(crew.refreshHighlight)
		.mockReset()
		.mockResolvedValue({
			horizon: 'week',
			status: 'verified',
			summary: 'Polished summary',
			aiPolished: true,
			cisScore: 0.92,
			cisProfile: 'standard_delivery',
			vvAwarded: 12,
			winner: null,
			runnersUp: [],
		} as unknown as CrewContributionHighlight);
	vi.mocked(crew.applyRosterAction)
		.mockReset()
		.mockResolvedValue(makeProfile('neckbeard', { nickname: 'Larry' }));
	vi.mocked(crew.triggerBanter)
		.mockReset()
		.mockResolvedValue({
			id: 'banter-1',
			kind: 'poke',
			personaId: 'neckbeard',
			targetPersonaId: null,
			reply: 'Tests are green.',
			aiGenerated: false,
			createdAtMs: 123456,
		} satisfies CrewBanterEvent);
	vi.mocked(crew.getBanterHistory).mockReset().mockResolvedValue([]);
	vi.mocked(crew.getSettings).mockReset().mockResolvedValue(makeSettings());
	vi.mocked(crew.updateSettings)
		.mockReset()
		.mockImplementation(async (patch) => makeSettings(patch as Partial<CrewSettings>));
	vi.mocked(crew.probeLocalInference)
		.mockReset()
		.mockResolvedValue({
			reachable: true,
			protocol: 'ollama',
			endpoint: 'http://127.0.0.1:11434',
			models: ['qwen3:latest'],
			latencyMs: 18,
			error: null,
		} satisfies CrewLocalInferenceProbeResult);
	vi.mocked(crew.exportDiagram)
		.mockReset()
		.mockResolvedValue({
			format: 'mermaid',
			content: 'sequenceDiagram\nA->>B: hi',
			sanitized: false,
		} as never);
	vi.mocked(crew.exportDossier)
		.mockReset()
		.mockResolvedValue({ format: 'md', content: '# Dossier', sanitized: false } as never);
	vi.mocked(crew.runChaosDrill)
		.mockReset()
		.mockResolvedValue({
			passed: true,
			summary: '5/5 passed',
			durationMs: 22,
			checks: [{ id: 'wal', label: 'WAL', passed: true, detail: 'ok' }],
		} as CrewChaosDrillReport);
	vi.mocked(crew.refresh).mockReset().mockResolvedValue(status);
	vi.mocked(crew.setVisibility)
		.mockReset()
		.mockResolvedValue({ paused: false } as never);
	vi.mocked(crew.getSetupStatus).mockReset().mockResolvedValue(readiness);
	vi.mocked(crew.previewSetupInstall)
		.mockReset()
		.mockResolvedValue({
			preset: 'all',
			actions: [],
			targetDirs: [],
			dryRun: true,
		} as unknown as CrewSetupInstallPlan);
	vi.mocked(crew.installCrew).mockReset().mockResolvedValue(validationReceipt);
	vi.mocked(crew.updateCrew).mockReset().mockResolvedValue(validationReceipt);
	vi.mocked(crew.validateCrewSetup).mockReset().mockResolvedValue(validationReceipt);
	vi.mocked(crew.cancelSetupInstall).mockReset().mockResolvedValue({ cancelled: true });
	vi.mocked(crew.draftSquad).mockReset().mockResolvedValue(makeDraft());
	vi.mocked(crew.listPushbacks).mockReset().mockResolvedValue([makePushback()]);
	vi.mocked(crew.resolvePushback)
		.mockReset()
		.mockResolvedValue({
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
		} as unknown as CrewPushbackReceipt);
	vi.mocked(crew.getPosture)
		.mockReset()
		.mockResolvedValue({
			rigor: 'full',
			autonomy: 'critical-only',
			workspaceId: 'ws-1',
			source: 'default',
			updatedAtMs: 1000,
		} as CrewPostureConfig);
	vi.mocked(crew.setPosture)
		.mockReset()
		.mockResolvedValue({
			rigor: 'paranoid',
			autonomy: 'boardroom',
			workspaceId: 'ws-1',
			source: 'override',
			updatedAtMs: 2000,
		} as CrewPostureConfig);
	vi.mocked(crew.getMeter)
		.mockReset()
		.mockResolvedValue({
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
		} as unknown as CrewMeterSnapshot);
	vi.mocked(crew.acknowledgeWatchdogAlert)
		.mockReset()
		.mockResolvedValue({ acknowledged: true } as never);
	vi.mocked(crew.listFederationPeers)
		.mockReset()
		.mockResolvedValue([
			{
				peerId: 'peer-1',
				hostLabel: 'mini-mac',
				online: true,
				offline: false,
				stale: false,
				latencyMs: 14,
				activeTaskCount: 1,
				lastSyncedAtMs: 1000,
			} as unknown as CrewFederationPeerSummary,
		]);
	vi.mocked(crew.getFederationSnapshot)
		.mockReset()
		.mockResolvedValue({
			peerId: 'peer-1',
			hostLabel: 'mini-mac',
			roster: [makeProfile('hipster')],
			tasks: [makeTask('peer-task-1')],
			graphsByTaskId: {},
			fetchedAtMs: 2000,
		} as unknown as CrewFederationPeerSnapshot);
	vi.mocked(crew.getModelEfficacy).mockReset().mockResolvedValue(makeModelEfficacyReport());
	vi.mocked(crew.updateModelProfile)
		.mockReset()
		.mockResolvedValue({
			ok: true,
			action: 'update',
			modelKey: 'claude-opus-4-6',
			profile: { promptWeight: 'lean' },
			previousProfile: null,
			updatedAt: '2026-12-10T00:00:00.000Z',
		} as CrewModelProfileMutationReceipt);
	vi.mocked(crew.resetModelProfile)
		.mockReset()
		.mockResolvedValue({
			ok: true,
			action: 'reset',
			modelKey: 'claude-opus-4-6',
			profile: null,
			previousProfile: { promptWeight: 'lean' },
			removed: true,
			updatedAt: '2026-12-10T00:00:00.000Z',
		} as CrewModelProfileMutationReceipt);
	vi.mocked(crew.onStateChanged)
		.mockReset()
		.mockImplementation((cb) => {
			stateCb = cb;
			return unsubState;
		});
	vi.mocked(crew.onSetupProgress)
		.mockReset()
		.mockImplementation((cb) => {
			setupCb = cb;
			return unsubSetup;
		});

	return {
		crew,
		unsubState,
		unsubSetup,
		emitState: (delta: CrewStateDelta) => stateCb?.(delta),
		emitSetup: (ev: CrewSetupProgressEvent) => setupCb?.(ev),
	};
}

describe('crewStore', () => {
	beforeEach(() => {
		localStorage.clear();
		resetStore(useCrewStore);
		useCrewStore.setState({ workspaceHash: 'ws-1' });
	});

	afterEach(() => {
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

	it('builds sandboxed sample roster, task, and step-sliced sample graph with 1-based atStep clamping', async () => {
		const roster = buildSampleCrewRoster();
		expect(roster.length).toBeGreaterThanOrEqual(15);
		expect(roster.some((p) => p.id === 'hipster' && p.engagementStatus === 'engaged')).toBe(true);

		await useCrewStore.getState().startSampleRun();
		expect(useCrewStore.getState().sampleRunActive).toBe(true);
		expect(useCrewStore.getState().graph?.sequenceSteps.length).toBeGreaterThan(5);

		useCrewStore.getState().setAtStep(3);
		expect(useCrewStore.getState().graph?.sequenceSteps.length).toBe(3);

		useCrewStore.getState().setSampleRunActive(false);
		expect(useCrewStore.getState().sampleRunActive).toBe(false);
		expect(useCrewStore.getState().graph).toBeNull();

		// 1-based atStep contract on buildSampleCrewGraph: 0 clamps to 1, 1..14 exact
		const step0 = buildSampleCrewGraph(0);
		const step1 = buildSampleCrewGraph(1);
		const step14 = buildSampleCrewGraph(14);
		expect(step0.atStep).toBe(1);
		expect(step0.sequenceSteps).toHaveLength(1);
		expect(step0.sequenceSteps[0].stepIndex).toBe(1);
		expect(step1.atStep).toBe(1);
		expect(step14.atStep).toBe(14);
		expect(step14.sequenceSteps).toHaveLength(14);
		expect(step14.sequenceSteps[13].stepIndex).toBe(14);
	});

	it('loads snapshot, task graph, dossier, highlights, roster actions, banter, exports, and handles errors', async () => {
		const { crew } = setupCrewMocks();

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
		vi.mocked(crew.getDossier).mockClear();
		await useCrewStore.getState().applyRosterAction({
			personaId: 'neckbeard',
			action: 'kudos',
			kudosNote: 'Solid tests',
		});
		expect(crew.getDossier).toHaveBeenCalledTimes(1);

		const banter = await useCrewStore.getState().triggerBanter('poke', 'neckbeard');
		expect(banter?.reply).toBe('Tests are green.');
		expect(useCrewStore.getState().activePokeBubble?.displayName).toBe('NeckBeard');

		expect((await useCrewStore.getState().exportDiagram('task-1', 'mermaid'))?.format).toBe(
			'mermaid'
		);
		expect((await useCrewStore.getState().exportDossier('neckbeard', 'md', false))?.format).toBe(
			'md'
		);
		expect((await useCrewStore.getState().runChaosDrill())?.passed).toBe(true);
		expect((await useCrewStore.getState().probeLocalInference())?.reachable).toBe(true);

		await useCrewStore.getState().updateSettings({ defaultBanterLevel: 'off' });
		expect(useCrewStore.getState().settings?.defaultBanterLevel).toBe('off');

		await useCrewStore.getState().forceRefresh();
		expect(crew.refresh).toHaveBeenCalledTimes(1);

		await useCrewStore.getState().setVisibility(true);
		expect(useCrewStore.getState().visibilityPaused).toBe(true);
		expect(crew.setVisibility).toHaveBeenCalledWith({ paused: true });

		// Error paths
		vi.mocked(crew.getTaskGraph).mockRejectedValueOnce(new Error('graph boom'));
		await useCrewStore.getState().loadTaskGraph('task-1', null);
		expect(useCrewStore.getState().graphError).toBe('graph boom');

		vi.mocked(crew.getDossier).mockRejectedValueOnce(new Error('dossier boom'));
		await useCrewStore.getState().loadDossier('neckbeard');
		expect(useCrewStore.getState().dossierError).toBe('dossier boom');

		vi.mocked(crew.probeLocalInference).mockRejectedValueOnce(
			new Error("Error invoking remote method 'crew:probe': Error: loopback only")
		);
		expect(await useCrewStore.getState().probeLocalInference()).toBeNull();
		expect(useCrewStore.getState().localInferenceError).toBe('loopback only');
	});

	it('handles setup lifecycle, Phase 6 control loop, watchdog ack, and Federation peers', async () => {
		setupCrewMocks();

		await useCrewStore.getState().loadSnapshot();
		expect((await useCrewStore.getState().loadSetupStatus())?.ready).toBe(true);
		expect(
			(await useCrewStore.getState().previewSetupInstall({ preset: 'founding-5' }))?.dryRun
		).toBe(true);
		expect((await useCrewStore.getState().installCrew({ preset: 'all' }))?.passed).toBe(true);
		expect((await useCrewStore.getState().updateCrew())?.passed).toBe(true);
		expect((await useCrewStore.getState().validateCrewSetup())?.passed).toBe(true);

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

		expect(await useCrewStore.getState().loadPushbacks()).toHaveLength(1);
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

		expect((await useCrewStore.getState().loadPosture())?.rigor).toBe('full');
		expect((await useCrewStore.getState().setPosture({ rigor: 'paranoid' }))?.rigor).toBe(
			'paranoid'
		);

		expect((await useCrewStore.getState().loadMeter())?.alerts).toHaveLength(1);
		expect(
			await useCrewStore.getState().acknowledgeWatchdogAlert({
				alertId: 'alert-1',
				runOrSliceKey: 'slice-1',
				personaId: 'neckbeard',
				workspaceId: 'ws-1',
			})
		).toBe(true);
		expect(useCrewStore.getState().meterSnapshot?.alerts[0]?.acknowledged).toBe(true);

		expect(await useCrewStore.getState().loadFederationPeers()).toHaveLength(1);
		expect((await useCrewStore.getState().selectFederationPeer('peer-1'))?.hostLabel).toBe(
			'mini-mac'
		);
		await useCrewStore.getState().selectFederationPeer(null);
		expect(useCrewStore.getState().selectedPeerId).toBeNull();
	});

	it('routes IPC state deltas & setup progress events and pauses while hidden', () => {
		const { crew, emitState, emitSetup, unsubState, unsubSetup } = setupCrewMocks();

		const unsubscribe = useCrewStore.getState().subscribeToEvents();
		useCrewStore.setState({ selectedPersonaId: 'neckbeard' });

		emitState({ kind: 'setup_updated' } as CrewStateDelta);
		emitState({ kind: 'banter_added' } as CrewStateDelta);
		emitState({ kind: 'pushback_updated' } as CrewStateDelta);
		emitState({ kind: 'posture_updated' } as CrewStateDelta);
		emitState({ kind: 'anomaly_alert' } as CrewStateDelta);
		emitState({ kind: 'dossier_invalidated', personaId: 'neckbeard' } as CrewStateDelta);
		emitState({ kind: 'graph_updated' } as CrewStateDelta);

		expect(crew.getSetupStatus).toHaveBeenCalledTimes(1);
		expect(crew.getBanterHistory).toHaveBeenCalledTimes(2);
		expect(crew.listPushbacks).toHaveBeenCalledTimes(1);
		expect(crew.getPosture).toHaveBeenCalledTimes(1);
		expect(crew.getMeter).toHaveBeenCalledTimes(1);
		expect(crew.getDossier).toHaveBeenCalledTimes(1);
		expect(crew.getStatus).toHaveBeenCalledTimes(1);

		emitSetup({
			phase: 'downloading',
			progressPct: 45,
			message: 'Downloading CrewFlashMob',
			logLine: 'clone ok',
			error: null,
			timestampMs: 1_750_000_000_000,
		});
		expect(useCrewStore.getState().setupInstalling).toBe(true);
		emitSetup({
			phase: 'ready',
			progressPct: 100,
			message: 'Done',
			logLine: null,
			error: null,
			timestampMs: 1_750_000_000_100,
		});
		expect(useCrewStore.getState().setupInstalling).toBe(false);

		// Visibility pause suppresses deltas
		useCrewStore.setState({ visibilityPaused: true });
		vi.mocked(crew.getSetupStatus).mockClear();
		emitState({ kind: 'setup_updated' } as CrewStateDelta);
		expect(crew.getSetupStatus).not.toHaveBeenCalled();

		unsubscribe();
		expect(unsubState).toHaveBeenCalledTimes(1);
		expect(unsubSetup).toHaveBeenCalledTimes(1);
	});

	it('propagates female alter-ego avatarDataUrl and alterEgoId consistently across roster, open dossier, and sample run preview', async () => {
		const { crew } = setupCrewMocks();
		const femaleAvatar = 'data:image/png;base64,ZmVtYWxlLXBvcnRyYWl0';
		const updatedHipster = makeProfile('hipster', {
			alterEgos: [
				{ id: 'samuel', name: 'Slick Samuel' },
				{ id: 'samantha', name: 'Slick Samantha' },
			],
			activeAlterEgoId: 'samantha',
			avatarDataUrl: femaleAvatar,
		});
		vi.mocked(crew.applyRosterAction).mockResolvedValueOnce(updatedHipster);

		await useCrewStore.getState().loadSnapshot();
		await useCrewStore.getState().loadDossier('hipster');
		useCrewStore.setState((prev) => ({
			dossier: prev.dossier ? { ...prev.dossier, profile: makeProfile('hipster') } : prev.dossier,
		}));

		const result = await useCrewStore.getState().applyRosterAction({
			action: 'setAlterEgo',
			personaId: 'hipster',
			alterEgoId: 'samantha',
		});
		expect(result).toMatchObject({ activeAlterEgoId: 'samantha', avatarDataUrl: femaleAvatar });

		const state = useCrewStore.getState();
		expect(state.roster.find((p) => p.id === 'hipster')).toMatchObject({
			activeAlterEgoId: 'samantha',
			avatarDataUrl: femaleAvatar,
		});
		expect(state.dossier?.profile).toMatchObject({
			activeAlterEgoId: 'samantha',
			avatarDataUrl: femaleAvatar,
		});

		const sampleHipster = buildSampleCrewRoster(state.roster).find((p) => p.id === 'hipster');
		expect(sampleHipster).toMatchObject({
			activeAlterEgoId: 'samantha',
			avatarDataUrl: femaleAvatar,
		});
		expect(sampleHipster?.alterEgos.map((a) => a.id)).toEqual(['samuel', 'samantha']);
	});

	it('guards async loaders with monotonic sequence checks against stale out-of-order responses', async () => {
		const { crew } = setupCrewMocks();

		// 1. loadTaskGraph
		const g1 = createDeferred<CrewGraphModel>();
		const g2 = createDeferred<CrewGraphModel>();
		vi.mocked(crew.getTaskGraph).mockReturnValueOnce(g1.promise).mockReturnValueOnce(g2.promise);
		const pGraph1 = useCrewStore.getState().loadTaskGraph('task-old', null);
		const pGraph2 = useCrewStore.getState().loadTaskGraph('task-new', null);
		g2.resolve(makeGraph('task-new'));
		await pGraph2;
		g1.resolve(makeGraph('task-old'));
		await pGraph1;
		expect(useCrewStore.getState().graph?.taskId).toBe('task-new');

		// 2. loadDossier
		const d1 = createDeferred<CrewDossier>();
		const d2 = createDeferred<CrewDossier>();
		vi.mocked(crew.getDossier).mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
		const pDos1 = useCrewStore.getState().loadDossier('hipster');
		const pDos2 = useCrewStore.getState().loadDossier('neckbeard');
		d2.resolve(makeDossier('neckbeard'));
		await pDos2;
		d1.resolve(makeDossier('hipster'));
		await pDos1;
		expect(useCrewStore.getState().dossier?.profile.id).toBe('neckbeard');

		// 3. selectFederationPeer
		const fp1 = createDeferred<CrewFederationPeerSnapshot>();
		const fp2 = createDeferred<CrewFederationPeerSnapshot>();
		vi.mocked(crew.getFederationSnapshot)
			.mockReturnValueOnce(fp1.promise)
			.mockReturnValueOnce(fp2.promise);
		const pPeer1 = useCrewStore.getState().selectFederationPeer('peer-old');
		const pPeer2 = useCrewStore.getState().selectFederationPeer('peer-new');
		fp2.resolve({
			peerId: 'peer-new',
			hostLabel: 'new-host',
			roster: [],
			tasks: [],
			graphsByTaskId: {},
			fetchedAtMs: 2000,
		} as unknown as CrewFederationPeerSnapshot);
		await pPeer2;
		fp1.resolve({
			peerId: 'peer-old',
			hostLabel: 'old-host',
			roster: [],
			tasks: [],
			graphsByTaskId: {},
			fetchedAtMs: 1000,
		} as unknown as CrewFederationPeerSnapshot);
		await pPeer1;
		expect(useCrewStore.getState().federationSnapshot?.peerId).toBe('peer-new');

		// 4. loadSnapshot
		const t1 = createDeferred<CrewTaskSession[]>();
		const t2 = createDeferred<CrewTaskSession[]>();
		vi.mocked(crew.listTasks).mockReturnValueOnce(t1.promise).mockReturnValueOnce(t2.promise);
		useCrewStore.setState({ settings: makeSettings() });
		const pSnap1 = useCrewStore.getState().loadSnapshot();
		const pSnap2 = useCrewStore.getState().loadSnapshot();
		t2.resolve([makeTask('task-latest')]);
		await pSnap2;
		t1.resolve([makeTask('task-stale')]);
		await pSnap1;
		expect(useCrewStore.getState().tasks.map((t) => t.taskId)).toEqual(['task-latest']);

		// 5. loadPushbacks
		const pb1 = createDeferred<CrewPushbackItem[]>();
		const pb2 = createDeferred<CrewPushbackItem[]>();
		vi.mocked(crew.listPushbacks).mockReturnValueOnce(pb1.promise).mockReturnValueOnce(pb2.promise);
		const pPb1 = useCrewStore.getState().loadPushbacks();
		const pPb2 = useCrewStore.getState().loadPushbacks();
		const freshPb = [makePushback({ pushbackId: 'pb-fresh' })];
		pb2.resolve(freshPb);
		await pPb2;
		pb1.resolve([makePushback({ pushbackId: 'pb-stale' })]);
		await pPb1;
		expect(useCrewStore.getState().pushbacks).toEqual(freshPb);
		expect(useCrewStore.getState().pushbacksLoading).toBe(false);

		// 6. loadPosture
		const pos1 = createDeferred<CrewPostureConfig>();
		const pos2 = createDeferred<CrewPostureConfig>();
		vi.mocked(crew.getPosture).mockReturnValueOnce(pos1.promise).mockReturnValueOnce(pos2.promise);
		const pPos1 = useCrewStore.getState().loadPosture('ws-old');
		const pPos2 = useCrewStore.getState().loadPosture('ws-new');
		const freshPosture = {
			rigor: 'fast',
			autonomy: 'hands-off',
			workspaceId: 'ws-new',
			source: 'workspace',
			updatedAtMs: 2000,
		} as CrewPostureConfig;
		pos2.resolve(freshPosture);
		await pPos2;
		pos1.resolve({
			rigor: 'full',
			autonomy: 'pair',
			workspaceId: 'ws-old',
			source: 'workspace',
			updatedAtMs: 1000,
		} as CrewPostureConfig);
		await pPos1;
		expect(useCrewStore.getState().posture).toEqual(freshPosture);

		// 7. loadMeter
		const m1 = createDeferred<CrewMeterSnapshot>();
		const m2 = createDeferred<CrewMeterSnapshot>();
		vi.mocked(crew.getMeter).mockReturnValueOnce(m1.promise).mockReturnValueOnce(m2.promise);
		const pM1 = useCrewStore.getState().loadMeter();
		const pM2 = useCrewStore.getState().loadMeter();
		const freshMeter = {
			meters: [],
			alerts: [],
			updatedAtMs: 2000,
		} as unknown as CrewMeterSnapshot;
		m2.resolve(freshMeter);
		await pM2;
		m1.resolve({ meters: [], alerts: [], updatedAtMs: 1000 } as unknown as CrewMeterSnapshot);
		await pM1;
		expect(useCrewStore.getState().meterSnapshot).toEqual(freshMeter);
	});

	it('hydrates persisted workspaceScope & defaultWindowMode, invalidates caches on scope/visibility changes, and enriches pinHighlight', async () => {
		const { crew } = setupCrewMocks();
		vi.mocked(crew.getSettings).mockResolvedValue(
			makeSettings({ workspaceScope: 'all', defaultWindowMode: 'calendar' })
		);

		await useCrewStore.getState().loadSnapshot();
		expect(useCrewStore.getState().workspaceScope).toBe('all');
		expect(useCrewStore.getState().dossierWindowMode).toBe('calendar');
		expect(crew.listTasks).toHaveBeenLastCalledWith(
			expect.objectContaining({ workspaceScope: 'all' })
		);

		vi.mocked(crew.applyRosterAction).mockClear();
		await useCrewStore.getState().applyRosterAction({
			action: 'pinHighlight',
			personaId: 'neckbeard',
			horizon: 'week',
			candidateId: 'cand-9',
		});
		expect(crew.applyRosterAction).toHaveBeenCalledWith(
			expect.objectContaining({
				action: 'pinHighlight',
				windowMode: 'calendar',
				workspaceScope: 'all',
				workspaceScopeKey: 'all',
			})
		);

		useCrewStore.setState({
			dossier: makeDossier('neckbeard'),
			selectedPersonaId: 'neckbeard',
			graph: makeGraph('task-1'),
			pushbacks: [makePushback({ pushbackId: 'stale-pb' })],
		});
		vi.mocked(crew.listPushbacks).mockClear();
		vi.mocked(crew.getMeter).mockClear();
		vi.mocked(crew.getDossier).mockClear();
		useCrewStore.getState().setWorkspaceScope('current');
		expect(useCrewStore.getState().workspaceScope).toBe('current');
		expect(useCrewStore.getState().graph).toBeNull();
		expect(useCrewStore.getState().dossier).toBeNull();
		expect(useCrewStore.getState().pushbacks).toEqual([]);
		expect(crew.listPushbacks).toHaveBeenCalledTimes(1);
		expect(crew.getMeter).toHaveBeenCalledTimes(1);
		expect(crew.getDossier).toHaveBeenCalledTimes(1);

		await useCrewStore.getState().setVisibility(true);
		vi.mocked(crew.getStatus).mockClear();
		vi.mocked(crew.getDossier).mockClear();
		vi.mocked(crew.listPushbacks).mockClear();
		vi.mocked(crew.getMeter).mockClear();
		await useCrewStore.getState().setVisibility(false);
		expect(crew.getStatus).toHaveBeenCalledTimes(1);
		expect(crew.getDossier).toHaveBeenCalledTimes(1);
		expect(crew.listPushbacks).toHaveBeenCalledTimes(1);
		expect(crew.getMeter).toHaveBeenCalledTimes(1);
	});

	it('ME-02-02: guards loadModelEfficacy sequence, reloads on scope/hash/deltas when activeTab=models, and handles profile mutations & errors', async () => {
		const { crew } = setupCrewMocks();

		useCrewStore.getState().setActiveTab('models');
		expect(useCrewStore.getState()).toMatchObject({
			activeTab: 'models',
			modelEfficacyLens: 'domain',
			modelEfficacyHorizon: 'all',
			modelEfficacyGroupVersions: true,
			modelEfficacySubView: 'profiles',
		});

		const oldRep = createDeferred<CrewModelEfficacyReport>();
		const newRep = createDeferred<CrewModelEfficacyReport>();
		vi.mocked(crew.getModelEfficacy)
			.mockReturnValueOnce(oldRep.promise)
			.mockReturnValueOnce(newRep.promise);

		const pOld = useCrewStore.getState().loadModelEfficacy({ lens: 'domain', horizon: '1w' });
		const pNew = useCrewStore
			.getState()
			.loadModelEfficacy({ lens: 'taskShape', horizon: '1m', groupVersions: false });
		newRep.resolve(
			makeModelEfficacyReport({
				lens: 'taskShape',
				horizon: '1m',
				groupVersions: false,
				totalRuns: 42,
			})
		);
		await pNew;
		oldRep.resolve(makeModelEfficacyReport({ lens: 'domain', horizon: '1w', totalRuns: 3 }));
		await pOld;

		expect(useCrewStore.getState().modelEfficacy).toMatchObject({
			lens: 'taskShape',
			totalRuns: 42,
		});
		expect(useCrewStore.getState()).toMatchObject({
			modelEfficacyLens: 'taskShape',
			modelEfficacyHorizon: '1m',
			modelEfficacyGroupVersions: false,
			modelEfficacyLoading: false,
		});

		vi.mocked(crew.getModelEfficacy).mockClear();
		useCrewStore.getState().setWorkspaceScope('all');
		expect(crew.getModelEfficacy).toHaveBeenCalledWith(
			expect.objectContaining({ workspaceScope: 'all' })
		);

		vi.mocked(crew.getModelEfficacy).mockClear();
		useCrewStore.getState().setWorkspaceHash('ws-2');
		expect(crew.getModelEfficacy).toHaveBeenCalledWith(
			expect.objectContaining({ workspaceHash: 'ws-2' })
		);

		useCrewStore.getState().setActiveTab('stage');
		vi.mocked(crew.getModelEfficacy).mockClear();
		useCrewStore.getState().setWorkspaceScope('current');
		expect(useCrewStore.getState().modelEfficacy).toBeNull();
		expect(crew.getModelEfficacy).not.toHaveBeenCalled();

		// Profile mutations & structured errors
		useCrewStore.getState().setActiveTab('models');
		vi.mocked(crew.getModelEfficacy).mockClear();
		const updated = await useCrewStore.getState().updateModelProfile({
			modelKey: 'claude-opus-4-6',
			patch: { promptWeight: 'lean' },
		});
		expect(updated.ok).toBe(true);
		expect(useCrewStore.getState().modelProfileSaving).toBe(false);
		expect(crew.getModelEfficacy).toHaveBeenCalledTimes(1);

		vi.mocked(crew.getModelEfficacy).mockClear();
		const resetRes = await useCrewStore.getState().resetModelProfile('claude-opus-4-6');
		expect(resetRes.ok).toBe(true);
		expect(resetRes.previousProfile).toEqual({ promptWeight: 'lean' });
		expect(crew.getModelEfficacy).toHaveBeenCalledTimes(1);

		vi.mocked(crew.updateModelProfile).mockRejectedValueOnce(
			new Error("Error invoking remote method 'crew:model-profile-update': Error: invalid patch")
		);
		const failedUpdate = await useCrewStore.getState().updateModelProfile({
			modelKey: 'claude-opus-4-6',
			patch: { promptWeight: 'lean' },
		});
		expect(failedUpdate).toMatchObject({ ok: false, error: 'invalid patch' });
		expect(useCrewStore.getState().modelEfficacyError).toBe('invalid patch');
		expect(useCrewStore.getState().modelProfileSaving).toBe(false);

		vi.mocked(crew.resetModelProfile).mockRejectedValueOnce(new Error('disk readonly'));
		const failedReset = await useCrewStore.getState().resetModelProfile('claude-opus-4-6');
		expect(failedReset).toMatchObject({ ok: false, error: 'disk readonly' });
		expect(useCrewStore.getState().modelEfficacyError).toBe('disk readonly');
		expect(useCrewStore.getState().modelProfileSaving).toBe(false);

		// Live deltas refresh Model Efficacy only when activeTab=models and not paused
		useCrewStore.setState({
			activeTab: 'models',
			visibilityPaused: false,
			sampleRunActive: false,
			atStep: null,
			selectedPersonaId: 'neckbeard',
		});
		for (const delta of [
			{ revision: 1, timestampMs: 1000, kind: 'task_updated' },
			{ revision: 2, timestampMs: 2000, kind: 'graph_updated' },
			{ revision: 3, timestampMs: 3000, kind: 'dossier_invalidated', personaId: 'neckbeard' },
		] as CrewStateDelta[]) {
			vi.mocked(crew.getModelEfficacy).mockClear();
			useCrewStore.getState().handleStateDelta(delta);
			expect(crew.getModelEfficacy).toHaveBeenCalledTimes(1);
		}

		vi.mocked(crew.getModelEfficacy).mockClear();
		useCrewStore.setState({ visibilityPaused: true });
		useCrewStore
			.getState()
			.handleStateDelta({ revision: 4, timestampMs: 4000, kind: 'task_updated' });
		expect(crew.getModelEfficacy).not.toHaveBeenCalled();

		useCrewStore.setState({ visibilityPaused: false, activeTab: 'stage' });
		useCrewStore
			.getState()
			.handleStateDelta({ revision: 5, timestampMs: 5000, kind: 'task_updated' });
		expect(crew.getModelEfficacy).not.toHaveBeenCalled();
	});

	it('resets stranded dossierLoading and modelEfficacyLoading when workspace scope/hash invalidates in-flight requests', async () => {
		const { crew } = setupCrewMocks();
		const pendingDos = createDeferred<CrewDossier>();
		const pendingEff = createDeferred<CrewModelEfficacyReport>();
		vi.mocked(crew.getDossier).mockReturnValueOnce(pendingDos.promise);
		vi.mocked(crew.getModelEfficacy).mockReturnValueOnce(pendingEff.promise);

		useCrewStore.setState({
			activeTab: 'stage',
			selectedPersonaId: null,
			dossierModalPersonaId: null,
		});
		const pDos = useCrewStore.getState().loadDossier('neckbeard');
		const pEff = useCrewStore.getState().loadModelEfficacy();
		expect(useCrewStore.getState().dossierLoading).toBe(true);
		expect(useCrewStore.getState().modelEfficacyLoading).toBe(true);

		useCrewStore.getState().setWorkspaceScope('all');
		expect(useCrewStore.getState().dossierLoading).toBe(false);
		expect(useCrewStore.getState().modelEfficacyLoading).toBe(false);

		pendingDos.resolve(makeDossier('neckbeard'));
		pendingEff.resolve(makeModelEfficacyReport({ totalRuns: 99 }));
		await Promise.all([pDos, pEff]);
		expect(useCrewStore.getState().dossier).toBeNull();
		expect(useCrewStore.getState().modelEfficacy).toBeNull();

		const pendingEff2 = createDeferred<CrewModelEfficacyReport>();
		vi.mocked(crew.getModelEfficacy).mockReturnValueOnce(pendingEff2.promise);
		const pEff2 = useCrewStore.getState().loadModelEfficacy();
		expect(useCrewStore.getState().modelEfficacyLoading).toBe(true);
		useCrewStore.getState().setWorkspaceHash('ws-next');
		expect(useCrewStore.getState().modelEfficacyLoading).toBe(false);
		pendingEff2.resolve(makeModelEfficacyReport({ totalRuns: 77 }));
		await pEff2;
		expect(useCrewStore.getState().modelEfficacy).toBeNull();
	});

	it('refreshes dependent slices when updateSettings changes workspaceScope or defaultWindowMode', async () => {
		const { crew } = setupCrewMocks();

		useCrewStore.setState({
			activeTab: 'models',
			workspaceScope: 'current',
			dossierWindowMode: 'rolling',
			selectedPersonaId: 'neckbeard',
			dossier: makeDossier('neckbeard'),
		});

		for (const fn of [
			crew.getStatus,
			crew.getDossier,
			crew.getModelEfficacy,
			crew.listPushbacks,
			crew.getMeter,
		]) {
			vi.mocked(fn).mockClear();
		}

		await useCrewStore.getState().updateSettings({ workspaceScope: 'all' });
		expect(useCrewStore.getState().workspaceScope).toBe('all');
		expect(crew.getStatus).toHaveBeenCalledTimes(1);
		expect(crew.getDossier).toHaveBeenCalledTimes(1);
		expect(crew.getModelEfficacy).toHaveBeenCalledTimes(1);
		expect(crew.listPushbacks).toHaveBeenCalledTimes(1);
		expect(crew.getMeter).toHaveBeenCalledTimes(1);

		vi.mocked(crew.getDossier).mockClear();
		vi.mocked(crew.getStatus).mockClear();
		vi.mocked(crew.updateSettings).mockResolvedValueOnce(
			makeSettings({ workspaceScope: 'all', defaultWindowMode: 'calendar' })
		);
		await useCrewStore.getState().updateSettings({ defaultWindowMode: 'calendar' });
		expect(useCrewStore.getState().dossierWindowMode).toBe('calendar');
		expect(crew.getDossier).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', windowMode: 'calendar' })
		);
		expect(crew.getStatus).not.toHaveBeenCalled();
	});

	it('discards late requestDraftSquad replies after clearActiveDraft (Greptile P2 #5)', async () => {
		const { crew } = setupCrewMocks();
		const deferred = createDeferred<CrewSquadDraft>();
		vi.mocked(crew.draftSquad).mockReturnValueOnce(deferred.promise);

		const pending = useCrewStore.getState().requestDraftSquad({
			presetId: 'founding-5',
			targetMode: 'composer',
		});
		expect(useCrewStore.getState().draftLoading).toBe(true);

		useCrewStore.getState().clearActiveDraft();
		expect(useCrewStore.getState().activeDraft).toBeNull();
		expect(useCrewStore.getState().draftLoading).toBe(false);

		deferred.resolve(makeDraft({ personas: ['neckbeard', 'edgelord'] }));
		expect(await pending).toBeNull();
		expect(useCrewStore.getState().activeDraft).toBeNull();
		expect(useCrewStore.getState().draftLoading).toBe(false);
	});

	it('clears previous peer snapshot on peer switch and refreshes selected peer snapshot on task_updated delta', async () => {
		const { crew } = setupCrewMocks();
		const snapA = {
			peerId: 'peer-a',
			hostLabel: 'Host A',
			fetchedAtMs: 1000,
			stale: false,
			offline: false,
			tasks: [],
			roster: [],
			graphsByTaskId: {},
		} as unknown as CrewFederationPeerSnapshot;
		const snapB = {
			...snapA,
			peerId: 'peer-b',
			hostLabel: 'Host B',
			fetchedAtMs: 2000,
		} as unknown as CrewFederationPeerSnapshot;
		const deferredB = createDeferred<CrewFederationPeerSnapshot>();
		vi.mocked(crew.getFederationSnapshot).mockImplementation(async ({ peerId }) =>
			peerId === 'peer-a' ? snapA : deferredB.promise
		);

		await useCrewStore.getState().selectFederationPeer('peer-a');
		expect(useCrewStore.getState().federationSnapshot?.peerId).toBe('peer-a');

		const switchPromise = useCrewStore.getState().selectFederationPeer('peer-b');
		expect(useCrewStore.getState().selectedPeerId).toBe('peer-b');
		expect(useCrewStore.getState().federationSnapshot).toBeNull();
		deferredB.resolve(snapB);
		await switchPromise;
		expect(useCrewStore.getState().federationSnapshot?.peerId).toBe('peer-b');

		vi.mocked(crew.listFederationPeers).mockClear();
		vi.mocked(crew.getFederationSnapshot).mockClear();
		vi.mocked(crew.getFederationSnapshot).mockResolvedValueOnce({ ...snapB, fetchedAtMs: 3000 });
		useCrewStore
			.getState()
			.handleStateDelta({ kind: 'task_updated', taskId: 'task-1' } as CrewStateDelta);
		await Promise.resolve();
		await Promise.resolve();
		expect(crew.listFederationPeers).toHaveBeenCalledTimes(1);
		expect(crew.getFederationSnapshot).toHaveBeenCalledWith({ peerId: 'peer-b' });
	});

	it('binds posture save completion to the initiating workspace without cancelling a newer workspace read', async () => {
		const { crew } = setupCrewMocks();
		const saveA = createDeferred<CrewPostureConfig>();
		const readB = createDeferred<CrewPostureConfig>();
		vi.mocked(crew.setPosture).mockReturnValueOnce(saveA.promise);
		vi.mocked(crew.getPosture).mockReturnValueOnce(readB.promise);

		useCrewStore.setState({ workspaceHash: 'hash-a', posture: null });
		const pSaveA = useCrewStore.getState().setPosture({ rigor: 'paranoid' });

		useCrewStore.setState({ workspaceHash: 'hash-b' });
		const pReadB = useCrewStore.getState().loadPosture('hash-b');

		saveA.resolve({
			workspaceId: 'hash-a',
			autonomy: 'critical-only',
			rigor: 'paranoid',
			personaRigorOverrides: {},
			updatedAtMs: 1000,
		} as CrewPostureConfig);
		await pSaveA;
		expect(useCrewStore.getState().posture).toBeNull();

		readB.resolve({
			workspaceId: 'hash-b',
			autonomy: 'boardroom',
			rigor: 'lite',
			personaRigorOverrides: {},
			updatedAtMs: 2000,
		} as CrewPostureConfig);
		await pReadB;
		expect(useCrewStore.getState().posture).toMatchObject({ workspaceId: 'hash-b', rigor: 'lite' });
	});

	it('limits optimistic pushback graph updates to the resolved pushback live task and reloads roster dossier on workspaceHash change', async () => {
		const { crew } = setupCrewMocks();

		await useCrewStore.getState().loadSnapshot();
		await useCrewStore.getState().loadPushbacks();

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
		expect(
			useCrewStore.getState().graph?.nodes.find((n) => n.personaId === 'neckbeard')?.status
		).toBe('blocked');

		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'hash-1',
			selectedPersonaId: 'neckbeard',
			dossierModalPersonaId: null,
			dossier: makeDossier('neckbeard'),
		});
		vi.mocked(crew.getDossier).mockClear();
		useCrewStore.getState().setWorkspaceHash('hash-2');
		expect(useCrewStore.getState().dossier).toBeNull();
		expect(crew.getDossier).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', workspaceHash: 'hash-2' })
		);
	});

	it('discards stale refreshHighlight on mid-flight mode change and forwards sanitizedShareMode during Re-evaluate', async () => {
		const { crew } = setupCrewMocks();
		const deferred = createDeferred<CrewContributionHighlight>();
		vi.mocked(crew.refreshHighlight).mockReturnValueOnce(deferred.promise);

		useCrewStore.setState({
			workspaceScope: 'all',
			dossierWindowMode: 'rolling',
			dossier: makeDossier('neckbeard'),
		});

		const pending = useCrewStore.getState().refreshHighlight('neckbeard', 'week', true);
		useCrewStore.setState({ dossierWindowMode: 'calendar' });
		deferred.resolve({
			horizon: 'week',
			windowMode: 'rolling',
			headline: 'Stale rolling headline',
			summary: 'Should be ignored',
		} as unknown as CrewContributionHighlight);
		await pending;
		expect(useCrewStore.getState().dossier?.highlights.week?.headline).not.toBe(
			'Stale rolling headline'
		);

		vi.mocked(crew.refreshHighlight).mockClear();
		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'hash-sanitized',
			dossierWindowMode: 'rolling',
			sanitizedShareMode: true,
			dossier: makeDossier('neckbeard'),
		});
		await useCrewStore.getState().refreshHighlight('neckbeard', 'week', false);
		expect(crew.refreshHighlight).toHaveBeenCalledWith(
			expect.objectContaining({
				personaId: 'neckbeard',
				horizon: 'week',
				workspaceHash: 'hash-sanitized',
				sanitized: true,
			})
		);

		vi.mocked(crew.refreshHighlight).mockClear();
		useCrewStore.setState({ sanitizedShareMode: false });
		await useCrewStore.getState().refreshHighlight('neckbeard', 'week', false);
		expect(crew.refreshHighlight).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', horizon: 'week', sanitized: false })
		);
	});

	it('keeps modelProfileSaving true until loadModelEfficacy finishes, records modelEfficacyFilterKey, and clears stale posture on workspaceHash change', async () => {
		const { crew } = setupCrewMocks();
		const refreshDeferred = createDeferred<CrewModelEfficacyReport>();
		vi.mocked(crew.getModelEfficacy).mockReturnValueOnce(refreshDeferred.promise);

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
				source: 'override',
				updatedAtMs: 1000,
			} as CrewPostureConfig,
		});

		const savePromise = useCrewStore.getState().updateModelProfile({
			modelKey: 'claude-sonnet-4-6',
			patch: { promptWeight: 'lean' },
			expectedUpdatedAt: null,
		});

		await Promise.resolve();
		await Promise.resolve();
		expect(crew.getModelEfficacy).toHaveBeenCalledTimes(1);
		expect(useCrewStore.getState().modelProfileSaving).toBe(true);

		refreshDeferred.resolve(
			makeModelEfficacyReport({
				generatedAtMs: 2_000,
				horizon: '1w',
				dataSource: 'empty',
				totalRuns: 0,
				modelsTracked: 0,
				populatedBucketCount: 0,
			})
		);
		expect((await savePromise).ok).toBe(true);
		expect(useCrewStore.getState().modelProfileSaving).toBe(false);
		expect(useCrewStore.getState().modelEfficacyFilterKey).toBe(
			'1w::domain::grouped::current::ws-a'
		);

		useCrewStore.getState().setWorkspaceHash('ws-b');
		expect(useCrewStore.getState().posture).toBeNull();
	});

	it('retires unsanitized dossier/graph immediately in Share Mode, never restores on failure, and never overwrites sanitized dossier profiles', async () => {
		const { crew } = setupCrewMocks();
		const dosDeferred = createDeferred<CrewDossier>();
		const graphDeferred = createDeferred<CrewGraphModel | null>();
		vi.mocked(crew.getDossier).mockReturnValueOnce(dosDeferred.promise);
		vi.mocked(crew.getTaskGraph).mockReturnValueOnce(graphDeferred.promise);

		useCrewStore.setState({
			sanitizedShareMode: false,
			sampleRunActive: false,
			selectedTaskId: 'task-share-1',
			selectedPersonaId: 'neckbeard',
			dossierModalPersonaId: null,
			dossier: makeDossier('neckbeard', { sanitized: false }),
			graph: makeGraph('task-share-1'),
		});

		useCrewStore.getState().setSanitizedShareMode(true);
		expect(useCrewStore.getState()).toMatchObject({
			sanitizedShareMode: true,
			dossier: null,
			graph: null,
			dossierLoading: true,
			graphLoading: true,
		});
		expect(crew.getDossier).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', sanitized: true })
		);
		expect(crew.getTaskGraph).toHaveBeenCalledWith(
			expect.objectContaining({ taskId: 'task-share-1', sanitized: true })
		);

		dosDeferred.reject(new Error('Sanitized dossier IPC failed'));
		graphDeferred.reject(new Error('Sanitized graph IPC failed'));
		await Promise.resolve();
		await Promise.resolve();

		expect(useCrewStore.getState().dossier).toBeNull();
		expect(useCrewStore.getState().graph).toBeNull();
		expect(useCrewStore.getState().dossierError).toContain('Sanitized dossier IPC failed');
		expect(useCrewStore.getState().graphError).toContain('Sanitized graph IPC failed');

		// Sanitized dossier profile must never be overwritten by ordinary roster profiles
		const ordinaryProfile = makeProfile('neckbeard', {
			roleSummary: 'SECRET_INTERNAL_ROLE_DETAIL',
			nickname: 'InternalNick',
		});
		const sanitizedDossier = makeDossier('neckbeard', {
			sanitized: true,
			profile: makeProfile('neckbeard', { roleSummary: '[REDACTED_ROLE]', nickname: null }),
		});
		vi.mocked(crew.getRoster).mockResolvedValue([ordinaryProfile]);
		vi.mocked(crew.applyRosterAction).mockResolvedValue(ordinaryProfile);
		vi.mocked(crew.getDossier).mockResolvedValue(sanitizedDossier);

		useCrewStore.setState({
			sanitizedShareMode: true,
			selectedPersonaId: 'neckbeard',
			dossier: sanitizedDossier,
			roster: [ordinaryProfile],
		});

		await useCrewStore.getState().loadSnapshot({ preserveScope: true });
		expect(useCrewStore.getState().dossier?.sanitized).toBe(true);
		expect(useCrewStore.getState().dossier?.profile.roleSummary).toBe('[REDACTED_ROLE]');

		await useCrewStore.getState().applyRosterAction({ action: 'hire', personaId: 'neckbeard' });
		expect(useCrewStore.getState().dossier?.sanitized).toBe(true);
		expect(useCrewStore.getState().dossier?.profile.roleSummary).toBe('[REDACTED_ROLE]');
		expect(crew.getDossier).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', sanitized: true })
		);
	});

	it('invalidates current-workspace tasks, pushbacks, meter, and graph on workspaceHash change while preserving All Workspaces data', async () => {
		const { crew } = setupCrewMocks();
		const latePb = createDeferred<CrewPushbackItem[]>();
		const lateMeter = createDeferred<CrewMeterSnapshot>();
		vi.mocked(crew.listPushbacks).mockReturnValueOnce(latePb.promise);
		vi.mocked(crew.getMeter).mockReturnValueOnce(lateMeter.promise);

		const wsATask = makeTask('task-ws-a', { workspaceHash: 'ws-a' } as Partial<CrewTaskSession>);
		const wsAGraph = makeGraph('task-ws-a');
		const wsAPushback = makePushback({ pushbackId: 'PB-A', taskId: 'task-ws-a' });
		const wsAMeter = {
			generatedAtMs: 1_750_000_000_000,
			meters: [],
			alerts: [],
		} as unknown as CrewMeterSnapshot;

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

		const pLatePb = useCrewStore.getState().loadPushbacks();
		const pLateMeter = useCrewStore.getState().loadMeter();

		useCrewStore.getState().setWorkspaceHash('ws-b');
		expect(useCrewStore.getState()).toMatchObject({
			workspaceHash: 'ws-b',
			tasks: [],
			pushbacks: [],
			meterSnapshot: null,
			graph: null,
			selectedTaskId: null,
		});

		latePb.resolve([wsAPushback]);
		lateMeter.resolve(wsAMeter);
		await Promise.all([pLatePb, pLateMeter]);
		expect(useCrewStore.getState().pushbacks).toEqual([]);
		expect(useCrewStore.getState().meterSnapshot).toBeNull();

		// All Workspaces scope preserves valid cross-workspace data on workspaceHash change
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

	it('does not let loadSettings silently overwrite live user-changed workspaceScope or dossierWindowMode', async () => {
		const { crew } = setupCrewMocks();
		vi.mocked(crew.getSettings).mockResolvedValue(
			makeSettings({ workspaceScope: 'current', defaultWindowMode: 'rolling' })
		);

		useCrewStore.setState({
			settings: null,
			workspaceScope: 'current',
			dossierWindowMode: 'rolling',
			userModifiedWorkspaceScope: false,
			userModifiedDossierWindowMode: false,
		});

		useCrewStore.getState().setWorkspaceScope('all');
		useCrewStore.getState().setDossierWindowMode('calendar');
		await useCrewStore.getState().loadSettings();

		expect(useCrewStore.getState().workspaceScope).toBe('all');
		expect(useCrewStore.getState().dossierWindowMode).toBe('calendar');
		expect(useCrewStore.getState().settings?.workspaceScope).toBe('current');
	});
});
