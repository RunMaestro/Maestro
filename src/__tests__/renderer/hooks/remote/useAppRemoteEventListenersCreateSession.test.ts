/**
 * Covers the Local Models gateway on the `create_session` path in
 * useAppRemoteEventListeners - where `maestro-cli create-agent --gateway-url`
 * lands. The CLI checks the URL first; the renderer checks it again against the
 * provider, because a direct WebSocket caller skips the CLI. A refused gateway
 * refuses the create: dropping it would make an agent the caller did not ask for.
 *
 * Also covers the rest of `maestro:remoteCreateSession` (the renderer side of
 * `maestro-cli create-agent` and `duplicate-agent`: the agent is saved before
 * its id is handed back) and `maestro:createWorktreeSession`.
 */
import { renderHook, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { useAppRemoteEventListeners } from '../../../../renderer/hooks/remote/useAppRemoteEventListeners';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { selectSessionById, useSessionStore } from '../../../../renderer/stores/sessionStore';
import { spawnWorktreeAgentAndDispatch } from '../../../../renderer/utils/worktreeSpawn';
import { registerSessionPersistenceFlush } from '../../../../renderer/services/sessionPersistenceFlush';
import { applyDefaultAgentTokenProxy } from '../../../../renderer/services/agentGateway';
import type { Session } from '../../../../renderer/types';

vi.mock('../../../../renderer/stores/sessionStore', () => ({
	useSessionStore: Object.assign(vi.fn(), { getState: vi.fn(() => ({})) }),
	selectSessionById: vi.fn(),
}));
vi.mock('../../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: Object.assign(vi.fn(), { getState: vi.fn(() => ({})) }),
}));
vi.mock('../../../../renderer/hooks/batch/batchUtils', () => ({ DEFAULT_BATCH_PROMPT: '' }));
vi.mock('../../../../renderer/services/agentGateway', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/services/agentGateway')>()),
	applyDefaultAgentTokenProxy: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../renderer/services/git', () => ({
	gitService: { isRepo: vi.fn().mockResolvedValue(false) },
}));
vi.mock('../../../../renderer/utils/worktreeSpawn', () => ({
	spawnWorktreeAgentAndDispatch: vi.fn(),
}));
vi.mock('../../../../renderer/stores/notificationStore', () => ({ notifyToast: vi.fn() }));
vi.mock('../../../../renderer/utils/browserTabPersistence', () => ({
	getBrowserTabPartition: () => 'persist:test',
}));

const respond = vi.fn();
const worktreeAck = vi.fn();
const setMany = vi.fn();

/**
 * Mount the hook. By default the store mock tracks what `setSessions` writes,
 * so a later `getState()` reads it; `trackStore: false` leaves the store mock
 * to the test.
 */
