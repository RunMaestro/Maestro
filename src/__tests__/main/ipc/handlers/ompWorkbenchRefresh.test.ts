import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Store from 'electron-store';
import type { MaestroSettings, SessionsData } from '../../../../main/stores/types';
import type { NativeSessionBinding } from '../../../../shared/maestro-lib/agents/providerSwap';

const {
	ipcHandlers,
	mockReadOwnedAgentSessionMessages,
	mockResolveAgentAccountDir,
	mockGetSessionDiskSyncState,
	mockBroadcastBridgeEvent,
} = vi.hoisted(() => ({
	ipcHandlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
	mockReadOwnedAgentSessionMessages: vi.fn(),
	mockResolveAgentAccountDir: vi.fn(),
	mockGetSessionDiskSyncState: vi.fn(),
	mockBroadcastBridgeEvent: vi.fn(),
}));

vi.mock('electron', () => ({
	ipcMain: {
		handle: vi.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
			ipcHandlers.set(channel, handler);
		}),
	},
	BrowserWindow: {
		getAllWindows: vi.fn(() => []),
	},
}));

vi.mock('../../../../main/ipc/handlers/agentSessions', () => ({
	readOwnedAgentSessionMessages: mockReadOwnedAgentSessionMessages,
}));

vi.mock('../../../../main/agents/provider-account-dirs', () => ({
	resolveAgentAccountDir: mockResolveAgentAccountDir,
}));

vi.mock('../../../../main/omp-workbench/recentSessionsScanner', () => ({
	getSessionDiskSyncState: mockGetSessionDiskSyncState,
	readOmpLikeSessionTranscript: vi.fn().mockResolvedValue([]),
	resolveOmpSessionJsonlPath: vi.fn().mockResolvedValue(null),
	scanRecentExternalSessions: vi.fn().mockResolvedValue({
		sessions: [],
		sinceHours: 24,
		scannedProviders: [],
		scannedAt: 0,
	}),
}));

vi.mock('../../../../main/web-server/handlers/bridgeHandlers', () => ({
	broadcastBridgeEvent: mockBroadcastBridgeEvent,
}));

vi.mock('../../../../main/storage/omp-session-storage', () => ({
	setLargeTranscriptStreamingPredicate: vi.fn(),
}));

vi.mock('../../../../main/process-manager/handlers/StdoutHandler', () => ({
	setUniversalWorkbenchObserver: vi.fn(),
}));

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../../main/omp-workbench/ompConfigReader', () => ({
	listScratchpadFolderCandidates: vi.fn().mockResolvedValue([]),
	normalizeRpcTreeResponse: vi.fn(),
	readHarnessDiskCommands: vi.fn().mockResolvedValue([]),
	readHarnessStackConfig: vi.fn().mockResolvedValue({}),
	readOmpSessionTreeFromJsonl: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../../../main/process-manager/spawners/OmpRpcSessionManager', () => ({
	ompRpcSessionManager: {
		preloadCommands: vi.fn().mockResolvedValue([]),
		getLeaseBySessionOrTab: vi.fn(() => undefined),
		sendRpcCommand: vi.fn(),
		closeTab: vi.fn().mockResolvedValue(undefined),
		closeAgent: vi.fn().mockResolvedValue(undefined),
		closeAll: vi.fn().mockResolvedValue(undefined),
	},
}));

vi.mock('../../../../main/process-manager/spawners/WarmAcpSessionManager', () => ({
	buildAntigravityAcpArgs: vi.fn(() => ['--acp']),
	warmAcpSessionManager: {
		preloadCommands: vi.fn().mockResolvedValue([]),
		getLeaseBySessionOrTab: vi.fn(() => undefined),
		sendCommand: vi.fn(),
		closeTab: vi.fn().mockResolvedValue(undefined),
		closeAgent: vi.fn().mockResolvedValue(undefined),
		closeAll: vi.fn().mockResolvedValue(undefined),
	},
}));

import { registerOmpWorkbenchHandlers } from '../../../../main/ipc/handlers/ompWorkbench';

function createMemoryStore<T extends Record<string, unknown>>(initial: T): Store<T> {
	const data: Record<string, unknown> = structuredClone(initial);
	return {
		get: (key: string, fallback?: unknown) => (key in data ? data[key] : fallback),
		set: (key: string, value: unknown) => {
			data[key] = value;
		},
	} as unknown as Store<T>;
}

