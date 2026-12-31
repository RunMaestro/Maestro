/**
 * interruptTurn(): the one Stop behind the desktop pill, the REST route and
 * `maestro-cli interrupt`.
 *
 * The agent-level stop (no tabId) is driven end to end through the hook in
 * hooks/useInterruptHandler.test.ts. This file covers what only a remote caller
 * reaches: the tab scope, the result shape, and the failure codes.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {} from '../../../renderer/global';
import { AGENT_MODES, createMockSession, createModeSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { QueuedItem, Session } from '../../../renderer/types';
import { TURN_CANCELED_NOTE } from '../../../shared/maestro-lib/store/transcript';

vi.mock('../../../renderer/stores/retryStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/retryStore')>()),
	stopRetriesForAgent: vi.fn(() => 0),
	cancelContextCompaction: vi.fn(() => 0),
}));
vi.mock('../../../renderer/services/crossAgentHandoff', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/crossAgentHandoff')>()),
	dropMentionHandoffs: vi.fn(),
}));
vi.mock('../../../renderer/services/hostedQueuedTurn', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../renderer/services/hostedQueuedTurn')>();
	return {
		...actual,
		dropStoppedHostStartMentions: vi.fn(actual.dropStoppedHostStartMentions),
		settleStoppedHostStartMentions: vi.fn(actual.settleStoppedHostStartMentions),
	};
});
vi.mock('../../../renderer/services/peerMirror', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/peerMirror')>()),
	// A desktop host of this build: it stopped every tab asked, and names the queue items its Stop
	// ended (none here).
	interruptMirroredAgent: vi.fn(async () => ({
		notStoppedTabIds: [] as string[],
		stoppedItemIds: [] as string[],
	})),
}));

import {
	interruptTurn,
	interruptTurnFromUI,
	isTurnCutByQuit,
	keepTurnsCutByQuit,
	registerTurnInterruptDeps,
	resetTurnsCutByQuitForTests,
	STOP_NOT_SENT_NOTE,
} from '../../../renderer/services/turnInterrupt';
import { BridgeTransportError } from '../../../shared/bridgeError';
import {
	registerBatchedOutputFlush,
	registerSessionPersistenceFlush,
} from '../../../renderer/services/sessionPersistenceFlush';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { runningQueuedItemIds } from '../../../renderer/utils/tabHelpers';
import { cancelContextCompaction, stopRetriesForAgent } from '../../../renderer/stores/retryStore';
import { dropMentionHandoffs } from '../../../renderer/services/crossAgentHandoff';
import { interruptMirroredAgent } from '../../../renderer/services/peerMirror';
import {
	dropStoppedHostStartMentions,
	settleStoppedHostStartMentions,
} from '../../../renderer/services/hostedQueuedTurn';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { createMirroredPeer } from '../../../shared/maestro-lib/client/peer-mirror';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useCrossAgentInFlightStore } from '../../../renderer/stores/crossAgentInFlightStore';

const originalMaestro = window.maestro;
const processApi = {
	interrupt: vi.fn(),
	kill: vi.fn(),
	cancelCommand: vi.fn(),
	getActiveProcesses: vi.fn(),
};
const crossAgentApi = { cancel: vi.fn() };

/** An agent with a busy tab-a, a busy tab-b and an idle tab-c; tab-a is active. */
function seedAgent(overrides: Partial<Session> = {}): Session {
	const session = createMockSession({
		id: 'agent-1',
		state: 'busy',
		busySource: 'ai',
		aiTabs: [
			createMockAITab({
				id: 'tab-a',
				state: 'busy',
				logs: [{ id: 'l1', timestamp: 1, source: 'user', text: 'go' }],
			}),
			createMockAITab({
				id: 'tab-b',
				state: 'busy',
				logs: [
					{ id: 'l2', timestamp: 2, source: 'user', text: 'go' },
					{ id: 'l3', timestamp: 3, source: 'thinking', text: 'hmm' },
				],
			}),
			createMockAITab({ id: 'tab-c', state: 'idle' }),
		],
		activeTabId: 'tab-a',
		...overrides,
	});
	useSessionStore.setState({ sessions: [session], activeSessionId: session.id } as any);
	return session;
}

const agent = () => useSessionStore.getState().sessions[0];
const tab = (id: string) => agent().aiTabs.find((t) => t.id === id)!;

beforeEach(() => {
	vi.clearAllMocks();
	processApi.interrupt.mockResolvedValue(true);
	processApi.kill.mockResolvedValue(undefined);
	processApi.cancelCommand.mockResolvedValue(false);
	processApi.getActiveProcesses.mockResolvedValue([]);
	crossAgentApi.cancel.mockResolvedValue({ canceled: 0 });
	window.maestro = {
		...originalMaestro,
		process: { ...originalMaestro.process, ...processApi },
		crossAgent: { ...originalMaestro.crossAgent, ...crossAgentApi },
	} as typeof window.maestro;
	registerTurnInterruptDeps(null);
	const peer = createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' });
	usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
});

afterEach(() => {
	window.maestro = originalMaestro;
	registerTurnInterruptDeps(null);
	usePeerMirrorStore.getState().reset();
});

describe('interruptTurn: lookup failures', () => {
	it('answers AGENT_NOT_FOUND and touches nothing', async () => {
		useSessionStore.setState({ sessions: [] } as any);

		const result = await interruptTurn('ghost', { tabId: 'tab-a' });

		expect(result).toMatchObject({
			success: false,
			code: 'AGENT_NOT_FOUND',
			sessionId: 'ghost',
			tabId: 'tab-a',
			wasBusy: false,
		});
		expect(stopRetriesForAgent).not.toHaveBeenCalled();
		expect(processApi.interrupt).not.toHaveBeenCalled();
	});

	it('answers TAB_NOT_FOUND for a tab the agent does not have', async () => {
		seedAgent();

		const result = await interruptTurn('agent-1', { tabId: 'tab-zzz' });

		expect(result).toMatchObject({ success: false, code: 'TAB_NOT_FOUND', tabId: 'tab-zzz' });
		expect(processApi.interrupt).not.toHaveBeenCalled();
		expect(agent().state).toBe('busy');
	});
});

