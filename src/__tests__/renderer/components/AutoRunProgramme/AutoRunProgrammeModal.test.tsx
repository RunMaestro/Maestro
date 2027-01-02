/**
 * The programme modal as a stepper over the review queue, one agent at a time.
 *
 * Pinned: with several finished runs of one agent the strip reads "Auto Run i
 * of N" and the arrows (buttons and Left / Right) step through them, stopping
 * at both ends; a run of the same agent that finishes while the modal is open
 * grows the counter and leaves the sheet on screen, another agent's run does
 * not; the X and Escape close and clear that agent's runs, and there is no
 * separate Dismiss; a lone run shows no strip. The banner says how the run ended and names the agent, and the
 * Conductor is the agent's name with its provider under it. "Don't show these
 * again" keeps the sheet up, says where the setting lives, and turns back on.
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
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';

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

/** Agent 2 ran Alpha, Bravo, Charlie and Echo; agent 3 ran Delta. */
const RUNS = [
	{ entryId: 'run-a', sessionId: 'agent-2', finishedAt: 100, title: 'Alpha' },
	{ entryId: 'run-b', sessionId: 'agent-2', finishedAt: 200, title: 'Bravo' },
	{ entryId: 'run-c', sessionId: 'agent-2', finishedAt: 300, title: 'Charlie' },
	{ entryId: 'run-d', sessionId: 'agent-3', finishedAt: 400, title: 'Delta' },
	{ entryId: 'run-e', sessionId: 'agent-2', finishedAt: 500, title: 'Echo' },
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
			createMockSession({
				id,
				name: id === 'agent-2' ? 'Ped-Proxmox' : id,
				autoRunFolderPath: '/repo/docs',
			})
		),
		activeSessionId: 'agent-1',
	});
	registerAutoRunLauncher(launch);
	useSettingsStore.setState({ autoRunProgrammeAutoOpen: true });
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

	it('a run of the same agent finishing while open grows the counter and leaves the sheet on screen', async () => {
		await finish('run-a', 'run-b');
		await openOn('run-b');
		renderModal();
		expect(counter()).toBe('Auto Run 2 of 2');

		await finish('run-e');
		expect(title()).toBe('Bravo');
		expect(counter()).toBe('Auto Run 2 of 3');
		expect(next().disabled).toBe(false);

		// The same completion reported twice adds nothing.
		await finish('run-e');
		expect(counter()).toBe('Auto Run 2 of 3');
	});

	it("another agent's run waits instead of joining the review on screen", async () => {
		await finish('run-a', 'run-b');
		await openOn('run-b');
		renderModal();

		await finish('run-d');
		expect(title()).toBe('Bravo');
		expect(counter()).toBe('Auto Run 2 of 2');
		expect(next().disabled).toBe(true);
		expect(useAutoRunReviewStore.getState().pendingAutoOpen).toEqual({ 'agent-3': 'run-d' });
	});
});

describe('closing', () => {
	it.each([
		['the X', () => fireEvent.click(screen.getByTestId('auto-run-programme-close'))],
		['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })],
	])("%s clears the agent on screen, keeps the other agents' runs", async (_name, close) => {
		await finish('run-a', 'run-b', 'run-c', 'run-d');
		await openOn('run-b');
		renderModal();

		close();
		expect(queuedIds()).toEqual(['run-d']);
		expect(useModalStore.getState().isOpen('autoRunProgramme')).toBe(false);
	});

	it('offers one way out: no Dismiss beside the X, for one run or several', async () => {
		await finish('run-a', 'run-b');
		await openOn('run-a');
		renderModal();

		expect(screen.queryByRole('button', { name: /dismiss/i })).toBeNull();
		expect(screen.getAllByRole('button', { name: /close/i })).toHaveLength(1);
	});

	it('Finish closes at launch, and the end of its run closes no later review', async () => {
		let endRun = () => {};
		launch.mockImplementationOnce(() => new Promise<void>((resolve) => (endRun = resolve)));
		await finish('run-c');
		await openOn('run-c');
		renderModal();

		fireEvent.click(screen.getByRole('button', { name: 'Finish the last task' }));
		expect(useModalStore.getState().isOpen('autoRunProgramme')).toBe(false);
		expect(queuedIds()).toEqual([]);

		// The new run's own review, and another agent's, wait when it ends.
		await finish('run-e', 'run-d');
		await openOn('run-d');
		await act(async () => endRun());
		expect(useModalStore.getState().isOpen('autoRunProgramme')).toBe(true);
		expect(queuedIds()).toEqual(['run-d', 'run-e']);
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
	it('shows no counter', async () => {
		const row = entry('run-a', 'agent-1', 100, 'Alpha');
		await act(async () => {
			await openAutoRunProgrammeForEntry(row);
		});
		renderModal();

		expect(title()).toBe('Alpha');
		expect(screen.queryByTestId('auto-run-programme-queue')).toBeNull();
	});

	it("sits in the queue beside its agent's waiting runs, and closing clears them all", async () => {
		await finish('run-d');
		await act(async () => {
			await openAutoRunProgrammeForEntry(entry('run-old', 'agent-3', 50, 'Oldie'));
		});
		renderModal();

		expect(counter()).toBe('Auto Run 1 of 2');
		fireEvent.click(screen.getByTestId('auto-run-programme-close'));
		expect(queuedIds()).toEqual([]);
	});
});

describe('the banner and the Conductor', () => {
	async function show(row: HistoryEntry) {
		await act(async () => {
			await openAutoRunProgrammeForEntry(row);
		});
		renderModal();
		return screen.getByTestId('auto-run-programme-banner');
	}

	it('says the run is complete and names the agent, not the provider', async () => {
		const banner = await show(entry('run-a', 'agent-2', 100, 'Alpha'));
		expect(banner.dataset.outcome).toBe('complete');
		expect(banner.textContent).toContain('Auto Run complete');
		expect(banner.textContent).toContain('on Ped-Proxmox');

		const conductor = screen.getByText('Conductor').parentElement!;
		expect(conductor.textContent).toContain('Ped-Proxmox');
		expect(conductor.textContent).toContain('Claude Code');
	});

	it('says how many tasks a stopped run left', async () => {
		const banner = await show(entry('run-c', 'agent-2', 300, 'Charlie'));
		expect(banner.dataset.outcome).toBe('incomplete');
		expect(banner.textContent).toContain('Auto Run stopped - 1 task left');
	});

	it('marks a run an error or a Stop ended as aborted', async () => {
		const banner = await show({ ...entry('run-c', 'agent-2', 300, 'Charlie'), success: false });
		expect(banner.dataset.outcome).toBe('failed');
		expect(banner.textContent).toContain('Auto Run aborted - 1 task left');
	});

	it("saves Don't show these again, says where to undo it, and turns back on in place", async () => {
		renderModal();
		await openOn('run-a');
		const toggle = () => screen.getByTestId('auto-run-programme-auto-open-toggle');

		expect(toggle().textContent).toBe("Don't show these again");
		fireEvent.click(toggle());
		expect(window.maestro.settings.set).toHaveBeenCalledWith('autoRunProgrammeAutoOpen', false);
		expect(title()).toContain('Alpha');
		expect(screen.getByTestId('auto-run-programme-auto-open').textContent).toContain(
			'Settings > Automation'
		);

		fireEvent.click(toggle());
		expect(window.maestro.settings.set).toHaveBeenLastCalledWith('autoRunProgrammeAutoOpen', true);
	});
});
