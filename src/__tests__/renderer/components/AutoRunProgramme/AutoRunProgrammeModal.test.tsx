/**
 * The programme modal as a stepper over the review queue.
 *
 * Pinned: with several finished runs the strip reads "Auto Run i of N" and the
 * arrows (buttons and Left / Right) step through them, stopping at both ends;
 * a run that finishes while the modal is open grows the counter and leaves the
 * sheet on screen; Dismiss shows the next run and Dismiss all closes; Escape
 * closes and keeps the queue; a lone run opened from History shows no strip.
 */

import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';
import { resetStore } from '../../../helpers/resetStores';
import { createMockSession } from '../../../helpers/mockSession';
import type { AutoRunProgrammeRecord } from '../../../../shared/autoRunProgramme';
import type { HistoryEntry } from '../../../../shared/types';

vi.mock('../../../../renderer/components/AutoRunProgramme/programmeImage', () => ({
	renderAutoRunProgrammeImage: vi.fn(async () => 'data:image/png;base64,AAAA'),
}));
vi.mock('../../../../renderer/hooks/batch/batchUtils', () => ({
	DEFAULT_BATCH_PROMPT: 'DEFAULT PROMPT',
}));

import { AutoRunProgrammeModal } from '../../../../renderer/components/AutoRunProgramme/AutoRunProgrammeModal';
import {
	openAutoRunProgramme,
	openAutoRunProgrammeForEntry,
	queueAutoRunReview,
} from '../../../../renderer/services/autoRunProgramme';
import { registerAutoRunLauncher } from '../../../../renderer/services/batchResumer';
import { useAutoRunReviewStore } from '../../../../renderer/stores/autoRunReviewStore';
import { useBatchStore } from '../../../../renderer/stores/batchStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';

function record(title: string, undone = false): AutoRunProgrammeRecord {
	return {
		kind: 'spec-driven',
		title,
		agentType: 'claude-code',
		folderPath: '/repo/docs',
		acts: [
			{
				name: 'Plan',
				elapsedMs: 1000,
				tasksCompleted: undone ? 1 : 2,
				tasksTotal: 2,
				...(undone ? { undoneTasks: ['Publish the changelog'] } : {}),
			},
		],
	};
}

function entry(id: string, sessionId: string, timestamp: number, title: string): HistoryEntry {
	return {
		id,
		type: 'AUTO',
		timestamp,
		summary: 'Auto Run completed',
		projectPath: '/repo',
		sessionId,
		autoRunProgramme: record(title, title === 'Charlie'),
	};
}

const RUNS = [
	{ entryId: 'run-a', sessionId: 'agent-1', finishedAt: 100, title: 'Alpha' },
	{ entryId: 'run-b', sessionId: 'agent-2', finishedAt: 200, title: 'Bravo' },
	{ entryId: 'run-c', sessionId: 'agent-2', finishedAt: 300, title: 'Charlie' },
	{ entryId: 'run-d', sessionId: 'agent-3', finishedAt: 400, title: 'Delta' },
];

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

async function finish(...entryIds: string[]) {
	await act(async () => {
		for (const id of entryIds) {
			const run = RUNS.find((candidate) => candidate.entryId === id)!;
			queueAutoRunReview(run);
		}
	});
	await settle();
}

async function openOn(entryId: string) {
	const run = RUNS.find((candidate) => candidate.entryId === entryId)!;
	await act(async () => {
		await openAutoRunProgramme({ sessionId: run.sessionId, entryId });
	});
}

function renderModal() {
	return renderWithLayerStack(<AutoRunProgrammeModal theme={mockTheme} />);
}

const title = () => screen.getByRole('heading', { level: 2 }).textContent;
const counter = () => screen.getByTestId('auto-run-programme-pager-label').textContent;
const prev = () => screen.getByTestId('auto-run-programme-pager-prev') as HTMLButtonElement;
const next = () => screen.getByTestId('auto-run-programme-pager-next') as HTMLButtonElement;
const queuedIds = () =>
	useAutoRunReviewStore.getState().queue.reviews.map((review) => review.entryId);

const launch = vi.fn(async () => {});

beforeEach(() => {
	vi.clearAllMocks();
	resetStore(useModalStore);
	resetStore(useAutoRunReviewStore);
	resetStore(useBatchStore);
	vi.mocked(window.maestro.history.getAll).mockImplementation(
		async (_projectPath?: string, sessionId?: string) =>
			RUNS.filter((run) => !sessionId || run.sessionId === sessionId).map((run) =>
				entry(run.entryId, run.sessionId, run.finishedAt, run.title)
			)
	);
	useSessionStore.setState({
		sessions: ['agent-1', 'agent-2', 'agent-3'].map((id) =>
			createMockSession({ id, autoRunFolderPath: '/repo/docs' })
		),
		activeSessionId: 'agent-1',
	});
	registerAutoRunLauncher(launch);
});

