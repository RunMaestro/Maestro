import { describe, it, expect, vi, beforeEach } from 'vitest';

const transcript = vi.hoisted(() => vi.fn());
const hostedTabBusy = vi.hoisted(() => vi.fn());
const mirror = vi.hoisted(() => ({
	service: null as null | {
		transcript: typeof transcript;
		hostedTabBusy?: typeof hostedTabBusy;
	},
}));
vi.mock('../../../../main/federation', () => ({ getPeerMirrorService: () => mirror.service }));

const requestFromRenderer = vi.hoisted(() => vi.fn());
vi.mock('../../../../main/web-server/callbacks/remoteRequest', () => ({ requestFromRenderer }));
vi.mock('../../../../main/utils/safe-send', () => ({ isWebContentsAvailable: () => true }));

import { registerSessionCallbacks } from '../../../../main/web-server/callbacks/sessionCallbacks';
import type { GetSessionsCallback } from '../../../../main/web-server/types';
import {
	noteAiTabRetryPending,
	resetAiTabRetryStateForTests,
} from '../../../../main/utils/ai-tab-retry-state';

type HistoryCallback = (
	tabId: string,
	options?: { sinceMs?: number; tail?: number }
) => Promise<{ tabId: string; agentId: string; messages: { content: string }[] } | null>;

function setup(sessions: unknown[], live: unknown = null) {
	requestFromRenderer.mockResolvedValue(live);
	let historyCallback: HistoryCallback | undefined;
	const server = {
		registerCallbacks: (partial: { getSessionHistory?: HistoryCallback }) => {
			if (partial.getSessionHistory) historyCallback = partial.getSessionHistory;
		},
	};
	const store = (value: unknown) => ({ get: vi.fn(() => value) });

	registerSessionCallbacks(
		server as never,
		{
			sessionsStore: store(sessions),
			groupsStore: store([]),
			getProcessManager: () => null,
			getMainWindow: () => ({}),
		} as never
	);

	return historyCallback!;
}

const log = (text: string) => ({ id: text, source: 'user', text, timestamp: 1_000 });

it('lists station pointers for the browser desktop and only owned rows for the Federation client', () => {
	const stored = [
		{ id: 'local', name: 'Local' },
		{
			id: 'station',
			name: 'Station',
			liftedTo: { peer: 'host', agentId: 'remote', at: 1, stationRemoteId: 'ssh-1' },
		},
	];
	let list!: GetSessionsCallback;
	const server = {
		registerCallbacks: (partial: { getSessions?: GetSessionsCallback }) => {
			if (partial.getSessions) list = partial.getSessions;
		},
	};
	registerSessionCallbacks(
		server as never,
		{
			sessionsStore: { get: () => stored },
			groupsStore: { get: () => [] },
			getProcessManager: () => null,
		} as never
	);
	expect(list().map((row) => row.id)).toEqual(['local', 'station']);
	expect(list(true).map((row) => row.id)).toEqual(['local']);
});

