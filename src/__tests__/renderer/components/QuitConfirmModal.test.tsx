/**
 * Tests for QuitConfirmModal component
 *
 * Tests the core behavior of the quit confirmation dialog:
 * - Rendering with busy agent count and names
 * - Auto Run detection and message text variation
 * - Button click handlers (Quit Anyway, Cancel)
 * - Focus management (Cancel button focused by default)
 * - Layer stack integration
 * - Accessibility
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { QuitConfirmModal } from '../../../renderer/components/QuitConfirmModal';
import { AgentErrorModal } from '../../../renderer/components/AgentErrorModal';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { Session } from '../../../renderer/types';
import { DEFAULT_BATCH_STATE } from '../../../renderer/hooks/batch/batchReducer';
import {
	resetAutoRunRestartTrackingForTests,
	trackAutoRunLaunch,
} from '../../../renderer/services/autoRunRestartResume';
import { mockTheme as testTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

describe('QuitConfirmModal', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('rendering', () => {
		it('is drawn above an agent error, as it is above it in the layer stack', () => {
			renderWithLayerStack(
				<>
					<QuitConfirmModal
						theme={testTheme}
						busyAgentCount={1}
						busyAgentNames={['Agent A']}
						onConfirmQuit={vi.fn()}
						onCancel={vi.fn()}
					/>
					<AgentErrorModal
						theme={testTheme}
						error={{
							type: 'agent_crashed',
							message: 'Agent exited',
							recoverable: true,
							agentId: 'claude-code',
							timestamp: 0,
						}}
						recoveryActions={[]}
						onDismiss={vi.fn()}
					/>
				</>
			);

			const [quit, agentError] = screen
				.getAllByRole('dialog')
				.map((dialog) => Number(dialog.style.zIndex));
			expect(quit).toBeGreaterThan(agentError);
		});

		it('renders with busy agent count and names', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={2}
					busyAgentNames={['Agent A', 'Agent B']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText(/2 agents are currently thinking/)).toBeInTheDocument();
			expect(screen.getByText('Agent A')).toBeInTheDocument();
			expect(screen.getByText('Agent B')).toBeInTheDocument();
		});

		it('renders singular text for one busy agent', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText(/1 agent is currently thinking/)).toBeInTheDocument();
		});

		it('renders Quit Anyway and Cancel buttons', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByRole('button', { name: 'Quit Anyway' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
		});

		it('shows +N more when more than 3 agents', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={5}
					busyAgentNames={['A', 'B', 'C', 'D', 'E']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText('+2 more')).toBeInTheDocument();
		});
	});

	describe('Auto Run detection', () => {
		it('shows "active" instead of "thinking" when Auto Run sessions are present', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['My Session (Auto Run)']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText(/currently active/)).toBeInTheDocument();
			expect(screen.queryByText(/currently thinking/)).not.toBeInTheDocument();
		});

		it('shows "thinking" when no Auto Run sessions are present', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={2}
					busyAgentNames={['Agent A', 'Agent B']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText(/currently thinking/)).toBeInTheDocument();
			expect(screen.queryByText(/currently active/)).not.toBeInTheDocument();
		});

		it('shows "active" when mix of busy agents and Auto Run sessions', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={2}
					busyAgentNames={['Agent A', 'My Session (Auto Run)']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText(/currently active/)).toBeInTheDocument();
		});
	});

	describe('Auto Run resume option', () => {
		const startResumableRun = () => {
			trackAutoRunLaunch('agent-a', { documents: [], prompt: '', loopEnabled: false }, '/f');
			useBatchStore.setState({
				batchRunStates: { 'agent-a': { ...DEFAULT_BATCH_STATE, isRunning: true } },
			});
		};

		const renderModal = (onConfirmQuit = vi.fn(), onQuitWhenIdle = vi.fn()) =>
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['My Session (Auto Run)']}
					onConfirmQuit={onConfirmQuit}
					onQuitWhenIdle={onQuitWhenIdle}
					onCancel={vi.fn()}
				/>
			);

		afterEach(() => {
			resetAutoRunRestartTrackingForTests();
			useBatchStore.setState({ batchRunStates: {} });
		});

		it('is checked by default and quits with resume on', () => {
			startResumableRun();
			const onConfirmQuit = vi.fn();
			renderModal(onConfirmQuit);

			const option = screen.getByTestId('quit-autorun-resume-option');
			expect(option).toHaveTextContent('Resume Auto Run on next launch');
			expect(option.querySelector('input')).toBeChecked();

			fireEvent.click(screen.getByRole('button', { name: 'Quit Anyway' }));
			expect(onConfirmQuit).toHaveBeenCalledWith({ resumeAutoRuns: true });
		});

		it('unchecked, quits as an emergency stop that resumes nothing', () => {
			startResumableRun();
			const onConfirmQuit = vi.fn();
			renderModal(onConfirmQuit);

			const option = screen.getByTestId('quit-autorun-resume-option');
			fireEvent.click(option.querySelector('input')!);
			expect(option).toHaveTextContent('The Auto Run stops now and does not come back');

			fireEvent.click(screen.getByRole('button', { name: 'Quit Anyway' }));
			expect(onConfirmQuit).toHaveBeenCalledWith({ resumeAutoRuns: false });
		});

		it('under Quit when idle, checked quits without waiting for the runs', () => {
			startResumableRun();
			const onConfirmQuit = vi.fn();
			const onQuitWhenIdle = vi.fn();
			renderModal(onConfirmQuit, onQuitWhenIdle);
			fireEvent.click(screen.getByRole('checkbox', { name: /Quit when idle/ }));

			const option = screen.getByTestId('quit-autorun-resume-option');
			expect(option.querySelector('input')).toBeChecked();
			expect(option).toHaveTextContent(
				'Quits once the other work finishes, without waiting for the Auto Run'
			);

			fireEvent.click(screen.getByRole('button', { name: 'Quit When Idle' }));
			expect(onQuitWhenIdle).toHaveBeenCalledWith({ resumeAutoRuns: true });
			expect(onConfirmQuit).not.toHaveBeenCalled();
		});

		it('under Quit when idle, unchecked waits for the runs to finish', () => {
			startResumableRun();
			const onQuitWhenIdle = vi.fn();
			renderModal(vi.fn(), onQuitWhenIdle);
			fireEvent.click(screen.getByRole('checkbox', { name: /Quit when idle/ }));

			const option = screen.getByTestId('quit-autorun-resume-option');
			fireEvent.click(option.querySelector('input')!);
			expect(option).toHaveTextContent('Waits for the Auto Run to finish before quitting');

			fireEvent.click(screen.getByRole('button', { name: 'Quit When Idle' }));
			expect(onQuitWhenIdle).toHaveBeenCalledWith({ resumeAutoRuns: false });
		});

		it('shows no option when the only Auto Run is paused on an error, and still saves it', () => {
			startResumableRun();
			useBatchStore.setState({
				batchRunStates: {
					'agent-a': { ...DEFAULT_BATCH_STATE, isRunning: true, errorPaused: true },
				},
			});
			const onConfirmQuit = vi.fn();
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={0}
					busyAgentNames={[]}
					activeCueRunCount={2}
					onConfirmQuit={onConfirmQuit}
					onCancel={vi.fn()}
				/>
			);
			expect(screen.queryByTestId('quit-autorun-resume-option')).not.toBeInTheDocument();

			fireEvent.click(screen.getByRole('button', { name: 'Quit Anyway' }));
			expect(onConfirmQuit).toHaveBeenCalledWith({ resumeAutoRuns: true });
		});

		it('shows no option when no Auto Run can resume', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);
			expect(screen.queryByTestId('quit-autorun-resume-option')).not.toBeInTheDocument();
		});
	});

	describe('button handlers', () => {
		it('calls onConfirmQuit when Quit Anyway is clicked', () => {
			const onConfirmQuit = vi.fn();
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={onConfirmQuit}
					onCancel={vi.fn()}
				/>
			);

			fireEvent.click(screen.getByRole('button', { name: 'Quit Anyway' }));
			expect(onConfirmQuit).toHaveBeenCalledTimes(1);
		});

		it('calls onCancel when Cancel is clicked', () => {
			const onCancel = vi.fn();
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onCancel={onCancel}
				/>
			);

			fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
			expect(onCancel).toHaveBeenCalledTimes(1);
		});
	});

	describe('focus management', () => {
		it('focuses Cancel button on mount (safe default)', async () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			await waitFor(() => {
				expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
			});
		});
	});

	describe('accessibility', () => {
		it('has correct ARIA attributes', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			const dialog = screen.getByRole('dialog');
			expect(dialog).toHaveAttribute('aria-modal', 'true');
			expect(dialog).toHaveAttribute('aria-labelledby', 'quit-confirm-title');
			expect(dialog).toHaveAttribute('aria-describedby', 'quit-confirm-description');
		});

		it('has heading with title', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText('Quit Maestro?')).toBeInTheDocument();
		});
	});

	describe('terminal tasks', () => {
		it('shows terminal tasks section when activeTerminalTasks provided', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={0}
					busyAgentNames={[]}
					activeTerminalTasks={['rc: npm', 'rc: node']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText('Running Terminal Tasks')).toBeInTheDocument();
			expect(screen.getByText('rc: npm')).toBeInTheDocument();
			expect(screen.getByText('rc: node')).toBeInTheDocument();
		});

		it('hides agents section when no busy agents but terminal tasks exist', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={0}
					busyAgentNames={[]}
					activeTerminalTasks={['rc: npm']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.queryByText('Active Agents')).not.toBeInTheDocument();
			expect(screen.getByText('Running Terminal Tasks')).toBeInTheDocument();
			expect(screen.getByText(/1 terminal task is running/)).toBeInTheDocument();
		});

		it('shows both agents and terminal tasks sections when both are active', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					activeTerminalTasks={['rc: npm']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText('Active Agents')).toBeInTheDocument();
			expect(screen.getByText('Running Terminal Tasks')).toBeInTheDocument();
			expect(screen.getByText(/interrupt active work/)).toBeInTheDocument();
		});

		it('shows +N more for terminal tasks exceeding 3', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={0}
					busyAgentNames={[]}
					activeTerminalTasks={['a: cmd1', 'b: cmd2', 'c: cmd3', 'd: cmd4', 'e: cmd5']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText('+2 more')).toBeInTheDocument();
		});
	});

	describe('feedback draft', () => {
		// Drafts persist to disk and the quit handler writes the live editor out
		// before the modal ever opens, so quitting is not a loss event for them.
		// The modal must not claim otherwise.
		it('never warns that a feedback draft will be discarded', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.queryByText('Unsent Feedback')).not.toBeInTheDocument();
			expect(screen.queryByText('Draft will be discarded')).not.toBeInTheDocument();
			expect(screen.queryByText(/discard your (feedback )?draft/)).not.toBeInTheDocument();
			expect(screen.queryByText(/unsent feedback/i)).not.toBeInTheDocument();
		});
	});

	describe('Maestro Cue and group chats', () => {
		it('shows Cue runs in the background operations section', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={0}
					busyAgentNames={[]}
					activeCueRunCount={2}
					onConfirmQuit={vi.fn()}
					onQuitWhenIdle={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText('Background Operations')).toBeInTheDocument();
			expect(screen.getByText('Maestro Cue: 2')).toBeInTheDocument();
			expect(screen.getByText(/2 Maestro Cue operations are running/)).toBeInTheDocument();
		});

		it('shows active group chats in the background operations section', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={0}
					busyAgentNames={[]}
					activeGroupChatCount={1}
					onConfirmQuit={vi.fn()}
					onQuitWhenIdle={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByText('Background Operations')).toBeInTheDocument();
			expect(screen.getByText('Group Chat: 1')).toBeInTheDocument();
			expect(screen.getByText(/1 group chat is active/)).toBeInTheDocument();
		});
	});

	describe('quit when idle', () => {
		it('offers the quit-when-idle checkbox when operations are running', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onQuitWhenIdle={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByRole('checkbox', { name: /Quit when idle/ })).toBeInTheDocument();
			expect(
				screen.getByRole('checkbox', { name: /Quit after active agents/ })
			).toBeInTheDocument();
		});

		it('hides the checkbox when nothing is actually running', () => {
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={0}
					busyAgentNames={[]}
					onConfirmQuit={vi.fn()}
					onQuitWhenIdle={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.queryByText('Quit when idle')).not.toBeInTheDocument();
			expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
		});

		it('swaps the primary button to "Quit When Idle" and calls onQuitWhenIdle when checked', () => {
			const onConfirmQuit = vi.fn();
			const onQuitWhenIdle = vi.fn();
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={onConfirmQuit}
					onQuitWhenIdle={onQuitWhenIdle}
					onCancel={vi.fn()}
				/>
			);

			// Default: primary button quits immediately.
			expect(screen.getByRole('button', { name: 'Quit Anyway' })).toBeInTheDocument();

			fireEvent.click(screen.getByRole('checkbox', { name: /Quit when idle/ }));

			const primary = screen.getByRole('button', { name: 'Quit When Idle' });
			expect(primary).toBeInTheDocument();

			fireEvent.click(primary);
			// No Auto Run can resume, so there is nothing to carry across the quit.
			expect(onQuitWhenIdle).toHaveBeenCalledWith({ resumeAutoRuns: false });
			expect(onConfirmQuit).not.toHaveBeenCalled();
		});

		it('holds the queue when quitting after the active agents, and clears Quit when idle', () => {
			const onQuitWhenIdle = vi.fn();
			useSessionStore.setState({
				sessions: [
					{ id: 's1', executionQueue: [{ id: 'q1' }, { id: 'q2', paused: true }, { id: 'q3' }] },
				] as unknown as Session[],
			});
			renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onQuitWhenIdle={onQuitWhenIdle}
					onCancel={vi.fn()}
				/>
			);
			// A message the user paused would not run anyway, so it is not counted.
			expect(screen.getByText(/Holds 2 queued messages/)).toBeInTheDocument();

			const idle = screen.getByRole('checkbox', { name: /Quit when idle/ });
			fireEvent.click(idle);
			fireEvent.click(screen.getByRole('checkbox', { name: /Quit after active agents/ }));
			expect(idle).not.toBeChecked();

			fireEvent.click(screen.getByRole('button', { name: 'Quit After Agents Finish' }));
			expect(onQuitWhenIdle).toHaveBeenCalledWith({ resumeAutoRuns: false, holdQueue: true });
			useSessionStore.setState({ sessions: [] });
		});
	});

	describe('layer stack integration', () => {
		it('registers and unregisters without errors', () => {
			const { unmount } = renderWithLayerStack(
				<QuitConfirmModal
					theme={testTheme}
					busyAgentCount={1}
					busyAgentNames={['Agent A']}
					onConfirmQuit={vi.fn()}
					onCancel={vi.fn()}
				/>
			);

			expect(screen.getByRole('dialog')).toBeInTheDocument();
			expect(() => unmount()).not.toThrow();
		});
	});
});
