import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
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
	it('renders the live steps card, shimmering focus phrase, elapsed time, and expandable activity drawer', () => {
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
			activityLogs: [
				{
					id: 'tool-1',
					timestamp: Date.now(),
					source: 'tool',
					text: 'read_file',
					metadata: {
						toolState: {
							status: 'completed',
							input: { Path: '/repo/src/Timeline.tsx', toolSummary: 'Read Timeline.tsx' },
						},
					},
				},
			],
			foldedLogIds: new Set(['tool-1']),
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
		expect(screen.getByTestId('working-state-elapsed')).toHaveTextContent(/1m 4[56]s/);

		// Activity drawer starts collapsed
		expect(screen.queryByTestId('working-state-activity-drawer')).not.toBeInTheDocument();

		// Clicking status toggle expands underlying tool calls
		fireEvent.click(screen.getByTestId('working-state-status-toggle'));
		expect(screen.getByTestId('working-state-activity-drawer')).toBeInTheDocument();
		expect(screen.getByText('read_file')).toBeInTheDocument();
		expect(screen.getByText(/Read Timeline\.tsx/)).toBeInTheDocument();
	});

	it('renders cleanly without a steps card when no checklist has been emitted yet', () => {
		const workingState: ActiveTurnWorkingState = {
			taskList: null,
			focusLabel: 'Thinking',
			activityLogs: [],
			foldedLogIds: new Set(),
			startTime: Date.now() - 4000,
		};

		render(<WorkingStatePanel workingState={workingState} theme={mockTheme} />);

		expect(screen.queryByTestId('working-state-steps-card')).not.toBeInTheDocument();
		expect(screen.getByTestId('working-state-focus-label')).toHaveTextContent('Thinking');
	});

	it('hides the expandable tool drawer when showToolCalls is false', () => {
		const workingState: ActiveTurnWorkingState = {
			taskList: null,
			focusLabel: 'Reading App.tsx',
			activityLogs: [
				{
					id: 'tool-hidden',
					timestamp: Date.now(),
					source: 'tool',
					text: 'read_file',
					metadata: { toolState: { status: 'completed', input: { Path: '/repo/App.tsx' } } },
				},
			],
			foldedLogIds: new Set(['tool-hidden']),
			startTime: Date.now() - 5000,
		};

		render(
			<WorkingStatePanel workingState={workingState} theme={mockTheme} showToolCalls={false} />
		);

		expect(screen.getByTestId('working-state-status-line')).toBeInTheDocument();
		expect(screen.queryByTestId('working-state-status-toggle')).not.toBeInTheDocument();
		expect(screen.queryByTestId('working-state-activity-drawer')).not.toBeInTheDocument();
	});
});