describe('session history callback', () => {
	it('returns the history of an open tab', async () => {
		const getHistory = setup([{ id: 'agent-1', aiTabs: [{ id: 'tab-1', logs: [log('hello')] }] }]);

		expect((await getHistory('tab-1'))?.messages.map((m) => m.content)).toEqual(['hello']);
	});

	it('finds a snoozed tab instead of reporting it missing', async () => {
		const getHistory = setup([
			{
				id: 'agent-1',
				aiTabs: [],
				snoozedTabs: [{ type: 'ai', tab: { id: 'tab-parked', logs: [log('parked')] } }],
			},
		]);

		const result = await getHistory('tab-parked');
		expect(result?.agentId).toBe('agent-1');
		expect(result?.messages.map((m) => m.content)).toEqual(['parked']);
	});

	it('fails for a parked tab whose file cannot be read, instead of answering no messages', async () => {
		const getHistory = setup([
			{ id: 'agent-1', aiTabs: [{ id: 'tab-1', logs: [], parkedTranscript: { v: 99 } }] },
		]);

		await expect(getHistory('tab-1')).rejects.toThrow(/could not be read/);
	});

	it('finds an AI tab inside a snoozed group', async () => {
		const getHistory = setup([
			{
				id: 'agent-1',
				aiTabs: [],
				snoozedTabs: [
					{
						type: 'group',
						members: [{ type: 'ai', tab: { id: 'tab-grouped', logs: [log('grouped')] } }],
					},
				],
			},
		]);

		expect((await getHistory('tab-grouped'))?.messages.map((m) => m.content)).toEqual(['grouped']);
	});

	it('returns null for a tab that exists nowhere', async () => {
		const getHistory = setup([{ id: 'agent-1', aiTabs: [] }]);

		expect(await getHistory('tab-gone')).toBeNull();
	});

	const liveReply = (text: string, lastTimestamp: number) => ({
		agentId: 'agent-1',
		agentSessionId: null,
		messages: [{ id: text, role: 'user', source: 'user', content: text, timestamp: '' }],
		lastTimestamp,
	});

	it('prefers the live transcript over a store the save has not reached yet', async () => {
		const getHistory = setup(
			[{ id: 'agent-1', aiTabs: [{ id: 'tab-1', logs: [log('stale')] }] }],
			liveReply('live', 2_000)
		);

		expect((await getHistory('tab-1', { tail: 1 }))?.messages.map((m) => m.content)).toEqual([
			'live',
		]);
		expect(requestFromRenderer).toHaveBeenLastCalledWith(
			expect.anything(),
			'remote:readTabHistory',
			expect.objectContaining({ args: ['tab-1', { tail: 1 }] })
		);
	});

	it('finds a new tab that is not in the store yet', async () => {
		const getHistory = setup([{ id: 'agent-1', aiTabs: [] }], liveReply('live', 2_000));

		expect((await getHistory('tab-new'))?.agentId).toBe('agent-1');
	});

	it('keeps the stored copy when another client wrote the newer message', async () => {
		const getHistory = setup(
			[{ id: 'agent-1', aiTabs: [{ id: 'tab-1', logs: [log('from browser')] }] }],
			liveReply('older', 500)
		);

		expect((await getHistory('tab-1'))?.messages.map((m) => m.content)).toEqual(['from browser']);
	});
	it('reports the tab owner separately from the default and captured turn', async () => {
		const getHistory = setup([
			{
				id: 'agent',
				toolType: 'claude-code',
				customModel: 'opus',
				aiTabs: [
					{
						id: 'tab',
						agentSessionId: 'codex-native',
						tabProvider: 'codex',
						turnProvider: 'claude-code',
						customModel: 'auto',
						logs: [],
					},
				],
			},
		]);
		expect(await getHistory('tab')).toMatchObject({
			agentSessionId: 'codex-native',
			provider: 'codex',
			agentProvider: 'claude-code',
			tabProvider: 'codex',
			turnProvider: 'claude-code',
			effectiveModel: 'auto',
		});
	});
});

