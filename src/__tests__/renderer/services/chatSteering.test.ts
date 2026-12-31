/**
 * Tests for src/renderer/services/chatSteering.ts - the renderer half of chat
 * steering, and in particular the SECOND answer: the transcript verdict that
 * arrives on maestro-p's stdout after the socket already said `delivered`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { QueuedItem, Session } from '../../../renderer/types';
import { AGENT_MODES, agentModeFields, createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

vi.mock('../../../renderer/stores/notificationStore', () => ({
	notifyToast: vi.fn(),
}));
vi.mock('../../../renderer/stores/centerFlashStore', () => ({
	notifyCenterFlash: vi.fn(),
}));

const web = vi.hoisted(() => ({ isWebDesktop: false }));
vi.mock('../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/utils/runtimeContext')>()),
	isWebDesktop: () => web.isWebDesktop,
}));

import {
	applyCodexTransport,
	applySteeringVerdict,
	pendingSteerCount,
	reconcilePendingSteers,
	resetPendingSteersForTests,
	returnPendingSteersToQueue,
	requestSteerSend,
	settlePendingSteersOnExit,
	STEER_SEND_EVENT,
	steerHostedSentMessage,
	steerNewestQueuedMessage,
	steerQueuedItem,
	steerQueuedItemOrExplain,
} from '../../../renderer/services/chatSteering';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { mergeSessionPersistenceChanges } from '../../../shared/sessionPersistenceMerge';
import {
	createRuntimeSteering,
	type SteerableItem,
} from '../../../shared/maestro-lib/runtime/steering';
import { createExecutionQueue } from '../../../shared/maestro-lib/turns/queue';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import { notifyCenterFlash } from '../../../renderer/stores/centerFlashStore';

const PROCESS_KEY = 'sess-1-ai-tab-1';

const steer = vi.fn();
const maestroProcess = (window as unknown as { maestro: { process: Record<string, unknown> } })
	.maestro.process;

function item(overrides: Partial<QueuedItem> = {}): QueuedItem {
	return {
		id: 'item-a',
		timestamp: 0,
		tabId: 'tab-1',
		type: 'message',
		text: 'go left instead',
		...overrides,
	};
}

// A Claude interactive turn in flight on tab-1: the only shape that can steer.
function steerableSession(queue: QueuedItem[]): Session {
	return createMockSession({
		id: 'sess-1',
		toolType: 'claude-code',
		aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
		activeTabId: 'tab-1',
		claudeInteractive: { mode: 'interactive', modeReason: 'auto' },
		executionQueue: queue,
	} as Partial<Session>);
}

function queue(): QueuedItem[] {
	return useSessionStore.getState().sessions[0].executionQueue;
}

function tabLogs() {
	return useSessionStore.getState().sessions[0].aiTabs[0].logs;
}

/** Steer `item-a` with the socket answering `delivered` under steer id `steer-1`. */
async function deliver(queued: QueuedItem[] = [item()]): Promise<void> {
	useSessionStore.setState({ sessions: [steerableSession(queued)] });
	steer.mockResolvedValue({ type: 'steering', id: 'steer-1', verdict: 'delivered' });
	const result = await steerQueuedItem('sess-1', 'item-a');
	expect(result).toEqual({ outcome: 'delivered', verdict: 'delivered' });
}

beforeEach(() => {
	vi.clearAllMocks();
	resetPendingSteersForTests();
	maestroProcess.steer = steer;
});
afterEach(() => {
	delete maestroProcess.steer;
	delete maestroProcess.getActiveProcesses;
});

describe('applyCodexTransport', () => {
	it('updates the target tab and an orphan without changing another tab', () => {
		const session = steerableSession([]);
		session.aiTabs.push(createMockAITab({ id: 'other-tab', turnCodexTransport: 'app-server' }));
		session.orphanedThinkingTabs = [createMockAITab({ id: 'tab-1' })];
		useSessionStore.setState({ sessions: [session] });

		applyCodexTransport(PROCESS_KEY, 'exec');
		const updated = useSessionStore.getState().sessions[0];
		expect(updated.aiTabs[0].turnCodexTransport).toBe('exec');
		expect(updated.orphanedThinkingTabs![0].turnCodexTransport).toBe('exec');
		expect(updated.aiTabs[1].turnCodexTransport).toBe('app-server');

		applyCodexTransport(PROCESS_KEY, undefined);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].turnCodexTransport).toBeUndefined();
	});

	it('does not overwrite the steering target with a forced parallel process', () => {
		useSessionStore.setState({ sessions: [steerableSession([])] });
		applyCodexTransport(PROCESS_KEY, 'app-server');
		applyCodexTransport(`${PROCESS_KEY}-fp-123`, 'exec');
		expect(useSessionStore.getState().sessions[0].aiTabs[0].turnCodexTransport).toBe('app-server');
	});
});