describe('interruptTurn: one tab', () => {
	it("signals that tab's per-tab process and its forced-parallel sibling only", async () => {
		seedAgent();
		processApi.getActiveProcesses.mockResolvedValue([
			{ sessionId: 'agent-1-ai-tab-a' },
			{ sessionId: 'agent-1-ai-tab-b' },
			{ sessionId: 'agent-1-ai-tab-b-fp-1700' },
		]);

		await interruptTurn('agent-1', { tabId: 'tab-b' });

		expect(processApi.interrupt.mock.calls.map(([id]) => id)).toEqual([
			'agent-1-ai-tab-b',
			'agent-1-ai-tab-b-fp-1700',
		]);
	});

	it('narrows the retry, compaction, hand-off and consult cancel to that tab', async () => {
		seedAgent();
		const cancelPendingSynopsis = vi.fn().mockResolvedValue(undefined);
		registerTurnInterruptDeps({
			cancelPendingSynopsis,
			processQueuedItem: vi.fn(),
			ownsQueue: () => true,
		});

		await interruptTurn('agent-1', { tabId: 'tab-b' });

		expect(stopRetriesForAgent).toHaveBeenCalledWith('agent-1', 'tab-b');
		expect(cancelContextCompaction).toHaveBeenCalledWith('agent-1', 'tab-b');
		expect(dropMentionHandoffs).toHaveBeenCalledWith('agent-1', 'tab-b');
		expect(crossAgentApi.cancel).toHaveBeenCalledWith('agent-1', 'tab-b');
		// A synopsis carries no tab id, so only an agent-level stop ends it.
		expect(cancelPendingSynopsis).not.toHaveBeenCalled();
	});

	it('idles that tab and leaves the agent busy on its other turn', async () => {
		seedAgent();

		const result = await interruptTurn('agent-1', { tabId: 'tab-b' });

		expect(result).toEqual({
			success: true,
			sessionId: 'agent-1',
			tabId: 'tab-b',
			wasBusy: true,
			interrupted: true,
			stoppedTabIds: ['tab-b'],
			stoppedItemIds: [],
			exited: false,
		});
		expect(tab('tab-b').state).toBe('idle');
		expect(tab('tab-b').logs.map((l) => l.source)).toEqual(['user', 'system']);
		expect(tab('tab-b').logs.at(-1)?.text).toBe('Canceled by user');
		expect(tab('tab-a').state).toBe('busy');
		expect(tab('tab-a').logs).toHaveLength(1);
		expect(agent().state).toBe('busy');
	});

	it('closes the stopped turn above a queued message the host has already started', async () => {
		seedAgent();
		processApi.interrupt.mockImplementationOnce(async () => {
			useSessionStore.setState((s) => ({
				sessions: s.sessions.map((session) => ({
					...session,
					aiTabs: session.aiTabs.map((t) =>
						t.id === 'tab-b'
							? {
									...t,
									logs: [
										...t.logs,
										{ id: 'l4', timestamp: 4, source: 'user' as const, text: 'next' },
									],
								}
							: t
					),
				})),
			}));
			return true;
		});

		await interruptTurn('agent-1', { tabId: 'tab-b' });

		expect(tab('tab-b').logs.map((l) => l.text)).toEqual(['go', 'Canceled by user', 'next']);
		expect(tab('tab-b').state).toBe('busy');
	});

	it('idles the agent when the stopped tab was its only turn', async () => {
		seedAgent({
			aiTabs: [
				createMockAITab({ id: 'tab-a', state: 'idle' }),
				createMockAITab({ id: 'tab-b', state: 'busy' }),
			],
		});

		await interruptTurn('agent-1', { tabId: 'tab-b' });

		expect(agent().state).toBe('idle');
	});

	it('holds the queue behind a plain Stop in Studio, and not when the stop is there to send', async () => {
		const queue = (['q1', 'q2'] as const).map((id) => ({
			id,
			timestamp: 1,
			tabId: 'tab-b',
			type: 'message' as const,
			text: id,
		}));
		const heldAtSignal: boolean[][] = [];
		processApi.interrupt.mockImplementation(async () => {
			heldAtSignal.push(agent().executionQueue.map((item) => !!item.paused));
			return true;
		});
		const stop = async (studio: boolean, sendNext: boolean) => {
			useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio } }));
			seedAgent({ executionQueue: queue });
			await interruptTurnFromUI('agent-1', 'tab-b', { sendNext });
		};

		await stop(true, false);
		await stop(true, true);
		await stop(false, false);

		expect(heldAtSignal).toEqual([
			[true, true],
			[false, false],
			[false, false],
		]);
	});

	it('leaves the queue to the exit listener', async () => {
		const queued: QueuedItem = {
			id: 'q1',
			timestamp: 1,
			tabId: 'tab-b',
			type: 'message',
			text: 'next',
		};
		seedAgent({ executionQueue: [queued] });
		const processQueuedItem = vi.fn().mockResolvedValue(undefined);
		registerTurnInterruptDeps({
			cancelPendingSynopsis: vi.fn(),
			processQueuedItem,
			ownsQueue: () => true,
		});

		await interruptTurn('agent-1', { tabId: 'tab-b' });

		expect(agent().executionQueue).toEqual([queued]);
		expect(processQueuedItem).not.toHaveBeenCalled();
	});
});