describe('stepping through finished runs', () => {
	it('opens on the run asked for, counts it, and stops at both ends', async () => {
		await finish('run-a', 'run-b', 'run-c');
		await openOn('run-b');
		renderModal();

		expect(title()).toBe('Bravo');
		expect(counter()).toBe('Auto Run 2 of 3');

		fireEvent.click(next());
		expect(title()).toBe('Charlie');
		expect(counter()).toBe('Auto Run 3 of 3');
		expect(next().disabled).toBe(true);
		fireEvent.click(next());
		expect(title()).toBe('Charlie');

		fireEvent.click(prev());
		fireEvent.click(prev());
		expect(title()).toBe('Alpha');
		expect(counter()).toBe('Auto Run 1 of 3');
		expect(prev().disabled).toBe(true);
	});

	it('steps on Left and Right from wherever focus sits in the modal, once per key', async () => {
		await finish('run-a', 'run-b', 'run-c');
		await openOn('run-a');
		renderModal();

		fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowRight' });
		expect(title()).toBe('Bravo');
		// On the pager itself, which also listens for the arrows: still one step.
		fireEvent.keyDown(next(), { key: 'ArrowRight' });
		expect(title()).toBe('Charlie');
		fireEvent.keyDown(prev(), { key: 'ArrowLeft' });
		expect(title()).toBe('Bravo');
	});

	it('a run finishing while open grows the counter and leaves the sheet on screen', async () => {
		await finish('run-a', 'run-b');
		await openOn('run-b');
		renderModal();
		expect(counter()).toBe('Auto Run 2 of 2');

		await finish('run-d');
		expect(title()).toBe('Bravo');
		expect(counter()).toBe('Auto Run 2 of 3');
		expect(next().disabled).toBe(false);

		// The same completion reported twice adds nothing.
		await finish('run-d');
		expect(counter()).toBe('Auto Run 2 of 3');
	});
});

describe('dismissing', () => {
	it('Dismiss shows the next run, and the last Dismiss closes the modal', async () => {
		await finish('run-a', 'run-b');
		await openOn('run-a');
		renderModal();

		fireEvent.click(screen.getByTestId('auto-run-programme-dismiss'));
		expect(title()).toBe('Bravo');
		// One run left: no stepper, no Dismiss all, Dismiss still there.
		expect(screen.queryByTestId('auto-run-programme-pager')).toBeNull();
		expect(screen.queryByTestId('auto-run-programme-dismiss-all')).toBeNull();

		fireEvent.click(screen.getByTestId('auto-run-programme-dismiss'));
		expect(queuedIds()).toEqual([]);
		expect(useModalStore.getState().isOpen('autoRunProgramme')).toBe(false);
	});

	it('Dismiss all empties the queue and closes', async () => {
		await finish('run-a', 'run-b', 'run-c');
		await openOn('run-b');
		renderModal();

		fireEvent.click(screen.getByTestId('auto-run-programme-dismiss-all'));
		expect(queuedIds()).toEqual([]);
		expect(useModalStore.getState().isOpen('autoRunProgramme')).toBe(false);
	});

	it('Escape closes the modal and keeps every queued run', async () => {
		await finish('run-a', 'run-b');
		await openOn('run-b');
		renderModal();

		fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
		expect(useModalStore.getState().isOpen('autoRunProgramme')).toBe(false);
		expect(queuedIds()).toEqual(['run-a', 'run-b']);
	});

	it('Finish the last task takes its run out of the queue and closes', async () => {
		await finish('run-c', 'run-d');
		await openOn('run-c');
		renderModal();

		fireEvent.click(screen.getByRole('button', { name: 'Finish the last task' }));
		await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(useModalStore.getState().isOpen('autoRunProgramme')).toBe(false));
		expect(queuedIds()).toEqual(['run-d']);
	});
});

describe('a lone run opened from History', () => {
	it('looks as it always did: no counter and no Dismiss', async () => {
		const row = entry('run-a', 'agent-1', 100, 'Alpha');
		await act(async () => {
			await openAutoRunProgrammeForEntry(row);
		});
		renderModal();

		expect(title()).toBe('Alpha');
		expect(screen.queryByTestId('auto-run-programme-queue')).toBeNull();
	});

	it('sits in the queue beside the runs still waiting, and leaves it on close', async () => {
		await finish('run-d');
		await act(async () => {
			await openAutoRunProgrammeForEntry(entry('run-a', 'agent-1', 100, 'Alpha'));
		});
		renderModal();

		expect(counter()).toBe('Auto Run 1 of 2');
		fireEvent.click(screen.getByTestId('auto-run-programme-close'));
		expect(queuedIds()).toEqual(['run-d']);
	});
});
