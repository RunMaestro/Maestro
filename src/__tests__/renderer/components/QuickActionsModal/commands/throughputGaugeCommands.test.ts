import { describe, expect, it, vi } from 'vitest';
import { buildThroughputGaugeCommands } from '../../../../../renderer/components/QuickActionsModal/commands/throughputGaugeCommands';
import {
	DEFAULT_THROUGHPUT_GAUGE_SETTINGS,
	type ThroughputGaugePlacement,
} from '../../../../../shared/throughputGauge';

function build(gaugePlacement: ThroughputGaugePlacement) {
	const calls = {
		hideGauge: vi.fn(),
		dockGauge: vi.fn(),
		setQuickActionOpen: vi.fn(),
	};
	const actions = buildThroughputGaugeCommands({
		gaugeEnabled: true,
		gaugePlacement,
		settings: { ...DEFAULT_THROUGHPUT_GAUGE_SETTINGS },
		toggleGauge: vi.fn(),
		showGauge: vi.fn(),
		resetPeak: vi.fn(),
		applySettings: vi.fn(),
		...calls,
	});
	return { actions, calls, ids: actions.map((a) => a.id) };
}

describe('Throughput Gauge palette entries: docking', () => {
	it.each(['floating', 'hidden'] as const)(
		'offers Dock while the gauge is %s, and docks through the store',
		(placement) => {
			const { actions, calls, ids } = build(placement);
			expect(ids).toContain('throughput-gauge-dock');
			expect(ids).not.toContain('throughput-gauge-hide');
			actions.find((a) => a.id === 'throughput-gauge-dock')!.action();
			expect(calls.dockGauge).toHaveBeenCalledTimes(1);
			expect(calls.setQuickActionOpen).toHaveBeenCalledWith(false);
		}
	);

	it('while docked, the toggle reads Show and a Hide entry closes the docked gauge', () => {
		const { actions, calls, ids } = build('docked');
		expect(ids).not.toContain('throughput-gauge-dock');
		expect(actions.find((a) => a.id === 'throughput-gauge-toggle')!.label).toBe(
			'Show Throughput Gauge'
		);
		actions.find((a) => a.id === 'throughput-gauge-hide')!.action();
		expect(calls.hideGauge).toHaveBeenCalledTimes(1);
	});
});