// Parity M27: a Stop names the queue items whose turns it ended, read in the same tick as the
// signal, so a Federation client of a desktop host knows which waiting message was the stopped
// turn while the host's queue frames still trail.
describe('interruptTurn: the queue items a Stop ended (M27)', () => {
	it.each(AGENT_MODES)(
		'%s: names the queue item the stopped tab ran, never a steer into it, and no item for a turn sent from the composer',
		async (mode) => {
			useSettingsStore.setState({ federationHostedAgents: true });
			processApi.interrupt.mockResolvedValue(true);
			processApi.getActiveProcesses.mockResolvedValue([]);
			crossAgentApi.cancel.mockResolvedValue({ canceled: 0 });
			if (mode === 'hosted') {
				// The host's own Stop names it (this build's desktop host, `interrupt_turn`).
				vi.mocked(interruptMirroredAgent).mockResolvedValueOnce({
					notStoppedTabIds: [],
					stoppedItemIds: ['q-9'],
				});
			}
			const { sshRemoteId, sessionSshRemoteConfig, liftedTo } = createModeSession(mode);
			seedAgent({
				sshRemoteId,
				sessionSshRemoteConfig,
				liftedTo,
				aiTabs: [
					createMockAITab({
						id: 'tab-a',
						state: 'busy',
						logs: [{ id: 'l1', timestamp: 1, source: 'user', text: 'go' }],
					}),
					createMockAITab({
						id: 'tab-b',
						state: 'busy',
						logs: [
							{ id: 'l0', timestamp: 1, source: 'user', text: 'first', queuedItemId: 'q-1' },
							{ id: 'l2', timestamp: 2, source: 'user', text: 'second', queuedItemId: 'q-9' },
							// A message steered into the running turn started no turn of its own (M29).
							{
								id: 'l3',
								timestamp: 3,
								source: 'user',
								text: 'and also',
								queuedItemId: 'q-steer',
								steered: true,
							},
						],
					}),
				],
			});

			const named = await interruptTurn('agent-1', { tabId: 'tab-b' });
			expect(named).toMatchObject({ success: true, stoppedTabIds: ['tab-b'] });
			expect(named.stoppedItemIds).toEqual(['q-9']);

			if (mode === 'hosted') {
				vi.mocked(interruptMirroredAgent).mockResolvedValueOnce({
					notStoppedTabIds: [],
					stoppedItemIds: [],
				});
			}
			const composed = await interruptTurn('agent-1', { tabId: 'tab-a' });
			expect(composed.stoppedItemIds).toEqual([]);
		}
	);

	// Greptile and CodeRabbit on #2162: a steer the agent took as input of its own waits inside the
	// running turn, then runs as its follow-up with no start recorded between: a Stop names both.
	it('names the running turn and each steer queued after it, and no steer the turn absorbed', () => {
		const steer = (id: string, steerState: 'queued' | 'absorbed' | 'pending') => ({
			id,
			timestamp: 3,
			source: 'user' as const,
			text: 'and also',
			queuedItemId: id,
			steered: true,
			steerState,
		});
		const turn = {
			id: 'l2',
			timestamp: 2,
			source: 'user' as const,
			text: 'go',
			queuedItemId: 'q-9',
		};
		// The original turn still runs, a steer queued for after it: both.
		expect(runningQueuedItemIds({ state: 'busy', logs: [turn, steer('q-s1', 'queued')] })).toEqual([
			'q-9',
			'q-s1',
		]);
		// An absorbed or still pending steer is part of the turn.
		expect(
			runningQueuedItemIds({
				state: 'busy',
				logs: [turn, steer('q-s2', 'absorbed'), steer('q-s3', 'pending')],
			})
		).toEqual(['q-9']);
		// A turn sent from the composer, with a steer queued after it: the steer.
		const composed = { id: 'l1', timestamp: 1, source: 'user' as const, text: 'typed' };
		expect(
			runningQueuedItemIds({ state: 'busy', logs: [composed, steer('q-s4', 'queued')] })
		).toEqual(['q-s4']);
		expect(runningQueuedItemIds({ state: 'idle', logs: [turn] })).toEqual([]);
	});
});

