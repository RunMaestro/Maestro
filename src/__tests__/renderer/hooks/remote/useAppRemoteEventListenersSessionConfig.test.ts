import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useTabStore } from '../../../../renderer/stores/tabStore';
const { selectTabProvider } = vi.hoisted(() => ({ selectTabProvider: vi.fn() }));
vi.mock('../../../../renderer/stores/tabStore', () => ({
	useTabStore: {
		getState: vi.fn(() => ({ setTabSettings: selectTabProvider })),
	},
}));
import { requestProviderTranslation } from '../../../../renderer/services/providerTranslation';
vi.mock('../../../../renderer/services/providerTranslation', () => ({
	requestProviderTranslation: vi.fn(),
}));
/**
 * Covers the `update_session_config` allowlist in useAppRemoteEventListeners -
 * the single gate every CLI-driven per-agent edit passes through.
 *
 * The invariants under test: allowlisted keys are written and flushed to disk
 * before the ack (so a CLI read straight after the write is not racing the
 * renderer's debounced persistence), and anything outside the allowlist is
 * dropped rather than written into Session internals.
 */
import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { useAppRemoteEventListeners } from '../../../../renderer/hooks/remote/useAppRemoteEventListeners';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import type { Session } from '../../../../renderer/types';

vi.mock('../../../../renderer/stores/sessionStore', () => ({
	useSessionStore: Object.assign(vi.fn(), { getState: vi.fn(() => ({})) }),
	selectSessionById: (id: string) => (state: { sessions?: Array<{ id: string }> }) =>
		state.sessions?.find((session) => session.id === id),
}));
// The one Thinking write (T6); its own effect on the store is covered in tabThinkingMode.test.ts.
const setTabThinkingMode = vi.fn();
vi.mock('../../../../renderer/services/tabThinkingMode', () => ({
	setTabThinkingMode: (...args: unknown[]) => setTabThinkingMode(...args),
}));
vi.mock('../../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: Object.assign(vi.fn(), { getState: vi.fn(() => ({})) }),
}));
vi.mock('../../../../renderer/hooks/batch/batchUtils', () => ({ DEFAULT_BATCH_PROMPT: '' }));
vi.mock('../../../../renderer/services/git', () => ({ gitService: {} }));
vi.mock('../../../../renderer/utils/worktreeSpawn', () => ({
	spawnWorktreeAgentAndDispatch: vi.fn(),
}));
vi.mock('../../../../renderer/stores/notificationStore', () => ({ notifyToast: vi.fn() }));
vi.mock('../../../../renderer/utils/browserTabPersistence', () => ({
	getBrowserTabPartition: () => 'persist:test',
}));
vi.mock('../../../../renderer/utils/ids', () => ({ generateId: () => 'new-tab-id' }));

const ack = vi.fn();
const setMany = vi.fn().mockResolvedValue(undefined);

function setup(sessions: Session[]) {
	vi.mocked(useSessionStore.getState).mockReturnValue({ sessions } as never);
	const sessionsRef = { current: sessions };
	const setSessions = vi.fn();

	renderHook(() =>
		useAppRemoteEventListeners({
			sessionsRef,
			setActiveSessionId: vi.fn(),
			setSessions,
			setGroups: vi.fn(),
			handleOpenFileTab: vi.fn(),
			refreshFileTree: vi.fn(),
			handleAutoRunRefresh: vi.fn(),
			startBatchRun: vi.fn(),
			stopBatchRun: vi.fn(),
			resumeAfterError: vi.fn(),
			skipCurrentDocument: vi.fn(),
			abortBatchOnError: vi.fn(),
		} as any)
	);

	return { setSessions };
}

/** Run the reducer that setSessions was called with against the given state. */
function applyUpdate(setSessions: Mock, sessions: Session[]): Session[] {
	const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
	return updater(sessions);
}