describe('steerQueuedItem', () => {
	it('takes the item out of the queue and holds it until the transcript answers', async () => {
		await deliver();

		expect(steer).toHaveBeenCalledWith(PROCESS_KEY, 'go left instead');
		expect(queue()).toEqual([]);
		expect(pendingSteerCount()).toBe(1);
	});

	it('puts a refused steer back in the queue, without its bubble', async () => {
		useSessionStore.setState({ sessions: [steerableSession([item()])] });
		steer.mockResolvedValue({
			type: 'steering',
			id: 'steer-1',
			verdict: 'refused',
			refusal: 'blocking-dialog',
			detail: 'a permission prompt',
		});

		const result = await steerQueuedItem('sess-1', 'item-a');

		expect(result).toMatchObject({ outcome: 'refused', refusal: 'blocking-dialog' });
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({
				flashWhenToastsOff: true,
				title: 'Could not steer this turn',
				message:
					'A permission prompt is waiting for an answer, so the message was not typed. It stays queued.',
			})
		);
		expect(queue()).toEqual([{ ...item(), paused: undefined, dispatchRecoveryGeneration: 1 }]);
		expect(pendingSteerCount()).toBe(0);
		expect(tabLogs()).toEqual([]);
	});

	it('retains repeated refused-steer recoveries against older dequeue writes', async () => {
		const baseline = steerableSession([item()]);
		useSessionStore.setState({ sessions: [baseline] });
		steer.mockResolvedValue({
			type: 'steering',
			id: 'steer-1',
			verdict: 'refused',
			refusal: 'blocking-dialog',
		});
		for (let generation = 1; generation <= 2; generation++) {
			await steerQueuedItem('sess-1', 'item-a');
			expect(queue()[0].dispatchRecoveryGeneration).toBe(generation);
			const current = useSessionStore.getState().sessions[0];
			expect(
				mergeSessionPersistenceChanges(
					{ ...baseline, executionQueue: [] },
					current,
					baseline,
					true,
					true
				).executionQueue
			).toEqual(queue());
		}
	});

	it('reports an unknown item as not-found without steering', async () => {
		useSessionStore.setState({ sessions: [steerableSession([item()])] });

		const result = await steerQueuedItem('sess-1', 'ghost');

		expect(result.outcome).toBe('not-found');
		expect(steer).not.toHaveBeenCalled();
	});

	it('reports why an item is not steerable instead of steering it', async () => {
		// The CLI surfaces this reason; the button never renders for it. A Codex agent
		// on the exec transport has no steering channel.
		useSessionStore.setState({
			sessions: [
				{ ...steerableSession([item()]), toolType: 'codex', codexTransport: 'exec' } as Session,
			],
		});

		const result = await steerQueuedItem('sess-1', 'item-a');

		expect(result).toMatchObject({ outcome: 'not-steerable', blockedReason: 'codex-exec' });
		expect(steer).not.toHaveBeenCalled();
		expect(queue()).toEqual([item()]);
	});

	it('pauses the item and reports unconfirmed when the socket answer is unknown', async () => {
		useSessionStore.setState({ sessions: [steerableSession([item()])] });
		steer.mockResolvedValue({ type: 'steering', id: 'steer-1', verdict: 'unknown' });

		const result = await steerQueuedItem('sess-1', 'item-a');

		expect(result.outcome).toBe('unconfirmed');
		expect(queue()).toEqual([{ ...item(), paused: true, dispatchRecoveryGeneration: 1 }]);
	});

	it('puts the steered message in the transcript and parks it on the agent', async () => {
		// A steered message never dispatches, so nothing else would log it: without
		// this the user's words vanished from both the queue and the transcript.
		await deliver();

		const logs = tabLogs();
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			source: 'user',
			text: 'go left instead',
			queuedItemId: 'item-a',
			// Marked as a steer, and not yet answered: the header says so until the
			// transcript verdict lands.
			steered: true,
			steerState: 'pending',
		});
		// The record lives on the session so it is persisted with it.
		expect(useSessionStore.getState().sessions[0].pendingSteers).toEqual([
			expect.objectContaining({
				steerId: 'steer-1',
				processKey: PROCESS_KEY,
				tabId: 'tab-1',
				logEntryId: logs[0].id,
				item: item(),
			}),
		]);
	});

	it('refuses a second steer of the same item while the first is unanswered', async () => {
		useSessionStore.setState({ sessions: [steerableSession([item()])] });
		let answer: (frame: unknown) => void = () => {};
		steer.mockImplementation(() => new Promise((resolve) => (answer = resolve)));

		const first = steerQueuedItem('sess-1', 'item-a');
		const second = await steerQueuedItem('sess-1', 'item-a');
		answer({ type: 'steering', id: 'steer-1', verdict: 'delivered' });
		await first;

		expect(second).toMatchObject({ outcome: 'not-steerable', blockedReason: 'steer-in-flight' });
		expect(steer).toHaveBeenCalledTimes(1);
	});

	it('holds the item out of the queue while the socket answer is outstanding', async () => {
		// Otherwise a turn that ends during the wait lets the queue drain dispatch the
		// same message as a new turn on top of the text already typed.
		useSessionStore.setState({ sessions: [steerableSession([item()])] });
		let duringWait: { queued: QueuedItem[]; parked: number } | undefined;
		steer.mockImplementation(async () => {
			duringWait = { queued: queue(), parked: pendingSteerCount() };
			return { type: 'steering', id: 'steer-1', verdict: 'delivered' };
		});

		await steerQueuedItem('sess-1', 'item-a');

		expect(duringWait).toEqual({ queued: [], parked: 1 });
	});

	it('leaves the item paused when the process exits before the socket answers', async () => {
		useSessionStore.setState({ sessions: [steerableSession([item()])] });
		steer.mockImplementation(async () => {
			settlePendingSteersOnExit(PROCESS_KEY);
			return { type: 'steering', id: 'steer-1', verdict: 'delivered' };
		});

		await steerQueuedItem('sess-1', 'item-a');

		expect(queue()).toEqual([{ ...item(), paused: true, dispatchRecoveryGeneration: 1 }]);
		expect(pendingSteerCount()).toBe(0);
	});

	it('applies a transcript verdict that arrived before its socket reply', async () => {
		useSessionStore.setState({ sessions: [steerableSession([item()])] });
		steer.mockImplementation(async () => {
			applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'steer-1', verdict: 'absorbed' });
			return { type: 'steering', id: 'steer-1', verdict: 'delivered' };
		});

		await steerQueuedItem('sess-1', 'item-a');

		expect(pendingSteerCount()).toBe(0);
		expect(queue()).toEqual([]);
		expect(tabLogs()).toHaveLength(1);
		expect(tabLogs()[0].steerState).toBe('absorbed');
	});

	it.each(['absorbed', 'queued'] as const)(
		'stamps the bubble when the socket itself answers %s',
		async (verdict) => {
			// A socket reply that already carries the outcome is never followed by a
			// transcript verdict, so this is the only chance to record it.
			useSessionStore.setState({ sessions: [steerableSession([item()])] });
			steer.mockResolvedValue({ type: 'steering', id: 'steer-1', verdict });

			const result = await steerQueuedItem('sess-1', 'item-a');

			expect(result).toEqual({ outcome: 'settled', verdict });
			expect(pendingSteerCount()).toBe(0);
			expect(tabLogs()).toHaveLength(1);
			expect(tabLogs()[0]).toMatchObject({ steered: true, steerState: verdict });
		}
	);

	// #2291: a Federation client of this host (and this desktop's other windows) drew a steered
	// message only when the turn ended, because the bubble was never announced.
	it('announces a delivered steer to the clients of this host', async () => {
		await deliver();

		expect(maestroProcess.broadcastUserInput).toHaveBeenCalledTimes(1);
		expect(maestroProcess.broadcastUserInput).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: 'sess-1',
				tabId: 'tab-1',
				inputMode: 'ai',
				entry: expect.objectContaining({
					id: tabLogs()[0].id,
					source: 'user',
					text: 'go left instead',
					steered: true,
					steerState: 'pending',
				}),
			})
		);
	});

	it.each(['absorbed', 'queued'] as const)(
		'announces a steer the socket answers %s with its stamp',
		async (verdict) => {
			useSessionStore.setState({ sessions: [steerableSession([item()])] });
			steer.mockResolvedValue({ type: 'steering', id: 'steer-1', verdict });

			await steerQueuedItem('sess-1', 'item-a');

			expect(maestroProcess.broadcastUserInput).toHaveBeenCalledWith(
				expect.objectContaining({
					tabId: 'tab-1',
					entry: expect.objectContaining({ id: tabLogs()[0].id, steerState: verdict }),
				})
			);
		}
	);

	it.each([
		['refused', { verdict: 'refused', refusal: 'blocking-dialog' }],
		['unknown', { verdict: 'unknown' }],
	] as const)('announces nothing for a %s steer, which keeps no bubble', async (_label, answer) => {
		useSessionStore.setState({ sessions: [steerableSession([item()])] });
		steer.mockResolvedValue({ type: 'steering', id: 'steer-1', ...answer });

		await steerQueuedItem('sess-1', 'item-a');

		expect(tabLogs()).toEqual([]);
		expect(maestroProcess.broadcastUserInput).not.toHaveBeenCalled();
	});

	it('pauses the item when the steer bridge itself fails', async () => {
		useSessionStore.setState({ sessions: [steerableSession([item()])] });
		steer.mockRejectedValue(new Error('ipc closed'));

		const result = await steerQueuedItem('sess-1', 'item-a');

		expect(result).toMatchObject({ outcome: 'unconfirmed', detail: 'ipc closed' });
		expect(queue()).toEqual([{ ...item(), paused: true, dispatchRecoveryGeneration: 1 }]);
	});

	it('names the provider that took the message, not always Claude', async () => {
		useSessionStore.setState({
			sessions: [
				{
					...steerableSession([item()]),
					toolType: 'codex',
					codexTransport: 'app-server',
					aiTabs: [
						createMockAITab({ id: 'tab-1', state: 'busy', turnCodexTransport: 'app-server' }),
					],
				} as Session,
			],
		});
		steer.mockResolvedValue({ type: 'steering', id: 'steer-1', verdict: 'refused' });

		await steerQueuedItem('sess-1', 'item-a');

		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({
				flashWhenToastsOff: true,
				message: expect.stringMatching(/^Codex could not take the message/),
			})
		);
	});
});