function setup({ current = [] as Session[], trackStore = true } = {}) {
	const initial = useSessionStore.getState();
	let sessions = initial.sessions ?? [];
	const setSessions = vi.fn((update: Session[] | ((prev: Session[]) => Session[])) => {
		sessions = typeof update === 'function' ? update(sessions) : update;
	});
	if (trackStore) {
		vi.mocked(useSessionStore.getState).mockImplementation(
			() => ({ ...initial, sessions, setSessions }) as never
		);
	}
	renderHook(() =>
		useAppRemoteEventListeners({
			sessionsRef: { current },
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

/** The agent the handler added, from the updater it handed setSessions. */
function createdSession(setSessions: ReturnType<typeof vi.fn>): Session {
	const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
	return updater([])[0];
}

function dispatchCreate(toolType: string, config?: Record<string, unknown>, groupId?: string) {
	window.dispatchEvent(
		new CustomEvent('maestro:remoteCreateSession', {
			detail: {
				name: 'CLI Agent',
				toolType,
				cwd: '/tmp/project',
				groupId,
				config,
				responseChannel: 'ch',
				background: true,
			},
		})
	);
}

/** Let the handler's awaited lookups, persist and response settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	vi.clearAllMocks();
	setMany.mockReset().mockResolvedValue(undefined);
	respond.mockReset();
	worktreeAck.mockReset();
	vi.mocked(useSessionStore.getState).mockReturnValue({ sessions: [], groups: [] } as never);
	(window as any).maestro = {
		agents: { get: vi.fn(async (id: string) => ({ id })) },
		process: {
			sendRemoteCreateSessionResponse: respond,
			sendRemoteCreateWorktreeSessionResponse: worktreeAck,
		},
		sessions: { setMany },
		stats: { recordSessionCreated: vi.fn() },
	};
});

describe('maestro:remoteCreateSession gateway', () => {
	it('persists the routed record before replying, without overwriting it with the create snapshot', async () => {
		setup();
		vi.mocked(applyDefaultAgentTokenProxy).mockImplementationOnce(async (id) => {
			const store = useSessionStore.getState();
			store.setSessions((sessions) =>
				sessions.map((session) =>
					session.id === id
						? {
								...session,
								gatewayUrl: 'http://127.0.0.1:48123/anthropic',
								tokenProxyMode: 'compress',
							}
						: session
				)
			);
		});
		dispatchCreate('claude-code');
		await flush();
		expect(setMany).toHaveBeenLastCalledWith(
			[
				expect.objectContaining({
					gatewayUrl: 'http://127.0.0.1:48123/anthropic',
					tokenProxyMode: 'compress',
				}),
			],
			[]
		);
		expect(respond).toHaveBeenCalledWith(
			'ch',
			expect.objectContaining({ sessionId: expect.any(String) })
		);
		expect(setMany.mock.invocationCallOrder[0]).toBeLessThan(respond.mock.invocationCallOrder[0]);
	});
	it('stores the normalized gateway on the new agent, with no proxy mode', async () => {
		const { setSessions } = setup();

		dispatchCreate('claude-code', { gatewayUrl: 'http://127.0.0.1:8787/' });
		await flush();

		const session = createdSession(setSessions);
		expect(session.gatewayUrl).toBe('http://127.0.0.1:8787');
		expect(session.tokenProxyMode).toBeUndefined();
		expect(respond).toHaveBeenCalledWith('ch', {
			sessionId: session.id,
			seededFromGroup: null,
			skipped: [],
		});
	});

	it('creates the agent with no gateway when none was sent', async () => {
		const { setSessions } = setup();

		dispatchCreate('codex');
		await flush();

		expect(createdSession(setSessions).gatewayUrl).toBeUndefined();
	});

	it('refuses the create when the provider cannot use a gateway', async () => {
		const { setSessions } = setup();

		dispatchCreate('copilot-cli', { gatewayUrl: 'http://127.0.0.1:8787' });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(setMany).not.toHaveBeenCalled();
		expect(respond).toHaveBeenCalledWith('ch', null);
	});

	it('refuses the create when the gateway is not a string', async () => {
		const { setSessions } = setup();

		dispatchCreate('claude-code', { gatewayUrl: 8787 });
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(respond).toHaveBeenCalledWith('ch', null);
	});
});

describe('maestro:remoteCreateSession Run on', () => {
	const OLLAMA = {
		id: 'ep-ollama',
		name: 'Ollama',
		kind: 'ollama',
		baseUrl: 'http://127.0.0.1:11434',
		enabled: true,
	};
	const QWEN = {
		type: 'source',
		endpointId: OLLAMA.id,
		model: 'qwen3:latest',
		contextTokens: 65_536,
	};

	beforeEach(() => {
		vi.mocked(useSettingsStore.getState).mockReturnValue({
			localModelEndpoints: [OLLAMA],
		} as never);
	});
	afterEach(() => {
		vi.mocked(useSettingsStore.getState).mockReturnValue({} as never);
	});

	it('stores the target on the new agent and flushes it to main', async () => {
		const { setSessions } = setup();

		dispatchCreate('claude-code', { runOn: QWEN });
		await flush();

		const session = createdSession(setSessions);
		expect(session.runOn).toEqual(QWEN);
		// The launch reads the target from main's store.
		expect(setMany).toHaveBeenCalledWith([expect.objectContaining({ runOn: QWEN })], []);
		expect(respond).toHaveBeenCalledWith('ch', {
			sessionId: session.id,
			seededFromGroup: null,
			skipped: [],
		});
	});

	it.each([[undefined], [{ type: 'provider' }]])(
		'creates the agent on its provider for %j: no target is stored',
		async (runOn) => {
			const { setSessions } = setup();

			dispatchCreate('claude-code', runOn ? { runOn } : undefined);
			await flush();

			expect(createdSession(setSessions)).not.toHaveProperty('runOn');
		}
	);

	it.each([
		['a provider with no recipe', 'gemini-cli', { runOn: QWEN }],
		[
			'a source id that names nothing',
			'claude-code',
			{ runOn: { ...QWEN, endpointId: 'ep-typo' } },
		],
		['a target with no model', 'claude-code', { runOn: { type: 'source', endpointId: OLLAMA.id } }],
		[
			'a context under the agent minimum',
			'claude-code',
			{ runOn: { ...QWEN, contextTokens: 8192 } },
		],
		['a target that is not an object', 'claude-code', { runOn: 'ep-ollama:qwen3' }],
		[
			'a gateway beside a source target',
			'claude-code',
			{ runOn: QWEN, gatewayUrl: 'http://127.0.0.1:8787' },
		],
	])('refuses the create for %s: no agent is made', async (_name, toolType, config) => {
		const { setSessions } = setup();

		dispatchCreate(toolType, config);
		await flush();

		expect(setSessions).not.toHaveBeenCalled();
		expect(setMany).not.toHaveBeenCalled();
		expect(respond).toHaveBeenCalledWith('ch', null);
	});
});

describe('maestro:remoteCreateSession group defaults', () => {
	const GROUP = {
		id: 'group-1',
		name: 'Work',
		emoji: '💼',
		collapsed: false,
		defaults: {
			toolType: 'claude-code',
			customModel: 'opus',
			nudgeMessage: 'Be brief.',
			customEnvVars: { CLAUDE_CONFIG_DIR: '~/.work', SHARED: 'group' },
			customEnvVarsDisabled: { DEBUG: '1' },
			systemOneOptOut: true,
			peerAgents: [{ agentId: 'peer-1', canConsult: true }],
		},
	};

	beforeEach(() => {
		vi.mocked(useSessionStore.getState).mockReturnValue({ groups: [GROUP], sessions: [] } as never);
	});
	afterEach(() => {
		vi.mocked(useSessionStore.getState).mockReturnValue({} as never);
	});

	it('starts the agent from the group, and reports the group', async () => {
		const { setSessions } = setup();

		dispatchCreate('claude-code', undefined, 'group-1');
		await flush();

		const session = createdSession(setSessions);
		expect(session).toMatchObject({
			groupId: 'group-1',
			customModel: 'opus',
			nudgeMessage: 'Be brief.',
			customEnvVars: { CLAUDE_CONFIG_DIR: '~/.work', SHARED: 'group' },
			customEnvVarsDisabled: { DEBUG: '1' },
			systemOneOptOut: true,
			peerAgents: [{ agentId: 'peer-1', canConsult: true }],
		});
		expect(respond).toHaveBeenCalledWith('ch', {
			sessionId: session.id,
			seededFromGroup: 'group-1',
			skipped: [],
		});
	});

	it('lets a flag beat the group, key by key for environment variables', async () => {
		const { setSessions } = setup();

		dispatchCreate(
			'claude-code',
			{ customModel: 'sonnet', customEnvVars: { SHARED: 'flag' } },
			'group-1'
		);
		await flush();

		const session = createdSession(setSessions);
		expect(session.customModel).toBe('sonnet');
		expect(session.customEnvVars).toEqual({ CLAUDE_CONFIG_DIR: '~/.work', SHARED: 'flag' });
		expect(session.nudgeMessage).toBe('Be brief.');
	});

	it('does not hand a provider-bound default to another provider', async () => {
		const { setSessions } = setup();

		dispatchCreate('codex', undefined, 'group-1');
		await flush();

		const session = createdSession(setSessions);
		expect(session).not.toHaveProperty('customModel');
		expect(session.nudgeMessage).toBe('Be brief.');
	});

	it('creates a bare agent in the group for seedFromGroup: false', async () => {
		const { setSessions } = setup();

		dispatchCreate('claude-code', { seedFromGroup: false }, 'group-1');
		await flush();

		const session = createdSession(setSessions);
		expect(session.groupId).toBe('group-1');
		expect(session).not.toHaveProperty('customModel');
		expect(session).not.toHaveProperty('peerAgents');
		expect(respond).toHaveBeenCalledWith('ch', {
			sessionId: session.id,
			seededFromGroup: null,
			skipped: [],
		});
	});

	it('seeds nothing from a group that holds no defaults', async () => {
		vi.mocked(useSessionStore.getState).mockReturnValue({
			groups: [{ ...GROUP, defaults: undefined }],
			sessions: [],
		} as never);
		const { setSessions } = setup();

		dispatchCreate('claude-code', undefined, 'group-1');
		await flush();

		expect(createdSession(setSessions)).not.toHaveProperty('customModel');
		expect(respond).toHaveBeenCalledWith('ch', expect.objectContaining({ seededFromGroup: null }));
	});
});

async function create(toolType: string, config: Record<string, unknown>): Promise<Session> {
	const { setSessions } = setup();
	dispatchCreate(toolType, config);
	await flush();
	expect(respond).toHaveBeenCalledWith(
		'ch',
		expect.objectContaining({ sessionId: expect.any(String) })
	);
	return createdSession(setSessions);
}

// `create-worktree` reaches the same hook. The shared spawn helper adds the child
// to the store and returns its id; nothing saved it before the id went back.
describe('maestro:createWorktreeSession', () => {
	const parent = { id: 'parent', name: 'Lead', cwd: '/repo' } as Session;
	const child = {
		id: 'child',
		name: 'feature/x',
		cwd: '/repo-wt',
		parentSessionId: 'parent',
	} as Session;

	/** The store holds `before`; the spawn adds the child and answers with its id. */
	function spawnAddsChild(before: Session[]) {
		let sessions = before;
		vi.mocked(useSessionStore.getState).mockImplementation(() => ({ sessions }) as never);
		vi.mocked(selectSessionById).mockImplementation(
			((id: string) => (state: { sessions: Session[] }) =>
				state.sessions.find((s) => s.id === id)) as never
		);
		vi.mocked(spawnWorktreeAgentAndDispatch).mockImplementation(async () => {
			if (!sessions.includes(child)) sessions = [...sessions, child];
			return child.id;
		});
	}

	/** Ask once. `mount: false` asks the hook an earlier call mounted, as a retry does. */
	async function createWorktree({ mount = true } = {}) {
		if (mount) setup({ current: [parent], trackStore: false });
		window.dispatchEvent(
			new CustomEvent('maestro:createWorktreeSession', {
				detail: {
					parentSessionId: 'parent',
					config: { branchName: 'feature/x' },
					responseChannel: 'wt',
					background: true,
				},
			})
		);
		await waitFor(() => expect(worktreeAck).toHaveBeenCalled());
	}

	it('saves a new worktree agent before it hands back its id', async () => {
		spawnAddsChild([parent]);
		const order: string[] = [];
		vi.mocked(window.maestro.sessions.setMany).mockImplementation(async () => {
			order.push('saved');
			return true;
		});
		worktreeAck.mockImplementation(() => order.push('answered'));

		await createWorktree();

		expect(window.maestro.sessions.setMany).toHaveBeenCalledWith([child], [], [child]);
		expect(order).toEqual(['saved', 'answered']);
		expect(worktreeAck).toHaveBeenCalledWith('wt', { success: true, sessionId: 'child' });
	});

	// The worktree and the agent exist and a retry reuses them, so every way the
	// save can fail gets the one answer that names the agent to check. A bare
	// error message would leave the caller with no id.
	it.each(['is refused', 'throws', 'cannot start because the tracked flush throws'])(
		'answers "created but not saved", with the id, when the save %s',
		async (failure) => {
			spawnAddsChild([parent]);
			const save = vi.mocked(window.maestro.sessions.setMany);
			if (failure === 'is refused') save.mockResolvedValueOnce(false);
			if (failure === 'throws') save.mockRejectedValueOnce(new Error('write failed'));
			registerSessionPersistenceFlush(
				failure.includes('flush')
					? async () => {
							throw new Error('flush failed');
						}
					: null
			);
			try {
				await createWorktree();
			} finally {
				registerSessionPersistenceFlush(null);
			}

			expect(worktreeAck).toHaveBeenCalledTimes(1);
			expect(worktreeAck).toHaveBeenCalledWith('wt', {
				success: false,
				error:
					'Worktree agent child was created but is not saved yet. Check that ID before retrying.',
			});
		}
	);

	// Being in the store does not make a child saved: the first request below
	// leaves it there with its save refused, and the retry reuses it.
	it('saves again on the retry after a refused save, and only then reports success', async () => {
		spawnAddsChild([parent]);
		const save = vi.mocked(window.maestro.sessions.setMany);
		save.mockResolvedValueOnce(false);
		await createWorktree();
		expect(worktreeAck).toHaveBeenLastCalledWith('wt', expect.objectContaining({ success: false }));

		worktreeAck.mockClear();
		save.mockResolvedValueOnce(true);
		await createWorktree({ mount: false });

		expect(save).toHaveBeenCalledTimes(2);
		expect(save).toHaveBeenLastCalledWith([child], [], [child]);
		expect(worktreeAck).toHaveBeenCalledWith('wt', { success: true, sessionId: 'child' });
	});

	// The child is its own baseline: "this window changed nothing". With no
	// baseline the save would replace the stored record whole, and a rename
	// another window saved a moment ago would be lost to this window's older copy.
	it('confirms a child an earlier run left in the worktree without changing what is stored', async () => {
		spawnAddsChild([parent, child]);

		await createWorktree();

		expect(window.maestro.sessions.setMany).toHaveBeenCalledWith([child], [], [child]);
		expect(worktreeAck).toHaveBeenCalledWith('wt', { success: true, sessionId: 'child' });
	});

	// The tracked flush first, so the direct save that confirms the child writes
	// what the persistence hook already holds as its baseline.
	it('flushes tracked changes before the save that confirms the child', async () => {
		spawnAddsChild([parent]);
		const order: string[] = [];
		const flush = vi.fn(async () => {
			order.push('flushed');
		});
		registerSessionPersistenceFlush(flush);
		try {
			vi.mocked(window.maestro.sessions.setMany).mockImplementation(async () => {
				order.push('saved');
				return true;
			});

			await createWorktree();

			expect(order).toEqual(['flushed', 'saved']);
			expect(flush).toHaveBeenCalledWith([parent, child]);
		} finally {
			registerSessionPersistenceFlush(null);
		}
	});
});

/** Dispatch one create and wait for its answer. */
async function createWorker(config?: Record<string, unknown>) {
	const { setSessions } = setup();
	window.dispatchEvent(
		new CustomEvent('maestro:remoteCreateSession', {
			detail: {
				name: 'Worker',
				toolType: 'codex',
				cwd: '/p',
				config,
				responseChannel: 'ch',
				background: true,
			},
		})
	);
	await waitFor(() => expect(respond).toHaveBeenCalled());
	return { setSessions: setSessions as Mock, id: respond.mock.calls[0][1]?.sessionId as string };
}

describe('maestro:remoteCreateSession', () => {
	// The host names the agent before it asks, so a reply it never receives can
	// still say which agent to look for.
	it('creates the agent under the id the host chose', async () => {
		const { setSessions } = await createWorker({ newAgentId: 'host-chosen' });

		expect(respond).toHaveBeenCalledWith(
			'ch',
			expect.objectContaining({ sessionId: 'host-chosen' })
		);
		expect(window.maestro.sessions.setMany).toHaveBeenCalledWith(
			[expect.objectContaining({ id: 'host-chosen' })],
			[]
		);
		const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
		expect(updater([])[0].id).toBe('host-chosen');
	});

	it.each([undefined, '', 7, { id: 'x' }])(
		'makes its own id when the host sent %j',
		async (newAgentId) => {
			const { id } = await createWorker({ newAgentId });
			expect(id).toEqual(expect.any(String));
			expect(id).not.toBe('');
			expect(id).not.toBe(newAgentId);
		}
	);

	it('saves the agent before it shows it or hands back its id', async () => {
		const order: string[] = [];
		vi.mocked(window.maestro.sessions.setMany).mockImplementation(async () => {
			order.push('saved');
			return true;
		});
		respond.mockImplementation(() => order.push('answered'));
		const { setSessions } = setup();
		setSessions.mockImplementation(() => order.push('shown'));
		window.dispatchEvent(
			new CustomEvent('maestro:remoteCreateSession', {
				detail: { name: 'Worker', toolType: 'codex', cwd: '/p', responseChannel: 'ch' },
			})
		);

		await waitFor(() => expect(respond).toHaveBeenCalled());
		expect(order).toEqual(['saved', 'shown', 'answered']);
	});

	// The save's own lifecycle broadcast can add the agent to the list first.
	it('does not list the agent twice when the save already delivered it', async () => {
		const { setSessions, id } = await createWorker();

		const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
		const delivered = [{ id } as Session];
		expect(updater(delivered)).toBe(delivered);
	});

	it.each(['refused', 'rejected'])(
		'does not publish an agent when the save is %s',
		async (failure) => {
			const { setSessions } = setup();
			const save = vi.mocked(window.maestro.sessions.setMany);
			if (failure === 'refused') save.mockResolvedValueOnce(false);
			else save.mockRejectedValueOnce(new Error('write failed'));
			window.dispatchEvent(
				new CustomEvent('maestro:remoteCreateSession', {
					detail: {
						name: 'Worker',
						toolType: 'codex',
						cwd: '/p',
						responseChannel: 'ch',
						background: true,
					},
				})
			);
			await waitFor(() => expect(respond).toHaveBeenCalled());
			expect(respond).toHaveBeenCalledWith('ch', null);
			expect(setSessions).not.toHaveBeenCalled();
			expect(window.maestro.stats.recordSessionCreated).not.toHaveBeenCalled();
		}
	);

	it('stores the duplicate fields and stamps the fresh Claude mode', async () => {
		const agent = await create('claude-code', {
			additionalDirectories: [{ path: '/shared', read: true, write: false }],
			enableMaestroP: true,
			maestroPMode: 'interactive',
			maestroPPath: '/opt/maestro-p',
			retryOnAvailabilityErrors: false,
			retryOnTokenExhaustion: true,
		});

		expect(agent).toMatchObject({
			additionalDirectories: [{ path: '/shared', read: true, write: false }],
			enableMaestroP: true,
			maestroPMode: 'interactive',
			maestroPPath: '/opt/maestro-p',
			retryOnAvailabilityErrors: false,
			retryOnTokenExhaustion: true,
			claudeInteractive: { mode: 'api', modeReason: 'auto' },
		});
	});

	it('keeps an explicit Adaptive Mode off and drops its refinements', async () => {
		const agent = await create('claude-code', {
			enableMaestroP: false,
			maestroPMode: 'interactive',
			maestroPPath: '/opt/maestro-p',
		});

		expect(agent.enableMaestroP).toBe(false);
		expect(agent.maestroPMode).toBeUndefined();
		expect(agent.maestroPPath).toBeUndefined();
	});

	it('stores both valid Codex transports and omits unset defaults, like createNewSession()', async () => {
		const optedIn = await create('codex', {
			codexAutoResetOnExhaustion: true,
			codexTransport: 'app-server',
		});
		expect(optedIn).toMatchObject({
			codexAutoResetOnExhaustion: true,
			codexTransport: 'app-server',
		});
		expect(optedIn.claudeInteractive).toBeUndefined();

		respond.mockClear();
		const explicitExec = await create('codex', {
			codexAutoResetOnExhaustion: false,
			codexTransport: 'exec',
		});
		expect('codexAutoResetOnExhaustion' in explicitExec).toBe(false);
		expect(explicitExec.codexTransport).toBe('exec');

		respond.mockClear();
		const defaults = await create('codex', {});
		expect('codexTransport' in defaults).toBe(false);
	});
});
