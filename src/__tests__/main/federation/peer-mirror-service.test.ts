/**
 * Tests for the desktop's peer mirror service: sequential connects, failures as peer state,
 * event pushes with turn coalescing, reconcile on remote edits, wake reload, reconnect, stop, and
 * `act()`, the input path to a mirrored agent, and `hostClient()`, the client Move to Host borrows
 * (FED-SSH-06).
 * The SSH forward and the host client are stood in for; nothing here dials.
 */

import * as os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	MIRROR_ACT_RECONNECT_WAIT_MS,
	MIRROR_IDLE_REDIAL_MAX_MS,
	MIRROR_ACT_PROBE_COOLDOWN_MS,
	MIRROR_TURN_COALESCE_MS,
	MIRROR_UNANNOUNCED_HISTORY_TTL_MS,
	MIRROR_HISTORY_PUSH_MERGE_MS,
	PeerMirrorService,
	type PeerMirrorServiceDeps,
} from '../../../main/federation/peer-mirror-service';
import { holdShellRunEnv } from '../../../main/utils/shell-run-env';
import type { MirrorEvent, MirrorPush } from '../../../shared/maestro-lib/client/peer-mirror';
import { STREAM_FLUSH_INTERVAL_MS } from '../../../shared/streamFlushInterval';
import {
	SshForwardError,
	type SshForwardLease,
	type SshForwardState,
} from '../../../shared/maestro-lib/client/ssh-forward';
import type {
	ClientResult,
	ConnectionState,
	MaestroClient,
	MaestroEvent,
	QueuedTurn,
} from '../../../shared/maestro-lib/client/types';
import type { AgentRecord } from '../../../shared/maestro-lib/store/records';
import type { SshRemoteConfig } from '../../../shared/types';
import { logger } from '../../../main/utils/logger';

const remoteOf = (id: string, overrides: Partial<SshRemoteConfig> = {}): SshRemoteConfig => ({
	id,
	name: id,
	host: `${id}.example.com`,
	port: 22,
	username: 'pedram',
	privateKeyPath: '',
	enabled: true,
	federation: true,
	...overrides,
});

const ENDPOINT = { port: 50123, remotePort: 41234, token: 't', cliSecret: 's', pid: 1 };
const agent = (id: string, tabs = ['t1']): AgentRecord => ({
	id,
	name: id,
	toolType: 'claude-code',
	aiTabs: tabs.map((tabId) => ({ id: tabId })),
});

