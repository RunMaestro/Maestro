import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { WorkingStatePanel } from '../../../renderer/components/TerminalOutput/components/WorkingStatePanel';
import type { ActiveTurnWorkingState } from '../../../renderer/components/TerminalOutput/utils/workingState';
import type { Theme } from '../../../renderer/types';

const mockTheme = {
	id: 'test-dark',
	name: 'Test Dark',
	mode: 'dark',
	colors: {
		bgMain: '#0b0b0f',
		bgSidebar: '#121218',
		bgActivity: '#1a1a22',
		textMain: '#f4f4f6',
		textDim: '#9a9aa6',
		accent: '#8b5cf6',
		accentDim: '#6d28d9',
		accentText: '#c4b5fd',
		accentForeground: '#ffffff',
		border: '#2a2a35',
		success: '#22c55e',
		warning: '#f59e0b',
		error: '#ef4444',
	},
} as Theme;

describe('WorkingStatePanel', () => {
	it('renders the shared AgentTaskItems checklist card and focus line without a duplicate timer by default', () => {
		const workingState: ActiveTurnWorkingState = {
			taskList: {
				tasks: [
					{ content: 'Inspect timeline and replay zones', status: 'in_progress' },
					{ content: 'Persist WITS zones in backend', status: 'pending' },
					{ content: 'Render WITS zones on timelines and replays', status: 'pending' },
				],
				completed: 0,
				inProgress: { content: 'Inspect timeline and replay zones', status: 'in_progress' },
			},
			focusLabel: 'Inspecting timeline and replay zone rendering',
			startTime: Date.now() - 105_000,
		};

		render(<WorkingStatePanel workingState={workingState} theme={mockTheme} />);

		expect(screen.getByTestId('working-state-steps-card')).toBeInTheDocument();
		expect(screen.getByText('Inspect timeline and replay zones')).toBeInTheDocument();
		expect(screen.getByText('Persist WITS zones in backend')).toBeInTheDocument();
		expect(screen.getByText('In progress:')).toBeInTheDocument();
		expect(screen.getAllByText('Pending:')).toHaveLength(2);
		expect(screen.getByTestId('working-state-focus-label')).toHaveTextContent(
			'Inspecting timeline and replay zone rendering'
		);
		// Default layout leaves elapsed timing to ThinkingStatusPill above the composer.
		expect(screen.queryByTestId('working-state-elapsed')).not.toBeInTheDocument();
	});

	it('renders the shared ElapsedTimeDisplay outside aria-live when showElapsed is true (Studio mode)', () => {
		const workingState: ActiveTurnWorkingState = {
			taskList: null,
			focusLabel: 'Running unit tests',
			startTime: Date.now() - 105_000,
		};

		render(<WorkingStatePanel workingState={workingState} theme={mockTheme} showElapsed />);

		const elapsed = screen.getByTestId('working-state-elapsed');
		expect(elapsed).toBeInTheDocument();
		expect(elapsed.closest('[aria-live]')).toBeNull();
		expect(screen.getByTestId('working-state-focus-label')).toHaveAttribute('aria-live', 'polite');
	});

	it('hides the inline checklist card when showChecklist is false (docked task bar active)', () => {
		const workingState: ActiveTurnWorkingState = {
			taskList: {
				tasks: [{ content: 'Run tests', status: 'in_progress' }],
				completed: 0,
				inProgress: { content: 'Run tests', status: 'in_progress' },
			},
			focusLabel: 'Running tests',
			startTime: Date.now() - 4000,
		};

		render(
			<WorkingStatePanel workingState={workingState} theme={mockTheme} showChecklist={false} />
		);

		expect(screen.queryByTestId('working-state-steps-card')).not.toBeInTheDocument();
		expect(screen.getByTestId('working-state-focus-label')).toHaveTextContent('Running tests');
	});
});