describe('a failed steer on an SSH turn (parity F1)', () => {
	// The SSH relay answers with the same verdict shapes as the local socket, so the
	// queue, the toast and the flash must come out identical. A hosted item steers
	// through its host instead (steerHostedSentMessage), covered on its own.
	async function outcomeFor(mode: 'local' | 'ssh', verdict: Record<string, unknown>) {
		vi.clearAllMocks();
		resetPendingSteersForTests();
		useSessionStore.setState({
			sessions: [{ ...steerableSession([item()]), ...agentModeFields(mode) } as Session],
		});
		steer.mockResolvedValue({ type: 'steering', id: 'steer-1', ...verdict });
		const result = await steerQueuedItem('sess-1', 'item-a');
		return {
			result,
			queue: queue(),
			logs: tabLogs(),
			toasts: vi.mocked(notifyToast).mock.calls,
			flashes: vi.mocked(notifyCenterFlash).mock.calls,
			steerKey: steer.mock.calls[0]?.[0],
		};
	}

	it.each([
		['refused: ssh never reached the host', { verdict: 'refused', refusal: 'not-running' }],
		['refused: a dialog owns the keyboard', { verdict: 'refused', refusal: 'blocking-dialog' }],
		['unknown: the relay started and went quiet', { verdict: 'unknown' }],
	])('%s leaves the message where a local one leaves it', async (_label, verdict) => {
		const local = await outcomeFor('local', verdict);
		const ssh = await outcomeFor('ssh', verdict);
		expect(ssh).toEqual(local);
		// Never lost: the item is back in the queue (paused when it may have been typed).
		expect(ssh.queue).toHaveLength(1);
		expect(ssh.queue[0].id).toBe('item-a');
	});
});