function dispatchPatch(sessionId: string, configPatch: Record<string, unknown>) {
	window.dispatchEvent(
		new CustomEvent('maestro:remoteUpdateSessionConfig', {
			detail: { sessionId, configPatch, responseChannel: 'ch' },
		})
	);
}

/** Let the handler's awaited setMany + ack settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	vi.clearAllMocks();
	selectTabProvider.mockResolvedValue(undefined);
	vi.mocked(useTabStore.getState).mockReturnValue({ setTabSettings: selectTabProvider } as never);
	vi.mocked(useSettingsStore.getState).mockReturnValue({} as never);
	(window as any).maestro = {
		process: {
			sendRemoteUpdateSessionConfigResponse: ack,
			kill: vi.fn().mockResolvedValue(undefined),
		},
		sessions: { setMany },
	};
});

describe('maestro:remoteUpdateSessionConfig', () => {
	it.each(['Builds labs', '', null])(
		'persists an advertised specialty before acking: %s',
		async (peerDescription) => {
			const sessions = [createMockSession({ id: 'session-1', peerDescription: 'Old specialty' })];
			const { setSessions } = setup(sessions);
			dispatchPatch('session-1', { peerDescription });
			await flush();
			const expected = peerDescription || undefined;
			expect(applyUpdate(setSessions, sessions)[0].peerDescription).toBe(expected);
			expect(setMany).toHaveBeenCalledWith(
				[expect.objectContaining({ id: 'session-1', peerDescription: expected })],
				[]
			);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		}
	);

	it('rejects a malformed specialty without changing or persisting the agent', async () => {
		const { setSessions } = setup([createMockSession({ id: 'session-1' })]);
		dispatchPatch('session-1', { peerDescription: 42 });
		await flush();
		expect(setSessions).not.toHaveBeenCalled();
		expect(setMany).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: 'peerDescription must be text or null.',
		});
	});

	it('forwards a tab-scoped translation to the shared client', async () => {
		setup([createMockSession({ id: 'session-1' })]);
		vi.mocked(requestProviderTranslation).mockResolvedValue({ success: true });
		dispatchPatch('session-1', {
			toolType: 'codex',
			tabId: 'selected-tab',
			migrationAction: 'plan',
		});
		await flush();
		expect(requestProviderTranslation).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: 'session-1',
				tabId: 'selected-tab',
				destination: 'codex',
				action: 'plan',
			})
		);
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});
	it('writes the bookmark flag so the CLI can pin an agent in the Left Bar', async () => {
		const sessions = [createMockSession({ id: 'session-1', bookmarked: false })];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { bookmarked: true });
		await flush();

		const [updated] = applyUpdate(setSessions, sessions);
		expect(updated.bookmarked).toBe(true);
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});

	it('clears the bookmark on an explicit false rather than treating it as unset', async () => {
		const sessions = [createMockSession({ id: 'session-1', bookmarked: true })];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { bookmarked: false });
		await flush();

		expect(applyUpdate(setSessions, sessions)[0].bookmarked).toBe(false);
	});

	it('flushes the bookmark to disk before acking, so a follow-up CLI read is not stale', async () => {
		const sessions = [createMockSession({ id: 'session-1', bookmarked: false })];
		setup(sessions);

		dispatchPatch('session-1', { bookmarked: true });
		await flush();

		expect(setMany).toHaveBeenCalledWith(
			[expect.objectContaining({ id: 'session-1', bookmarked: true })],
			[]
		);
	});

	it('ignores keys outside the allowlist', async () => {
		const sessions = [createMockSession({ id: 'session-1' })];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { bookmarked: true, aiPid: 99999, name: 'hijacked' });
		await flush();

		const [updated] = applyUpdate(setSessions, sessions);
		expect(updated.bookmarked).toBe(true);
		expect(updated.aiPid).toBe(sessions[0].aiPid);
		expect(updated.name).toBe(sessions[0].name);
	});

	it('rejects a patch containing nothing editable', async () => {
		const sessions = [createMockSession({ id: 'session-1' })];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { aiPid: 1 });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: 'No editable config fields in patch',
		});
	});

	it('rejects an unknown agent', async () => {
		setup([createMockSession({ id: 'session-1' })]);

		dispatchPatch('nope', { bookmarked: true });
		await flush();

		expect(ack).toHaveBeenCalledWith('ch', { success: false, error: 'Agent not found' });
	});
});

describe('maestro:remoteUpdateSessionConfig codexTransport', () => {
	it('writes the app-server opt-in and flushes it before acking', async () => {
		const sessions = [createMockSession({ id: 'session-1', toolType: 'codex' })];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { codexTransport: 'app-server' });
		await flush();

		expect(applyUpdate(setSessions, sessions)[0].codexTransport).toBe('app-server');
		expect(setMany).toHaveBeenCalledWith(
			[expect.objectContaining({ id: 'session-1', codexTransport: 'app-server' })],
			[]
		);
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});

	it('stores exec as an explicit field, so it is not mistaken for the default', async () => {
		const sessions = [
			createMockSession({ id: 'session-1', toolType: 'codex', codexTransport: 'app-server' }),
		];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { codexTransport: 'exec' });
		await flush();

		expect(applyUpdate(setSessions, sessions)[0].codexTransport).toBe('exec');
	});

	it('clears the opt-in on null', async () => {
		const sessions = [
			createMockSession({ id: 'session-1', toolType: 'codex', codexTransport: 'app-server' }),
		];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { codexTransport: null });
		await flush();

		expect(applyUpdate(setSessions, sessions)[0].codexTransport).toBeUndefined();
	});

	it('rejects an unknown transport by name instead of persisting it', async () => {
		const sessions = [createMockSession({ id: 'session-1', toolType: 'codex' })];
		const { setSessions } = setup(sessions);

		// Alongside a valid field: the whole patch is refused, not applied in part.
		dispatchPatch('session-1', { codexTransport: 'websocket', customModel: 'gpt-x' });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: "Invalid value for field 'codexTransport'",
		});
	});
});

/** An agent whose second tab is the one under test. */
function twoTabSession() {
	const session = createMockSession({ id: 'session-1' });
	session.aiTabs = [
		{ ...session.aiTabs[0], id: 'tab-1', hasUnread: false, saveToHistory: true },
		{ ...session.aiTabs[0], id: 'tab-2', hasUnread: false, saveToHistory: true },
	];
	return session;
}

