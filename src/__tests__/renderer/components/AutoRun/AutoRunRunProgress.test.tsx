import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { createMockTheme } from '../../../helpers/mockTheme';
import {
	AutoFollowToggle,
	AutoRunDocumentProgress,
	AutoRunOverallProgress,
} from '../../../../renderer/components/AutoRun/AutoRunRunProgress';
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

/** The overall bar is the only `h-1.5` track; its fill carries the percent. */
const overallFill = (container: HTMLElement) =>
	container.querySelector('.h-1\\.5 > div') as HTMLElement;

describe('AutoRunOverallProgress', () => {
	it('draws the progress strip and an overall bar at the run percent', () => {
		const { container } = render(
			<AutoRunOverallProgress
				theme={theme}
				batchState={runState()}
				elapsedMs={60_000}
				errorPaused={false}
			/>
		);

		expect(screen.getByText('Progress')).toBeInTheDocument();
		expect(overallFill(container).style.width).toBe('30%');
		expect(overallFill(container).style.backgroundColor).toBeTruthy();
	});
	it('paints the overall bar with the error color while error-paused', () => {
		const { container } = render(
			<AutoRunOverallProgress
				theme={{ ...theme, colors: { ...theme.colors, error: '#ff0000', warning: '#00ff00' } }}
				batchState={runState()}
				elapsedMs={60_000}
				errorPaused={true}
			/>
		);
		expect(overallFill(container).style.backgroundColor).toBe('rgb(255, 0, 0)');
	});

	it('paints the overall bar with the warning color while running', () => {
		const { container } = render(
			<AutoRunOverallProgress
				theme={{ ...theme, colors: { ...theme.colors, error: '#ff0000', warning: '#00ff00' } }}
				batchState={runState()}
				elapsedMs={60_000}
				errorPaused={false}
			/>
		);
		expect(overallFill(container).style.backgroundColor).toBe('rgb(0, 255, 0)');
	});

	it('paints the overall bar with the error color while stopping', () => {
		const { container } = render(
			<AutoRunOverallProgress
				theme={{ ...theme, colors: { ...theme.colors, error: '#ff0000', warning: '#00ff00' } }}
				batchState={runState({ isStopping: true })}
				elapsedMs={60_000}
				errorPaused={false}
			/>
		);
		expect(overallFill(container).style.backgroundColor).toBe('rgb(255, 0, 0)');
	});
});

describe('AutoRunDocumentProgress', () => {
	it('renders nothing when the run has no documents', () => {
		const { container } = render(
			<AutoRunDocumentProgress theme={theme} batchState={runState({ documents: [] })} />
		);
		expect(container).toBeEmptyDOMElement();
	});

	it('shows the single document name with a .md suffix and no bar', () => {
		const { container } = render(
			<AutoRunDocumentProgress
				theme={theme}
				batchState={runState({ documents: ['readme'], currentDocumentIndex: 0 })}
			/>
		);
		expect(screen.getByText('readme.md')).toBeInTheDocument();
		expect(container.querySelector('.h-1')).toBeNull();
	});

	it('shows "Document i/n: name" with the current document own bar', () => {
		const { container } = render(<AutoRunDocumentProgress theme={theme} batchState={runState()} />);
		expect(screen.getByText(/Document 2\/3: plan\/02-build/)).toBeInTheDocument();
		const bar = container.querySelector('.h-1 > div') as HTMLElement;
		expect(bar.style.width).toBe('25%');
	});

	it('draws an empty document bar when the document has no tasks', () => {
		const { container } = render(
			<AutoRunDocumentProgress
				theme={theme}
				batchState={runState({ currentDocTasksTotal: 0, currentDocTasksCompleted: 0 })}
			/>
		);
		expect((container.querySelector('.h-1 > div') as HTMLElement).style.width).toBe('0%');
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

	it('applies the caller className to the label', () => {
		render(
			<AutoFollowToggle theme={theme} checked={true} onChange={vi.fn()} className="mr-auto" />
		);
		expect(screen.getByLabelText('Follow active task').closest('label')).toHaveClass('mr-auto');
	});
});