describe('steerQueuedItemOrExplain', () => {
	it('says why a message cannot be steered, and leaves it queued', async () => {
		// The Steer button is hidden for this; a chord has nothing to hide.
		useSessionStore.setState({
			sessions: [
				{ ...steerableSession([item()]), toolType: 'codex', codexTransport: 'exec' } as Session,
			],
		});

		const result = await steerQueuedItemOrExplain('sess-1', 'item-a');

		expect(result).toMatchObject({ outcome: 'not-steerable', blockedReason: 'codex-exec' });
		expect(steer).not.toHaveBeenCalled();
		expect(queue()).toEqual([item()]);
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({
				flashWhenToastsOff: true,
				title: 'Could not steer this turn',
				message: expect.stringMatching(
					/no confirmed app-server transport.*The message stays queued\.$/
				),
				sessionId: 'sess-1',
				tabId: 'tab-1',
			})
		);
	});

	it('adds nothing to a steer that goes through', async () => {
		useSessionStore.setState({ sessions: [steerableSession([item()])] });
		steer.mockResolvedValue({ type: 'steering', id: 'steer-1', verdict: 'delivered' });

		const result = await steerQueuedItemOrExplain('sess-1', 'item-a');

		expect(result).toEqual({ outcome: 'delivered', verdict: 'delivered' });
		// The steer bubble in the transcript is the confirmation: no toast, no flash.
		expect(notifyToast).not.toHaveBeenCalled();
		expect(notifyCenterFlash).not.toHaveBeenCalled();
	});
});

describe('steerNewestQueuedMessage', () => {
	it('steers the newest steerable message on the tab', async () => {
		useSessionStore.setState({
			sessions: [
				steerableSession([
					item({ id: 'older', text: 'first' }),
					item({ id: 'newer', text: 'second' }),
				]),
			],
		});
		steer.mockResolvedValue({ type: 'steering', id: 'steer-1', verdict: 'delivered' });

		const result = await steerNewestQueuedMessage('sess-1', 'tab-1');

		expect(result.outcome).toBe('delivered');
		expect(steer).toHaveBeenCalledWith(PROCESS_KEY, 'second');
		expect(queue().map((i) => i.id)).toEqual(['older']);
	});

	it('skips past a newer message that cannot be steered', async () => {
		// Same walk as the Force Send chord: the newest ELIGIBLE item, so an
		// image message on top does not make the chord dead.
		useSessionStore.setState({
			sessions: [
				steerableSession([
					item({ id: 'plain', text: 'steer me' }),
					item({ id: 'pictures', text: 'look', images: ['data:image/png;base64,AA'] }),
				]),
			],
		});
		steer.mockResolvedValue({ type: 'steering', id: 'steer-1', verdict: 'delivered' });

		await steerNewestQueuedMessage('sess-1', 'tab-1');

		expect(steer).toHaveBeenCalledWith(PROCESS_KEY, 'steer me');
		expect(queue().map((i) => i.id)).toEqual(['pictures']);
	});

	it('ignores messages queued on another tab, and queued commands', async () => {
		useSessionStore.setState({
			sessions: [
				steerableSession([
					item({ id: 'elsewhere', tabId: 'tab-2' }),
					item({ id: 'cmd', type: 'command', command: '/review', text: undefined }),
				]),
			],
		});

		const result = await steerNewestQueuedMessage('sess-1', 'tab-1');

		expect(result.outcome).toBe('not-found');
		expect(steer).not.toHaveBeenCalled();
		expect(queue()).toHaveLength(2);
		expect(notifyCenterFlash).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'Nothing queued to steer on this tab' })
		);
	});

	it('reports the newest message reason when nothing on the tab can be steered', async () => {
		useSessionStore.setState({
			sessions: [
				steerableSession([
					item({ id: 'held', paused: true }),
					item({ id: 'pictures', images: ['data:image/png;base64,AA'] }),
				]),
			],
		});

		const result = await steerNewestQueuedMessage('sess-1', 'tab-1');

		expect(result).toMatchObject({ outcome: 'not-steerable', blockedReason: 'has-images' });
		expect(steer).not.toHaveBeenCalled();
		expect(queue()).toHaveLength(2);
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({
				flashWhenToastsOff: true,
				title: 'Could not steer this turn',
				message: expect.stringContaining('Images cannot be attached'),
			})
		);
	});

	it('says so when the tab has no turn running', async () => {
		const idle = steerableSession([item()]);
		useSessionStore.setState({
			sessions: [{ ...idle, aiTabs: [{ ...idle.aiTabs[0], state: 'idle' }] } as Session],
		});

		const result = await steerNewestQueuedMessage('sess-1', 'tab-1');

		expect(result).toMatchObject({ outcome: 'not-steerable', blockedReason: 'tab-not-working' });
		expect(queue()).toEqual([item()]);
	});
});

