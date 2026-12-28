// @vitest-environment jsdom
/**
 * Tests for Step 5 federated web portal recovery and read-only projection:
 * - peerMirrorStore generation/revision watermark deduplication
 * - usePeerMirrorBridge WEB_BRIDGE_RECONCILE_EVENT authoritative recovery with detail.waitUntil
 * - startHostedAgentSync({ readOnlyProjection: true }) live projection without hub-owned side-effects
 */

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createMirroredPeer,
	replacePeerAgents,
	type MirroredPeer,
	type MirrorPush,
} from '../../../../shared/maestro-lib/client/peer-mirror';
import type { AgentRecord } from '../../../../shared/maestro-lib/store/records';
import {
	WEB_BRIDGE_RECONCILE_EVENT,
	type WebBridgeReconcileDetail,
} from '../../../../shared/webClientConfig';
import { usePeerMirrorBridge } from '../../../../renderer/hooks/federation/usePeerMirrorBridge';
import { useFederationStationStore } from '../../../../renderer/services/federationStations';
import { startHostedAgentSync } from '../../../../renderer/services/hostedAgentSync';
import { useBatchStore } from '../../../../renderer/stores/batchStore';
import { usePeerMirrorStore } from '../../../../renderer/stores/peerMirrorStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { resetStores } from '../../../helpers';
import { installLocalStorageMock } from '../../../helpers/mockLocalStorage';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import { createMockMaestro } from '../../../setup-maestro-mock';

const sideEffects = vi.hoisted(() => ({
	createPendingHostTabs: vi.fn(),
	retryConnectionOutagesNow: vi.fn(),
	fireHostStartedMentions: vi.fn(),
	followHostedHandoffs: vi.fn(),
	notifyAutoRunComplete: vi.fn(),
}));

vi.mock('../../../../renderer/services/hostedTurns', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../../renderer/services/hostedTurns')>();
	return {
		...actual,
		createPendingHostTabs: (...args: Parameters<typeof actual.createPendingHostTabs>) => {
			sideEffects.createPendingHostTabs(...args);
			return actual.createPendingHostTabs(...args);
		},
	};
});

vi.mock('../../../../renderer/stores/retryStore', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../../renderer/stores/retryStore')>();
	return {
		...actual,
		retryConnectionOutagesNow: (...args: Parameters<typeof actual.retryConnectionOutagesNow>) => {
			sideEffects.retryConnectionOutagesNow(...args);
			return actual.retryConnectionOutagesNow(...args);
		},
	};
});

vi.mock('../../../../renderer/services/hostedQueuedTurn', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../../renderer/services/hostedQueuedTurn')>();
	return {
		...actual,
		fireHostStartedMentions: (...args: Parameters<typeof actual.fireHostStartedMentions>) => {
			sideEffects.fireHostStartedMentions(...args);
			return actual.fireHostStartedMentions(...args);
		},
	};
});

vi.mock('../../../../renderer/services/crossAgentHandoff', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../../renderer/services/crossAgentHandoff')>();
	return {
		...actual,
		followHostedHandoffs: (...args: Parameters<typeof actual.followHostedHandoffs>) => {
			sideEffects.followHostedHandoffs(...args);
			return actual.followHostedHandoffs(...args);
		},
	};
});

vi.mock('../../../../renderer/services/autoRunCompletion', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../../renderer/services/autoRunCompletion')>();
	return {
		...actual,
		notifyAutoRunComplete: (...args: Parameters<typeof actual.notifyAutoRunComplete>) => {
			sideEffects.notifyAutoRunComplete(...args);
		},
	};
});

const agent = (id: string, state: 'idle' | 'busy' = 'idle'): AgentRecord => ({
	id,
	name: `Agent ${id}`,
	toolType: 'claude-code',
	activeTabId: 't1',
	aiTabs: [{ id: 't1', name: 'Main', agentSessionId: `s-${id}`, state }],
});

function peerWith(peerId: string, agents: AgentRecord[]): MirroredPeer {
	return {
		...replacePeerAgents(
			createMirroredPeer({ peerId, remoteId: `r-${peerId}`, name: peerId }),
			agents,
			[],
			100
		).peer,
		connection: 'connected',
	};
}

