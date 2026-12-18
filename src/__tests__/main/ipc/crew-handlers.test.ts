/**
 * Phase 3-A Tests: Desktop `crew:*` IPC handlers, Preload `window.maestro.crew`,
 * `encoreLifecycle.startIfEnabled('crew', ...)` boot start, and disable teardown.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	CREW_ANALYTICS_IPC_CHANNELS,
	CREW_CONTROL_IPC_CHANNELS,
	CREW_IPC_CHANNELS,
	CREW_IPC_EVENTS,
	CREW_WS_ACTIONS,
} from '../../../shared/crew/ipc';
import { isDesktopOnlyChannel } from '../../../main/ipc/desktop-only-channels';
import {
	CrewService,
	createCrewSupervisorHooks,
	resetCrewServiceForTests,
	setCrewService,
	type CrewCommandRunner,
} from '../../../main/crew';
import { createEncoreFeatureLifecycle } from '../../../main/encore-feature-lifecycle';

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
const ipcRendererListeners = new Map<string, Set<(...args: unknown[]) => void>>();
const ipcRendererInvokeMock = vi.fn(async (channel: string, ...args: unknown[]) => {
	const fn = ipcHandlers.get(channel);
	if (!fn) throw new Error(`No IPC handler registered for ${channel}`);
	return fn({}, ...args);
});

const ipcRemoveHandlerMock = vi.fn((channel: string) => {
	ipcHandlers.delete(channel);
});

vi.mock('electron', () => ({
	ipcMain: {
		handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
			ipcHandlers.set(channel, fn);
		},
		removeHandler: (channel: string) => {
			ipcRemoveHandlerMock(channel);
		},
	},
	ipcRenderer: {
		invoke: (channel: string, ...args: unknown[]) => ipcRendererInvokeMock(channel, ...args),
		on: (channel: string, listener: (...args: unknown[]) => void) => {
			let set = ipcRendererListeners.get(channel);
			if (!set) {
				set = new Set();
				ipcRendererListeners.set(channel, set);
			}
			set.add(listener);
		},
		removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
			ipcRendererListeners.get(channel)?.delete(listener);
		},
	},
}));

const loggerErrorMock = vi.fn();
vi.mock('../../../main/utils/logger', () => ({
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
		error: (...args: unknown[]) => loggerErrorMock(...args),
	},
}));

import { registerCrewHandlers } from '../../../main/ipc/handlers/crew';
import { createCrewApi } from '../../../main/preload/crew';

function makeSettingsStore(crewEnabled: boolean) {
	const data = new Map<string, unknown>([['encoreFeatures', { crew: crewEnabled }]]);
	return {
		data,
		get: (key: string) => data.get(key),
		set: (key: string, value: unknown) => {
			data.set(key, value);
		},
		setCrewEnabled: (enabled: boolean) => {
			data.set('encoreFeatures', { crew: enabled });
		},
	};
}

function makeStubCommandRunner(): CrewCommandRunner {
	return async ({ command, args }) => {
		if (command === 'git' && args[0] === '--version') {
			return { stdout: 'git version 2.45.0\n', stderr: '', exitCode: 0 };
		}
		if (command === 'node' && args[0] === '--version') {
			return { stdout: 'v22.5.0\n', stderr: '', exitCode: 0 };
		}
		if (args.includes('doctor')) {
			return {
				stdout: JSON.stringify({ ok: true, issues: [], version: '1.0.0' }),
				stderr: '',
				exitCode: 0,
			};
		}
		if (args.includes('status')) {
			return {
				stdout: JSON.stringify({ ok: true, installed: true }),
				stderr: '',
				exitCode: 0,
			};
		}
		if (args.includes('plan')) {
			return {
				stdout: JSON.stringify({ ok: true, tasks: [{ id: 'smoke' }] }),
				stderr: '',
				exitCode: 0,
			};
		}
		if (args.includes('--dry-run')) {
			return {
				stdout: JSON.stringify({
					dryRun: true,
					targetRepoDir: '/tmp/crew-repo',
					personas: ['rainmaker', 'propellerhead'],
					harnesses: ['claude'],
					filesToTouch: [],
				}),
				stderr: '',
				exitCode: 0,
			};
		}
		return { stdout: JSON.stringify({ ok: true }), stderr: '', exitCode: 0 };
	};
}

describe('CP-04-01: Crew IPC Handlers, Preload & Encore Lifecycle', () => {
	let tmpDir: string;
	let workspaceDir: string;
	let cleanupHandlers: (() => void) | null = null;

	beforeEach(() => {
		ipcHandlers.clear();
		ipcRendererListeners.clear();
		ipcRendererInvokeMock.mockClear();
		ipcRemoveHandlerMock.mockClear();
		loggerErrorMock.mockClear();

		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ipc-test-'));
		workspaceDir = path.join(tmpDir, 'workspace-alpha');
		const flashmobDir = path.join(workspaceDir, '.crew', 'flashmob', 'demo-task');
		fs.mkdirSync(flashmobDir, { recursive: true });
		fs.writeFileSync(
			path.join(flashmobDir, 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=demo-task -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @rainmaker-1 value @hipster-1 verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=rainmaker-1 -->',
				'You own: src/demo.ts',
				'<!-- /post -->',
				'<!-- post 3 from=rainmaker-1 to=coordinator -->',
				'[RAINMAKER-DONE] Delivered demo slice.',
				'<!-- /post -->',
				'<!-- post 4 from=hipster-1 to=coordinator -->',
				'[HIPSTER-VERIFIED] APPROVED',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n')
		);
	});

	afterEach(() => {
		cleanupHandlers?.();
		cleanupHandlers = null;
		resetCrewServiceForTests();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	function createFixture(crewEnabled: boolean) {
		const store = makeSettingsStore(crewEnabled);
		const safeSend = vi.fn((channel: string, ...args: unknown[]) => {
			for (const listener of ipcRendererListeners.get(channel) ?? []) {
				listener({}, ...args);
			}
		});
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath: path.join(tmpDir, 'crew-cache.sqlite'),
			homeDir: path.join(tmpDir, 'home'),
			configDirOverride: path.join(tmpDir, 'crew-config'),
			reposDirOverride: path.join(tmpDir, 'crew-repos'),
			getActiveWorkspaces: () => [{ workspaceId: 'ws-alpha', workspaceRoot: workspaceDir }],
			getDetectedProviders: () => ['claude'],
			setupCommandRunner: makeStubCommandRunner(),
			watchLedgerWal: false,
			throttleMs: 250,
		});
		setCrewService(service);
		cleanupHandlers = registerCrewHandlers({
			settingsStore: store,
			safeSend,
			getRegisteredWorkspaces: () => [{ root: workspaceDir }],
		});
		return { store, safeSend, service };
	}

	it('gates EVERY crew:* channel OUTSIDE withIpcErrorLogging with sentinel CrewDisabled', async () => {
		createFixture(false);
		const allChannels = Object.values(CREW_IPC_CHANNELS);
		expect(allChannels.length).toBeGreaterThanOrEqual(23);

		for (const channel of allChannels) {
			const handler = ipcHandlers.get(channel);
			expect(handler, `handler missing for ${channel}`).toBeDefined();
			await expect(handler!({}, {})).rejects.toThrow('CrewDisabled');
		}

		// Sentinel must never be logged as an unexpected IPC error
		expect(loggerErrorMock).not.toHaveBeenCalled();
	});

	it('round-trips every crew:* channel cleanly through window.maestro.crew preload API', async () => {
		const { service } = createFixture(true);
		const api = createCrewApi();

		const status = await api.getStatus();
		expect(status.enabled).toBe(true);

		const roster = await api.getRoster();
		expect(roster.length).toBeGreaterThan(0);

		const dossier = await api.getDossier({ personaId: 'rainmaker' });
		expect(dossier.profile.id).toBe('rainmaker');

		const dossierExport = await api.exportDossier({
			personaId: 'rainmaker',
			format: 'md',
			sanitized: true,
		});
		expect(dossierExport.sanitized).toBe(true);
		expect(dossierExport.content).toContain('Crew Dossier');

		const highlights = await api.getHighlights({ personaId: 'rainmaker' });
		expect(highlights.day).toBeDefined();
		expect(highlights.year).toBeDefined();

		const refreshedHighlight = await api.refreshHighlight({
			personaId: 'rainmaker',
			horizon: 'week',
		});
		expect(refreshedHighlight.horizon).toBe('week');

		const tasks = await api.listTasks();
		expect(tasks.length).toBe(1);
		const taskId = tasks[0].taskId;

		const graph = await api.getTaskGraph({ taskId });
		expect(graph?.taskId).toBe(taskId);

		const diagramSvg = await api.exportDiagram({
			taskId,
			view: 'sequence',
			format: 'svg',
			sanitized: true,
		});
		expect(diagramSvg.content).toContain('<svg');

		const hired = await api.applyRosterAction({ action: 'hire', personaId: 'rainmaker' });
		expect(hired.hired).toBe(true);

		const banter = await api.triggerBanter({ kind: 'poke', personaId: 'rainmaker' });
		expect(banter.personaId).toBe('rainmaker');

		const banterHistory = await api.getBanterHistory({ personaId: 'rainmaker', limit: 5 });
		expect(banterHistory.length).toBeGreaterThanOrEqual(1);

		const settings = await api.getSettings();
		expect(settings.defaultBanterLevel).toBeDefined();

		const updatedSettings = await api.updateSettings({ defaultBanterLevel: 'unhinged-lite' });
		expect(updatedSettings.defaultBanterLevel).toBe('unhinged-lite');

		const fmConfigInitial = await api.getFlashMobConfig();
		expect(fmConfigInitial.turnCap.default_quit).toBe(true);
		expect(fmConfigInitial.autoUpdate.intervalHours).toBe(8);
		expect(fmConfigInitial.userStyle.enabled).toBe(false);

		const fmConfigUpdated = await api.updateFlashMobConfig({
			turnCap: { maxCapTurns: 250, promptTimeoutSeconds: 45 },
			autoUpdate: { intervalHours: 12 },
			userStyle: { enabled: true, maxDirectiveBytes: 512 },
		});
		expect(fmConfigUpdated.turnCap.maxCapTurns).toBe(250);
		expect(fmConfigUpdated.turnCap.promptTimeoutSeconds).toBe(45);
		expect(fmConfigUpdated.autoUpdate.intervalHours).toBe(12);
		expect(fmConfigUpdated.userStyle.enabled).toBe(true);
		expect(fmConfigUpdated.userStyle.maxDirectiveBytes).toBe(512);

		const drill = await api.runChaosDrill();
		expect(drill.passed).toBe(true);
		expect(drill.checks.length).toBeGreaterThan(0);

		const refreshed = await api.refresh();
		expect(refreshed.enabled).toBe(true);

		const visPaused = await api.setVisibility({ paused: true });
		expect(visPaused).toEqual({ paused: true });
		expect(service.isVisibilityPaused()).toBe(true);

		const visResumed = await api.setVisibility({ paused: false });
		expect(visResumed).toEqual({ paused: false });
		expect(service.isVisibilityPaused()).toBe(false);

		const setupStatus = await api.getSetupStatus();
		expect(typeof setupStatus.ready).toBe('boolean');

		const setupPreview = await api.previewSetupInstall({ preset: 'founding-5', dryRun: true });
		expect(setupPreview.dryRun).toBe(true);

		const setupCancel = await api.cancelSetupInstall();
		expect(setupCancel).toEqual({ cancelled: false });

		const setupValidate = await api.validateCrewSetup();
		expect(setupValidate.chaosDrill.passed).toBe(true);

		// Verify setupInstall & setupUpdate channels are wired and reach CrewService
		const installReceipt = await api.installCrew({ preset: 'founding-5', dryRun: true });
		expect(installReceipt.readiness).toBeDefined();

		const updateReceipt = await api.updateCrew({ dryRun: true });
		expect(updateReceipt.readiness).toBeDefined();

		// Invalid preset / antigravityMode rejected at IPC handler layer before service dispatch
		await expect(
			api.previewSetupInstall({ preset: '--injected' as never, antigravityMode: 'skills' })
		).rejects.toThrow(/Invalid Crew setup preset/);
		await expect(
			api.installCrew({ preset: 'all', antigravityMode: 'agents --evil' as never })
		).rejects.toThrow(/Invalid Crew antigravityMode/);
		await expect(api.updateCrew({ antigravityMode: 'invalid-mode' as never })).rejects.toThrow(
			/Invalid Crew antigravityMode/
		);

		// Phase 6 Control Loop & Watchdog IPC parity (CP-07-03)
		const draft = await api.draftSquad({ presetId: 'founding-5', targetMode: 'composer' });
		expect(draft.personas).toHaveLength(5);
		expect(draft.preamble).toContain('[CREW-DRAFT ');

		const pushbacks = await api.listPushbacks();
		expect(Array.isArray(pushbacks)).toBe(true);

		const resolvedPb = await api.resolvePushback({
			pushbackId: 'PB-IPC-1',
			action: 'approve',
			expectedStatus: 'open',
			personaId: 'rainmaker',
		});
		expect(resolvedPb.ok).toBe(true);
		expect(resolvedPb.status).toBe('approved');

		const postureInitial = await api.getPosture({ workspaceId: 'ws-ipc' });
		expect(postureInitial.persistenceTarget).toBe('maestro-cache');

		const postureUpdated = await api.setPosture({
			workspaceId: 'ws-ipc',
			rigor: 'paranoid',
			autonomy: 'strategic',
		});
		expect(postureUpdated.rigor).toBe('paranoid');
		expect(postureUpdated.autonomy).toBe('strategic');

		const meter = await api.getMeter({ workspaceId: 'ws-ipc' });
		expect(Array.isArray(meter.meters)).toBe(true);
		expect(Array.isArray(meter.alerts)).toBe(true);

		const ack = await api.acknowledgeWatchdogAlert({ alertId: 'wd_nonexistent' });
		expect(ack.alertId).toBe('wd_nonexistent');

		// Phase 7 local analytics, diff attribution, containment check, and trophies (CP-08-03)
		const diffAttr = await api.getDiffAttribution({
			files: ['src/demo.ts', 'unowned/other.ts'],
		});
		expect(diffAttr.fileCap).toBe(200);
		expect(diffAttr.files['src/demo.ts']?.provenance).toBe('board_slice');
		expect(diffAttr.files['unowned/other.ts']?.provenance).toBe('unattributed');

		const safeCheck = await api.validateRepoFilePath({
			repoRoot: workspaceDir,
			relPath: '../escape.txt',
		});
		expect(safeCheck).toMatchObject({ ok: false, reason: 'traversal' });

		// Unregistered repoRoot fails closed with outside_root (no arbitrary host-path oracle)
		const unregisteredCheck = await api.validateRepoFilePath({
			repoRoot: tmpDir,
			relPath: 'workspace-alpha/.crew/flashmob/demo-task/board.md',
		});
		expect(unregisteredCheck).toMatchObject({ ok: false, reason: 'outside_root' });

		const quadrant = await api.getEfficiencyQuadrant({ horizon: '1m' });
		expect(quadrant.scope.horizon).toBe('1m');
		expect(Array.isArray(quadrant.points)).toBe(true);
		expect(Array.isArray(quadrant.lowSampleBench)).toBe(true);

		const chemistry = await api.getChemistryMatrix({ horizon: '1m' });
		expect(chemistry.maxPersonasCap).toBe(32);
		expect(chemistry.maxCellsCap).toBe(496);
		expect(Array.isArray(chemistry.cells)).toBe(true);

		const trophies = await api.getTrophyCase({ personaId: 'edgelord' });
		expect(trophies.personaId).toBe('edgelord');
		// No Crew ledger snapshot is connected, so only the trophies the cached
		// FlashMob runs can prove are offered.
		expect(trophies.totalCount).toBe(2);
		expect(trophies.trophies.map((t) => t.trophyId)).toEqual([
			'clean_sweep_streak',
			'personal_best_yield',
		]);

		// Model Efficacy & desktop-only harness profile mutations (ME-02-01)
		const modelReport = await api.getModelEfficacy({
			horizon: 'all',
			lens: 'domain',
			workspaceScope: 'all',
		});
		expect(modelReport.horizon).toBe('all');
		expect(modelReport.lens).toBe('domain');
		expect(modelReport.enclaveNotice).toContain('regulated enclaves excluded');

		const profileUpdated = await api.updateModelProfile({
			modelKey: 'claude-opus-4-6',
			patch: { promptWeight: 'lean', preferSingleBelowSlices: 3 },
		});
		expect(profileUpdated.ok).toBe(true);
		expect(profileUpdated.profile?.promptWeight).toBe('lean');

		const reportAfterProfile = await api.getModelEfficacy({ workspaceScope: 'all' });
		expect(reportAfterProfile.userProfiles['claude-opus-4-6']?.promptWeight).toBe('lean');

		const profileReset = await api.resetModelProfile('claude-opus-4-6');
		expect(profileReset.ok).toBe(true);
		expect(profileReset.removed).toBe(true);

		// Phase 8 workflow reuse & sanitized executive exports (CP-09-02)
		const standup = await api.getStandupDigest({ days: 7, sanitized: true });
		expect(standup.narrativeSource).toBe('deterministic');
		expect(standup.narrative.version).toBe(1);
		expect(standup.sanitized).toBe(true);
		expect(standup.redactionStamp.status).toBe('REDACTION VERIFIED');

		const playbookReceipt = await api.exportDagAsPlaybook({
			taskId,
			dryRun: true,
			playbookName: 'IPC Draft Export',
		});
		expect(playbookReceipt.draftOnly).toBe(true);
		expect(playbookReceipt.autoRunBlocked).toBe(true);
		expect(playbookReceipt.untrustedBanner).toContain('UNTRUSTED REPO SOURCE');

		const review = await api.exportExecutiveReview({
			horizon: '1q',
			format: 'md',
			sanitized: true,
		});
		expect(review.horizon).toBe('1q');
		expect(review.format).toBe('md');
		expect(review.sanitized).toBe(true);
		expect(review.renderedContent).toContain('REDACTION VERIFIED');

		const yearbook = await api.exportYearbook({
			horizon: '1q',
			format: 'svg',
		});
		expect(yearbook.horizon).toBe('1q');
		expect(yearbook.format).toBe('svg');
		// Privacy default: Yearbook defaults to sanitized=true
		expect(yearbook.sanitized).toBe(true);
		expect(yearbook.renderedContent).toContain('<svg ');
		expect(yearbook.renderedContent).toContain('REDACTION VERIFIED');
	});

	it('forwards throttled crew:state-changed and crew:setup-progress events and cleans up on unsubscribe', async () => {
		vi.useFakeTimers();
		try {
			const { store, safeSend } = createFixture(true);
			const api = createCrewApi();

			const receivedDeltas: unknown[] = [];
			const unsubState = api.onStateChanged((delta) => receivedDeltas.push(delta));
			const receivedProgress: unknown[] = [];
			const unsubProgress = api.onSetupProgress((ev) => receivedProgress.push(ev));

			await api.applyRosterAction({ action: 'hire', personaId: 'rainmaker' });
			expect(receivedDeltas).toHaveLength(0);

			vi.advanceTimersByTime(260);
			expect(receivedDeltas).toHaveLength(1);
			expect(safeSend).toHaveBeenCalledWith(CREW_IPC_EVENTS.stateChanged, expect.any(Object));

			// Pause via crew:set-visibility: queued deltas stay suppressed until resumed
			await api.setVisibility({ paused: true });
			await api.applyRosterAction({ action: 'bench', personaId: 'rainmaker' });
			vi.advanceTimersByTime(500);
			expect(receivedDeltas).toHaveLength(1);

			// Resume flushes queued delta
			await api.setVisibility({ paused: false });
			expect(receivedDeltas).toHaveLength(2);

			// Flipping Encore flag off suppresses pushes immediately
			store.setCrewEnabled(false);
			safeSend.mockClear();
			unsubState();
			unsubProgress();
			expect(ipcRendererListeners.get(CREW_IPC_EVENTS.stateChanged)?.size ?? 0).toBe(0);
			expect(ipcRendererListeners.get(CREW_IPC_EVENTS.setupProgress)?.size ?? 0).toBe(0);
			expect(receivedProgress).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('starts on boot via encoreLifecycle.startIfEnabled when enabled and tears down synchronously on disable', async () => {
		const { store, service } = createFixture(true);
		const lifecycle = createEncoreFeatureLifecycle();
		lifecycle.attach(
			{
				crew: createCrewSupervisorHooks(() => service),
			},
			{ crew: true }
		);

		// Boot start with crew enabled
		expect(service.isStarted()).toBe(false);
		lifecycle.startIfEnabled('crew', { crew: true });
		await vi.waitFor(() => {
			expect(service.isStarted()).toBe(true);
		});

		// Live toggle OFF tears down every watcher, timer, tap, and DB handle synchronously
		store.setCrewEnabled(false);
		lifecycle.apply({ crew: false });

		expect(service.isStarted()).toBe(false);
		expect(service.getOpenHandleCounts()).toEqual({
			watchers: 0,
			ledgerOpen: false,
			cacheOpen: false,
			tapAttached: false,
			deltaTimerActive: false,
			installInFlight: false,
		});
	});

	it('does NOT start on boot when encoreFeatures.crew is off', () => {
		const { service } = createFixture(false);
		const lifecycle = createEncoreFeatureLifecycle();
		lifecycle.attach(
			{
				crew: createCrewSupervisorHooks(() => service),
			},
			{ crew: false }
		);

		lifecycle.startIfEnabled('crew', { crew: false });
		expect(service.isStarted()).toBe(false);
		expect(service.getOpenHandleCounts()).toEqual({
			watchers: 0,
			ledgerOpen: false,
			cacheOpen: false,
			tapAttached: false,
			deltaTimerActive: false,
			installInFlight: false,
		});
	});

	it('marks setup/visibility channels desktop-only, registers idempotently, survives service replacement/reload, and deduplicates IPC channel maps', async () => {
		vi.useFakeTimers();
		try {
			const store = makeSettingsStore(true);
			const safeSend = vi.fn();

			// 1. Register handlers BEFORE CrewService is initialized (not one-shot)
			setCrewService(null);
			cleanupHandlers = registerCrewHandlers({ settingsStore: store, safeSend });

			// Desktop-only marks on setup + visibility + probe + chaosDrill + federation channels
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.setVisibility)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.setupPreview)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.setupInstall)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.setupUpdate)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.setupCancel)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.probeLocalInference)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.chaosDrill)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.federationPeers)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.federationSnapshot)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.modelProfileUpdate)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.modelProfileReset)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.modelEfficacy)).toBe(false);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.flashmobConfigSet)).toBe(true);
			expect(isDesktopOnlyChannel(CREW_IPC_CHANNELS.flashmobConfigGet)).toBe(false);

			// Re-registering removes prior handlers cleanly (idempotent)
			const removeCountBefore = ipcRemoveHandlerMock.mock.calls.length;
			cleanupHandlers = registerCrewHandlers({ settingsStore: store, safeSend });
			expect(ipcRemoveHandlerMock.mock.calls.length).toBeGreaterThan(removeCountBefore);
			// Allow async dynamic ESM subscription to attach under Vitest
			await Promise.resolve();
			await Promise.resolve();

			// 2. Late CrewService initialization automatically attaches event forwarding
			const serviceA = new CrewService({
				settingsStore: store,
				cacheDbPath: path.join(tmpDir, 'crew-cache-a.sqlite'),
				homeDir: path.join(tmpDir, 'home'),
				configDirOverride: path.join(tmpDir, 'crew-config'),
				watchLedgerWal: false,
				throttleMs: 250,
			});
			setCrewService(serviceA);
			serviceA.hire('edgelord');
			vi.advanceTimersByTime(260);
			expect(safeSend).toHaveBeenCalledTimes(1);

			// 3. Replacing CrewService (e.g. reload/re-init) forwards events from the new service once
			safeSend.mockClear();
			const serviceB = new CrewService({
				settingsStore: store,
				cacheDbPath: path.join(tmpDir, 'crew-cache-b.sqlite'),
				homeDir: path.join(tmpDir, 'home'),
				configDirOverride: path.join(tmpDir, 'crew-config'),
				watchLedgerWal: false,
				throttleMs: 250,
			});
			setCrewService(serviceB);
			serviceA.stopAll();
			serviceB.hire('neckbeard');
			vi.advanceTimersByTime(260);
			expect(safeSend).toHaveBeenCalledTimes(1);

			// 4. Deduplicated IPC channel registry & WS action list
			const allChannelValues = Object.values(CREW_IPC_CHANNELS);
			expect(new Set(allChannelValues).size).toBe(allChannelValues.length);
			expect(new Set(CREW_WS_ACTIONS).size).toBe(CREW_WS_ACTIONS.length);
			const controlKeys = new Set(Object.keys(CREW_CONTROL_IPC_CHANNELS));
			for (const analyticsKey of Object.keys(CREW_ANALYTICS_IPC_CHANNELS)) {
				expect(controlKeys.has(analyticsKey)).toBe(false);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it('Greptile P1 #4: ref-counts crew:set-visibility per window sender and pauses only when zero windows remain visible', async () => {
		const store = makeSettingsStore(true);
		const safeSend = vi.fn();
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath: path.join(tmpDir, 'crew-cache-vis.sqlite'),
			homeDir: path.join(tmpDir, 'home'),
			configDirOverride: path.join(tmpDir, 'crew-config'),
			watchLedgerWal: false,
		});
		setCrewService(service);
		cleanupHandlers = registerCrewHandlers({ settingsStore: store, safeSend });

		const handler = ipcHandlers.get(CREW_IPC_CHANNELS.setVisibility);
		expect(handler).toBeDefined();

		const makeSender = (id: number) => {
			const listeners = new Map<string, Set<() => void>>();
			return {
				id,
				once(event: string, fn: () => void) {
					const set = listeners.get(event) ?? new Set();
					set.add(fn);
					listeners.set(event, set);
				},
				removeListener(event: string, fn: () => void) {
					listeners.get(event)?.delete(fn);
				},
				emit(event: string) {
					const fns = Array.from(listeners.get(event) ?? []);
					listeners.delete(event);
					for (const fn of fns) fn();
				},
			};
		};

		const win1 = makeSender(101);
		const win2 = makeSender(202);

		// Window 1 opens Crew HQ -> active
		const r1 = await handler!({ sender: win1 }, { paused: false });
		expect(r1).toEqual({ paused: false });
		expect(service.isVisibilityPaused()).toBe(false);

		// Window 2 opens with CrewModal closed -> sends paused: true, MUST NOT freeze Window 1
		const r2 = await handler!({ sender: win2 }, { paused: true });
		expect(r2).toEqual({ paused: false });
		expect(service.isVisibilityPaused()).toBe(false);

		// Window 1 closes (emits destroyed) -> zero visible windows remain -> pauses shared service
		win1.emit('destroyed');
		expect(service.isVisibilityPaused()).toBe(true);

		// Window 2 shows Crew HQ -> resumes, then hides -> pauses
		const r3 = await handler!({ sender: win2 }, { paused: false });
		expect(r3).toEqual({ paused: false });
		expect(service.isVisibilityPaused()).toBe(false);

		const r4 = await handler!({ sender: win2 }, { paused: true });
		expect(r4).toEqual({ paused: true });
		expect(service.isVisibilityPaused()).toBe(true);
	});

	it('routes crew:validate-repo-file-path to resolveRepoFilePathRemote when sshRemoteId is supplied', async () => {
		const store = makeSettingsStore(true);
		const safeSend = vi.fn();
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath: path.join(tmpDir, 'crew-cache-ssh.sqlite'),
			homeDir: path.join(tmpDir, 'home'),
			configDirOverride: path.join(tmpDir, 'crew-config'),
			watchLedgerWal: false,
		});
		setCrewService(service);

		const remoteSpy = vi.fn(async () => ({
			ok: true,
			relPath: 'src/app.ts',
			resolvedPath: '/srv/repo/src/app.ts',
		}));
		const sshRemote = {
			id: 'ssh-prod-1',
			name: 'Prod Box',
			host: 'prod.example.invalid',
			port: 22,
			username: 'dev',
			privateKeyPath: '~/.ssh/id_ed25519',
			enabled: true,
		};

		cleanupHandlers = registerCrewHandlers({
			settingsStore: store,
			safeSend,
			getSshRemoteById: (id) => (id === 'ssh-prod-1' ? sshRemote : undefined),
			resolveRepoFilePathRemote: remoteSpy,
			getRegisteredWorkspaces: () => [{ root: '/srv/repo', sshRemoteId: 'ssh-prod-1' }],
		});

		const handler = ipcHandlers.get(CREW_IPC_CHANNELS.validateRepoFilePath);
		expect(handler).toBeDefined();

		const okRes = await handler!(
			{},
			{ repoRoot: '/srv/repo', relPath: 'src/app.ts', sshRemoteId: 'ssh-prod-1' }
		);
		expect(okRes).toEqual({
			ok: true,
			relPath: 'src/app.ts',
			resolvedPath: '/srv/repo/src/app.ts',
		});
		expect(remoteSpy).toHaveBeenCalledWith('/srv/repo', 'src/app.ts', sshRemote);

		// Unregistered SSH repoRoot fails closed without invoking SSH
		remoteSpy.mockClear();
		const unregisteredRemoteRes = await handler!(
			{},
			{ repoRoot: '/etc', relPath: 'passwd', sshRemoteId: 'ssh-prod-1' }
		);
		expect(unregisteredRemoteRes).toMatchObject({ ok: false, reason: 'outside_root' });
		expect(remoteSpy).not.toHaveBeenCalled();

		// Unknown SSH remote fails closed without calling local FS
		const missingRemoteRes = await handler!(
			{},
			{ repoRoot: '/srv/repo', relPath: 'src/app.ts', sshRemoteId: 'ssh-missing' }
		);
		expect(missingRemoteRes).toMatchObject({ ok: false, reason: 'outside_root' });
	});

	it('I7 & SSRF guard: derives audit actor from trusted IPC/bridge origin and blocks remote web localInference.endpoint mutations', async () => {
		const store = makeSettingsStore(true);
		const safeSend = vi.fn();
		const resolvePushbackSpy = vi.fn(async () => ({ ok: true, status: 'approved' }));
		const setPostureSpy = vi.fn(async () => ({
			workspaceId: 'ws',
			rigor: 'full',
			autonomy: 'critical-only',
		}));
		const setPackSpy = vi.fn(() => ({ packId: 'p1', optedIn: true }));
		const updateSettingsSpy = vi.fn(() => ({ defaultBanterLevel: 'playful' }));
		const mockSvc = {
			resolvePushback: resolvePushbackSpy,
			setPosture: setPostureSpy,
			setPersonaPackOptIn: setPackSpy,
			updateSettings: updateSettingsSpy,
			onChange: () => () => {},
			onSetupProgress: () => () => {},
		};
		cleanupHandlers = registerCrewHandlers({
			settingsStore: store,
			safeSend,
			getService: () => mockSvc as unknown as CrewService,
		});

		const desktopEvent = { sender: { id: 1 } };
		const webBridgeEvent = { type: 'bridge', cli: false, clientId: 'web-1' };
		const cliBridgeEvent = { type: 'bridge', cli: true, clientId: 'cli-1' };

		// pushbackResolve actor attribution
		const pbHandler = ipcHandlers.get(CREW_IPC_CHANNELS.pushbackResolve)!;
		await pbHandler(desktopEvent, { pushbackId: 'PB-1', action: 'approve' });
		await pbHandler(webBridgeEvent, { pushbackId: 'PB-1', action: 'approve' });
		await pbHandler(cliBridgeEvent, { pushbackId: 'PB-1', action: 'approve' });
		expect(resolvePushbackSpy).toHaveBeenNthCalledWith(1, expect.anything(), 'human-desktop');
		expect(resolvePushbackSpy).toHaveBeenNthCalledWith(2, expect.anything(), 'human-web');
		expect(resolvePushbackSpy).toHaveBeenNthCalledWith(3, expect.anything(), 'human-cli');

		// postureSet actor attribution
		const postureHandler = ipcHandlers.get(CREW_IPC_CHANNELS.postureSet)!;
		await postureHandler(desktopEvent, { rigor: 'paranoid' });
		await postureHandler(webBridgeEvent, { rigor: 'paranoid' });
		await postureHandler(cliBridgeEvent, { rigor: 'paranoid' });
		expect(setPostureSpy).toHaveBeenNthCalledWith(1, expect.anything(), 'human-desktop');
		expect(setPostureSpy).toHaveBeenNthCalledWith(2, expect.anything(), 'human-web');
		expect(setPostureSpy).toHaveBeenNthCalledWith(3, expect.anything(), 'human-cli');

		// packOptIn / packOptOut actor attribution
		const optInHandler = ipcHandlers.get(CREW_IPC_CHANNELS.packOptIn)!;
		const optOutHandler = ipcHandlers.get(CREW_IPC_CHANNELS.packOptOut)!;
		await optInHandler(webBridgeEvent, { packId: 'p1' });
		await optOutHandler(cliBridgeEvent, { packId: 'p1' });
		expect(setPackSpy).toHaveBeenNthCalledWith(1, { packId: 'p1' }, true, 'human-web');
		expect(setPackSpy).toHaveBeenNthCalledWith(2, { packId: 'p1' }, false, 'human-cli');

		// settingsSet blocks remote web localInference.endpoint mutation (loopback SSRF guard)
		const settingsHandler = ipcHandlers.get(CREW_IPC_CHANNELS.settingsSet)!;
		await expect(
			settingsHandler(webBridgeEvent, {
				localInference: { endpoint: 'http://127.0.0.1:9999' },
			})
		).rejects.toThrow(/localInference\.endpoint/);
		expect(updateSettingsSpy).not.toHaveBeenCalled();

		// Safe remote web settings patch still passes with caller: 'web'
		await settingsHandler(webBridgeEvent, { defaultBanterLevel: 'muted' });
		expect(updateSettingsSpy).toHaveBeenLastCalledWith(
			{ defaultBanterLevel: 'muted' },
			{ caller: 'web' }
		);

		// Desktop IPC still allowed to update localInference.endpoint with caller: 'desktop'
		await settingsHandler(desktopEvent, {
			localInference: { endpoint: 'http://127.0.0.1:11434' },
		});
		expect(updateSettingsSpy).toHaveBeenLastCalledWith(
			{ localInference: { endpoint: 'http://127.0.0.1:11434' } },
			{ caller: 'desktop' }
		);
	});
});