// Grok's native id arrives on `end` and belongs to one tab; every read names the
// tab's own id (or none yet), never the agent-level sibling id.
describe('Grok agents through the session callbacks', () => {
	function setupAll(sessions: unknown[]) {
		const registered: Record<string, (...args: never[]) => unknown> = {};
		const server = {
			registerCallbacks: (partial: Record<string, (...args: never[]) => unknown>) => {
				Object.assign(registered, partial);
			},
		};
		const store = (value: unknown) => ({ get: vi.fn(() => value) });
		registerSessionCallbacks(
			server as never,
			{
				sessionsStore: store(sessions),
				groupsStore: store([]),
				getProcessManager: () => null,
			} as never
		);
		return registered as Record<string, (...args: unknown[]) => any>;
	}

	// Tab B reported last, so the agent-level field names tab B's conversation.
	const grokAgent = () => ({
		id: 'grok-agent',
		name: 'Grok',
		toolType: 'grok',
		state: 'idle',
		inputMode: 'ai',
		cwd: '/home/user/project',
		agentSessionId: 'grok-native-b',
		activeTabId: 'tab-a',
		aiTabs: [
			{
				id: 'tab-a',
				agentSessionId: 'grok-native-a',
				state: 'idle',
				customModel: 'grok-code-fast-1',
				customEffort: 'high',
				logs: [
					{
						id: 'u1',
						source: 'user',
						text: 'look',
						timestamp: 1_000,
						images: ['data:image/png;base64,Z3Jvaw=='],
					},
					{ id: 'a1', source: 'stdout', text: 'done', timestamp: 2_000 },
				],
			},
			{ id: 'tab-b', agentSessionId: 'grok-native-b', state: 'idle', logs: [] },
			// Fresh tab: its end-only id has not arrived.
			{ id: 'tab-fresh', state: 'busy', logs: [] },
		],
	});

	it("lists the Grok agent under its stable id with each tab's own native id, null before end", () => {
		const [entry] = setupAll([grokAgent()]).getSessions();
		expect(entry.toolType).toBe('grok');
		expect(entry.aiTabs.map((t: any) => [t.id, t.agentSessionId])).toEqual([
			['tab-a', 'grok-native-a'],
			['tab-b', 'grok-native-b'],
			['tab-fresh', null],
		]);
		expect(entry.lastResponse).toMatchObject({ text: 'done', source: 'stdout' });
	});

	it('flattens Grok tabs for the CLI with provider, native id, model and effort from the tab', () => {
		const entries = setupAll([grokAgent()]).listDesktopSessions().sessions;
		expect(
			entries.map((e: any) => [e.tabId, e.toolType, e.agentSessionId, e.model, e.effort, e.state])
		).toEqual([
			['tab-a', 'grok', 'grok-native-a', 'grok-code-fast-1', 'high', 'idle'],
			['tab-b', 'grok', 'grok-native-b', null, null, 'idle'],
			['tab-fresh', 'grok', null, null, null, 'busy'],
		]);
	});

	it('answers a wait for an unlisted tab with an empty, incomplete snapshot', () => {
		const callbacks = setupAll([grokAgent()]);
		expect(callbacks.listDesktopSessions({ awaitTabId: 'tab-new' })).toMatchObject({
			complete: false,
			owners: [],
			sessions: [],
			tabs: [],
		});
		expect(callbacks.listDesktopSessions({ awaitTabId: 'tab-b' }).sessions).toHaveLength(3);
	});

	it("answers a Grok tab history with that tab's id, never the agent-level sibling id", async () => {
		const getHistory = setupAll([grokAgent()]).getSessionHistory;
		expect(await getHistory('tab-a')).toMatchObject({
			agentId: 'grok-agent',
			agentSessionId: 'grok-native-a',
			projectPath: '/home/user/project',
		});
		expect((await getHistory('tab-fresh')).agentSessionId).toBeNull();
	});

	it('details each Grok tab with its own native id and its images, and a missing tab with none', () => {
		const detail = setupAll([grokAgent()]).getSessionDetail;
		const a = detail('grok-agent', 'tab-a');
		expect(a).toMatchObject({
			toolType: 'grok',
			activeTabId: 'tab-a',
			agentSessionId: 'grok-native-a',
		});
		expect(a.aiLogs[0].images).toEqual(['data:image/png;base64,Z3Jvaw==']);
		expect(detail('grok-agent').agentSessionId).toBe('grok-native-a');
		expect(detail('grok-agent', 'tab-b').agentSessionId).toBe('grok-native-b');
		const fresh = detail('grok-agent', 'tab-fresh');
		expect(fresh.agentSessionId).toBeUndefined();
		expect(fresh.aiLogs).toEqual([]);
		const missing = detail('grok-agent', 'tab-gone');
		expect(missing.agentSessionId).toBeUndefined();
		expect(missing.aiLogs).toEqual([]);
		expect(detail('not-an-agent')).toBeNull();
	});

	it('skips tab log traversal and screenshot resolution when includeLogs is false', () => {
		const detail = setupAll([grokAgent()]).getSessionDetail as (
			sessionId: string,
			tabId?: string,
			options?: { includeLogs?: boolean }
		) => any;
		const meta = detail('grok-agent', undefined, { includeLogs: false });
		expect(meta).toMatchObject({
			id: 'grok-agent',
			toolType: 'grok',
			activeTabId: 'tab-a',
			agentSessionId: 'grok-native-a',
			aiLogs: [],
			shellLogs: [],
		});
	});
});

