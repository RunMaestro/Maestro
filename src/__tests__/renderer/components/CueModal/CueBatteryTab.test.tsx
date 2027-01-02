/** The Battery tab: changing a choice in place, and a write that is refused. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CueBatteryTab } from '../../../../renderer/components/CueModal/CueBatteryTab';
import type { CueBatteryList, CueBatteryListRow } from '../../../../shared/cue/battery-list';
import { mockTheme } from '../../../helpers/mockTheme';

const row = (overrides: Partial<CueBatteryListRow>): CueBatteryListRow => ({
	subscriptionId: `alpha::Reports::${overrides.name}`,
	name: 'Nightly review',
	sessionId: 'alpha',
	sessionName: 'Alpha',
	pipelineName: 'Reports',
	eventType: 'time.scheduled',
	action: 'prompt',
	onBattery: null,
	canWait: true,
	waits: true,
	reason: 'Agent work that starts by itself waits',
	starts: [],
	runs: 0,
	runtimeMs: 0,
	...overrides,
});

const list: CueBatteryList = {
	saveBattery: true,
	onBattery: false,
	subscriptions: 0,
	rows: [
		row({}),
		row({
			name: 'Collect',
			action: 'command',
			waits: false,
			reason: 'A command keeps running',
			startsAgents: 'Starts Write report',
		}),
	],
};

const pickWait = async (name: string) => {
	fireEvent.click(await screen.findByLabelText(`On battery: ${name}`));
	fireEvent.click(screen.getByRole('option', { name: 'Wait for power' }));
};

describe('CueBatteryTab', () => {
	beforeEach(() => {
		vi.mocked(window.maestro.cue.getBatteryList).mockResolvedValue(list);
	});

	it('finds a command that still starts agents, and makes it wait', async () => {
		vi.mocked(window.maestro.cue.setSubscriptionOnBattery).mockResolvedValue({
			ok: true,
			updated: ['Collect'],
		});
		const onChanged = vi.fn();
		render(<CueBatteryTab theme={mockTheme} onChanged={onChanged} />);

		await screen.findByText('Nightly review');
		expect(screen.queryByText('Collect')).toBeNull();
		fireEvent.click(screen.getByTestId('cue-battery-view-starts-agents'));
		expect(screen.getByText('Starts Write report')).toBeTruthy();

		await pickWait('Collect');
		await waitFor(() => expect(onChanged).toHaveBeenCalled());
		expect(window.maestro.cue.setSubscriptionOnBattery).toHaveBeenCalledWith(
			'alpha::Reports::Collect',
			'hold'
		);
	});

	it('says why a change was refused, and does not report one', async () => {
		vi.mocked(window.maestro.cue.setSubscriptionOnBattery).mockResolvedValue({
			ok: false,
			error: 'cue.yaml is read-only.',
		});
		const onChanged = vi.fn();
		render(<CueBatteryTab theme={mockTheme} onChanged={onChanged} />);
		await pickWait('Nightly review');
		expect((await screen.findByRole('alert')).textContent).toContain('cue.yaml is read-only.');
		expect(onChanged).not.toHaveBeenCalled();
	});
});
