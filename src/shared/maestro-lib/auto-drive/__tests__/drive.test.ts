/**
 * Auto Drive's loop with a host of plain functions: no desktop, no store, no
 * model. The desktop's own binding is tested in `renderer/services/autoDrive.test.ts`.
 */

import { describe, expect, it, vi } from 'vitest';

import { AUTO_DRIVE_MAX_CONSECUTIVE, type AutoDriveResult } from '../../../autoDrive';
import { createAutoDriver, type DrivableTurn } from '../drive';

const TURN: DrivableTurn = {
	agentId: 'agent-1',
	tabId: 'tab-1',
	settings: { enabled: true, instructions: 'Say yes' },
	requestId: 'message-1',
	turn: { request: 'Build it', reply: 'Shall I push?' },
	said: ['Shall I push?'],
	sentInARow: 0,
};

function driverOn(result: AutoDriveResult | Error, turn: DrivableTurn | null = TURN) {
	const host = {
		read: vi.fn((): DrivableTurn | null => turn),
		decide: vi.fn(async () => {
			if (result instanceof Error) throw result;
			return result;
		}),
		send: vi.fn((): boolean | Promise<boolean> => true),
		release: vi.fn(),
		notify: vi.fn(),
		count: vi.fn(),
		log: { info: vi.fn(), error: vi.fn() },
	};
	const driver = createAutoDriver(host);
	return { host, end: () => driver.turnFinished('agent-1', 'tab-1') };
}

const SEND: AutoDriveResult = { action: 'send', message: 'Yes, push.', reason: 'Pushes are fine' };

describe('createAutoDriver', () => {
	it('sends the answer and counts the turn', async () => {
		const { host, end } = driverOn(SEND);
		await end();
		expect(host.send).toHaveBeenCalledWith(TURN, SEND);
		expect(host.count).toHaveBeenCalledWith(TURN, 'sent');
		expect(host.release).not.toHaveBeenCalled();
	});

	it('leaves a turn that is not its to answer alone', async () => {
		const { host, end } = driverOn(SEND, null);
		await end();
		expect(host.decide).not.toHaveBeenCalled();
		expect(host.count).not.toHaveBeenCalled();
	});

	it('never asks a model about a question held for the user, wherever in the turn it was', async () => {
		const held = '<!-- MAESTRO:HITL reason="Watch the clip" -->';
		const { host, end } = driverOn(SEND, { ...TURN, said: [held, 'Done.'] });
		await end();
		expect(host.decide).not.toHaveBeenCalled();
		expect(host.count).toHaveBeenCalledWith(expect.anything(), 'held');
	});

	it('stops at its limit in a row', async () => {
		const { host, end } = driverOn(SEND, { ...TURN, sentInARow: AUTO_DRIVE_MAX_CONSECUTIVE });
		await end();
		expect(host.decide).not.toHaveBeenCalled();
		expect(host.count).toHaveBeenCalledWith(expect.anything(), 'limit');
	});

	it.each<[string, DrivableTurn | null]>([
		['the user wrote', { ...TURN, requestId: 'message-2' }],
		['the instructions changed', { ...TURN, settings: { ...TURN.settings, instructions: 'No' } }],
		['the tab is no longer at rest', null],
	])('drops the answer when %s meanwhile', async (_name, now) => {
		const { host, end } = driverOn(SEND);
		host.read.mockReturnValueOnce(TURN).mockReturnValueOnce(now);
		await end();
		expect(host.send).not.toHaveBeenCalled();
		expect(host.release).toHaveBeenCalledTimes(1);
		expect(host.count).toHaveBeenCalledWith(TURN, 'superseded');
	});

	it('releases the tab when the host does not take the answer', async () => {
		const { host, end } = driverOn(SEND);
		host.send.mockResolvedValue(false);
		await end();
		expect(host.release).toHaveBeenCalledTimes(1);
		expect(host.count).toHaveBeenCalledWith(TURN, 'superseded');
	});

	it('says once that the model failed, and leaves each turn to the user', async () => {
		const { host, end } = driverOn(new Error('Ollama is down'));
		await end();
		await end();
		expect(host.notify).toHaveBeenCalledTimes(1);
		expect(host.send).not.toHaveBeenCalled();
		expect(host.count).toHaveBeenLastCalledWith(TURN, 'unavailable');
	});
});
