/**
 * The Curtains' one flag in the main process, and the WebSocket handler the
 * CLI reaches it through. Every entry point lands on the same controller, so
 * a change broadcasts once to every window and a no-op broadcasts nothing.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
	createCurtainsController,
	getCurtainsController,
	setCurtainsController,
} from '../../main/curtains';
import { handleCurtainsCommand } from '../../main/web-server/handlers/messageHandlers/curtains';
import { CURTAINS_CHANGED_CHANNEL, CURTAINS_COMMAND_RESULT } from '../../shared/curtains';

afterEach(() => setCurtainsController(null));

describe('createCurtainsController', () => {
	it('starts open and broadcasts each real change with its time', () => {
		const broadcast = vi.fn();
		let t = 100;
		const controller = createCurtainsController(broadcast, () => t);
		expect(controller.getState()).toEqual({ closed: false, changedAt: null });

		expect(controller.run('close')).toEqual({ closed: true, changedAt: 100 });
		expect(broadcast).toHaveBeenCalledWith(CURTAINS_CHANGED_CHANNEL, {
			closed: true,
			changedAt: 100,
		});

		t = 200;
		expect(controller.run('toggle')).toEqual({ closed: false, changedAt: 200 });
		expect(broadcast).toHaveBeenCalledTimes(2);
	});

	it('broadcasts nothing for a status read or a close when already closed', () => {
		const broadcast = vi.fn();
		const controller = createCurtainsController(broadcast, () => 5);
		controller.run('close');
		broadcast.mockClear();
		controller.run('close');
		controller.run('status');
		expect(broadcast).not.toHaveBeenCalled();
		expect(controller.getState().closed).toBe(true);
	});
});

describe('handleCurtainsCommand', () => {
	function call(message: Record<string, unknown>) {
		const send = vi.fn();
		handleCurtainsCommand({ send } as never, {} as never, { requestId: 'r1', ...message } as never);
		return send.mock.calls[0][1] as Record<string, unknown>;
	}

	it('runs the action on the shared controller and answers with the state after it', () => {
		const broadcast = vi.fn();
		setCurtainsController(createCurtainsController(broadcast, () => 42));
		expect(call({ type: 'curtains_command', action: 'close' })).toEqual({
			type: CURTAINS_COMMAND_RESULT,
			success: true,
			state: { closed: true, changedAt: 42 },
			requestId: 'r1',
		});
		expect(getCurtainsController()?.getState().closed).toBe(true);
		expect(broadcast).toHaveBeenCalledTimes(1);
	});

	it('refuses an unknown action', () => {
		setCurtainsController(createCurtainsController(vi.fn()));
		const reply = call({ type: 'curtains_command', action: 'lower' });
		expect(reply.success).toBe(false);
		expect(String(reply.error)).toContain('Unknown curtains action');
	});

	it('says so when the controller is not registered yet', () => {
		const reply = call({ type: 'curtains_command', action: 'status' });
		expect(reply).toMatchObject({ success: false, error: 'The curtains are not ready yet' });
	});
});
