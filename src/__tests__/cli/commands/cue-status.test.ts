import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

import { cueStatus } from '../../../cli/commands/cue-status';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { formatCueStartFailureReason } from '../../../shared/cue/lease-reason';

describe('cueStatus command', () => {
	let consoleSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
	});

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
		expect(consoleSpy).toHaveBeenCalledWith('Cue engine: running');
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
		expect(consoleSpy).toHaveBeenCalledWith(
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
		expect(consoleSpy).toHaveBeenCalledWith(`Cue engine: failed to start. ${reason}.`);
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
		expect(consoleSpy).toHaveBeenCalledWith('Cue engine: stopped');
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
		expect(JSON.parse(consoleSpy.mock.calls[0][0] as string)).toEqual({
			enabled: false,
			leaseBlockedReason: 'Cue engine lease is held by another Maestro process (pid 123)',
		});
	});
});