/** Let every queued promise settle. */
async function settle(): Promise<void> {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

interface FakeHost {
	remoteId: string;
	lease: SshForwardLease & { release: ReturnType<typeof vi.fn>; restart: ReturnType<typeof vi.fn> };
	emitLease(state: SshForwardState): void;
	client: MaestroClient;
	emit(event: MaestroEvent): void;
	setState(state: ConnectionState): void;
	setAgents(agents: AgentRecord[]): void;
	connect: ReturnType<typeof vi.fn>;
	reconnect: ReturnType<typeof vi.fn>;
	list: ReturnType<typeof vi.fn>;
	transcript: ReturnType<typeof vi.fn>;
	/** `turns.queue.list`: answers what `setQueue` holds for the agent. */
	queueList: ReturnType<typeof vi.fn>;
	setQueue(agentId: string, items: QueuedTurn[]): void;
	/** `history.list`: one USER entry per call, its id counting the reads. */
	historyList: ReturnType<typeof vi.fn>;
	/** `history.remove`: an edit of the host's own History. */
	historyRemove: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
	/** Resolve the forward's `ready()`; until then a connect waits. */
	open(): void;
	fail(error: Error): void;
}

function fakeHost(remoteId: string, options: { manualReady?: boolean } = {}): FakeHost {
	const leaseListeners = new Set<(state: SshForwardState) => void>();
	const eventListeners = new Set<(event: MaestroEvent) => void>();
	let state: ConnectionState = 'idle';
	let agents: AgentRecord[] = [agent(`${remoteId}-a1`)];
	let resolveReady!: (value: typeof ENDPOINT) => void;
	let rejectReady!: (error: Error) => void;
	const ready = options.manualReady
		? new Promise<typeof ENDPOINT>((resolve, reject) => {
				resolveReady = resolve;
				rejectReady = reject;
			})
		: Promise.resolve(ENDPOINT);
	const emit = (event: MaestroEvent) => eventListeners.forEach((l) => l(event));
	const lease = {
		remoteId,
		state: () => ({ status: 'up', endpoint: ENDPOINT }) as SshForwardState,
		ready: () => ready,
		onChange: (listener: (s: SshForwardState) => void) => {
			leaseListeners.add(listener);
			return () => leaseListeners.delete(listener);
		},
		restart: vi.fn(),
		release: vi.fn(async () => undefined),
	};
	const connect = vi.fn(async (): Promise<ClientResult<unknown>> => {
		state = 'connected';
		emit({ type: 'host.connected', host: { kind: 'headless', label: 'h' }, resumed: false });
		emit({ type: 'snapshot', agents, groups: [] });
		return { ok: true, value: {} };
	});
	const reconnect = vi.fn(async (): Promise<ClientResult<unknown>> => {
		state = 'connected';
		return { ok: true, value: {} };
	});
	const list = vi.fn(async () => ({ ok: true, value: agents }));
	const transcript = vi.fn(async () => ({
		ok: true,
		value: [{ id: 'e1', timestamp: 1, source: 'user', text: 'hi' }],
	}));
	const queues = new Map<string, QueuedTurn[]>();
	const queueList = vi.fn(async (agentId: string) => ({
		ok: true,
		value: queues.get(agentId) ?? [],
	}));
	let historyReads = 0;
	const historyList = vi.fn(async () => ({
		ok: true,
		value: [
			{ id: `h${++historyReads}`, type: 'USER', timestamp: 1, summary: 's', projectPath: '/p' },
		],
	}));
	const historyRemove = vi.fn(async () => ({ ok: true, value: { removed: true } }));
	const close = vi.fn(async () => undefined);
	const client = {
		connection: { connect, reconnect, close, state: () => state },
		agents: { list },
		groups: { list: vi.fn(async () => ({ ok: true, value: [] })) },
		tabs: { transcript },
		turns: { queue: { list: queueList } },
		history: { list: historyList, remove: historyRemove },
		events: {
			subscribe: (listener: (event: MaestroEvent) => void) => {
				eventListeners.add(listener);
				return () => eventListeners.delete(listener);
			},
		},
	} as unknown as MaestroClient;
	return {
		remoteId,
		lease: lease as unknown as FakeHost['lease'],
		emitLease: (s) => leaseListeners.forEach((l) => l(s)),
		client,
		emit,
		setState: (s) => (state = s),
		setAgents: (next) => (agents = next),
		connect,
		reconnect,
		list,
		transcript,
		queueList,
		setQueue: (agentId, items) => queues.set(agentId, items),
		historyList,
		historyRemove,
		close,
		open: () => resolveReady(ENDPOINT),
		fail: (error) => rejectReady(error),
	};
}

function harness(
	remotes: SshRemoteConfig[],
	hosts: Record<string, FakeHost>,
	extra: Partial<PeerMirrorServiceDeps> = {}
) {
	const pushes: MirrorPush[] = [];
	const timers: Array<() => void> = [];
	let remotesNow = remotes;
	let onRemotesChange: (() => void) | undefined;
	const leaseFor = new Map<SshForwardLease, string>();
	const deps: PeerMirrorServiceDeps = {
		readRemotes: () => remotesNow,
		watchRemotes: (cb) => {
			onRemotesChange = cb;
			return () => (onRemotesChange = undefined);
		},
		acquireForward: vi.fn((remote: SshRemoteConfig) => {
			const host = hosts[remote.id];
			leaseFor.set(host.lease, remote.id);
			return host.lease;
		}),
		createClient: vi.fn(() => {
			// The client belongs to the remote whose forward was acquired last.
			const lastRemote = [...leaseFor.values()].pop() as string;
			return hosts[lastRemote].client;
		}),
		push: (payload) => pushes.push(payload),
		reset: vi.fn(),
		now: () => 1000,
		setTimer: (cb) => {
			timers.push(cb);
			return timers.length;
		},
		clearTimer: () => undefined,
		...extra,
	};
	const service = new PeerMirrorService(deps);
	return {
		service,
		deps,
		pushes,
		flushTimers: () => timers.splice(0).forEach((cb) => cb()),
		setRemotes: (next: SshRemoteConfig[]) => {
			remotesNow = next;
			onRemotesChange?.();
		},
		types: (peerId?: string) =>
			pushes.filter((p) => !peerId || p.peerId === peerId).map((p) => p.event.type),
	};
}

describe('PeerMirrorService', () => {
	it('probes every remote except one that opted out, strictly one after another', async () => {
		const a = fakeHost('a', { manualReady: true });
		const b = fakeHost('b', { manualReady: true });
		const off = fakeHost('off');
		const h = harness(
			[
				remoteOf('a'),
				remoteOf('off', { federation: false }),
				remoteOf('b', { federation: undefined }),
			],
			{
				a,
				b,
				off,
			}
		);
		h.service.start();
		await settle();
		// a is dialing; b has not been touched yet.
		expect(h.deps.acquireForward).toHaveBeenCalledTimes(1);
		expect(h.service.peers().map((p) => [p.peerId, p.connection])).toEqual([
			['a', 'connecting'],
			['b', 'connecting'],
		]);
		a.open();
		await settle();
		expect(h.deps.acquireForward).toHaveBeenCalledTimes(2);
		b.open();
		await settle();
		expect(h.service.peers()).toEqual([
			expect.objectContaining({ peerId: 'a', connection: 'connected', agentCount: 1 }),
			expect.objectContaining({ peerId: 'b', connection: 'connected', agentCount: 1 }),
		]);
		expect(h.deps.acquireForward).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'off' }));
	});

	it('says whether the host keeps the run settings, and asks again when it comes back', async () => {
		const a = fakeHost('a');
		const capabilities = vi.fn(async () => ({ ok: true, value: ['agent-run-settings'] }));
		(a.client.connection as unknown as { capabilities: unknown }).capabilities = capabilities;
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		expect(h.service.peers()[0].takesRunSettings).toBe(true);

		// It came back as an older build: its missing settings must not read as cleared ones.
		capabilities.mockResolvedValue({ ok: true, value: [] });
		a.emit({ type: 'host.connected', host: { kind: 'headless', label: 'h' }, resumed: false });
		expect(h.service.peers()[0].takesRunSettings).toBeUndefined();
		await settle();
		expect(h.service.peers()[0].takesRunSettings).toBeUndefined();
	});

	it('answers isRemoteConnected only while the peer on that remote is connected', async () => {
		const a = fakeHost('a', { manualReady: true });
		const h = harness([remoteOf('a')], { a });
		expect(h.service.isRemoteConnected('a')).toBe(false);
		h.service.start();
		await settle();
		expect(h.service.isRemoteConnected('a')).toBe(false);
		a.open();
		await settle();
		expect(h.service.isRemoteConnected('a')).toBe(true);
		expect(h.service.isRemoteConnected('unknown')).toBe(false);
		h.setRemotes([]);
		await settle();
		expect(h.service.isRemoteConnected('a')).toBe(false);
	});

	it('asks the host on a remote for its projects token usage only while that host is connected', async () => {
		const a = fakeHost('a', { manualReady: true });
		const usage = { projects: [{ status: 'unsupported', breakdowns: [], complete: false }] };
		const projectTokens = vi.fn(async () => ({ ok: true, value: usage }));
		(a.client as unknown as { usage: unknown }).usage = { projectTokens };
		const h = harness([remoteOf('a')], { a });
		const projects = [{ provider: 'codex', projectPath: '/srv/app' }];
		h.service.start();
		await settle();
		expect(await h.service.projectTokenUsage('a', projects, 500)).toBeUndefined();
		a.open();
		await settle();
		expect(await h.service.projectTokenUsage('a', projects, 500)).toEqual(usage);
		expect(projectTokens).toHaveBeenCalledWith(projects, { timeoutMs: 500 });
		expect(await h.service.projectTokenUsage('unknown', projects, 500)).toBeUndefined();
		projectTokens.mockResolvedValueOnce({
			ok: false,
			error: { code: 'unsupported', message: 'old', method: 'usage.projectTokens' },
		} as never);
		expect(await h.service.projectTokenUsage('a', projects, 500)).toBeUndefined();
	});

	it('records a host that is down as the peer state with the fix line, and keeps going', async () => {
		const a = fakeHost('a', { manualReady: true });
		const b = fakeHost('b');
		const h = harness([remoteOf('a'), remoteOf('b')], { a, b });
		h.service.start();
		await settle();
		a.fail(new SshForwardError('not-running', 'no host'));
		await settle();
		const [down, up] = h.service.peers();
		expect(down.connection).toBe('host-down');
		expect(down.error).toContain('maestro-cli remote-host start a');
		expect(a.lease.release).toHaveBeenCalled();
		expect(up.connection).toBe('connected');
	});

	it('pushes agent changes at once and coalesces turn chunks per tab', async () => {
		const a = fakeHost('a');
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		h.pushes.length = 0;
		a.emit({
			type: 'turn',
			agentId: 'a-a1',
			tabId: 't1',
			event: { kind: 'text', at: 1, text: 'He' },
		});
		a.emit({
			type: 'turn',
			agentId: 'a-a1',
			tabId: 't1',
			event: { kind: 'text', at: 2, text: 'y' },
		});
		expect(h.pushes).toEqual([]);
		h.flushTimers();
		expect(h.pushes).toEqual([
			{
				peerId: 'a',
				event: {
					type: 'turn',
					agentId: 'a-a1',
					tabId: 't1',
					event: { kind: 'text', at: 1, text: 'Hey' },
				},
				revision: expect.any(Number),
				generation: expect.any(Number),
			},
		]);
		// The cadence a local tab flushes its output at (R34).
		expect(MIRROR_TURN_COALESCE_MS).toBe(STREAM_FLUSH_INTERVAL_MS);

		// A non-turn push flushes the buffered turn first, so order holds.
		h.pushes.length = 0;
		a.emit({
			type: 'turn',
			agentId: 'a-a1',
			tabId: 't1',
			event: { kind: 'text', at: 3, text: '!' },
		});
		a.emit({ type: 'agent.removed', agentId: 'a-a1' });
		expect(h.pushes.map((p) => p.event.type)).toEqual(['turn', 'agent.removed', 'peer.state']);
		expect(h.service.snapshot().peers[0].agents).toEqual([]);
	});

	it('flushes buffered turn chunks before returning snapshot() so reconnect never repeats streamed text', async () => {
		const a = fakeHost('a');
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		h.pushes.length = 0;

		// Emit turn chunks without flushing the coalesce timer yet.
		a.emit({
			type: 'turn',
			agentId: 'a-a1',
			tabId: 't1',
			event: { kind: 'text', at: 1, text: 'Hello' },
		});
		a.emit({
			type: 'turn',
			agentId: 'a-a1',
			tabId: 't1',
			event: { kind: 'text', at: 2, text: ' world' },
		});
		expect(h.pushes).toEqual([]);

		// Calling snapshot() flushes the buffered chunks first so snapshot().revision
		// is at least as high as every already-folded chunk's push revision.
		const snap = h.service.snapshot();
		const turnKey = 'a-a1\u0000t1';
		expect(snap.peers[0].liveTurns[turnKey]?.entries[0]?.text).toBe('Hello world');
		expect(h.pushes).toHaveLength(1);
		expect(h.pushes[0].event).toEqual({
			type: 'turn',
			agentId: 'a-a1',
			tabId: 't1',
			event: { kind: 'text', at: 1, text: 'Hello world' },
		});
		expect(snap.revision).toBeGreaterThanOrEqual(h.pushes[0].revision!);

		// When the coalesce timer fires later, no duplicate push is emitted for the already-folded text.
		const pushesBeforeTimer = h.pushes.length;
		h.flushTimers();
		expect(h.pushes).toHaveLength(pushesBeforeTimer);

		// A subsequent chunk emitted after snapshot() is pushed with a strictly newer revision.
		a.emit({
			type: 'turn',
			agentId: 'a-a1',
			tabId: 't1',
			event: { kind: 'text', at: 3, text: '!' },
		});
		h.flushTimers();
		expect(h.pushes).toHaveLength(pushesBeforeTimer + 1);
		const laterPush = h.pushes[h.pushes.length - 1];
		expect(laterPush.revision!).toBeGreaterThan(snap.revision!);
		expect(laterPush.event).toEqual({
			type: 'turn',
			agentId: 'a-a1',
			tabId: 't1',
			event: { kind: 'text', at: 3, text: '!' },
		});
	});

	// Parity R34: a hosted reply rendered four times as often as a local one (pushes every 50 ms
	// against a local flush every 200 ms), so its tab made more React commits per turn. The same
	// streamed reply now reaches a window as many times as a local tab flushes its output.
	it('pushes a streaming reply as often as a local tab flushes its output (R34)', async () => {
		vi.useFakeTimers();
		try {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a }, { setTimer: (cb, ms) => setTimeout(cb, ms) });
			h.service.start();
			await settle();
			h.pushes.length = 0;
			// A 4 s reply, one chunk every 10 ms.
			const streamMs = 4_000;
			for (let at = 0; at < streamMs; at += 10) {
				a.emit({
					type: 'turn',
					agentId: 'a-a1',
					tabId: 't1',
					event: { kind: 'text', at, text: 'x' },
				});
				vi.advanceTimersByTime(10);
			}
			const turnPushes = h.pushes.filter((p) => p.event.type === 'turn');
			// The flushes a local tab's output batch makes over the same 4 s.
			expect(turnPushes).toHaveLength(streamMs / STREAM_FLUSH_INTERVAL_MS);
			const text = turnPushes
				.map((p) =>
					p.event.type === 'turn' && p.event.event.kind === 'text' ? p.event.event.text : ''
				)
				.join('');
			expect(text).toBe('x'.repeat(streamMs / 10));
		} finally {
			vi.useRealTimers();
		}
	});

	it('a reconnect ends only the Auto Run the host did not replay, after its held frames (#2290)', async () => {
		const runFrame = (completedTasks: number) => ({
			isRunning: true,
			totalTasks: 3,
			completedTasks,
			currentTaskIndex: completedTasks,
			documents: ['phase-1'],
		});
		const runEvent = (agentId: string, completedTasks: number) =>
			({
				type: 'autorun',
				agentId,
				event: { kind: 'state', at: 1, state: null, frame: runFrame(completedTasks) },
			}) as unknown as MaestroEvent;
		const agents = [agent('a-a1'), agent('a-a2')];
		const a = fakeHost('a');
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		a.emit({ type: 'snapshot', agents, groups: [] });
		a.emit(runEvent('a-a1', 1));
		a.emit(runEvent('a-a2', 1));
		a.emit({ type: 'host.lost', reason: 'socket closed' });
		h.pushes.length = 0;
		// The client's order on a reconnect that cannot resume: the snapshot, then (same synchronous
		// run) the frames it held during the attach. The host replays only a-a2's live run.
		a.emit({ type: 'host.connected', host: { kind: 'headless', label: 'h' }, resumed: false });
		a.emit({ type: 'snapshot', agents, groups: [] });
		const beforeReplay = h.pushes.filter((p) => p.event.type === 'agent.autorun');
		a.emit(runEvent('a-a2', 2));
		await settle();
		// Nothing was cleared before the replay landed, and the live run never blinked to finished.
		expect(beforeReplay).toEqual([]);
		const cleared = h.pushes
			.filter((p) => p.event.type === 'agent.autorun')
			.map((p) => p.event as Extract<MirrorEvent, { type: 'agent.autorun' }>)
			.filter((event) => event.state === null)
			.map((event) => event.agentId);
		expect(cleared).toEqual(['a-a1']);
	});

	it('keeps the last known agents when the host or the forward drops', async () => {
		const a = fakeHost('a');
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		a.emit({ type: 'host.lost', reason: 'socket closed' });
		expect(h.service.peers()[0]).toMatchObject({ connection: 'lost', agentCount: 1 });
		a.emitLease({
			status: 'down',
			error: new Error('ssh exited'),
			attempt: 1,
			retryInMs: 1000,
		});
		expect(h.service.peers()[0]).toMatchObject({ connection: 'lost', error: 'ssh exited' });
		expect(h.service.snapshot().peers[0].agents).toHaveLength(1);
	});

	// Automatic Federation starts a host again only for `host-down` (`ensureHost()`): a host that
	// crashed while connected used to read `lost` and stayed down.
	it.each(['not-running', 'host-gone'] as const)(
		'says host-down, whatever the client reports after it, when a connected host is gone (%s)',
		async (code) => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			a.emit({ type: 'host.reconnecting', attempt: 1, delayMs: 100 });
			a.emitLease({
				status: 'down',
				error: new SshForwardError(code, 'No maestro-cli host is running on a.'),
				attempt: 1,
				retryInMs: 1000,
			});
			const hostDown = {
				connection: 'host-down',
				error: 'No maestro-cli host is running on a.',
				agentCount: 1,
			};
			a.emit({ type: 'host.reconnecting', attempt: 2, delayMs: 100 });
			expect(h.service.peers()[0]).toMatchObject(hostDown);
			a.emit({ type: 'host.lost', reason: 'gave up' });
			expect(h.service.peers()[0]).toMatchObject(hostDown);
			// Only the transport ends it: a host runs there again, and a failure now is the client's.
			a.emitLease({ status: 'up', endpoint: ENDPOINT });
			expect(h.service.peers()[0].connection).toBe('reconnecting');
			a.emit({ type: 'host.lost', reason: 'refused twice' });
			expect(h.service.peers()[0].connection).toBe('lost');
		}
	);

	it('reads a transcript lazily, serves a second read from cache, and re-reads a stale tab', async () => {
		const a = fakeHost('a');
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		const key = 'a-a1\u0000t1';
		// Nothing was held before the first attach, so nothing is stale yet: the first read is lazy.
		expect(h.service.snapshot().peers[0].staleTabs[key]).toBeUndefined();
		const first = await h.service.transcript('a', 'a-a1', 't1');
		expect(first).toHaveLength(1);
		expect(a.transcript).toHaveBeenCalledWith('a-a1', 't1', { tail: 500 });
		expect(h.service.snapshot().peers[0].staleTabs[key]).toBeUndefined();
		await h.service.transcript('a', 'a-a1', 't1');
		expect(a.transcript).toHaveBeenCalledTimes(1);
		// A finished turn makes the tab stale again, so the next read goes to the host.
		a.emit({
			type: 'turn',
			agentId: 'a-a1',
			tabId: 't1',
			event: { kind: 'outcome', at: 5, outcome: 'completed' as never, exitCode: 0 },
		});
		expect(h.service.snapshot().peers[0].staleTabs[key]).toBe(true);
		await h.service.transcript('a', 'a-a1', 't1');
		expect(a.transcript).toHaveBeenCalledTimes(2);
		expect(h.service.snapshot().peers[0].staleTabs[key]).toBeUndefined();
	});

	it('keeps a tab stale when a turn ends during a read, so the next read gets the new entries (#2291)', async () => {
		const a = fakeHost('a');
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		const key = 'a-a1\u0000t1';
		const before = [{ id: 'u1', timestamp: 1, source: 'user', text: 'first' }];
		const after = [...before, { id: 'u2', timestamp: 3, source: 'user', text: 'follow-up' }];
		// A slow read (a long transcript over SSH) is still out when the follow-up turn ends.
		let release!: () => void;
		a.transcript.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ ok: true, value: before });
				})
		);
		const inFlight = h.service.transcript('a', 'a-a1', 't1');
		await settle();
		a.emit({
			type: 'turn',
			agentId: 'a-a1',
			tabId: 't1',
			event: { kind: 'outcome', at: 5, outcome: 'completed' as never, exitCode: 0 },
		});
		expect(h.service.snapshot().peers[0].staleTabs[key]).toBe(true);
		release();
		// The read that started before the turn ended answers with what the host had then...
		expect((await inFlight).map((entry) => entry.id)).toEqual(['u1']);
		// ...but neither clears the mark the turn's end set nor stands in for the host's newer copy.
		expect(h.service.snapshot().peers[0].staleTabs[key]).toBe(true);
		a.transcript.mockResolvedValueOnce({ ok: true, value: after });
		const reread = await h.service.transcript('a', 'a-a1', 't1');
		expect(reread.map((entry) => entry.id)).toEqual(['u1', 'u2']);
		expect(h.service.snapshot().peers[0].staleTabs[key]).toBeUndefined();
		// Now current: served from the cache.
		await h.service.transcript('a', 'a-a1', 't1');
		expect(a.transcript).toHaveBeenCalledTimes(2);
	});

	it('keeps a read that started before a peer-wide resync out of the cache (#2291)', async () => {
		const a = fakeHost('a');
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		let release!: () => void;
		a.transcript.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ ok: true, value: [] });
				})
		);
		const inFlight = h.service.transcript('a', 'a-a1', 't1');
		await settle();
		// The host's agent list arrives again (a resync): every cached transcript of the peer is
		// dropped, so a read that started before it is behind too.
		a.emit({ type: 'snapshot', agents: [agent('a-a1')], groups: [] });
		await settle();
		release();
		await inFlight;
		await h.service.transcript('a', 'a-a1', 't1');
		expect(a.transcript).toHaveBeenCalledTimes(2);
	});

	it('refuses a transcript read for a peer that is not attached', async () => {
		const a = fakeHost('a', { manualReady: true });
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		a.fail(new SshForwardError('not-installed', 'Install maestro-cli.'));
		await settle();
		await expect(h.service.transcript('a', 'x', 'y')).rejects.toThrow(/not connected/);
		await expect(h.service.transcript('nope', 'x', 'y')).rejects.toThrow(/Not a mirrored peer/);
	});

	it('wake reload reconnects when needed, reloads the agents, marks tabs stale, and dedupes', async () => {
		const a = fakeHost('a');
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		a.setState('reconnecting');
		a.setAgents([agent('a-a1'), agent('a-a2')]);
		h.service.reloadAfterWake();
		h.service.reloadAfterWake();
		await settle();
		expect(a.reconnect).toHaveBeenCalledTimes(1);
		expect(a.list).toHaveBeenCalledTimes(1);
		expect(h.service.peers()[0]).toMatchObject({ connection: 'connected', agentCount: 2 });
		expect(Object.keys(h.service.snapshot().peers[0].staleTabs)).toHaveLength(2);
		expect(h.types('a')).toContain('peer.stale');
	});

	it('reconnect restarts a downed forward and answers with the peer state', async () => {
		const a = fakeHost('a');
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		(a.lease as unknown as { state: () => SshForwardState }).state = () => ({ status: 'stopped' });
		const result = await h.service.reconnect('a');
		expect(a.lease.restart).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({ ok: true, peer: { peerId: 'a', connection: 'connected' } });
		expect(await h.service.reconnect('nope')).toMatchObject({ ok: false });
	});

	// Parity R16: a host nothing here is hosted on redials slowly while it stays down; one that runs
	// an agent of this machine keeps the forward's own pace, and an explicit act dials at once.
	describe('logging (#2407)', () => {
		type Level = 'debug' | 'info' | 'warn';
		let lines: Array<{ level: Level; message: string; context?: string }>;

		beforeEach(() => {
			lines = [];
			for (const level of ['debug', 'info', 'warn'] as const) {
				vi.spyOn(logger, level).mockImplementation((message, context) => {
					lines.push({ level, message, context });
				});
			}
		});

		afterEach(() => {
			vi.restoreAllMocks();
		});

		const at = (level: Level) => lines.filter((l) => l.level === level).map((l) => l.message);

		async function attached() {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a }, { reprobeIntervalMs: 0 });
			h.service.start();
			await settle();
			return { a, h };
		}

		it('says when a peer connects, with the host version and whether missed events were replayed', async () => {
			const { a } = await attached();
			expect(at('info')).toEqual(['Peer "a" connected (full reload)']);
			expect(lines.every((l) => l.context === 'Federation')).toBe(true);

			lines.length = 0;
			a.emit({ type: 'host.lost', reason: 'socket closed' });
			a.emit({
				type: 'host.connected',
				host: { kind: 'desktop', label: 'desktop pid 1', version: '1.1.5-RC' },
				resumed: true,
			});
			expect(at('warn')).toEqual(['Peer "a" lost: socket closed']);
			expect(at('info')).toEqual(['Peer "a" connected (host 1.1.5-RC, missed events replayed)']);
		});

		it('says why a peer could not be reached', async () => {
			const a = fakeHost('a', { manualReady: true });
			const h = harness([remoteOf('a')], { a }, { reprobeIntervalMs: 0 });
			h.service.start();
			await settle();
			a.fail(new SshForwardError('not-running', 'no host'));
			await settle();
			expect(at('warn')).toHaveLength(1);
			expect(at('warn')[0]).toMatch(/^Peer "a" host-down: /);
		});

		it('warns once per outage about the same failure, and again after the next connection', async () => {
			const { a } = await attached();
			const outage = () => {
				a.emit({ type: 'host.lost', reason: 'socket closed' });
				a.emit({ type: 'host.reconnecting', attempt: 1, delayMs: 500 });
				a.emit({ type: 'host.lost', reason: 'socket closed' });
			};
			outage();
			expect(at('warn')).toEqual(['Peer "a" lost: socket closed']);
			expect(at('debug')).toContain('Peer "a" lost: socket closed');

			a.emitLease({ status: 'down', error: new Error('ssh exited') } as SshForwardState);
			expect(at('warn')).toEqual(['Peer "a" lost: socket closed', 'Peer "a" lost: ssh exited']);

			a.emit({
				type: 'host.connected',
				host: { kind: 'headless', label: 'h' },
				resumed: true,
			});
			lines.length = 0;
			outage();
			expect(at('warn')).toEqual(['Peer "a" lost: socket closed']);
		});

		it('records each reconnect attempt with the reason the last one failed', async () => {
			const { a } = await attached();
			a.emit({ type: 'host.lost', reason: 'socket closed' });
			a.emit({ type: 'host.reconnecting', attempt: 1, delayMs: 500 });
			a.emit({
				type: 'host.reconnecting',
				attempt: 2,
				delayMs: 1000,
				reason: 'handshake timed out',
			});
			expect(at('debug')).toContain('Peer "a" reconnect attempt 1 in 500 ms');
			expect(at('debug')).toContain(
				'Peer "a" reconnect attempt 2 in 1000 ms, last one failed: handshake timed out'
			);
		});

		it('counts the events a turn delivered, so a stream that never arrived shows', async () => {
			const { a } = await attached();
			lines.length = 0;
			const turn = (event: unknown) =>
				a.emit({ type: 'turn', agentId: 'a-a1', tabId: 't1', event } as MaestroEvent);
			turn({ kind: 'started', at: 1 });
			turn({ kind: 'text', at: 2, text: 'one' });
			turn({ kind: 'text', at: 3, text: 'two' });
			// One line per turn edge, none per chunk.
			expect(at('debug')).toEqual(['Peer "a" turn started on tab t1 of agent a-a1']);

			turn({ kind: 'outcome', at: 4, outcome: 'completed' });
			expect(at('debug')).toContain(
				'Peer "a" turn ended on tab t1 of agent a-a1, events received: 2'
			);

			lines.length = 0;
			turn({ kind: 'started', at: 5 });
			turn({ kind: 'gap', at: 6 });
			expect(at('debug')).toContain(
				'Peer "a" turn cut short by a reload on tab t1 of agent a-a1, events received: 0'
			);
		});

		it('logs a transcript that changed outside a turn as that, not as a turn cut short', async () => {
			const { a } = await attached();
			lines.length = 0;
			const gap = (event: unknown) =>
				a.emit({ type: 'turn', agentId: 'a-a1', tabId: 't1', event } as MaestroEvent);
			gap({ kind: 'gap', at: 1, transcriptChanged: true });
			expect(at('debug')).toEqual([
				'Peer "a" transcript changed outside a turn on tab t1 of agent a-a1',
				'Peer "a" transcript of tab t1 of agent a-a1 is stale',
			]);

			// A turn already running when the peer was attached has no count here, and was cut short.
			lines.length = 0;
			gap({ kind: 'gap', at: 2 });
			expect(at('debug')).toContain(
				'Peer "a" turn cut short by a reload on tab t1 of agent a-a1, events received: 0'
			);
		});

		it("keeps a peer's text on one line", async () => {
			const { a } = await attached();
			lines.length = 0;
			const text = 'bye\r\n[2026-12-22] [INFO] forged\u2028line';
			const flat = 'bye [2026-12-22] [INFO] forged line';
			a.emit({ type: 'host.lost', reason: text });
			a.emit({ type: 'host.reconnecting', attempt: 1, delayMs: 500, reason: text });
			a.emit({
				type: 'host.connected',
				host: { kind: 'desktop', label: 'h', version: text },
				resumed: true,
			});
			a.emit({
				type: 'turn',
				agentId: 'a-a1',
				tabId: text,
				event: { kind: 'started', at: 1 },
			} as MaestroEvent);

			expect(at('warn')).toEqual([`Peer "a" lost: ${flat}`]);
			expect(at('info')).toEqual([`Peer "a" connected (host ${flat}, missed events replayed)`]);
			expect(at('debug')).toContain(
				`Peer "a" reconnect attempt 1 in 500 ms, last one failed: ${flat}`
			);
			expect(at('debug')).toContain(`Peer "a" turn started on tab ${flat} of agent a-a1`);
			for (const { message } of lines) expect(message).not.toMatch(/[\r\n\u2028]/);
		});

		it('counts from the first event it sees when a turn was already running', async () => {
			const { a } = await attached();
			lines.length = 0;
			const turn = (event: unknown) =>
				a.emit({ type: 'turn', agentId: 'a-a1', tabId: 't1', event } as MaestroEvent);
			turn({ kind: 'text', at: 2, text: 'one' });
			turn({ kind: 'outcome', at: 4, outcome: 'completed' });
			expect(at('debug')).toContain(
				'Peer "a" turn ended on tab t1 of agent a-a1, events received: 1'
			);
		});

		it('names a peer whose id is not its name by both', async () => {
			const a = fakeHost('a');
			const h = harness(
				[remoteOf('a'), { ...remoteOf('b'), name: 'A' }],
				{ a, b: fakeHost('b') },
				{ reprobeIntervalMs: 0 }
			);
			h.service.start();
			await settle();
			const ids = h.service.peers().map((peer) => peer.peerId);
			const named = at('info').filter((message) => message.includes('connected'));
			expect(named).toHaveLength(2);
			for (const id of ids) expect(named.some((message) => message.includes(id))).toBe(true);
			expect(named.filter((message) => /^Peer "[aA]"/.test(message))).toHaveLength(2);
		});

		it('says when a cached transcript is dropped', async () => {
			const { a } = await attached();
			lines.length = 0;
			a.emit({
				type: 'turn',
				agentId: 'a-a1',
				tabId: 't1',
				event: { kind: 'outcome', at: 4, outcome: 'completed' },
			} as MaestroEvent);
			expect(at('debug')).toContain('Peer "a" transcript of tab t1 of agent a-a1 is stale');

			lines.length = 0;
			a.emit({ type: 'host.connected', host: { kind: 'headless', label: 'h' }, resumed: false });
			expect(at('debug')).toContain('Peer "a" every transcript is stale');
		});

		it('says when a peer is no longer mirrored', async () => {
			const { h } = await attached();
			lines.length = 0;
			h.setRemotes([]);
			await settle();
			expect(at('info')).toEqual(['Peer "a" is no longer mirrored']);
		});
	});

	describe('redial pace (R16)', () => {
		const withCeiling = (host: FakeHost) => {
			const setBackoffCeiling = vi.fn();
			(host.lease as unknown as Record<string, unknown>).setBackoffCeiling = setBackoffCeiling;
			return setBackoffCeiling;
		};

		it('slows the redial of a host nothing here is hosted on, and keeps the pace of one that is', async () => {
			const a = fakeHost('a');
			const b = fakeHost('b');
			const ceilingA = withCeiling(a);
			const ceilingB = withCeiling(b);
			const h = harness(
				[remoteOf('a'), remoteOf('b')],
				{ a, b },
				{
					hostsAgents: (peerId) => peerId === 'b',
				}
			);
			h.service.start();
			await settle();
			expect(ceilingA).toHaveBeenLastCalledWith(MIRROR_IDLE_REDIAL_MAX_MS);
			expect(ceilingB).toHaveBeenLastCalledWith(undefined);
		});

		it('takes the pace again when what this machine hosts changes', async () => {
			const a = fakeHost('a');
			const ceiling = withCeiling(a);
			let hosted = false;
			const h = harness([remoteOf('a')], { a }, { hostsAgents: () => hosted });
			h.service.start();
			await settle();
			expect(ceiling).toHaveBeenLastCalledWith(MIRROR_IDLE_REDIAL_MAX_MS);
			hosted = true;
			h.service.noteHostedAgentsChanged();
			expect(ceiling).toHaveBeenLastCalledWith(undefined);
			hosted = false;
			h.service.noteHostedAgentsChanged();
			expect(ceiling).toHaveBeenLastCalledWith(MIRROR_IDLE_REDIAL_MAX_MS);
		});

		it('leaves the pace alone without the predicate', async () => {
			const a = fakeHost('a');
			const ceiling = withCeiling(a);
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			h.service.noteHostedAgentsChanged();
			expect(ceiling).not.toHaveBeenCalled();
		});
	});

	it('drops a remote that is deleted or opted out, and mirrors a newly opted-in one', async () => {
		const a = fakeHost('a');
		const b = fakeHost('b');
		const h = harness([remoteOf('a')], { a, b });
		h.service.start();
		await settle();
		h.setRemotes([remoteOf('a', { federation: false }), remoteOf('b')]);
		await settle();
		expect(h.types('a')).toContain('peer.removed');
		expect(a.close).toHaveBeenCalled();
		expect(a.lease.release).toHaveBeenCalled();
		expect(h.service.peers().map((p) => p.peerId)).toEqual(['b']);
		// Late events from the dropped client change nothing.
		a.emit({ type: 'agent.added', agent: agent('ghost') });
		expect(h.service.snapshot().peers.map((p) => p.peerId)).toEqual(['b']);
	});

	it('stop closes every client, drops every forward, forgets everything, and resets the windows', async () => {
		const a = fakeHost('a');
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		await h.service.stop();
		expect(a.close).toHaveBeenCalled();
		expect(a.lease.release).toHaveBeenCalled();
		expect(h.deps.reset).toHaveBeenCalledTimes(1);
		expect(h.service.peers()).toEqual([]);
		// Stopped for good: a later start or wake does nothing.
		h.service.start();
		h.service.reloadAfterWake();
		await settle();
		expect(h.deps.acquireForward).toHaveBeenCalledTimes(1);
	});

	it('stop ends a forward whose connect is still in flight, and that connect keeps nothing', async () => {
		// Discovery is still out when hosting turns off: the forward must end now, not once the
		// connect returns, or it could dial the remote while hosting is off.
		const a = fakeHost('a', { manualReady: true });
		const h = harness([remoteOf('a')], { a });
		h.service.start();
		await settle();
		expect(h.deps.acquireForward).toHaveBeenCalledTimes(1);
		expect(a.lease.release).not.toHaveBeenCalled();

		await h.service.stop();
		expect(a.lease.release).toHaveBeenCalledTimes(1);

		// The connect resolves after the stop: it closes what it opened and saves nothing.
		a.open();
		await settle();
		expect(a.close).toHaveBeenCalled();
		expect(h.service.peers()).toEqual([]);
		expect(h.deps.acquireForward).toHaveBeenCalledTimes(1);
	});

	describe('host queues', () => {
		const waiting = (itemId: string, text = itemId): QueuedTurn => ({
			itemId,
			tabId: 't1',
			queuedAt: 1,
			kind: 'message',
			text,
			paused: false,
		});

		it('reads every agent queue once after the first attach', async () => {
			const a = fakeHost('a');
			a.setQueue('a-a1', [waiting('q1')]);
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			// The snapshot inside connect() does not read too: the attach reads once.
			expect(a.queueList).toHaveBeenCalledTimes(1);
			expect(a.queueList).toHaveBeenCalledWith('a-a1');
			expect(h.service.snapshot().peers[0].queues).toEqual({ 'a-a1': [waiting('q1')] });
			expect(h.types('a')).toContain('agent.queue');
		});

		it('reads the queues again on a wake reload', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			expect(h.service.snapshot().peers[0].queues).toEqual({});
			a.setAgents([agent('a-a1'), agent('a-a2')]);
			a.setQueue('a-a2', [waiting('q2')]);
			h.service.reloadAfterWake();
			await settle();
			expect(a.queueList).toHaveBeenCalledWith('a-a2');
			expect(h.service.snapshot().peers[0].queues).toEqual({ 'a-a2': [waiting('q2')] });
		});

		it('reads the queues again on a resync snapshot while attached', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			a.setQueue('a-a1', [waiting('q1')]);
			a.emit({ type: 'snapshot', agents: [agent('a-a1')], groups: [] });
			await settle();
			expect(a.queueList).toHaveBeenCalledTimes(2);
			expect(h.service.snapshot().peers[0].queues).toEqual({ 'a-a1': [waiting('q1')] });
		});

		it('takes a queue.changed at once and drops an older read that lands after it', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			let answer!: (value: { ok: true; value: QueuedTurn[] }) => void;
			a.queueList.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
			// A resync starts a read; the host's event lands while it is out.
			a.emit({ type: 'snapshot', agents: [agent('a-a1')], groups: [] });
			a.emit({ type: 'queue.changed', agentId: 'a-a1', items: [waiting('new')] });
			expect(h.service.snapshot().peers[0].queues).toEqual({ 'a-a1': [waiting('new')] });
			answer({ ok: true, value: [waiting('old')] });
			await settle();
			expect(h.service.snapshot().peers[0].queues).toEqual({ 'a-a1': [waiting('new')] });
		});

		it('counts a whole read whose answer a newer queue.changed replaced, as the gap it covered (M19)', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			// A host that names exits: A (with an @mention) and B wait.
			a.emit({
				type: 'queue.changed',
				agentId: 'a-a1',
				items: [waiting('A'), waiting('B')],
				namesExits: true,
			});
			expect(h.service.snapshot().peers[0].queueReads?.['a-a1']).toBeUndefined();
			// The link drops; A starts unseen. The reconnect reads the queue whole, and while that
			// read is out B starts too: that change names only B.
			let answer!: (value: { ok: true; value: QueuedTurn[] }) => void;
			a.queueList.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
			a.emit({ type: 'snapshot', agents: [agent('a-a1')], groups: [] });
			a.emit({
				type: 'queue.changed',
				agentId: 'a-a1',
				items: [],
				exit: { itemId: 'B', exit: 'started' },
				namesExits: true,
			});
			h.pushes.splice(0);
			answer({ ok: true, value: [waiting('B')] });
			await settle();
			const peer = h.service.snapshot().peers[0];
			// The newer list stands, B's named start is kept, and the read is counted.
			expect(peer.queues).toEqual({});
			expect(peer.queueExits?.['a-a1']).toEqual([{ itemId: 'B', exit: 'started' }]);
			expect(peer.queueReads?.['a-a1']).toBe(1);
			// Every window counts it too: the push is a whole read (no `namesExits`).
			expect(h.pushes.map((p) => p.event)).toEqual([
				{ type: 'agent.queue', agentId: 'a-a1', items: [] },
			]);
		});

		it("gives an item a raced change said kept its images the read's images (M26, Greptile on #2160)", async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			let answer!: (value: { ok: true; value: QueuedTurn[] }) => void;
			a.queueList.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
			// A resync reads the queue; a desktop host's change lands meanwhile, sending no images for
			// an item it sent them for before this mirror attached.
			a.emit({ type: 'snapshot', agents: [agent('a-a1')], groups: [] });
			a.emit({
				type: 'queue.changed',
				agentId: 'a-a1',
				items: [{ ...waiting('img'), imagesKept: true }, waiting('new')],
				namesExits: true,
			});
			const images = ['data:image/png;base64,AAAA'];
			answer({ ok: true, value: [{ ...waiting('img'), images }] });
			await settle();
			expect(h.service.snapshot().peers[0].queues).toEqual({
				'a-a1': [{ ...waiting('img'), images }, waiting('new')],
			});
		});

		it('keeps what it held when a read fails', async () => {
			const a = fakeHost('a');
			a.setQueue('a-a1', [waiting('q1')]);
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			a.queueList.mockResolvedValueOnce({
				ok: false,
				error: { code: 'host-lost', message: 'dropped', method: 'turns.queue.list' },
			} as never);
			a.emit({ type: 'snapshot', agents: [agent('a-a1')], groups: [] });
			await settle();
			expect(h.service.snapshot().peers[0].queues).toEqual({ 'a-a1': [waiting('q1')] });
		});
	});

	describe('history', () => {
		const ended = (host: FakeHost, agentId = 'a-a1', tabId = 't1') =>
			host.emit({
				type: 'turn',
				agentId,
				tabId,
				event: { kind: 'outcome', at: 5, outcome: 'completed' as never, exitCode: 0 },
			});

		it('reads an agent History once and serves the next read from the cache', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			const first = await h.service.history('a', 'a-a1');
			expect(first.map((e) => e.id)).toEqual(['h1']);
			expect(a.historyList).toHaveBeenCalledWith('a-a1');
			expect((await h.service.history('a', 'a-a1')).map((e) => e.id)).toEqual(['h1']);
			expect(a.historyList).toHaveBeenCalledTimes(1);
		});

		// Parity round 3, N4: a turn sent from this machine carries its name on the host; here it
		// reads as a local entry (no host pill), as a local or SSH agent's own entry does.
		it("reads an entry stamped with this machine's name as local, and keeps another machine's", async () => {
			const a = fakeHost('a');
			a.historyList.mockResolvedValueOnce({
				ok: true,
				value: [
					{
						id: 'mine',
						type: 'USER',
						timestamp: 2,
						summary: 's',
						projectPath: '/p',
						hostname: 'laptop.local',
					},
					{
						id: 'theirs',
						type: 'USER',
						timestamp: 1,
						summary: 's',
						projectPath: '/p',
						hostname: 'desk.local',
					},
				],
			});
			const h = harness([remoteOf('a')], { a });
			h.deps.originHost = 'laptop.local';
			h.service.start();
			await settle();
			const entries = await h.service.history('a', 'a-a1');
			expect(entries.map((e) => [e.id, e.hostname])).toEqual([
				['mine', undefined],
				['theirs', 'desk.local'],
			]);
			expect('hostname' in entries[0]).toBe(false);
		});

		it('keeps a cache per agent and drops only the agent whose turn ended', async () => {
			const a = fakeHost('a');
			a.setAgents([agent('a-a1'), agent('a-a2')]);
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			await h.service.history('a', 'a-a1');
			await h.service.history('a', 'a-a2');
			expect(a.historyList).toHaveBeenCalledTimes(2);
			ended(a, 'a-a1');
			await h.service.history('a', 'a-a1');
			await h.service.history('a', 'a-a2');
			expect(a.historyList).toHaveBeenCalledTimes(3);
			expect(a.historyList).toHaveBeenLastCalledWith('a-a1');
		});

		// L31: the host writes a turn's synopsis entry AFTER the turn's end, so the read the turn's
		// end let through fills the cache without it. The host says it wrote (`history.changed`).
		it("serves an entry the host writes after the turn's end on the next read, and tells the windows", async () => {
			const a = fakeHost('a');
			a.setAgents([agent('a-a1'), agent('a-a2')]);
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			await h.service.history('a', 'a-a1');
			await h.service.history('a', 'a-a2');
			ended(a, 'a-a1');
			// The watch's first read after the end: the host has not written the synopsis yet.
			expect((await h.service.history('a', 'a-a1')).map((e) => e.id)).toEqual(['h3']);
			expect((await h.service.history('a', 'a-a1')).map((e) => e.id)).toEqual(['h3']);
			a.emit({ type: 'history.changed', agentId: 'a-a1' });
			// The windows hear of it once the merge wait is out (L34).
			h.flushTimers();
			expect(h.pushes.at(-1)).toEqual({
				peerId: 'a',
				event: { type: 'agent.history', agentId: 'a-a1' },
				revision: expect.any(Number),
				generation: expect.any(Number),
			});
			expect((await h.service.history('a', 'a-a1')).map((e) => e.id)).toEqual(['h4']);
			// Only that agent's list was dropped.
			expect((await h.service.history('a', 'a-a2')).map((e) => e.id)).toEqual(['h2']);
			expect(a.historyList).toHaveBeenCalledTimes(4);
			// An agent the peer does not have is no push.
			a.emit({ type: 'history.changed', agentId: 'nope' });
			h.flushTimers();
			expect(h.pushes.at(-1)?.event.type).toBe('agent.history');
			expect(h.pushes.filter((p) => p.event.type === 'agent.history')).toHaveLength(1);
		});

		// L34: a desktop host sends one write as `history:entryAdded` plus the 2 to 4 `fs.watch`
		// events macOS fires for it; each push made an open History panel read the whole list again.
		it('merges the History writes of one agent within the merge wait into one push', async () => {
			const timers: Array<{ cb: () => void; ms: number }> = [];
			const a = fakeHost('a');
			a.setAgents([agent('a-a1'), agent('a-a2')]);
			const h = harness(
				[remoteOf('a')],
				{ a },
				{
					setTimer: (cb, ms) => {
						timers.push({ cb, ms });
						return timers.length;
					},
				}
			);
			const fire = () => timers.splice(0).forEach(({ cb }) => cb());
			const historyPushes = () => h.pushes.filter((p) => p.event.type === 'agent.history');
			h.service.start();
			await settle();
			fire();
			await h.service.history('a', 'a-a1');
			for (let i = 0; i < 4; i++) a.emit({ type: 'history.changed', agentId: 'a-a1' });
			a.emit({ type: 'history.changed', agentId: 'a-a2' });
			expect(historyPushes()).toEqual([]);
			// One wait per agent, of the merge length.
			expect(timers.map((t) => t.ms)).toEqual([
				MIRROR_HISTORY_PUSH_MERGE_MS,
				MIRROR_HISTORY_PUSH_MERGE_MS,
			]);
			// Each write already dropped the list: a read inside the burst is fresh.
			expect((await h.service.history('a', 'a-a1')).map((e) => e.id)).toEqual(['h2']);
			fire();
			expect(historyPushes()).toEqual([
				{
					peerId: 'a',
					event: { type: 'agent.history', agentId: 'a-a1' },
					revision: expect.any(Number),
					generation: expect.any(Number),
				},
				{
					peerId: 'a',
					event: { type: 'agent.history', agentId: 'a-a2' },
					revision: expect.any(Number),
					generation: expect.any(Number),
				},
			]);
			// The list read inside the burst is dropped as the push leaves: the panel reads the end.
			expect((await h.service.history('a', 'a-a1')).map((e) => e.id)).toEqual(['h3']);
			expect(a.historyList).toHaveBeenCalledTimes(3);
			// A write after the push is a push of its own.
			a.emit({ type: 'history.changed', agentId: 'a-a1' });
			fire();
			expect(historyPushes()).toHaveLength(3);
		});

		// CodeRabbit on #2176: a push still waiting after a resync would tell the windows the build
		// it reached announces its writes, which an older build never does.
		it('drops a History push still waiting when the peer goes stale, and merges the next write anew', async () => {
			const timers: Array<() => void> = [];
			const clearTimer = vi.fn();
			const a = fakeHost('a');
			const h = harness(
				[remoteOf('a')],
				{ a },
				{
					setTimer: (cb) => {
						timers.push(cb);
						return timers.length;
					},
					clearTimer,
				}
			);
			const historyPushes = () => h.pushes.filter((p) => p.event.type === 'agent.history');
			h.service.start();
			await settle();
			timers.splice(0);
			a.emit({ type: 'history.changed', agentId: 'a-a1' });
			expect(timers).toHaveLength(1);
			h.service.reloadAfterWake();
			await settle();
			expect(h.types('a')).toContain('peer.stale');
			expect(clearTimer).toHaveBeenCalledWith(1);
			// Even a timer that runs anyway sends nothing.
			const waiting = timers.splice(0);
			waiting.forEach((cb) => cb());
			expect(historyPushes()).toEqual([]);
			a.emit({ type: 'history.changed', agentId: 'a-a1' });
			timers.splice(0).forEach((cb) => cb());
			expect(historyPushes()).toEqual([
				{
					peerId: 'a',
					event: { type: 'agent.history', agentId: 'a-a1' },
					revision: expect.any(Number),
					generation: expect.any(Number),
				},
			]);
		});

		it('sends no merged History push for a peer dropped or a service stopped during the wait', async () => {
			const a = fakeHost('a');
			const b = fakeHost('b');
			const clearTimer = vi.fn();
			const h = harness([remoteOf('a'), remoteOf('b')], { a, b }, { clearTimer });
			h.service.start();
			await settle();
			h.flushTimers();
			a.emit({ type: 'history.changed', agentId: 'a-a1' });
			h.setRemotes([remoteOf('b')]);
			await settle();
			b.emit({ type: 'history.changed', agentId: 'b-a1' });
			await h.service.stop();
			h.flushTimers();
			expect(h.pushes.filter((p) => p.event.type === 'agent.history')).toEqual([]);
			// Both waits were cleared, not left to run.
			expect(clearTimer).toHaveBeenCalledTimes(2);
		});

		it('keeps a read from an older host that never says it wrote only briefly', async () => {
			let now = 1000;
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a }, { now: () => now });
			h.service.start();
			await settle();
			await h.service.history('a', 'a-a1');
			now += MIRROR_UNANNOUNCED_HISTORY_TTL_MS - 1;
			expect((await h.service.history('a', 'a-a1')).map((e) => e.id)).toEqual(['h1']);
			now += 1;
			// The synopsis this host wrote after the turn's end, and never announced.
			expect((await h.service.history('a', 'a-a1')).map((e) => e.id)).toEqual(['h2']);
			expect(a.historyList).toHaveBeenCalledTimes(2);
		});

		it('keeps a read from a host that says it wrote until it says so again, and forgets that on a resync', async () => {
			let now = 1000;
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a }, { now: () => now });
			h.service.start();
			await settle();
			a.emit({ type: 'history.changed', agentId: 'a-a1' });
			await h.service.history('a', 'a-a1');
			now += MIRROR_UNANNOUNCED_HISTORY_TTL_MS * 10;
			expect((await h.service.history('a', 'a-a1')).map((e) => e.id)).toEqual(['h1']);
			expect(a.historyList).toHaveBeenCalledTimes(1);
			// A connection that could not resume may have reached an older build: brief again.
			a.emit({ type: 'host.connected', host: { kind: 'headless', label: 'h' }, resumed: false });
			await h.service.history('a', 'a-a1');
			now += MIRROR_UNANNOUNCED_HISTORY_TTL_MS;
			await h.service.history('a', 'a-a1');
			expect(a.historyList).toHaveBeenCalledTimes(3);
		});

		it('drops an agent cache when the agent is removed', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			await h.service.history('a', 'a-a1');
			a.emit({ type: 'agent.removed', agentId: 'a-a1' });
			await h.service.history('a', 'a-a1');
			expect(a.historyList).toHaveBeenCalledTimes(2);
		});

		it('drops the whole peer cache on a wake reload (peer.stale) and a resync snapshot', async () => {
			const a = fakeHost('a');
			a.setAgents([agent('a-a1'), agent('a-a2')]);
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			await h.service.history('a', 'a-a1');
			await h.service.history('a', 'a-a2');
			h.service.reloadAfterWake();
			await settle();
			await h.service.history('a', 'a-a1');
			await h.service.history('a', 'a-a2');
			expect(a.historyList).toHaveBeenCalledTimes(4);
			a.emit({ type: 'snapshot', agents: [agent('a-a1'), agent('a-a2')], groups: [] });
			await settle();
			await h.service.history('a', 'a-a1');
			expect(a.historyList).toHaveBeenCalledTimes(5);
		});

		it('deletes on the host, then reads the agent History again', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			await h.service.history('a', 'a-a1');
			expect(await h.service.historyRemove('a', 'a-a1', 'h1')).toBe(true);
			expect(a.historyRemove).toHaveBeenCalledWith('a-a1', 'h1');
			await h.service.history('a', 'a-a1');
			expect(a.historyList).toHaveBeenCalledTimes(2);
		});

		it('throws a refused edit with the peer named', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			a.historyRemove.mockResolvedValueOnce({
				ok: false,
				error: { code: 'host-lost', message: 'Taken over.', method: 'history.remove' },
			} as never);
			await expect(h.service.historyRemove('a', 'a-a1', 'h1')).rejects.toThrow(
				'Peer "a": Taken over.'
			);
			await expect(h.service.historyRemove('b', 'a-a1', 'h1')).rejects.toThrow();
		});

		it('does not keep a failed read: the next read asks the host again', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			a.historyList.mockResolvedValueOnce({
				ok: false,
				error: { code: 'failed', message: 'no disk', method: 'history.list' },
			} as never);
			await expect(h.service.history('a', 'a-a1')).rejects.toThrow('Peer "a": no disk');
			await settle();
			expect((await h.service.history('a', 'a-a1')).map((e) => e.id)).toEqual(['h1']);
			expect(a.historyList).toHaveBeenCalledTimes(2);
		});

		it('forgets the cache when a remote is dropped and when the service stops', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			await h.service.history('a', 'a-a1');
			h.setRemotes([remoteOf('a', { federation: false })]);
			await settle();
			await expect(h.service.history('a', 'a-a1')).rejects.toThrow(/Not a mirrored peer/);
			h.setRemotes([remoteOf('a')]);
			await settle();
			await h.service.history('a', 'a-a1');
			expect(a.historyList).toHaveBeenCalledTimes(2);
			await h.service.stop();
			await expect(h.service.history('a', 'a-a1')).rejects.toThrow(/Not a mirrored peer/);
		});

		it('refuses a peer that is not attached, naming it', async () => {
			const a = fakeHost('a', { manualReady: true });
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			a.fail(new SshForwardError('not-installed', 'Install maestro-cli.'));
			await settle();
			await expect(h.service.history('a', 'a-a1')).rejects.toThrow(/Peer "a" is not connected/);
			expect(a.historyList).not.toHaveBeenCalled();
		});
	});

	describe('act', () => {
		/** Give the fake client the input calls `runPeerAgentAction()` makes. */
		function withInput(host: FakeHost) {
			const turns = {
				send: vi.fn(async () => ({ ok: true, value: { status: 'started' } })),
				interrupt: vi.fn(async () => ({ ok: true, value: { stopped: true } })),
				queue: {
					list: host.queueList,
					remove: vi.fn(async () => ({ ok: true, value: { removed: true } })),
					setPaused: vi.fn(async (_agentId: string, _itemId: string, paused: boolean) => ({
						ok: true,
						value: { found: true, paused },
					})),
				},
			};
			const tabs = host.client.tabs as unknown as Record<string, unknown>;
			tabs.create = vi.fn(async () => ({ ok: true, value: { tabId: 't-new' } }));
			tabs.rename = vi.fn(async () => ({ ok: true, value: undefined }));
			tabs.star = vi.fn(async () => ({ ok: true, value: undefined }));
			(host.client as unknown as Record<string, unknown>).turns = turns;
			return { turns, tabs };
		}

		it('adds SSH Linked Station context per turn while preserving the original message and context', async () => {
			const a = fakeHost('a');
			const { turns } = withInput(a);
			const capabilities = vi.fn(async () => ({ ok: true, value: ['turn-agent-text'] }));
			Object.assign(a.client.connection, { capabilities });
			const isLinkedStation = vi.fn(async () => true);
			const h = harness([remoteOf('a')], { a }, { isLinkedStation });
			h.service.start();
			await settle();
			const action = {
				kind: 'send',
				tabId: 't1',
				text: 'Help me sign in',
				agentContext: 'Existing context',
				held: true,
			} as const;
			const send = () => h.service.act({ remoteId: 'a' }, 'a-a1', action);
			await send();
			expect(isLinkedStation).toHaveBeenCalledWith('a');
			const input = vi.mocked(a.client.turns.send).mock.calls[0][2];
			expect(input).toMatchObject({
				text: action.text,
				held: true,
				agentContext: expect.stringContaining(
					'New Terminal Tab in this agent’s Linked Station view'
				),
			});
			expect(input.agentContext).toMatch(/\n---\n\nExisting context$/);

			// Old hosts keep their existing fallback for user-supplied context.
			capabilities.mockResolvedValueOnce({ ok: true, value: [] });
			await send();
			expect(turns.send).toHaveBeenLastCalledWith(
				'a-a1',
				't1',
				expect.objectContaining({ text: action.text, agentContext: action.agentContext })
			);
			await h.service.act({ remoteId: 'a' }, 'a-a1', { ...action, automated: true });
			expect(turns.send).toHaveBeenLastCalledWith(
				'a-a1',
				't1',
				expect.objectContaining({ agentContext: action.agentContext, automated: true })
			);
			isLinkedStation.mockResolvedValueOnce(false);
			await send();
			expect(turns.send).toHaveBeenLastCalledWith(
				'a-a1',
				't1',
				expect.objectContaining({ agentContext: action.agentContext })
			);
		});

		it.each([
			{ kind: 'lan', origin: 'https://station.example' },
			{ kind: 'local', origin: '/profile' },
		] as const)('reports terminal access for a $kind station', async (transport) => {
			const stationId = transport.kind === 'local' ? 'local:host' : 'paired:a';
			const host = fakeHost(stationId);
			const { turns } = withInput(host);
			Object.assign(host.client.connection, {
				capabilities: async () => ({ ok: true, value: ['turn-agent-text'] }),
			});
			const h = harness(
				[],
				{},
				{
					readPairedStations: () => [
						{
							stationId,
							transport,
							displayName: 'Station',
							instanceId: 'a',
							createdAt: 1,
							enabled: true,
						},
					],
					acquirePairedTransport: () => host.lease,
					createClient: () => host.client,
				}
			);
			h.service.start();
			await settle();
			await h.service.act({ remoteId: stationId }, `${stationId}-a1`, {
				kind: 'send',
				tabId: 't1',
				text: 'Help me sign in',
			});
			expect(turns.send).toHaveBeenCalledExactlyOnceWith(
				`${stationId}-a1`,
				't1',
				expect.objectContaining({ text: 'Help me sign in' })
			);
			const input = vi.mocked(host.client.turns.send).mock.calls[0][2];
			if (transport.kind === 'local') {
				expect(input).not.toHaveProperty('agentContext');
			} else {
				expect(input.agentContext).toContain(
					'The connected desktop cannot open a terminal on this host.'
				);
			}
		});

		it('keeps Grok slash commands eligible for exact native execution on a Linked Station', async () => {
			const a = fakeHost('a');
			a.setAgents([{ ...agent('a-a1'), toolType: 'grok' }]);
			const { turns } = withInput(a);
			Object.assign(a.client.connection, {
				capabilities: async () => ({ ok: true, value: ['turn-agent-text'] }),
			});
			const h = harness([remoteOf('a')], { a }, { isLinkedStation: async () => true });
			h.service.start();
			await settle();
			const text = '/clear';
			await h.service.act({ remoteId: 'a' }, 'a-a1', { kind: 'send', tabId: 't1', text });
			expect(turns.send).toHaveBeenCalledExactlyOnceWith(
				'a-a1',
				't1',
				expect.objectContaining({ text })
			);
			expect(vi.mocked(a.client.turns.send).mock.calls[0][2]).not.toHaveProperty('agentContext');
		});

		it("gives a !command the variables it gets over SSH, and nothing to the run's reads", async () => {
			const a = fakeHost('a');
			const shellCommand = vi.fn(async () => ({
				ok: true,
				value: { runId: 'r1', tabId: 't1', command: 'make', cwd: '/', status: 'running' },
			}));
			Object.assign(a.client.tabs, { shellCommand });
			const h = harness(
				[remoteOf('a', { remoteEnv: { A: 'remote', B: 'remote' } })],
				{ a },
				{ readShellEnvVars: () => ({ B: 'settings', C: 'settings' }) }
			);
			h.service.start();
			await settle();
			const run = { kind: 'chat-shell', tabId: 't1', runId: 'r1' } as const;
			await h.service.act('a', 'a-a1', {
				...run,
				action: 'run',
				command: 'make',
				env: { C: 'sender' },
			});
			expect(shellCommand).toHaveBeenLastCalledWith(
				'a-a1',
				expect.objectContaining({ env: { A: 'remote', B: 'settings', C: 'sender' } })
			);
			// Sent here by another computer: its variables never went through a window.
			holdShellRunEnv('r2', { C: 'other computer' });
			await h.service.act('a', 'a-a1', { ...run, runId: 'r2', action: 'run', command: 'make' });
			expect(shellCommand).toHaveBeenLastCalledWith(
				'a-a1',
				expect.objectContaining({ env: { A: 'remote', B: 'settings', C: 'other computer' } })
			);
			await h.service.act('a', 'a-a1', { ...run, action: 'read' });
			expect(shellCommand).toHaveBeenLastCalledWith(
				'a-a1',
				expect.not.objectContaining({ env: expect.anything() })
			);
		});

		it('keeps send and Stop usable across stations with different host capabilities', async () => {
			const older = fakeHost('older');
			const newer = fakeHost('newer');
			const olderInput = withInput(older);
			const newerInput = withInput(newer);
			newerInput.tabs.closed = vi.fn(async () => ({ ok: true, value: [] }));
			const h = harness([remoteOf('older'), remoteOf('newer')], { older, newer });
			h.service.start();
			await settle();

			expect(
				await h.service.act({ remoteId: 'older' }, 'older-a1', { kind: 'closed-tabs' })
			).toMatchObject({ ok: false, code: 'unsupported' });
			expect(
				await h.service.act({ remoteId: 'newer' }, 'newer-a1', { kind: 'closed-tabs' })
			).toMatchObject({ ok: true, result: { closedTabs: [] } });
			for (const [remoteId, input] of [
				['older', olderInput],
				['newer', newerInput],
			] as const) {
				const id = `${remoteId}-a1`;
				expect(
					await h.service.act({ remoteId }, id, { kind: 'send', tabId: 't1', text: 'hi' })
				).toMatchObject({ ok: true, result: { receipt: { status: 'started' } } });
				expect(
					await h.service.act({ remoteId }, id, { kind: 'interrupt', tabId: 't1' })
				).toMatchObject({ ok: true, result: { stoppedTabIds: ['t1'] } });
				expect(input.turns.send).toHaveBeenCalledExactlyOnceWith(
					id,
					't1',
					expect.objectContaining({ text: 'hi' })
				);
				expect(input.turns.interrupt).toHaveBeenCalledExactlyOnceWith(id, 't1');
			}
		});

		// Parity R16 and R18: an act (an auto-retry's send too) on a peer whose forward waits out a
		// backoff dials at once and waits for that dial, as for a reconnect in progress.
		describe('on a peer whose forward is down (R16, R18)', () => {
			const down: SshForwardState = {
				status: 'down',
				error: new Error('ssh: connect refused'),
				attempt: 3,
				retryInMs: 240_000,
			};
			async function downedPeer() {
				const a = fakeHost('a');
				const h = harness([remoteOf('a')], { a }, { hostsAgents: () => false });
				const { turns } = withInput(a);
				h.service.start();
				await settle();
				(a.lease as unknown as { state: () => SshForwardState }).state = () => down;
				a.setState('disconnected' as ConnectionState);
				a.emitLease(down);
				expect(h.service.peers()[0].connection).toBe('lost');
				return { a, h, turns };
			}

			it('dials at once and sends once the dial attaches', async () => {
				const { a, h, turns } = await downedPeer();
				const answer = await h.service.act('a', 'a-a1', {
					kind: 'send',
					tabId: 't1',
					text: 'hi',
				} as never);
				expect(a.lease.restart).toHaveBeenCalledTimes(1);
				expect(a.reconnect).toHaveBeenCalled();
				expect(turns.send).toHaveBeenCalledTimes(1);
				expect(answer).toMatchObject({ ok: true });
				expect(h.service.peers()[0].connection).toBe('connected');
			});

			it('refuses with what the dial found when it fails, and sends nothing', async () => {
				const { a, h, turns } = await downedPeer();
				a.reconnect.mockResolvedValueOnce({
					ok: false,
					error: { code: 'not-running', message: 'No maestro-cli host is running.' },
				});
				const answer = await h.service.act('a', 'a-a1', {
					kind: 'send',
					tabId: 't1',
					text: 'hi',
				} as never);
				expect(a.lease.restart).toHaveBeenCalledTimes(1);
				expect(turns.send).not.toHaveBeenCalled();
				expect(answer).toMatchObject({ ok: false, notSent: true });
				expect((answer as { error: string }).error).toContain('No maestro-cli host is running.');
			});
		});

		it('runs each action on the held client of a connected peer', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			const { turns, tabs } = withInput(a);
			h.service.start();
			await settle();

			expect(
				await h.service.act('a', 'a-a1', { kind: 'send', tabId: 't1', text: 'hello' })
			).toEqual({ ok: true, result: { kind: 'send', receipt: { status: 'started' } } });
			// The send names this machine, so the host's History entry says whose work it was.
			expect(turns.send).toHaveBeenCalledWith('a-a1', 't1', {
				text: 'hello',
				originHost: os.hostname(),
			});

			expect(await h.service.act('a', 'a-a1', { kind: 'new-tab' })).toEqual({
				ok: true,
				result: { kind: 'new-tab', tabId: 't-new' },
			});
			await h.service.act('a', 'a-a1', { kind: 'rename-tab', tabId: 't1', name: 'Plan' });
			expect(tabs.rename).toHaveBeenCalledWith('a-a1', 't1', 'Plan');
			await h.service.act('a', 'a-a1', { kind: 'star-tab', tabId: 't1', starred: true });
			expect(tabs.star).toHaveBeenCalledWith('a-a1', 't1', true);
			await h.service.act('a', 'a-a1', { kind: 'interrupt', tabId: 't1' });
			expect(turns.interrupt).toHaveBeenCalledWith('a-a1', 't1');
			// Input never dials: still the one forward from the connect.
			expect(h.deps.acquireForward).toHaveBeenCalledTimes(1);
		});

		it('resolves station actions by SSH remote ID even when a peer label collides', async () => {
			const a = fakeHost('a');
			const b = fakeHost('b');
			const h = harness([remoteOf('a', { name: 'renamed' }), remoteOf('b', { name: 'a' })], {
				a,
				b,
			});
			const { turns } = withInput(a);
			const replacement = withInput(b);
			h.service.start();
			await settle();
			const action = { kind: 'send', tabId: 't1', text: 'hello' } as const;
			await expect(h.service.act({ remoteId: 'a' }, 'a-a1', action)).resolves.toMatchObject({
				ok: true,
			});
			expect(turns.send).toHaveBeenCalledOnce();
			expect(replacement.turns.send).not.toHaveBeenCalled();
			await expect(h.service.act({ remoteId: 'renamed' }, 'a-a1', action)).resolves.toMatchObject({
				ok: false,
				code: 'host-unavailable',
				notSent: true,
			});
		});

		it('removes, holds, and resumes a waiting message on the host', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			const { turns } = withInput(a);
			h.service.start();
			await settle();
			expect(await h.service.act('a', 'a-a1', { kind: 'remove-queued', itemId: 'q1' })).toEqual({
				ok: true,
				result: { kind: 'remove-queued', itemId: 'q1', removed: true },
			});
			expect(turns.queue.remove).toHaveBeenCalledWith('a-a1', 'q1');
			expect(
				await h.service.act('a', 'a-a1', { kind: 'pause-queued', itemId: 'q2', paused: true })
			).toEqual({
				ok: true,
				result: { kind: 'pause-queued', itemId: 'q2', found: true, paused: true },
			});
			expect(turns.queue.setPaused).toHaveBeenCalledWith('a-a1', 'q2', true);
		});

		it('stamps a send with the injected originHost when one is given', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.deps.originHost = 'laptop.local';
			const { turns } = withInput(a);
			h.service.start();
			await settle();
			await h.service.act('a', 'a-a1', { kind: 'send', tabId: 't1', text: 'hi' });
			expect(turns.send).toHaveBeenCalledWith('a-a1', 't1', {
				text: 'hi',
				originHost: 'laptop.local',
			});
		});

		it('refuses at once while the peer is not connected, and never queues the send', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			const { turns } = withInput(a);
			h.service.start();
			await settle();
			a.emit({ type: 'host.lost', reason: 'socket closed' });
			const answer = await h.service.act('a', 'a-a1', { kind: 'send', tabId: 't1', text: 'hi' });
			// `notSent`: refused before the client saw it, so a caller may keep it for a retry.
			expect(answer).toMatchObject({ ok: false, code: 'host-unavailable', notSent: true });
			expect(answer.ok ? '' : answer.error).toContain('Nothing was sent');
			// Back up: the refused message is not delivered late.
			a.emit({ type: 'host.connected', host: { kind: 'headless', label: 'h' }, resumed: true });
			await settle();
			expect(turns.send).not.toHaveBeenCalled();
		});

		/** The host came back after discovery found none: the client is reconnecting, the old error kept. */
		function reconnectingAfterNoHost(a: FakeHost): void {
			a.emitLease({
				status: 'down',
				error: new SshForwardError('not-running', 'No maestro-cli host is running on a.'),
				attempt: 1,
				retryInMs: 1000,
			});
			a.emit({ type: 'host.reconnecting', attempt: 1, delayMs: 15_000 });
			a.emitLease({ status: 'up', endpoint: ENDPOINT });
		}

		it('waits for a reconnect in progress and sends once the host is back (R3)', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			const { turns } = withInput(a);
			h.service.start();
			await settle();
			reconnectingAfterNoHost(a);
			expect(h.service.peers()[0].connection).toBe('reconnecting');
			a.reconnect.mockImplementationOnce(async () => {
				a.setState('connected');
				a.emit({ type: 'host.connected', host: { kind: 'headless', label: 'h' }, resumed: true });
				return { ok: true, value: {} };
			});
			const answer = await h.service.act('a', 'a-a1', { kind: 'send', tabId: 't1', text: 'hi' });
			expect(answer).toEqual({
				ok: true,
				result: { kind: 'send', receipt: { status: 'started' } },
			});
			// Asked to try at once, not at the client's next backoff step; sent exactly once.
			expect(a.reconnect).toHaveBeenCalledTimes(1);
			expect(turns.send).toHaveBeenCalledTimes(1);
		});

		it('says the reconnect is still under way, never the old no-host error, when the wait runs out (R3)', async () => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			try {
				const a = fakeHost('a');
				const h = harness([remoteOf('a')], { a });
				const { turns } = withInput(a);
				h.service.start();
				await settle();
				reconnectingAfterNoHost(a);
				a.reconnect.mockImplementationOnce(() => new Promise(() => undefined));
				const pending = h.service.act('a', 'a-a1', { kind: 'send', tabId: 't1', text: 'hi' });
				await settle();
				vi.advanceTimersByTime(MIRROR_ACT_RECONNECT_WAIT_MS);
				const answer = await pending;
				expect(answer).toMatchObject({ ok: false, code: 'host-unavailable', notSent: true });
				const error = answer.ok ? '' : answer.error;
				expect(error).toBe('Still reconnecting to peer "a". Nothing was sent.');
				expect(error).not.toContain('No maestro-cli host is running');
				expect(turns.send).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});

		it('gives what discovery found when the reconnect tried for the send fails (R3)', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			const { turns } = withInput(a);
			h.service.start();
			await settle();
			reconnectingAfterNoHost(a);
			a.reconnect.mockResolvedValueOnce({
				ok: false,
				error: {
					code: 'host-unavailable',
					message: 'No maestro-cli host is running on a.',
					method: 'connection.reconnect',
				},
			} as never);
			const answer = await h.service.act('a', 'a-a1', { kind: 'send', tabId: 't1', text: 'hi' });
			expect(answer).toMatchObject({ ok: false, code: 'host-unavailable', notSent: true });
			expect(answer.ok ? '' : answer.error).toBe(
				'Could not reconnect to peer "a". Nothing was sent. No maestro-cli host is running on a.'
			);
			expect(turns.send).not.toHaveBeenCalled();
		});

		it('names an unknown peer or agent, and passes a host failure through with the peer', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			const { turns } = withInput(a);
			h.service.start();
			await settle();
			expect(await h.service.act('nope', 'x', { kind: 'new-tab' })).toMatchObject({ ok: false });
			expect(await h.service.act('a', 'ghost', { kind: 'new-tab' })).toEqual({
				ok: false,
				error: 'Peer "a" has no agent ghost.',
			});
			turns.send.mockResolvedValueOnce({
				ok: false,
				error: { code: 'host-lost', message: 'dropped', method: 'turns.send', unknown: true },
			} as never);
			const lost = await h.service.act('a', 'a-a1', { kind: 'send', tabId: 't1', text: 'x' });
			expect(lost).toMatchObject({ ok: false, unknown: true, code: 'host-lost' });
			expect(lost.ok ? '' : lost.error).toContain('The connection to peer "a" dropped');
		});
	});

	describe('opportunistic probing', () => {
		it('probes a remote with no host again on the slow re-probe, and leaves a connected one alone', async () => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			try {
				const a = fakeHost('a', { manualReady: true });
				const b = fakeHost('b');
				const h = harness([remoteOf('a'), remoteOf('b')], { a, b }, { reprobeIntervalMs: 1000 });
				h.service.start();
				await settle();
				a.fail(new SshForwardError('not-installed', 'Install maestro-cli.'));
				await settle();
				expect(h.service.peers().map((p) => p.connection)).toEqual(['not-installed', 'connected']);
				expect(h.deps.acquireForward).toHaveBeenCalledTimes(2);

				vi.advanceTimersByTime(1000);
				await settle();
				// Only the remote with no host was dialed again.
				expect(h.deps.acquireForward).toHaveBeenCalledTimes(3);
				expect(vi.mocked(h.deps.acquireForward).mock.calls[2][0].id).toBe('a');

				await h.service.stop();
				vi.advanceTimersByTime(5000);
				await settle();
				expect(h.deps.acquireForward).toHaveBeenCalledTimes(3);
			} finally {
				vi.useRealTimers();
			}
		});

		it('finds a host that started late when an action needs it, and never hammers a dead one', async () => {
			let now = 1000;
			const down = fakeHost('a', { manualReady: true });
			const hosts = { a: down };
			const h = harness([remoteOf('a')], hosts, { reprobeIntervalMs: 0, now: () => now });
			h.service.start();
			await settle();
			down.fail(new SshForwardError('host-down', 'No host is running.'));
			await settle();
			expect(h.deps.acquireForward).toHaveBeenCalledTimes(1);

			// A burst of actions on a host still down shares one probe, and the next waits out the cooldown.
			const newTab = { kind: 'new-tab' } as const;
			const refused = await Promise.all([
				h.service.act('a', 'a-a1', newTab),
				h.service.act('a', 'a-a1', newTab),
			]);
			expect(refused).toEqual([
				expect.objectContaining({ ok: false, notSent: true, code: 'host-unavailable' }),
				expect.objectContaining({ ok: false, notSent: true, code: 'host-unavailable' }),
			]);
			await h.service.act('a', 'a-a1', newTab);
			expect(h.deps.acquireForward).toHaveBeenCalledTimes(2);

			// The host starts: the first action after the cooldown reaches it, with its agents loaded.
			hosts.a = fakeHost('a');
			now += MIRROR_ACT_PROBE_COOLDOWN_MS;
			expect(await h.service.act('a', 'ghost', newTab)).toEqual({
				ok: false,
				error: 'Peer "a" has no agent ghost.',
			});
			expect(h.deps.acquireForward).toHaveBeenCalledTimes(3);
			expect(h.service.peers()[0].connection).toBe('connected');
		});

		it('bounds how long an action waits for that probe', async () => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			try {
				const down = fakeHost('a', { manualReady: true });
				const hosts = { a: down };
				const h = harness([remoteOf('a')], hosts, { reprobeIntervalMs: 0 });
				h.service.start();
				await settle();
				down.fail(new SshForwardError('host-down', 'No host is running.'));
				await settle();
				hosts.a = fakeHost('a', { manualReady: true });
				let answer: unknown;
				void h.service.act('a', 'a-a1', { kind: 'new-tab' }).then((value) => (answer = value));
				await settle();
				expect(answer).toBeUndefined();
				vi.advanceTimersByTime(MIRROR_ACT_RECONNECT_WAIT_MS);
				await settle();
				expect(answer).toMatchObject({ ok: false, notSent: true });
			} finally {
				vi.useRealTimers();
			}
		});

		it('runs an exclusive task after the dials queued before it, never beside one', async () => {
			const a = fakeHost('a', { manualReady: true });
			const h = harness([remoteOf('a')], { a }, { reprobeIntervalMs: 0 });
			h.service.start();
			const order: string[] = [];
			const task = h.service.exclusive(async () => {
				order.push(`task while ${h.service.peers()[0].connection}`);
				return 42;
			});
			await settle();
			expect(order).toEqual([]);
			a.open();
			expect(await task).toBe(42);
			expect(order).toEqual(['task while connected']);
			// A failing task does not wedge the queue.
			await expect(
				h.service.exclusive(async () => Promise.reject(new Error('boom')))
			).rejects.toThrow('boom');
			expect(await h.service.exclusive(async () => 'next')).toBe('next');
		});

		it('never runs an exclusive task still queued when the service stops', async () => {
			const a = fakeHost('a', { manualReady: true });
			const h = harness([remoteOf('a')], { a }, { reprobeIntervalMs: 0 });
			h.service.start();
			const work = vi.fn(async () => 'installed');
			const task = h.service.exclusive(work);
			await settle();
			const stopped = h.service.stop();
			a.open();
			await stopped;
			await expect(task).rejects.toThrow('not running');
			expect(work).not.toHaveBeenCalled();
		});

		it('reconnects by SSH remote id, and names a remote it does not mirror', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a }, { reprobeIntervalMs: 0 });
			h.service.start();
			await settle();
			expect(await h.service.reconnectRemote('a')).toMatchObject({ ok: true });
			expect(await h.service.reconnectRemote('nope')).toEqual({
				ok: false,
				error: 'SSH remote nope is not a Federation peer.',
			});
		});
	});

	describe('hostClient', () => {
		it('lends the held client of a connected peer without dialing again', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			const borrowed = h.service.hostClient('a');
			expect(borrowed.peer).toBe('a');
			expect(borrowed.client).toBe(a.client);
			expect(h.deps.acquireForward).toHaveBeenCalledTimes(1);
		});

		it('refuses a peer that is not connected, and a remote that is not mirrored', async () => {
			const a = fakeHost('a');
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			a.emit({ type: 'host.lost', reason: 'socket closed' });
			expect(() => h.service.hostClient('a')).toThrow(/Not connected to peer "a".*Nothing moved/);
			expect(() => h.service.hostClient('ghost')).toThrow(/not a mirrored Federation peer/);
		});

		it('uses single-RPC turns.queue.listAll when available and falls back to per-agent list on error', async () => {
			const a = fakeHost('a');
			const listAll = vi.fn(async () => ({
				ok: true as const,
				value: {
					'a-a1': [
						{
							itemId: 'q1',
							tabId: 't1',
							queuedAt: 10,
							kind: 'message' as const,
							text: 'single rpc',
							paused: false,
						},
					],
				},
			}));
			(a.client.turns.queue as any).listAll = listAll;
			const h = harness([remoteOf('a')], { a });
			h.service.start();
			await settle();
			expect(listAll).toHaveBeenCalledTimes(1);
			expect(a.queueList).not.toHaveBeenCalled();
			expect(h.service.snapshot().peers[0].queues['a-a1']).toHaveLength(1);

			// If listAll fails on a subsequent reload, refreshQueues falls back cleanly to per-agent list().
			listAll.mockResolvedValueOnce({
				ok: false as const,
				error: { code: 'unsupported' as const, message: 'old host', method: 'turns.queue.listAll' },
			} as any);
			await h.service.reconnect('a');
			expect(a.queueList).toHaveBeenCalledWith('a-a1');
		});
	});
});