describe('interruptTurn: queued work after a whole-agent stop', () => {
	const queued: QueuedItem = {
		id: 'q1',
		timestamp: 1,
		tabId: 'tab-c',
		type: 'message',
		text: 'next',
	};

	it('starts the next item in the client that drains the queue', async () => {
		vi.useFakeTimers();
		try {
			seedAgent({ executionQueue: [queued] });
			const processQueuedItem = vi.fn().mockResolvedValue(undefined);
			registerTurnInterruptDeps({
				cancelPendingSynopsis: vi.fn(),
				processQueuedItem,
				ownsQueue: () => true,
			});

			await interruptTurn('agent-1');
			await vi.runAllTimersAsync();

			expect(agent().executionQueue).toEqual([]);
			expect(processQueuedItem).toHaveBeenCalledWith('agent-1', queued);
		} finally {
			vi.useRealTimers();
		}
	});

	it('writes the line on a tab whose consult Stop ended before that tab starts its next message (CodeRabbit on #2154)', async () => {
		vi.useFakeTimers();
		try {
			seedAgent({ executionQueue: [queued] });
			crossAgentApi.cancel.mockResolvedValue({ canceled: 1 });
			useCrossAgentInFlightStore.setState({ requests: {} });
			useCrossAgentInFlightStore.getState().start({
				requestId: 'r-c',
				sourceSessionId: 'agent-1',
				sourceTabId: 'tab-c',
				targetSessionId: 'backend',
				targetAgentName: 'Backend',
				startedAt: 1,
			});
			registerTurnInterruptDeps({
				cancelPendingSynopsis: vi.fn(),
				processQueuedItem: vi.fn().mockResolvedValue(undefined),
				ownsQueue: () => true,
			});

			await interruptTurn('agent-1');
			await vi.runAllTimersAsync();

			const texts = tab('tab-c').logs.map((l) => l.text);
			expect(texts.filter((text) => text === TURN_CANCELED_NOTE)).toHaveLength(1);
			expect(tab('tab-c').state).toBe('busy');
		} finally {
			useCrossAgentInFlightStore.setState({ requests: {} });
			vi.useRealTimers();
		}
	});

	it('leaves the item queued for the owner in a browser client', async () => {
		// The owning desktop renderer's exit listener starts it. Taking it out here
		// either lost it or would send it twice.
		vi.useFakeTimers();
		try {
			seedAgent({ executionQueue: [queued] });
			const processQueuedItem = vi.fn().mockResolvedValue(undefined);
			registerTurnInterruptDeps({
				cancelPendingSynopsis: vi.fn(),
				processQueuedItem,
				ownsQueue: () => false,
			});

			await interruptTurn('agent-1');
			await vi.runAllTimersAsync();

			expect(agent().executionQueue).toEqual([queued]);
			expect(processQueuedItem).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('interruptTurn: whole agent', () => {
	it("signals the active tab first, then every other busy tab, never the bare '-ai' id", async () => {
		seedAgent({ activeTabId: 'tab-c' });

		const result = await interruptTurn('agent-1');

		const signalled = processApi.interrupt.mock.calls.map(([id]) => id);
		expect(signalled[0]).toBe('agent-1-ai-tab-c');
		expect(signalled).toEqual(expect.arrayContaining(['agent-1-ai-tab-a', 'agent-1-ai-tab-b']));
		expect(signalled).not.toContain('agent-1-ai');
		expect(crossAgentApi.cancel).toHaveBeenCalledWith('agent-1', undefined);
		expect(result).toMatchObject({ success: true, tabId: null, wasBusy: true });
		expect(result.stoppedTabIds.sort()).toEqual(['tab-a', 'tab-b']);
		expect(agent().state).toBe('idle');
	});
});

describe('interruptTurn: nothing to stop', () => {
	it('answers wasBusy: false and writes nothing', async () => {
		seedAgent({
			state: 'idle',
			busySource: undefined,
			aiTabs: [createMockAITab({ id: 'tab-a', state: 'idle' })],
		});
		const before = agent();

		const result = await interruptTurn('agent-1');

		expect(result).toEqual({
			success: true,
			sessionId: 'agent-1',
			tabId: null,
			wasBusy: false,
			interrupted: false,
			stoppedTabIds: [],
			exited: false,
		});
		expect(processApi.interrupt).not.toHaveBeenCalled();
		expect(agent()).toBe(before);
	});

	it('counts a pending retry on an idle tab as something to stop', async () => {
		seedAgent({ aiTabs: [createMockAITab({ id: 'tab-a', state: 'idle' })] });
		vi.mocked(stopRetriesForAgent).mockReturnValueOnce(1);

		const result = await interruptTurn('agent-1', { tabId: 'tab-a' });

		expect(result).toMatchObject({ success: true, wasBusy: true, stoppedTabIds: [] });
	});
});

describe('interruptTurn: a closed tab still drawn as running', () => {
	const parked = (id: string) => createMockAITab({ id, state: 'busy', thinkingStartTime: 5 });
	const seedParked = (aiTabs = [createMockAITab({ id: 'tab-a' })]) =>
		seedAgent({ aiTabs, orphanedThinkingTabs: [parked('tab-gone')], thinkingStartTime: 5 });

	it('stops the busy copy of a tab that is open and idle too', async () => {
		seedParked([createMockAITab({ id: 'tab-a' }), createMockAITab({ id: 'tab-gone' })]);
		processApi.interrupt.mockResolvedValue(false);

		const result = await interruptTurn('agent-1', { tabId: 'tab-gone' });

		expect(result).toMatchObject({ wasBusy: true, stoppedTabIds: ['tab-gone'] });
		expect(processApi.interrupt).toHaveBeenCalledWith('agent-1-ai-tab-gone');
		expect(agent().orphanedThinkingTabs).toBeUndefined();
		expect(tab('tab-gone').state).toBe('idle');
		expect(agent().state).toBe('idle');
	});

	it.each([
		['its own Stop', { tabId: 'tab-gone' }],
		['the whole agent Stop', {}],
	])('retires one with no process left, on %s', async (_label, options) => {
		seedParked();
		processApi.interrupt.mockResolvedValue(false);

		expect(await interruptTurn('agent-1', options)).toMatchObject({ wasBusy: true });

		expect(agent().orphanedThinkingTabs).toBeUndefined();
		expect(agent().state).toBe('idle');
	});

	it('leaves one that still runs as a forced-parallel turn', async () => {
		seedParked();
		processApi.getActiveProcesses.mockResolvedValue([{ sessionId: 'agent-1-ai-tab-gone-fp-1' }]);
		processApi.interrupt.mockImplementation(async (id: string) => id.endsWith('-fp-1'));

		await interruptTurn('agent-1', { tabId: 'tab-gone' });

		expect(agent().orphanedThinkingTabs?.map((t) => t.state)).toEqual(['busy']);
	});

	it('leaves one whose process took the signal to its exit', async () => {
		seedParked();

		await interruptTurn('agent-1', { tabId: 'tab-gone' });

		expect(agent().orphanedThinkingTabs?.map((t) => t.state)).toEqual(['busy']);
	});
});

describe('interruptTurn: a signal that fails', () => {
	it('reports SIGNAL_FAILED to a remote caller and settles nothing', async () => {
		seedAgent();
		processApi.interrupt.mockRejectedValueOnce(new Error('EPERM'));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const result = await interruptTurn('agent-1', { tabId: 'tab-b' });

		expect(result).toMatchObject({
			success: false,
			code: 'SIGNAL_FAILED',
			error: 'EPERM',
			tabId: 'tab-b',
			wasBusy: true,
		});
		expect(processApi.kill).not.toHaveBeenCalled();
		expect(tab('tab-b').state).toBe('busy');
	});

	it('force-kills when the desktop confirms, then settles the tab', async () => {
		seedAgent();
		processApi.interrupt.mockRejectedValueOnce(new Error('EPERM'));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const result = await interruptTurn('agent-1', {
			tabId: 'tab-b',
			confirmForceKill: () => true,
		});

		expect(processApi.kill).toHaveBeenCalledWith('agent-1-ai-tab-b');
		expect(result).toMatchObject({ success: true, interrupted: true, stoppedTabIds: ['tab-b'] });
		expect(tab('tab-b').state).toBe('idle');
		expect(tab('tab-b').logs.at(-1)?.text).toBe('Process forcefully terminated');
	});
});

describe('interruptTurn: Stop while the web bridge reconnects (#2306)', () => {
	const notSent = () =>
		new BridgeTransportError(
			'Not submitted: reconnecting to the host. Your current work is retained.',
			'BRIDGE_RECONNECTING',
			'not-sent',
			'process:interrupt'
		);

	it('fails once with a retryable note, never force-kills, and settles nothing', async () => {
		seedAgent();
		processApi.interrupt.mockRejectedValue(notSent());
		const confirmForceKill = vi.fn(() => true);

		const result = await interruptTurn('agent-1', { confirmForceKill });

		expect(result).toMatchObject({
			success: false,
			code: 'SIGNAL_FAILED',
			error: STOP_NOT_SENT_NOTE,
			wasBusy: true,
		});
		// The kill would be refused the same way: the user is not asked about it.
		expect(confirmForceKill).not.toHaveBeenCalled();
		expect(processApi.kill).not.toHaveBeenCalled();
		// The turn may still run on the host, so the tab stays as it was.
		expect(tab('tab-a').state).toBe('busy');
		expect(tab('tab-a').logs.at(-1)).toMatchObject({ source: 'system', text: STOP_NOT_SENT_NOTE });
		expect(tab('tab-a').logs.some((log) => log.text?.includes('Failed to terminate'))).toBe(false);

		// Pressing Stop again during the same outage adds nothing.
		await interruptTurn('agent-1', { confirmForceKill });
		expect(tab('tab-a').logs.filter((log) => log.text === STOP_NOT_SENT_NOTE)).toHaveLength(1);
	});
});

describe('interruptTurn: an Auto Run task turn, which runs on no tab', () => {
	afterEach(() => {
		useSettingsStore.setState({ federationHostedAgents: false });
		useBatchStore.setState({ batchRunStates: {} } as never);
	});

	it('stops the running Auto Run turn and reports it in every mode', async () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		const results = [];
		for (const mode of AGENT_MODES) {
			vi.clearAllMocks();
			processApi.interrupt.mockResolvedValue(true);
			crossAgentApi.cancel.mockResolvedValue({ canceled: 0 });
			// A goal run's iteration: the agent's tabs are idle and its turn is `-batch-`.
			processApi.getActiveProcesses.mockResolvedValue([
				{ sessionId: 'agent-1-batch-1700', isTerminal: false },
			]);
			useBatchStore.setState({
				batchRunStates: { 'agent-1': { isRunning: true, isStopping: true } },
			} as never);
			const { sshRemoteId, sessionSshRemoteConfig, liftedTo } = createModeSession(mode);
			seedAgent({
				state: 'idle',
				busySource: undefined,
				aiTabs: [createMockAITab({ id: 'tab-a', state: 'idle' })],
				sshRemoteId,
				sessionSshRemoteConfig,
				liftedTo,
			});

			results.push(await interruptTurn('agent-1'));

			if (mode === 'hosted') {
				// The host runs the Auto Run: the stop goes there.
				expect(interruptMirroredAgent).toHaveBeenCalledWith({ remoteId: 'r1' }, 'h1', undefined);
			} else {
				expect(processApi.interrupt.mock.calls.map(([id]) => id)).toContain('agent-1-batch-1700');
			}
		}
		const [local, ssh, hosted] = results;
		expect(local).toEqual({
			success: true,
			sessionId: 'agent-1',
			tabId: null,
			wasBusy: true,
			interrupted: true,
			stoppedTabIds: [],
			stoppedItemIds: [],
			exited: false,
		});
		expect(ssh).toEqual(local);
		expect(hosted).toEqual(local);
	});

	it('leaves the Auto Run turn alone when the stop names one tab', async () => {
		processApi.getActiveProcesses.mockResolvedValue([
			{ sessionId: 'agent-1-batch-1700', isTerminal: false },
		]);
		seedAgent({ aiTabs: [createMockAITab({ id: 'tab-a', state: 'idle' })] });

		const result = await interruptTurn('agent-1', { tabId: 'tab-a' });

		expect(result.wasBusy).toBe(false);
		expect(processApi.interrupt).not.toHaveBeenCalled();
	});
});

describe('interruptTurn: mode parity (local, SSH, hosted)', () => {
	afterEach(() => {
		useSettingsStore.setState({ federationHostedAgents: false });
	});

	it('stops the ordinary SSH turn when hosting is off after the fallback was changed', async () => {
		useSettingsStore.setState({ federationHostedAgents: false });
		const { liftedTo } = createModeSession('hosted');
		seedAgent({
			liftedTo: { ...liftedTo!, hostRemoteId: 'r1' },
			sshRemoteId: 'r2',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r2' },
		});
		const result = await interruptTurn('agent-1', { tabId: 'tab-a' });
		expect(result).toMatchObject({ success: true, interrupted: true, stoppedTabIds: ['tab-a'] });
		expect(processApi.interrupt).toHaveBeenCalledWith('agent-1-ai-tab-a');
		expect(interruptMirroredAgent).not.toHaveBeenCalled();
	});

	it('answers the same Stop in every mode; only the transport differs', async () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		const results = [];
		for (const mode of AGENT_MODES) {
			vi.clearAllMocks();
			processApi.interrupt.mockResolvedValue(true);
			processApi.getActiveProcesses.mockResolvedValue([]);
			crossAgentApi.cancel.mockResolvedValue({ canceled: 0 });
			const { sshRemoteId, sessionSshRemoteConfig, liftedTo } = createModeSession(mode);
			seedAgent({ sshRemoteId, sessionSshRemoteConfig, liftedTo });

			results.push(await interruptTurn('agent-1'));

			if (mode === 'hosted') {
				// The host runs the turn: Stop goes there, and its transcript ends on the same
				// note (`buildTurnTranscript`, record-turn.test.ts).
				expect(interruptMirroredAgent).toHaveBeenCalledWith({ remoteId: 'r1' }, 'h1', undefined);
				expect(processApi.interrupt).not.toHaveBeenCalled();
			} else {
				expect(processApi.interrupt.mock.calls.map(([id]) => id)).toEqual([
					'agent-1-ai-tab-a',
					'agent-1-ai-tab-b',
				]);
				expect(interruptMirroredAgent).not.toHaveBeenCalled();
				expect(tab('tab-a').logs.at(-1)?.text).toBe(TURN_CANCELED_NOTE);
			}
		}
		const [local, ssh, hosted] = results;
		expect(local).toEqual({
			success: true,
			sessionId: 'agent-1',
			tabId: null,
			wasBusy: true,
			interrupted: true,
			stoppedTabIds: ['tab-a', 'tab-b'],
			stoppedItemIds: [],
			exited: false,
		});
		expect(ssh).toEqual(local);
		expect(hosted).toEqual(local);
	});

	// Parity M7: a hosted agent's `@mentions` run on this machine, so Stop ends them here as it
	// does for a local agent: the consults, and the hand-off armed for the turn.
	it.each(AGENT_MODES)("%s: Stop ends the turn's consults and drops its hand-off", async (mode) => {
		useSettingsStore.setState({ federationHostedAgents: true });
		vi.clearAllMocks();
		processApi.interrupt.mockResolvedValue(true);
		processApi.getActiveProcesses.mockResolvedValue([]);
		crossAgentApi.cancel.mockResolvedValue({ canceled: 1 });
		const { sshRemoteId, sessionSshRemoteConfig, liftedTo } = createModeSession(mode);
		seedAgent({ sshRemoteId, sessionSshRemoteConfig, liftedTo });

		const result = await interruptTurn('agent-1', { tabId: 'tab-a' });

		expect(crossAgentApi.cancel).toHaveBeenCalledWith('agent-1', 'tab-a');
		expect(dropMentionHandoffs).toHaveBeenCalledWith('agent-1', 'tab-a');
		// Before any await: a host update meanwhile cannot release the stopped hand-off.
		if (mode === 'hosted') {
			expect(vi.mocked(dropMentionHandoffs).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(interruptMirroredAgent).mock.invocationCallOrder[0]
			);
		}
		expect(result).toMatchObject({ success: true, wasBusy: true, interrupted: true });
	});

	// Parity M25: a consult Stop may have ended waits for the host's answer to the Stop, because a
	// start the host reported before it ran before the host stopped anything.
	it.each([
		['answers', async () => ({ notStoppedTabIds: [], waitingAtStop: ['w1'] })],
		['fails', async () => Promise.reject(new Error('link down'))],
	] as const)(
		'hosted: Stop settles the consults it left waiting only once the host %s (M25)',
		async (outcome, answer) => {
			useSettingsStore.setState({ federationHostedAgents: true });
			vi.clearAllMocks();
			crossAgentApi.cancel.mockResolvedValue({ canceled: 0 });
			let settledBeforeAnswer = true;
			vi.mocked(interruptMirroredAgent).mockImplementationOnce(async () => {
				settledBeforeAnswer = vi.mocked(settleStoppedHostStartMentions).mock.calls.length > 0;
				return answer();
			});
			const { sshRemoteId, sessionSshRemoteConfig, liftedTo } = createModeSession('hosted');
			seedAgent({ sshRemoteId, sessionSshRemoteConfig, liftedTo });

			const stopped = interruptTurn('agent-1', { tabId: 'tab-a' });
			if (outcome === 'answers') {
				await expect(stopped).resolves.toMatchObject({ success: true });
			} else {
				await expect(stopped).rejects.toThrow('link down');
			}

			expect(dropStoppedHostStartMentions).toHaveBeenCalledWith('agent-1', ['tab-a']);
			expect(vi.mocked(dropStoppedHostStartMentions).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(interruptMirroredAgent).mock.invocationCallOrder[0]
			);
			expect(settledBeforeAnswer).toBe(false);
			// The settle is this Stop's own: the token its drop handed back.
			expect(vi.mocked(settleStoppedHostStartMentions).mock.calls[0][0]).toBe(
				vi.mocked(dropStoppedHostStartMentions).mock.results[0].value
			);
			// With the host's own list at the Stop, when the host gave it.
			expect(vi.mocked(settleStoppedHostStartMentions).mock.calls[0][1]).toEqual(
				outcome === 'answers' ? { notStoppedTabIds: [], waitingAtStop: ['w1'] } : undefined
			);
		}
	);

	// Parity M21: Stop during a consult whose tab runs no turn (a mention consulting before its
	// turn, or a tab held for the reply) ends on the same "Canceled by user" line in every mode.
	it.each(AGENT_MODES)(
		'%s: Stop during a consult ends the tab on the same "Canceled by user" line (M21)',
		async (mode) => {
			useSettingsStore.setState({ federationHostedAgents: true });
			vi.clearAllMocks();
			processApi.interrupt.mockResolvedValue(true);
			processApi.getActiveProcesses.mockResolvedValue([]);
			crossAgentApi.cancel.mockResolvedValue({ canceled: 1 });
			const { sshRemoteId, sessionSshRemoteConfig, liftedTo } = createModeSession(mode);
			const seeded = seedAgent({ sshRemoteId, sessionSshRemoteConfig, liftedTo });
			useSessionStore.setState({
				sessions: [
					{
						...seeded,
						state: 'idle',
						busySource: undefined,
						aiTabs: seeded.aiTabs.map((t) => ({ ...t, state: 'idle' as const })),
					},
				],
			} as any);

			const result = await interruptTurn('agent-1', { tabId: 'tab-a' });

			expect(result).toMatchObject({ success: true, wasBusy: true });
			expect(tab('tab-a').state).toBe('idle');
			expect(tab('tab-a').logs.filter((l) => l.text === TURN_CANCELED_NOTE)).toHaveLength(1);
			expect(tab('tab-a').logs.at(-1)?.text).toBe(TURN_CANCELED_NOTE);
		}
	);

	// Parity M21 (review of #2154): the line goes on the tab whose consult Stop ended, not on the
	// active tab, through the same settle in every mode.
	it.each(AGENT_MODES)(
		'%s: a whole-agent Stop writes "Canceled by user" on the tab whose consult it ended (M21)',
		async (mode) => {
			useSettingsStore.setState({ federationHostedAgents: true });
			vi.clearAllMocks();
			processApi.interrupt.mockResolvedValue(true);
			processApi.getActiveProcesses.mockResolvedValue([]);
			crossAgentApi.cancel.mockResolvedValue({ canceled: 1 });
			const { sshRemoteId, sessionSshRemoteConfig, liftedTo } = createModeSession(mode);
			const seeded = seedAgent({ sshRemoteId, sessionSshRemoteConfig, liftedTo });
			useSessionStore.setState({
				sessions: [
					{
						...seeded,
						state: 'idle',
						busySource: undefined,
						aiTabs: seeded.aiTabs.map((t) => ({ ...t, state: 'idle' as const })),
					},
				],
			} as any);
			useCrossAgentInFlightStore.setState({ requests: {} });
			useCrossAgentInFlightStore.getState().start({
				requestId: 'r1',
				sourceSessionId: 'agent-1',
				sourceTabId: 'tab-c',
				targetSessionId: 'backend',
				targetAgentName: 'Backend',
				startedAt: 1,
			});

			const result = await interruptTurn('agent-1');

			expect(result).toMatchObject({ success: true, wasBusy: true });
			const notes = (id: string) => tab(id).logs.filter((l) => l.text === TURN_CANCELED_NOTE);
			expect(notes('tab-c')).toHaveLength(1);
			expect(tab('tab-c').logs.at(-1)?.text).toBe(TURN_CANCELED_NOTE);
			expect(tab('tab-c').state).toBe('idle');
			expect(notes('tab-a')).toHaveLength(0);
			useCrossAgentInFlightStore.setState({ requests: {} });
		}
	);

	it('hosted: a tab whose turn the host stopped gets no second line here (the host writes it) (M21)', async () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		crossAgentApi.cancel.mockResolvedValue({ canceled: 1 });
		const { sshRemoteId, sessionSshRemoteConfig, liftedTo } = createModeSession('hosted');
		seedAgent({ sshRemoteId, sessionSshRemoteConfig, liftedTo });

		await interruptTurn('agent-1', { tabId: 'tab-a' });

		expect(interruptMirroredAgent).toHaveBeenCalled();
		expect(tab('tab-a').logs.some((l) => l.text === TURN_CANCELED_NOTE)).toBe(false);
	});

	// Pedsidian, 2026-12-17: a host whose stored record outlived its turn reported the tab busy for
	// 11 hours; Stop reached the host, which had no turn to end, and the tab stayed "Thinking".
	it('hosted: a busy tab the host says has no turn to stop ends here, and only that tab', async () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		vi.mocked(interruptMirroredAgent).mockResolvedValueOnce({
			notStoppedTabIds: ['tab-a'],
			stoppedItemIds: [],
		});
		const { sshRemoteId, sessionSshRemoteConfig, liftedTo } = createModeSession('hosted');
		seedAgent({ sshRemoteId, sessionSshRemoteConfig, liftedTo });

		const result = await interruptTurn('agent-1', { tabId: 'tab-a' });

		expect(result).toMatchObject({ success: true, stoppedTabIds: ['tab-a'] });
		expect(tab('tab-a').state).toBe('idle');
		expect(tab('tab-a').thinkingStartTime).toBeUndefined();
		expect(tab('tab-b').state).toBe('busy');
		expect(agent().state).toBe('busy');
	});

	it('hosted: a tab the host stopped is left for the host to report idle', async () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		const { sshRemoteId, sessionSshRemoteConfig, liftedTo } = createModeSession('hosted');
		seedAgent({ sshRemoteId, sessionSshRemoteConfig, liftedTo });

		await interruptTurn('agent-1', { tabId: 'tab-a' });

		// The host's own report draws the end of a turn it stopped, with the note it writes.
		expect(tab('tab-a').state).toBe('busy');
	});
});

