/**
 * Tests for ActiveRunsList's header: static at zero runs and at many, never
 * naming an agent (the rows below already do).
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ActiveRunsList } from '../../../../renderer/components/CueModal/ActiveRunsList';
import type { CueRunResult } from '../../../../shared/cue/contracts';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('../../../../renderer/services/cue', () => ({
	cueService: { getRunLiveOutput: vi.fn().mockResolvedValue(null) },
}));

function run(runId: string, sessionName: string, subscriptionName: string): CueRunResult {
	return {
		runId,
		sessionId: sessionName.toLowerCase(),
		sessionName,
		subscriptionName,
		startedAt: new Date().toISOString(),
	} as unknown as CueRunResult;
}

function renderList(runs: CueRunResult[], onStopAll = vi.fn()) {
	const utils = render(
		<ActiveRunsList
			runs={runs}
			theme={mockTheme}
			onStopRun={vi.fn()}
			onStopAll={onStopAll}
			subscriptionPipelineMap={new Map()}
		/>
	);
	return { ...utils, onStopAll };
}

describe('ActiveRunsList header', () => {
	it('stays in place with a zero count and a muted line when nothing runs', () => {
		renderList([]);
		const header = screen.getByTestId('cue-active-runs-header');
		expect(header).toHaveTextContent(/^Active Runs0Stop All$/);
		expect(within(header).getByRole('button', { name: /Stop All/ })).toBeDisabled();
		expect(screen.getByText('Nothing running')).toBeInTheDocument();
	});

	it('keeps the same shape at N runs and names no agent', () => {
		const { rerender, onStopAll } = renderList([]);
		const emptyClass = screen.getByTestId('cue-active-runs-header').className;

		const runs = [
			run('r1', 'Alpha', 'nightly-digest'),
			run('r2', 'Bravo', 'inbox-sweep'),
			run('r3', 'Bravo', 'inbox-pulse'),
		];
		rerender(
			<ActiveRunsList
				runs={runs}
				theme={mockTheme}
				onStopRun={vi.fn()}
				onStopAll={onStopAll}
				subscriptionPipelineMap={new Map()}
			/>
		);
		const header = screen.getByTestId('cue-active-runs-header');
		expect(header.className).toBe(emptyClass);
		expect(header).toHaveTextContent(/^Active Runs3Stop All$/);
		expect(header).not.toHaveTextContent('Alpha');
		expect(header).not.toHaveTextContent('Bravo');
		expect(header).not.toHaveTextContent('slot');
		expect(screen.queryByText('Nothing running')).not.toBeInTheDocument();

		fireEvent.click(within(header).getByRole('button', { name: /Stop All/ }));
		expect(onStopAll).toHaveBeenCalledOnce();
		// The rows, not the header, say who is running what.
		expect(screen.getByText('"inbox-sweep"')).toBeInTheDocument();
	});

	it('offers Stop All for a single run too', () => {
		renderList([run('r1', 'Alpha', 'nightly-digest')]);
		const header = screen.getByTestId('cue-active-runs-header');
		expect(within(header).getByRole('button', { name: /Stop All/ })).toBeEnabled();
	});
});
