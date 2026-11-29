/**
 * @file groupChatSteering.test.ts
 * @description Tests for src/renderer/services/groupChatSteering.ts - asking main
 * to steer a queued group chat message, and the toast each answer becomes.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../renderer/stores/notificationStore', () => ({
	notifyToast: vi.fn(),
}));
vi.mock('../../../renderer/stores/centerFlashStore', () => ({
	notifyCenterFlash: vi.fn(),
}));

import {
	notifyGroupChatSteerResult,
	steerGroupChatDraft,
	steerGroupChatQueuedItem,
	steerNewestGroupChatQueuedItem,
	type GroupChatDraftSteer,
} from '../../../renderer/services/groupChatSteering';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import { notifyCenterFlash } from '../../../renderer/stores/centerFlashStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import {
	GROUP_CHAT_STEER_BLOCKED_DETAILS,
	type GroupChatSteerResult,
} from '../../../shared/groupChatSteering';

const lastToast = () => vi.mocked(notifyToast).mock.calls.at(-1)![0];

describe('notifyGroupChatSteerResult', () => {
	beforeEach(() => {
		vi.mocked(notifyToast).mockClear();
	});

	it('names the turn that took a delivered steer', () => {
		notifyGroupChatSteerResult({ outcome: 'delivered', targets: ['Alice'] });

		expect(lastToast()).toEqual({
			flashWhenToastsOff: true,
			color: 'green',
			title: 'Sent to the running round',
			message: 'Steered to Alice.',
		});
	});

	// Every steer answer is the result of a click. With in-app toasts off, a
	// toast-only refusal left the user looking at a Steer button that did nothing.
	it.each<GroupChatSteerResult>([
		{ outcome: 'delivered', targets: ['Alice'] },
		{ outcome: 'settled', verdict: 'absorbed', targets: ['Moderator'] },
		{ outcome: 'unconfirmed', verdict: 'unknown' },
		{ outcome: 'refused' },
		{ outcome: 'not-steerable', blockedReason: 'ambiguous-target' },
		{ outcome: 'unavailable' },
		{ outcome: 'not-found' },
	])('falls back to a Center Flash when toasts are off ($outcome)', (result) => {
		notifyGroupChatSteerResult(result);
		expect(lastToast().flashWhenToastsOff).toBe(true);
	});

	it('says why a steer into two working participants was refused', () => {
		notifyGroupChatSteerResult({
			outcome: 'not-steerable',
			blockedReason: 'ambiguous-target',
			detail: GROUP_CHAT_STEER_BLOCKED_DETAILS['ambiguous-target'],
		});

		expect(lastToast()).toMatchObject({
			color: 'yellow',
			title: 'Could not steer this round',
			message: GROUP_CHAT_STEER_BLOCKED_DETAILS['ambiguous-target'],
		});
		expect(lastToast().message).toContain('@mention');
	});

	it('names the turn for a settled steer too', () => {
		notifyGroupChatSteerResult({ outcome: 'settled', verdict: 'absorbed', targets: ['Moderator'] });

		expect(lastToast()).toMatchObject({ color: 'green', message: 'Steered to Moderator.' });
	});

	it('warns, dismissibly, that an unconfirmed steer paused the queue', () => {
		notifyGroupChatSteerResult({ outcome: 'unconfirmed', verdict: 'unknown' });

		expect(lastToast()).toMatchObject({
			color: 'orange',
			title: 'Steering result unconfirmed',
			dismissible: true,
		});
		expect(lastToast().message).toContain('paused');
	});

	it('says a refused message stays queued, with the refusal detail', () => {
		notifyGroupChatSteerResult({ outcome: 'refused', detail: 'A permission prompt is open.' });

		expect(lastToast()).toMatchObject({
			color: 'yellow',
			title: 'Could not steer this round',
			message: 'A permission prompt is open. It stays queued.',
		});
	});

	it('words a lowercase wire detail as a sentence', () => {
		notifyGroupChatSteerResult({
			outcome: 'refused',
			refusal: 'blocking-dialog',
			detail: 'a permission prompt',
		});

		expect(lastToast().message).toBe(
			'A permission prompt is waiting for an answer, so the message was not typed. It stays queued.'
		);
	});

	it('words a refusal with no detail', () => {
		notifyGroupChatSteerResult({ outcome: 'refused' });

		expect(lastToast().message).toBe(
			'The running turn could not take the message right now. It stays queued.'
		);
	});

	it.each<GroupChatSteerResult['outcome']>(['not-steerable', 'unavailable', 'not-found'])(
		'shows the detail for %s, or a default',
		(outcome) => {
			notifyGroupChatSteerResult({ outcome, detail: 'The message is empty.' });
			expect(lastToast()).toMatchObject({ color: 'yellow', message: 'The message is empty.' });

			notifyGroupChatSteerResult({ outcome });
			expect(lastToast().message).toBe('The message stays queued and sends when the round ends.');
		}
	);
});

describe('steerGroupChatQueuedItem', () => {
	beforeEach(() => {
		vi.mocked(notifyToast).mockClear();
	});

	it('asks main to steer the item, toasts the answer, and returns it', async () => {
		const result: GroupChatSteerResult = { outcome: 'delivered', targets: ['Moderator'] };
		const queueSteer = vi.fn().mockResolvedValue(result);
		(window.maestro as any).groupChat = { ...(window.maestro as any).groupChat, queueSteer };

		await expect(steerGroupChatQueuedItem('gc-1', 'item-1')).resolves.toBe(result);

		expect(queueSteer).toHaveBeenCalledWith('gc-1', 'item-1');
		expect(notifyToast).toHaveBeenCalledTimes(1);
		expect(lastToast().message).toBe('Steered to Moderator.');
	});
});

describe('Steer Running Turn in a room', () => {
	const queueSteer = vi.fn();
	const steerNew = vi.fn();
	const room = (state: 'idle' | 'moderator-thinking', items: object[]) =>
		useGroupChatStore.setState({
			activeGroupChatId: 'chat-1',
			groupChatState: state,
			groupChatQueues: { 'chat-1': { items, paused: false } },
		} as never);

	beforeEach(() => {
		vi.mocked(notifyToast).mockClear();
		vi.mocked(notifyCenterFlash).mockClear();
		queueSteer.mockReset().mockResolvedValue({ outcome: 'delivered', targets: ['Moderator'] });
		steerNew.mockReset().mockResolvedValue({ outcome: 'delivered', targets: ['Moderator'] });
		(window as unknown as { maestro: unknown }).maestro = { groupChat: { queueSteer, steerNew } };
	});

	describe('with an empty draft: the newest queued message', () => {
		it('steers the newest steerable one, skipping one already sending', async () => {
			room('moderator-thinking', [
				{ id: 'old', timestamp: 1, text: 'old' },
				{ id: 'img', timestamp: 2, text: 'pic', images: ['x'] },
				{ id: 'busy', timestamp: 3, text: 'b', sending: true },
			]);

			await steerNewestGroupChatQueuedItem('chat-1');

			expect(queueSteer).toHaveBeenCalledWith('chat-1', 'old');
		});

		it("reports the newest message's reason when none can be steered", async () => {
			room('idle', [{ id: 'a', timestamp: 1, text: 'a' }]);

			const result = await steerNewestGroupChatQueuedItem('chat-1');

			expect(queueSteer).not.toHaveBeenCalled();
			expect(result).toMatchObject({ outcome: 'not-steerable', blockedReason: 'room-idle' });
			expect(lastToast()).toMatchObject({
				flashWhenToastsOff: true,
				message: GROUP_CHAT_STEER_BLOCKED_DETAILS['room-idle'],
			});
		});

		it('says so when nothing is queued', async () => {
			room('moderator-thinking', []);

			await steerNewestGroupChatQueuedItem('chat-1');

			expect(queueSteer).not.toHaveBeenCalled();
			expect(vi.mocked(notifyCenterFlash).mock.calls[0][0].message).toMatch(/Nothing queued/);
		});
	});

	describe('with a draft', () => {
		function draftOf(overrides: Partial<GroupChatDraftSteer> = {}): GroupChatDraftSteer {
			return {
				groupChatId: 'chat-1',
				text: ' use tabs ',
				images: [],
				readOnly: false,
				sendNormally: vi.fn(),
				takeDraft: vi.fn(),
				queue: vi.fn(),
				restoreDraft: vi.fn(),
				...overrides,
			};
		}

		it('types it into the running round and empties the composer', async () => {
			room('moderator-thinking', []);
			const draft = draftOf({ readOnly: true });

			await steerGroupChatDraft(draft);

			expect(steerNew).toHaveBeenCalledWith('chat-1', 'use tabs', true);
			expect(draft.takeDraft).toHaveBeenCalled();
			expect(draft.queue).not.toHaveBeenCalled();
			expect(lastToast()).toMatchObject({ title: 'Sent to the running round' });
		});

		it('queues it when the round refuses, so the message is not lost', async () => {
			room('moderator-thinking', []);
			steerNew.mockResolvedValue({ outcome: 'refused', refusal: 'not-running' });
			const draft = draftOf();

			await steerGroupChatDraft(draft);

			expect(draft.queue).toHaveBeenCalledWith('use tabs');
			expect(lastToast()).toMatchObject({ title: 'Could not steer this round' });
		});

		it('queues it when the request never reaches the app', async () => {
			room('moderator-thinking', []);
			steerNew.mockRejectedValue(new Error('bridge down'));
			const draft = draftOf();

			await steerGroupChatDraft(draft);

			expect(draft.queue).toHaveBeenCalledWith('use tabs');
		});

		it('puts it back in the draft when nobody knows whether the round took it', async () => {
			room('moderator-thinking', []);
			steerNew.mockResolvedValue({ outcome: 'unconfirmed', verdict: 'unknown' });
			const draft = draftOf();

			await steerGroupChatDraft(draft);

			expect(draft.restoreDraft).toHaveBeenCalledWith('use tabs');
			expect(draft.queue).not.toHaveBeenCalled();
			expect(lastToast()).toMatchObject({ title: 'Steering result unconfirmed' });
		});

		it('sends an idle room the message the normal way, without a notice', async () => {
			room('idle', []);
			const draft = draftOf();

			await steerGroupChatDraft(draft);

			expect(steerNew).not.toHaveBeenCalled();
			expect(draft.sendNormally).toHaveBeenCalled();
			expect(notifyToast).not.toHaveBeenCalled();
		});

		it('sends a draft with images the normal way and says why it was not steered', async () => {
			room('moderator-thinking', []);
			const draft = draftOf({ images: ['data:x'] });

			await steerGroupChatDraft(draft);

			expect(steerNew).not.toHaveBeenCalled();
			expect(draft.sendNormally).toHaveBeenCalled();
			expect(lastToast()).toMatchObject({
				message: GROUP_CHAT_STEER_BLOCKED_DETAILS['has-images'],
			});
		});
	});
});