if (!window.maestro) {
	Object.defineProperty(window, 'maestro', {
		configurable: true,
		writable: true,
		value: createMockMaestro(),
	});
}
const maestro = window.maestro as unknown as Record<string, unknown>;
const flush = () => act(async () => undefined);

describe('peerMirrorStore monotonic revision and generation watermark', () => {
	beforeEach(() => {
		resetStores(usePeerMirrorStore);
	});

	it('rejects stale pushes with older generation or revision <= lastRevision after hydrate', () => {
		const store = usePeerMirrorStore.getState();
		store.hydrate([peerWith('box', [agent('a1')])], { revision: 10, generation: 2 });

		expect(usePeerMirrorStore.getState()).toMatchObject({
			enabled: true,
			generation: 2,
			lastRevision: 10,
		});

		// Older generation push is ignored even with a higher revision number.
		usePeerMirrorStore.getState().applyPush({
			peerId: 'box',
			event: { type: 'agent.updated', agent: agent('stale-gen') },
			generation: 1,
			revision: 99,
		});
		expect(usePeerMirrorStore.getState().peers.box.agents.map((a) => a.id)).toEqual(['a1']);
		expect(usePeerMirrorStore.getState().generation).toBe(2);
		expect(usePeerMirrorStore.getState().lastRevision).toBe(10);

		// Same generation with revision <= lastRevision is ignored.
		usePeerMirrorStore.getState().applyPush({
			peerId: 'box',
			event: { type: 'agent.updated', agent: agent('dup-eq') },
			generation: 2,
			revision: 10,
		});
		usePeerMirrorStore.getState().applyPush({
			peerId: 'box',
			event: { type: 'agent.updated', agent: agent('dup-old') },
			generation: 2,
			revision: 9,
		});
		expect(usePeerMirrorStore.getState().peers.box.agents.map((a) => a.id)).toEqual(['a1']);
		expect(usePeerMirrorStore.getState().lastRevision).toBe(10);

		// Same generation with revision > lastRevision is applied and advances lastRevision.
		usePeerMirrorStore.getState().applyPush({
			peerId: 'box',
			event: { type: 'agent.updated', agent: agent('a2') },
			generation: 2,
			revision: 11,
		});
		expect(usePeerMirrorStore.getState().peers.box.agents.map((a) => a.id)).toEqual(['a1', 'a2']);
		expect(usePeerMirrorStore.getState().lastRevision).toBe(11);

		// Newer generation resets revision watermark to the new generation's revision.
		usePeerMirrorStore.getState().applyPush({
			peerId: 'box',
			event: { type: 'agent.updated', agent: agent('a3') },
			generation: 3,
			revision: 1,
		});
		expect(usePeerMirrorStore.getState().peers.box.agents.map((a) => a.id)).toEqual([
			'a1',
			'a2',
			'a3',
		]);
		expect(usePeerMirrorStore.getState().generation).toBe(3);
		expect(usePeerMirrorStore.getState().lastRevision).toBe(1);

		// Reset clears generation and lastRevision.
		usePeerMirrorStore.getState().reset();
		expect(usePeerMirrorStore.getState()).toMatchObject({
			enabled: false,
			generation: undefined,
			lastRevision: 0,
		});
	});
});

