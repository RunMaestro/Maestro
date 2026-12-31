/**
 * Tests for ActiveRunsList's header: static at zero runs and at many, never
 * naming an agent (the rows below already do). And what a row says about its run.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ActiveRunsList } from '../../../../renderer/components/CueModal/ActiveRunsList';
import type { CueRunResult } from '../../../../shared/cue/contracts';
import { mockTheme } from '../../../helpers/mockTheme';

const cueService = vi.hoisted(() => ({
	getRunLiveOutput: vi.fn(),
	getActiveRunProgress: vi.fn(),
	getRunStory: vi.fn(),
}));
vi.mock('../../../../renderer/services/cue', () => ({ cueService }));

beforeEach(() => {
	cueService.getRunLiveOutput.mockResolvedValue(null);
	cueService.getActiveRunProgress.mockResolvedValue([]);
	cueService.getRunStory.mockResolvedValue(null);
});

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

describe('ActiveRunsList rows', () => {
	const story = {
		droppedChapters: 0,
		chapters: [
			{
				id: 1,
				text: 'Fetching the packets.',
				startedAt: 1,
				stepCount: 1,
				failedCount: 0,
				steps: [{ id: 'a', text: 'Read the notes', status: 'completed', startedAt: 1, endedAt: 2 }],
			},
			{
				id: 2,
				text: 'Writing the reviews.',
				startedAt: 3,
				stepCount: 1,
				failedCount: 0,
				steps: [{ id: 'b', text: 'Draft the review', status: 'running', startedAt: 3 }],
			},
		],
	};

	it('says what the run is doing and flags one that is past its usual time', async () => {
		cueService.getActiveRunProgress.mockResolvedValue([
			{
				runId: 'r1',
				headline: 'Writing the reviews.',
				step: null,
				typical: { medianMs: 60_000, runs: 5 },
			},
		]);
		const late = {
			...run('r1', 'Alpha', 'nightly-digest'),
			startedAt: new Date(Date.now() - 120_000).toISOString(),
		};
		renderList([late]);

		expect(await screen.findByTestId('cue-run-status')).toHaveTextContent('Writing the reviews.');
		expect(screen.getByTestId('cue-run-pace')).toHaveAttribute('data-over', 'true');
	});

	it('expands to the story with only the current statement open', async () => {
		cueService.getRunStory.mockResolvedValue(story);
		renderList([run('r1', 'Alpha', 'nightly-digest')]);
		fireEvent.click(screen.getByTitle('Show what this run is doing'));

		expect(await screen.findByTestId('cue-run-story-current')).toHaveTextContent(
			'Draft the review'
		);
		expect(screen.queryByText('Read the notes')).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: /Fetching the packets/ }));
		expect(screen.getByText('Read the notes')).toBeInTheDocument();
	});

	it('falls back to the log for a run that has no story', async () => {
		cueService.getRunLiveOutput.mockResolvedValue({ stdout: 'plain output', stderr: '' });
		renderList([run('r1', 'Alpha', 'backup-command')]);
		fireEvent.click(screen.getByTitle('Show what this run is doing'));

		expect(await screen.findByText('plain output')).toBeInTheDocument();
		expect(screen.getByTestId('cue-run-view-story')).toBeDisabled();
	});
});
