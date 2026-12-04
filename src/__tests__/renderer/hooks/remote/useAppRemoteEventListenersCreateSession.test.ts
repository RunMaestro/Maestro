/**
 * Covers `maestro:remoteCreateSession` in useAppRemoteEventListeners - the
 * renderer side of `maestro-cli create-agent` and `duplicate-agent`.
 *
 * `duplicate-agent` sends the New Agent modal's remaining fields through this
 * one create path; they must land on the agent the way createNewSession()
 * stores them, or a scripted copy differs from a Duplicate... copy.
 */
import { renderHook, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { useAppRemoteEventListeners } from '../../../../renderer/hooks/remote/useAppRemoteEventListeners';
import type { Session } from '../../../../renderer/types';
import { selectSessionById, useSessionStore } from '../../../../renderer/stores/sessionStore';
import { spawnWorktreeAgentAndDispatch } from '../../../../renderer/utils/worktreeSpawn';
import { registerSessionPersistenceFlush } from '../../../../renderer/services/sessionPersistenceFlush';

vi.mock('../../../../renderer/stores/sessionStore', () => ({
	useSessionStore: Object.assign(vi.fn(), { getState: vi.fn(() => ({})) }),
	selectSessionById: vi.fn(),
}));
vi.mock('../../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: Object.assign(vi.fn(), { getState: vi.fn(() => ({})) }),
}));
vi.mock('../../../../renderer/hooks/batch/batchUtils', () => ({ DEFAULT_BATCH_PROMPT: '' }));
vi.mock('../../../../renderer/services/git', () => ({
	gitService: { isRepo: vi.fn(async () => false) },
}));
vi.mock('../../../../renderer/utils/worktreeSpawn', () => ({
	spawnWorktreeAgentAndDispatch: vi.fn(),
}));
vi.mock('../../../../renderer/stores/notificationStore', () => ({ notifyToast: vi.fn() }));
vi.mock('../../../../renderer/utils/browserTabPersistence', () => ({
	getBrowserTabPartition: () => 'persist:test',
}));
vi.mock('../../../../renderer/utils/ids', () => ({ generateId: () => 'new-id' }));

const ack = vi.fn();
const worktreeAck = vi.fn();

function setup(sessions: Session[] = []) {
	const setSessions = vi.fn();
	renderHook(() =>
		useAppRemoteEventListeners({
			sessionsRef: { current: sessions },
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

async function create(toolType: string, config: Record<string, unknown>): Promise<Session> {
	const { setSessions } = setup();
	window.dispatchEvent(
		new CustomEvent('maestro:remoteCreateSession', {
			detail: {
				name: 'Copy',
				toolType,
				cwd: '/p',
				config,
				responseChannel: 'ch',
				background: true,
			},
		})
	);
	await waitFor(() => expect(ack).toHaveBeenCalledWith('ch', { sessionId: 'new-id' }));
	const updater = (setSessions as Mock).mock.calls[0][0] as (prev: Session[]) => Session[];
	return updater([])[0];
}

beforeEach(() => {
	vi.clearAllMocks();
	(window as any).maestro = {
		agents: { get: vi.fn(async (id: string) => ({ id })) },
		stats: { recordSessionCreated: vi.fn() },
		sessions: { setMany: vi.fn(async () => undefined) },
		process: {
			sendRemoteCreateSessionResponse: ack,
			sendRemoteCreateWorktreeSessionResponse: worktreeAck,
		},
	};
});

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
		if (mount) setup([parent]);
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
	await waitFor(() => expect(ack).toHaveBeenCalled());
	return { setSessions: setSessions as Mock };
}

describe('maestro:remoteCreateSession', () => {
	// The host names the agent before it asks, so a reply it never receives can
	// still say which agent to look for.
	it('creates the agent under the id the host chose', async () => {
		const { setSessions } = await createWorker({ newAgentId: 'host-chosen' });

		expect(ack).toHaveBeenCalledWith('ch', { sessionId: 'host-chosen' });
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
			await createWorker({ newAgentId });
			expect(ack).toHaveBeenCalledWith('ch', { sessionId: 'new-id' });
		}
	);

	it('saves the agent before it shows it or hands back its id', async () => {
		const order: string[] = [];
		vi.mocked(window.maestro.sessions.setMany).mockImplementation(async () => {
			order.push('saved');
			return true;
		});
		ack.mockImplementation(() => order.push('answered'));
		const { setSessions } = setup();
		setSessions.mockImplementation(() => order.push('shown'));
		window.dispatchEvent(
			new CustomEvent('maestro:remoteCreateSession', {
				detail: { name: 'Worker', toolType: 'codex', cwd: '/p', responseChannel: 'ch' },
			})
		);

		await waitFor(() => expect(ack).toHaveBeenCalled());
		expect(order).toEqual(['saved', 'shown', 'answered']);
	});

	// The save's own lifecycle broadcast can add the agent to the list first.
	it('does not list the agent twice when the save already delivered it', async () => {
		const { setSessions } = await createWorker();

		const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
		const delivered = [{ id: 'new-id' } as Session];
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
			await waitFor(() => expect(ack).toHaveBeenCalled());
			expect(ack).toHaveBeenCalledWith('ch', null);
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

		ack.mockClear();
		const explicitExec = await create('codex', {
			codexAutoResetOnExhaustion: false,
			codexTransport: 'exec',
		});
		expect('codexAutoResetOnExhaustion' in explicitExec).toBe(false);
		expect(explicitExec.codexTransport).toBe('exec');

		ack.mockClear();
		const defaults = await create('codex', {});
		expect('codexTransport' in defaults).toBe(false);
	});
});