describe('usePeerMirrorBridge authoritative reconnect recovery', () => {
	beforeEach(() => {
		resetStores(
			usePeerMirrorStore,
			useSessionStore,
			useSettingsStore,
			useFederationStationStore,
			useBatchStore
		);
		installLocalStorageMock();
	});

	afterEach(() => {
		delete maestro.federation;
	});

	it('rehydrates snapshot and stations on WEB_BRIDGE_RECONCILE_EVENT and registers waitUntil', async () => {
		const eventListeners = new Set<(push: MirrorPush) => void>();
		const snapshotQueue: Array<{
			resolve: (value: { peers: MirroredPeer[]; revision?: number; generation?: number }) => void;
			reject: (error: Error) => void;
		}> = [];
		const snapshot = vi.fn(
			() =>
				new Promise<{ peers: MirroredPeer[]; revision?: number; generation?: number }>(
					(resolve, reject) => {
						snapshotQueue.push({ resolve, reject });
					}
				)
		);
		const stations = vi
			.fn()
			.mockResolvedValueOnce([{ remoteId: 'r-box', name: 'box', peerId: 'box', linked: true }])
			.mockResolvedValueOnce([
				{ remoteId: 'r-box', name: 'box', peerId: 'box', linked: true },
				{ remoteId: 'r-gpu', name: 'gpu', peerId: 'gpu', linked: true },
			]);

		maestro.federation = {
			status: vi.fn(),
			peers: vi.fn(),
			snapshot,
			stations,
			transcript: vi.fn(),
			reconnect: vi.fn(),
			onEvent: vi.fn((listener: (push: MirrorPush) => void) => {
				eventListeners.add(listener);
				return () => eventListeners.delete(listener);
			}),
			onReset: vi.fn(() => () => {}),
		};
		const emit = (push: MirrorPush) => eventListeners.forEach((listener) => listener(push));

		// Preserve collapsed UI flag across station refresh (federationStations stores collapsed
		// preferences in localStorage under maestro.federation.station.collapsed:<remoteId>).
		localStorage.setItem('maestro.federation.station.collapsed:r-box', 'true');

		const { unmount } = renderHook(() => usePeerMirrorBridge());
		expect(snapshot).toHaveBeenCalledTimes(1);
		expect(stations).toHaveBeenCalledTimes(1);

		snapshotQueue.shift()!.resolve({
			peers: [peerWith('box', [agent('a1')])],
			revision: 5,
			generation: 1,
		});
		await flush();
		expect(usePeerMirrorStore.getState()).toMatchObject({
			enabled: true,
			generation: 1,
			lastRevision: 5,
		});
		expect(stations).toHaveBeenCalledTimes(1);

		// Fire authoritative reconcile event as electron-shim does after reconnect.
		const work: Promise<void>[] = [];
		const controller = new AbortController();
		act(() => {
			window.dispatchEvent(
				new CustomEvent<WebBridgeReconcileDetail>(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: controller.signal,
						waitUntil: (promise) => work.push(promise),
					},
				})
			);
		});

		expect(work).toHaveLength(1);
		expect(snapshot).toHaveBeenCalledTimes(2);

		// While reconcile snapshot is in flight, buffer both a stale push (rev 7) and a newer push (rev 9).
		act(() => {
			emit({
				peerId: 'box',
				event: { type: 'agent.updated', agent: agent('already-covered') },
				generation: 2,
				revision: 7,
			});
			emit({
				peerId: 'box',
				event: { type: 'agent.updated', agent: agent('a-after-snapshot') },
				generation: 2,
				revision: 9,
			});
		});

		// Resolve reconcile snapshot at generation 2, revision 8.
		snapshotQueue.shift()!.resolve({
			peers: [peerWith('box', [agent('a-rehydrated')])],
			revision: 8,
			generation: 2,
		});

		await act(async () => {
			await Promise.all(work);
		});

		const state = usePeerMirrorStore.getState();
		expect(state.generation).toBe(2);
		expect(state.lastRevision).toBe(9);
		expect(state.peers.box.agents.map((a) => a.id)).toEqual(['a-rehydrated', 'a-after-snapshot']);

		// Linked stations refreshed while preserving local collapsed state.
		expect(useFederationStationStore.getState().links).toEqual([
			{ remoteId: 'r-box', name: 'box', peerId: 'box', linked: true, collapsed: true },
			{ remoteId: 'r-gpu', name: 'gpu', peerId: 'gpu', linked: true, collapsed: false },
		]);

		unmount();
	});

	it('rejects the waitUntil promise if authoritative snapshot reload fails', async () => {
		const snapshot = vi
			.fn()
			.mockResolvedValueOnce({
				peers: [peerWith('box', [agent('a1')])],
				revision: 1,
				generation: 1,
			})
			.mockRejectedValueOnce(new Error('bridge lost during recovery'));

		maestro.federation = {
			status: vi.fn(),
			peers: vi.fn(),
			snapshot,
			transcript: vi.fn(),
			reconnect: vi.fn(),
			onEvent: vi.fn(() => () => {}),
			onReset: vi.fn(() => () => {}),
		};

		const { unmount } = renderHook(() => usePeerMirrorBridge());
		await flush();

		const work: Promise<void>[] = [];
		const controller = new AbortController();
		act(() => {
			window.dispatchEvent(
				new CustomEvent<WebBridgeReconcileDetail>(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: controller.signal,
						waitUntil: (promise) => work.push(promise),
					},
				})
			);
		});

		expect(work).toHaveLength(1);
		await expect(work[0]).rejects.toThrow('bridge lost during recovery');
		unmount();
	});

	it('stops handling WEB_BRIDGE_RECONCILE_EVENT after unmount', async () => {
		const snapshot = vi.fn().mockResolvedValue({
			peers: [peerWith('box', [agent('a1')])],
			revision: 1,
			generation: 1,
		});

		maestro.federation = {
			status: vi.fn(),
			peers: vi.fn(),
			snapshot,
			transcript: vi.fn(),
			reconnect: vi.fn(),
			onEvent: vi.fn(() => () => {}),
			onReset: vi.fn(() => () => {}),
		};

		const { unmount } = renderHook(() => usePeerMirrorBridge());
		await flush();
		expect(snapshot).toHaveBeenCalledTimes(1);

		unmount();

		const work: Promise<void>[] = [];
		act(() => {
			window.dispatchEvent(
				new CustomEvent<WebBridgeReconcileDetail>(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						waitUntil: (promise) => work.push(promise),
					},
				})
			);
		});

		expect(work).toHaveLength(0);
		expect(snapshot).toHaveBeenCalledTimes(1);
	});
});