describe('maestro:remoteUpdateSessionConfig with a tabId', () => {
	it('patches only the targeted tab', async () => {
		const sessions = [twoTabSession()];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { tabId: 'tab-2', hasUnread: true });
		await flush();

		const [updated] = applyUpdate(setSessions, sessions);
		expect(updated.aiTabs[0].hasUnread).toBe(false);
		expect(updated.aiTabs[1].hasUnread).toBe(true);
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});

	it('flushes the tab flag to disk before acking', async () => {
		setup([twoTabSession()]);

		dispatchPatch('session-1', { tabId: 'tab-2', saveToHistory: false });
		await flush();

		const [[persisted]] = setMany.mock.calls.at(-1) as [Session[]];
		expect(persisted.aiTabs[1].saveToHistory).toBe(false);
		expect(persisted.aiTabs[0].saveToHistory).toBe(true);
	});

	it('ignores tab keys outside the allowlist', async () => {
		const sessions = [twoTabSession()];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { tabId: 'tab-1', starred: true, logs: [], name: 'x' });
		await flush();

		const [updated] = applyUpdate(setSessions, sessions);
		expect(updated.aiTabs[0].starred).toBe(true);
		expect(updated.aiTabs[0].name).toBe(sessions[0].aiTabs[0].name);
		expect(updated.aiTabs[0].logs).toBe(sessions[0].aiTabs[0].logs);
	});

	it("adopts the provider session a wizard that ran elsewhere hands the tab, dropping the old one's binding", async () => {
		const sessions = [twoTabSession()];
		sessions[0].aiTabs[1] = {
			...sessions[0].aiTabs[1],
			agentSessionId: 'old',
			nativeSessionBinding: { provider: 'claude-code' } as never,
		};
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { tabId: 'tab-2', agentSessionId: 'wizard-session' });
		await flush();

		const [updated] = applyUpdate(setSessions, sessions);
		expect(updated.aiTabs[1].agentSessionId).toBe('wizard-session');
		expect(updated.aiTabs[1].nativeSessionBinding).toBeUndefined();
		expect(updated.aiTabs[0].agentSessionId).toBe(sessions[0].aiTabs[0].agentSessionId);
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});

	it('rejects an unknown tab instead of silently patching nothing', async () => {
		const { setSessions } = setup([twoTabSession()]);

		dispatchPatch('session-1', { tabId: 'tab-nope', hasUnread: true });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', { success: false, error: 'Tab not found' });
	});

	it('writes the composer-chip settings (thinking, read-only, model, effort)', async () => {
		const sessions = [twoTabSession()];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', {
			tabId: 'tab-2',
			showThinking: 'sticky',
			readOnlyMode: true,
			customModel: 'opus',
			customEffort: 'high',
			enterToSend: false,
		});
		await flush();

		const [updated] = applyUpdate(setSessions, sessions);
		// Thinking takes the one Thinking write, which also tells a hosted agent's host (T6).
		expect(setTabThinkingMode).toHaveBeenCalledWith('session-1', 'tab-2', 'sticky');
		expect(updated.aiTabs[1].readOnlyMode).toBe(true);
		expect(selectTabProvider).toHaveBeenCalledWith('session-1', 'tab-2', {
			model: 'opus',
			effort: 'high',
		});
		expect(updated.aiTabs[1].customModel).toBe(sessions[0].aiTabs[1].customModel);
		expect(updated.aiTabs[1].enterToSend).toBe(false);
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});

	it('clears an override on null so the tab inherits again', async () => {
		const sessions = [twoTabSession()];
		sessions[0].aiTabs[1] = { ...sessions[0].aiTabs[1], customModel: 'opus', enterToSend: false };
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { tabId: 'tab-2', customModel: null, enterToSend: null });
		await flush();

		const [updated] = applyUpdate(setSessions, sessions);
		expect(selectTabProvider).toHaveBeenCalledWith('session-1', 'tab-2', {
			model: null,
		});
		expect(updated.aiTabs[1].customModel).toBe('opus');
		expect(updated.aiTabs[1].enterToSend).toBeUndefined();
	});

	it("sets a tab's own model source through the validated tab write", async () => {
		const sessions = [twoTabSession()];
		setup(sessions);
		const target = { type: 'source', endpointId: 'ollama', model: 'qwen3:latest' };

		dispatchPatch('session-1', { tabId: 'tab-2', runOn: target });
		await flush();

		expect(selectTabProvider).toHaveBeenCalledWith('session-1', 'tab-2', { runOn: target });
		expect(setMany).toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});

	it("drops a tab's model source on null, so it follows the agent again", async () => {
		setup([twoTabSession()]);

		dispatchPatch('session-1', { tabId: 'tab-2', runOn: null });
		await flush();

		expect(selectTabProvider).toHaveBeenCalledWith('session-1', 'tab-2', { runOn: null });
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});

	it('answers a refused tab model source by name, storing nothing', async () => {
		const { setSessions } = setup([twoTabSession()]);
		selectTabProvider.mockRejectedValueOnce(
			new Error('Model sources are not available for SSH tabs.')
		);

		dispatchPatch('session-1', {
			tabId: 'tab-2',
			runOn: { type: 'source', endpointId: 'ollama', model: 'x' },
		});
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: 'Model sources are not available for SSH tabs.',
		});
	});

	it('rejects a wrongly-typed tab value instead of persisting it', async () => {
		const { setSessions } = setup([twoTabSession()]);

		dispatchPatch('session-1', { tabId: 'tab-1', readOnlyMode: 'yes' });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: "Invalid value for tab field 'readOnlyMode'",
		});
	});

	it('rejects an unknown thinking mode', async () => {
		const { setSessions } = setup([twoTabSession()]);

		dispatchPatch('session-1', { tabId: 'tab-1', showThinking: 'loud' });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: "Invalid value for tab field 'showThinking'",
		});
	});

	it('rejects a tab-targeted patch with no editable tab fields', async () => {
		const { setSessions } = setup([twoTabSession()]);

		// `bookmarked` is agent state, not tab state - it must not leak across.
		dispatchPatch('session-1', { tabId: 'tab-1', bookmarked: true });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: 'No editable tab fields in patch',
		});
	});
});

