import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { resetStore } from '../../helpers/resetStores';

const s = () => useCrewStore.getState();

function createDeferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const makeProfile = (
	id = 'neckbeard',
	overrides: Partial<CrewPersonaProfile> = {}
): CrewPersonaProfile => ({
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
});

const makeSettings = (overrides: Partial<CrewSettings> = {}): CrewSettings =>
	({
		configDirOverride: null,
		workspaceScope: 'current',
		defaultBanterLevel: 'playful',
		defaultWindowMode: 'rolling',
		spotlightAiPolishEnabled: false,
		spotlightProvider: 'auto',
		showLiveStatusBarChip: true,
		sanitizedShareMode: false,
		powerUserMode: false,
		customDraftDirectiveTemplate: null,
		localInference: {
			enabled: false,
			protocol: 'ollama',
			endpoint: 'http://127.0.0.1:11434',
			model: '',
		},
		...overrides,
	}) as CrewSettings;

const makeTask = (
	taskId = 'task-1',
	overrides: Partial<CrewTaskSession> = {}
): CrewTaskSession => ({
	...buildSampleCrewTask(),
	taskId,
	title: 'Real FlashMob Task',
	...overrides,
});

const makeGraph = (taskId = 'task-1'): CrewGraphModel => {
	const sample = buildSampleCrewGraph(null);
	return {
		...sample,
		taskId,
		nodes: sample.nodes.map((n) => (n.personaId === 'neckbeard' ? { ...n, status: 'blocked' } : n)),
	};
};

const makeDossier = (
	personaId = 'neckbeard',
	overrides: Partial<CrewDossier> = {}
): CrewDossier => ({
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
});

