/**
 * @file group-chat.test.ts
 * @description Tests for the group-chat CLI commands (start, send, steer, status, list, stop)
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies, mockMaestroClientByType } from '../helpers/cliCommandHarness';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((ref: string) => {
		if (ref === 'missing') throw new Error(`Agent not found: ${ref}`);
		return `id-${ref}`;
	}),
	resolveSshRemoteId: vi.fn((ref: string) => `remote-${ref}`),
}));

import {
	groupChatList,
	groupChatSend,
	groupChatStart,
	groupChatSteer,
	groupChatEdit,
	groupChatStatus,
	groupChatStop,
	groupChatWorkflow,
	groupChatStage,
	formatWorkflowRun,
	groupChatArchive,
	groupChatUnread,
	groupChatAdd,
	resolveChatRef,
} from '../../../cli/commands/group-chat';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import type { RemoteGroupChatState } from '../../../shared/groupChatRemote';
import { QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS } from '../../../shared/chatSteering';

function chat(id: string, topic: string, extra: Partial<RemoteGroupChatState> = {}) {
	return {
		id,
		topic,
		participants: [{ sessionId: 's', name: 'rc', toolType: 'claude-code' }],
		messages: [],
		isActive: false,
		state: 'idle',
		...extra,
	} as RemoteGroupChatState;
}

/** Route each bridge request type to a canned reply and record what was sent. */
const mockBridge = (replies: Record<string, unknown>) =>
	mockMaestroClientByType(withMaestroClient, replies);