describe('provider migration parity', () => {
	it.each([undefined, true])(
		'passes resource consent and the library report through without resetting source work (%s)',
		async (projectResourcesIntoRepo) => {
			const session = createMockSession({ id: 'agent', toolType: 'claude-code' });
			const { setSessions } = setup([session]);
			const report = {
				success: false,
				error: 'unverified native resume',
				plan: { id: 'plan', status: 'ready' },
			} as any;
			vi.mocked(requestProviderTranslation).mockResolvedValue(report);
			dispatchPatch(session.id, {
				toolType: 'codex',
				migrationAction: 'plan',
				projectResourcesIntoRepo,
			});
			await flush();
			expect(requestProviderTranslation).toHaveBeenCalledWith(
				expect.objectContaining({
					action: 'plan',
					agentId: session.id,
					destination: 'codex',
					projectResourcesIntoRepo: projectResourcesIntoRepo === true,
				})
			);
			expect(ack).toHaveBeenCalledWith('ch', report);
			expect(setSessions).not.toHaveBeenCalled();
			expect(setMany).not.toHaveBeenCalled();
		}
	);
	it('rejects retired provider selection without invoking settings or persistence', async () => {
		const { setSessions } = setup([twoTabSession()]);
		dispatchPatch('session-1', { tabId: 'tab-2', tabProviderSelection: { provider: 'codex' } });
		await flush();
		expect(selectTabProvider).not.toHaveBeenCalled();
		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith(
			'ch',
			expect.objectContaining({
				success: false,
				error: expect.stringContaining('has been removed'),
			})
		);
	});

	it('rejects a raw pin even when another editable field accompanies it', async () => {
		const { setSessions } = setup([twoTabSession()]);
		dispatchPatch('session-1', { tabId: 'tab-2', tabProvider: 'codex', customModel: 'gpt-x' });
		await flush();
		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith(
			'ch',
			expect.objectContaining({
				success: false,
				error: expect.stringContaining('parking operation'),
			})
		);
	});

	it('refuses retired provider reads', async () => {
		setup([twoTabSession()]);
		dispatchPatch('session-1', { tabId: 'tab-2', tabProviderSelection: {} });
		await flush();
		expect(ack).toHaveBeenCalledWith(
			'ch',
			expect.objectContaining({
				success: false,
				error: expect.stringContaining('has been removed'),
			})
		);
	});
});

