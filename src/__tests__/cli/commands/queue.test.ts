/**
 * @file queue.test.ts
 * @description Tests for the `maestro-cli queue` verbs (list / remove / steer).
 *
 * These proxy to the desktop renderer's authoritative execution queue over the
 * same WebSocket the `dispatch` verb uses, so the tests assert the exact WS
 * message shapes and the JSON the CLI prints.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import { installCliProcessSpies, type CliProcessSpies } from '../helpers/cliCommandHarness';
import { MaestroNotRunningError } from '../../../cli/services/maestro-not-running';
import type * as PeerResolverModule from '../../../cli/services/peer-resolver';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn(),
}));

// The peer path is stood in for at the resolver's seams, as in peer-targets.test.ts: no SSH is
// dialed, and the rest of the module (error codes, `hostCallError`) is the real one.
vi.mock('../../../cli/services/peer-resolver', async (importOriginal) => {
	const actual = await importOriginal<typeof PeerResolverModule>();
	return {
		...actual,
		routeAgentTarget: vi.fn(() => ({ kind: 'local' })),
		withPeerAgent: vi.fn(),
	};
});

import {
	queueEdit,
	queueHold,
	queueList,
	queueMerge,
	queueMove,
	queueSendNow,
	queueRemove,
	queueResume,
	queueSteer,
} from '../../../cli/commands/queue';
import {
	QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS,
	type QueueSteerResult,
} from '../../../shared/chatSteering';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { resolveAgentId } from '../../../cli/services/storage';
import {
	PeerResolveError,
	routeAgentTarget,
	withPeerAgent,
	type ResolvedPeerAgent,
} from '../../../cli/services/peer-resolver';
import { ExitCode } from '../../../cli/exit-codes';
import type { ClientResult, QueuedTurn } from '../../../shared/maestro-lib/client/types';

describe('queue command', () => {
	let spies: CliProcessSpies;
	let consoleSpy: CliProcessSpies['consoleSpy'];
	let processExitSpy: CliProcessSpies['processExitSpy'];

	beforeEach(() => {
		vi.clearAllMocks();
		spies = installCliProcessSpies({ exitBehavior: 'noop', spyError: false });
		({ consoleSpy, processExitSpy: processExitSpy } = spies);
		vi.mocked(routeAgentTarget).mockReturnValue({ kind: 'local' });
	});

	describe('queue list', () => {
		it('sends list_queue for all agents when no --agent and prints queues + totalItems', async () => {
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'list_queue_result',
				success: true,
				queues: [
					{
						sessionId: 's1',
						name: 'A',
						state: 'busy',
						items: [{ id: 'i1', timestamp: 1, tabId: 't1', type: 'message', text: 'x' }],
					},
				],
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await queueList({});

			expect(mockSendCommand).toHaveBeenCalledWith({ type: 'list_queue' }, 'list_queue_result');
			const output = spies.getJsonOutput();
			expect(output.success).toBe(true);
			expect(output.totalItems).toBe(1);
			expect(output.queues[0].items[0].id).toBe('i1');
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('prints each item mentionRouting, the read-back for dispatch --routing', async () => {
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'list_queue_result',
				success: true,
				queues: [
					{
						sessionId: 's1',
						name: 'A',
						state: 'busy',
						items: [
							{
								id: 'i1',
								timestamp: 1,
								tabId: 't1',
								type: 'message',
								text: 'then tell @B',
								mentionRouting: 'handoff',
							},
							{ id: 'i2', timestamp: 2, tabId: 't1', type: 'message', text: 'plain' },
						],
					},
				],
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await queueList({});

			const items = spies.getJsonOutput().queues[0].items;
			expect(items[0].mentionRouting).toBe('handoff');
			expect(items[1]).not.toHaveProperty('mentionRouting');
		});

		it('--filter keeps matching items and drops agents left with none', async () => {
			const message = (id: string, text: string) => ({
				id,
				timestamp: 1,
				tabId: 't1',
				type: 'message',
				text,
			});
			const mockSendCommand = vi.fn().mockResolvedValue({
				success: true,
				queues: [
					{
						sessionId: 's1',
						name: 'Alpha',
						state: 'busy',
						items: [message('i1', 'Merge the PR'), message('i2', 'write docs')],
					},
					{ sessionId: 's2', name: 'Beta', state: 'busy', items: [message('i3', 'write docs')] },
				],
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await queueList({ filter: 'merge' });

			const output = spies.getJsonOutput();
			expect(output.totalItems).toBe(1);
			expect(output.queues).toHaveLength(1);
			expect(output.queues[0].items[0].id).toBe('i1');
		});

		it('resolves --agent and scopes list_queue to that session', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'list_queue_result', success: true, queues: [] });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await queueList({ agent: 'ag' });

			expect(resolveAgentId).toHaveBeenCalledWith('ag');
			expect(mockSendCommand).toHaveBeenCalledWith(
				{ type: 'list_queue', sessionId: 'agent-1' },
				'list_queue_result'
			);
		});

		it('exits 3 with MAESTRO_NOT_RUNNING when the app is down', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(
				new MaestroNotRunningError('connect-failed', 'connect ECONNREFUSED 127.0.0.1:1')
			);

			await queueList({});

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('MAESTRO_NOT_RUNNING');
			expect(processExitSpy.mock.calls[0]).toEqual([3]);
		});

		it('exits 1 with LIST_FAILED when the renderer returns success:false', async () => {
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'list_queue_result',
				success: false,
				error: 'boom',
				queues: [],
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await queueList({});

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('LIST_FAILED');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('queue remove', () => {
		it('sends remove_queue_item and prints removed:true on success', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'remove_queue_item_result', success: true, removed: true });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await queueRemove('item-9', { agent: 'ag' });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{ type: 'remove_queue_item', sessionId: 'agent-1', itemId: 'item-9' },
				'remove_queue_item_result'
			);
			const output = spies.getJsonOutput();
			expect(output).toEqual({
				success: true,
				agentId: 'agent-1',
				itemId: 'item-9',
				removed: true,
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('exits 1 with INVALID_OPTIONS when --agent is missing', async () => {
			await queueRemove('item-9', {});

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('INVALID_OPTIONS');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('exits 1 with ITEM_NOT_FOUND when the item was not in the queue', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'remove_queue_item_result', success: true, removed: false });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await queueRemove('ghost', { agent: 'ag' });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('ITEM_NOT_FOUND');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('queue edit', () => {
		it('sends edit_queue_item with the text, and the settings only when a flag names them', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'edit_queue_item_result', success: true, found: true });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await queueEdit('item-9', { agent: 'ag', text: 'new text' });
			await queueEdit('item-9', { agent: 'ag', text: 'new text', model: 'm' });

			expect(mockSendCommand).toHaveBeenNthCalledWith(
				1,
				{ type: 'edit_queue_item', sessionId: 'agent-1', itemId: 'item-9', text: 'new text' },
				'edit_queue_item_result'
			);
			expect(mockSendCommand).toHaveBeenNthCalledWith(
				2,
				{
					type: 'edit_queue_item',
					sessionId: 'agent-1',
					itemId: 'item-9',
					text: 'new text',
					// A named model takes the message off a Local Models source.
					turnSettings: { model: 'm', runOn: { type: 'provider' } },
				},
				'edit_queue_item_result'
			);
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				agentId: 'agent-1',
				itemId: 'item-9',
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('exits 1 with INVALID_OPTIONS without --agent or --text', async () => {
			await queueEdit('item-9', { text: 'x' });
			await queueEdit('item-9', { agent: 'ag', text: '  ' });

			expect(spies.getJsonOutput().code).toBe('INVALID_OPTIONS');
			expect(JSON.parse(consoleSpy.mock.calls[1][0]).code).toBe('INVALID_OPTIONS');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('exits 1 with ITEM_NOT_FOUND when the item no longer waits', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({
					sendCommand: vi.fn().mockResolvedValue({ success: true, found: false }),
				} as never)
			);

			await queueEdit('ghost', { agent: 'ag', text: 'x' });

			expect(spies.getJsonOutput()).toMatchObject({ success: false, code: 'ITEM_NOT_FOUND' });
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('queue move', () => {
		it('sends move_queue_item with the place, and the tab only when one is named', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'move_queue_item_result', success: true, moved: true });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await queueMove('item-9', { agent: 'ag', to: '0' });
			await queueMove('item-9', { agent: 'ag', to: '2', tab: 'tab-1' });

			expect(mockSendCommand).toHaveBeenNthCalledWith(
				1,
				{ type: 'move_queue_item', sessionId: 'agent-1', itemId: 'item-9', toIndex: 0 },
				'move_queue_item_result'
			);
			expect(mockSendCommand).toHaveBeenNthCalledWith(
				2,
				{
					type: 'move_queue_item',
					sessionId: 'agent-1',
					itemId: 'item-9',
					toIndex: 2,
					tabId: 'tab-1',
				},
				'move_queue_item_result'
			);
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				agentId: 'agent-1',
				itemId: 'item-9',
				toIndex: 0,
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('exits 1 with INVALID_OPTIONS without --agent or a whole --to', async () => {
			await queueMove('item-9', { to: '0' });
			await queueMove('item-9', { agent: 'ag' });
			await queueMove('item-9', { agent: 'ag', to: '-1' });
			await queueMove('item-9', { agent: 'ag', to: '1.5' });

			for (let i = 0; i < 4; i++) {
				expect(JSON.parse(consoleSpy.mock.calls[i][0]).code).toBe('INVALID_OPTIONS');
			}
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('exits 1 with ITEM_NOT_FOUND when the move did not take', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({
					sendCommand: vi.fn().mockResolvedValue({ success: true, moved: false }),
				} as never)
			);

			await queueMove('ghost', { agent: 'ag', to: '0' });

			expect(spies.getJsonOutput()).toMatchObject({ success: false, code: 'ITEM_NOT_FOUND' });
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('queue send-now', () => {
		it('sends send_queue_item_now and reports the item', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'send_queue_item_now_result', success: true, sent: true });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await queueSendNow('item-9', { agent: 'ag' });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{ type: 'send_queue_item_now', sessionId: 'agent-1', itemId: 'item-9' },
				'send_queue_item_now_result'
			);
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				agentId: 'agent-1',
				itemId: 'item-9',
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('exits 1 with INVALID_OPTIONS without --agent, and NOT_SENT when it did not start', async () => {
			await queueSendNow('item-9', {});
			expect(spies.getJsonOutput().code).toBe('INVALID_OPTIONS');

			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({
					sendCommand: vi.fn().mockResolvedValue({ success: true, sent: false }),
				} as never)
			);
			await queueSendNow('item-9', { agent: 'ag' });
			expect(JSON.parse(consoleSpy.mock.calls[1][0])).toMatchObject({
				success: false,
				code: 'NOT_SENT',
			});
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('queue hold / resume', () => {
		function mockReply(reply: Record<string, unknown>) {
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'set_queue_item_paused_result', ...reply });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);
			return mockSendCommand;
		}

		it('hold sends paused:true and prints the held state', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			const send = mockReply({ success: true, found: true, paused: true });

			await queueHold('item-9', { agent: 'ag' });

			expect(send).toHaveBeenCalledWith(
				{ type: 'set_queue_item_paused', sessionId: 'agent-1', itemId: 'item-9', paused: true },
				'set_queue_item_paused_result'
			);
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				agentId: 'agent-1',
				itemId: 'item-9',
				paused: true,
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('resume sends paused:false', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			const send = mockReply({ success: true, found: true, paused: false });

			await queueResume('item-9', { agent: 'ag' });

			expect(send).toHaveBeenCalledWith(
				{ type: 'set_queue_item_paused', sessionId: 'agent-1', itemId: 'item-9', paused: false },
				'set_queue_item_paused_result'
			);
			expect(spies.getJsonOutput().paused).toBe(false);
		});

		it('exits 1 with ITEM_NOT_FOUND when the item is not queued', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			mockReply({ success: true, found: false });

			await queueHold('gone', { agent: 'ag' });

			expect(spies.getJsonOutput().code).toBe('ITEM_NOT_FOUND');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('exits 1 with INVALID_OPTIONS when --agent is missing', async () => {
			await queueResume('item-9', {});
			expect(spies.getJsonOutput().code).toBe('INVALID_OPTIONS');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('queue merge', () => {
		function mockReply(reply: Record<string, unknown>) {
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'merge_queue_item_result', ...reply });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);
			return mockSendCommand;
		}

		it('sends merge_queue_item and prints the item it merged into', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			const send = mockReply({ success: true, merged: true, mergedIntoId: 'item-8' });

			await queueMerge('item-9', { agent: 'ag' });

			expect(send).toHaveBeenCalledWith(
				{ type: 'merge_queue_item', sessionId: 'agent-1', itemId: 'item-9' },
				'merge_queue_item_result'
			);
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				agentId: 'agent-1',
				itemId: 'item-9',
				mergedIntoId: 'item-8',
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('exits 1 with NOT_MERGEABLE when the desktop could not merge it', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			mockReply({ success: true, merged: false });

			await queueMerge('item-9', { agent: 'ag' });

			expect(spies.getJsonOutput().code).toBe('NOT_MERGEABLE');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('exits 1 with INVALID_OPTIONS when --agent is missing', async () => {
			await queueMerge('item-9', {});
			expect(spies.getJsonOutput().code).toBe('INVALID_OPTIONS');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('queue steer', () => {
		function mockSteerResponse(response: Record<string, unknown>) {
			vi.mocked(resolveAgentId).mockReturnValue('agent-1');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'steer_queue_item_result', ...response });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);
			return mockSendCommand;
		}

		it('sends steer_queue_item with the round-trip timeout and exits 0 on delivered', async () => {
			const send = mockSteerResponse({
				success: true,
				result: { outcome: 'delivered', verdict: 'delivered' },
			});

			await queueSteer('item-1', { agent: 'ag' });

			// The timeout must outlast main's wait on the renderer, which outlasts the
			// renderer's wait on the steering socket.
			expect(send).toHaveBeenCalledWith(
				{ type: 'steer_queue_item', sessionId: 'agent-1', itemId: 'item-1' },
				'steer_queue_item_result',
				QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS
			);
			const output = spies.getJsonOutput();
			expect(output).toMatchObject({
				success: true,
				agentId: 'agent-1',
				itemId: 'item-1',
				outcome: 'delivered',
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('exits 1 with a per-outcome code when the steer was refused', async () => {
			mockSteerResponse({
				success: true,
				result: {
					outcome: 'refused',
					verdict: 'refused',
					refusal: 'blocking-dialog',
					detail: 'a permission prompt',
				},
			});

			await queueSteer('item-1', { agent: 'ag' });

			const output = spies.getJsonOutput();
			expect(output).toMatchObject({
				success: false,
				outcome: 'refused',
				refusal: 'blocking-dialog',
				code: 'STEER_REFUSED',
			});
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('reports an unsteerable item with its blocked reason', async () => {
			mockSteerResponse({
				success: true,
				result: { outcome: 'not-steerable', blockedReason: 'not-claude' },
			});

			await queueSteer('item-1', { agent: 'ag' });

			const output = spies.getJsonOutput();
			expect(output).toMatchObject({ code: 'NOT_STEERABLE', blockedReason: 'not-claude' });
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('exits 1 with STEER_FAILED when the round trip produced no result', async () => {
			mockSteerResponse({ success: false, error: 'Renderer did not respond' });

			await queueSteer('item-1', { agent: 'ag' });

			const output = spies.getJsonOutput();
			expect(output).toMatchObject({
				success: false,
				code: 'STEER_FAILED',
				error: 'Renderer did not respond',
			});
		});

		it('exits 1 with INVALID_OPTIONS when --agent is missing', async () => {
			await queueSteer('item-1', {});

			const output = spies.getJsonOutput();
			expect(output.code).toBe('INVALID_OPTIONS');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('peer:agent (Federation)', () => {
		const PEER = 'buildbox';
		const AGENT_ID = 'a1111111-0000-4000-8000-000000000001';
		const ok = <T>(value: T): ClientResult<T> => ({ ok: true, value });

		/** A host connection whose client the test drives, routed as a peer target. */
		function fakePeer() {
			const client = {
				turns: {
					queue: {
						list: vi.fn(async () => ok<QueuedTurn[]>([])),
						remove: vi.fn(async () => ok({ removed: true })),
						setPaused: vi.fn(async (_a: string, _i: string, paused: boolean) =>
							ok({ found: true, paused })
						),
						merge: vi.fn(async () =>
							ok<{ merged: boolean; mergedIntoId?: string }>({
								merged: true,
								mergedIntoId: 'q0',
							})
						),
						steer: vi.fn(async () =>
							ok<QueueSteerResult>({ outcome: 'delivered', verdict: 'delivered' })
						),
						edit: vi.fn(async () => ok({ found: true })),
						move: vi.fn(async () => ok({ moved: true })),
						sendNow: vi.fn(async () => ok({ sent: true })),
					},
				},
			};
			const resolved = {
				peer: PEER,
				agent: { id: AGENT_ID, name: 'docs', state: 'busy', aiTabs: [] },
				client,
			} as unknown as ResolvedPeerAgent;
			vi.mocked(routeAgentTarget).mockReturnValue({
				kind: 'peer',
				target: { peer: PEER, agent: 'docs' },
			});
			vi.mocked(withPeerAgent).mockImplementation(async (_target, action) => action(resolved));
			return { client };
		}

		it('queue list reads the host queue, keyed by the peer:agent ref, with the peer', async () => {
			const { client } = fakePeer();
			client.turns.queue.list.mockResolvedValue(
				ok<QueuedTurn[]>([
					{
						itemId: 'q1',
						tabId: 't1',
						queuedAt: 5,
						kind: 'message',
						text: 'next',
						paused: true,
						// The local verb lists no images; the peer one leaves them out the same way.
						images: ['data:image/png;base64,AAAA'],
					},
				])
			);

			await queueList({ agent: `${PEER}:docs` });

			expect(client.turns.queue.list).toHaveBeenCalledWith(AGENT_ID);
			expect(withMaestroClient).not.toHaveBeenCalled();
			const output = spies.getJsonOutput();
			expect(output).toEqual({
				success: true,
				peer: PEER,
				totalItems: 1,
				queues: [
					{
						sessionId: `${PEER}:${AGENT_ID}`,
						name: 'docs',
						state: 'busy',
						items: [
							{ id: 'q1', timestamp: 5, tabId: 't1', type: 'message', text: 'next', paused: true },
						],
					},
				],
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('queue list reports a stopped host with its PEER_ code and exit code', async () => {
			vi.mocked(routeAgentTarget).mockReturnValue({
				kind: 'peer',
				target: { peer: PEER, agent: 'docs' },
			});
			vi.mocked(withPeerAgent).mockRejectedValue(
				new PeerResolveError('host-down', 'No host on buildbox', ExitCode.NotRunning, PEER)
			);

			await queueList({ agent: `${PEER}:docs` });

			const output = spies.getJsonOutput();
			expect(output).toMatchObject({ success: false, code: 'PEER_HOST_DOWN', peer: PEER });
			expect(processExitSpy).toHaveBeenCalledWith(ExitCode.NotRunning);
		});

		it('queue list names the peer when the host refuses the read', async () => {
			const { client } = fakePeer();
			client.turns.queue.list.mockResolvedValue({
				ok: false,
				error: { code: 'not-found', message: 'No agent.' },
			} as never);

			await queueList({ agent: `${PEER}:docs` });

			const output = spies.getJsonOutput();
			expect(output).toMatchObject({ success: false, code: 'PEER_HOST_FAILED', peer: PEER });
			expect(processExitSpy).toHaveBeenCalledWith(ExitCode.GeneralError);
		});

		it('queue remove takes the item out of the host queue', async () => {
			const { client } = fakePeer();

			await queueRemove('q1', { agent: `${PEER}:docs` });

			expect(client.turns.queue.remove).toHaveBeenCalledWith(AGENT_ID, 'q1');
			const output = spies.getJsonOutput();
			expect(output).toEqual({
				success: true,
				agentId: `${PEER}:${AGENT_ID}`,
				itemId: 'q1',
				removed: true,
				peer: PEER,
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('queue remove fails with ITEM_NOT_FOUND when the host no longer holds the item', async () => {
			const { client } = fakePeer();
			client.turns.queue.remove.mockResolvedValue(ok({ removed: false }));

			await queueRemove('q1', { agent: `${PEER}:docs` });

			const output = spies.getJsonOutput();
			expect(output).toMatchObject({ success: false, code: 'ITEM_NOT_FOUND' });
			expect(output.error).toContain(`${PEER}:${AGENT_ID}`);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('queue hold and resume set the paused flag on the host', async () => {
			const { client } = fakePeer();

			await queueHold('q1', { agent: `${PEER}:docs` });
			await queueResume('q1', { agent: `${PEER}:docs` });

			expect(client.turns.queue.setPaused).toHaveBeenNthCalledWith(1, AGENT_ID, 'q1', true);
			expect(client.turns.queue.setPaused).toHaveBeenNthCalledWith(2, AGENT_ID, 'q1', false);
			expect(spies.getJsonOutput()).toMatchObject({
				success: true,
				itemId: 'q1',
				paused: true,
				peer: PEER,
			});
			expect(JSON.parse(consoleSpy.mock.calls[1][0])).toMatchObject({
				success: true,
				paused: false,
			});
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('queue hold fails with ITEM_NOT_FOUND when the host does not find the item', async () => {
			const { client } = fakePeer();
			client.turns.queue.setPaused.mockResolvedValue(ok({ found: false, paused: true }));

			await queueHold('q1', { agent: `${PEER}:docs` });

			const output = spies.getJsonOutput();
			expect(output).toMatchObject({ success: false, code: 'ITEM_NOT_FOUND' });
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('queue merge folds the item into the one above it on the host', async () => {
			const { client } = fakePeer();

			await queueMerge('q1', { agent: `${PEER}:docs` });

			expect(client.turns.queue.merge).toHaveBeenCalledWith(AGENT_ID, 'q1');
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				agentId: `${PEER}:${AGENT_ID}`,
				itemId: 'q1',
				mergedIntoId: 'q0',
				peer: PEER,
			});
			expect(withMaestroClient).not.toHaveBeenCalled();
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('queue merge fails with NOT_MERGEABLE when the host merged nothing', async () => {
			const { client } = fakePeer();
			client.turns.queue.merge.mockResolvedValue(ok({ merged: false }));

			await queueMerge('q1', { agent: `${PEER}:docs` });

			const output = spies.getJsonOutput();
			expect(output).toMatchObject({ success: false, code: 'NOT_MERGEABLE' });
			expect(output.error).toContain(`${PEER}:${AGENT_ID}`);
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('queue move and send-now act on the host, in the local shape', async () => {
			const { client } = fakePeer();

			await queueMove('q1', { agent: `${PEER}:docs`, to: '1', tab: 't1' });
			expect(client.turns.queue.move).toHaveBeenCalledWith(AGENT_ID, 'q1', 1, 't1');
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				agentId: `${PEER}:${AGENT_ID}`,
				itemId: 'q1',
				toIndex: 1,
				peer: PEER,
			});

			await queueSendNow('q1', { agent: `${PEER}:docs` });
			expect(client.turns.queue.sendNow).toHaveBeenCalledWith(AGENT_ID, 'q1');
			expect(JSON.parse(consoleSpy.mock.calls[1][0])).toEqual({
				success: true,
				agentId: `${PEER}:${AGENT_ID}`,
				itemId: 'q1',
				peer: PEER,
			});
			expect(withMaestroClient).not.toHaveBeenCalled();

			client.turns.queue.sendNow.mockResolvedValue(ok({ sent: false }));
			await queueSendNow('q1', { agent: `${PEER}:docs` });
			expect(JSON.parse(consoleSpy.mock.calls[2][0])).toMatchObject({
				success: false,
				code: 'NOT_SENT',
			});
		});

		it('queue edit rewrites the item on the host, in the local shape', async () => {
			const { client } = fakePeer();

			await queueEdit('q1', { agent: `${PEER}:docs`, text: 'new', effort: 'high' });

			expect(client.turns.queue.edit).toHaveBeenCalledWith(AGENT_ID, 'q1', {
				text: 'new',
				turnSettings: { effort: 'high' },
			});
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				agentId: `${PEER}:${AGENT_ID}`,
				itemId: 'q1',
				peer: PEER,
			});
			expect(withMaestroClient).not.toHaveBeenCalled();

			client.turns.queue.edit.mockResolvedValue(ok({ found: false }));
			await queueEdit('q1', { agent: `${PEER}:docs`, text: 'new' });
			expect(JSON.parse(consoleSpy.mock.calls[1][0])).toMatchObject({
				success: false,
				code: 'ITEM_NOT_FOUND',
			});
		});

		it('queue steer hands the item to the running turn on the host, in the local shape', async () => {
			const { client } = fakePeer();

			await queueSteer('q1', { agent: `${PEER}:docs` });

			expect(client.turns.queue.steer).toHaveBeenCalledWith(AGENT_ID, 'q1');
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				agentId: `${PEER}:${AGENT_ID}`,
				itemId: 'q1',
				outcome: 'delivered',
				verdict: 'delivered',
				peer: PEER,
			});
			expect(withMaestroClient).not.toHaveBeenCalled();
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it("queue steer exits with the local code for the host's refusal", async () => {
			const { client } = fakePeer();
			client.turns.queue.steer.mockResolvedValue(
				ok<QueueSteerResult>({ outcome: 'not-steerable', blockedReason: 'paused' })
			);

			await queueSteer('q1', { agent: `${PEER}:docs` });

			expect(spies.getJsonOutput()).toMatchObject({
				success: false,
				outcome: 'not-steerable',
				code: 'NOT_STEERABLE',
				peer: PEER,
			});
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});
});