const makeModelEfficacyReport = (
	overrides: Partial<CrewModelEfficacyReport> = {}
): CrewModelEfficacyReport => {
	const axis = (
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
			costPerPass: axis('costPerPass', true),
			vvuPerDollar: axis('vvuPerDollar', false),
			medianSpeed: axis('medianSpeed', true),
			vvuPerMtok: axis('vvuPerMtok', false),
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
};

const makePushback = (overrides: Partial<CrewPushbackItem> = {}): CrewPushbackItem =>
	({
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
	}) as CrewPushbackItem;

const makeDraft = (overrides: Partial<CrewSquadDraft> = {}): CrewSquadDraft =>
	({
		presetId: 'founding-5',
		personas: ['neckbeard', 'hipster'],
		targetMode: 'composer',
		preamble: '[CREW-DRAFT preset=founding-5 personas=neckbeard,hipster]',
		verificationMode: 'full_3_gate_flashmob',
		...overrides,
	}) as CrewSquadDraft;

function setupCrewMocks() {
	let stateCb: ((delta: CrewStateDelta) => void) | null = null;
	let setupCb: ((ev: CrewSetupProgressEvent) => void) | null = null;
	const unsubState = vi.fn();
	const unsubSetup = vi.fn();

	const status = {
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
	const readiness = {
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
	const setVal = <T>(fn: (...a: never[]) => Promise<T>, v: T) =>
		vi.mocked(fn).mockReset().mockResolvedValue(v);

	setVal(crew.getStatus, status);
	setVal(crew.getRoster, [makeProfile('neckbeard'), makeProfile('hipster')]);
	setVal(crew.listTasks, [makeTask('task-1')]);
	setVal(crew.getTaskGraph, makeGraph('task-1'));
	setVal(crew.getDossier, makeDossier('neckbeard'));
	setVal(crew.refreshHighlight, {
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
	setVal(crew.applyRosterAction, makeProfile('neckbeard', { nickname: 'Larry' }));
	setVal(crew.triggerBanter, {
		id: 'banter-1',
		kind: 'poke',
		personaId: 'neckbeard',
		targetPersonaId: null,
		reply: 'Tests are green.',
		aiGenerated: false,
		createdAtMs: 123456,
	} satisfies CrewBanterEvent);
	setVal(crew.getBanterHistory, []);
	setVal(crew.getSettings, makeSettings());
	vi.mocked(crew.updateSettings)
		.mockReset()
		.mockImplementation(async (patch) => makeSettings(patch as Partial<CrewSettings>));
	setVal(crew.probeLocalInference, {
		reachable: true,
		protocol: 'ollama',
		endpoint: 'http://127.0.0.1:11434',
		models: ['qwen3:latest'],
		latencyMs: 18,
		error: null,
	} satisfies CrewLocalInferenceProbeResult);
	setVal(crew.exportDiagram, {
		format: 'mermaid',
		content: 'sequenceDiagram\nA->>B: hi',
		sanitized: false,
	} as never);
	setVal(crew.exportDossier, { format: 'md', content: '# Dossier', sanitized: false } as never);
	setVal(crew.runChaosDrill, {
		passed: true,
		summary: '5/5 passed',
		durationMs: 22,
		checks: [{ id: 'wal', label: 'WAL', passed: true, detail: 'ok' }],
	} as CrewChaosDrillReport);
	setVal(crew.refresh, status);
	setVal(crew.setVisibility, { paused: false } as never);
	setVal(crew.getSetupStatus, readiness);
	setVal(crew.previewSetupInstall, {
		preset: 'all',
		actions: [],
		targetDirs: [],
		dryRun: true,
	} as unknown as CrewSetupInstallPlan);
	setVal(crew.installCrew, validationReceipt);
	setVal(crew.updateCrew, validationReceipt);
	setVal(crew.validateCrewSetup, validationReceipt);
	setVal(crew.cancelSetupInstall, { cancelled: true });
	setVal(crew.draftSquad, makeDraft());
	setVal(crew.listPushbacks, [makePushback()]);
	setVal(crew.resolvePushback, {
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
	setVal(crew.getPosture, {
		rigor: 'full',
		autonomy: 'critical-only',
		workspaceId: 'ws-1',
		source: 'default',
		updatedAtMs: 1000,
	} as CrewPostureConfig);
	setVal(crew.setPosture, {
		rigor: 'paranoid',
		autonomy: 'boardroom',
		workspaceId: 'ws-1',
		source: 'override',
		updatedAtMs: 2000,
	} as CrewPostureConfig);
	setVal(crew.getMeter, {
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
	setVal(crew.acknowledgeWatchdogAlert, { acknowledged: true } as never);
	setVal(crew.listFederationPeers, [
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
	setVal(crew.getFederationSnapshot, {
		peerId: 'peer-1',
		hostLabel: 'mini-mac',
		roster: [makeProfile('hipster')],
		tasks: [makeTask('peer-task-1')],
		graphsByTaskId: {},
		fetchedAtMs: 2000,
	} as unknown as CrewFederationPeerSnapshot);
	setVal(crew.getModelEfficacy, makeModelEfficacyReport());
	setVal(crew.updateModelProfile, {
		ok: true,
		action: 'update',
		modelKey: 'claude-opus-4-6',
		profile: { promptWeight: 'lean' },
		previousProfile: null,
		updatedAt: '2026-12-10T00:00:00.000Z',
	} as CrewModelProfileMutationReceipt);
	setVal(crew.resetModelProfile, {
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
		.mockImplementation((cb) => ((stateCb = cb), unsubState));
	vi.mocked(crew.onSetupProgress)
		.mockReset()
		.mockImplementation((cb) => ((setupCb = cb), unsubSetup));

	return {
		crew,
		unsubState,
		unsubSetup,
		emitState: (d: CrewStateDelta) => stateCb?.(d),
		emitSetup: (ev: CrewSetupProgressEvent) => setupCb?.(ev),
	};
}

describe('crewStore', () => {
	beforeEach(() => {
		localStorage.clear();
		resetStore(useCrewStore);
		useCrewStore.setState({ workspaceHash: 'ws-1' });
	});

	afterEach(() => vi.restoreAllMocks());

	it('persists layout, collapse, floating state, and rejects invalid layout keys', () => {
		expect(readStoredTxVisualLayout()).toBe('score');
		expect(readStoredTxVisualCollapsed()).toBe(false);

		s().setTxVisualLayout('diorama');
		expect(s().txVisualLayout).toBe('diorama');
		expect(localStorage.getItem(CREW_TX_VISUAL_LAYOUT_KEY)).toBe('diorama');
		expect(readStoredTxVisualLayout()).toBe('diorama');

		s().setTxVisualLayout('invalid' as never);
		expect(s().txVisualLayout).toBe('score');

		s().setTxVisualCollapsed(true);
		expect(s().txVisualCollapsed).toBe(true);
		expect(localStorage.getItem(CREW_TX_VISUAL_COLLAPSED_KEY)).toBe('true');
		expect(readStoredTxVisualCollapsed()).toBe(true);

		s().setFloating(true);
		s().setFloatingPosition({ x: 120, y: 80 });
		expect(s()).toMatchObject({ floating: true, floatingPosition: { x: 120, y: 80 } });
	});

	it('builds sandboxed sample roster, task, and step-sliced sample graph with 1-based atStep clamping', async () => {
		const roster = buildSampleCrewRoster();
		expect(roster.length).toBeGreaterThanOrEqual(15);
		expect(roster.some((p) => p.id === 'hipster' && p.engagementStatus === 'engaged')).toBe(true);

		await s().startSampleRun();
		expect(s().sampleRunActive).toBe(true);
		expect(s().graph?.sequenceSteps.length).toBeGreaterThan(5);

		s().setAtStep(3);
		expect(s().graph?.sequenceSteps).toHaveLength(3);

		s().setSampleRunActive(false);
		expect(s()).toMatchObject({ sampleRunActive: false, graph: null });

		const step0 = buildSampleCrewGraph(0);
		const step1 = buildSampleCrewGraph(1);
		const step14 = buildSampleCrewGraph(14);
		expect(step0).toMatchObject({ atStep: 1 });
		expect(step0.sequenceSteps).toHaveLength(1);
		expect(step0.sequenceSteps[0].stepIndex).toBe(1);
		expect(step1.atStep).toBe(1);
		expect(step14.atStep).toBe(14);
		expect(step14.sequenceSteps).toHaveLength(14);
		expect(step14.sequenceSteps[13].stepIndex).toBe(14);
	});

	it('loads snapshot, task graph, dossier, highlights, roster actions, banter, exports, and handles errors', async () => {
		const { crew } = setupCrewMocks();

		await s().loadSnapshot();
		expect(s().tasks).toHaveLength(1);
		expect(s()).toMatchObject({ selectedTaskId: 'task-1' });
		expect(s().graph?.taskId).toBe('task-1');

		await s().loadDossier('neckbeard', 'month', 'calendar');
		expect(s()).toMatchObject({ dossierHorizon: 'month', dossierWindowMode: 'calendar' });
		expect(s().dossier?.profile.id).toBe('neckbeard');

		await s().refreshHighlight('neckbeard', 'week', true);
		expect(s().dossier?.highlights.week?.summary).toBe('Polished summary');

		s().setSelectedPersonaId('neckbeard');
		expect(
			(
				await s().applyRosterAction({
					personaId: 'neckbeard',
					action: 'setNickname',
					nickname: 'Larry',
				})
			)?.nickname
		).toBe('Larry');
		expect(s().dossier?.profile.nickname).toBe('Larry');

		vi.mocked(crew.getDossier).mockClear();
		await s().applyRosterAction({
			personaId: 'neckbeard',
			action: 'kudos',
			kudosNote: 'Solid tests',
		});
		expect(crew.getDossier).toHaveBeenCalledTimes(1);

		expect((await s().triggerBanter('poke', 'neckbeard'))?.reply).toBe('Tests are green.');
		expect(s().activePokeBubble?.displayName).toBe('NeckBeard');
		expect((await s().exportDiagram('task-1', 'mermaid'))?.format).toBe('mermaid');
		expect((await s().exportDossier('neckbeard', 'md', false))?.format).toBe('md');
		expect((await s().runChaosDrill())?.passed).toBe(true);
		expect((await s().probeLocalInference())?.reachable).toBe(true);

		await s().updateSettings({ defaultBanterLevel: 'off' });
		expect(s().settings?.defaultBanterLevel).toBe('off');
		await s().forceRefresh();
		expect(crew.refresh).toHaveBeenCalledTimes(1);
		await s().setVisibility(true);
		expect(s().visibilityPaused).toBe(true);
		expect(crew.setVisibility).toHaveBeenCalledWith({ paused: true });

		vi.mocked(crew.getTaskGraph).mockRejectedValueOnce(new Error('graph boom'));
		await s().loadTaskGraph('task-1', null);
		expect(s().graphError).toBe('graph boom');

		vi.mocked(crew.getDossier).mockRejectedValueOnce(new Error('dossier boom'));
		await s().loadDossier('neckbeard');
		expect(s().dossierError).toBe('dossier boom');

		vi.mocked(crew.probeLocalInference).mockRejectedValueOnce(
			new Error("Error invoking remote method 'crew:probe': Error: loopback only")
		);
		expect(await s().probeLocalInference()).toBeNull();
		expect(s().localInferenceError).toBe('loopback only');
	});

	it('handles setup lifecycle, Phase 6 control loop, watchdog ack, and Federation peers', async () => {
		setupCrewMocks();
		await s().loadSnapshot();
		expect((await s().loadSetupStatus())?.ready).toBe(true);
		expect((await s().previewSetupInstall({ preset: 'founding-5' }))?.dryRun).toBe(true);
		expect((await s().installCrew({ preset: 'all' }))?.passed).toBe(true);
		expect((await s().updateCrew())?.passed).toBe(true);
		expect((await s().validateCrewSetup())?.passed).toBe(true);

		useCrewStore.setState({ setupInstalling: true });
		expect(await s().cancelSetupInstall()).toBe(true);
		expect(s().setupInstalling).toBe(false);

		expect(
			(await s().requestDraftSquad({ presetId: 'founding-5', targetMode: 'composer' }))?.personas
		).toContain('neckbeard');
		s().setDraftPreamble('[CREW-DRAFT custom]');
		expect(s().activeDraft?.preamble).toBe('[CREW-DRAFT custom]');
		s().clearActiveDraft();
		expect(s().activeDraft).toBeNull();

		expect(await s().loadPushbacks()).toHaveLength(1);
		expect(
			(await s().resolvePushback({ pushbackId: 'pb-1', action: 'approve', personaId: 'neckbeard' }))
				?.ok
		).toBe(true);
		expect(s().pushbacks[0]?.status).toBe('approved');
		expect(s().graph?.nodes.find((n) => n.personaId === 'neckbeard')?.status).toBe('verified');

		expect((await s().loadPosture())?.rigor).toBe('full');
		expect((await s().setPosture({ rigor: 'paranoid' }))?.rigor).toBe('paranoid');
		expect((await s().loadMeter())?.alerts).toHaveLength(1);
		expect(
			await s().acknowledgeWatchdogAlert({
				alertId: 'alert-1',
				runOrSliceKey: 'slice-1',
				personaId: 'neckbeard',
				workspaceId: 'ws-1',
			})
		).toBe(true);
		expect(s().meterSnapshot?.alerts[0]?.acknowledged).toBe(true);

		expect(await s().loadFederationPeers()).toHaveLength(1);
		expect((await s().selectFederationPeer('peer-1'))?.hostLabel).toBe('mini-mac');
		await s().selectFederationPeer(null);
		expect(s().selectedPeerId).toBeNull();
	});

	it('routes IPC state deltas & setup progress events and pauses while hidden', () => {
		const { crew, emitState, emitSetup, unsubState, unsubSetup } = setupCrewMocks();
		const unsubscribe = s().subscribeToEvents();
		useCrewStore.setState({ selectedPersonaId: 'neckbeard' });

		for (const delta of [
			{ kind: 'setup_updated' },
			{ kind: 'banter_added' },
			{ kind: 'pushback_updated' },
			{ kind: 'posture_updated' },
			{ kind: 'anomaly_alert' },
			{ kind: 'dossier_invalidated', personaId: 'neckbeard' },
			{ kind: 'graph_updated' },
		] as CrewStateDelta[]) {
			emitState(delta);
		}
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
		expect(s().setupInstalling).toBe(true);
		emitSetup({
			phase: 'ready',
			progressPct: 100,
			message: 'Done',
			logLine: null,
			error: null,
			timestampMs: 1_750_000_000_100,
		});
		expect(s().setupInstalling).toBe(false);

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
		vi.mocked(crew.applyRosterAction).mockResolvedValueOnce(
			makeProfile('hipster', {
				alterEgos: [
					{ id: 'samuel', name: 'Slick Samuel' },
					{ id: 'samantha', name: 'Slick Samantha' },
				],
				activeAlterEgoId: 'samantha',
				avatarDataUrl: femaleAvatar,
			})
		);

		await s().loadSnapshot();
		await s().loadDossier('hipster');
		useCrewStore.setState((prev) => ({
			dossier: prev.dossier ? { ...prev.dossier, profile: makeProfile('hipster') } : prev.dossier,
		}));

		expect(
			await s().applyRosterAction({
				action: 'setAlterEgo',
				personaId: 'hipster',
				alterEgoId: 'samantha',
			})
		).toMatchObject({
			activeAlterEgoId: 'samantha',
			avatarDataUrl: femaleAvatar,
		});
		expect(s().roster.find((p) => p.id === 'hipster')).toMatchObject({
			activeAlterEgoId: 'samantha',
			avatarDataUrl: femaleAvatar,
		});
		expect(s().dossier?.profile).toMatchObject({
			activeAlterEgoId: 'samantha',
			avatarDataUrl: femaleAvatar,
		});

		const sampleHipster = buildSampleCrewRoster(s().roster).find((p) => p.id === 'hipster');
		expect(sampleHipster).toMatchObject({
			activeAlterEgoId: 'samantha',
			avatarDataUrl: femaleAvatar,
		});
		expect(sampleHipster?.alterEgos.map((a) => a.id)).toEqual(['samuel', 'samantha']);
	});

	it('guards async loaders with monotonic sequence checks against stale out-of-order responses', async () => {
		const { crew } = setupCrewMocks();
		async function raceOutOfOrder<T>(
			mockFn: ReturnType<typeof vi.mocked>,
			fireOld: () => Promise<unknown>,
			fireNew: () => Promise<unknown>,
			staleVal: T,
			freshVal: T
		) {
			const d1 = createDeferred<T>();
			const d2 = createDeferred<T>();
			mockFn.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
			const p1 = fireOld();
			const p2 = fireNew();
			d2.resolve(freshVal);
			await p2;
			d1.resolve(staleVal);
			await p1;
		}

		await raceOutOfOrder(
			vi.mocked(crew.getTaskGraph),
			() => s().loadTaskGraph('task-old', null),
			() => s().loadTaskGraph('task-new', null),
			makeGraph('task-old'),
			makeGraph('task-new')
		);
		expect(s().graph?.taskId).toBe('task-new');

		await raceOutOfOrder(
			vi.mocked(crew.getDossier),
			() => s().loadDossier('hipster'),
			() => s().loadDossier('neckbeard'),
			makeDossier('hipster'),
			makeDossier('neckbeard')
		);
		expect(s().dossier?.profile.id).toBe('neckbeard');

		const mkPeer = (peerId: string, fetchedAtMs: number) =>
			({
				peerId,
				hostLabel: peerId,
				roster: [],
				tasks: [],
				graphsByTaskId: {},
				fetchedAtMs,
			}) as unknown as CrewFederationPeerSnapshot;
		await raceOutOfOrder(
			vi.mocked(crew.getFederationSnapshot),
			() => s().selectFederationPeer('peer-old'),
			() => s().selectFederationPeer('peer-new'),
			mkPeer('peer-old', 1000),
			mkPeer('peer-new', 2000)
		);
		expect(s().federationSnapshot?.peerId).toBe('peer-new');

		useCrewStore.setState({ settings: makeSettings() });
		await raceOutOfOrder(
			vi.mocked(crew.listTasks),
			() => s().loadSnapshot(),
			() => s().loadSnapshot(),
			[makeTask('task-stale')],
			[makeTask('task-latest')]
		);
		expect(s().tasks.map((t) => t.taskId)).toEqual(['task-latest']);

		const freshPb = [makePushback({ pushbackId: 'pb-fresh' })];
		await raceOutOfOrder(
			vi.mocked(crew.listPushbacks),
			() => s().loadPushbacks(),
			() => s().loadPushbacks(),
			[makePushback({ pushbackId: 'pb-stale' })],
			freshPb
		);
		expect(s().pushbacks).toEqual(freshPb);
		expect(s().pushbacksLoading).toBe(false);

		const freshPosture = {
			rigor: 'fast',
			autonomy: 'hands-off',
			workspaceId: 'ws-new',
			source: 'workspace',
			updatedAtMs: 2000,
		} as CrewPostureConfig;
		await raceOutOfOrder(
			vi.mocked(crew.getPosture),
			() => s().loadPosture('ws-old'),
			() => s().loadPosture('ws-new'),
			{
				rigor: 'full',
				autonomy: 'pair',
				workspaceId: 'ws-old',
				source: 'workspace',
				updatedAtMs: 1000,
			} as CrewPostureConfig,
			freshPosture
		);
		expect(s().posture).toEqual(freshPosture);

		const freshMeter = {
			meters: [],
			alerts: [],
			updatedAtMs: 2000,
		} as unknown as CrewMeterSnapshot;
		await raceOutOfOrder(
			vi.mocked(crew.getMeter),
			() => s().loadMeter(),
			() => s().loadMeter(),
			{ meters: [], alerts: [], updatedAtMs: 1000 } as unknown as CrewMeterSnapshot,
			freshMeter
		);
		expect(s().meterSnapshot).toEqual(freshMeter);
	});

	it('hydrates persisted workspaceScope & defaultWindowMode, invalidates caches on scope/visibility changes, and enriches pinHighlight', async () => {
		const { crew } = setupCrewMocks();
		vi.mocked(crew.getSettings).mockResolvedValue(
			makeSettings({ workspaceScope: 'all', defaultWindowMode: 'calendar' })
		);

		await s().loadSnapshot();
		expect(s()).toMatchObject({ workspaceScope: 'all', dossierWindowMode: 'calendar' });
		expect(crew.listTasks).toHaveBeenLastCalledWith(
			expect.objectContaining({ workspaceScope: 'all' })
		);

		vi.mocked(crew.applyRosterAction).mockClear();
		await s().applyRosterAction({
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
		for (const fn of [crew.listPushbacks, crew.getMeter, crew.getDossier])
			vi.mocked(fn).mockClear();
		s().setWorkspaceScope('current');
		expect(s()).toMatchObject({
			workspaceScope: 'current',
			graph: null,
			dossier: null,
			pushbacks: [],
		});
		expect(crew.listPushbacks).toHaveBeenCalledTimes(1);
		expect(crew.getMeter).toHaveBeenCalledTimes(1);
		expect(crew.getDossier).toHaveBeenCalledTimes(1);

		await s().setVisibility(true);
		for (const fn of [crew.getStatus, crew.getDossier, crew.listPushbacks, crew.getMeter])
			vi.mocked(fn).mockClear();
		await s().setVisibility(false);
		for (const fn of [crew.getStatus, crew.getDossier, crew.listPushbacks, crew.getMeter])
			expect(fn).toHaveBeenCalledTimes(1);
	});

	it('ME-02-02: guards loadModelEfficacy sequence, reloads on scope/hash/deltas when activeTab=models, and handles profile mutations & errors', async () => {
		const { crew } = setupCrewMocks();
		s().setActiveTab('models');
		expect(s()).toMatchObject({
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
		const pOld = s().loadModelEfficacy({ lens: 'domain', horizon: '1w' });
		const pNew = s().loadModelEfficacy({ lens: 'taskShape', horizon: '1m', groupVersions: false });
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

		expect(s().modelEfficacy).toMatchObject({ lens: 'taskShape', totalRuns: 42 });
		expect(s()).toMatchObject({
			modelEfficacyLens: 'taskShape',
			modelEfficacyHorizon: '1m',
			modelEfficacyGroupVersions: false,
			modelEfficacyLoading: false,
		});

		vi.mocked(crew.getModelEfficacy).mockClear();
		s().setWorkspaceScope('all');
		expect(crew.getModelEfficacy).toHaveBeenCalledWith(
			expect.objectContaining({ workspaceScope: 'all' })
		);
		vi.mocked(crew.getModelEfficacy).mockClear();
		s().setWorkspaceHash('ws-2');
		expect(crew.getModelEfficacy).toHaveBeenCalledWith(
			expect.objectContaining({ workspaceHash: 'ws-2' })
		);

		s().setActiveTab('stage');
		vi.mocked(crew.getModelEfficacy).mockClear();
		s().setWorkspaceScope('current');
		expect(s().modelEfficacy).toBeNull();
		expect(crew.getModelEfficacy).not.toHaveBeenCalled();

		s().setActiveTab('models');
		vi.mocked(crew.getModelEfficacy).mockClear();
		expect(
			(
				await s().updateModelProfile({
					modelKey: 'claude-opus-4-6',
					patch: { promptWeight: 'lean' },
				})
			).ok
		).toBe(true);
		expect(s().modelProfileSaving).toBe(false);
		expect(crew.getModelEfficacy).toHaveBeenCalledTimes(1);

		vi.mocked(crew.getModelEfficacy).mockClear();
		expect(await s().resetModelProfile('claude-opus-4-6')).toMatchObject({
			ok: true,
			previousProfile: { promptWeight: 'lean' },
		});
		expect(crew.getModelEfficacy).toHaveBeenCalledTimes(1);

		vi.mocked(crew.updateModelProfile).mockRejectedValueOnce(
			new Error("Error invoking remote method 'crew:model-profile-update': Error: invalid patch")
		);
		expect(
			await s().updateModelProfile({ modelKey: 'claude-opus-4-6', patch: { promptWeight: 'lean' } })
		).toMatchObject({ ok: false, error: 'invalid patch' });
		expect(s()).toMatchObject({ modelEfficacyError: 'invalid patch', modelProfileSaving: false });

		vi.mocked(crew.resetModelProfile).mockRejectedValueOnce(new Error('disk readonly'));
		expect(await s().resetModelProfile('claude-opus-4-6')).toMatchObject({
			ok: false,
			error: 'disk readonly',
		});
		expect(s()).toMatchObject({ modelEfficacyError: 'disk readonly', modelProfileSaving: false });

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
			s().handleStateDelta(delta);
			expect(crew.getModelEfficacy).toHaveBeenCalledTimes(1);
		}
		vi.mocked(crew.getModelEfficacy).mockClear();
		useCrewStore.setState({ visibilityPaused: true });
		s().handleStateDelta({ revision: 4, timestampMs: 4000, kind: 'task_updated' });
		useCrewStore.setState({ visibilityPaused: false, activeTab: 'stage' });
		s().handleStateDelta({ revision: 5, timestampMs: 5000, kind: 'task_updated' });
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
		const pDos = s().loadDossier('neckbeard');
		const pEff = s().loadModelEfficacy();
		expect(s()).toMatchObject({ dossierLoading: true, modelEfficacyLoading: true });

		s().setWorkspaceScope('all');
		expect(s()).toMatchObject({ dossierLoading: false, modelEfficacyLoading: false });
		pendingDos.resolve(makeDossier('neckbeard'));
		pendingEff.resolve(makeModelEfficacyReport({ totalRuns: 99 }));
		await Promise.all([pDos, pEff]);
		expect(s()).toMatchObject({ dossier: null, modelEfficacy: null });

		const pendingEff2 = createDeferred<CrewModelEfficacyReport>();
		vi.mocked(crew.getModelEfficacy).mockReturnValueOnce(pendingEff2.promise);
		const pEff2 = s().loadModelEfficacy();
		expect(s().modelEfficacyLoading).toBe(true);
		s().setWorkspaceHash('ws-next');
		expect(s().modelEfficacyLoading).toBe(false);
		pendingEff2.resolve(makeModelEfficacyReport({ totalRuns: 77 }));
		await pEff2;
		expect(s().modelEfficacy).toBeNull();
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
		const deps = [
			crew.getStatus,
			crew.getDossier,
			crew.getModelEfficacy,
			crew.listPushbacks,
			crew.getMeter,
		];
		for (const fn of deps) vi.mocked(fn).mockClear();

		await s().updateSettings({ workspaceScope: 'all' });
		expect(s().workspaceScope).toBe('all');
		for (const fn of deps) expect(fn).toHaveBeenCalledTimes(1);

		vi.mocked(crew.getDossier).mockClear();
		vi.mocked(crew.getStatus).mockClear();
		vi.mocked(crew.updateSettings).mockResolvedValueOnce(
			makeSettings({ workspaceScope: 'all', defaultWindowMode: 'calendar' })
		);
		await s().updateSettings({ defaultWindowMode: 'calendar' });
		expect(s().dossierWindowMode).toBe('calendar');
		expect(crew.getDossier).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', windowMode: 'calendar' })
		);
		expect(crew.getStatus).not.toHaveBeenCalled();
	});

	it('discards late requestDraftSquad replies after clearActiveDraft (Greptile P2 #5)', async () => {
		const { crew } = setupCrewMocks();
		const deferred = createDeferred<CrewSquadDraft>();
		vi.mocked(crew.draftSquad).mockReturnValueOnce(deferred.promise);

		const pending = s().requestDraftSquad({ presetId: 'founding-5', targetMode: 'composer' });
		expect(s().draftLoading).toBe(true);
		s().clearActiveDraft();
		expect(s()).toMatchObject({ activeDraft: null, draftLoading: false });

		deferred.resolve(makeDraft({ personas: ['neckbeard', 'edgelord'] }));
		expect(await pending).toBeNull();
		expect(s()).toMatchObject({ activeDraft: null, draftLoading: false });
	});

	it('restores a completed draft and discards a pending replacement after switching scope', async () => {
		const { crew } = setupCrewMocks();
		const previous = makeDraft({ personas: ['neckbeard'] });
		const deferred = createDeferred<CrewSquadDraft>();
		vi.mocked(crew.draftSquad).mockReturnValueOnce(deferred.promise);

		s().switchComposerDraftScope('agent-a::/shared');
		s().setActiveDraft(previous);
		const pending = s().requestDraftSquad({ presetId: 'auto', targetMode: 'composer' });

		s().switchComposerDraftScope('agent-b::/shared');
		expect(s()).toMatchObject({ activeDraft: null, draftLoading: false });
		s().switchComposerDraftScope('agent-a::/shared');
		expect(s().activeDraft).toBe(previous);

		deferred.resolve(makeDraft({ presetId: 'auto', personas: [] }));
		expect(await pending).toBeNull();
		expect(s().activeDraft).toBe(previous);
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

		await s().selectFederationPeer('peer-a');
		expect(s().federationSnapshot?.peerId).toBe('peer-a');
		const switchP = s().selectFederationPeer('peer-b');
		expect(s()).toMatchObject({ selectedPeerId: 'peer-b', federationSnapshot: null });
		deferredB.resolve(snapB);
		await switchP;
		expect(s().federationSnapshot?.peerId).toBe('peer-b');

		vi.mocked(crew.listFederationPeers).mockClear();
		vi.mocked(crew.getFederationSnapshot)
			.mockClear()
			.mockResolvedValueOnce({ ...snapB, fetchedAtMs: 3000 });
		s().handleStateDelta({ kind: 'task_updated', taskId: 'task-1' } as CrewStateDelta);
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
		const pSaveA = s().setPosture({ rigor: 'paranoid' });
		useCrewStore.setState({ workspaceHash: 'hash-b' });
		const pReadB = s().loadPosture('hash-b');

		saveA.resolve({
			workspaceId: 'hash-a',
			autonomy: 'critical-only',
			rigor: 'paranoid',
			personaRigorOverrides: {},
			updatedAtMs: 1000,
		} as CrewPostureConfig);
		await pSaveA;
		expect(s().posture).toBeNull();

		readB.resolve({
			workspaceId: 'hash-b',
			autonomy: 'boardroom',
			rigor: 'lite',
			personaRigorOverrides: {},
			updatedAtMs: 2000,
		} as CrewPostureConfig);
		await pReadB;
		expect(s().posture).toMatchObject({ workspaceId: 'hash-b', rigor: 'lite' });
	});

	it('limits optimistic pushback graph updates to the resolved pushback live task and reloads roster dossier on workspaceHash change', async () => {
		const { crew } = setupCrewMocks();
		await s().loadSnapshot();
		await s().loadPushbacks();

		useCrewStore.setState((prev) => ({
			selectedTaskId: 'task-other',
			graph: prev.graph ? { ...prev.graph, taskId: 'task-other' } : null,
		}));
		await s().resolvePushback({
			pushbackId: 'pb-1',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'neckbeard',
		});
		expect(s().graph?.nodes.find((n) => n.personaId === 'neckbeard')?.status).toBe('blocked');

		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'hash-1',
			selectedPersonaId: 'neckbeard',
			dossierModalPersonaId: null,
			dossier: makeDossier('neckbeard'),
		});
		vi.mocked(crew.getDossier).mockClear();
		s().setWorkspaceHash('hash-2');
		expect(s().dossier).toBeNull();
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
		const pending = s().refreshHighlight('neckbeard', 'week', true);
		useCrewStore.setState({ dossierWindowMode: 'calendar' });
		deferred.resolve({
			horizon: 'week',
			windowMode: 'rolling',
			headline: 'Stale rolling headline',
			summary: 'Should be ignored',
		} as unknown as CrewContributionHighlight);
		await pending;
		expect(s().dossier?.highlights.week?.headline).not.toBe('Stale rolling headline');

		vi.mocked(crew.refreshHighlight).mockClear();
		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'hash-sanitized',
			dossierWindowMode: 'rolling',
			sanitizedShareMode: true,
			dossier: makeDossier('neckbeard'),
		});
		await s().refreshHighlight('neckbeard', 'week', false);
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
		await s().refreshHighlight('neckbeard', 'week', false);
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

		const saveP = s().updateModelProfile({
			modelKey: 'claude-sonnet-4-6',
			patch: { promptWeight: 'lean' },
			expectedUpdatedAt: null,
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(crew.getModelEfficacy).toHaveBeenCalledTimes(1);
		expect(s().modelProfileSaving).toBe(true);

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
		expect((await saveP).ok).toBe(true);
		expect(s()).toMatchObject({
			modelProfileSaving: false,
			modelEfficacyFilterKey: '1w::domain::grouped::current::ws-a',
		});

		s().setWorkspaceHash('ws-b');
		expect(s().posture).toBeNull();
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

		s().setSanitizedShareMode(true);
		expect(s()).toMatchObject({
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
		expect(s()).toMatchObject({ dossier: null, graph: null });
		expect(s().dossierError).toContain('Sanitized dossier IPC failed');
		expect(s().graphError).toContain('Sanitized graph IPC failed');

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
		await s().loadSnapshot({ preserveScope: true });
		expect(s().dossier).toMatchObject({
			sanitized: true,
			profile: { roleSummary: '[REDACTED_ROLE]' },
		});

		await s().applyRosterAction({ action: 'hire', personaId: 'neckbeard' });
		expect(s().dossier).toMatchObject({
			sanitized: true,
			profile: { roleSummary: '[REDACTED_ROLE]' },
		});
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
		const pLatePb = s().loadPushbacks();
		const pLateMeter = s().loadMeter();

		s().setWorkspaceHash('ws-b');
		expect(s()).toMatchObject({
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
		expect(s()).toMatchObject({ pushbacks: [], meterSnapshot: null });

		useCrewStore.setState({
			workspaceScope: 'all',
			workspaceHash: 'ws-b',
			tasks: [wsATask],
			selectedTaskId: 'task-ws-a',
			graph: wsAGraph,
			pushbacks: [wsAPushback],
			meterSnapshot: wsAMeter,
		});
		s().setWorkspaceHash('ws-c');
		expect(s()).toMatchObject({
			tasks: [wsATask],
			pushbacks: [wsAPushback],
			meterSnapshot: wsAMeter,
			graph: wsAGraph,
		});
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
		s().setWorkspaceScope('all');
		s().setDossierWindowMode('calendar');
		await s().loadSettings();
		expect(s()).toMatchObject({ workspaceScope: 'all', dossierWindowMode: 'calendar' });
		expect(s().settings?.workspaceScope).toBe('current');
	});

	it('follows the persisted Sanitized Share Mode setting so the dossier Export sanitizes', async () => {
		const { crew } = setupCrewMocks();
		expect(s().sanitizedShareMode).toBe(false);

		await s().updateSettings({ sanitizedShareMode: true });
		expect(crew.updateSettings).toHaveBeenCalledWith({ sanitizedShareMode: true });
		expect(s().sanitizedShareMode).toBe(true);

		await s().exportDossier('neckbeard', 'md', false);
		expect(crew.exportDossier).toHaveBeenCalledWith(
			expect.objectContaining({ personaId: 'neckbeard', sanitized: true })
		);

		// A change made elsewhere (`maestro-cli crew settings set`) arrives with the next read.
		vi.mocked(crew.getSettings).mockResolvedValue(makeSettings({ sanitizedShareMode: false }));
		await s().loadSettings();
		expect(s().sanitizedShareMode).toBe(false);
	});
});