describe('Federation lift pointer (maestro-cli lift)', () => {
	const pointer = { peer: 'build-box', agentId: 'host-1', at: 1_700_000_000_000 };

	it('sets liftedTo, keeps every tab, drops only the moved queue items, and flushes before the ack', async () => {
		const session = createMockSession({
			id: 'agent',
			executionQueue: [
				{ id: 'q1', timestamp: 1, tabId: 't', type: 'message', text: 'moves' },
				{ id: 'q2', timestamp: 2, tabId: 't', type: 'command', command: '/commit' },
			] as any,
		});
		const { setSessions } = setup([session]);

		dispatchPatch(session.id, { liftedTo: pointer, liftedQueueItemIds: ['q1'] });
		await flush();

		const [updated] = applyUpdate(setSessions, [session]);
		expect(updated.liftedTo).toEqual(pointer);
		expect(updated.aiTabs).toBe(session.aiTabs);
		expect(updated.executionQueue.map((item) => item.id)).toEqual(['q2']);
		expect(setMany).toHaveBeenCalledWith(
			[expect.objectContaining({ id: session.id, liftedTo: pointer })],
			[]
		);
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});

	it('rejects a malformed pointer', async () => {
		const session = createMockSession({ id: 'agent' });
		const { setSessions } = setup([session]);

		dispatchPatch(session.id, { liftedTo: { peer: 'build-box' } });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: "Invalid value for field 'liftedTo'",
		});
	});

	it('refuses an agent that was already lifted', async () => {
		const session = createMockSession({ id: 'agent', liftedTo: pointer });
		const { setSessions } = setup([session]);

		dispatchPatch(session.id, { liftedTo: { ...pointer, agentId: 'host-2' } });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', { success: false, error: 'Agent was already lifted' });
	});

	it('refuses while a tab runs a turn, so the CLI rolls the host copy back', async () => {
		const session = createMockSession({
			id: 'agent',
			name: 'Docs',
			aiTabs: [createMockAITab({ id: 't1', name: 'Main', state: 'busy' })],
		});
		const { setSessions } = setup([session]);

		dispatchPatch(session.id, { liftedTo: pointer });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: expect.stringContaining('A running turn cannot move'),
		});
	});
});