// Parity R56: a Federation client reads whether this desktop's own retry holds a tab's failed turn
// from the agent list, not from the transcript's retry card alone.
describe('sessions list callback', () => {
	function sessionsOf(sessions: unknown[]) {
		let getSessions:
			| (() => Array<{ aiTabs: Array<{ id: string; retryPending?: boolean }> }>)
			| undefined;
		const server = {
			registerCallbacks: (partial: { getSessions?: typeof getSessions }) => {
				if (partial.getSessions) getSessions = partial.getSessions;
			},
		};
		const store = (value: unknown) => ({ get: vi.fn(() => value) });
		registerSessionCallbacks(
			server as never,
			{
				sessionsStore: store(sessions),
				groupsStore: store([]),
				getProcessManager: () => null,
			} as never
		);
		return getSessions!();
	}

	it("reports each tab's pending retry (R56)", () => {
		resetAiTabRetryStateForTests();
		noteAiTabRetryPending('agent-1', 'tab-1', true);
		const [agent] = sessionsOf([
			{
				id: 'agent-1',
				aiTabs: [
					{ id: 'tab-1', logs: [] },
					{ id: 'tab-2', logs: [] },
				],
			},
		]);
		expect(agent.aiTabs.map((tab) => [tab.id, tab.retryPending])).toEqual([
			['tab-1', true],
			['tab-2', false],
		]);
		resetAiTabRetryStateForTests();
	});
});

