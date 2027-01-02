/**
 * @file refusal-check.test.ts
 * @description The CLI's refusal judge: no app round trip for a clear reply, the
 * app's verdict passed through, and every failure reported as `unavailable`
 * (never thrown, so the reply stands as it is).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

import { checkReplyInApp } from '../../../cli/services/refusal-check';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { flagRefusal } from '../../../shared/proseRefusal';

const DECLINED_REPLY = "I can't do that step from here, so it is still open.";
const CLEAR_REPLY = 'Done. The file is saved and the tests pass.';
const turn = { request: 'Send the invoice', reply: DECLINED_REPLY };

const withClient = vi.mocked(withMaestroClient);

function stubClient(sendCommand: ReturnType<typeof vi.fn>) {
	withClient.mockImplementation(async (fn) => fn({ sendCommand } as never));
}

describe('checkReplyInApp', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('precondition: the declined reply trips a refusal pattern and the clear one does not', () => {
		expect(flagRefusal(DECLINED_REPLY).length).toBeGreaterThan(0);
		expect(flagRefusal(CLEAR_REPLY)).toHaveLength(0);
	});

	it('returns clear without contacting the app when no refusal pattern matches', async () => {
		const sendCommand = vi.fn();
		stubClient(sendCommand);

		const verdict = await checkReplyInApp({
			agentId: 'agent-1',
			turn: { ...turn, reply: CLEAR_REPLY },
		});

		expect(verdict).toEqual({ status: 'clear', reason: 'no-pattern' });
		expect(withClient).not.toHaveBeenCalled();
		expect(sendCommand).not.toHaveBeenCalled();
	});

	it('sends the turn to the app and returns the app verdict as given', async () => {
		const appVerdict = {
			status: 'declined' as const,
			step: 'Send the invoice',
			quote: "I can't do that step from here",
		};
		const sendCommand = vi.fn().mockResolvedValue({ success: true, result: appVerdict });
		stubClient(sendCommand);

		const verdict = await checkReplyInApp({ agentId: 'agent-1', turn });

		expect(verdict).toEqual(appVerdict);
		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'local_models_refusal_check', agentId: 'agent-1', ...turn },
			'local_models_refusal_check_result',
			expect.any(Number)
		);
	});

	it('reports unavailable with the app error when the app declines to answer', async () => {
		stubClient(vi.fn().mockResolvedValue({ success: false, error: 'Budget spent' }));

		const verdict = await checkReplyInApp({ agentId: 'agent-1', turn });

		expect(verdict).toEqual({ status: 'unavailable', reason: 'Budget spent' });
	});

	it('reports unavailable when the app answers with no result and no error', async () => {
		stubClient(vi.fn().mockResolvedValue({ success: true }));

		const verdict = await checkReplyInApp({ agentId: 'agent-1', turn });

		expect(verdict).toEqual({ status: 'unavailable', reason: 'The app gave no answer.' });
	});

	it('turns a thrown error (app not running, timeout) into unavailable instead of throwing', async () => {
		stubClient(vi.fn().mockRejectedValue(new Error('Maestro is not running')));

		const verdict = await checkReplyInApp({ agentId: 'agent-1', turn });

		expect(verdict).toEqual({ status: 'unavailable', reason: 'Maestro is not running' });
	});

	it('stringifies a thrown non-Error value', async () => {
		stubClient(vi.fn().mockRejectedValue('socket closed'));

		const verdict = await checkReplyInApp({ agentId: 'agent-1', turn });

		expect(verdict).toEqual({ status: 'unavailable', reason: 'socket closed' });
	});
});