describe('group-chat commands', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'process.exit' });

	describe('resolveChatRef', () => {
		const chats = [
			chat('aaaa1111', 'Maestro Release'),
			chat('aaaa2222', 'Other'),
			chat('bbbb3333', 'Old', { archived: true }),
		];

		it('matches a full id, a unique prefix, or an exact name', () => {
			expect(resolveChatRef('aaaa2222', chats)).toBe('aaaa2222');
			expect(resolveChatRef('bbbb', chats)).toBe('bbbb3333');
			expect(resolveChatRef('maestro release', chats)).toBe('aaaa1111');
		});

		it('refuses an ambiguous prefix and lists the matches', () => {
			expect(() => resolveChatRef('aaaa', chats)).toThrow(/Ambiguous group chat 'aaaa'/);
		});

		it('does not match an archived chat by name', () => {
			expect(() => resolveChatRef('Old', chats)).toThrow(/No group chat matches 'Old'/);
		});
	});

	describe('start', () => {
		it('resolves participants and sends the opening message with a long timeout', async () => {
			const { sent, timeouts } = mockBridge({
				start_group_chat: { type: 'start_group_chat_result', success: true, chatId: 'chat-9' },
			});

			await groupChatStart('Release rc', {
				participant: ['rc', 'RunMaestro.ai'],
				moderator: 'claude-code',
				message: 'cut it',
			});

			expect(sent[0]).toEqual({
				type: 'start_group_chat',
				topic: 'Release rc',
				participantIds: ['id-rc', 'id-RunMaestro.ai'],
				moderatorAgentId: 'claude-code',
				message: 'cut it',
			});
			expect(timeouts[0]).toBeGreaterThan(60_000);
			expect(spies.consoleSpy).toHaveBeenCalledWith(expect.stringContaining('chat-9'));
		});

		it('resolves --moderator-ssh-remote and sends it with the request (#1895)', async () => {
			const { sent } = mockBridge({
				start_group_chat: { type: 'start_group_chat_result', success: true, chatId: 'c' },
			});

			await groupChatStart('R', { participant: ['rc'], moderatorSshRemote: 'box' });

			expect(sent[0]).toMatchObject({ moderatorSshRemoteId: 'remote-box' });
		});

		it('reads the opening message from --message-file', async () => {
			const file = path.join(os.tmpdir(), `gc-brief-${process.pid}.md`);
			fs.writeFileSync(file, 'brief body');
			const { sent } = mockBridge({
				start_group_chat: { type: 'start_group_chat_result', success: true, chatId: 'c' },
			});

			await groupChatStart('R', { participant: ['rc'], messageFile: file });
			fs.unlinkSync(file);

			expect(sent[0].message).toBe('brief body');
		});

		it('requires at least one participant', async () => {
			await expect(groupChatStart('R', { participant: [] })).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
				'Error: At least one --participant is required'
			);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('fails before contacting the app when a participant does not resolve', async () => {
			await expect(groupChatStart('R', { participant: ['missing'] })).rejects.toThrow(
				'process.exit'
			);
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: Agent not found: missing');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('reports the chat id when the chat exists but the opening message failed', async () => {
			mockBridge({
				start_group_chat: {
					type: 'start_group_chat_result',
					success: false,
					chatId: 'chat-3',
					error: 'Chat created, but the opening message failed: x',
				},
			});

			await expect(groupChatStart('R', { participant: ['rc'], json: true })).rejects.toThrow(
				'process.exit'
			);
			expect(spies.getJsonOutput()).toEqual({
				success: false,
				error: 'Chat created, but the opening message failed: x',
				chatId: 'chat-3',
			});
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});

		it('refuses --moderator grok with the storage text before the desktop is contacted', async () => {
			const { sent } = mockBridge({
				start_group_chat: { type: 'start_group_chat_result', success: true, chatId: 'never' },
			});

			await expect(
				groupChatStart('R', { participant: ['rc'], moderator: 'grok', message: 'go' })
			).rejects.toThrow('process.exit');

			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
				'Error: Invalid moderator agent ID: grok. Agent does not support group chat moderation.'
			);
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
			// The chat is created and its agents spawned only through the bridge.
			expect(withMaestroClient).not.toHaveBeenCalled();
			expect(sent).toEqual([]);
		});

		it('reports the --moderator grok refusal as JSON with success false', async () => {
			mockBridge({});

			await expect(
				groupChatStart('R', { participant: ['rc'], moderator: 'grok', json: true })
			).rejects.toThrow('process.exit');

			expect(spies.getJsonOutput()).toEqual({
				success: false,
				error: 'Invalid moderator agent ID: grok. Agent does not support group chat moderation.',
			});
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('still starts a chat moderated by Codex', async () => {
			const { sent } = mockBridge({
				start_group_chat: { type: 'start_group_chat_result', success: true, chatId: 'chat-c' },
			});

			await groupChatStart('R', { participant: ['rc'], moderator: 'codex' });

			expect(sent[0]).toMatchObject({ type: 'start_group_chat', moderatorAgentId: 'codex' });
		});

		it('surfaces a bridge validation error', async () => {
			mockBridge({ start_group_chat: { type: 'error', message: 'At least 1 participant' } });

			await expect(groupChatStart('R', { participant: ['rc'] })).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: At least 1 participant');
		});
	});

	describe('send', () => {
		it('resolves the chat by name and sends', async () => {
			const { sent } = mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				send_group_chat_message: { type: 'send_group_chat_message_result', success: true },
			});

			await groupChatSend('release', 'go on', {});

			expect(sent[1]).toEqual({
				type: 'send_group_chat_message',
				chatId: 'abc123',
				message: 'go on',
			});
		});

		it('explains a refusal as busy', async () => {
			mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				send_group_chat_message: { type: 'send_group_chat_message_result', success: false },
			});

			await expect(groupChatSend('abc', 'go on', {})).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('busy'));
		});

		it('rejects an empty message', async () => {
			await expect(groupChatSend('abc', '  ', {})).rejects.toThrow('process.exit');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('steer', () => {
		const chats = { type: 'group_chats_list', chats: [chat('abc123', 'Release')] };
		const taken = {
			type: 'steer_group_chat_result',
			success: true,
			chatId: 'abc123',
			result: { outcome: 'delivered', verdict: 'delivered', targets: ['Alice'] },
		};

		it('steers new text into the resolved chat with the steer round-trip timeout', async () => {
			const { sent, timeouts } = mockBridge({
				get_group_chats: chats,
				steer_group_chat: taken,
			});

			await groupChatSteer('release', 'also check the docs', {});

			expect(sent[1]).toEqual({
				type: 'steer_group_chat',
				chatId: 'abc123',
				message: 'also check the docs',
			});
			expect(timeouts[1]).toBe(QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS);
			expect(spies.consoleSpy).toHaveBeenCalledWith('Steered into abc123: Alice');
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it('steers a queued item by id', async () => {
			const { sent } = mockBridge({ get_group_chats: chats, steer_group_chat: taken });

			await groupChatSteer('abc123', undefined, { item: 'item-1' });

			expect(sent[1]).toEqual({ type: 'steer_group_chat', chatId: 'abc123', itemId: 'item-1' });
		});

		it('passes --read-only with new text', async () => {
			const { sent } = mockBridge({ get_group_chats: chats, steer_group_chat: taken });

			await groupChatSteer('abc123', 'look only', { readOnly: true });

			expect(sent[1]).toEqual({
				type: 'steer_group_chat',
				chatId: 'abc123',
				message: 'look only',
				readOnly: true,
			});
		});

		it('refuses --read-only with --item, before contacting the app', async () => {
			await expect(
				groupChatSteer('abc123', undefined, { item: 'item-1', readOnly: true })
			).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
				'Error: --read-only applies to new text; a queued item keeps its own setting'
			);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('prints the result as JSON', async () => {
			mockBridge({ get_group_chats: chats, steer_group_chat: taken });

			await groupChatSteer('abc123', 'go', { json: true });

			expect(spies.getJsonOutput()).toEqual({
				success: true,
				chatId: 'abc123',
				outcome: 'delivered',
				verdict: 'delivered',
				targets: ['Alice'],
			});
		});

		it('reports a refusal with its detail and exits non-zero', async () => {
			mockBridge({
				get_group_chats: chats,
				steer_group_chat: {
					type: 'steer_group_chat_result',
					success: false,
					chatId: 'abc123',
					result: {
						outcome: 'not-steerable',
						blockedReason: 'room-idle',
						detail: 'Nothing is running in this room',
					},
				},
			});

			await expect(groupChatSteer('abc123', 'go', {})).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
				'Error: not-steerable: Nothing is running in this room'
			);
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});

		it('surfaces a bridge validation error', async () => {
			mockBridge({
				get_group_chats: chats,
				steer_group_chat: { type: 'error', message: 'Missing chatId' },
			});

			await expect(groupChatSteer('abc123', 'go', {})).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: Missing chatId');
		});

		it('requires exactly one of a message and --item, before contacting the app', async () => {
			await expect(groupChatSteer('abc123', undefined, {})).rejects.toThrow('process.exit');
			await expect(groupChatSteer('abc123', '   ', {})).rejects.toThrow('process.exit');
			await expect(groupChatSteer('abc123', 'go', { item: 'item-1' })).rejects.toThrow(
				'process.exit'
			);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('edit', () => {
		const chats = { type: 'group_chats_list', chats: [chat('abc123', 'Release')] };
		const reply = (outcome: string) => ({
			type: 'edit_group_chat_queued_item_result',
			success: outcome === 'saved',
			chatId: 'abc123',
			itemId: 'item-1',
			outcome,
		});

		it('replaces the text of a queued message in the resolved chat', async () => {
			const { sent } = mockBridge({
				get_group_chats: chats,
				edit_group_chat_queued_item: reply('saved'),
			});

			await groupChatEdit('release', 'new text', { item: 'item-1' });

			expect(sent[1]).toEqual({
				type: 'edit_group_chat_queued_item',
				chatId: 'abc123',
				itemId: 'item-1',
				message: 'new text',
			});
			expect(spies.consoleSpy).toHaveBeenCalledWith('Edited queued message item-1 in abc123');
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it('reports a refusal in words and exits non-zero', async () => {
			mockBridge({
				get_group_chats: chats,
				edit_group_chat_queued_item: reply('sending'),
			});

			await expect(groupChatEdit('abc123', 'x', { item: 'item-1', json: true })).rejects.toThrow(
				'process.exit'
			);
			expect(spies.getJsonOutput()).toMatchObject({
				success: false,
				outcome: 'sending',
				error: expect.stringMatching(/on its way/),
			});
		});

		it("prints a host's refusal reason instead of a missing answer", async () => {
			mockBridge({
				get_group_chats: chats,
				edit_group_chat_queued_item: {
					type: 'edit_group_chat_queued_item_result',
					success: false,
					error: 'This host cannot edit a queued group chat message',
				},
			});

			await expect(groupChatEdit('abc123', 'x', { item: 'item-1' })).rejects.toThrow(
				'process.exit'
			);
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
				'Error: This host cannot edit a queued group chat message'
			);
		});

		it('needs --item and the new text before contacting the app', async () => {
			await expect(groupChatEdit('abc123', 'x', {})).rejects.toThrow('process.exit');
			await expect(groupChatEdit('abc123', undefined, { item: 'item-1' })).rejects.toThrow(
				'process.exit'
			);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('status', () => {
		it('prints the state and only the last --tail messages', async () => {
			const messages = [1, 2, 3].map((n) => ({
				id: String(n),
				participantId: 'moderator',
				participantName: 'moderator',
				content: `msg ${n}`,
				timestamp: 0,
				role: 'assistant' as const,
			}));
			mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				get_group_chat_state: {
					type: 'group_chat_state',
					state: chat('abc123', 'Release', { state: 'agent-working', messages }),
				},
			});

			await groupChatStatus('abc123', { tail: '1', json: true });

			const out = spies.getJsonOutput();
			expect(out.chat.state).toBe('agent-working');
			expect(out.chat.messages.map((m: { content: string }) => m.content)).toEqual(['msg 3']);
		});

		it('lists the queue with each item id and its flags', async () => {
			mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				get_group_chat_state: {
					type: 'group_chat_state',
					state: chat('abc123', 'Release', {
						state: 'moderator-thinking',
						queue: [
							{ id: 'q1', text: 'first\n  message', timestamp: 1 },
							{ id: 'q2', text: 'second', timestamp: 2, failed: true, hasImages: true },
						],
						queuePaused: true,
					}),
				},
			});

			await groupChatStatus('abc123', {});

			const lines = spies.consoleSpy.mock.calls.map((c) => c[0]);
			expect(lines).toContain('  Queued: 2 (paused)');
			expect(lines).toContain('    q1  first message');
			expect(lines).toContain('    q2  second  [failed, images]');
		});

		it('prints no queue section for an empty queue', async () => {
			mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				get_group_chat_state: {
					type: 'group_chat_state',
					state: chat('abc123', 'Release', { queue: [], queuePaused: false }),
				},
			});

			await groupChatStatus('abc123', {});

			expect(spies.consoleSpy.mock.calls.some((c) => String(c[0]).includes('Queued'))).toBe(false);
		});

		it('rejects a non-numeric --tail', async () => {
			await expect(groupChatStatus('abc', { tail: 'x' })).rejects.toThrow('process.exit');
		});
	});

	describe('list', () => {
		it('hides archived chats unless --all', async () => {
			mockBridge({
				get_group_chats: {
					type: 'group_chats_list',
					chats: [chat('a', 'Live'), chat('b', 'Old', { archived: true })],
				},
			});

			await groupChatList({ json: true });
			expect(spies.getJsonOutput().chats.map((c: { id: string }) => c.id)).toEqual(['a']);

			await groupChatList({ json: true, all: true });
			expect(JSON.parse(spies.consoleSpy.mock.calls[1][0]).chats).toHaveLength(2);
		});

		it('tags an unread chat in the text listing', async () => {
			mockBridge({
				get_group_chats: {
					type: 'group_chats_list',
					chats: [chat('a', 'Live', { unread: true }), chat('b', 'Quiet')],
				},
			});

			await groupChatList({});
			expect(spies.consoleSpy.mock.calls[0][0]).toContain('[unread]');
			expect(spies.consoleSpy.mock.calls[1][0]).not.toContain('[unread]');
		});
	});

	describe('stop', () => {
		it('stops the resolved chat', async () => {
			const { sent } = mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				stop_group_chat: { type: 'stop_group_chat_result', success: true },
			});

			await groupChatStop('Release', {});

			expect(sent[1]).toEqual({ type: 'stop_group_chat', chatId: 'abc123' });
			expect(spies.consoleSpy).toHaveBeenCalledWith('Stopped group chat abc123');
		});
	});

	describe('workflow', () => {
		const run = {
			plan: {
				runId: 'run-1',
				title: 'Ship it',
				createdAt: 1,
				stages: [
					{ id: 'a', name: 'Review', agents: ['Alice'], mode: 'serial', instruction: 'Review' },
					{
						id: 'b',
						name: 'Publish',
						agents: [],
						mode: 'serial',
						instruction: 'Publish',
						autoRun: { participantName: 'Bot' },
					},
				],
			},
			status: 'running',
			currentStageIndex: 0,
			stageStatuses: { a: 'running', b: 'pending' },
			handoffs: [],
		} as const;

		it('shows the run of the resolved chat', async () => {
			const { sent } = mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				group_chat_workflow: { type: 'group_chat_workflow_result', success: true, run },
			});

			await groupChatWorkflow('Release', {});

			expect(sent[1]).toEqual({ type: 'group_chat_workflow', chatId: 'abc123', action: 'show' });
			expect(spies.consoleSpy).toHaveBeenCalledWith(formatWorkflowRun(run as never));
		});

		it('approves with --approve and prints JSON', async () => {
			const { sent } = mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				group_chat_workflow: { type: 'group_chat_workflow_result', success: true, run },
			});

			await groupChatWorkflow('abc123', { approve: true, json: true });

			expect(sent[1]).toMatchObject({ action: 'approve' });
			expect(spies.getJsonOutput()).toMatchObject({
				success: true,
				action: 'approve',
				run: { status: 'running' },
			});
		});

		it('exits non-zero on a refusal', async () => {
			mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				group_chat_workflow: {
					type: 'group_chat_workflow_result',
					success: false,
					error: 'This chat has no workflow running or waiting for approval.',
					run: null,
				},
			});

			await expect(groupChatWorkflow('Release', { cancel: true })).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
				'Error: This chat has no workflow running or waiting for approval.'
			);
		});

		it('refuses --approve with --cancel', async () => {
			await expect(groupChatWorkflow('Release', { approve: true, cancel: true })).rejects.toThrow(
				'process.exit'
			);
			expect(withMaestroClient).not.toHaveBeenCalled();
			// Two flags that cannot go together are a usage error, not a failure.
			expect(spies.processExitSpy).toHaveBeenCalledWith(2);
		});

		it('dismisses a finished run with --dismiss', async () => {
			const dismissed = { ...run, status: 'aborted', dismissedAt: 5 };
			const { sent } = mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				group_chat_workflow: { type: 'group_chat_workflow_result', success: true, run: dismissed },
			});

			await groupChatWorkflow('Release', { dismiss: true });

			expect(sent[1]).toEqual({ type: 'group_chat_workflow', chatId: 'abc123', action: 'dismiss' });
			expect(spies.consoleSpy).toHaveBeenCalledWith('Dismissed the workflow banner in abc123');
			expect(formatWorkflowRun(dismissed as never).split('\n')[0]).toBe(
				'Ship it (aborted, dismissed)'
			);
		});

		it('refuses --dismiss with another action', async () => {
			await expect(groupChatWorkflow('Release', { cancel: true, dismiss: true })).rejects.toThrow(
				'process.exit'
			);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		describe('stage', () => {
			const openBridge = (edited: unknown = run) =>
				mockBridge({
					get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
					group_chat_workflow: { type: 'group_chat_workflow_result', success: true, run: edited },
				});

			it('prints one stage in full, by number, without editing', async () => {
				const { sent } = openBridge();
				await groupChatStage('Release', '1', {});
				expect(sent).toHaveLength(2);
				expect(sent[1]).toMatchObject({ action: 'show' });
				expect(spies.consoleSpy).toHaveBeenCalledWith(
					'1. Review [running] (id: a)\nAgents: @Alice (serial)\nInstruction: Review'
				);
			});

			it.each([
				[
					{ name: 'Ship', expects: '' },
					{ op: 'update', changes: { name: 'Ship', expects: null } },
				],
				[{ agent: ['Bob'] }, { op: 'update', changes: { agents: ['Bob'], autoRun: null } }],
				[{ move: '1' }, { op: 'move', index: 0 }],
				[{ remove: true }, { op: 'remove' }],
			])('sends %j as an edit of the plan it read', async (options, edit) => {
				const { sent } = openBridge();
				await groupChatStage('Release', 'publish', options);
				expect(sent[2]).toMatchObject({
					action: 'edit-stage',
					edit: { ...edit, runId: 'run-1', stageId: 'b' },
				});
			});

			it('adds a stage at a position', async () => {
				const { sent } = openBridge();
				await groupChatStage('Release', undefined, {
					add: true,
					at: '2',
					name: 'Test',
					agent: ['Alice'],
					instruction: 'Test it',
				});
				expect(sent[2]).toMatchObject({
					edit: { op: 'add', index: 1, stage: { name: 'Test', instruction: 'Test it' } },
				});
			});

			it.each([
				['2', { remove: true, move: '1' }],
				['2', { remove: true, name: 'X' }],
				['2', { add: true, name: 'X' }],
				['2', { move: '0' }],
				['2', { mode: 'sideways' }],
				['2', { agent: ['Bob'], autoRun: 'Bob' }],
				[undefined, { name: 'X' }],
			])('refuses stage %s with %j before it connects', async (stage, options) => {
				await expect(groupChatStage('Release', stage, options)).rejects.toThrow('process.exit');
				expect(withMaestroClient).not.toHaveBeenCalled();
			});
		});

		it('formats each stage with its status and assignees', () => {
			expect(formatWorkflowRun(run as never)).toBe(
				[
					'Ship it (running)',
					'Stage 1 of 2: Review',
					'  1. [running] Review (@Alice)',
					'  2. [pending] Publish (Auto Run @Bot)',
				].join('\n')
			);
			expect(formatWorkflowRun(null)).toBe('No workflow run.');
		});
	});

	describe('archive', () => {
		it('archives the resolved chat', async () => {
			const { sent } = mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				archive_group_chat: { type: 'archive_group_chat_result', success: true },
			});

			await groupChatArchive('Release', {});

			expect(sent[1]).toEqual({ type: 'archive_group_chat', chatId: 'abc123', archived: true });
			expect(spies.consoleSpy).toHaveBeenCalledWith('Archived group chat abc123');
		});

		it('restores an archived chat by ID with --restore', async () => {
			const { sent } = mockBridge({
				get_group_chats: {
					type: 'group_chats_list',
					chats: [chat('abc123', 'Release', { archived: true })],
				},
				archive_group_chat: { type: 'archive_group_chat_result', success: true },
			});

			await groupChatArchive('abc123', { restore: true, json: true });

			expect(sent[1]).toEqual({ type: 'archive_group_chat', chatId: 'abc123', archived: false });
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				chatId: 'abc123',
				archived: false,
			});
		});

		it('exits 1 when the app could not archive the chat', async () => {
			mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				archive_group_chat: { type: 'archive_group_chat_result', success: false },
			});

			await expect(groupChatArchive('Release', {})).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: Failed to archive group chat');
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});

		it('reports bridge failures through the shared command error handler', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('Desktop unavailable'));
			await expect(groupChatArchive('Release', {})).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: Desktop unavailable');
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('unread / read', () => {
		it('marks the resolved chat unread', async () => {
			const { sent } = mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				set_group_chat_unread: { type: 'set_group_chat_unread_result', success: true },
			});

			await groupChatUnread('Release', true, {});

			expect(sent[1]).toEqual({ type: 'set_group_chat_unread', chatId: 'abc123', unread: true });
			expect(spies.consoleSpy).toHaveBeenCalledWith('Marked group chat abc123 as unread');
		});

		it('marks a chat read with JSON output', async () => {
			const { sent } = mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				set_group_chat_unread: { type: 'set_group_chat_unread_result', success: true },
			});

			await groupChatUnread('abc', false, { json: true });

			expect(sent[1]).toEqual({ type: 'set_group_chat_unread', chatId: 'abc123', unread: false });
			expect(spies.getJsonOutput()).toEqual({
				success: true,
				chatId: 'abc123',
				unread: false,
			});
		});

		it('exits 1 when the app could not find the chat', async () => {
			mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				set_group_chat_unread: { type: 'set_group_chat_unread_result', success: false },
			});

			await expect(groupChatUnread('Release', true, {})).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: Failed to mark group chat unread');
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('add', () => {
		it('resolves the agent and sends its full ID to the app', async () => {
			const { sent } = mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				add_group_chat_participant: {
					type: 'add_group_chat_participant_result',
					success: true,
					participantName: 'Isabelle',
				},
			});

			await groupChatAdd('Release', 'isabelle', {});

			expect(sent[1]).toEqual({
				type: 'add_group_chat_participant',
				chatId: 'abc123',
				agentId: 'id-isabelle',
			});
			expect(spies.consoleSpy).toHaveBeenCalledWith(
				'Added Isabelle (id-isabelle) to group chat abc123'
			);
		});

		it('reports an agent that is already a participant', async () => {
			mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				add_group_chat_participant: {
					type: 'add_group_chat_participant_result',
					success: true,
					participantName: 'Isabelle',
					alreadyMember: true,
				},
			});

			await groupChatAdd('abc123', 'isabelle', { json: true });

			expect(spies.getJsonOutput()).toEqual({
				success: true,
				chatId: 'abc123',
				agentId: 'id-isabelle',
				participantName: 'Isabelle',
				alreadyMember: true,
			});
		});

		it('exits 1 with the app error when the add is refused', async () => {
			mockBridge({
				get_group_chats: { type: 'group_chats_list', chats: [chat('abc123', 'Release')] },
				add_group_chat_participant: {
					type: 'add_group_chat_participant_result',
					success: false,
					error: 'Moderator must be active before adding participants',
				},
			});

			await expect(groupChatAdd('Release', 'isabelle', {})).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
				'Error: Moderator must be active before adding participants'
			);
		});

		it('exits 1 before contacting the app when the agent is unknown', async () => {
			const { sent } = mockBridge({});

			await expect(groupChatAdd('Release', 'missing', {})).rejects.toThrow('process.exit');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: Agent not found: missing');
			expect(sent).toEqual([]);
		});
	});
});
