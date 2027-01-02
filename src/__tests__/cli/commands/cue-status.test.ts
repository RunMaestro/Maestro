import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

import { cueStatus } from '../../../cli/commands/cue-status';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { MaestroNotRunningError } from '../../../cli/services/maestro-not-running';
import { ExitCode } from '../../../cli/exit-codes';
import { formatCueStartFailureReason } from '../../../shared/cue/lease-reason';

describe('cueStatus command', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'noop' });

	it('prints running when the engine is enabled', async () => {
		vi.mocked(withMaestroClient).mockImplementation(async (fn) =>
			fn({
				sendCommand: vi.fn().mockResolvedValue({
					type: 'cue_status',
					enabled: true,
					leaseBlockedReason: null,
				}),
			} as any)
		);

		await cueStatus({});
		expect(spies.consoleSpy).toHaveBeenCalledWith('Cue engine: running');
	});

	it('prints what waits for power, and why', async () => {
		vi.mocked(withMaestroClient).mockImplementation(async (fn) =>
			fn({
				sendCommand: vi.fn().mockResolvedValue({
					type: 'cue_status',
					enabled: true,
					leaseBlockedReason: null,
					battery: {
						saveBattery: true,
						onBattery: true,
						subscriptions: 4,
						waiting: [
							{
								sessionId: 'a1',
								sessionName: 'Demo',
								subscriptionName: 'Beat',
								waitingSince: 1,
								fires: 3,
								runs: 1,
								reason: 'Waiting for power.',
							},
						],
					},
				}),
			} as any)
		);

		await cueStatus({});
		expect(spies.consoleSpy.mock.calls.map((call) => call[0])).toEqual([
			'Cue engine: running',
			'Save battery: on (this computer is on battery)',
			'Waiting for power: 4 subscriptions (see `cue battery`)',
			'  Beat (Demo): 1 run waiting (3 fires). Waiting for power.',
		]);
	});

	it('prints blocked and the reason when the lease is held or unreadable', async () => {
		vi.mocked(withMaestroClient).mockImplementation(async (fn) =>
			fn({
				sendCommand: vi.fn().mockResolvedValue({
					type: 'cue_status',
					enabled: false,
					leaseBlockedReason: 'Could not read the Cue engine lease (EBUSY), retrying',
				}),
			} as any)
		);

		await cueStatus({});
		expect(spies.consoleSpy).toHaveBeenCalledWith(
			'Cue engine: blocked (Could not read the Cue engine lease (EBUSY), retrying)'
		);
	});

	it('prints failed to start when the database would not open', async () => {
		const reason = formatCueStartFailureReason(
			new Error('no such function: maestro_cue_receipt_reader')
		);
		vi.mocked(withMaestroClient).mockImplementation(async (fn) =>
			fn({
				sendCommand: vi.fn().mockResolvedValue({
					type: 'cue_status',
					enabled: false,
					leaseBlockedReason: reason,
				}),
			} as any)
		);

		await cueStatus({});
		expect(spies.consoleSpy).toHaveBeenCalledWith(`Cue engine: failed to start. ${reason}.`);
	});

	it('prints stopped when disabled with no lease block', async () => {
		vi.mocked(withMaestroClient).mockImplementation(async (fn) =>
			fn({
				sendCommand: vi.fn().mockResolvedValue({
					type: 'cue_status',
					enabled: false,
					leaseBlockedReason: null,
				}),
			} as any)
		);

		await cueStatus({});
		expect(spies.consoleSpy).toHaveBeenCalledWith('Cue engine: stopped');
	});

	it('outputs structured JSON with --json', async () => {
		vi.mocked(withMaestroClient).mockImplementation(async (fn) =>
			fn({
				sendCommand: vi.fn().mockResolvedValue({
					type: 'cue_status',
					enabled: false,
					leaseBlockedReason: 'Cue engine lease is held by another Maestro process (pid 123)',
				}),
			} as any)
		);

		await cueStatus({ json: true });
		expect(spies.getJsonOutput()).toEqual({
			enabled: false,
			leaseBlockedReason: 'Cue engine lease is held by another Maestro process (pid 123)',
			battery: null,
		});
	});

	it('exits NotRunning (3), not 1, when the desktop app is absent', async () => {
		vi.mocked(withMaestroClient).mockRejectedValue(new MaestroNotRunningError('no-discovery-file'));

		await cueStatus({});

		expect(spies.processExitSpy).toHaveBeenNthCalledWith(1, ExitCode.NotRunning);
	});

	it('reports an absent desktop app as a JSON error with its code under --json', async () => {
		vi.mocked(withMaestroClient).mockRejectedValue(new MaestroNotRunningError('no-discovery-file'));

		await cueStatus({ json: true });

		expect(spies.getJsonOutput()).toMatchObject({ type: 'error', success: false });
		expect(spies.processExitSpy).toHaveBeenNthCalledWith(1, ExitCode.NotRunning);
	});

	it('still exits 1 for any other failure', async () => {
		vi.mocked(withMaestroClient).mockRejectedValue(new Error('boom'));

		await cueStatus({});

		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		expect(spies.processExitSpy).not.toHaveBeenCalledWith(ExitCode.NotRunning);
	});
});