describe('ompWorkbench:refreshExternalSession account & binding resolution', () => {
	const boundGrokBinding: NativeSessionBinding = {
		version: 1,
		state: 'bound',
		provider: 'grok',
		nativeSessionId: 'grok-conv-42',
		accountRef: 'acct-ref-custom-grok',
		cwd: '/work/proj',
		host: { kind: 'local', identity: 'host-id-1' },
	};

	beforeEach(() => {
		ipcHandlers.clear();
		vi.clearAllMocks();
		mockResolveAgentAccountDir.mockReturnValue('/custom/grok-home');
		mockGetSessionDiskSyncState.mockResolvedValue({
			found: true,
			fingerprint: '100:200',
			modifiedAt: 200,
			sizeBytes: 100,
		});
	});

	it('resolves the owning account and passes ownerAgentId + nativeSessionBinding for a custom GROK_HOME tab', async () => {
		const settingsStore = createMemoryStore<MaestroSettings>({
			encoreFeatures: { ompWorkbench: true },
		} as unknown as MaestroSettings);
		const sessionsStore = createMemoryStore<SessionsData>({
			sessions: [
				{
					id: 'maestro-grok-agent',
					toolType: 'grok',
					cwd: '/work/proj',
					projectRoot: '/work/proj',
					customEnvVars: { GROK_HOME: '/custom/grok-home' },
					aiTabs: [
						{
							id: 'tab-1',
							agentSessionId: 'grok-conv-42',
							nativeSessionBinding: boundGrokBinding,
							state: 'idle',
							logs: [
								{
									id: 'existing-1',
									timestamp: 1000,
									source: 'user',
									text: 'Earlier turn',
								},
							],
						},
					],
				},
			],
		} as unknown as SessionsData);

		registerOmpWorkbenchHandlers({ settingsStore, sessionsStore });
		mockReadOwnedAgentSessionMessages.mockResolvedValue({
			messages: [
				{
					type: 'user',
					content: 'Earlier turn',
					timestamp: new Date(1000).toISOString(),
					uuid: 'u-1',
				},
				{
					type: 'assistant',
					content: 'Fresh reply from custom GROK_HOME',
					timestamp: new Date(2000).toISOString(),
					uuid: 'a-2',
				},
			],
			total: 2,
			hasMore: false,
			nativeSessionBinding: boundGrokBinding,
			source: { provider: 'grok', status: 'available' },
		});

		const handler = ipcHandlers.get('ompWorkbench:refreshExternalSession');
		expect(handler).toBeTypeOf('function');

		const result = (await handler!({}, { sessionId: 'maestro-grok-agent', tabId: 'tab-1' })) as {
			ok: boolean;
			changed: boolean;
			messageCount: number;
		};

		expect(mockGetSessionDiskSyncState).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: 'grok',
				sessionId: 'grok-conv-42',
				ownerAgentId: 'maestro-grok-agent',
				configDir: '/custom/grok-home',
			})
		);
		expect(mockReadOwnedAgentSessionMessages).toHaveBeenCalledWith(
			'grok',
			'/work/proj',
			'grok-conv-42',
			{
				offset: 0,
				limit: 120,
				ownerAgentId: 'maestro-grok-agent',
				nativeSessionBinding: boundGrokBinding,
			}
		);
		expect(result.ok).toBe(true);
		expect(result.changed).toBe(true);
		expect(result.messageCount).toBe(2);

		const saved = (
			sessionsStore.get('sessions', []) as Array<{
				aiTabs: Array<{ logs: Array<{ text: string }> }>;
			}>
		)[0].aiTabs[0].logs;
		expect(saved.map((entry) => entry.text)).toContain('Fresh reply from custom GROK_HOME');
		expect(mockBroadcastBridgeEvent).toHaveBeenCalledWith(
			'sessions:transcriptSync',
			expect.any(Array)
		);
	});

	it('returns ok: false without modifying logs when Grok history source is unavailable', async () => {
		const settingsStore = createMemoryStore<MaestroSettings>({
			encoreFeatures: { ompWorkbench: true },
		} as unknown as MaestroSettings);
		const sessionsStore = createMemoryStore<SessionsData>({
			sessions: [
				{
					id: 'maestro-grok-agent',
					toolType: 'grok',
					cwd: '/work/proj',
					projectRoot: '/work/proj',
					aiTabs: [
						{
							id: 'tab-1',
							agentSessionId: 'grok-conv-42',
							nativeSessionBinding: boundGrokBinding,
							state: 'idle',
							logs: [
								{
									id: 'existing-1',
									timestamp: 1000,
									source: 'user',
									text: 'Retained turn',
								},
							],
						},
					],
				},
			],
		} as unknown as SessionsData);

		registerOmpWorkbenchHandlers({ settingsStore, sessionsStore });
		mockReadOwnedAgentSessionMessages.mockResolvedValue({
			messages: [],
			total: 0,
			hasMore: false,
			nativeSessionBinding: { version: 1, state: 'unknown', reason: 'unobserved' },
			source: { provider: 'grok', status: 'unavailable', reason: 'history-scope-unobserved' },
		});

		const handler = ipcHandlers.get('ompWorkbench:refreshExternalSession');
		const result = (await handler!({}, { sessionId: 'maestro-grok-agent', tabId: 'tab-1' })) as {
			ok: boolean;
			changed: boolean;
			reason?: string;
		};

		expect(result.ok).toBe(false);
		expect(result.changed).toBe(false);
		expect(result.reason).toBe('history-scope-unobserved');
		expect(mockBroadcastBridgeEvent).not.toHaveBeenCalled();
	});
});