describe('maestro:remoteUpdateSessionConfig fileTreeRoot (maestro-cli files-root)', () => {
	const withDirs = (overrides: Partial<Session> = {}) =>
		createMockSession({
			id: 'session-1',
			cwd: '/work/app',
			projectRoot: '/work/app',
			additionalDirectories: [
				{ path: '/work/shared', read: true, write: false },
				{ path: '/work/off', read: false, write: false },
			],
			fileTree: [{ name: 'old.ts', type: 'file' }],
			fileTreeStats: { fileCount: 1, folderCount: 0, totalSize: 1 },
			...overrides,
		});

	it('points the Files panel at an additional directory and clears the old tree', async () => {
		const sessions = [withDirs()];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { fileTreeRoot: '/work/shared/' });
		await flush();

		const [updated] = applyUpdate(setSessions, sessions);
		expect(updated.fileTreeRoot).toBe('/work/shared');
		expect(updated.fileTree).toEqual([]);
		expect(updated.fileTreeStats).toBeUndefined();
		expect(setMany).toHaveBeenCalledWith(
			[expect.objectContaining({ id: 'session-1', fileTreeRoot: '/work/shared' })],
			[]
		);
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});

	it('returns to the working directory on null', async () => {
		const sessions = [withDirs({ fileTreeRoot: '/work/shared' })];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { fileTreeRoot: null });
		await flush();

		expect(applyUpdate(setSessions, sessions)[0].fileTreeRoot).toBeUndefined();
		expect(ack).toHaveBeenCalledWith('ch', { success: true });
	});

	it('rejects a path that is not a reachable additional directory', async () => {
		const sessions = [withDirs()];
		const { setSessions } = setup(sessions);

		dispatchPatch('session-1', { fileTreeRoot: '/work/off' });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(setMany).not.toHaveBeenCalled();
		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: 'Not an additional directory of this agent: /work/off',
		});
	});

	it('rejects a value that is neither a string nor null', async () => {
		setup([withDirs()]);

		dispatchPatch('session-1', { fileTreeRoot: 42 });
		await flush();

		expect(ack).toHaveBeenCalledWith('ch', {
			success: false,
			error: "Invalid value for 'fileTreeRoot'",
		});
	});
});
