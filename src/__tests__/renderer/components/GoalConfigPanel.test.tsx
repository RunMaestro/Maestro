/**
 * Tests for the Goal-Driven panel's Persistence control: turning it on picks
 * the default window (one day), the slider steps through the hour windows, and the iteration cap is
 * disabled while the run persists.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { GoalConfigPanel } from '../../../renderer/components/GoalConfigPanel';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { mockTheme } from '../../helpers/mockTheme';
import {
	GOAL_PERSIST_DEFAULT_HOURS,
	GOAL_PERSIST_HOURS_STEPS,
} from '../../../shared/goalDriven/goalPersistence';

function renderPanel(persistHours: number | null) {
	const onPersistHoursChange = vi.fn();
	const onMaxIterationsChange = vi.fn();
	render(
		<LayerStackProvider>
			<GoalConfigPanel
				theme={mockTheme}
				goal="Ship it"
				agent={undefined}
				exitCriteria=""
				verifyCommand=""
				maxIterations={10}
				persistHours={persistHours}
				onGoalChange={vi.fn()}
				onExitCriteriaChange={vi.fn()}
				onVerifyCommandChange={vi.fn()}
				onMaxIterationsChange={onMaxIterationsChange}
				onPersistHoursChange={onPersistHoursChange}
			/>
		</LayerStackProvider>
	);
	return { onPersistHoursChange, onMaxIterationsChange };
}

describe('GoalConfigPanel persistence', () => {
	it('turns on at the default window and off again', () => {
		const off = renderPanel(null);
		const toggle = screen.getByRole('switch', { name: /persist the run/i });
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		expect(screen.queryByRole('slider')).toBeNull();
		fireEvent.click(toggle);
		expect(off.onPersistHoursChange).toHaveBeenCalledWith(GOAL_PERSIST_DEFAULT_HOURS);
		expect(GOAL_PERSIST_DEFAULT_HOURS).toBe(24);
	});

	it('steps through hour and day windows with the slider and shows the window', () => {
		const { onPersistHoursChange } = renderPanel(72);
		const slider = screen.getByRole('slider');
		expect(slider).toHaveAttribute('max', String(GOAL_PERSIST_HOURS_STEPS.length - 1));
		expect(slider).toHaveAttribute('value', String(GOAL_PERSIST_HOURS_STEPS.indexOf(72)));
		expect(screen.getByText('3 days')).toBeInTheDocument();
		fireEvent.change(slider, { target: { value: '0' } });
		expect(onPersistHoursChange).toHaveBeenCalledWith(6);
		fireEvent.change(slider, { target: { value: String(GOAL_PERSIST_HOURS_STEPS.length - 1) } });
		expect(onPersistHoursChange).toHaveBeenCalledWith(168);
		fireEvent.click(screen.getByRole('switch', { name: /persist the run/i }));
		expect(onPersistHoursChange).toHaveBeenLastCalledWith(null);
	});

	it('disables the iteration cap while the run persists', () => {
		const { onMaxIterationsChange } = renderPanel(48);
		const infinite = screen.getByRole('button', { name: /infinite/i });
		expect(infinite).toBeDisabled();
		expect(screen.getByText(/the run has no iteration cap/i)).toBeInTheDocument();
		fireEvent.click(infinite);
		expect(onMaxIterationsChange).not.toHaveBeenCalled();
	});
});
