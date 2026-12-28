/**
 * Tests for the `maestro-cli curtains` verbs: each sends its action on the one
 * message type, prints the state the desktop answered with, and exits non-zero
 * with the desktop's own error text.
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

import { curtainsClose, curtainsOpen, curtainsStatus } from '../../../cli/commands/curtains';
import { withMaestroClient } from '../../../cli/services/maestro-client';

/** Every message the command sent, in order. */
let sent: Array<Record<string, unknown>>;

function stubDesktop(
	reply: Record<string, unknown> = { success: true, state: { closed: true, changedAt: 7 } }
): void {
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((msg: Record<string, unknown>, type: string) => {
				sent.push({ ...msg, responseType: type });
				return reply;
			}),
		} as never)
	);
}

describe('maestro-cli curtains', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'process.exit' }, () => {
		sent = [];
		stubDesktop();
	});

	it.each([
		['close', curtainsClose],
		['open', curtainsOpen],
		['status', curtainsStatus],
	] as const)('%s sends its action on the one message type', async (action, run) => {
		await run({});
		expect(sent).toEqual([
			{ type: 'curtains_command', action, responseType: 'curtains_command_result' },
		]);
	});

	it('prints the state after the verb', async () => {
		await curtainsClose({});
		expect(spies.consoleSpy).toHaveBeenCalledWith('Curtains closed');
		stubDesktop({ success: true, state: { closed: false, changedAt: 8 } });
		await curtainsStatus({});
		expect(spies.consoleSpy).toHaveBeenCalledWith('Curtains open');
	});

	it('--json prints the state itself', async () => {
		await curtainsStatus({ json: true });
		expect(spies.getJsonOutput()).toEqual({ closed: true, changedAt: 7 });
	});

	it('exits non-zero with the desktop error text', async () => {
		stubDesktop({ success: false, error: 'The curtains are not ready yet' });
		await expect(curtainsOpen({})).rejects.toThrow('process.exit');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain('The curtains are not ready yet');
	});
});
