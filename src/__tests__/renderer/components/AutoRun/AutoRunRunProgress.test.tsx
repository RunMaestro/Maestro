import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { createMockTheme } from '../../../helpers/mockTheme';
import {
	AutoFollowToggle,
	AutoRunDocumentProgress,
	AutoRunOverallProgress,
} from '../../../../renderer/components/AutoRun/AutoRunRunProgress';
import { useBatchStore } from '../../../../renderer/stores/batchStore';
import type { BatchRunState } from '../../../../renderer/types';

const theme = createMockTheme() as any;

const runState = (overrides: Partial<BatchRunState> = {}): BatchRunState =>
	({
		isRunning: true,
		isStopping: false,
		documents: ['plan/01-setup', 'plan/02-build', 'plan/03-ship'],
		currentDocumentIndex: 1,
		currentDocTasksTotal: 4,
		currentDocTasksCompleted: 1,
		totalTasksAcrossAllDocs: 10,
		completedTasksAcrossAllDocs: 3,
		totalTasks: 10,
		completedTasks: 3,
		startTime: Date.now() - 60_000,
		...overrides,
	}) as BatchRunState;

/** The fill of each segment of the run's bar, in document order. */
const segmentFills = () =>
	Array.from(screen.getByTestId('autorun-progress-bar').children).map(
		(segment) => segment.firstElementChild as HTMLElement
	);

beforeEach(() => useBatchStore.setState({ documentTaskCounts: new Map() }));

describe('AutoRunOverallProgress', () => {
	it('draws the progress strip and one bar segment per document', () => {
		render(
			<AutoRunOverallProgress
				theme={theme}
				batchState={runState()}
				errorPaused={false}
				layout="card"
			/>
		);

		expect(screen.getByText('Progress')).toBeInTheDocument();
		expect(segmentFills().map((fill) => fill.style.width)).toEqual(['100%', '25%', '0%']);
	});

	it.each([
		['a goal run', { goalMode: true, goalProgress: 30 }],
		['a single document', { documents: ['readme'], currentDocumentIndex: 0 }],
		['too many documents', { documents: Array.from({ length: 16 }, (_, i) => `doc-${i}`) }],
	])('draws one plain bar at the run percent for %s', (_label, overrides) => {
		render(
			<AutoRunOverallProgress
				theme={theme}
				batchState={runState(overrides)}
				errorPaused={false}
				layout="row"
			/>
		);
		expect(segmentFills().map((fill) => fill.style.width)).toEqual(['30%']);
	});

	it('paints the overall bar with the error color while error-paused', () => {
		render(
			<AutoRunOverallProgress
				theme={{ ...theme, colors: { ...theme.colors, error: '#ff0000', warning: '#00ff00' } }}
				batchState={runState()}
				errorPaused={true}
				layout="card"
			/>
		);
		expect(segmentFills()[0].style.backgroundColor).toBe('rgb(255, 0, 0)');
	});

	it('paints the overall bar with the warning color while running', () => {
		render(
			<AutoRunOverallProgress
				theme={{ ...theme, colors: { ...theme.colors, error: '#ff0000', warning: '#00ff00' } }}
				batchState={runState()}
				errorPaused={false}
				layout="card"
			/>
		);
		expect(segmentFills()[0].style.backgroundColor).toBe('rgb(0, 255, 0)');
	});

	it('paints the overall bar with the error color while stopping', () => {
		render(
			<AutoRunOverallProgress
				theme={{ ...theme, colors: { ...theme.colors, error: '#ff0000', warning: '#00ff00' } }}
				batchState={runState({ isStopping: true })}
				errorPaused={false}
				layout="card"
			/>
		);
		expect(segmentFills()[0].style.backgroundColor).toBe('rgb(255, 0, 0)');
	});
});

describe('AutoRunDocumentProgress', () => {
	it('renders nothing when the run has no documents', () => {
		const { container } = render(
			<AutoRunDocumentProgress theme={theme} batchState={runState({ documents: [] })} />
		);
		expect(container).toBeEmptyDOMElement();
	});

	it('shows the single document name with a .md suffix', () => {
		render(
			<AutoRunDocumentProgress
				theme={theme}
				batchState={runState({ documents: ['readme'], currentDocumentIndex: 0 })}
			/>
		);
		expect(screen.getByText('readme.md')).toBeInTheDocument();
	});

	it('shows "Document i/n: name" with the live task count of that document', () => {
		useBatchStore.setState({
			documentTaskCounts: new Map([['plan/02-build', { completed: 2, total: 5 }]]),
		});
		render(<AutoRunDocumentProgress theme={theme} batchState={runState()} />);
		expect(screen.getByText(/Document 2\/3: plan\/02-build/)).toBeInTheDocument();
		expect(screen.getByText('2 of 5 tasks')).toBeInTheDocument();
	});

	it('shows no count when the document has no tasks', () => {
		render(
			<AutoRunDocumentProgress
				theme={theme}
				batchState={runState({ currentDocTasksTotal: 0, currentDocTasksCompleted: 0 })}
			/>
		);
		expect(screen.queryByText(/ of \d+ task/)).toBeNull();
	});
});

describe('AutoFollowToggle', () => {
	it('reflects the checked state and reports the new value on change', () => {
		const onChange = vi.fn();
		render(<AutoFollowToggle theme={theme} checked={false} onChange={onChange} />);

		const checkbox = screen.getByLabelText('Follow active task') as HTMLInputElement;
		expect(checkbox.checked).toBe(false);
		fireEvent.click(checkbox);
		expect(onChange).toHaveBeenCalledWith(true);
	});
});
