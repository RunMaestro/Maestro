/**
 * Tests for the renderer's answer to `maestro-cli throughput-gauge`: the
 * dock verb moves the gauge through the store, every verb reports placement,
 * and nothing writes while the Encore Feature is off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installLocalStorageMock } from '../../helpers/mockLocalStorage';
import {
	readThroughputGaugeStatus,
	runRemoteThroughputGaugeCommand,
} from '../../../renderer/services/throughputGaugeCommands';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useThroughputGaugeStore } from '../../../renderer/stores/throughputGaugeStore';
import { THROUGHPUT_GAUGE_DISABLED_ERROR } from '../../../shared/throughputGaugeCommands';

// Stay on the in-app card path: no desktop window, so no bounds lookup.
vi.mock('../../../renderer/utils/floatingWidgetMode', () => ({
	floatingWidgetsAvailable: () => false,
}));

const setGaugeFlag = (on: boolean) =>
	useSettingsStore.setState((s) => ({
		encoreFeatures: { ...s.encoreFeatures, throughputGauge: on },
	}));

describe('throughput-gauge verbs in the renderer', () => {
	const initialEncore = useSettingsStore.getState().encoreFeatures;

	beforeEach(() => {
		installLocalStorageMock();
		setGaugeFlag(true);
		useThroughputGaugeStore.setState({ placement: 'floating' });
	});

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: initialEncore });
	});

	it('dock collapses the gauge through the store and answers with placement docked', async () => {
		const result = await runRemoteThroughputGaugeCommand({ action: 'dock' });

		expect(useThroughputGaugeStore.getState().placement).toBe('docked');
		expect(result.success).toBe(true);
		expect(result.status?.placement).toBe('docked');
		expect(result.status?.visible).toBe(false);
		expect(result.status?.window).toBeNull();
	});

	it('status reports the placement the store is in', async () => {
		useThroughputGaugeStore.setState({ placement: 'docked' });
		const status = await readThroughputGaugeStatus();
		expect(status.placement).toBe('docked');
		expect(status.visible).toBe(false);
	});

	it('refuses every write, dock included, while the Encore Feature is off', async () => {
		setGaugeFlag(false);
		const result = await runRemoteThroughputGaugeCommand({ action: 'dock' });

		expect(result).toEqual({ success: false, error: THROUGHPUT_GAUGE_DISABLED_ERROR });
		expect(useThroughputGaugeStore.getState().placement).toBe('floating');
	});
});