describe('Grok steering', () => {
	// Two Grok turns in flight, one queued message on each tab. Main refuses every Grok
	// steer (no in-progress input operation on either route), so the renderer never asks.
	const itemB = item({ id: 'item-b', tabId: 'tab-2', text: 'and the other tab' });
	function grokSession(overrides: Partial<Session> = {}): Session {
		return createMockSession({
			id: 'sess-1',
			toolType: 'grok',
			aiTabs: [
				createMockAITab({ id: 'tab-1', state: 'busy' }),
				createMockAITab({ id: 'tab-2', state: 'busy' }),
			],
			activeTabId: 'tab-1',
			executionQueue: [item(), itemB],
			...overrides,
		} as Partial<Session>);
	}
	function expectUntouched(): void {
		expect(steer).not.toHaveBeenCalled();
		expect(queue()).toEqual([item(), itemB]);
		expect(pendingSteerCount()).toBe(0);
		expect(useSessionStore.getState().sessions[0].pendingSteers ?? []).toEqual([]);
		expect(useSessionStore.getState().sessions[0].aiTabs.every((t) => t.logs.length === 0)).toBe(
			true
		);
	}

	it.each([
		['local', {}],
		['SSH', { sshRemoteId: 'remote-1' }],
	] as const)(
		'refuses a %s Grok item without dialing main, parking or pausing it',
		async (_label, overrides) => {
			useSessionStore.setState({ sessions: [grokSession(overrides)] });

			for (const id of ['item-a', 'item-b']) {
				const result = await steerQueuedItem('sess-1', id);
				expect(result).toMatchObject({
					outcome: 'not-steerable',
					blockedReason: 'grok-no-input-op',
				});
			}
			expectUntouched();
		}
	);

	it('answers each of two active turns by its own tab, and a repeat the same way', async () => {
		useSessionStore.setState({ sessions: [grokSession()] });

		for (const tabId of ['tab-1', 'tab-2', 'tab-1']) {
			const result = await steerNewestQueuedMessage('sess-1', tabId);
			expect(result).toMatchObject({ outcome: 'not-steerable', blockedReason: 'grok-no-input-op' });
		}
		expect(notifyCenterFlash).not.toHaveBeenCalled();
		expect(notifyToast).toHaveBeenCalledTimes(3);
		expect(vi.mocked(notifyToast).mock.calls.map(([toast]) => toast.tabId)).toEqual([
			'tab-1',
			'tab-2',
			'tab-1',
		]);
		expectUntouched();
	});

	it('explains the gap on the chord path and leaves the message queued', async () => {
		useSessionStore.setState({ sessions: [grokSession()] });

		const result = await steerQueuedItemOrExplain('sess-1', 'item-b');

		expect(result).toMatchObject({ outcome: 'not-steerable', blockedReason: 'grok-no-input-op' });
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({
				flashWhenToastsOff: true,
				title: 'Could not steer this turn',
				message: expect.stringMatching(/Grok.*The message stays queued\.$/),
				sessionId: 'sess-1',
				tabId: 'tab-2',
			})
		);
		expectUntouched();
	});

	it('ignores stale, duplicate or wrong-process verdicts on a Grok key', () => {
		useSessionStore.setState({ sessions: [grokSession()] });

		for (const verdict of ['absorbed', 'dropped', 'dropped', 'queued'] as const) {
			applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'never-sent', verdict });
			applySteeringVerdict('sess-1-ai-tab-2', { type: 'steering', id: 'steer-1', verdict });
		}
		expectUntouched();
	});

	it('restores nothing and restarts nothing when a Grok turn is cancelled or exits', async () => {
		useSessionStore.setState({ sessions: [grokSession()] });
		await steerQueuedItem('sess-1', 'item-a');

		settlePendingSteersOnExit(PROCESS_KEY);
		settlePendingSteersOnExit('sess-1-ai-tab-2');
		// The tab goes idle after a Stop: the reason becomes the tab, never a steer.
		useSessionStore.setState({
			sessions: [
				grokSession({
					aiTabs: [
						createMockAITab({ id: 'tab-1', state: 'idle' }),
						createMockAITab({ id: 'tab-2', state: 'busy' }),
					],
				}),
			],
		});
		const after = await steerQueuedItem('sess-1', 'item-a');

		expect(after).toMatchObject({ outcome: 'not-steerable', blockedReason: 'tab-not-working' });
		expectUntouched();
	});
});

describe('requestSteerSend', () => {
	it('asks the composer by event rather than steering itself', () => {
		const heard = vi.fn();
		window.addEventListener(STEER_SEND_EVENT, heard);
		requestSteerSend();
		window.removeEventListener(STEER_SEND_EVENT, heard);

		expect(heard).toHaveBeenCalledTimes(1);
		expect(steer).not.toHaveBeenCalled();
	});
});

