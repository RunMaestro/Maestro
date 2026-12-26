import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stopTurnAndSendQueued } from '../../../renderer/services/sendQueuedNow';
import { updateSessionWith, useSessionStore } from '../../../renderer/stores/sessionStore';
import type { QueuedItem } from '../../../renderer/types';
import { createMockAITab, createMockSession } from '../../helpers';

const { interrupt, flush } = vi.hoisted(() => ({ interrupt: vi.fn(), flush: vi.fn() }));
vi.mock('../../../renderer/services/turnInterrupt', () => ({ interruptTurnFromUI: interrupt }));
vi.mock('../../../renderer/services/queuedPrompt', () => ({
	moveQueuedItemSettled: vi.fn().mockResolvedValue(true),
}));
vi.mock('../../../renderer/services/sessionPersistenceFlush', () => ({
	flushSessionPersistenceNow: flush,
}));

describe('stopping a turn to send a queued message', () => {
	beforeEach(() => {
		interrupt.mockReset();
		const item: QueuedItem = { id: 'q', timestamp: 1, tabId: 'tab', type: 'message', text: 'Next' };
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 's',
					aiTabs: [createMockAITab({ id: 'tab', state: 'busy' })],
					executionQueue: [item],
				}),
			],
		});
	});

	it('stops the turn the message waits for', async () => {
		flush.mockResolvedValue(true);
		await stopTurnAndSendQueued('s', 'q');
		expect(interrupt).toHaveBeenCalledWith('s', 'tab', { sendNext: true });
	});

	it('leaves the message alone once it runs itself', async () => {
		flush.mockImplementation(async () => {
			updateSessionWith('s', (session) => ({ ...session, executionQueue: [] }));
			return true;
		});
		await stopTurnAndSendQueued('s', 'q');
		expect(interrupt).not.toHaveBeenCalled();
	});
});
