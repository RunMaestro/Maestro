/**
 * Tests for the `maestro-cli throughput-gauge` verbs.
 *
 * The CLI's own half: `set` flags become a validated patch before any round
 * trip (with `--window` typed in seconds and sent in milliseconds), every verb
 * prints the status the desktop answered with, and any failure exits non-zero
 * with the desktop's own error text.
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

import {
	buildThroughputGaugePatch,
	describeThroughputGaugeStatus,
	throughputGaugeDock,
	throughputGaugeFlagChoices,
	throughputGaugeHide,
	throughputGaugeResetPeak,
	throughputGaugeSet,
	throughputGaugeShow,
	throughputGaugeStatus,
	throughputGaugeToggle,
} from '../../../cli/commands/throughput-gauge';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { DEFAULT_THROUGHPUT_GAUGE_SETTINGS } from '../../../shared/throughputGauge';
import {
	THROUGHPUT_GAUGE_DISABLED_ERROR,
	type ThroughputGaugeStatus,
} from '../../../shared/throughputGaugeCommands';

const STATUS: ThroughputGaugeStatus = {
	enabled: true,
	visible: true,
	placement: 'floating',
	settings: { ...DEFAULT_THROUGHPUT_GAUGE_SETTINGS },
	rates: { in: 40, out: 142, combined: 182 },
	peak: { in: 100, out: 540, combined: 640 },
	windowMs: 10000,
	window: null,
};

/** Every message the command sent, in order. */
let sent: Array<Record<string, unknown>>;

function stubDesktop(reply: Record<string, unknown> = { success: true, status: STATUS }): void {
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((msg: Record<string, unknown>, type: string) => {
				sent.push({ ...msg, responseType: type });
				return reply;
			}),
		} as never)
	);
}

describe('maestro-cli throughput-gauge', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'process.exit' }, () => {
		sent = [];
		stubDesktop();
	});

	async function expectExit(run: Promise<void>): Promise<void> {
		await expect(run).rejects.toThrow('process.exit');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	}

	it.each([
		['show', throughputGaugeShow],
		['hide', throughputGaugeHide],
		['dock', throughputGaugeDock],
		['toggle', throughputGaugeToggle],
		['reset-peak', throughputGaugeResetPeak],
		['status', throughputGaugeStatus],
	] as const)('%s sends its action on the one message type', async (action, run) => {
		await run({});
		expect(sent).toEqual([
			{
				type: 'throughput_gauge_command',
				action,
				responseType: 'throughput_gauge_command_result',
			},
		]);
	});

	it('prints a compact human summary', async () => {
		await throughputGaugeStatus({});
		expect(spies.consoleSpy).toHaveBeenCalledWith(
			'Visible, Combined over 10s, all agents: 182 tok/s (peak 640)'
		);
	});

	it('says when the gauge is docked in the Left Bar', () => {
		expect(describeThroughputGaugeStatus({ ...STATUS, visible: false, placement: 'docked' })).toBe(
			'Docked in the Left Bar, Combined over 10s, all agents: 182 tok/s (peak 640)'
		);
	});

	it('names the floating window when the desktop reports one', async () => {
		stubDesktop({
			success: true,
			status: { ...STATUS, window: { x: 100, y: 120, width: 360, height: 180 } },
		});
		await throughputGaugeStatus({});
		expect(spies.consoleSpy).toHaveBeenCalledWith(
			'Visible, Combined over 10s, all agents: 182 tok/s (peak 640). Window 360x180 at 100,120'
		);
	});

	it('--json prints the status itself', async () => {
		await throughputGaugeShow({ json: true });
		expect(spies.getJsonOutput()).toEqual(STATUS);
	});

	it('status reports the enable hint when the feature is off', () => {
		expect(describeThroughputGaugeStatus({ ...STATUS, enabled: false })).toBe(
			THROUGHPUT_GAUGE_DISABLED_ERROR
		);
	});

	it('exits non-zero with the desktop error text', async () => {
		stubDesktop({ success: false, error: THROUGHPUT_GAUGE_DISABLED_ERROR });
		await expectExit(throughputGaugeShow({}));
		expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain(THROUGHPUT_GAUGE_DISABLED_ERROR);
	});

	it('exits non-zero with JSON when --json is set', async () => {
		stubDesktop({ success: false, error: 'Maestro window is not available' });
		await expectExit(throughputGaugeHide({ json: true }));
		expect(spies.getJsonOutput()).toEqual({
			success: false,
			error: 'Maestro window is not available',
		});
	});

	describe('set', () => {
		it('converts --window seconds to milliseconds and sends only the named fields', async () => {
			await throughputGaugeSet({ window: '30', style: 'lcd' });
			expect(sent[0]).toMatchObject({
				type: 'throughput_gauge_command',
				action: 'set',
				patch: { style: 'lcd', windowMs: 30000 },
			});
			expect(Object.keys(sent[0].patch as object).sort()).toEqual(['style', 'windowMs']);
		});

		it('refuses a window that is not offered, without a round trip', async () => {
			await expectExit(throughputGaugeSet({ window: '7' }));
			expect(sent).toHaveLength(0);
			expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain('5, 10, 30, 60 (seconds)');
		});

		it('refuses an invalid value through the shared validator', async () => {
			await expectExit(throughputGaugeSet({ style: 'neon' }));
			expect(sent).toHaveLength(0);
			expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain('dial, vu, lcd, sparkline');
		});

		it('refuses a set with no flags', async () => {
			await expectExit(throughputGaugeSet({}));
			expect(sent).toHaveLength(0);
		});

		it('builds a patch for every flag', () => {
			expect(
				buildThroughputGaugePatch({
					scope: 'active',
					metric: 'out',
					layout: 'all',
					style: 'vu',
					window: '60',
				})
			).toEqual({
				ok: true,
				patch: { scope: 'active', metric: 'out', layout: 'all', style: 'vu', windowMs: 60000 },
			});
		});
	});

	it('lists flag choices from the shared option lists', () => {
		expect(throughputGaugeFlagChoices('scope')).toEqual(['all', 'active']);
		expect(throughputGaugeFlagChoices('style')).toEqual(['dial', 'vu', 'lcd', 'sparkline']);
		expect(throughputGaugeFlagChoices('windowMs')).toEqual(['5', '10', '30', '60']);
	});
});