describe('applySteeringVerdict', () => {
	it('settles an absorbed steer without putting anything back', async () => {
		await deliver();

		applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'steer-1', verdict: 'absorbed' });

		expect(queue()).toEqual([]);
		expect(pendingSteerCount()).toBe(0);
		// The bubble keeps saying it after the toast is gone.
		expect(tabLogs()[0]).toMatchObject({ steered: true, steerState: 'absorbed' });
	});

	it("announces the stamped bubble again so the host's clients draw the same header", async () => {
		await deliver();
		vi.mocked(maestroProcess.broadcastUserInput as ReturnType<typeof vi.fn>).mockClear();

		applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'steer-1', verdict: 'absorbed' });

		expect(maestroProcess.broadcastUserInput).toHaveBeenCalledWith(
			expect.objectContaining({
				tabId: 'tab-1',
				entry: expect.objectContaining({ id: tabLogs()[0].id, steerState: 'absorbed' }),
			})
		);
	});

	it.each(['absorbed', 'queued'] as const)(
		'announces an %s bubble whose tab was closed while the agent worked',
		async (verdict) => {
			await deliver();
			const bubbleId = tabLogs()[0].id;
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((s) => ({
					...s,
					aiTabs: s.aiTabs.filter((tab) => tab.id !== 'tab-1'),
					orphanedThinkingTabs: s.aiTabs.filter((tab) => tab.id === 'tab-1'),
				})),
			}));
			vi.mocked(maestroProcess.broadcastUserInput as ReturnType<typeof vi.fn>).mockClear();

			applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'steer-1', verdict });

			expect(maestroProcess.broadcastUserInput).toHaveBeenCalledTimes(1);
			expect(maestroProcess.broadcastUserInput).toHaveBeenCalledWith(
				expect.objectContaining({
					tabId: 'tab-1',
					entry: expect.objectContaining({ id: bubbleId, steerState: verdict }),
				})
			);
		}
	);

	it('settles a queued steer and says it runs as a follow-up', async () => {
		await deliver();
		vi.mocked(notifyToast).mockClear();

		applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'steer-1', verdict: 'queued' });

		expect(queue()).toEqual([]);
		expect(pendingSteerCount()).toBe(0);
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ flashWhenToastsOff: true, title: 'Steer runs after this turn' })
		);
		expect(tabLogs()[0]).toMatchObject({ steered: true, steerState: 'queued' });
	});

	it('stamps only the bubble of the steer the verdict names', async () => {
		await deliver();
		const steeredId = tabLogs()[0].id;
		useSessionStore.setState((state) => ({
			sessions: state.sessions.map((s) => ({
				...s,
				aiTabs: s.aiTabs.map((t) => ({
					...t,
					logs: [
						...t.logs,
						{ id: 'other', timestamp: 1, source: 'user' as const, text: 'earlier', steered: true },
					],
				})),
			})),
		}));

		applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'steer-1', verdict: 'absorbed' });

		expect(tabLogs().find((l) => l.id === steeredId)?.steerState).toBe('absorbed');
		expect(tabLogs().find((l) => l.id === 'other')?.steerState).toBeUndefined();
	});

	it('puts a dropped steer back at the head of the queue, live', async () => {
		// The turn ended without claude taking it. Live, not paused: the queue then
		// sends it normally, which is the re-send the verdict asks for.
		const behind = item({ id: 'item-b', text: 'queued after' });
		await deliver([item(), behind]);
		expect(queue().map((i) => i.id)).toEqual(['item-b']);

		applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'steer-1', verdict: 'dropped' });

		expect(queue().map((i) => i.id)).toEqual(['item-a', 'item-b']);
		expect(queue()[0].paused).toBeUndefined();
		expect(pendingSteerCount()).toBe(0);
		// With in-app toasts off, the only word that the steer came back is the flash.
		expect(notifyToast).toHaveBeenLastCalledWith(
			expect.objectContaining({ flashWhenToastsOff: true, title: 'Steer returned to the queue' })
		);
	});

	it('takes the steered bubble back out when the item returns to the queue', async () => {
		// The item logs itself again when it dispatches; keeping both would show
		// the message twice.
		await deliver();
		expect(tabLogs()).toHaveLength(1);

		applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'steer-1', verdict: 'dropped' });

		expect(tabLogs()).toEqual([]);
	});

	it('ignores a verdict for a steer this client did not send', async () => {
		await deliver();

		applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'other', verdict: 'dropped' });
		applySteeringVerdict('sess-1-ai-tab-2', {
			type: 'steering',
			id: 'steer-1',
			verdict: 'dropped',
		});

		expect(queue()).toEqual([]);
		expect(pendingSteerCount()).toBe(1);
	});

	it('restores a dropped steer once, even if the verdict repeats', async () => {
		await deliver();
		const dropped = { type: 'steering' as const, id: 'steer-1', verdict: 'dropped' as const };

		applySteeringVerdict(PROCESS_KEY, dropped);
		applySteeringVerdict(PROCESS_KEY, dropped);

		expect(queue().map((i) => i.id)).toEqual(['item-a']);
	});
});

describe('settlePendingSteersOnExit', () => {
	it('restores an unsettled steer PAUSED when its process exits without a verdict', async () => {
		// Nobody knows whether claude answered it, so it is kept but never sent twice
		// without asking.
		await deliver();

		settlePendingSteersOnExit(PROCESS_KEY);

		expect(queue()).toEqual([{ ...item(), paused: true, dispatchRecoveryGeneration: 1 }]);
		expect(pendingSteerCount()).toBe(0);
	});

	it('leaves steers for other processes alone', async () => {
		await deliver();

		settlePendingSteersOnExit('sess-1-ai-tab-2');

		expect(queue()).toEqual([]);
		expect(pendingSteerCount()).toBe(1);
	});

	it('does nothing for a steer the transcript already settled', async () => {
		await deliver();
		applySteeringVerdict(PROCESS_KEY, { type: 'steering', id: 'steer-1', verdict: 'absorbed' });

		settlePendingSteersOnExit(PROCESS_KEY);

		expect(queue()).toEqual([]);
	});
});

describe('reconcilePendingSteers', () => {
	it('returns a parked steer whose process is gone, paused, after a reload', async () => {
		await deliver();
		maestroProcess.getActiveProcesses = vi.fn().mockResolvedValue([]);

		await reconcilePendingSteers();

		expect(queue()).toEqual([{ ...item(), paused: true, dispatchRecoveryGeneration: 1 }]);
		expect(pendingSteerCount()).toBe(0);
	});

	it('keeps a parked steer whose process is still running', async () => {
		await deliver();
		maestroProcess.getActiveProcesses = vi.fn().mockResolvedValue([{ sessionId: PROCESS_KEY }]);

		await reconcilePendingSteers();

		expect(queue()).toEqual([]);
		expect(pendingSteerCount()).toBe(1);
	});

	it('leaves records alone when it cannot tell what is running', async () => {
		await deliver();
		maestroProcess.getActiveProcesses = vi.fn().mockRejectedValue(new Error('not ready'));

		await reconcilePendingSteers();

		expect(pendingSteerCount()).toBe(1);
	});

	it('skips processes another window owns', async () => {
		await deliver();
		maestroProcess.getActiveProcesses = vi.fn().mockResolvedValue([]);

		await reconcilePendingSteers(() => false);

		expect(pendingSteerCount()).toBe(1);
	});
});

describe('returnPendingSteersToQueue', () => {
	it('is a no-op for ids that are not parked', () => {
		const session = steerableSession([]);
		expect(returnPendingSteersToQueue(session, new Set(['nope']), true)).toBe(session);
	});
});