// F-H6-4: a confirmed quit kills every turn process and exits at once, so the turn's partial reply
// (a stream-json provider holds it in main until the turn ends) and its note are saved first.
describe('keepTurnsCutByQuit: a quit keeps what each running turn streamed', () => {
	const order: string[] = [];
	const savedLogs: Array<Record<string, string[]>> = [];
	beforeEach(() => {
		order.length = 0;
		savedLogs.length = 0;
		registerBatchedOutputFlush(() => order.push('output'));
		registerSessionPersistenceFlush(async (sessions) => {
			order.push('save');
			savedLogs.push(
				Object.fromEntries(
					(sessions ?? []).flatMap((s) =>
						s.aiTabs.map((t) => [t.id, t.logs.map((l) => `${l.source}:${l.text}`)])
					)
				)
			);
		});
	});
	afterEach(() => {
		registerBatchedOutputFlush(null);
		registerSessionPersistenceFlush(null);
		resetTurnsCutByQuitForTests();
	});

	it.each(['local', 'ssh'] as const)(
		'keeps the unsent answer as the reply, then the cut-turn note, and saves before resolving (%s)',
		async (mode) => {
			const { sshRemoteId, sessionSshRemoteConfig } = createModeSession(mode);
			seedAgent({ sshRemoteId, sessionSshRemoteConfig });
			processApi.getActiveProcesses.mockImplementation(async () => {
				order.push('read');
				return [
					{
						sessionId: 'agent-1-ai-tab-b',
						isTerminal: false,
						unsentAnswer: 'line 001\nline 002\n',
					},
					{ sessionId: 'agent-1-terminal', isTerminal: true, unsentAnswer: 'never' },
				];
			});

			await keepTurnsCutByQuit();

			expect(processApi.getActiveProcesses).toHaveBeenCalledWith({
				includeChildProcesses: false,
				includeUnsentAnswer: true,
			});
			// Output sent before main's read reaches the tab first: the cut is at that read.
			expect(order).toEqual(['read', 'output', 'save']);
			// The thinking row goes, as a Stop drops it; the answer is the reply; the note ends the turn.
			const expected = ['user:go', 'stdout:line 001\nline 002\n', `system:${TURN_CANCELED_NOTE}`];
			expect(tab('tab-b').logs.map((l) => `${l.source}:${l.text}`)).toEqual(expected);
			expect(savedLogs[0]['tab-b']).toEqual(expected);
			// The process is still alive until main kills it: the tab stays busy, so its queue holds.
			expect(tab('tab-b').state).toBe('busy');
			// A busy tab with no live process here is not cut by the quit.
			expect(tab('tab-a').logs.map((l) => l.text)).toEqual(['go']);
			// What the cut tab's process still sends during the save is dropped (CodeRabbit on #2204).
			expect(isTurnCutByQuit('agent-1', 'tab-b')).toBe(true);
			expect(isTurnCutByQuit('agent-1', 'tab-a')).toBe(false);
		}
	);

	it('ends on the note after output that already reached the tab', async () => {
		seedAgent();
		useSessionStore.setState({
			sessions: [
				{
					...agent(),
					aiTabs: agent().aiTabs.map((t) =>
						t.id === 'tab-a'
							? {
									...t,
									logs: [
										...t.logs,
										{ id: 'o1', timestamp: 4, source: 'stdout' as const, text: 'partial' },
									],
								}
							: t
					),
				},
			],
		} as any);
		processApi.getActiveProcesses.mockResolvedValue([
			{ sessionId: 'agent-1-ai-tab-a', isTerminal: false },
		]);

		await keepTurnsCutByQuit();

		expect(tab('tab-a').logs.map((l) => `${l.source}:${l.text}`)).toEqual([
			'user:go',
			'stdout:partial',
			`system:${TURN_CANCELED_NOTE}`,
		]);
	});

	it('leaves a durable SSH turn the quit keeps running untouched', async () => {
		// "Keep turns running when the connection drops": main detaches the turn at quit and
		// reattaches it at launch, so a cut here left a partial and a cancel note above its answer.
		const { sshRemoteId, sessionSshRemoteConfig } = createModeSession('ssh');
		seedAgent({ sshRemoteId, sessionSshRemoteConfig });
		processApi.getActiveProcesses.mockResolvedValue([
			{
				sessionId: 'agent-1-ai-tab-b',
				isTerminal: false,
				unsentAnswer: 'line 001\n',
				outlivesQuit: true,
			},
		]);

		await keepTurnsCutByQuit();

		expect(tab('tab-b').logs.map((l) => `${l.source}:${l.text}`)).toEqual([
			'user:go',
			'thinking:hmm',
		]);
		expect(tab('tab-b').state).toBe('busy');
		expect(order).toEqual(['output']);
		expect(isTurnCutByQuit('agent-1', 'tab-b')).toBe(false);
	});

	it('changes and saves nothing when no turn runs here', async () => {
		seedAgent();
		processApi.getActiveProcesses.mockResolvedValue([
			{ sessionId: 'agent-1-ai-tab-c', isTerminal: false, unsentAnswer: 'late' },
		]);

		await keepTurnsCutByQuit();

		expect(tab('tab-c').logs).toEqual([]);
		expect(order).toEqual(['output']);
	});

	it('preserves sticky thinking and tool history on Stop and settles any running tool', async () => {
		seedAgent({
			aiTabs: [
				{
					id: 'tab-sticky',
					agentSessionId: 'sess-1',
					name: 'Sticky',
					starred: false,
					inputValue: '',
					stagedImages: [],
					createdAt: 1,
					state: 'busy',
					showThinking: 'sticky',
					logs: [
						{ id: 'u1', timestamp: 1, source: 'user', text: 'turn 1' },
						{ id: 't1', timestamp: 2, source: 'thinking', text: 'earlier thought' },
						{
							id: 'tool-1',
							timestamp: 3,
							source: 'tool',
							text: 'edit',
							metadata: { toolState: { status: 'completed', input: { path: 'calc.js' } } },
						},
						{ id: 'a1', timestamp: 4, source: 'stdout', text: 'done' },
						{ id: 'u2', timestamp: 5, source: 'user', text: 'turn 2' },
						{
							id: 'tool-2',
							timestamp: 6,
							source: 'tool',
							text: 'bash',
							metadata: { toolState: { status: 'running', input: { command: 'sleep 99' } } },
						},
					],
				},
			],
			activeTabId: 'tab-sticky',
		} as any);
		processApi.getActiveProcesses.mockResolvedValue([
			{ sessionId: 'agent-1-ai-tab-sticky', isTerminal: false },
		]);

		await interruptTurn('agent-1', { tabId: 'tab-sticky' });

		const logs = tab('tab-sticky').logs;
		expect(logs.map((l) => `${l.source}:${l.text}`)).toEqual([
			'user:turn 1',
			'thinking:earlier thought',
			'tool:edit',
			'stdout:done',
			'user:turn 2',
			'tool:bash',
			`system:${TURN_CANCELED_NOTE}`,
		]);
		expect(logs.find((l) => l.id === 'tool-1')?.metadata?.toolState?.status).toBe('completed');
		expect(logs.find((l) => l.id === 'tool-2')?.metadata?.toolState?.status).toBe('failed');
	});
});
