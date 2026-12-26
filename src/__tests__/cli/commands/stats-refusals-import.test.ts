/**
 * `maestro-cli stats-refusals-import`: it starts an import and waits for its end, and
 * `--status` and `--cancel` never start one.
 */

import { describe, expect, it, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));

import { statsRefusalsImport } from '../../../cli/commands/stats';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { IDLE_REFUSAL_IMPORT, type RefusalImportState } from '../../../shared/refusalImport';

const state = (overrides: Partial<RefusalImportState>) => ({
	...IDLE_REFUSAL_IMPORT,
	...overrides,
});

/** Answer each request with the next state; the last one repeats. */
function replyWith(...states: RefusalImportState[]) {
	const send = vi.fn();
	for (const data of states) {
		send.mockResolvedValueOnce({ type: 'refusal_import_state', data });
	}
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({ sendCommand: send } as never)
	);
	return () => send.mock.calls.map(([message]) => [message.action, message.days]);
}

describe('stats-refusals-import command', () => {
	const spies = useCliProcessSpies();

	it('starts, waits for the end, and prints what was added', async () => {
		vi.useFakeTimers();
		const asked = replyWith(
			state({ status: 'running', days: 7 }),
			state({ status: 'done', days: 7, totalFiles: 40, found: 5, imported: 3 })
		);
		const command = statsRefusalsImport({ days: '7', json: true });
		await vi.advanceTimersByTimeAsync(500);
		await command;
		vi.useRealTimers();
		expect(asked()).toEqual([
			['start', 7],
			['status', 7],
		]);
		expect(spies.getJsonOutput()).toMatchObject({ status: 'done', found: 5, imported: 3 });
	});

	it('only reads with --status, and only stops with --cancel', async () => {
		let asked = replyWith(state({ status: 'done' }));
		await statsRefusalsImport({ status: true });
		expect(asked()).toEqual([['status', 30]]);
		asked = replyWith(state({ status: 'cancelled' }));
		await statsRefusalsImport({ cancel: true });
		expect(asked()).toEqual([['cancel', 30]]);
	});

	it('refuses a number of days it cannot read before asking the app', async () => {
		vi.mocked(withMaestroClient).mockClear();
		await expect(statsRefusalsImport({ days: '0' })).rejects.toThrow();
		expect(withMaestroClient).not.toHaveBeenCalled();
	});
});
