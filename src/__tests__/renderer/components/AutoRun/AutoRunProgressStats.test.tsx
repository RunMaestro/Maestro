/**
 * Tests for the goal run's momentum column: a normal run counts toward the
 * stall stop, a persisting run names when its window closes instead, since a
 * stall does not stop it.
 */

import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { AutoRunProgressStats } from '../../../../renderer/components/AutoRun/AutoRunProgressStats';
import { DEFAULT_BATCH_STATE } from '../../../../renderer/hooks/batch/batchReducer';
import { summarizeGoalLoops } from '../../../../shared/goalDriven/goalExitEvaluator';
import type { GoalIterationRecord } from '../../../../shared/goalDriven/types';
import type { BatchRunState } from '../../../../renderer/types';
import { mockTheme } from '../../../helpers/mockTheme';

const flat = (iteration: number): GoalIterationRecord => ({
	iteration,
	progress: 40,
	rationale: null,
	complete: false,
	deadlock: false,
	deadlockReason: null,
});

function cardText(persistUntil: number | null): string {
	const history = [flat(1), flat(2)];
	const state: BatchRunState = {
		...DEFAULT_BATCH_STATE,
		isRunning: true,
		goalMode: true,
		goalIteration: history.length,
		goalLoops: summarizeGoalLoops(history, { maxIterations: null, persistUntil }, 60_000),
	};
	const { container } = render(
		<AutoRunProgressStats
			theme={mockTheme}
			batchState={state}
			elapsedMs={60_000}
			halted={false}
			errorPaused={false}
		/>
	);
	return container.textContent ?? '';
}

describe('AutoRunProgressStats goal momentum', () => {
	it('counts toward the stall stop on a normal run', () => {
		expect(cardText(null)).toContain('stall 1 of 2');
	});

	it('names the end of the window on a persisting run instead of a stall count', () => {
		const text = cardText(Date.now() + 2 * 86_400_000);
		expect(text).toContain('persists until');
		expect(text).not.toContain('stall');
	});
});