// Pedsidian, 2026-12-17: a desktop host served a stored `busy` that outlived its turn, and its
// Federation client drew the tab "Thinking" for 11 hours. Busy is what runs, never what was saved.
describe('turn state a desktop host reports', () => {
	function callbacksWith(sessions: unknown[], liveProcessIds: string[]) {
		const registered: Record<string, (...args: never[]) => unknown> = {};
		const server = {
			registerCallbacks: (partial: Record<string, (...args: never[]) => unknown>) => {
				Object.assign(registered, partial);
			},
		};
		const live = new Set(liveProcessIds);
		const processManager = {
			get: (id: string) => (live.has(id) ? { sessionId: id } : undefined),
			getAll: () => [...live].map((sessionId) => ({ sessionId, isTerminal: false })),
		};
		registerSessionCallbacks(
			server as never,
			{
				sessionsStore: { get: vi.fn(() => sessions) },
				groupsStore: { get: vi.fn(() => []) },
				getProcessManager: () => processManager,
			} as never
		);
		return registered as Record<string, (...args: unknown[]) => any>;
	}

	// A record a raw save left mid-turn: the agent and its first tab still say busy.
	const stranded = () => ({
		id: 'agent-1',
		name: 'Tome',
		// Not Claude: a live Claude tab also reads its native current turn from disk.
		toolType: 'codex',
		state: 'busy',
		activeTabId: 'tab-1',
		aiTabs: [
			{ id: 'tab-1', state: 'busy', thinkingStartTime: 1_000, logs: [] },
			{ id: 'tab-2', state: 'idle', logs: [] },
		],
	});

	it('reports a stored busy tab and agent with no process behind them as idle', () => {
		const callbacks = callbacksWith([stranded()], []);
		const [agent] = callbacks.getSessions();
		expect(agent.state).toBe('idle');
		expect(agent.aiTabs.map((t: any) => [t.id, t.state, t.thinkingStartTime])).toEqual([
			['tab-1', 'idle', null],
			['tab-2', 'idle', null],
		]);
		expect(callbacks.getSessionDetail('agent-1').state).toBe('idle');
		expect(callbacks.listDesktopSessions().sessions.map((e: any) => [e.tabId, e.state])).toEqual([
			['tab-1', 'idle'],
			['tab-2', 'idle'],
		]);
	});

	it('reports a tab busy, with its turn start, while a turn process runs on it', () => {
		const callbacks = callbacksWith([stranded()], ['agent-1-ai-tab-1']);
		const [agent] = callbacks.getSessions();
		expect(agent.state).toBe('busy');
		expect(agent.aiTabs.map((t: any) => [t.id, t.state, t.thinkingStartTime])).toEqual([
			['tab-1', 'busy', 1_000],
			['tab-2', 'idle', null],
		]);
		expect(callbacks.listDesktopSessions().sessions.map((e: any) => [e.tabId, e.state])).toEqual([
			['tab-1', 'busy'],
			['tab-2', 'idle'],
		]);
	});

	it('reports a tab busy from its live process even when the stored record says idle', () => {
		const idleRecord = {
			...stranded(),
			state: 'idle',
			aiTabs: [
				{ id: 'tab-1', state: 'idle', logs: [] },
				{ id: 'tab-2', state: 'idle', logs: [] },
			],
		};
		const [agent] = callbacksWith([idleRecord], ['agent-1-ai-tab-2']).getSessions();
		expect(agent.state).toBe('busy');
		expect(agent.aiTabs.map((t: any) => t.state)).toEqual(['idle', 'busy']);
	});
});

// `session show` on a hosted agent's tab: the host keeps the transcript, this machine's record
// holds only what the Left Bar last drew (often nothing).
describe('hosted session history callback', () => {
	type Hosted = (
		tabId: string,
		options?: { sinceMs?: number; tail?: number }
	) => Promise<{ tabId: string; agentId: string; messages: { content: string }[] } | null>;

	function setupHosted(sessions: unknown[], hostingOn = true) {
		let hosted!: Hosted;
		const server = {
			registerCallbacks: (partial: { getHostedSessionHistory?: Hosted }) => {
				if (partial.getHostedSessionHistory) hosted = partial.getHostedSessionHistory;
			},
		};
		const store = (value: unknown) => ({ get: vi.fn(() => value) });
		registerSessionCallbacks(
			server as never,
			{
				sessionsStore: store(sessions),
				groupsStore: store([]),
				getProcessManager: () => null,
				// The hosted agents switch, and the default-off migration marker it needs.
				settingsStore: { get: vi.fn(() => hostingOn) },
			} as never
		);
		return hosted;
	}

	const hostedAgent = (liftedTo: Record<string, unknown>) => ({
		id: 'pointer',
		cwd: '/remote/project',
		liftedTo: { agentId: 'host-agent', at: 1, ...liftedTo },
		aiTabs: [{ id: 'tab-1', agentSessionId: 'sess-1', logs: [] }],
	});

	beforeEach(() => {
		transcript.mockReset();
		mirror.service = { transcript };
	});

	it("reads a hosted tab's transcript from its host, with --since and --tail applied", async () => {
		transcript.mockResolvedValue([
			{ id: 'u1', source: 'user', text: 'old', timestamp: 1_000 },
			{ id: 'u2', source: 'user', text: 'ask', timestamp: 2_000 },
			{ id: 'a2', source: 'stdout', text: 'answer', timestamp: 3_000 },
		]);
		const read = await setupHosted([hostedAgent({ peer: 'pedtome' })])('tab-1', {
			sinceMs: 1_500,
			tail: 5,
		});

		expect(transcript).toHaveBeenCalledWith('pedtome', 'host-agent', 'tab-1', { tail: 5 });
		expect(read?.agentId).toBe('pointer');
		expect(read?.messages.map((m) => m.content)).toEqual(['ask', 'answer']);
	});

	it('addresses a station pointer by its SSH remote', async () => {
		transcript.mockResolvedValue([]);
		await setupHosted([hostedAgent({ peer: 'pedtome', stationRemoteId: 'ssh-1' })])('tab-1');

		expect(transcript).toHaveBeenCalledWith({ remoteId: 'ssh-1' }, 'host-agent', 'tab-1', {
			tail: undefined,
		});
	});

	it('answers null for a local tab, and for a hosted agent while hosting is off', async () => {
		const local = { id: 'local', aiTabs: [{ id: 'tab-1', logs: [] }] };
		expect(await setupHosted([local])('tab-1')).toBeNull();
		expect(await setupHosted([hostedAgent({ peer: 'pedtome' })], false)('tab-1')).toBeNull();
		expect(transcript).not.toHaveBeenCalled();
	});

	it('rejects when Federation is not running, so the caller is told why', async () => {
		mirror.service = null;
		await expect(setupHosted([hostedAgent({ peer: 'pedtome' })])('tab-1')).rejects.toThrow();
	});
});