describe('startHostedAgentSync readOnlyProjection mode', () => {
	const transcript = vi.fn();

	beforeEach(() => {
		resetStores(usePeerMirrorStore, useSessionStore, useSettingsStore, useBatchStore);
		vi.clearAllMocks();
		useSettingsStore.setState({ federationHostedAgents: true });
		transcript.mockResolvedValue([
			{ id: 'e1', timestamp: 1, source: 'ai', text: 'live browser transcript' },
		]);
		maestro.federation = { transcript };
	});

	afterEach(() => {
		delete maestro.federation;
	});

	it('projects hosted sessions and active transcripts without invoking hub-owned side-effects', async () => {
		const hostedRow = createMockSession({
			id: 'row-1',
			liftedTo: { peer: 'box', agentId: 'h1', at: 1 },
			activeTabId: 't1',
			aiTabs: [createMockAITab({ id: 't1', logs: [] })],
			state: 'idle',
		});
		useSessionStore.setState({ sessions: [hostedRow], activeSessionId: 'row-1' });
		usePeerMirrorStore
			.getState()
			.hydrate([peerWith('box', [agent('h1', 'busy')])], { revision: 1, generation: 1 });

		const stop = startHostedAgentSync({
			announcesRunEnds: false,
			readOnlyProjection: true,
		});
		await flush();
		await flush();

		// Live projection and active tab transcript read still run.
		const projected = useSessionStore.getState().sessions[0];
		expect(projected.state).toBe('busy');
		expect(projected.aiTabs[0].state).toBe('busy');
		expect(transcript).toHaveBeenCalledWith('box', 'h1', 't1', expect.any(Object));
		expect(projected.aiTabs[0].logs.map((entry) => entry.text)).toEqual([
			'live browser transcript',
		]);

		// Hub-owned write/retry/handoff side-effects are skipped, while window-owned
		// hosted @mention consults still fire in the sending window.
		expect(sideEffects.createPendingHostTabs).not.toHaveBeenCalled();
		expect(sideEffects.retryConnectionOutagesNow).not.toHaveBeenCalled();
		expect(sideEffects.fireHostStartedMentions).toHaveBeenCalled();
		expect(sideEffects.followHostedHandoffs).not.toHaveBeenCalled();

		// Turning hosting off does not release local records from a read-only projection.
		act(() => {
			useSettingsStore.setState({ federationHostedAgents: false });
		});
		await flush();
		expect(useSessionStore.getState().sessions[0].state).toBe('busy');

		stop();
	});
});