describe('Ensemble steering attribution', () => {
	it('stays quiet on delivery and names the captured running provider in late verdict messages for a closed tab', async () => {
		const session = steerableSession([item()]);
		session.toolType = 'opencode';
		session.providerOverrides = {
			'claude-code': { enableMaestroP: true, maestroPMode: 'interactive' },
		};
		session.aiTabs[0] = { ...session.aiTabs[0], tabProvider: 'codex', turnProvider: 'claude-code' };
		useSessionStore.setState({ sessions: [session] });
		steer.mockResolvedValue({ type: 'steering', id: 'ensemble-steer', verdict: 'delivered' });
		expect(await steerQueuedItem('sess-1', 'item-a')).toEqual({
			outcome: 'delivered',
			verdict: 'delivered',
		});
		expect(notifyToast).not.toHaveBeenCalled();
		useSessionStore.setState((state) => ({
			sessions: state.sessions.map((s) => ({
				...s,
				orphanedThinkingTabs: s.aiTabs.map((tab) => ({ ...tab, turnProvider: 'codex' as const })),
				aiTabs: [],
			})),
		}));
		applySteeringVerdict(PROCESS_KEY, {
			type: 'steering',
			id: 'ensemble-steer',
			verdict: 'queued',
		});
		expect(notifyToast).toHaveBeenLastCalledWith(
			expect.objectContaining({ message: expect.stringContaining('Claude Code could not fold') })
		);
	});
});

// A hosted agent's queued message waits on its host. The host runs this same steer on its own
// queue; this side checks the same eligibility, sends `steer-queued`, and shows the same toasts.
describe('steering a hosted agent', () => {
	const maestro = window.maestro as unknown as Record<string, unknown>;
	const act$ = vi.fn();

	function hostedSession(queued: QueuedItem[]): Session {
		return {
			...steerableSession(queued),
			// The record keeps its SSH remote; the host runs the turn on its own machine.
			sshRemoteId: 'remote-1',
			liftedTo: { peer: 'box', agentId: 'h1', at: 1 },
			// Its TUI is the token source it is set to: no spawn here stamps a hosted agent's mode.
			enableMaestroP: true,
			maestroPMode: 'interactive',
		} as Session;
	}

	beforeEach(() => {
		const { peer } = replacePeerAgents(
			createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
			[{ id: 'h1', name: 'Docs', toolType: 'claude-code', aiTabs: [{ id: 'tab-1' }] }],
			[],
			1
		);
		usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
		useSettingsStore.setState({ federationHostedAgents: true });
		maestro.federation = { act: act$ };
		act$.mockReset();
	});
	afterEach(() => {
		delete maestro.federation;
		useSettingsStore.setState({ federationHostedAgents: false });
	});

	it('steers a host queue card on the host and stays quiet as a local steer does', async () => {
		useSessionStore.setState({ sessions: [hostedSession([item({ hostQueued: true })])] });
		act$.mockResolvedValue({
			ok: true,
			result: {
				kind: 'steer-queued',
				itemId: 'item-a',
				result: { outcome: 'delivered', verdict: 'delivered' },
			},
		});

		const result = await steerQueuedItem('sess-1', 'item-a');

		expect(result).toEqual({ outcome: 'delivered', verdict: 'delivered' });
		expect(act$).toHaveBeenCalledWith('box', 'h1', { kind: 'steer-queued', itemId: 'item-a' });
		// Nothing types here, and nothing is parked here: the host owns the queue.
		expect(steer).not.toHaveBeenCalled();
		expect(pendingSteerCount()).toBe(0);
		expect(notifyToast).not.toHaveBeenCalled();
	});

	it("reports the host's refusal with the local refusal toast", async () => {
		useSessionStore.setState({ sessions: [hostedSession([item({ hostQueued: true })])] });
		act$.mockResolvedValue({
			ok: true,
			result: {
				kind: 'steer-queued',
				itemId: 'item-a',
				result: { outcome: 'refused', verdict: 'refused', detail: 'The turn just ended.' },
			},
		});

		const result = await steerQueuedItem('sess-1', 'item-a');

		expect(result.outcome).toBe('refused');
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({
				flashWhenToastsOff: true,
				title: 'Could not steer this turn',
				message: 'The turn just ended. It stays queued.',
			})
		);
	});

	it('says why when the host declines a steer this side offered (M4)', async () => {
		useSessionStore.setState({ sessions: [hostedSession([item({ hostQueued: true })])] });
		act$.mockResolvedValue({
			ok: true,
			result: {
				kind: 'steer-queued',
				itemId: 'item-a',
				result: { outcome: 'not-steerable', blockedReason: 'api-token-source' },
			},
		});

		// The Steer button's path (useQueueHandlers).
		const result = await steerQueuedItemOrExplain('sess-1', 'item-a');

		expect(result).toMatchObject({ outcome: 'not-steerable', blockedReason: 'api-token-source' });
		expect(notifyToast).toHaveBeenCalledTimes(1);
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({
				flashWhenToastsOff: true,
				title: 'Could not steer this turn',
				message: expect.stringMatching(/The message stays queued\.$/),
			})
		);
	});

	it('asks nothing of the host for a message that cannot be steered', async () => {
		useSessionStore.setState({
			sessions: [hostedSession([item({ hostQueued: true, paused: true })])],
		});

		const result = await steerQueuedItem('sess-1', 'item-a');

		expect(result).toMatchObject({ outcome: 'not-steerable', blockedReason: 'paused' });
		expect(act$).not.toHaveBeenCalled();
	});

	it('steers the draft the host just queued, by its host item id', async () => {
		const session = hostedSession([]);
		useSessionStore.setState({ sessions: [session] });
		act$.mockResolvedValue({
			ok: true,
			result: {
				kind: 'steer-queued',
				itemId: 'host-q1',
				result: { outcome: 'not-steerable', blockedReason: 'tui-command-prefix' },
			},
		});

		const result = await steerHostedSentMessage(session, 'tab-1', 'host-q1');

		expect(act$).toHaveBeenCalledWith('box', 'h1', { kind: 'steer-queued', itemId: 'host-q1' });
		expect(result.outcome).toBe('not-steerable');
		// Explained, as steerQueuedItemOrExplain explains a local one.
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ flashWhenToastsOff: true, title: 'Could not steer this turn' })
		);
	});

	// M4: a headless host runs the steer itself (runtime/steering.ts), over the socket of the TUI
	// turn it spawned. The same socket answer gives the same result and the same toasts in every mode.
	// A delivered steer raises none: the steer bubble in the transcript is the confirmation.
	describe.each([
		['delivered', { verdict: 'delivered' }, 0],
		['refused: a dialog owns the keyboard', { verdict: 'refused', refusal: 'blocking-dialog' }, 1],
		['unknown: the socket went quiet', { verdict: 'unknown' }, 1],
	] as const)('a socket that answers %s', (_label, verdict, toastCount) => {
		async function desktopSteer(mode: 'local' | 'ssh') {
			vi.clearAllMocks();
			resetPendingSteersForTests();
			useSessionStore.setState({
				sessions: [{ ...steerableSession([item()]), ...agentModeFields(mode) } as Session],
			});
			steer.mockResolvedValue({ type: 'steering', id: 'steer-1', ...verdict });
			const result = await steerQueuedItem('sess-1', 'item-a');
			return { result, toasts: vi.mocked(notifyToast).mock.calls };
		}

		async function hostedSteer() {
			vi.clearAllMocks();
			resetPendingSteersForTests();
			// The host's own queue: a turn running on tab-1, and the message waiting behind it.
			const hostQueue = createExecutionQueue<SteerableItem>({
				start: async () => ({
					done: new Promise<void>(() => undefined),
					interrupt: () => undefined,
				}),
				onEvent: () => undefined,
			});
			hostQueue.submit({ id: 'run', tabId: 'tab-1', text: 'first' });
			hostQueue.submit({ id: 'item-a', tabId: 'tab-1', text: 'go left instead' });
			const host = createRuntimeSteering<SteerableItem>({
				queueOf: () => hostQueue,
				toolTypeOf: () => 'claude-code',
				appendEntry: async () => undefined,
				newId: () => 'steer-1',
				now: () => 0,
				send: async (_socket, _text, id) => ({ type: 'steering', id, ...verdict }),
			});
			host.turnStarted('h1', 'tab-1', {
				provider: 'claude-code',
				readOnly: false,
				socketPath: '/tmp/steer.sock',
			});
			act$.mockImplementation(
				async (_peer: string, agentId: string, action: { itemId: string }) => ({
					ok: true,
					result: {
						kind: 'steer-queued',
						itemId: action.itemId,
						result: await host.steer(agentId, action.itemId),
					},
				})
			);
			useSessionStore.setState({ sessions: [hostedSession([item({ hostQueued: true })])] });
			const result = await steerQueuedItem('sess-1', 'item-a');
			return { result, toasts: vi.mocked(notifyToast).mock.calls };
		}

		it.each(AGENT_MODES)('a %s agent gets the same result and toasts', async (mode) => {
			const local = await desktopSteer('local');
			const outcome = mode === 'hosted' ? await hostedSteer() : await desktopSteer(mode);
			expect(outcome).toEqual(local);
			expect(outcome.toasts).toHaveLength(toastCount);
		});
	});
});

