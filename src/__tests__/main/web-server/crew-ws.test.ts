/**
 * Phase 3-B Tests: WebSocket Bridge (`crew_command` -> `crew_result` via
 * `WebSocketMessageHandler.ts`) and `bridgeDenyList.ts` policy for Crew.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CREW_IPC_CHANNELS, CREW_IPC_EVENTS, CREW_WS_ACTIONS } from '../../../shared/crew/ipc';
import { MAX_IPC_PAYLOAD_BYTES } from '../../../shared/crew/constants';
import {
	CREW_FEDERATION_MAX_FRAME_BYTES,
	CREW_MIRROR_REQUEST_TYPE,
	CREW_MIRROR_RESULT_TYPE,
} from '../../../shared/crew/types';
import { setMaestroLibCrewMirrorProvider } from '../../../shared/maestro-lib/host';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../main/plugins/plugin-manager-singleton', () => ({
	getPluginManager: () => null,
	getActivePluginManager: () => null,
	isPluginsFeatureEnabled: () => false,
}));

let crewEnabled = true;

vi.mock('../../../main/stores', () => ({
	getSettingsStore: () => ({
		get: (key: string) => (key === 'encoreFeatures' ? { crew: crewEnabled } : undefined),
	}),
}));

const runClients = new WeakSet<object>();

vi.mock('../../../main/agent-run/caller-identity', () => ({
	hostCallerRuns: {
		isRunClient: (client: object) => runClients.has(client),
		resolve: () => null,
	},
}));

const mockCrewService = {
	getStatus: vi.fn(async () => ({ enabled: true, activeTaskCount: 1 })),
	getRoster: vi.fn(() => [{ id: 'rainmaker', hired: true }]),
	getDossier: vi.fn(async (req: { personaId: string }) => ({ profile: { id: req.personaId } })),
	exportDossier: vi.fn(async () => ({ format: 'md', content: '# Dossier' })),
	getHighlights: vi.fn(async () => ({ day: { horizon: 'day' } })),
	refreshHighlight: vi.fn(async () => ({ horizon: 'week' })),
	listTasks: vi.fn(() => [{ taskId: 'ws:demo' }]),
	getTaskGraph: vi.fn(() => ({ taskId: 'ws:demo', nodes: [] })),
	exportDiagram: vi.fn(() => ({ format: 'svg', content: '<svg></svg>' })),
	applyRosterAction: vi.fn(() => ({ id: 'rainmaker', hired: true })),
	triggerBanter: vi.fn(async () => ({ banterId: 'b1', reply: 'Ship it.' })),
	getBanterHistory: vi.fn(() => []),
	getSettings: vi.fn(() => ({ defaultBanterLevel: 'playful' })),
	updateSettings: vi.fn((patch: Record<string, unknown>) => ({ ...patch })),
	getFlashMobConfig: vi.fn(() => ({
		configDir: '/tmp/crew-config',
		turnCap: {
			schemaVersion: 1,
			default_quit: true,
			promptTimeoutSeconds: 60,
			raiseStepTurns: 30,
			maxCapTurns: 500,
		},
		autoUpdate: {
			schemaVersion: 1,
			enabled: true,
			updatePersonas: true,
			intervalHours: 8,
			installedVersion: null,
			latestVersion: null,
			lastCheckedAt: null,
			lastCheckStatus: null,
		},
		userStyle: {
			schemaVersion: 1,
			enabled: false,
			scope: { thinking: 'all', voice: 'comms' },
			maxDirectiveBytes: 480,
			thinkingStyle: { depth: 'balanced', skepticism: 'medium', heuristics: [] },
			writingVoice: {
				tone: '',
				useContractions: true,
				useBullets: true,
				useEmoji: false,
				useExclamation: false,
				avoid: [],
			},
		},
		enclaveBlockedAutoUpdate: false,
		warnings: [],
	})),
	updateFlashMobConfig: vi.fn((patch: Record<string, unknown>) => ({
		configDir: '/tmp/crew-config',
		patch,
		enclaveBlockedAutoUpdate: false,
		warnings: [],
	})),
	runChaosDrill: vi.fn(async () => ({ passed: true, checks: [] })),
	refresh: vi.fn(async () => ({ enabled: true })),
	getSetupStatus: vi.fn(async () => ({ ready: true, missingComponents: [] })),
	previewSetupInstall: vi.fn(async () => ({ dryRun: true, filesToTouch: [] })),
	installCrew: vi.fn(async () => ({ ok: true })),
	updateCrew: vi.fn(async () => ({ ok: true })),
	validateCrewSetup: vi.fn(async () => ({ ok: true })),
	cancelSetupInstall: vi.fn(() => ({ cancelled: true })),
	draftSquad: vi.fn(() => ({
		presetId: 'founding-5',
		personas: ['rainmaker'],
		preamble: '[CREW-DRAFT]',
	})),
	listPushbacks: vi.fn(() => []),
	resolvePushback: vi.fn(async () => ({
		ok: true,
		status: 'approved',
		persistedTo: 'maestro_local_journal',
	})),
	getPosture: vi.fn(() => ({ workspaceId: 'default', rigor: 'full', autonomy: 'critical-only' })),
	setPosture: vi.fn(async () => ({
		workspaceId: 'default',
		rigor: 'paranoid',
		autonomy: 'strategic',
	})),
	getMeter: vi.fn(() => ({ meters: [], alerts: [], updatedAtMs: 123 })),
	acknowledgeWatchdogAlert: vi.fn(() => ({ acknowledged: true, alertId: 'wd_1' })),
	getDiffAttribution: vi.fn(async () => ({
		workspaceHash: 'ws-1',
		workspaceLabel: 'demo',
		ref: null,
		headSha: null,
		generatedAtMs: 123,
		sanitized: false,
		fileCap: 200,
		totalFilesInspected: 0,
		truncatedCount: 0,
		files: {},
	})),
	validateRepoFilePath: vi.fn(() => ({
		ok: true,
		relPath: 'src/a.ts',
		resolvedPath: '/repo/src/a.ts',
	})),
	getEfficiencyQuadrant: vi.fn(() => ({
		xAxisMode: 'vv_per_dollar',
		points: [],
		lowSampleBench: [],
		maxPointsCap: 200,
	})),
	getChemistryMatrix: vi.fn(() => ({
		writers: [],
		verifiers: [],
		cells: [],
		maxPersonasCap: 32,
		maxCellsCap: 496,
		uiDefaultCap: 16,
	})),
	getTrophyCase: vi.fn((req: { personaId: string }) => ({
		personaId: req.personaId,
		trophies: [],
		unlockedCount: 0,
		totalCount: 5,
	})),
	getModelEfficacyReport: vi.fn(() => ({
		generatedAtMs: 123,
		horizon: 'all',
		lens: 'domain',
		groupVersions: true,
		workspaceScope: 'current',
		enclaveNotice: null,
		dataSource: 'empty',
		totalRuns: 0,
		modelsTracked: 0,
		byModel: [],
		cells: {},
		userProfiles: {},
		recommendations: [],
		warnings: [],
	})),
	updateModelProfile: vi.fn((req: { modelKey?: string }) => ({
		ok: true,
		action: 'update',
		modelKey: req?.modelKey ?? 'claude-opus-4-6',
		profile: { promptWeight: 'lean' },
		previousProfile: null,
		updatedAt: '2026-12-10T00:00:00.000Z',
	})),
	resetModelProfile: vi.fn(
		(req: string | { modelKey: string; expectedUpdatedAt?: string | null }) => ({
			ok: true,
			action: 'reset',
			modelKey: typeof req === 'string' ? req : req.modelKey,
			profile: null,
			previousProfile: null,
			removed: true,
			updatedAt: '2026-12-10T00:00:00.000Z',
		})
	),
	getStandupDigest: vi.fn(async () => ({
		days: 7,
		narrativeSource: 'deterministic',
		narrative: { version: 1, sections: [] },
		markdown: '## Crew Shift Handoff',
	})),
	exportDagAsPlaybook: vi.fn(() => ({
		ok: true,
		draftOnly: true,
		autoRunBlocked: true,
		writtenFiles: [],
	})),
	exportExecutiveReview: vi.fn(() => ({
		horizon: '1q',
		format: 'md',
		renderedContent: '# Review',
	})),
	exportYearbook: vi.fn(() => ({
		horizon: '1q',
		format: 'svg',
		sanitized: true,
		renderedContent: '<svg></svg>',
	})),
	listPersonaPacks: vi.fn(() => []),
	setPersonaPackOptIn: vi.fn((req: { packId?: string }, optedIn: boolean) => ({
		packId: req?.packId ?? 'com.community/pack',
		optedIn,
		active: optedIn,
		provenanceBadge: 'Community / Unverified',
	})),
	listFederationPeers: vi.fn(() => []),
	getFederationPeerSnapshot: vi.fn(async (req: { peerId?: string }) => ({
		peerId: req?.peerId ?? 'peer-1',
		hostLabel: 'studio-mac',
		connectionState: 'connected',
		stale: false,
		offline: false,
		readOnly: true,
		latencyMs: 12,
		syncedAtMs: 1_700_000_000_000,
		tasks: [],
		roster: [],
		alerts: [],
		graphsByTaskId: {},
		quarantinedEnclaveCount: 0,
	})),
};

let serviceAvailable = true;
vi.mock('../../../main/crew/crew-service', () => ({
	getCrewService: () => (serviceAvailable ? mockCrewService : null),
	onCrewServiceChanged: () => () => {},
}));

import {
	WebSocketMessageHandler,
	type WebClient,
} from '../../../main/web-server/handlers/messageHandlers';
import {
	isRemoteEventAllowed,
	isRemoteMethodAllowed,
} from '../../../main/web-server/handlers/bridgeDenyList';
import { handleBridgeInvoke } from '../../../main/web-server/handlers/bridgeHandlers';

function createMockClient(cli = false): WebClient {
	return {
		socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebClient['socket'],
		id: cli ? 'cli-1' : 'web-1',
		connectedAt: 0,
		...(cli ? { cli: true } : {}),
	};
}

function lastReply(client: WebClient): Record<string, unknown> {
	const calls = (client.socket.send as ReturnType<typeof vi.fn>).mock.calls;
	return JSON.parse(calls[calls.length - 1][0] as string) as Record<string, unknown>;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('CP-04-02: Crew WebSocket Bridge & bridgeDenyList', () => {
	let handler: WebSocketMessageHandler;

	beforeEach(() => {
		vi.clearAllMocks();
		crewEnabled = true;
		serviceAvailable = true;
		handler = new WebSocketMessageHandler();
	});

	it('dispatches all allowlisted WS crew_command actions (including chaosDrill) to CrewService for CLI clients', async () => {
		const cliClient = createMockClient(true);

		for (const action of CREW_WS_ACTIONS) {
			handler.handleMessage(cliClient, {
				type: 'crew_command',
				requestId: `req-${action}`,
				action,
				params: { personaId: 'rainmaker', taskId: 'ws:demo', horizon: 'week', format: 'svg' },
			});
			await flush();

			const reply = lastReply(cliClient);
			expect(reply.type, `action ${action}`).toBe('crew_result');
			expect(reply.requestId, `action ${action}`).toBe(`req-${action}`);
			expect(reply.success, `action ${action} failed: ${String(reply.error)}`).toBe(true);
			expect(reply.data).toBeDefined();
		}

		// `maestro-cli crew chaos-drill` runs the same CrewService self-test the Settings button runs.
		expect(mockCrewService.runChaosDrill).toHaveBeenCalledTimes(1);
		expect(mockCrewService.getStatus).toHaveBeenCalledTimes(1);
		expect(mockCrewService.installCrew).toHaveBeenCalledWith(
			expect.objectContaining({ preset: 'all', antigravityMode: 'skills' })
		);
		expect(mockCrewService.validateCrewSetup).toHaveBeenCalledTimes(1);
		expect(mockCrewService.cancelSetupInstall).toHaveBeenCalledTimes(1);
	});

	it('rejects unknown actions with InvalidAction without invoking CrewService', async () => {
		const client = createMockClient(true);
		handler.handleMessage(client, {
			type: 'crew_command',
			requestId: 'req-bad',
			action: 'execShell',
			params: {},
		});
		await flush();

		expect(lastReply(client)).toMatchObject({
			type: 'crew_result',
			requestId: 'req-bad',
			success: false,
			error: 'Unknown Crew action: execShell',
			code: 'InvalidAction',
		});
		expect(mockCrewService.getStatus).not.toHaveBeenCalled();
	});

	it('refuses crew_command when encoreFeatures.crew is disabled', async () => {
		crewEnabled = false;
		const client = createMockClient(true);

		handler.handleMessage(client, {
			type: 'crew_command',
			requestId: 'req-off',
			action: 'status',
		});
		await flush();

		expect(lastReply(client)).toMatchObject({
			type: 'crew_result',
			requestId: 'req-off',
			success: false,
			error: 'CrewDisabled',
			code: 'CrewDisabled',
		});
		expect(mockCrewService.getStatus).not.toHaveBeenCalled();
	});

	it('restricts host setup actions (including setupPreview) to CLI clients while allowing read-only setupStatus/Validate on web clients', async () => {
		const webClient = createMockClient(false);

		for (const action of [
			'setupPreview',
			'setupInstall',
			'setupUpdate',
			'setupCancel',
			'modelProfileUpdate',
			'modelProfileReset',
			'flashmobConfigSet',
			'chaosDrill',
		] as const) {
			handler.handleMessage(webClient, {
				type: 'crew_command',
				requestId: `web-${action}`,
				action,
			});
			await flush();
			expect(lastReply(webClient)).toMatchObject({
				type: 'crew_result',
				requestId: `web-${action}`,
				success: false,
				code: 'CliOnlyAction',
			});
		}
		expect(mockCrewService.previewSetupInstall).not.toHaveBeenCalled();
		expect(mockCrewService.installCrew).not.toHaveBeenCalled();
		expect(mockCrewService.updateCrew).not.toHaveBeenCalled();
		expect(mockCrewService.cancelSetupInstall).not.toHaveBeenCalled();
		expect(mockCrewService.updateModelProfile).not.toHaveBeenCalled();
		expect(mockCrewService.resetModelProfile).not.toHaveBeenCalled();
		expect(mockCrewService.updateFlashMobConfig).not.toHaveBeenCalled();
		expect(mockCrewService.runChaosDrill).not.toHaveBeenCalled();

		// Read-only setup & modelEfficacy probes are permitted on web clients
		handler.handleMessage(webClient, {
			type: 'crew_command',
			requestId: 'web-setup-status',
			action: 'setupStatus',
		});
		await flush();
		expect(lastReply(webClient)).toMatchObject({
			type: 'crew_result',
			requestId: 'web-setup-status',
			success: true,
		});

		handler.handleMessage(webClient, {
			type: 'crew_command',
			requestId: 'web-model-efficacy',
			action: 'modelEfficacy',
			params: { workspaceScope: 'current', lens: 'domain' },
		});
		await flush();
		expect(lastReply(webClient)).toMatchObject({
			type: 'crew_result',
			requestId: 'web-model-efficacy',
			success: true,
		});
	});

	it('rejects oversized crew_command payloads exceeding 256 KiB', async () => {
		const client = createMockClient(true);
		handler.handleMessage(client, {
			type: 'crew_command',
			requestId: 'req-huge',
			action: 'status',
			params: { blob: 'x'.repeat(MAX_IPC_PAYLOAD_BYTES + 1024) },
		});
		await flush();

		expect(lastReply(client)).toMatchObject({
			type: 'crew_result',
			requestId: 'req-huge',
			success: false,
			code: 'PayloadTooLarge',
		});
		expect(mockCrewService.getStatus).not.toHaveBeenCalled();
	});

	it('enforces bridgeDenyList allowlist for safe crew:* channels and push events while denying host-only channels', () => {
		const allowedChannels = [
			CREW_IPC_CHANNELS.status,
			CREW_IPC_CHANNELS.roster,
			CREW_IPC_CHANNELS.dossier,
			CREW_IPC_CHANNELS.dossierExport,
			CREW_IPC_CHANNELS.highlights,
			CREW_IPC_CHANNELS.refreshHighlight,
			CREW_IPC_CHANNELS.tasks,
			CREW_IPC_CHANNELS.taskGraph,
			CREW_IPC_CHANNELS.diagramExport,
			CREW_IPC_CHANNELS.rosterAction,
			CREW_IPC_CHANNELS.banter,
			CREW_IPC_CHANNELS.banterHistory,
			CREW_IPC_CHANNELS.settingsGet,
			CREW_IPC_CHANNELS.settingsSet,
			CREW_IPC_CHANNELS.refresh,
			CREW_IPC_CHANNELS.setupStatus,
			CREW_IPC_CHANNELS.setupValidate,
			CREW_IPC_CHANNELS.draftSquad,
			CREW_IPC_CHANNELS.pushbackList,
			CREW_IPC_CHANNELS.pushbackResolve,
			CREW_IPC_CHANNELS.postureGet,
			CREW_IPC_CHANNELS.postureSet,
			CREW_IPC_CHANNELS.meterGet,
			CREW_IPC_CHANNELS.watchdogAck,
			CREW_IPC_CHANNELS.diffAttribution,
			CREW_IPC_CHANNELS.validateRepoFilePath,
			CREW_IPC_CHANNELS.analyticsQuadrant,
			CREW_IPC_CHANNELS.analyticsChemistry,
			CREW_IPC_CHANNELS.trophies,
			CREW_IPC_CHANNELS.modelEfficacy,
			CREW_IPC_CHANNELS.standupDigest,
			CREW_IPC_CHANNELS.exportPlaybook,
			CREW_IPC_CHANNELS.exportReview,
			CREW_IPC_CHANNELS.exportYearbook,
		];
		for (const ch of allowedChannels) {
			expect(isRemoteMethodAllowed(ch), `${ch} should be allowed`).toBe(true);
		}

		// Host-only lifecycle / installer / self-test mutations remain denied on remote web bridge
		const deniedChannels = [
			CREW_IPC_CHANNELS.setVisibility,
			CREW_IPC_CHANNELS.chaosDrill,
			CREW_IPC_CHANNELS.setupPreview,
			CREW_IPC_CHANNELS.setupInstall,
			CREW_IPC_CHANNELS.setupUpdate,
			CREW_IPC_CHANNELS.setupCancel,
			CREW_IPC_CHANNELS.modelProfileUpdate,
			CREW_IPC_CHANNELS.modelProfileReset,
			CREW_IPC_CHANNELS.flashmobConfigSet,
			'crew:internal-exec',
		];
		for (const ch of deniedChannels) {
			expect(isRemoteMethodAllowed(ch), `${ch} must be denied`).toBe(false);
		}

		// Push events are allowlisted
		expect(isRemoteEventAllowed(CREW_IPC_EVENTS.stateChanged)).toBe(true);
		expect(isRemoteEventAllowed(CREW_IPC_EVENTS.setupProgress)).toBe(true);
	});

	it('Floor #6 & Floor #9 (P0): blocks agent-spawned CLI callers with 403 / POLICY_DENIED on pushbackResolve, postureSet, rigorSet, autonomySet, and exportPlaybook (both WS and bridgeHandlers)', async () => {
		const agentClient = createMockClient(true);
		runClients.add(agentClient);

		for (const action of [
			'pushbackResolve',
			'postureSet',
			'rigorSet',
			'autonomySet',
			'exportPlaybook',
			'setupInstall',
			'setupUpdate',
			'setupPreview',
			'settingsSet',
			'rosterAction',
			'modelProfileUpdate',
			'modelProfileReset',
			'flashmobConfigSet',
			'validateRepoFilePath',
			'chaosDrill',
		] as const) {
			handler.handleMessage(agentClient, {
				type: 'crew_command',
				requestId: `agent-${action}`,
				action,
				params: {
					pushbackId: 'PB-1',
					action: 'approve',
					rigor: 'off',
					autonomy: 'autopilot',
					taskId: 'ws:demo',
				},
			});
			await flush();

			expect(lastReply(agentClient)).toMatchObject({
				type: 'crew_result',
				requestId: `agent-${action}`,
				success: false,
				status: 403,
				code: 'POLICY_DENIED',
			});
		}
		expect(mockCrewService.resolvePushback).not.toHaveBeenCalled();
		expect(mockCrewService.setPosture).not.toHaveBeenCalled();
		expect(mockCrewService.exportDagAsPlaybook).not.toHaveBeenCalled();
		expect(mockCrewService.updateModelProfile).not.toHaveBeenCalled();
		expect(mockCrewService.resetModelProfile).not.toHaveBeenCalled();
		expect(mockCrewService.updateFlashMobConfig).not.toHaveBeenCalled();
		expect(mockCrewService.runChaosDrill).not.toHaveBeenCalled();

		// Read-only actions still succeed for agent callers
		handler.handleMessage(agentClient, {
			type: 'crew_command',
			requestId: 'agent-flashmob-config-get',
			action: 'flashmobConfigGet',
		});
		await flush();
		expect(lastReply(agentClient)).toMatchObject({
			type: 'crew_result',
			requestId: 'agent-flashmob-config-get',
			success: true,
		});

		// Read-only actions still succeed for agent callers
		handler.handleMessage(agentClient, {
			type: 'crew_command',
			requestId: 'agent-posture-get',
			action: 'postureGet',
		});
		await flush();
		expect(lastReply(agentClient)).toMatchObject({
			type: 'crew_result',
			requestId: 'agent-posture-get',
			success: true,
		});

		// bridgeHandlers.ts ALSO blocks agent-spawned callers on crew:pushback-resolve, crew:posture-set, and crew:export-playbook
		const bridgeReplies: Array<Record<string, unknown>> = [];
		const sendBridge = (_c: WebClient, payload: Record<string, unknown>) => {
			bridgeReplies.push(payload);
		};
		for (const ch of [
			'crew:pushback-resolve',
			'crew:posture-set',
			'crew:rigor-set',
			'crew:autonomy-set',
			'crew:export-playbook',
			'crew:model-profile-update',
			'crew:model-profile-reset',
			'crew:flashmob-config-set',
			'crew:validate-repo-file-path',
			'crew:chaos-drill',
		]) {
			await handleBridgeInvoke(
				agentClient,
				{ type: 'bridge.invoke', requestId: `b-${ch}`, channel: ch, args: [{}] },
				sendBridge as never
			);
		}
		expect(bridgeReplies).toHaveLength(10);
		for (const rep of bridgeReplies) {
			expect(rep).toMatchObject({
				type: 'bridge.response',
				ok: false,
				status: 403,
				code: 'POLICY_DENIED',
			});
		}
	});

	afterEach(() => {
		setMaestroLibCrewMirrorProvider(() => ({ supported: false }));
	});

	it('routes desktop crew_mirror_request to the registered CrewMirrorProvider with requestId, Crew gate, and 256 KB cap', async () => {
		const providerSpy = vi.fn((opts: { maxTasks?: number; includeRoster?: boolean }) => ({
			supported: true,
			snapshot: {
				schemaVersion: 1,
				enclavePolicy: 'commercial-only',
				maxTasksEcho: opts.maxTasks,
				includeRosterEcho: opts.includeRoster,
				tasks: [],
				roster: [],
				alerts: [],
				graphsByTaskId: {},
				quarantinedEnclaveCount: 0,
			},
		}));
		setMaestroLibCrewMirrorProvider(providerSpy);

		const cliClient = createMockClient(true);
		handler.handleMessage(cliClient, {
			type: CREW_MIRROR_REQUEST_TYPE,
			requestId: 'mirror-req-1',
			maxTasks: 99,
			includeRoster: true,
		});
		await flush();

		const reply = lastReply(cliClient);
		expect(reply.type).toBe(CREW_MIRROR_RESULT_TYPE);
		expect(reply.requestId).toBe('mirror-req-1');
		expect(reply.success).toBe(true);
		expect(reply.supported).toBe(true);
		expect(reply.snapshot).toMatchObject({
			enclavePolicy: 'commercial-only',
			maxTasksEcho: 32,
			includeRosterEcho: true,
		});
		expect(providerSpy).toHaveBeenCalledWith({ maxTasks: 32, includeRoster: true });

		// Crew feature gate disabled must refuse without invoking the provider
		providerSpy.mockClear();
		crewEnabled = false;
		handler.handleMessage(cliClient, {
			type: CREW_MIRROR_REQUEST_TYPE,
			requestId: 'mirror-req-off',
			maxTasks: 8,
		});
		await flush();

		expect(lastReply(cliClient)).toMatchObject({
			type: CREW_MIRROR_RESULT_TYPE,
			requestId: 'mirror-req-off',
			success: false,
			supported: false,
		});
		expect(providerSpy).not.toHaveBeenCalled();

		// Oversized snapshot (> 256 KiB) must be refused cleanly
		crewEnabled = true;
		setMaestroLibCrewMirrorProvider(() => ({
			supported: true,
			snapshot: {
				blob: 'x'.repeat(CREW_FEDERATION_MAX_FRAME_BYTES + 1024),
			},
		}));
		handler.handleMessage(cliClient, {
			type: CREW_MIRROR_REQUEST_TYPE,
			requestId: 'mirror-req-big',
		});
		await flush();

		expect(lastReply(cliClient)).toMatchObject({
			type: CREW_MIRROR_RESULT_TYPE,
			requestId: 'mirror-req-big',
			success: false,
			supported: true,
		});
	});

	it('preserves expectedUpdatedAt on authenticated CLI modelProfileReset requests and keeps unconditional reset when omitted', async () => {
		const cliClient = createMockClient(true);

		// 1. Forward expectedUpdatedAt when provided
		handler.handleMessage(cliClient, {
			type: 'crew_command',
			requestId: 'reset-cas-1',
			action: 'modelProfileReset',
			params: {
				modelKey: 'claude-opus-4-6',
				expectedUpdatedAt: '2026-12-10T00:00:00.000Z',
			},
		});
		await flush();
		expect(lastReply(cliClient)).toMatchObject({
			type: 'crew_result',
			requestId: 'reset-cas-1',
			success: true,
		});
		expect(mockCrewService.resetModelProfile).toHaveBeenLastCalledWith({
			modelKey: 'claude-opus-4-6',
			expectedUpdatedAt: '2026-12-10T00:00:00.000Z',
		});

		// 2. Forward explicit null expectedUpdatedAt (optimistic create/reset check)
		handler.handleMessage(cliClient, {
			type: 'crew_command',
			requestId: 'reset-cas-null',
			action: 'modelProfileReset',
			params: {
				modelKey: 'claude-opus-4-6',
				expectedUpdatedAt: null,
			},
		});
		await flush();
		expect(mockCrewService.resetModelProfile).toHaveBeenLastCalledWith({
			modelKey: 'claude-opus-4-6',
			expectedUpdatedAt: null,
		});

		// 3. Omitting expectedUpdatedAt preserves unconditional reset
		handler.handleMessage(cliClient, {
			type: 'crew_command',
			requestId: 'reset-unconditional',
			action: 'modelProfileReset',
			params: {
				modelKey: 'claude-opus-4-6',
			},
		});
		await flush();
		expect(mockCrewService.resetModelProfile).toHaveBeenLastCalledWith({
			modelKey: 'claude-opus-4-6',
		});
	});

	it('I7 & SSRF guard: attributes WS web vs CLI actors accurately, blocks remote web localInference.endpoint, and refuses unregistered validateRepoFilePath roots', async () => {
		const webClient = createMockClient(false);
		const cliClient = createMockClient(true);

		// 1. Audit actor attribution: web client -> 'human-web', cli client -> 'human-cli'
		handler.handleMessage(webClient, {
			type: 'crew_command',
			requestId: 'web-pb',
			action: 'pushbackResolve',
			params: { pushbackId: 'PB-1', action: 'approve' },
		});
		await flush();
		handler.handleMessage(cliClient, {
			type: 'crew_command',
			requestId: 'cli-pb',
			action: 'pushbackResolve',
			params: { pushbackId: 'PB-2', action: 'approve' },
		});
		await flush();
		expect(mockCrewService.resolvePushback).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ pushbackId: 'PB-1' }),
			'human-web'
		);
		expect(mockCrewService.resolvePushback).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ pushbackId: 'PB-2' }),
			'human-cli'
		);

		handler.handleMessage(webClient, {
			type: 'crew_command',
			requestId: 'web-posture',
			action: 'postureSet',
			params: { rigor: 'paranoid' },
		});
		await flush();
		handler.handleMessage(webClient, {
			type: 'crew_command',
			requestId: 'web-pack-in',
			action: 'packOptIn',
			params: { packId: 'com.community/pack' },
		});
		await flush();
		expect(mockCrewService.setPosture).toHaveBeenLastCalledWith(
			expect.objectContaining({ rigor: 'paranoid' }),
			'human-web'
		);
		expect(mockCrewService.setPersonaPackOptIn).toHaveBeenLastCalledWith(
			expect.objectContaining({ packId: 'com.community/pack' }),
			true,
			'human-web'
		);

		// 2. Remote web settingsSet blocks localInference.endpoint on BOTH WS and bridgeHandlers
		handler.handleMessage(webClient, {
			type: 'crew_command',
			requestId: 'web-ssrf',
			action: 'settingsSet',
			params: { localInference: { endpoint: 'http://127.0.0.1:9999' } },
		});
		await flush();
		expect(lastReply(webClient)).toMatchObject({
			type: 'crew_result',
			requestId: 'web-ssrf',
			success: false,
		});
		expect(String(lastReply(webClient).error)).toContain('localInference.endpoint');
		expect(mockCrewService.updateSettings).not.toHaveBeenCalled();

		const bridgeReplies: Array<Record<string, unknown>> = [];
		await handleBridgeInvoke(
			webClient,
			{
				type: 'bridge.invoke',
				requestId: 'bridge-ssrf',
				channel: CREW_IPC_CHANNELS.settingsSet,
				args: [{ localInference: { endpoint: 'http://127.0.0.1:9999' } }],
			},
			((_c: WebClient, payload: Record<string, unknown>) => bridgeReplies.push(payload)) as never
		);
		expect(bridgeReplies[0]).toMatchObject({
			type: 'bridge.response',
			requestId: 'bridge-ssrf',
			ok: false,
		});

		// 3. Unregistered repoRoot on WS validateRepoFilePath fails closed without touching CrewService
		mockCrewService.validateRepoFilePath.mockClear();
		handler.handleMessage(cliClient, {
			type: 'crew_command',
			requestId: 'cli-oracle',
			action: 'validateRepoFilePath',
			params: { repoRoot: '/etc', relPath: 'passwd' },
		});
		await flush();
		expect(lastReply(cliClient)).toMatchObject({
			type: 'crew_result',
			requestId: 'cli-oracle',
			success: true,
			data: { ok: false, reason: 'outside_root' },
		});
		expect(mockCrewService.validateRepoFilePath).not.toHaveBeenCalled();
	});
});