// `tab show` / `session list` on a hosted agent: its turns run on the host, so no process here
// says whether a tab is busy. The host's report decides, as it does for the Left Bar.
describe('hosted tab state', () => {
	function listWith(sessions: unknown[]) {
		const registered: Record<string, (...args: unknown[]) => any> = {};
		registerSessionCallbacks(
			{
				registerCallbacks: (partial: Record<string, (...args: unknown[]) => any>) =>
					Object.assign(registered, partial),
			} as never,
			{
				sessionsStore: { get: vi.fn(() => sessions) },
				groupsStore: { get: vi.fn(() => []) },
				// A process table with no turn in it: a local tab reads idle.
				getProcessManager: () => ({ get: () => undefined, getAll: () => [] }),
				settingsStore: { get: vi.fn(() => true) },
			} as never
		);
		return {
			states: () =>
				registered.listDesktopSessions().sessions.map((e: any) => [e.agentId, e.tabId, e.state]),
			sessions: () => registered.listDesktopSessions().sessions,
		};
	}

	const hosted = {
		id: 'pointer',
		toolType: 'codex',
		liftedTo: { peer: 'pedtome', agentId: 'host-agent', at: 1 },
		aiTabs: [
			{ id: 'running', state: 'idle', logs: [] },
			{ id: 'done', state: 'busy', logs: [] },
			{ id: 'unknown', state: 'idle', logs: [] },
		],
	};

	beforeEach(() => {
		hostedTabBusy.mockReset();
		hostedTabBusy.mockImplementation((_peer: unknown, _agent: string, tabId: string) =>
			tabId === 'running' ? true : tabId === 'done' ? false : undefined
		);
		mirror.service = { transcript, hostedTabBusy };
	});

	it('reports a hosted tab busy or idle as its host does, and unknown/paused when disconnected', () => {
		const local = {
			id: 'local',
			toolType: 'codex',
			aiTabs: [{ id: 'l1', state: 'busy', logs: [] }],
		};
		const listed = listWith([hosted, local]);
		expect(listed.states()).toEqual([
			['pointer', 'running', 'busy'],
			['pointer', 'done', 'idle'],
			// The host cannot be read: never fall back to local idle state.
			['pointer', 'unknown', 'unknown'],
			['local', 'l1', 'idle'],
		]);
		const disconnected = listed.sessions().find((e: any) => e.tabId === 'unknown');
		expect(disconnected.supervision.busy).toBe(true);
		expect(disconnected.supervision.paused).toBe(true);
		expect(hostedTabBusy).toHaveBeenCalledWith('pedtome', 'host-agent', 'running');
		expect(hostedTabBusy).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 'l1');
	});
});