describe('steerQueuedItem in a browser client', () => {
	const requestSteerQueueItem = vi.fn();
	const maestroWeb = (window as unknown as { maestro: { web: Record<string, unknown> } }).maestro
		.web;

	beforeEach(() => {
		web.isWebDesktop = true;
		requestSteerQueueItem.mockReset();
		maestroWeb.requestSteerQueueItem = requestSteerQueueItem;
		useSessionStore.setState({ sessions: [steerableSession([item()])] });
	});
	afterEach(() => {
		web.isWebDesktop = false;
		delete maestroWeb.requestSteerQueueItem;
		vi.useRealTimers();
	});

	it('asks the desktop to steer and parks nothing here', async () => {
		requestSteerQueueItem.mockResolvedValue({
			success: true,
			result: { outcome: 'delivered', verdict: 'delivered' },
		});

		expect(await steerQueuedItem('sess-1', 'item-a')).toMatchObject({ outcome: 'delivered' });

		expect(requestSteerQueueItem).toHaveBeenCalledWith('sess-1', 'item-a');
		expect(steer).not.toHaveBeenCalled();
		// The desktop's own update takes the card away.
		expect(queue()).toHaveLength(1);
		expect(queue()[0].paused).toBeUndefined();
		expect(pendingSteerCount()).toBe(0);
		expect(tabLogs()).toEqual([]);
	});

	it('asks again while the desktop has yet to see a message queued just now', async () => {
		vi.useFakeTimers();
		requestSteerQueueItem
			.mockResolvedValueOnce({ success: true, result: { outcome: 'not-found' } })
			.mockResolvedValue({ success: true, result: { outcome: 'delivered' } });

		const pending = steerQueuedItem('sess-1', 'item-a');
		await vi.runAllTimersAsync();

		expect(await pending).toMatchObject({ outcome: 'delivered' });
		expect(requestSteerQueueItem).toHaveBeenCalledTimes(2);
	});

	it('says so, and leaves the message queued and live, when the desktop cannot be reached', async () => {
		requestSteerQueueItem.mockRejectedValue(new Error('socket closed'));

		expect(await steerQueuedItem('sess-1', 'item-a')).toEqual({
			outcome: 'unavailable',
			detail: 'socket closed',
		});

		expect(queue()[0].paused).toBeUndefined();
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Steering unavailable', message: 'socket closed' })
		);
	});
});
