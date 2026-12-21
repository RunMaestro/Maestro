/**
 * Tests for the Goal-Driven panel's Persistence control: turning it on picks
 * the default window, the slider sets whole days, and the iteration cap is
 * disabled while the run persists.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { GoalConfigPanel } from '../../../renderer/components/GoalConfigPanel';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { mockTheme } from '../../helpers/mockTheme';
import {
	GOAL_PERSIST_DEFAULT_DAYS,
	GOAL_PERSIST_MAX_DAYS,
} from '../../../shared/goalDriven/goalPersistence';

function renderPanel(persistDays: number | null) {
	const onPersistDaysChange = vi.fn();
	const onMaxIterationsChange = vi.fn();
	render(
		<LayerStackProvider>
			<GoalConfigPanel
				theme={mockTheme}
				goal="Ship it"
				exitCriteria=""
				maxIterations={10}
				persistDays={persistDays}
				onGoalChange={vi.fn()}
				onExitCriteriaChange={vi.fn()}
				onMaxIterationsChange={onMaxIterationsChange}
				onPersistDaysChange={onPersistDaysChange}
			/>
		</LayerStackProvider>
	);
	return { onPersistDaysChange, onMaxIterationsChange };
}

describe('GoalConfigPanel persistence', () => {
	it('turns on at the default window and off again', () => {
		const off = renderPanel(null);
		const toggle = screen.getByRole('switch', { name: /persist the run/i });
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		expect(screen.queryByRole('slider')).toBeNull();
		fireEvent.click(toggle);
		expect(off.onPersistDaysChange).toHaveBeenCalledWith(GOAL_PERSIST_DEFAULT_DAYS);
	});

	it('sets whole days with the slider and shows the window', () => {
		const { onPersistDaysChange } = renderPanel(3);
		const slider = screen.getByRole('slider');
		expect(slider).toHaveAttribute('max', String(GOAL_PERSIST_MAX_DAYS));
		expect(screen.getByText('3 days')).toBeInTheDocument();
		fireEvent.change(slider, { target: { value: '7' } });
		expect(onPersistDaysChange).toHaveBeenCalledWith(7);
		fireEvent.click(screen.getByRole('switch', { name: /persist the run/i }));
		expect(onPersistDaysChange).toHaveBeenLastCalledWith(null);
	});

	it('disables the iteration cap while the run persists', () => {
		const { onMaxIterationsChange } = renderPanel(2);
		const infinite = screen.getByRole('button', { name: /infinite/i });
		expect(infinite).toBeDisabled();
		expect(screen.getByText(/the run has no iteration cap/i)).toBeInTheDocument();
		fireEvent.click(infinite);
		expect(onMaxIterationsChange).not.toHaveBeenCalled();
	});
});
