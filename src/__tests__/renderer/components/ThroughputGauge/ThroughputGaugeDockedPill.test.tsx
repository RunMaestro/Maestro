// @vitest-environment jsdom
/**
 * The docked Throughput Gauge pill: drawn only while the feature is on and the
 * gauge is docked; a click floats the card; resting on it peeks, and the
 * peek's X closes the gauge without touching the Encore flag.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import { ThroughputGaugeDockedPill } from '../../../../renderer/components/ThroughputGauge/ThroughputGaugeDockedPill';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useThroughputGaugeStore } from '../../../../renderer/stores/throughputGaugeStore';
import { installLocalStorageMock } from '../../../helpers/mockLocalStorage';
import { mockTheme } from '../../../helpers/mockTheme';

const setGaugeFlag = (on: boolean) =>
	useSettingsStore.setState((s) => ({
		encoreFeatures: { ...s.encoreFeatures, throughputGauge: on },
	}));

describe('ThroughputGaugeDockedPill', () => {
	const initialEncore = useSettingsStore.getState().encoreFeatures;

	beforeEach(() => {
		vi.useFakeTimers();
		installLocalStorageMock();
		setGaugeFlag(true);
		useThroughputGaugeStore.setState({ placement: 'docked' });
	});

	afterEach(() => {
		cleanup();
		vi.useRealTimers();
		useSettingsStore.setState({ encoreFeatures: initialEncore });
	});

	const pill = () => screen.queryByTestId('throughput-gauge-docked-pill');

	it('draws nothing unless the gauge is docked and the feature is on', () => {
		useThroughputGaugeStore.setState({ placement: 'floating' });
		const { rerender } = render(<ThroughputGaugeDockedPill theme={mockTheme} />);
		expect(pill()).toBeNull();

		act(() => useThroughputGaugeStore.setState({ placement: 'docked' }));
		rerender(<ThroughputGaugeDockedPill theme={mockTheme} />);
		expect(pill()).not.toBeNull();

		act(() => setGaugeFlag(false));
		expect(pill()).toBeNull();
	});

	it('a click floats the full card again', () => {
		render(<ThroughputGaugeDockedPill theme={mockTheme} />);
		fireEvent.click(pill()!);
		expect(useThroughputGaugeStore.getState().placement).toBe('floating');
	});

	it('resting on the pill peeks, and the peek can close the gauge or float it', () => {
		render(<ThroughputGaugeDockedPill theme={mockTheme} />);
		fireEvent.mouseEnter(pill()!);
		expect(screen.queryByTestId('throughput-gauge-docked-peek')).toBeNull();
		act(() => vi.advanceTimersByTime(200));
		expect(screen.getByTestId('throughput-gauge-docked-peek')).toBeTruthy();

		fireEvent.click(screen.getByTestId('throughput-gauge-docked-close'));
		expect(useThroughputGaugeStore.getState().placement).toBe('hidden');
		// Closing the gauge never turns the Encore Feature off.
		expect(useSettingsStore.getState().encoreFeatures.throughputGauge).toBe(true);
	});

	it("the peek's expand button floats the card", () => {
		render(<ThroughputGaugeDockedPill theme={mockTheme} />);
		fireEvent.mouseEnter(pill()!);
		act(() => vi.advanceTimersByTime(200));
		fireEvent.click(screen.getByTestId('throughput-gauge-docked-expand'));
		expect(useThroughputGaugeStore.getState().placement).toBe('floating');
	});
});
