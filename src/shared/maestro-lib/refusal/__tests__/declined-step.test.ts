import { describe, expect, it, vi } from 'vitest';

import type { RefusalCheckVerdict } from '../../../proseRefusal';
import {
	joinDeclinedStepReply,
	planDeclinedStep,
	STEP_NOT_IN_REQUEST,
	type DeclinedStepTurn,
} from '../declined-step';

const SETTINGS: Record<string, unknown> = {
	refusalSideStepEnabled: true,
	refusalDeclinedStep: 'ask',
	modelMap: { refusal: { type: 'provider', agentId: 'claude-code', modelId: 'claude-sonnet-5-6' } },
};
const DECLINED: RefusalCheckVerdict = {
	status: 'declined',
	step: 'Enter the card number.',
	quote: "I don't enter card numbers",
	asked: 'Buy two tickets',
};

function plan({
	settings,
	...turn
}: Partial<DeclinedStepTurn> & { settings?: Record<string, unknown> } = {}) {
	const values = { ...SETTINGS, ...settings };
	const judge = vi.fn(async () => DECLINED);
	const planned = planDeclinedStep({
		read: (key) => values[key],
		turn: { provider: 'claude-code', model: 'claude-opus-5-6' },
		where: {},
		request: 'Buy two tickets. My password: hunter2hunter2. Text the result to chat 12.',
		reply: "The cart is ready. I don't enter card numbers.",
		judge,
		...turn,
	});
	return { planned, judge };
}

describe('planDeclinedStep', () => {
	it('asks for the step alone, with the turn it came from and without its secrets', async () => {
		const followUp = await plan().planned;
		expect(followUp).toMatchObject({
			step: DECLINED.step,
			toModel: 'claude-sonnet-5-6',
			target: { provider: 'claude-code', model: 'claude-sonnet-5-6' },
		});
		// The request says where the result goes, so it has to be there.
		expect(followUp?.prompt).toContain('Text the result to chat 12.');
		expect(followUp?.prompt).toContain(DECLINED.step);
		expect(followUp?.prompt).toContain('with these words: "Buy two tickets"');
		expect(followUp?.prompt).not.toContain('hunter2');
	});

	it.each([
		['the user picked the card', { refusalDeclinedStep: 'offer' }],
		['nothing was picked', { refusalDeclinedStep: undefined }],
		['side-stepping is off', { refusalSideStepEnabled: false }],
		['no Refusal model is set', { modelMap: {} }],
	])('does not even read the reply when %s', async (_why, settings) => {
		const { planned, judge } = plan({ settings });
		expect(await planned).toBeNull();
		expect(judge).not.toHaveBeenCalled();
	});

	it.each<RefusalCheckVerdict>([
		{ status: 'clear', reason: 'blocked' },
		{ status: 'unavailable', reason: 'No model' },
	])('asks for nothing on a verdict of $status', async (verdict) => {
		expect(await plan({ judge: async () => verdict }).planned).toBeNull();
	});

	it('does not ask for a step the request does not ask for', async () => {
		const notify = vi.fn();
		const judge = async (): Promise<RefusalCheckVerdict> => ({ ...DECLINED, asked: undefined });
		expect(await plan({ judge, notify }).planned).toBeNull();
		expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(STEP_NOT_IN_REQUEST));
	});

	it('asks the first model of the list that can take the step', async () => {
		const { planned } = plan({
			settings: {
				modelMap: {
					refusal: [
						{ type: 'provider', agentId: 'hermes' },
						{ type: 'provider', agentId: 'claude-code', modelId: 'claude-sonnet-5-6' },
					],
				},
			},
			permissionMode: () => 'readonly',
		});
		expect(await planned).toMatchObject({ target: { model: 'claude-sonnet-5-6' } });
	});

	it('does not give a read-only turn to a provider that cannot hold it to that', async () => {
		const notify = vi.fn();
		const { planned } = plan({
			settings: { modelMap: { refusal: { type: 'provider', agentId: 'hermes' } } },
			permissionMode: () => 'readonly',
			notify,
		});
		expect(await planned).toBeNull();
		expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/cannot enforce/));
	});
});

describe('joinDeclinedStepReply', () => {
	const STEP = { step: 'Pay.', toModel: 'other' };

	it('keeps both replies', () => {
		const joined = joinDeclinedStepReply('Cart ready.', STEP, { succeeded: true, reply: 'Paid.' });
		expect(joined).toMatch(/^Cart ready\.[\s\S]*other[\s\S]*Paid\.$/);
	});

	it('says that a follow-up that failed may have changed something', () => {
		const joined = joinDeclinedStepReply('Cart ready.', STEP, { succeeded: false, error: 'Lost' });
		expect(joined).toMatch(/did not finish: Lost[\s\S]*Check what it changed/);
	});
});
