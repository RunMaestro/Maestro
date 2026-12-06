/**
 * Tests for CueYamlEditor component
 *
 * Tests the Cue YAML editor including:
 * - Loading existing YAML content on mount
 * - YAML template shown when no file exists
 * - Real-time validation with error display
 * - AI assist chat with agent spawn and conversation resume
 * - Save/Exit functionality with dirty state
 * - Line numbers gutter
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { CueYamlEditor } from '../../../renderer/components/CueYamlEditor';
import { applyYamlSafeFix } from '../../../renderer/components/CueYamlEditor/YamlPolicyPanel';
import type { CuePolicyViolation } from '../../../shared/cue/policy-contracts';
import type { Theme } from '../../../renderer/types';

import { mockTheme } from '../../helpers/mockTheme';
// Mock the Modal component
vi.mock('../../../renderer/components/ui/Modal', () => ({
	Modal: ({
		children,
		footer,
		title,
		testId,
		onClose,
		customHeader,
	}: {
		children: React.ReactNode;
		footer?: React.ReactNode;
		title: string;
		testId?: string;
		onClose: () => void;
		customHeader?: React.ReactNode;
	}) => (
		<div data-testid={testId} role="dialog" aria-label={title}>
			{customHeader && <div data-testid="custom-header">{customHeader}</div>}
			<button data-testid={`${testId}-close`} onClick={onClose}>
				Close
			</button>
			<div data-testid="modal-content">{children}</div>
			{footer && <div data-testid="modal-footer">{footer}</div>}
		</div>
	),
	ModalFooter: ({
		onCancel,
		onConfirm,
		confirmLabel,
		cancelLabel = 'Cancel',
		confirmDisabled,
	}: {
		onCancel: () => void;
		onConfirm: () => void;
		confirmLabel: string;
		cancelLabel?: string;
		confirmDisabled?: boolean;
		theme: Theme;
	}) => (
		<>
			<button onClick={onCancel}>{cancelLabel}</button>
			<button onClick={onConfirm} disabled={confirmDisabled}>
				{confirmLabel}
			</button>
		</>
	),
	MODAL_BUTTON_BASE_CLASS: 'px-3 py-1.5 rounded text-xs',
	MODAL_BUTTON_SECONDARY_CLASS: 'border',
}));

// Mock modal priorities
vi.mock('../../../renderer/constants/modalPriorities', () => ({
	MODAL_PRIORITIES: {
		CUE_YAML_EDITOR: 463,
		CUE_PATTERN_PREVIEW: 464,
		CONFIRM: 1000,
		CUE_POLICY_RISK_REVIEW: 1006,
		CUE_POLICY_CRITICAL_CONFIRM: 1007,
	},
}));

// Mock modalStore
const mockOpenCueModalWithTab = vi.fn();
let mockCueModalOpen = false;

vi.mock('../../../renderer/stores/modalStore', () => ({
	useModalStore: vi.fn((selector: (s: any) => any) =>
		selector({
			modals: new Map([['cueModal', { open: mockCueModalOpen, data: undefined }]]),
		})
	),
	selectModalOpen: (id: string) => (state: any) => state.modals.get(id)?.open ?? false,
	getModalActions: () => ({
		openCueModalWithTab: mockOpenCueModalWithTab,
	}),
}));

// Mock sessionStore
const mockSession = {
	id: 'sess-1',
	toolType: 'claude-code',
	cwd: '/test/project',
	customPath: undefined,
	customArgs: undefined,
	customEnvVars: undefined,
	customModel: undefined,
	customContextWindow: undefined,
	sessionSshRemoteConfig: undefined,
};

vi.mock('../../../renderer/stores/sessionStore', () => ({
	useSessionStore: vi.fn((selector: (s: any) => any) => selector({ sessions: [mockSession] })),
	selectSessionById: (id: string) => (state: any) => state.sessions.find((s: any) => s.id === id),
}));

// Mock buildSpawnConfigForAgent
const mockBuildSpawnConfig = vi.fn();
// The pattern preview acknowledges a copy with the shared clipboard flash.
const mockFlashCopiedToClipboard = vi.fn();
vi.mock('../../../renderer/utils/flashCopiedToClipboard', () => ({
	flashCopiedToClipboard: (...args: unknown[]) => mockFlashCopiedToClipboard(...args),
}));

vi.mock('../../../renderer/utils/sessionHelpers', () => ({
	buildSpawnConfigForAgent: (...args: any[]) => mockBuildSpawnConfig(...args),
}));

// Mock IPC methods
const mockReadYaml = vi.fn();
const mockWriteYaml = vi.fn();
const mockValidateYaml = vi.fn();
const mockRefreshSession = vi.fn();
const mockSpawn = vi.fn();
const mockOnData = vi.fn();
const mockOnExit = vi.fn();
const mockOnSessionId = vi.fn();
const mockOnAgentError = vi.fn();

const existingWindowMaestro = (window as any).maestro;

beforeEach(() => {
	vi.clearAllMocks();
	mockCueModalOpen = false;

	(window as any).maestro = {
		...existingWindowMaestro,
		cue: {
			...existingWindowMaestro?.cue,
			readYaml: mockReadYaml,
			writeYaml: mockWriteYaml,
			validateYaml: mockValidateYaml,
			refreshSession: mockRefreshSession,
		},
		process: {
			...existingWindowMaestro?.process,
			spawn: mockSpawn,
			onData: mockOnData,
			onExit: mockOnExit,
			onSessionId: mockOnSessionId,
			onAgentError: mockOnAgentError,
		},
	};

	// Default: file doesn't exist, YAML is valid
	mockReadYaml.mockResolvedValue(null);
	mockWriteYaml.mockResolvedValue(undefined);
	mockValidateYaml.mockResolvedValue({ valid: true, errors: [] });
	mockRefreshSession.mockResolvedValue(undefined);
	mockSpawn.mockResolvedValue({ pid: 123, success: true });
	mockBuildSpawnConfig.mockResolvedValue({
		sessionId: 'sess-1-cue-assist-123',
		toolType: 'claude-code',
		cwd: '/test/project',
		command: 'claude',
		args: [],
		prompt: 'test prompt',
	});

	// Default: listeners return cleanup functions
	mockOnData.mockReturnValue(vi.fn());
	mockOnExit.mockReturnValue(vi.fn());
	mockOnSessionId.mockReturnValue(vi.fn());
	mockOnAgentError.mockReturnValue(vi.fn());
});

afterEach(() => {
	vi.restoreAllMocks();
	(window as any).maestro = existingWindowMaestro;
});

const defaultProps = {
	isOpen: true,
	onClose: vi.fn(),
	projectRoot: '/test/project',
	sessionId: 'sess-1',
	theme: mockTheme,
};

describe('CueYamlEditor', () => {
	describe('rendering', () => {
		it('should not render when isOpen is false', () => {
			render(<CueYamlEditor {...defaultProps} isOpen={false} />);
			expect(screen.queryByTestId('cue-yaml-editor')).not.toBeInTheDocument();
		});

		it('should render when isOpen is true', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('cue-yaml-editor')).toBeInTheDocument();
			});
		});

		it('should show loading state initially', () => {
			mockReadYaml.mockReturnValue(new Promise(() => {}));
			render(<CueYamlEditor {...defaultProps} />);

			expect(screen.getByText('Loading YAML...')).toBeInTheDocument();
		});

		it('should render AI assist chat section', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByText('AI Assist')).toBeInTheDocument();
			});
			expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			expect(screen.getByTestId('ai-chat-send')).toBeInTheDocument();
			expect(screen.getByTestId('ai-chat-history')).toBeInTheDocument();
		});

		it('should render YAML editor section', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByText('YAML Configuration')).toBeInTheDocument();
			});
			expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
		});

		it('should render line numbers gutter', async () => {
			mockReadYaml.mockResolvedValue('line1\nline2\nline3');

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('line-numbers')).toBeInTheDocument();
			});
			expect(screen.getByTestId('line-numbers').textContent).toContain('1');
			expect(screen.getByTestId('line-numbers').textContent).toContain('2');
			expect(screen.getByTestId('line-numbers').textContent).toContain('3');
		});
	});

	describe('YAML loading', () => {
		it('should load existing YAML from projectRoot on mount', async () => {
			const existingYaml = 'subscriptions:\n  - name: "test"\n    event: time.heartbeat';
			mockReadYaml.mockResolvedValue(existingYaml);

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('yaml-editor')).toHaveValue(existingYaml);
			});
		});

		it('should show template when no YAML file exists', async () => {
			mockReadYaml.mockResolvedValue(null);

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				const editor = screen.getByTestId('yaml-editor') as HTMLTextAreaElement;
				expect(editor.value).toContain('# .maestro/cue.yaml');
			});
		});

		it('should show template when readYaml throws', async () => {
			mockReadYaml.mockRejectedValue(new Error('File read error'));

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				const editor = screen.getByTestId('yaml-editor') as HTMLTextAreaElement;
				expect(editor.value).toContain('# .maestro/cue.yaml');
			});
		});
	});

	describe('validation', () => {
		it('should show valid indicator when YAML is valid', async () => {
			mockReadYaml.mockResolvedValue('subscriptions: []');
			mockValidateYaml.mockResolvedValue({ valid: true, errors: [] });

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByText('Valid YAML')).toBeInTheDocument();
			});
		});

		it('should show validation errors when YAML is invalid', async () => {
			mockReadYaml.mockResolvedValue('subscriptions: []');

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
			});

			mockValidateYaml.mockResolvedValue({
				valid: false,
				errors: ['Missing required field: name'],
			});

			fireEvent.change(screen.getByTestId('yaml-editor'), {
				target: { value: 'invalid: yaml: content' },
			});

			await waitFor(
				() => {
					expect(screen.getByTestId('validation-errors')).toBeInTheDocument();
				},
				{ timeout: 2000 }
			);

			expect(screen.getByText('Missing required field: name')).toBeInTheDocument();
			expect(screen.getByText('1 error')).toBeInTheDocument();
		});

		it('should show plural error count for multiple errors', async () => {
			mockReadYaml.mockResolvedValue('subscriptions: []');

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
			});

			mockValidateYaml.mockResolvedValue({
				valid: false,
				errors: ['Error one', 'Error two'],
			});

			fireEvent.change(screen.getByTestId('yaml-editor'), {
				target: { value: 'bad' },
			});

			await waitFor(
				() => {
					expect(screen.getByText('2 errors')).toBeInTheDocument();
				},
				{ timeout: 2000 }
			);
		});

		it('should debounce validation calls', async () => {
			vi.useFakeTimers();
			mockReadYaml.mockResolvedValue('initial');

			render(<CueYamlEditor {...defaultProps} />);

			await act(async () => {
				await vi.runAllTimersAsync();
			});

			const editor = screen.getByTestId('yaml-editor');
			fireEvent.change(editor, { target: { value: 'change1' } });
			fireEvent.change(editor, { target: { value: 'change2' } });
			fireEvent.change(editor, { target: { value: 'change3' } });

			const callsBeforeDebounce = mockValidateYaml.mock.calls.length;

			await act(async () => {
				vi.advanceTimersByTime(600);
			});

			expect(mockValidateYaml.mock.calls.length).toBe(callsBeforeDebounce + 1);
			expect(mockValidateYaml).toHaveBeenLastCalledWith('change3');

			vi.useRealTimers();
		});
	});

	describe('AI assist chat', () => {
		it('should have disabled send button when input is empty', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-send')).toBeInTheDocument();
			});

			expect(screen.getByTestId('ai-chat-send')).toBeDisabled();
		});

		it('should enable send button when input has text', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('ai-chat-input'), {
				target: { value: 'Watch for file changes' },
			});

			expect(screen.getByTestId('ai-chat-send')).not.toBeDisabled();
		});

		it('should add user message to chat history on send', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('ai-chat-input'), {
				target: { value: 'Set up file watching' },
			});

			fireEvent.click(screen.getByTestId('ai-chat-send'));

			await waitFor(() => {
				expect(screen.getByTestId('chat-message-user')).toBeInTheDocument();
			});
			expect(screen.getByText('Set up file watching')).toBeInTheDocument();
		});

		it('should show busy indicator while agent is working', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('ai-chat-input'), {
				target: { value: 'Set up file watching' },
			});

			fireEvent.click(screen.getByTestId('ai-chat-send'));

			await waitFor(() => {
				expect(screen.getByTestId('chat-busy-indicator')).toBeInTheDocument();
			});
			expect(screen.getByText('Agent is working...')).toBeInTheDocument();
		});

		it('should clear input after sending', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('ai-chat-input'), {
				target: { value: 'Set up file watching' },
			});

			fireEvent.click(screen.getByTestId('ai-chat-send'));

			await waitFor(() => {
				expect((screen.getByTestId('ai-chat-input') as HTMLTextAreaElement).value).toBe('');
			});
		});

		it('should include system prompt on first message', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('ai-chat-input'), {
				target: { value: 'Run code review' },
			});

			fireEvent.click(screen.getByTestId('ai-chat-send'));

			await waitFor(() => {
				expect(mockBuildSpawnConfig).toHaveBeenCalledWith(
					expect.objectContaining({
						prompt: expect.stringContaining('configuring maestro-cue.yaml'),
					})
				);
			});

			// Should include the file path
			const prompt = mockBuildSpawnConfig.mock.calls[0][0].prompt;
			expect(prompt).toContain('/test/project/.maestro/cue.yaml');
			expect(prompt).toContain('Run code review');
		});

		it('should spawn agent process', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('ai-chat-input'), {
				target: { value: 'Run code review' },
			});

			fireEvent.click(screen.getByTestId('ai-chat-send'));

			await waitFor(() => {
				expect(mockSpawn).toHaveBeenCalled();
			});
		});

		// The assist names the mode of the agent's active tab, never none
		// (which plans `standard` whatever that tab shows).
		it.each([
			['an explicit standard tab', { permissionMode: 'standard' }, 'standard'],
			['a tab never set (the pill reads Full Access)', {}, 'full'],
			['a legacy read-only tab', { readOnlyMode: true }, 'readonly'],
		])('should spawn with the mode of %s', async (_label, tabFields, expected) => {
			const session = mockSession as any;
			session.aiTabs = [
				{ id: 'other', permissionMode: 'readonly' },
				{ id: 'active', ...tabFields },
			];
			session.activeTabId = 'active';
			try {
				render(<CueYamlEditor {...defaultProps} />);

				await waitFor(() => {
					expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
				});
				fireEvent.change(screen.getByTestId('ai-chat-input'), {
					target: { value: 'Run code review' },
				});
				fireEvent.click(screen.getByTestId('ai-chat-send'));

				await waitFor(() => {
					expect(mockBuildSpawnConfig).toHaveBeenCalled();
				});
				expect(mockBuildSpawnConfig.mock.calls[0][0]).toMatchObject({
					permissionMode: expected,
					readOnlyMode: expected === 'readonly',
				});
			} finally {
				delete session.aiTabs;
				delete session.activeTabId;
			}
		});

		it('should freeze YAML editor while agent is working', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('ai-chat-input'), {
				target: { value: 'Set up automation' },
			});

			fireEvent.click(screen.getByTestId('ai-chat-send'));

			await waitFor(() => {
				const editor = screen.getByTestId('yaml-editor') as HTMLTextAreaElement;
				expect(editor.readOnly).toBe(true);
			});
		});

		it('should register onData, onExit, onSessionId, and onAgentError listeners', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('ai-chat-input'), {
				target: { value: 'Set up automation' },
			});

			fireEvent.click(screen.getByTestId('ai-chat-send'));

			await waitFor(() => {
				expect(mockOnData).toHaveBeenCalledWith(expect.any(Function));
				expect(mockOnExit).toHaveBeenCalledWith(expect.any(Function));
				expect(mockOnSessionId).toHaveBeenCalledWith(expect.any(Function));
				expect(mockOnAgentError).toHaveBeenCalledWith(expect.any(Function));
			});
		});

		it('should show error message when agent config is unavailable', async () => {
			mockBuildSpawnConfig.mockResolvedValue(null);

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('ai-chat-input'), {
				target: { value: 'Set up automation' },
			});

			fireEvent.click(screen.getByTestId('ai-chat-send'));

			await waitFor(() => {
				expect(screen.getByText(/Agent not available/)).toBeInTheDocument();
			});
		});

		it('should show placeholder text when chat is empty', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByText(/Describe what you want to automate/)).toBeInTheDocument();
			});
		});

		it('should disable input while agent is working', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('ai-chat-input'), {
				target: { value: 'Do something' },
			});

			fireEvent.click(screen.getByTestId('ai-chat-send'));

			await waitFor(() => {
				expect(screen.getByTestId('ai-chat-input')).toBeDisabled();
			});
		});
	});

	describe('save and cancel', () => {
		it('should disable Save when content has not changed', async () => {
			mockReadYaml.mockResolvedValue('original content');

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByText('Save')).toBeInTheDocument();
			});

			expect(screen.getByText('Save')).toBeDisabled();
		});

		it('should enable Save when content is modified and valid', async () => {
			mockReadYaml.mockResolvedValue('original content');

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('yaml-editor'), {
				target: { value: 'modified content' },
			});

			expect(screen.getByText('Save')).not.toBeDisabled();
		});

		it('should disable Save when validation fails', async () => {
			vi.useFakeTimers();
			mockReadYaml.mockResolvedValue('original');

			render(<CueYamlEditor {...defaultProps} />);

			await act(async () => {
				await vi.runAllTimersAsync();
			});

			mockValidateYaml.mockResolvedValue({ valid: false, errors: ['Bad YAML'] });

			fireEvent.change(screen.getByTestId('yaml-editor'), {
				target: { value: 'invalid' },
			});

			await act(async () => {
				vi.advanceTimersByTime(600);
			});

			await act(async () => {
				await vi.runAllTimersAsync();
			});

			expect(screen.getByText('Save')).toBeDisabled();

			vi.useRealTimers();
		});

		it('should call writeYaml and refreshSession on Save', async () => {
			mockReadYaml.mockResolvedValue('original');

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('yaml-editor'), {
				target: { value: 'new content' },
			});

			fireEvent.click(screen.getByText('Save'));

			await waitFor(() => {
				// The raw editor writes exactly what was typed, foreign subs included.
				expect(mockWriteYaml).toHaveBeenCalledWith(
					'/test/project',
					'new content',
					undefined,
					'sess-1',
					{ preserveForeign: false }
				);
			});
			expect(mockRefreshSession).toHaveBeenCalledWith('sess-1', '/test/project');
			expect(defaultProps.onClose).toHaveBeenCalledOnce();
		});

		it('should call onClose when Exit is clicked and content is not dirty', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByText('Exit')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Exit'));

			expect(defaultProps.onClose).toHaveBeenCalledOnce();
		});

		it('should prompt for confirmation via ConfirmModal when Exit is clicked with dirty content (no window.confirm)', async () => {
			const mockWindowConfirm = vi.spyOn(window, 'confirm');
			mockReadYaml.mockResolvedValue('original');

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('yaml-editor'), {
				target: { value: 'modified' },
			});

			fireEvent.click(screen.getByText('Exit'));

			expect(mockWindowConfirm).not.toHaveBeenCalled();
			expect(screen.getByText('You have unsaved changes. Discard them?')).toBeInTheDocument();
			fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
			expect(defaultProps.onClose).not.toHaveBeenCalled();

			mockWindowConfirm.mockRestore();
		});

		it('should close when user confirms discard in ConfirmModal on Exit', async () => {
			mockReadYaml.mockResolvedValue('original');

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('yaml-editor'), {
				target: { value: 'modified' },
			});

			fireEvent.click(screen.getByText('Exit'));
			expect(screen.getByText('You have unsaved changes. Discard them?')).toBeInTheDocument();
			fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

			expect(defaultProps.onClose).toHaveBeenCalledOnce();
		});
	});

	describe('navigation buttons (opened directly)', () => {
		it('should show Dashboard and Pipeline Graph buttons when CueModal is not open', async () => {
			mockCueModalOpen = false;
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByText('Dashboard')).toBeInTheDocument();
				expect(screen.getByText('Pipeline Graph')).toBeInTheDocument();
			});
		});

		it('should NOT show nav buttons when CueModal is already open', async () => {
			mockCueModalOpen = true;
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('cue-yaml-editor')).toBeInTheDocument();
			});

			expect(screen.queryByText('Dashboard')).not.toBeInTheDocument();
			expect(screen.queryByText('Pipeline Graph')).not.toBeInTheDocument();
		});

		it('should close YAML editor and open CueModal with dashboard tab', async () => {
			mockCueModalOpen = false;
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByText('Dashboard')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Dashboard'));

			expect(defaultProps.onClose).toHaveBeenCalledOnce();
			expect(mockOpenCueModalWithTab).toHaveBeenCalledWith('dashboard');
		});

		it('should close YAML editor and open CueModal with pipeline tab', async () => {
			mockCueModalOpen = false;
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByText('Pipeline Graph')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Pipeline Graph'));

			expect(defaultProps.onClose).toHaveBeenCalledOnce();
			expect(mockOpenCueModalWithTab).toHaveBeenCalledWith('pipeline');
		});

		it('should prompt for confirmation via ConfirmModal when navigating with unsaved changes', async () => {
			mockCueModalOpen = false;
			const mockWindowConfirm = vi.spyOn(window, 'confirm');
			mockReadYaml.mockResolvedValue('original');

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByTestId('yaml-editor'), {
				target: { value: 'modified' },
			});

			fireEvent.click(screen.getByText('Dashboard'));

			expect(mockWindowConfirm).not.toHaveBeenCalled();
			expect(screen.getByText('You have unsaved changes. Discard them?')).toBeInTheDocument();
			fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
			expect(defaultProps.onClose).not.toHaveBeenCalled();
			expect(mockOpenCueModalWithTab).not.toHaveBeenCalled();

			mockWindowConfirm.mockRestore();
		});
	});

	describe('policy diagnostics & 1-click safe fixes', () => {
		it('displays YamlPolicyPanel for Tier 0 floors, disables Save, and applies 1-click safeFix', async () => {
			const mockEvaluateConfig = vi
				.fn()
				.mockResolvedValueOnce({
					ok: false,
					outcome: 'block',
					chokePoint: 'config-save',
					preset: 'balanced',
					managedPolicyRevision: null,
					appliedWaivers: [],
					evaluatedAt: Date.now(),
					violations: [
						{
							policyId: 'cue.floor.shell-arg-safety',
							tier: 0,
							outcome: 'block',
							code: 'CUE_SAFETY_FLOOR_VIOLATION',
							message: 'Raw {{CUE_FILE_PATH}} inside shell command.',
							overridable: false,
							allowedScopes: [],
							maxDurationMs: null,
							requireConfirmPhrase: false,
							requireReason: false,
							enterpriseLocked: false,
							line: 3,
							safeFix: {
								label: 'Use "$CUE_FILE_PATH"',
								patch: { shell_arg_mode: 'env-only' },
							},
							blastRadius: {
								summary: 'Shell injection',
								affectedAgents: ['Agent'],
								affectedSubscriptions: ['lint'],
							},
							remediation: {
								summary: 'Use "$CUE_FILE_PATH" instead.',
							},
						},
					],
				})
				.mockResolvedValue({
					ok: true,
					outcome: 'allow',
					chokePoint: 'config-save',
					preset: 'balanced',
					managedPolicyRevision: null,
					appliedWaivers: [],
					evaluatedAt: Date.now(),
					violations: [],
				});

			(window as unknown as Record<string, Record<string, unknown>>).maestro.cuePolicy = {
				evaluateConfig: mockEvaluateConfig,
			};

			mockReadYaml.mockResolvedValue(
				'subscriptions:\n  - name: lint\n    command: "eslint {{CUE_FILE_PATH}}"'
			);

			render(<CueYamlEditor {...defaultProps} />);

			expect(await screen.findByTestId('yaml-policy-panel')).toBeInTheDocument();
			expect(screen.getByText(/1 Hard Floor \(blocks save\)/i)).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Fix 1 hard floor to save' })).toBeDisabled();

			// Apply 1-click safe fix rewrites {{CUE_FILE_PATH}} -> "$CUE_FILE_PATH"
			fireEvent.click(screen.getByTestId('yaml-policy-fix-cue.floor.shell-arg-safety'));
			await waitFor(() => {
				expect((screen.getByTestId('yaml-editor') as HTMLTextAreaElement).value).toContain(
					'"$CUE_FILE_PATH"'
				);
			});
			await waitFor(() => {
				expect(screen.queryByTestId('yaml-policy-panel')).not.toBeInTheDocument();
			});
		});

		it('evaluates the exact current draft on Save during the 500ms debounce and ignores stale async completions', async () => {
			let resolveFirstEval: ((res: unknown) => void) | null = null;
			const mockEvaluateConfig = vi.fn().mockImplementation((input: { yamlText?: string }) => {
				const text = input.yamlText ?? '';
				if (text.includes('stale-draft')) {
					return new Promise((resolve) => {
						resolveFirstEval = resolve;
					});
				}
				if (text.includes('permission_mode: full')) {
					return Promise.resolve({
						ok: false,
						outcome: 'escalate',
						chokePoint: 'config-save',
						preset: 'balanced',
						managedPolicyRevision: null,
						appliedWaivers: [],
						evaluatedAt: Date.now(),
						violations: [
							{
								policyId: 'cue.risk.shell-untrusted-payload',
								tier: 2,
								outcome: 'escalate',
								code: 'CUE_POLICY_BLOCKED',
								message: 'High-risk draft requires consent.',
								overridable: true,
								allowedScopes: ['once'],
								maxDurationMs: null,
								requireConfirmPhrase: false,
								requireReason: false,
								enterpriseLocked: false,
								blastRadius: {
									summary: 'High-risk change',
									affectedAgents: ['Agent'],
									affectedSubscriptions: ['risky'],
								},
								remediation: { summary: 'Review before saving.' },
							},
						],
					});
				}
				return Promise.resolve({
					ok: true,
					outcome: 'allow',
					chokePoint: 'config-save',
					preset: 'balanced',
					managedPolicyRevision: null,
					appliedWaivers: [],
					evaluatedAt: Date.now(),
					violations: [],
				});
			});

			(window as unknown as Record<string, Record<string, unknown>>).maestro.cuePolicy = {
				evaluateConfig: mockEvaluateConfig,
			};

			mockReadYaml.mockResolvedValue('subscriptions:\n  - name: clean\n    event: time.heartbeat');
			render(<CueYamlEditor {...defaultProps} />);
			await waitFor(() => {
				expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
			});

			// Trigger an edit whose evaluation is still pending, then immediately edit to a risky draft and click Save within the 500ms debounce
			fireEvent.change(screen.getByTestId('yaml-editor'), {
				target: { value: 'subscriptions:\n  - name: stale-draft\n    event: time.heartbeat' },
			});
			fireEvent.change(screen.getByTestId('yaml-editor'), {
				target: {
					value:
						'subscriptions:\n  - name: risky\n    event: github.issue\n    permission_mode: full',
				},
			});

			// Click Save immediately (before the 500ms debounce has fired)
			fireEvent.click(screen.getByText('Save'));

			// Must evaluate the new draft and open the consent modal rather than writing unreviewed YAML
			expect(await screen.findByTestId('cue-policy-risk-modal')).toBeInTheDocument();
			expect(mockWriteYaml).not.toHaveBeenCalled();

			// Late completion for the superseded stale-draft must not overwrite current violations
			if (resolveFirstEval) {
				act(() => {
					resolveFirstEval!({
						ok: true,
						outcome: 'allow',
						chokePoint: 'config-save',
						preset: 'balanced',
						managedPolicyRevision: null,
						appliedWaivers: [],
						evaluatedAt: Date.now(),
						violations: [],
					});
				});
			}
			expect(screen.getByTestId('yaml-policy-panel')).toBeInTheDocument();
		});

		it('passes the owning sessionId to evaluateConfig so session-bound waivers clear inline and on reopen', async () => {
			const mockEvaluateConfig = vi.fn().mockResolvedValue({
				ok: true,
				outcome: 'allow',
				chokePoint: 'config-save',
				preset: 'balanced',
				managedPolicyRevision: null,
				appliedWaivers: [],
				evaluatedAt: Date.now(),
				violations: [],
			});

			(window as unknown as Record<string, Record<string, unknown>>).maestro.cuePolicy = {
				evaluateConfig: mockEvaluateConfig,
			};

			mockReadYaml.mockResolvedValue('subscriptions:\n  - name: clean\n    event: time.heartbeat');
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(mockEvaluateConfig).toHaveBeenCalledWith(
					expect.objectContaining({
						projectRoot: defaultProps.projectRoot,
						sessionId: defaultProps.sessionId,
						chokePoint: 'config-save',
					})
				);
			});
		});

		it('applyYamlSafeFix updates list-header permission_mode and restricts fallback scans to the flagged subscription block', () => {
			const headerYaml = [
				'subscriptions:',
				'  - name: safe-sub',
				'    event: time.heartbeat',
				'    permission_mode: readonly',
				'  - permission_mode: full',
				'    name: risky-sub',
				'    event: github.issue',
			].join('\n');

			const baseViolation: CuePolicyViolation = {
				policyId: 'cue.critical.unattended-full-access',
				tier: 3,
				outcome: 'escalate',
				code: 'CUE_POLICY_BLOCKED',
				message: 'Full access on external trigger.',
				overridable: true,
				allowedScopes: ['once'],
				maxDurationMs: null,
				requireConfirmPhrase: true,
				requireReason: true,
				enterpriseLocked: false,
				line: 5,
				safeFix: {
					label: 'Use standard permission mode',
					patch: { permission_mode: 'standard' },
				},
				blastRadius: {
					summary: 'Full access on risky-sub',
					affectedAgents: ['Agent'],
					affectedSubscriptions: ['risky-sub'],
				},
				remediation: { summary: 'Switch to standard.' },
			};

			// Case 1: line points at `- permission_mode: full` list-item header
			const fixedHeader = applyYamlSafeFix(headerYaml, baseViolation);
			expect(fixedHeader).toContain('    permission_mode: readonly');
			expect(fixedHeader).toContain('  - permission_mode: standard');

			// Case 2: line is omitted -> fallback scans ONLY inside risky-sub's block, preserving safe-sub's readonly
			const fixedWithoutLine = applyYamlSafeFix(headerYaml, {
				...baseViolation,
				line: undefined,
			});
			expect(fixedWithoutLine).toContain('    permission_mode: readonly');
			expect(fixedWithoutLine).toContain('  - permission_mode: standard');

			// Case 3: flagged subscription has no permission_mode line -> must NOT mutate safe-sub
			const noPermOnFlagged = [
				'subscriptions:',
				'  - name: safe-sub',
				'    permission_mode: readonly',
				'  - name: risky-sub',
				'    event: github.issue',
			].join('\n');
			expect(applyYamlSafeFix(noPermOnFlagged, { ...baseViolation, line: undefined })).toBe(
				noPermOnFlagged
			);
		});
	});

	describe('pattern presets', () => {
		it('should render pattern preset buttons', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('pattern-presets')).toBeInTheDocument();
			});

			expect(screen.getByTestId('pattern-heartbeat-task')).toBeInTheDocument();
			expect(screen.getByTestId('pattern-file-enrichment')).toBeInTheDocument();
			expect(screen.getByTestId('pattern-reactive')).toBeInTheDocument();
			expect(screen.getByTestId('pattern-research-swarm')).toBeInTheDocument();
			expect(screen.getByTestId('pattern-sequential-chain')).toBeInTheDocument();
			expect(screen.getByTestId('pattern-debate')).toBeInTheDocument();
		});

		it('should render "Start from a pattern" heading', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByText('Start from a pattern')).toBeInTheDocument();
			});
		});

		it('should open a preview overlay when a pattern is clicked', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('pattern-heartbeat-task')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByTestId('pattern-heartbeat-task'));

			// Preview overlay should show the explanation and copy button
			expect(screen.getByText(/Runs a prompt on a fixed interval/)).toBeInTheDocument();
			expect(screen.getByText('Copy to Clipboard')).toBeInTheDocument();
		});

		it('should not modify the editor when a pattern is clicked', async () => {
			mockReadYaml.mockResolvedValue('original content');

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('yaml-editor')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByTestId('pattern-heartbeat-task'));

			// Editor should still have original content
			const editor = screen.getByTestId('yaml-editor') as HTMLTextAreaElement;
			expect(editor.value).toBe('original content');
		});

		it('should copy YAML to clipboard when Copy button is clicked', async () => {
			const mockWriteText = vi.fn().mockResolvedValue(undefined);
			Object.assign(navigator, {
				clipboard: { writeText: mockWriteText },
			});

			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('pattern-heartbeat-task')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByTestId('pattern-heartbeat-task'));
			fireEvent.click(screen.getByText('Copy to Clipboard'));

			await waitFor(() => {
				expect(mockWriteText).toHaveBeenCalledWith(expect.stringContaining('time.heartbeat'));
			});

			// The acknowledgment is the shared center flash, not an inline label.
			await waitFor(() => {
				expect(mockFlashCopiedToClipboard).toHaveBeenCalledWith(undefined, 'Pattern YAML Copied');
			});
		});

		it('should close preview modal when close is triggered', async () => {
			render(<CueYamlEditor {...defaultProps} />);

			await waitFor(() => {
				expect(screen.getByTestId('pattern-heartbeat-task')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByTestId('pattern-heartbeat-task'));
			expect(screen.getByText('Copy to Clipboard')).toBeInTheDocument();
			expect(screen.getByTestId('cue-pattern-preview')).toBeInTheDocument();

			// Close via the mock Modal's close button
			fireEvent.click(screen.getByTestId('cue-pattern-preview-close'));

			await waitFor(() => {
				expect(screen.queryByTestId('cue-pattern-preview')).not.toBeInTheDocument();
			});
		});
	});
});
