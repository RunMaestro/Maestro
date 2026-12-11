import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

// Mock hasCapabilityCached - batch mode agents should return true for supportsBatchMode
vi.mock('../../../renderer/hooks/agent/useAgentCapabilities', async () => {
	const actual = await vi.importActual('../../../renderer/hooks/agent/useAgentCapabilities');
	return {
		...actual,
		hasCapabilityCached: vi.fn((agentId: string, capability: string) => {
			// Default batch mode agents: claude-code, codex, opencode, factory-droid
			if (capability === 'supportsBatchMode') {
				return ['claude-code', 'codex', 'opencode', 'factory-droid'].includes(agentId);
			}
			return false;
		}),
	};
});

// Command mode routes to the shell-command service; assert the routing, not the run.
vi.mock('../../../renderer/services/shellCommand', () => ({
	runShellCommand: vi.fn().mockResolvedValue(undefined),
	dispatchShellCommand: vi.fn().mockResolvedValue(undefined),
	cancelShellCommand: vi.fn().mockResolvedValue(false),
	resolveCommandCwd: vi.fn(() => '/test/project'),
}));

// AI command mode asks the model instead of running anything; assert the ask.
// A hosted agent's send goes to its host through this service; its own suite covers the wire.
vi.mock('../../../renderer/services/hostedTurns', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../renderer/services/hostedTurns')>();
	return {
		...actual,
		sendHostedTurn: vi.fn(async () => ({ status: 'started' as const })),
	};
});

// A hosted send its host could not take is kept for a retry; its own suite covers the keep.
vi.mock('../../../renderer/services/hostedQueuedTurn', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../renderer/services/hostedQueuedTurn')>();
	return { ...actual, keepTurnForHost: vi.fn(() => true) };
});

// Steer Running Turn on a hosted agent steers the item the host queued; its own suite covers it.
vi.mock('../../../renderer/services/chatSteering', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../renderer/services/chatSteering')>();
	return {
		...actual,
		steerHostedSentMessage: vi.fn(async () => ({ outcome: 'delivered' as const })),
	};
});

vi.mock('../../../renderer/services/aiCommand', () => ({
	requestAiCommand: vi.fn().mockResolvedValue(undefined),
	acceptAiCommand: vi.fn(),
	dismissAiCommand: vi.fn((entry: { request: string }) => entry.request),
}));

// `/btw` asks a forked session; assert where it is asked, not the answer.
vi.mock('../../../renderer/services/sideQuestion', () => ({
	askSideQuestion: vi.fn().mockResolvedValue(undefined),
}));

import { useInputProcessing } from '../../../renderer/hooks/input/useInputProcessing';
import { askSideQuestion } from '../../../renderer/services/sideQuestion';
import { dispatchShellCommand } from '../../../renderer/services/shellCommand';
import { sendHostedTurn } from '../../../renderer/services/hostedTurns';
import { keepTurnForHost } from '../../../renderer/services/hostedQueuedTurn';
import {
	holdHostedTabLine,
	resetHostedTabLinesForTest,
} from '../../../renderer/utils/hostedTabLine';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { steerHostedSentMessage } from '../../../renderer/services/chatSteering';
import * as runtimeContext from '../../../renderer/utils/runtimeContext';
import { requestAiCommand } from '../../../renderer/services/aiCommand';
import { useAiCommandStore } from '../../../renderer/stores/aiCommandStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	cancelRetry,
	registerDispatchDepsProvider,
	scheduleRetryForError,
	useRetryStore,
} from '../../../renderer/stores/retryStore';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import { useAgentStore } from '../../../renderer/stores/agentStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { agentAlreadyRunningMessage } from '../../../shared/processErrors';
import { BridgeTransportError } from '../../../shared/bridgeError';
import { WEB_BRIDGE_RECONCILE_EVENT } from '../../../shared/webClientConfig';
import {
	releaseConnectionHeldQueueItems,
	takeNextRunnableQueueItem,
} from '../../../renderer/utils/executionQueue';
import { useAutoRunSteeringStore } from '../../../renderer/stores/autoRunSteeringStore';
import type {
	Session,
	AITab,
	CustomAICommand,
	BatchRunState,
	QueuedItem,
	LogEntry,
} from '../../../renderer/types';
import type { GrokCommandDiscoveryResult } from '../../../main/agents/grok-skills';
import { createMockAITab, createMockDesignPick } from '../../helpers/mockTab';
import {
	AGENT_MODES,
	createModeSession,
	createMockSession as baseCreateMockSession,
	type AgentMode,
} from '../../helpers/mockSession';

// Create a mock AITab
const createMockTab = (overrides: Partial<AITab> = {}): AITab =>
	createMockAITab({
		createdAt: 1700000000000,
		saveToHistory: true,
		...overrides,
	});

// Thin wrapper: pre-populates an AI tab so input processing has a tab
// to route messages to.
const createMockSession = (overrides: Partial<Session> = {}): Session => {
	const baseTab = createMockTab();
	return baseCreateMockSession({
		aiPid: 1234,
		terminalPid: 5678,
		aiTabs: [baseTab],
		activeTabId: baseTab.id,
		...overrides,
	});
};

// Default batch state (not running)
const defaultBatchState: BatchRunState = {
	isRunning: false,
	isStopping: false,
	documents: [],
	lockedDocuments: [],
	currentDocumentIndex: 0,
	currentDocTasksTotal: 0,
	currentDocTasksCompleted: 0,
	totalTasksAcrossAllDocs: 0,
	completedTasksAcrossAllDocs: 0,
	loopEnabled: false,
	loopIteration: 0,
	folderPath: '',
	worktreeActive: false,
};

describe('useInputProcessing', () => {
	const mockSetSessions = vi.fn();
	const mockSetInputValue = vi.fn();
	const mockSetStagedImages = vi.fn();
	const mockSetSlashCommandOpen = vi.fn();
	const mockSyncAiInputToSession = vi.fn();
	const mockSyncTerminalInputToSession = vi.fn();
	const mockGetBatchState = vi.fn(() => defaultBatchState);
	// Resolves, like the real `processQueuedItem`: it returns Promise<void> and
	// the dispatch sites attach a `.catch()` so a rejection is logged rather than
	// surfacing as an unhandled crash report.
	const mockProcessQueuedItemRef = { current: vi.fn().mockResolvedValue(undefined) };
	const mockFlushBatchedUpdates = vi.fn();
	const mockOnHistoryCommand = vi.fn().mockResolvedValue(undefined);
	const mockInputRef = { current: null } as React.RefObject<HTMLTextAreaElement | null>;
	const realSetSessions = useSessionStore.getState().setSessions;

	// Store original window.maestro
	const originalMaestro = { ...window.maestro };

	beforeEach(() => {
		vi.clearAllMocks();
		mockProcessQueuedItemRef.current.mockResolvedValue(undefined);
		mockGetBatchState.mockReturnValue(defaultBatchState);
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		// Automatic tab naming ships ON, and this harness routes the store's
		// updateAiTab through mockSetSessions - so leaving it on makes the naming
		// spinner the first setSessions call in every unrelated test. The naming
		// describes below switch it back on for themselves.
		useSettingsStore.setState({ automaticTabNamingEnabled: false } as any);

		// Mock window.maestro.process.spawn
		window.maestro = {
			...window.maestro,
			process: {
				...window.maestro?.process,
				spawn: vi.fn().mockResolvedValue(undefined),
				write: vi.fn().mockResolvedValue(undefined),
				runCommand: vi.fn().mockResolvedValue(undefined),
				getActiveProcesses: vi.fn().mockResolvedValue([]),
				broadcastUserInput: vi.fn().mockResolvedValue(undefined),
				onUserInput: vi.fn().mockReturnValue(() => {}),
			},
			agents: {
				...window.maestro?.agents,
				get: vi.fn().mockResolvedValue({
					id: 'claude-code',
					command: 'claude',
					path: '/usr/local/bin/claude',
					args: ['--print', '--verbose'],
				}),
			},
			web: {
				...window.maestro?.web,
				broadcastUserInput: vi.fn().mockResolvedValue(undefined),
			},
		} as typeof window.maestro;
	});

	afterEach(() => {
		Object.assign(window.maestro, originalMaestro);
		useSessionStore.setState({ setSessions: realSetSessions });
	});

	// Helper to create hook dependencies.
	// `inputValue` is a test convenience: the hook now reads the live value via
	// getInputValue() (the draft moved to useComposerInputStore for perf), so we
	// translate the override into a getter and keep call sites unchanged.
	const createDeps = (
		overrides: Partial<Parameters<typeof useInputProcessing>[0]> & { inputValue?: string } = {}
	) => {
		const { inputValue = '', ...rest } = overrides;
		const session = createMockSession();
		const sessionsRef = { current: [session] };

		const deps = {
			activeSession: session,
			activeSessionId: session.id,
			setSessions: mockSetSessions,
			getInputValue: () => inputValue,
			setInputValue: mockSetInputValue,
			stagedImages: [],
			setStagedImages: mockSetStagedImages,
			inputRef: mockInputRef,
			customAICommands: [] as CustomAICommand[],
			setSlashCommandOpen: mockSetSlashCommandOpen,
			syncAiInputToSession: mockSyncAiInputToSession,
			syncTerminalInputToSession: mockSyncTerminalInputToSession,
			isAiMode: true,
			sessionsRef,
			getBatchState: mockGetBatchState,
			activeBatchRunState: defaultBatchState,
			processQueuedItemRef: mockProcessQueuedItemRef,
			flushBatchedUpdates: mockFlushBatchedUpdates,
			onHistoryCommand: mockOnHistoryCommand,
			...rest,
		};
		const seed = deps.activeSession ?? undefined;
		mockSetSessions.mockImplementation((updater) => {
			realSetSessions(updater);
		});
		useSessionStore.setState({
			sessions: seed ? [seed] : [],
			activeSessionId: seed?.id ?? '',
			setSessions: mockSetSessions as typeof realSetSessions,
		});
		return deps;
	};

	it('keeps a deferred recovery send on its captured provider while a different harness is selected', async () => {
		const session = createMockSession({
			toolType: 'claude-code',
			aiTabs: [
				createMockTab({ id: 'recover-tab', tabProvider: 'claude-code', agentSessionId: null }),
			],
			activeTabId: 'recover-tab',
		});
		const deps = createDeps({
			activeSession: session,
			inputValue: 'continue',
			sessionsRef: { current: [session] },
		});
		vi.mocked(window.maestro.agents.get).mockResolvedValue({
			command: 'codex',
			path: '/bin/codex',
			args: ['exec'],
		} as any);
		const { result } = renderHook(() => useInputProcessing(deps));
		await act(async () => {
			await result.current.processInput('continue', {
				sessionId: session.id,
				tabId: 'recover-tab',
				turnSettings: { provider: 'codex', model: 'gpt-work' },
			});
		});
		await vi.waitFor(() =>
			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ toolType: 'codex', sessionCustomModel: 'gpt-work' })
			)
		);
	});

	it('does not retarget a deferred send when its pinned tab has closed', async () => {
		const deps = createDeps({ inputValue: 'continue' });
		const { result } = renderHook(() => useInputProcessing(deps));
		await act(async () => {
			await result.current.processInput('continue', {
				tabId: 'closed-tab',
				turnSettings: { provider: 'codex' },
			});
		});
		expect(window.maestro.process.spawn).not.toHaveBeenCalled();
	});

	it('launches the pinned tab harness with its model and native id', async () => {
		const session = createMockSession({
			customModel: 'opus',
			providerOverrides: { codex: { customPath: '/bin/codex', customModel: 'gpt-selected' } },
		});
		const tab = session.aiTabs[0];
		tab.tabProvider = 'codex';
		tab.agentSessionId = 'codex-native';
		vi.mocked(window.maestro.agents.get).mockResolvedValue({
			id: 'codex',
			command: 'codex',
			path: '/bin/codex',
			args: ['exec'],
		} as any);
		const { result } = renderHook(() =>
			useInputProcessing(
				createDeps({
					activeSession: session,
					inputValue: 'use this harness',
					sessionsRef: { current: [session] },
				})
			)
		);
		await act(async () => {
			await result.current.processInput();
		});
		await vi.waitFor(() =>
			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					toolType: 'codex',
					agentSessionId: 'codex-native',
					sessionCustomModel: 'gpt-selected',
					runOnOverride: { type: 'provider' },
				})
			)
		);
		expect(useSessionStore.getState().sessions[0].toolType).toBe('claude-code');
	});

	describe('hook initialization', () => {
		it('returns processInput function', () => {
			const deps = createDeps();
			const { result } = renderHook(() => useInputProcessing(deps));

			expect(result.current.processInput).toBeInstanceOf(Function);
			expect(result.current.processInputRef).toBeDefined();
		});

		it('handles null session gracefully', async () => {
			const deps = createDeps({ activeSession: null });
			const { result } = renderHook(() => useInputProcessing(deps));

			// Should not throw
			await act(async () => {
				await result.current.processInput('test message');
			});

			// Should not call any state setters
			expect(mockSetSessions).not.toHaveBeenCalled();
		});
	});

	describe('command mode', () => {
		// Command mode is composer state now, so routing is driven by the
		// isCommandMode dep - NOT by a `!` in the text (the gesture consumes it).
		const commandModeDeps = (overrides: Parameters<typeof createDeps>[0] = {}) =>
			createDeps({ isCommandMode: () => 'shell', ...overrides });

		it('runs the draft as a shell command instead of sending it to the agent', async () => {
			const deps = commandModeDeps({ inputValue: 'git status' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(dispatchShellCommand).toHaveBeenCalledTimes(1);
			expect(vi.mocked(dispatchShellCommand).mock.calls[0][0]).toMatchObject({
				command: 'git status',
				tabId: deps.activeSession!.activeTabId,
			});
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('runs a command containing bangs verbatim', async () => {
			// The bang is no longer a sentinel, so it is ordinary shell text here.
			const deps = commandModeDeps({ inputValue: "find . -name '*!*'" });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(vi.mocked(dispatchShellCommand).mock.calls[0][0]).toMatchObject({
				command: "find . -name '*!*'",
			});
		});

		// History recording moved into dispatchShellCommand so an accepted AI
		// suggestion records identically to a typed command; covered there.

		it('runs immediately even while the agent is busy', async () => {
			const session = createMockSession({ state: 'busy' });
			session.aiTabs[0].state = 'busy';
			const deps = commandModeDeps({ activeSession: session, inputValue: 'ls' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(dispatchShellCommand).toHaveBeenCalledTimes(1);
		});

		it('does nothing at all on an empty command line', async () => {
			// Must not fall through to the agent: the user is sitting at a shell
			// prompt, not composing a message.
			const deps = commandModeDeps({ inputValue: '   ' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(dispatchShellCommand).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('does not intercept in terminal mode', async () => {
			const session = createMockSession({ inputMode: 'terminal' });
			const deps = commandModeDeps({
				activeSession: session,
				inputValue: 'ls',
				isAiMode: false,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(dispatchShellCommand).not.toHaveBeenCalled();
		});

		it('does not intercept while the wizard is active', async () => {
			const deps = commandModeDeps({ inputValue: 'ls', isWizardActive: true });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(dispatchShellCommand).not.toHaveBeenCalled();
		});

		describe('AI command mode', () => {
			const aiCommandDeps = (overrides: Parameters<typeof createDeps>[0] = {}) =>
				createDeps({ isCommandMode: () => 'ai', ...overrides });

			beforeEach(() => {
				useAiCommandStore.setState({ entries: {} });
			});

			it('asks the model for a command instead of running anything', async () => {
				const deps = aiCommandDeps({ inputValue: 'what is eating disk space' });
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput();
				});

				expect(dispatchShellCommand).not.toHaveBeenCalled();
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(requestAiCommand).toHaveBeenCalledTimes(1);
				expect(vi.mocked(requestAiCommand).mock.calls[0][0]).toMatchObject({
					request: 'what is eating disk space',
					tabId: deps.activeSession!.activeTabId,
				});
				expect(mockSetInputValue).toHaveBeenCalledWith('');
			});

			it('ignores a second Enter while a request is already pending', async () => {
				// Otherwise a double-tap starts a competing request for the same tab
				// and the second reply would overwrite a proposal the user is reading.
				const deps = aiCommandDeps({ inputValue: 'list big files' });
				useAiCommandStore.getState().beginAiCommand({
					requestId: 'req-1',
					sessionId: deps.activeSession!.id,
					tabId: deps.activeSession!.activeTabId,
					request: 'list big files',
				});

				const { result } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput();
				});

				expect(requestAiCommand).not.toHaveBeenCalled();
			});

			it('does nothing at all on an empty request', async () => {
				const deps = aiCommandDeps({ inputValue: '   ' });
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput();
				});

				expect(requestAiCommand).not.toHaveBeenCalled();
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			});

			it('does not intercept while the wizard is active', async () => {
				const deps = aiCommandDeps({ inputValue: 'list big files', isWizardActive: true });
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput();
				});

				expect(requestAiCommand).not.toHaveBeenCalled();
			});
		});

		it('leaves ordinary messages alone when not in command mode', async () => {
			const deps = createDeps({ inputValue: 'fix the bug' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(dispatchShellCommand).not.toHaveBeenCalled();
		});

		it('sends a bare bang message to the agent when NOT in command mode', async () => {
			// Without the mode flag a leading `!` is just text - nothing runs.
			const deps = createDeps({ inputValue: '!not a command' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(dispatchShellCommand).not.toHaveBeenCalled();
		});

		it.each([false, true])(
			'sends an escaped bang once and clears its original draft (remote: %s)',
			async (remote) => {
				const runtime = vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(remote);
				try {
					let draft = '\\!important note';
					const deps = createDeps({
						getInputValue: () => draft,
						setInputValue: (value) => {
							draft = value;
						},
					});
					const { result } = renderHook(() => useInputProcessing(deps));
					await act(async () => {
						await result.current.processInput();
					});
					const logs = useSessionStore.getState().sessions[0].aiTabs.flatMap((tab) => tab.logs);
					expect(logs.filter((log) => log.source === 'user').map((log) => log.text)).toEqual([
						'!important note',
					]);
					expect(draft).toBe('');
				} finally {
					runtime.mockRestore();
				}
			}
		);
	});

	describe('built-in /btw side question', () => {
		it('asks on the pinned tab, not whichever tab is active', async () => {
			const tabA = createMockTab({ id: 'tab-a' });
			const tabB = createMockTab({ id: 'tab-b' });
			const session = createMockSession({ aiTabs: [tabA, tabB], activeTabId: 'tab-b' });
			const deps = createDeps({ activeSession: session, inputValue: '/btw which file?' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { tabId: 'tab-a' });
			});

			expect(askSideQuestion).toHaveBeenCalledWith(
				expect.objectContaining({ tabId: 'tab-a', question: 'which file?' })
			);
		});

		it('does not intercept while the wizard is active', async () => {
			const deps = createDeps({ inputValue: '/btw which file?', isWizardActive: true });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(askSideQuestion).not.toHaveBeenCalled();
		});
	});

	describe('built-in /history command', () => {
		it('intercepts /history command and calls handler', async () => {
			const deps = createDeps({ inputValue: '/history' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockOnHistoryCommand).toHaveBeenCalledTimes(1);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(mockSetSlashCommandOpen).toHaveBeenCalledWith(false);
		});

		it('does not intercept /history in terminal mode', async () => {
			const session = createMockSession({ inputMode: 'terminal' });
			const deps = createDeps({
				activeSession: session,
				inputValue: '/history',
				isAiMode: false,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should not call history handler in terminal mode
			expect(mockOnHistoryCommand).not.toHaveBeenCalled();
		});
	});

	describe('built-in /wizard command', () => {
		const mockOnWizardCommand = vi.fn();

		it('intercepts /wizard command and calls handler with empty args', async () => {
			const deps = createDeps({
				inputValue: '/wizard',
				onWizardCommand: mockOnWizardCommand,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockOnWizardCommand).toHaveBeenCalledTimes(1);
			expect(mockOnWizardCommand).toHaveBeenCalledWith('');
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(mockSetSlashCommandOpen).toHaveBeenCalledWith(false);
			expect(mockSyncAiInputToSession).toHaveBeenCalledWith('', {
				sessionId: 'session-1',
				tabId: 'tab-1',
			});
		});

		it('intercepts /wizard with arguments and passes them to handler', async () => {
			const deps = createDeps({
				inputValue: '/wizard create a new feature for user authentication',
				onWizardCommand: mockOnWizardCommand,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockOnWizardCommand).toHaveBeenCalledTimes(1);
			expect(mockOnWizardCommand).toHaveBeenCalledWith(
				'create a new feature for user authentication'
			);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
		});

		it('handles /wizard with only whitespace after command', async () => {
			const deps = createDeps({
				inputValue: '/wizard   ',
				onWizardCommand: mockOnWizardCommand,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockOnWizardCommand).toHaveBeenCalledTimes(1);
			expect(mockOnWizardCommand).toHaveBeenCalledWith('');
		});

		it('does not intercept /wizard in terminal mode', async () => {
			const session = createMockSession({ inputMode: 'terminal' });
			const deps = createDeps({
				activeSession: session,
				inputValue: '/wizard',
				isAiMode: false,
				onWizardCommand: mockOnWizardCommand,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should not call wizard handler in terminal mode
			expect(mockOnWizardCommand).not.toHaveBeenCalled();
		});

		it('does not intercept /wizard when handler is not provided', async () => {
			const deps = createDeps({
				inputValue: '/wizard',
				onWizardCommand: undefined, // Handler not provided
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should fall through to be processed as regular message
			expect(mockSetSessions).toHaveBeenCalled();
		});

		it('does not match /wizardry or other similar commands', async () => {
			const deps = createDeps({
				inputValue: '/wizardry',
				onWizardCommand: mockOnWizardCommand,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// /wizardry should NOT trigger the wizard handler
			// because it starts with /wizard but is a different command
			// The implementation correctly matches "/wizard" or "/wizard " (with space) only
			expect(mockOnWizardCommand).not.toHaveBeenCalled();
			// Should fall through to be processed as regular message
			expect(mockSetSessions).toHaveBeenCalled();
		});

		beforeEach(() => {
			mockOnWizardCommand.mockClear();
		});
	});

	describe('custom AI commands', () => {
		const customCommands: CustomAICommand[] = [
			{
				id: 'commit',
				command: '/commit',
				description: 'Commit changes',
				prompt: 'Please commit all outstanding changes with a good message.',
				isBuiltIn: true,
			},
			{
				id: 'test',
				command: '/test',
				description: 'Run tests',
				prompt: 'Run the test suite and report results.',
			},
		];

		it('matches and processes custom AI command', async () => {
			vi.useFakeTimers();
			const deps = createDeps({
				inputValue: '/commit',
				customAICommands: customCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should clear input
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(mockSetSlashCommandOpen).toHaveBeenCalledWith(false);
			expect(mockSyncAiInputToSession).toHaveBeenCalledWith('', {
				sessionId: 'session-1',
				tabId: 'tab-1',
			});
			vi.useRealTimers();
		});

		it('does not match unknown slash command as custom command', async () => {
			const deps = createDeps({
				inputValue: '/unknown-command',
				customAICommands: customCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Unknown command should be sent through as regular message
			// (for agent to handle natively)
			expect(mockSetSessions).toHaveBeenCalled();
		});

		it('processes command immediately when session is idle', async () => {
			vi.useFakeTimers();

			const deps = createDeps({
				inputValue: '/commit',
				customAICommands: customCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Advance timer to trigger immediate processing
			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			// Should call processQueuedItem
			expect(mockProcessQueuedItemRef.current).toHaveBeenCalled();

			vi.useRealTimers();
		});

		it('queues command when session is busy', async () => {
			const busySession = createMockSession({
				state: 'busy',
				aiTabs: [createMockTab({ state: 'busy' })],
			});
			const deps = createDeps({
				activeSession: busySession,
				inputValue: '/test',
				customAICommands: customCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should add to execution queue
			expect(mockSetSessions).toHaveBeenCalled();
			const setSessionsCall = mockSetSessions.mock.calls[0][0];
			// The function passed should add to executionQueue
			const updatedSessions = setSessionsCall([busySession]);
			expect(updatedSessions[0].executionQueue.length).toBe(1);
			expect(updatedSessions[0].executionQueue[0].type).toBe('command');
			expect(updatedSessions[0].executionQueue[0].command).toBe('/test');
			expect(updatedSessions[0].executionQueue[0].querySource).toBe('user');
		});

		it('queues a command to an agent still moved onto a host, unpaused, and runs nothing', async () => {
			vi.useFakeTimers();
			const moved = createMockSession({
				state: 'idle',
				executionQueue: [],
				liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
			});
			const deps = createDeps({
				activeSession: moved,
				inputValue: '/commit',
				customAICommands: customCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
			const setSessionsCall = mockSetSessions.mock.calls[0][0];
			const [updated] = setSessionsCall([moved]);
			expect(updated.executionQueue).toHaveLength(1);
			expect(updated.executionQueue[0]).toMatchObject({ type: 'command', command: '/commit' });
			expect(updated.executionQueue[0].paused).toBeUndefined();
			vi.useRealTimers();
		});

		describe('forced parallel for slash commands', () => {
			afterEach(() => {
				useSettingsStore.setState({ forcedParallelExecution: false } as any);
			});

			it('processes slash command immediately when this tab is idle but another tab is busy', async () => {
				vi.useFakeTimers();
				useSettingsStore.setState({ forcedParallelExecution: true } as any);

				// Session busy because tab-2 is running, but the active tab-1 is idle.
				const session = createMockSession({
					state: 'busy',
					aiTabs: [
						createMockTab({ id: 'tab-1', state: 'idle' }),
						createMockTab({ id: 'tab-2', state: 'busy' }),
					],
					activeTabId: 'tab-1',
				});
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					inputValue: '/test',
					customAICommands: customCommands,
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput(undefined, { forceParallel: true });
				});

				await act(async () => {
					vi.advanceTimersByTime(100);
				});

				// Should dispatch via processQueuedItem, NOT just enqueue
				expect(mockProcessQueuedItemRef.current).toHaveBeenCalled();
				vi.useRealTimers();
			});

			it('tags queued slash command with forceParallel when this tab is busy', async () => {
				useSettingsStore.setState({ forcedParallelExecution: true } as any);

				const busyTab = createMockTab({ state: 'busy' });
				const session = createMockSession({
					state: 'busy',
					aiTabs: [busyTab],
					activeTabId: busyTab.id,
				});
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					inputValue: '/test',
					customAICommands: customCommands,
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput(undefined, { forceParallel: true });
				});

				expect(mockSetSessions).toHaveBeenCalled();
				const setSessionsCall = mockSetSessions.mock.calls[0][0];
				const updatedSessions = setSessionsCall([session]);
				expect(updatedSessions[0].executionQueue.length).toBe(1);
				expect(updatedSessions[0].executionQueue[0].command).toBe('/test');
				expect(updatedSessions[0].executionQueue[0].forceParallel).toBe(true);
			});

			it('queues slash command normally when forcedParallelExecution setting is disabled', async () => {
				useSettingsStore.setState({ forcedParallelExecution: false } as any);

				// Session busy via another tab; active tab idle. Without the setting on,
				// this should fall through the original sessionIsIdle check (false) and queue.
				const session = createMockSession({
					state: 'busy',
					aiTabs: [
						createMockTab({ id: 'tab-1', state: 'idle' }),
						createMockTab({ id: 'tab-2', state: 'busy' }),
					],
					activeTabId: 'tab-1',
				});
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					inputValue: '/test',
					customAICommands: customCommands,
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput(undefined, { forceParallel: true });
				});

				// Should enqueue, not dispatch - setting gate prevents the override.
				expect(mockSetSessions).toHaveBeenCalled();
				const setSessionsCall = mockSetSessions.mock.calls[0][0];
				const updatedSessions = setSessionsCall([session]);
				expect(updatedSessions[0].executionQueue.length).toBe(1);
				expect(updatedSessions[0].executionQueue[0].forceParallel).toBeUndefined();
			});
		});
	});

	describe('speckit commands (via customAICommands)', () => {
		// SpecKit commands are now included in customAICommands with id prefix 'speckit-'
		const speckitCommands: CustomAICommand[] = [
			{
				id: 'speckit-help',
				command: '/speckit.help',
				description: 'Learn how to use spec-kit',
				prompt: '# Spec-Kit Help\n\nYou are explaining how to use Spec-Kit...',
				isBuiltIn: true,
			},
			{
				id: 'speckit-constitution',
				command: '/speckit.constitution',
				description: 'Create project constitution',
				prompt: '# Create Constitution\n\nCreate a project constitution...',
				isBuiltIn: true,
			},
		];

		it('matches and processes speckit command', async () => {
			vi.useFakeTimers();
			const deps = createDeps({
				inputValue: '/speckit.help',
				customAICommands: speckitCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should clear input (indicates command was matched)
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(mockSetSlashCommandOpen).toHaveBeenCalledWith(false);
			vi.useRealTimers();
		});

		it('matches speckit.constitution command', async () => {
			vi.useFakeTimers();
			const deps = createDeps({
				inputValue: '/speckit.constitution',
				customAICommands: speckitCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetInputValue).toHaveBeenCalledWith('');
			vi.useRealTimers();
		});

		it('does not match partial speckit command', async () => {
			const deps = createDeps({
				inputValue: '/speckit', // Not a complete command
				customAICommands: speckitCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Partial command should be sent through as message
			expect(mockSetSessions).toHaveBeenCalled();
		});
	});

	describe('combined custom and speckit commands', () => {
		// Test the real-world scenario where both are combined
		const combinedCommands: CustomAICommand[] = [
			// Regular custom command
			{
				id: 'commit',
				command: '/commit',
				description: 'Commit changes',
				prompt: 'Commit all changes.',
				isBuiltIn: true,
			},
			// Speckit command (merged into customAICommands)
			{
				id: 'speckit-help',
				command: '/speckit.help',
				description: 'Spec-kit help',
				prompt: 'Help content here.',
				isBuiltIn: true,
			},
		];

		it('matches custom command when both types present', async () => {
			vi.useFakeTimers();
			const deps = createDeps({
				inputValue: '/commit',
				customAICommands: combinedCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetInputValue).toHaveBeenCalledWith('');
			vi.useRealTimers();
		});

		it('matches speckit command when both types present', async () => {
			vi.useFakeTimers();
			const deps = createDeps({
				inputValue: '/speckit.help',
				customAICommands: combinedCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetInputValue).toHaveBeenCalledWith('');
			vi.useRealTimers();
		});
	});

	describe('slash commands with arguments', () => {
		const speckitCommandsWithArgs: CustomAICommand[] = [
			{
				id: 'speckit-plan',
				command: '/speckit.constitution',
				description: 'Plan a feature',
				prompt:
					'## User Input\n\n```text\n$ARGUMENTS\n```\n\nYou must plan based on the above input.',
				isBuiltIn: true,
			},
			{
				id: 'test-command',
				command: '/testcommand',
				description: 'Test command',
				prompt: 'Test: $ARGUMENTS',
				isBuiltIn: true,
			},
		];

		beforeEach(() => {
			// Clear the processQueuedItemRef mock between tests in this suite
			// to ensure mock.calls[0] always refers to current test's call
			mockProcessQueuedItemRef.current.mockClear();
			mockProcessQueuedItemRef.current.mockResolvedValue(undefined);
		});

		it('matches command with arguments and stores args in queued item', async () => {
			vi.useFakeTimers();

			const deps = createDeps({
				inputValue: '/testcommand Blah blah blah',
				customAICommands: speckitCommandsWithArgs,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should clear input (command matched)
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(mockSetSlashCommandOpen).toHaveBeenCalledWith(false);

			// Advance timer to trigger immediate processing
			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			// Check that processQueuedItem was called with the correct arguments
			expect(mockProcessQueuedItemRef.current).toHaveBeenCalled();
			const callArgs = mockProcessQueuedItemRef.current.mock.calls[0];
			const queuedItem = callArgs[1] as QueuedItem;

			expect(queuedItem.type).toBe('command');
			expect(queuedItem.command).toBe('/testcommand');
			expect(queuedItem.commandArgs).toBe('Blah blah blah');

			vi.useRealTimers();
		});

		it('handles command without arguments (empty args)', async () => {
			vi.useFakeTimers();

			const deps = createDeps({
				inputValue: '/speckit.constitution',
				customAICommands: speckitCommandsWithArgs,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetInputValue).toHaveBeenCalledWith('');

			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			const queuedItem = mockProcessQueuedItemRef.current.mock.calls[0][1] as QueuedItem;
			expect(queuedItem.command).toBe('/speckit.constitution');
			expect(queuedItem.commandArgs).toBe('');

			vi.useRealTimers();
		});

		it('preserves multi-word arguments with spaces', async () => {
			vi.useFakeTimers();

			const deps = createDeps({
				inputValue: '/testcommand Add user authentication with OAuth 2.0 support',
				customAICommands: speckitCommandsWithArgs,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			const queuedItem = mockProcessQueuedItemRef.current.mock.calls[0][1] as QueuedItem;
			expect(queuedItem.command).toBe('/testcommand');
			expect(queuedItem.commandArgs).toBe('Add user authentication with OAuth 2.0 support');

			vi.useRealTimers();
		});

		it('queues command with arguments when session is busy', async () => {
			const busySession = createMockSession({
				state: 'busy',
				aiTabs: [createMockTab({ state: 'busy' })],
			});
			const deps = createDeps({
				activeSession: busySession,
				inputValue: '/speckit.constitution create a new feature',
				customAICommands: speckitCommandsWithArgs,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should add to execution queue
			expect(mockSetSessions).toHaveBeenCalled();
			const setSessionsCall = mockSetSessions.mock.calls[0][0];
			const updatedSessions = setSessionsCall([busySession]);
			expect(updatedSessions[0].executionQueue.length).toBe(1);
			expect(updatedSessions[0].executionQueue[0].command).toBe('/speckit.constitution');
			expect(updatedSessions[0].executionQueue[0].commandArgs).toBe('create a new feature');
		});
	});

	describe('Grok slash dispatch boundary', () => {
		let session: Session;
		let receipt: GrokCommandDiscoveryResult;
		const discover = vi.fn();
		const onSkillsCommand = vi.fn().mockResolvedValue(undefined);
		const onPlanCrossAgentMentions = vi.fn();

		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-10-31T12:00:00Z'));
			const tab = createMockTab({
				agentSessionId: 'native-grok',
				inputValue: '/review private-argument @Peer',
				stagedImages: ['data:image/png;base64,fixture'],
				customModel: 'grok-4.5',
				customEffort: 'high',
			});
			session = createMockSession({
				toolType: 'grok',
				aiTabs: [tab],
				activeTabId: tab.id,
				customEnvVars: { GROK_HOME: '/synthetic/account-a' },
				agentCommands: [
					{ command: '/review', description: 'Stale', prompt: 'foreign provider body' },
				],
			});
			// Typed IPC advertisement only; it grants no native invocation or prompt body.
			receipt = {
				status: 'discovered',
				commands: [{ name: 'review', description: 'Review', kind: 'skill' }],
				binding: {
					route: 'grok-acp',
					sessionId: 'native-grok',
					processGeneration: 'process-1',
					configGeneration: 'config-1',
					catalogRevision: 1,
					agentVersion: '1.0.70',
					observedAt: Date.now(),
				},
			};
			discover.mockReset().mockImplementation(async () => receipt);
			window.maestro.agents.discoverSlashCommands = discover;
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it.each([
			// The draft stages an image; a native command takes none.
			['skill', 'take no images'],
			['native-command', 'take no images'],
			['workflow', 'take no images'],
			['empty', 'TUI-only actions and CLI subcommands cannot run through chat'],
			['skills', 'TUI-only actions and CLI subcommands cannot run through chat'],
			['missing', 'discovery is unavailable'],
			['stale', 'stale or belongs to another conversation'],
			['other-session', 'stale or belongs to another conversation'],
			['no-binding', 'stale or belongs to another conversation'],
			['invalid-array', 'invalid command catalog'],
			['invalid-entry', 'invalid command catalog'],
			['sparse', 'invalid command catalog'],
			['missing-context', 'require discovery for this conversation'],
			['remote-unqualified', 'unavailable for SSH agents'],
			['managed-unqualified', 'unavailable on this managed host'],
			['executable-unavailable', 'selected Grok executable is unavailable'],
			['observation-unavailable', 'discovery is unavailable'],
			['canceled', 'discovery was canceled'],
			['invalid-catalog', 'invalid command catalog'],
			['rejected', 'discovery failed'],
		])('refuses %s without losing the draft or dispatching a fallback', async (kind, message) => {
			if (kind === 'native-command' || kind === 'workflow') receipt.commands[0].kind = kind;
			else if (kind === 'empty') receipt.commands = [];
			else if (kind === 'missing') discover.mockResolvedValue(null);
			else if (kind === 'stale') receipt.binding!.observedAt -= 30_000;
			else if (kind === 'other-session') receipt.binding!.sessionId = 'other-native';
			else if (kind === 'no-binding') delete receipt.binding;
			else if (kind === 'invalid-array') receipt.commands = {} as typeof receipt.commands;
			else if (kind === 'invalid-entry')
				receipt.commands = [null] as unknown as typeof receipt.commands;
			else if (kind === 'sparse') receipt.commands = new Array(1);
			else if (kind === 'rejected')
				discover.mockRejectedValue(new Error('private-argument account-a'));
			else if (!['skill', 'skills'].includes(kind)) {
				receipt = {
					status: 'unavailable',
					commands: [],
					reason: kind as GrokCommandDiscoveryResult['reason'],
				};
			}
			const draft =
				kind === 'skills'
					? '/skills'
					: kind === 'empty'
						? '/tui-only'
						: session.aiTabs[0].inputValue;
			session.aiTabs[0].inputValue = draft;
			const deps = createDeps({
				activeSession: session,
				inputValue: draft,
				stagedImages: session.aiTabs[0].stagedImages,
				onSkillsCommand,
				onPlanCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));
			await act(async () => {
				await result.current.processInput();
			});
			expect(discover).toHaveBeenCalledExactlyOnceWith({
				providerId: 'grok',
				context: { kind: 'agent', sessionId: session.id, model: 'grok-4.5', effort: 'high' },
			});
			const current = useSessionStore.getState().sessions[0];
			expect(current.aiTabs[0].logs).toEqual([
				expect.objectContaining({ source: 'error', text: expect.stringContaining(message) }),
			]);
			expect(current.aiTabs[0]).toMatchObject({
				inputValue: session.aiTabs[0].inputValue,
				stagedImages: session.aiTabs[0].stagedImages,
				state: 'idle',
			});
			expect(current.executionQueue).toEqual([]);
			expect(current.agentCommands).toEqual(session.agentCommands);
			expect(current.aiTabs[0].logs[0].text).not.toMatch(
				/private-argument|account-a|foreign provider body/
			);
			for (const effect of [
				mockSetInputValue,
				mockSetStagedImages,
				mockSyncAiInputToSession,
				mockProcessQueuedItemRef.current,
				window.maestro.process.spawn,
				window.maestro.process.write,
				window.maestro.agents.get,
				onSkillsCommand,
				onPlanCrossAgentMentions,
			]) {
				expect(effect).not.toHaveBeenCalled();
			}
			expect(vi.getTimerCount()).toBe(0);
		});

		describe('host-admitted native commands', () => {
			const digest = 'a'.repeat(64);
			const submit = async (inputValue: string) => {
				session.aiTabs[0].inputValue = inputValue;
				session.aiTabs[0].stagedImages = [];
				const deps = createDeps({ activeSession: session, inputValue, stagedImages: [] });
				const { result } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput();
				});
				await act(async () => {
					vi.advanceTimersByTime(60);
				});
			};

			beforeEach(() => {
				receipt.commands = [
					{
						name: 'review',
						description: 'Review',
						kind: 'skill',
						argumentHint: 'path',
						entryDigest: digest,
					},
				];
				Object.assign(receipt.binding!, {
					account: 'account-ref',
					host: 'host-ref',
					model: 'grok-4.5',
					effort: 'high',
				});
			});

			it('queues an advertised command through the existing command queue', async () => {
				await submit('/review src/a.ts');
				expect(discover).toHaveBeenCalledOnce();
				expect(mockProcessQueuedItemRef.current).toHaveBeenCalledExactlyOnceWith(
					session.id,
					expect.objectContaining({
						type: 'command',
						command: '/review',
						commandArgs: 'src/a.ts',
						commandScope: { provider: 'grok' },
						commandDescription: 'Grok native command',
					})
				);
				expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([]);
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(mockSetInputValue).toHaveBeenCalledWith('');
			});

			it.each([
				['unbound', 'did not bind this command to an account and host'],
				['no-digest', 'did not bind this command to an account and host'],
				['other-model', 'stale or belongs to another conversation'],
				['arguments', 'takes no arguments'],
				['multi-line', 'must be one line'],
			])('refuses %s keeping the draft', async (kind, message) => {
				let input = '/review src/a.ts';
				if (kind === 'unbound') delete (receipt.binding as { account?: string }).account;
				else if (kind === 'no-digest')
					delete (receipt.commands[0] as { entryDigest?: string }).entryDigest;
				else if (kind === 'other-model') receipt.binding!.model = 'grok-other';
				else if (kind === 'arguments') delete receipt.commands[0].argumentHint;
				else input = '/review src/a.ts\nsecond line';
				await submit(input);
				expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([
					expect.objectContaining({ source: 'error', text: expect.stringContaining(message) }),
				]);
				expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
				expect(mockSetInputValue).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
			});
		});

		it.each(['sshRemoteId', 'sessionSshRemoteConfig', 'missing-native'])(
			'refuses %s without consulting the local account',
			async (scope) => {
				if (scope === 'sshRemoteId') session.sshRemoteId = 'remote-a';
				else if (scope === 'sessionSshRemoteConfig')
					session.sessionSshRemoteConfig = { enabled: true, remoteId: 'remote-a' };
				else session.aiTabs[0].agentSessionId = null;
				const deps = createDeps({ activeSession: session, inputValue: '/review' });
				const { result } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput();
				});
				expect(discover).not.toHaveBeenCalled();
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(mockSetInputValue).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions[0].aiTabs[0].logs[0].text).toContain(
					scope === 'missing-native' ? 'require discovery' : 'unavailable for SSH agents'
				);
			}
		);

		it.each(['/history', '/wizard build a plan'])(
			'keeps the Maestro handler ahead of colliding %s provider/custom entries',
			async (inputValue) => {
				const command = inputValue.split(' ')[0];
				session.agentCommands = [
					{ command, description: 'Native collision', prompt: 'wrong provider prompt' },
				];
				const onWizardCommand = vi.fn();
				const deps = createDeps({
					activeSession: session,
					inputValue,
					onWizardCommand,
					customAICommands: [
						{
							id: 'collision',
							command,
							description: 'Custom collision',
							prompt: 'wrong custom prompt',
						},
					],
				});
				const { result } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput();
				});
				if (command === '/history') expect(mockOnHistoryCommand).toHaveBeenCalledExactlyOnceWith();
				else expect(onWizardCommand).toHaveBeenCalledExactlyOnceWith('build a plan');
				expect(discover).not.toHaveBeenCalled();
				expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(mockSyncAiInputToSession).toHaveBeenCalledWith('', {
					sessionId: session.id,
					tabId: session.activeTabId,
				});
			}
		);

		it.each(
			(
				[
					['idle', false, '\t'],
					['idle', true, '\n'],
					['busy', false, '\n'],
					['busy', true, '  '],
				] as const
			).flatMap(([state, remote, separator]) =>
				(['staged', 'explicit', 'empty'] as const).map((imageSource) => ({
					state,
					remote,
					separator,
					imageSource,
				}))
			)
		)(
			'keeps $imageSource images and raw arguments at the $state queue boundary (SSH: $remote)',
			async ({ state, remote, separator, imageSource }) => {
				const target = createMockTab({
					id: 'command-target',
					name: 'Selected command tab',
					state,
					permissionMode: 'readonly',
					customModel: 'grok-composer-2.5-fast',
					customEffort: 'low',
				});
				session = {
					...session,
					state,
					cwd: remote ? '/remote/project-a' : '/local/project-a',
					aiTabs: [...session.aiTabs, target],
					...(remote && { sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-a' } }),
				};
				const stagedImages = ['data:image/png;base64,staged-1', 'data:image/png;base64,staged-2'];
				const images =
					imageSource === 'staged'
						? undefined
						: imageSource === 'explicit'
							? ['data:image/png;base64,explicit-1', 'data:image/jpeg;base64,explicit-2']
							: [];
				const expectedImages = images ?? stagedImages;
				const args = "$& $$ $` $' {{agent_name}}\nnext  line";
				const commandText = `/review${separator}${args}`;
				const readPrompt = vi.fn(() => 'Review {{agent_name}}: $ARGUMENTS');
				const getBranch = vi.spyOn(window.maestro.git, 'branch');
				try {
					const deps = createDeps({
						activeSession: session,
						inputValue: `  ${commandText}  `,
						stagedImages,
						customAICommands: [
							{
								id: 'custom-review',
								command: '/review',
								description: 'Maestro review',
								get prompt() {
									return readPrompt();
								},
							},
						],
					});
					const { result } = renderHook(() => useInputProcessing(deps));
					await act(async () => {
						await result.current.processInput(undefined, { tabId: target.id, images });
					});
					if (imageSource === 'staged') {
						expect(mockSetStagedImages).toHaveBeenCalledExactlyOnceWith([]);
						// Acceptance is the synchronous state/queue handoff, before the idle timer runs.
						expect(mockSetStagedImages.mock.invocationCallOrder[0]).toBeGreaterThan(
							mockSetSessions.mock.invocationCallOrder[mockSetSessions.mock.calls.length - 1]
						);
					} else {
						expect(mockSetStagedImages).not.toHaveBeenCalled();
					}
					expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
					await act(async () => {
						await vi.advanceTimersByTimeAsync(50);
					});
					const current = useSessionStore.getState().sessions[0];
					const item =
						state === 'idle'
							? (mockProcessQueuedItemRef.current.mock.calls[0][1] as QueuedItem)
							: current.executionQueue[0];
					expect(item).toMatchObject({
						type: 'command',
						command: '/review',
						commandArgs: args,
						commandDescription: 'Maestro review',
						tabId: target.id,
						tabName: target.name,
						readOnlyMode: true,
						turnSettings: { model: target.customModel, effort: target.customEffort },
						commandScope: { provider: 'grok' },
					});
					if (expectedImages.length > 0) {
						expect(item.images).toEqual(expectedImages);
						expect(item.images).not.toBe(expectedImages);
					} else {
						expect(item).not.toHaveProperty('images');
					}
					expect(item).not.toHaveProperty('text');
					expect(item).not.toHaveProperty('prompt');
					if (state === 'idle') {
						expect(mockProcessQueuedItemRef.current).toHaveBeenCalledExactlyOnceWith(
							session.id,
							item
						);
						expect(current.executionQueue).toEqual([]);
						expect(current.aiTabs.find((tab) => tab.id === target.id)?.state).toBe('busy');
					} else {
						expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
						expect(current.executionQueue).toEqual([item]);
					}
					expect(current).toMatchObject({
						toolType: 'grok',
						cwd: session.cwd,
						customEnvVars: session.customEnvVars,
						activeTabId: session.activeTabId,
						aiCommandHistory: [commandText],
					});
					expect(current.aiTabs[0]).toEqual(session.aiTabs[0]);
					expect(mockSyncAiInputToSession).toHaveBeenCalledExactlyOnceWith('', {
						sessionId: session.id,
						tabId: target.id,
					});
					for (const effect of [
						readPrompt,
						getBranch,
						discover,
						window.maestro.process.spawn,
						window.maestro.process.write,
						window.maestro.agents.get,
					]) {
						expect(effect).not.toHaveBeenCalled();
					}
				} finally {
					getBranch.mockRestore();
				}
			}
		);

		it.each(['staged', 'explicit', 'empty'] as const)(
			'keeps the custom command draft and %s images when its explicit target disappeared',
			async (imageSource) => {
				const draft = '/review $ARGUMENTS';
				session.aiTabs[0].inputValue = draft;
				const images =
					imageSource === 'staged'
						? undefined
						: imageSource === 'explicit'
							? ['data:image/png;base64,explicit-image']
							: [];
				const deps = createDeps({
					activeSession: session,
					inputValue: draft,
					stagedImages: session.aiTabs[0].stagedImages,
					customAICommands: [
						{ id: 'review', command: '/review', description: 'Review', prompt: 'Run' },
					],
				});
				const { result } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput(undefined, { tabId: 'removed-tab', images });
					await vi.advanceTimersByTimeAsync(50);
				});
				expect(useSessionStore.getState().sessions).toEqual([session]);
				for (const effect of [
					mockSetInputValue,
					mockSetStagedImages,
					mockSetSlashCommandOpen,
					mockSyncAiInputToSession,
					mockProcessQueuedItemRef.current,
					discover,
					window.maestro.process.spawn,
				]) {
					expect(effect).not.toHaveBeenCalled();
				}
			}
		);

		it.each(['resolve', 'reject'])(
			'bounds a disconnected lookup and ignores its late %s',
			async (outcome) => {
				let resolve!: (value: GrokCommandDiscoveryResult) => void;
				let reject!: (error: Error) => void;
				discover.mockReturnValue(
					new Promise<GrokCommandDiscoveryResult>((ok, fail) => {
						resolve = ok;
						reject = fail;
					})
				);
				const deps = createDeps({ activeSession: session, inputValue: '/review' });
				const { result } = renderHook(() => useInputProcessing(deps));
				let settled = false;
				let pending!: Promise<void>;
				await act(async () => {
					pending = result.current.processInput().then(() => {
						settled = true;
					});
					await vi.advanceTimersByTimeAsync(2_999);
				});
				expect(settled).toBe(false);
				await act(async () => {
					await vi.advanceTimersByTimeAsync(1);
					await pending;
				});
				expect(settled).toBe(true);
				const refused = useSessionStore.getState().sessions[0];
				expect(refused.aiTabs[0].logs[0].text).toContain('discovery is unavailable');
				await act(async () => {
					if (outcome === 'resolve') resolve(receipt);
					else reject(new Error('private late failure'));
					await vi.advanceTimersByTimeAsync(1);
				});
				expect(useSessionStore.getState().sessions[0]).toEqual(refused);
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
				expect(mockSetInputValue).not.toHaveBeenCalled();
				expect(vi.getTimerCount()).toBe(0);
			}
		);

		it('keeps a delayed refusal on the submitted tab after the user changes account and agent', async () => {
			let resolve!: (value: GrokCommandDiscoveryResult) => void;
			discover.mockReturnValue(
				new Promise<GrokCommandDiscoveryResult>((ok) => {
					resolve = ok;
				})
			);
			const deps = createDeps({ activeSession: session, inputValue: '/review' });
			const { result } = renderHook(() => useInputProcessing(deps));
			let pending!: Promise<void>;
			await act(async () => {
				pending = result.current.processInput();
			});
			const other = createMockSession({ id: 'other-agent', toolType: 'codex' });
			const newTab = createMockTab({
				id: 'new-tab',
				agentSessionId: 'new-native',
				inputValue: 'new draft',
			});
			useSessionStore.setState({
				sessions: [
					{
						...session,
						activeTabId: newTab.id,
						customEnvVars: { GROK_HOME: '/synthetic/account-b' },
						aiTabs: [...session.aiTabs, newTab],
					},
					other,
				],
				activeSessionId: other.id,
			});
			await act(async () => {
				resolve(receipt);
				await pending;
			});
			const state = useSessionStore.getState();
			expect(state.activeSessionId).toBe(other.id);
			expect(state.sessions[1]).toEqual(other);
			expect(state.sessions[0]).toMatchObject({
				activeTabId: newTab.id,
				customEnvVars: { GROK_HOME: '/synthetic/account-b' },
			});
			expect(state.sessions[0].aiTabs[1]).toEqual(newTab);
			expect(state.sessions[0].aiTabs[0].logs).toEqual([
				expect.objectContaining({ source: 'error' }),
			]);
			expect(mockSetInputValue).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
		});
	});

	describe('agent-native commands (pass-through)', () => {
		// Agent commands like /compact, /clear should NOT be in customAICommands
		// and should fall through to be sent to the agent as regular messages
		it('passes unknown slash command to agent as message', async () => {
			const deps = createDeps({
				inputValue: '/compact', // Claude Code native command
				customAICommands: [], // Not in custom commands
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should be processed as a regular message (setSessions called for adding to logs)
			expect(mockSetSessions).toHaveBeenCalled();
		});

		it('passes /clear command through to agent', async () => {
			const deps = createDeps({
				inputValue: '/clear',
				customAICommands: [],
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetSessions).toHaveBeenCalled();
		});
	});

	describe('terminal mode behavior', () => {
		it('does not process custom commands in terminal mode', async () => {
			const session = createMockSession({ inputMode: 'terminal' });
			const deps = createDeps({
				activeSession: session,
				inputValue: '/commit',
				customAICommands: [
					{ id: 'commit', command: '/commit', description: 'Commit', prompt: 'Commit changes.' },
				],
				isAiMode: false,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should not match custom command in terminal mode
			// Input should be processed as terminal command
			expect(mockSetSessions).toHaveBeenCalled();
		});
	});

	describe('empty input handling', () => {
		it('does not process empty input', async () => {
			const deps = createDeps({ inputValue: '' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetSessions).not.toHaveBeenCalled();
			expect(mockSetInputValue).not.toHaveBeenCalled();
		});

		it('does not process whitespace-only input', async () => {
			const deps = createDeps({ inputValue: '   ' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetSessions).not.toHaveBeenCalled();
		});

		it('processes input with only images (no text)', async () => {
			const deps = createDeps({
				inputValue: '',
				stagedImages: ['base64-image-data'],
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should process because there are staged images
			expect(mockSetSessions).toHaveBeenCalled();
		});
	});

	describe('a lifted agent (Federation)', () => {
		const liftedTo = { peer: 'build-box', agentId: 'host-1', at: 1 };

		beforeEach(() => {
			useNotificationStore.setState({ toasts: [] });
			// Hosting is opt-in: these cases run with it switched on.
			useSettingsStore.setState({ federationHostedAgents: true });
		});

		afterEach(() => {
			useSettingsStore.setState({ federationHostedAgents: false });
		});

		it('sends an AI message to the host, spawns nothing here, and clears the draft once taken', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'started' });
			const session = createMockSession({ liftedTo });
			const deps = createDeps({ activeSession: session, inputValue: 'hello' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(sendHostedTurn).toHaveBeenCalledWith(
				session,
				session.activeTabId,
				'hello',
				expect.any(Array),
				{ held: false, nameFrom: { text: 'hello' }, onHostUnavailable: expect.any(Function) }
			);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			// Nothing is drawn here: the host's record brings the bubble. Only Up-arrow recall is.
			const live = useSessionStore.getState().sessions.find((s) => s.id === session.id)!;
			expect(live.aiTabs).toEqual(session.aiTabs);
			expect(live.aiCommandHistory).toEqual(['hello']);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
		});

		it('keeps a message the host could not take (not connected) for a retry, and clears the draft', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(keepTurnForHost).mockClear();
			vi.mocked(keepTurnForHost).mockReturnValue(true);
			vi.mocked(sendHostedTurn).mockImplementation(async (_s, _t, _x, _i, opts) => {
				opts?.onHostUnavailable?.('Not connected to peer "build-box" (lost). Nothing was sent.');
				return null;
			});
			const session = createMockSession({ liftedTo });
			const deps = createDeps({ activeSession: session, inputValue: 'hello' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(keepTurnForHost).toHaveBeenCalledWith(
				session.id,
				expect.objectContaining({ type: 'message', text: 'hello', tabId: session.activeTabId }),
				'Not connected to peer "build-box" (lost). Nothing was sent.'
			);
			expect(useNotificationStore.getState().toasts).toHaveLength(0);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			vi.mocked(sendHostedTurn).mockReset();
			vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'started' });
		});

		it('queues a custom command behind a turn of the tab still on its way to the host (CodeRabbit on #2166)', async () => {
			vi.useFakeTimers();
			vi.mocked(sendHostedTurn).mockClear();
			mockProcessQueuedItemRef.current.mockClear();
			const session = createMockSession({ liftedTo });
			holdHostedTabLine(session.id, session.activeTabId, 'send:on-its-way', { handingOver: true });
			try {
				const deps = createDeps({
					activeSession: session,
					inputValue: '/commit',
					customAICommands: [
						{
							id: 'commit',
							command: '/commit',
							description: 'Commit changes',
							prompt: 'Please commit all outstanding changes.',
						},
					],
				});
				const { result } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput();
				});
				await act(async () => {
					vi.advanceTimersByTime(100);
				});

				// It waits in this machine's line for the drain: not run, not sent past the turn.
				expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
				expect(sendHostedTurn).not.toHaveBeenCalled();
			} finally {
				resetHostedTabLinesForTest();
				vi.useRealTimers();
			}
		});

		it('keeps a draft typed while the hosted send was in flight when the message is kept', async () => {
			vi.mocked(keepTurnForHost).mockClear();
			vi.mocked(keepTurnForHost).mockReturnValue(true);
			mockSetInputValue.mockClear();
			let draft = 'first';
			vi.mocked(sendHostedTurn).mockImplementation(async (_s, _t, _x, _i, opts) => {
				// The user types the next message during the host round trip.
				draft = 'second, typed meanwhile';
				opts?.onHostUnavailable?.('Not connected to peer "build-box" (lost). Nothing was sent.');
				return null;
			});
			const session = createMockSession({ liftedTo });
			const deps = createDeps({ activeSession: session, getInputValue: () => draft });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(keepTurnForHost).toHaveBeenCalledWith(
				session.id,
				expect.objectContaining({ text: 'first' }),
				expect.any(String)
			);
			expect(mockSetInputValue).not.toHaveBeenCalledWith('');
			expect(draft).toBe('second, typed meanwhile');
			vi.mocked(sendHostedTurn).mockReset();
			vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'started' });
		});

		it('keeps a message sent behind a waiting retry with a real reason, not an empty one', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(keepTurnForHost).mockClear();
			vi.mocked(keepTurnForHost).mockReturnValue(true);
			const session = createMockSession({ liftedTo });
			const key = `${session.id}:${session.activeTabId}`;
			useRetryStore.setState({
				retries: { [key]: { key, sessionId: session.id, tabId: session.activeTabId } as never },
			});
			const deps = createDeps({ activeSession: session, inputValue: 'later' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(sendHostedTurn).not.toHaveBeenCalled();
			const reason = vi.mocked(keepTurnForHost).mock.calls[0]?.[2];
			expect(reason).toContain('An earlier message on this tab is waiting for the host');
			useRetryStore.setState({ retries: {} });
		});

		it('Queue Held while an earlier message waits for its retry says so and keeps the draft', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(keepTurnForHost).mockReturnValue(false);
			mockSetInputValue.mockClear();
			const session = createMockSession({ liftedTo });
			const key = `${session.id}:${session.activeTabId}`;
			useRetryStore.setState({
				retries: { [key]: { key, sessionId: session.id, tabId: session.activeTabId } as never },
			});
			const deps = createDeps({ activeSession: session, inputValue: 'later' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { hold: true });
			});

			expect(sendHostedTurn).not.toHaveBeenCalled();
			expect(useNotificationStore.getState().toasts[0]?.message).toContain(
				'An earlier message on this tab is waiting for the host'
			);
			expect(mockSetInputValue).not.toHaveBeenCalledWith('');
			useRetryStore.setState({ retries: {} });
			vi.mocked(keepTurnForHost).mockReturnValue(true);
		});

		it('leaves the draft in place when a message the host could not take is not kept', async () => {
			vi.mocked(keepTurnForHost).mockClear();
			vi.mocked(keepTurnForHost).mockReturnValue(false);
			vi.mocked(sendHostedTurn).mockImplementation(async (_s, _t, _x, _i, opts) => {
				opts?.onHostUnavailable?.('Not connected.');
				return null;
			});
			mockSetInputValue.mockClear();
			const session = createMockSession({ liftedTo });
			const deps = createDeps({ activeSession: session, inputValue: 'hello' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(keepTurnForHost).toHaveBeenCalledTimes(1);
			expect(mockSetInputValue).not.toHaveBeenCalledWith('');
			vi.mocked(keepTurnForHost).mockReturnValue(true);
			vi.mocked(sendHostedTurn).mockReset();
			vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'started' });
		});

		it('Queue Held sends the message held to the host, as a local Queue Held queues it paused', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'started' });
			const session = createMockSession({ liftedTo });
			const deps = createDeps({ activeSession: session, inputValue: 'later' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { hold: true });
			});

			expect(sendHostedTurn).toHaveBeenCalledWith(
				session,
				session.activeTabId,
				'later',
				expect.any(Array),
				{ held: true, nameFrom: { text: 'later' }, onHostUnavailable: expect.any(Function) }
			);
			expect(useNotificationStore.getState().toasts).toHaveLength(0);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(mockSetInputValue).toHaveBeenCalledWith('');
		});

		it('Steer sends the draft to the host, then steers the item the host queued', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(steerHostedSentMessage).mockClear();
			vi.mocked(sendHostedTurn).mockResolvedValue({
				status: 'queued',
				itemId: 'host-q1',
				position: 1,
				queueLength: 1,
			});
			const session = createMockSession({ liftedTo });
			const deps = createDeps({ activeSession: session, inputValue: 'check the retry path' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { steer: true });
			});

			expect(steerHostedSentMessage).toHaveBeenCalledWith(session, session.activeTabId, 'host-q1');
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(mockSetInputValue).toHaveBeenCalledWith('');
		});

		it('Steer does not steer a message the host started at once (the turn had ended)', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(steerHostedSentMessage).mockClear();
			vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'started' });
			const session = createMockSession({ liftedTo });
			const deps = createDeps({ activeSession: session, inputValue: 'check the retry path' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { steer: true });
			});

			expect(sendHostedTurn).toHaveBeenCalledTimes(1);
			expect(steerHostedSentMessage).not.toHaveBeenCalled();
		});

		// The SSH remote a hosted record keeps, so all three modes differ only in transport.
		const ssh = { enabled: true, remoteId: 'build-box' };
		const modes = [
			['local', {}],
			['SSH', { sessionSshRemoteConfig: ssh }],
			['hosted', { sessionSshRemoteConfig: ssh, liftedTo }],
		] as const;

		it.each(['/history', '/skills'])(
			'local, SSH, and hosted agents all run %s for the tab, and no mode refuses it',
			async (command) => {
				const onSkillsCommand = vi.fn().mockResolvedValue(undefined);
				for (const [mode, fields] of modes) {
					vi.mocked(sendHostedTurn).mockClear();
					vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'ran' });
					mockOnHistoryCommand.mockClear();
					onSkillsCommand.mockClear();
					mockSetInputValue.mockClear();
					const session = createMockSession({ toolType: 'claude-code', ...fields });
					const deps = createDeps({ activeSession: session, inputValue: command, onSkillsCommand });
					const { result, unmount } = renderHook(() => useInputProcessing(deps));
					await act(async () => {
						await result.current.processInput();
					});
					unmount();

					const handler = command === '/history' ? mockOnHistoryCommand : onSkillsCommand;
					if (mode === 'hosted') {
						// The host runs the same handler for this tab (useRemoteIntegration.test.ts).
						expect(sendHostedTurn, mode).toHaveBeenCalledWith(
							session,
							session.activeTabId,
							command,
							expect.any(Array),
							{ held: false, onHostUnavailable: expect.any(Function) }
						);
						expect(handler, mode).not.toHaveBeenCalled();
					} else {
						expect(handler, mode).toHaveBeenCalledTimes(1);
						expect(sendHostedTurn, mode).not.toHaveBeenCalled();
					}
					expect(useNotificationStore.getState().toasts, mode).toHaveLength(0);
					expect(mockSetInputValue, mode).toHaveBeenCalledWith('');
					expect(window.maestro.process.spawn, mode).not.toHaveBeenCalled();
				}
			}
		);

		it('local, SSH, and hosted agents all ask /btw of the tab and draw the same card', async () => {
			for (const [mode, fields] of modes) {
				vi.mocked(sendHostedTurn).mockClear();
				vi.mocked(askSideQuestion).mockClear();
				mockSetInputValue.mockClear();
				const session = createMockSession({ toolType: 'claude-code', ...fields });
				const deps = createDeps({ activeSession: session, inputValue: '/btw what changed?' });
				const { result, unmount } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput();
				});
				unmount();

				// `askSideQuestion()` routes a hosted tab to its host (sideQuestion.test.ts).
				expect(askSideQuestion, mode).toHaveBeenCalledWith({
					session,
					tabId: session.activeTabId,
					question: 'what changed?',
				});
				expect(sendHostedTurn, mode).not.toHaveBeenCalled();
				expect(useNotificationStore.getState().toasts, mode).toHaveLength(0);
				expect(mockSetInputValue, mode).toHaveBeenCalledWith('');
				expect(window.maestro.process.spawn, mode).not.toHaveBeenCalled();
			}
		});

		it('local, SSH, and hosted agents all start the wizard in this composer for /wizard', async () => {
			for (const [mode, fields] of modes) {
				vi.mocked(sendHostedTurn).mockClear();
				mockSetInputValue.mockClear();
				const onWizardCommand = vi.fn();
				const session = createMockSession({ toolType: 'claude-code', ...fields });
				const deps = createDeps({
					activeSession: session,
					inputValue: '/wizard plan it',
					onWizardCommand,
				});
				const { result, unmount } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput();
				});
				unmount();

				// The wizard's own turns spawn over the SSH remote a hosted record keeps; when it ends
				// its tab name and session go to the host tab (hostedTurns.test.ts).
				expect(onWizardCommand, mode).toHaveBeenCalledWith('plan it');
				expect(sendHostedTurn, mode).not.toHaveBeenCalled();
				expect(useNotificationStore.getState().toasts, mode).toHaveLength(0);
				expect(mockSetInputValue, mode).toHaveBeenCalledWith('');
			}
		});

		it('local, SSH, and hosted agents all send a message to the running wizard', async () => {
			for (const [mode, fields] of modes) {
				vi.mocked(sendHostedTurn).mockClear();
				const onWizardSendMessage = vi.fn().mockResolvedValue(undefined);
				const session = createMockSession({ toolType: 'claude-code', ...fields });
				const deps = createDeps({
					activeSession: session,
					inputValue: 'add a login page',
					isWizardActive: true,
					onWizardSendMessage,
				});
				const { result, unmount } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput();
				});
				unmount();

				expect(onWizardSendMessage, mode).toHaveBeenCalledWith('add a login page', undefined);
				expect(sendHostedTurn, mode).not.toHaveBeenCalled();
				expect(useNotificationStore.getState().toasts, mode).toHaveLength(0);
			}
		});

		it('keeps the draft when the host refuses the message', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(sendHostedTurn).mockResolvedValue(null);
			const session = createMockSession({ liftedTo });
			const deps = createDeps({ activeSession: session, inputValue: 'hello' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(sendHostedTurn).toHaveBeenCalledTimes(1);
			expect(mockSetInputValue).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('still runs a terminal command: the local shell is not the lifted conversation', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			const session = createMockSession({ inputMode: 'terminal', liftedTo });
			const deps = createDeps({ activeSession: session, inputValue: 'ls', isAiMode: false });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetSessions).toHaveBeenCalled();
			expect(sendHostedTurn).not.toHaveBeenCalled();
		});

		it('sends normally once the pointer is malformed: a broken record never blocks the user', async () => {
			const session = createMockSession({
				liftedTo: { peer: '', agentId: 'host-1', at: 1 },
			});
			const deps = createDeps({ activeSession: session, inputValue: 'hello' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetSessions).toHaveBeenCalled();
		});

		// docs/parity/agent-ux-parity.md, Composer "Design Mode chips": one expansion for every
		// mode. What the agent receives is the same; only where it runs differs.
		it('local, SSH, and hosted agents deliver the same Design Mode message and clear the chips', async () => {
			const SHOT = 'data:image/png;base64,CHIP';
			const PASTED = 'data:image/png;base64,PASTED';
			const outcomes = [];
			for (const [mode, fields] of modes) {
				vi.mocked(sendHostedTurn).mockClear();
				vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'started' });
				vi.mocked(window.maestro.process.spawn).mockClear();
				mockSetStagedImages.mockClear();
				mockSetInputValue.mockClear();
				const tab = createMockTab({
					stagedDesignPicks: [
						createMockDesignPick({
							id: 'a',
							text: 'BLOCK a',
							note: 'Make it blue',
							screenshot: SHOT,
						}),
					],
				});
				const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id, ...fields });
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					inputValue: 'Fix it',
					stagedImages: [PASTED],
				});
				const { result, unmount } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput();
				});
				unmount();

				const live = useSessionStore.getState().sessions[0].aiTabs[0];
				let delivered: { text?: string; images?: string[] };
				if (mode === 'hosted') {
					expect(window.maestro.process.spawn, mode).not.toHaveBeenCalled();
					const [, , text, images] = vi.mocked(sendHostedTurn).mock.calls[0];
					delivered = { text, images };
				} else {
					expect(sendHostedTurn, mode).not.toHaveBeenCalled();
					const userLog = live.logs.filter((log) => log.source === 'user').at(-1);
					delivered = { text: userLog?.text, images: userLog?.images };
					expect(vi.mocked(window.maestro.process.spawn).mock.calls[0][0].prompt, mode).toContain(
						delivered.text
					);
				}
				outcomes.push({
					delivered,
					chipsLeft: (live.stagedDesignPicks ?? []).length,
					composerCleared: mockSetInputValue.mock.calls.some(([value]) => value === ''),
					imagesCleared: mockSetStagedImages.mock.calls.some(
						([value]) => Array.isArray(value) && value.length === 0
					),
				});
			}
			expect(outcomes[0]).toEqual({
				delivered: { text: 'BLOCK a\n\nMake it blue\n\nFix it', images: [PASTED, SHOT] },
				chipsLeft: 0,
				composerCleared: true,
				imagesCleared: true,
			});
			expect(outcomes[1]).toEqual(outcomes[0]);
			expect(outcomes[2]).toEqual(outcomes[0]);
		});

		// docs/parity/agent-ux-parity.md, Composer "Model / effort / read-only": the tab's own
		// pills reach the turn in every mode. Local and SSH spawn with them; the hosted leg runs
		// the real sendHostedTurn() so the comparison is against what the host is sent.
		it("local, SSH, and hosted agents run the turn with the tab's model, effort, and read-only", async () => {
			const actual = await vi.importActual<typeof import('../../../renderer/services/hostedTurns')>(
				'../../../renderer/services/hostedTurns'
			);
			const federationAct = vi.fn().mockResolvedValue({
				ok: true,
				result: { kind: 'send', receipt: { status: 'started' } },
			});
			const maestro = window.maestro as unknown as Record<string, unknown>;
			maestro.federation = { act: federationAct };
			const settings: Array<{ model?: string; effort?: string; readOnly?: boolean }> = [];
			try {
				for (const [mode, fields] of modes) {
					vi.mocked(window.maestro.process.spawn).mockClear();
					federationAct.mockClear();
					const tab = createMockTab({
						customModel: 'opus',
						customEffort: 'high',
						readOnlyMode: true,
					});
					const { peer } = replacePeerAgents(
						createMirroredPeer({ peerId: 'build-box', remoteId: 'build-box', name: 'Box' }),
						[{ id: 'host-1', name: 'Docs', toolType: 'claude-code', aiTabs: [{ id: tab.id }] }],
						[],
						1
					);
					usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
					// Only the hosted send reaches this service. A once-implementation queued
					// for another mode is never consumed, and clearAllMocks() keeps it, so
					// it would run in place of the next test's own implementation.
					if (mode === 'hosted') {
						vi.mocked(sendHostedTurn).mockImplementationOnce(actual.sendHostedTurn);
					}
					const session = createMockSession({
						state: 'idle',
						aiTabs: [tab],
						activeTabId: tab.id,
						...fields,
					});
					const deps = createDeps({
						activeSession: session,
						sessionsRef: { current: [session] },
						inputValue: 'go',
					});
					const { result, unmount } = renderHook(() => useInputProcessing(deps));
					await act(async () => {
						await result.current.processInput();
					});
					unmount();
					if (mode === 'hosted') {
						expect(window.maestro.process.spawn, mode).not.toHaveBeenCalled();
						const sent = federationAct.mock.calls.find(([, , action]) => action.kind === 'send');
						const overrides = sent?.[2].overrides ?? {};
						settings.push({
							model: overrides.model,
							effort: overrides.effort,
							readOnly: overrides.readOnly,
						});
					} else {
						const spawn = vi.mocked(window.maestro.process.spawn).mock.calls[0][0];
						settings.push({
							model: spawn.sessionCustomModel,
							effort: spawn.sessionCustomEffort,
							readOnly: spawn.readOnlyMode,
						});
					}
				}
			} finally {
				delete maestro.federation;
				usePeerMirrorStore.setState({ peers: {} } as never);
			}
			// The real service was used up here: none of it is left for a later test.
			expect(vi.mocked(sendHostedTurn).getMockImplementation()).not.toBe(actual.sendHostedTurn);
			expect(settings[0]).toEqual({ model: 'opus', effort: 'high', readOnly: true });
			expect(settings[1]).toEqual(settings[0]);
			expect(settings[2]).toEqual(settings[0]);
		});

		// Parity round 3, N6: Up arrow recalls a sent message in every mode.
		it('local, SSH, and hosted agents add a sent message to Up-arrow recall', async () => {
			const actual = await vi.importActual<typeof import('../../../renderer/services/hostedTurns')>(
				'../../../renderer/services/hostedTurns'
			);
			const maestro = window.maestro as unknown as Record<string, unknown>;
			maestro.federation = {
				act: vi.fn().mockResolvedValue({
					ok: true,
					result: { kind: 'send', receipt: { status: 'started' } },
				}),
			};
			const recalls: Array<string[] | undefined> = [];
			try {
				for (const [mode, fields] of modes) {
					const tab = createMockTab();
					const { peer } = replacePeerAgents(
						createMirroredPeer({ peerId: 'build-box', remoteId: 'build-box', name: 'Box' }),
						[{ id: 'host-1', name: 'Docs', toolType: 'claude-code', aiTabs: [{ id: tab.id }] }],
						[],
						1
					);
					usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
					if (mode === 'hosted') {
						vi.mocked(sendHostedTurn).mockImplementationOnce(actual.sendHostedTurn);
					}
					const session = createMockSession({
						state: 'idle',
						aiTabs: [tab],
						activeTabId: tab.id,
						aiCommandHistory: ['earlier'],
						...fields,
					});
					const deps = createDeps({
						activeSession: session,
						sessionsRef: { current: [session] },
						inputValue: '  Fix the login bug  ',
					});
					const { result, unmount } = renderHook(() => useInputProcessing(deps));
					await act(async () => {
						await result.current.processInput();
					});
					unmount();
					recalls.push(
						useSessionStore.getState().sessions.find((s) => s.id === session.id)?.aiCommandHistory
					);
				}
			} finally {
				delete maestro.federation;
				usePeerMirrorStore.setState({ peers: {} } as never);
			}
			expect(recalls[0]).toEqual(['earlier', 'Fix the login bug']);
			expect(recalls[1]).toEqual(recalls[0]);
			expect(recalls[2]).toEqual(recalls[0]);
		});

		// Parity round 3, N1: a hosted tab is named from its first message as a local and an SSH
		// tab are, through the same namer, and the name reaches the host tab.
		it('local, SSH, and hosted agents name a new tab from its first message', async () => {
			const actual = await vi.importActual<typeof import('../../../renderer/services/hostedTurns')>(
				'../../../renderer/services/hostedTurns'
			);
			const federationAct = vi.fn(
				async (_peer: string, _agent: string, action: { kind: string }) =>
					action.kind === 'send'
						? { ok: true, result: { kind: 'send', receipt: { status: 'started' } } }
						: { ok: true, result: { kind: action.kind } }
			);
			const generateTabName = vi.fn().mockResolvedValue('Login Bug Fix');
			const maestro = window.maestro as unknown as Record<string, unknown>;
			maestro.federation = { act: federationAct };
			maestro.tabNaming = { generateTabName };
			useSettingsStore.setState({ automaticTabNamingEnabled: true } as never);
			const names: Array<{ name: string | null; asked: string; hostRename?: unknown }> = [];
			try {
				for (const [mode, fields] of modes) {
					federationAct.mockClear();
					generateTabName.mockClear();
					const tab = createMockTab({ name: null, agentSessionId: null });
					const { peer } = replacePeerAgents(
						createMirroredPeer({ peerId: 'build-box', remoteId: 'build-box', name: 'Box' }),
						[{ id: 'host-1', name: 'Docs', toolType: 'claude-code', aiTabs: [{ id: tab.id }] }],
						[],
						1
					);
					usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
					if (mode === 'hosted') {
						vi.mocked(sendHostedTurn).mockImplementationOnce(actual.sendHostedTurn);
					}
					const session = createMockSession({
						state: 'idle',
						aiTabs: [tab],
						activeTabId: tab.id,
						...fields,
					});
					const deps = createDeps({
						activeSession: session,
						sessionsRef: { current: [session] },
						inputValue: 'Fix the login bug',
					});
					const { result, unmount } = renderHook(() => useInputProcessing(deps));
					await act(async () => {
						await result.current.processInput();
					});
					unmount();
					const named = useSessionStore
						.getState()
						.sessions.find((s) => s.id === session.id)
						?.aiTabs.find((t) => t.id === tab.id);
					names.push({
						name: named?.name ?? null,
						asked: generateTabName.mock.calls[0]?.[0]?.userMessage,
					});
					if (mode === 'hosted') {
						expect(
							federationAct.mock.calls.map(([, , action]) => action),
							mode
						).toContainEqual({ kind: 'rename-tab', tabId: tab.id, name: 'Login Bug Fix' });
					}
				}
			} finally {
				delete maestro.federation;
				usePeerMirrorStore.setState({ peers: {} } as never);
			}
			expect(names[0]).toEqual({ name: 'Login Bug Fix', asked: 'Fix the login bug' });
			expect(names[1]).toEqual(names[0]);
			expect(names[2]).toEqual(names[0]);
		});

		// docs/parity/agent-ux-parity.md, Composer "Repeat-submit guard": a second Enter that
		// lands while the first send is still in flight is ignored the same way in every mode.
		it('local, SSH, and hosted agents send a message once when Enter lands twice in flight', async () => {
			const deliveries: number[] = [];
			for (const [mode, fields] of modes) {
				vi.mocked(window.maestro.process.spawn).mockClear();
				vi.mocked(sendHostedTurn).mockClear();
				// Hold the first send open: the local ownership probe, or the host round trip.
				let release!: () => void;
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				vi.mocked(window.maestro.process.getActiveProcesses).mockReturnValue(
					gate.then(() => []) as never
				);
				vi.mocked(sendHostedTurn).mockReturnValue(
					gate.then(() => ({ status: 'started' as const }))
				);
				const session = createMockSession({ state: 'idle', ...fields });
				const images = ['data:image/png;base64,AAAA'];
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					inputValue: 'look at this',
					// Not re-rendered between the presses: both read the same draft and images.
					stagedImages: images,
				});
				const { result, unmount } = renderHook(() => useInputProcessing(deps));
				let first!: Promise<void>;
				let second!: Promise<void>;
				act(() => {
					first = result.current.processInput();
					second = result.current.processInput();
				});
				await act(async () => {
					release();
					await Promise.all([first, second]);
				});
				unmount();
				deliveries.push(
					mode === 'hosted'
						? vi.mocked(sendHostedTurn).mock.calls.length
						: vi.mocked(window.maestro.process.spawn).mock.calls.length
				);
			}
			expect(deliveries).toEqual([1, 1, 1]);
			vi.mocked(window.maestro.process.getActiveProcesses).mockResolvedValue([]);
		});
	});

	describe('override input value', () => {
		it('uses overrideInputValue when provided', async () => {
			vi.useFakeTimers();
			const customCommands: CustomAICommand[] = [
				{ id: 'commit', command: '/commit', description: 'Commit', prompt: 'Commit.' },
			];
			const deps = createDeps({
				inputValue: 'ignored input',
				customAICommands: customCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput('/commit'); // Override
			});

			// Should match the override value, not the inputValue - and the draft
			// it never read stays in the composer.
			expect(mockSetInputValue).not.toHaveBeenCalledWith('');
			vi.useRealTimers();
		});

		it('leaves the draft text and staged images alone (replay)', async () => {
			const deps = createDeps({
				inputValue: 'my unsent draft',
				stagedImages: ['data:image/png;base64,DRAFT'],
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput('replayed message', {
					sessionId: 'session-1',
					tabId: 'tab-1',
					images: [],
				});
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnArg = vi.mocked(window.maestro.process.spawn).mock.calls[0][0];
			expect(spawnArg.prompt).toContain('replayed message');
			expect(spawnArg.prompt).not.toContain('my unsent draft');
			expect(spawnArg.images ?? []).toEqual([]);
			// The clear that follows the async process probe must not reach the draft.
			expect(mockSetInputValue).not.toHaveBeenCalled();
			expect(mockSetStagedImages).not.toHaveBeenCalled();
			expect(mockSyncAiInputToSession).not.toHaveBeenCalledWith('', expect.anything());
		});

		it('does not borrow the draft staged images when none are passed', async () => {
			const deps = createDeps({
				inputValue: '',
				stagedImages: ['data:image/png;base64,DRAFT'],
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput('macro prompt');
			});

			const spawnArg = vi.mocked(window.maestro.process.spawn).mock.calls[0][0];
			expect(spawnArg.images ?? []).toEqual([]);
			expect(mockSetStagedImages).not.toHaveBeenCalled();
		});

		it('sends to the agent even while the composer is in command mode', async () => {
			const deps = createDeps({
				inputValue: 'git status',
				isCommandMode: () => 'shell',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput('replayed message');
			});

			expect(dispatchShellCommand).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).toHaveBeenCalled();
			expect(mockSetInputValue).not.toHaveBeenCalled();
		});
	});

	describe('Design Mode chips', () => {
		// A chip owns its screenshot; the staged images strip never holds it.
		const SHOT_A = 'data:image/png;base64,CHIPA';
		const SHOT_B = 'maestro-image://store/chip-b.png';
		const PASTED = 'data:image/png;base64,PASTED';

		/** An idle session whose active tab has `picks` staged. */
		const sessionWithChips = (
			picks: ReturnType<typeof createMockDesignPick>[],
			overrides: Partial<Session> = {}
		) => {
			const tab = createMockTab({ stagedDesignPicks: picks });
			return createMockSession({ aiTabs: [tab], activeTabId: tab.id, ...overrides });
		};
		const chip = (id: string, overrides: Parameters<typeof createMockDesignPick>[0] = {}) =>
			createMockDesignPick({ id, text: `BLOCK ${id}`, ...overrides });
		const liveTab = () => useSessionStore.getState().sessions[0].aiTabs[0];
		const liveChipIds = () => (liveTab().stagedDesignPicks ?? []).map((pick) => pick.id);
		const userLogs = () => liveTab().logs.filter((log) => log.source === 'user');
		const spawnArg = () => vi.mocked(window.maestro.process.spawn).mock.calls[0][0];

		it('sends a draft that holds only chips, as their blocks and screenshots', async () => {
			const session = sessionWithChips([
				chip('a', { note: 'Make it blue', screenshot: SHOT_A }),
				chip('b'),
			]);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: '',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			const message = 'BLOCK a\n\nMake it blue\n\nBLOCK b';
			expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1);
			expect(spawnArg().prompt).toContain(message);
			expect(spawnArg().images).toEqual([SHOT_A]);
			// The transcript shows what the agent received.
			expect(userLogs().at(-1)).toMatchObject({ text: message, images: [SHOT_A] });
			// Taken off the tab with the rest of the composer.
			expect(liveChipIds()).toEqual([]);
		});

		it('puts the blocks before the typed text, and the screenshots after the staged images', async () => {
			const session = sessionWithChips([
				chip('a', { screenshot: SHOT_A }),
				chip('b', { screenshot: SHOT_B }),
			]);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'Fix both',
				stagedImages: [PASTED],
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(spawnArg().prompt).toContain('BLOCK a\n\nBLOCK b\n\nFix both');
			expect(spawnArg().images).toEqual([PASTED, SHOT_A, SHOT_B]);
			expect(mockSetStagedImages).toHaveBeenCalledWith([]);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(liveChipIds()).toEqual([]);
		});

		it('queues the expanded message and its images when the agent is busy', async () => {
			const session = sessionWithChips([chip('a', { note: 'Tighter', screenshot: SHOT_A })], {
				state: 'busy',
			});
			session.aiTabs[0].state = 'busy';
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'after this lands',
				stagedImages: [PASTED],
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const [live] = useSessionStore.getState().sessions;
			expect(live.executionQueue).toHaveLength(1);
			expect(live.executionQueue[0]).toMatchObject({
				type: 'message',
				text: 'BLOCK a\n\nTighter\n\nafter this lands',
				images: [PASTED, SHOT_A],
			});
			expect(liveChipIds()).toEqual([]);
		});

		it('records the typed text in the recall history, and nothing for a chips-only send', async () => {
			const session = sessionWithChips([chip('a')]);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'Make it pop',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			expect(useSessionStore.getState().sessions[0].aiCommandHistory).toEqual(['Make it pop']);

			const chipsOnly = sessionWithChips([chip('b')]);
			const chipsOnlyDeps = createDeps({
				activeSession: chipsOnly,
				sessionsRef: { current: [chipsOnly] },
				inputValue: '',
			});
			const second = renderHook(() => useInputProcessing(chipsOnlyDeps));
			await act(async () => {
				await second.result.current.processInput();
			});
			expect(useSessionStore.getState().sessions[0].aiCommandHistory ?? []).toEqual([]);
		});

		it("resolves @mentions in a chip's note, which never leads the message", async () => {
			// The note is the user's words, so its mention is planned, as the drain
			// and a queue edit plan it. The chip still comes first, so the note's
			// `@Backend` is not a leading mention that would silence this agent.
			const onPlanCrossAgentMentions = vi.fn().mockReturnValue(null);
			const session = sessionWithChips([
				chip('a', { text: 'BLOCK a with @Frontend', note: '@Backend check spacing' }),
			]);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: '',
				onPlanCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(onPlanCrossAgentMentions).toHaveBeenCalledWith(
				'(Design Mode pick)\n\n@Backend check spacing',
				session,
				session.activeTabId
			);
		});

		it('resolves @mentions from the typed text and hands the consult the whole message', async () => {
			// A chip's page content must not reach the mention resolver, and a typed
			// leading mention stays at the front of the message it addresses.
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['backend'], suppressLocal: true });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = sessionWithChips([
				chip('a', { text: 'BLOCK a with @Frontend in the page', screenshot: SHOT_A }),
			]);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: '@Backend is this accessible?',
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(onPlanCrossAgentMentions).toHaveBeenCalledWith(
				'@Backend is this accessible?\n\n(Design Mode pick)',
				session,
				session.activeTabId
			);
			const message = '@Backend is this accessible?\n\nBLOCK a with @Frontend in the page';
			expect(onDispatchCrossAgentMentions).toHaveBeenCalledWith(
				expect.objectContaining({ targetSessionIds: ['backend'] }),
				message,
				session,
				session.activeTabId,
				[SHOT_A]
			);
			expect(userLogs().at(-1)?.text).toBe(message);
			expect(liveChipIds()).toEqual([]);
		});

		it('leaves the chips staged for a Maestro slash command, as it does staged images', async () => {
			const session = sessionWithChips([chip('a')]);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: '/history',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockOnHistoryCommand).toHaveBeenCalledTimes(1);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(mockSetStagedImages).not.toHaveBeenCalled();
			expect(liveChipIds()).toEqual(['a']);
		});

		it('leaves the chips staged when the draft is a shell command, and runs nothing for chips alone', async () => {
			const session = sessionWithChips([chip('a')]);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'git status',
				isCommandMode: () => 'shell',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(vi.mocked(dispatchShellCommand).mock.calls[0][0]).toMatchObject({
				command: 'git status',
			});
			expect(liveChipIds()).toEqual(['a']);

			// A shell prompt holding nothing typed: chips are not a command line.
			vi.mocked(dispatchShellCommand).mockClear();
			const emptyDeps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: '',
				isCommandMode: () => 'shell',
			});
			const second = renderHook(() => useInputProcessing(emptyDeps));
			await act(async () => {
				await second.result.current.processInput();
			});
			expect(dispatchShellCommand).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(liveChipIds()).toEqual(['a']);
		});

		it('never reads or takes the chips for a send that does not come from the composer', async () => {
			const session = sessionWithChips([chip('a', { screenshot: SHOT_A })]);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'my unsent draft',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput('replayed message');
			});

			expect(spawnArg().prompt).toContain('replayed message');
			expect(spawnArg().prompt).not.toContain('BLOCK a');
			expect(spawnArg().images ?? []).toEqual([]);
			expect(liveChipIds()).toEqual(['a']);
		});

		it('sends the chips into an active wizard conversation', async () => {
			const onWizardSendMessage = vi.fn().mockResolvedValue(undefined);
			const session = sessionWithChips([chip('a', { screenshot: SHOT_A })]);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'Plan this screen',
				isWizardActive: true,
				onWizardSendMessage,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(onWizardSendMessage).toHaveBeenCalledWith('BLOCK a\n\nPlan this screen', [SHOT_A]);
			expect(liveChipIds()).toEqual([]);
		});

		it('sends a chip staged while the first send was in flight, instead of taking it for a repeat', async () => {
			let resolveProbe!: (value: []) => void;
			vi.mocked(window.maestro.process.getActiveProcesses).mockReturnValue(
				new Promise((resolve) => {
					resolveProbe = resolve;
				})
			);
			const session = sessionWithChips([chip('a')]);
			const composer = { draft: 'first' };
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				getInputValue: () => composer.draft,
				setInputValue: vi.fn((value: string) => {
					composer.draft = value;
				}),
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			let first!: Promise<void>;
			let second!: Promise<void>;
			act(() => {
				first = result.current.processInput();
			});
			// The first send took its chip before its probe went out.
			expect(liveChipIds()).toEqual([]);
			act(() => {
				updateAiTab(session.id, session.activeTabId, (tab) => ({
					...tab,
					stagedDesignPicks: [chip('b')],
				}));
				second = result.current.processInput();
			});
			await act(async () => {
				resolveProbe([]);
				await Promise.all([first, second]);
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1);
			expect(userLogs().map((log) => log.text)).toEqual(['BLOCK a\n\nfirst']);
			const [live] = useSessionStore.getState().sessions;
			expect(live.executionQueue.map((queued) => queued.text)).toEqual(['BLOCK b']);
			expect(liveChipIds()).toEqual([]);
		});
	});

	describe('active process reconciliation', () => {
		it('queues instead of replacing a live process when renderer state is stale idle', async () => {
			const session = createMockSession({ state: 'idle' });
			vi.mocked(window.maestro.process.getActiveProcesses).mockResolvedValue([
				{
					sessionId: `${session.id}-ai-${session.activeTabId}`,
					toolType: session.toolType,
					pid: 32828,
					cwd: session.cwd,
					isTerminal: false,
					isBatchMode: true,
					startTime: 1700000000000,
				},
			]);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'where is my answer',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(window.maestro.process.getActiveProcesses).toHaveBeenCalledWith({
				includeChildProcesses: false,
			});
			const updateSessions = mockSetSessions.mock.calls[0][0];
			const [updatedSession] = updateSessions([session]);
			expect(updatedSession.state).toBe('busy');
			expect(updatedSession.aiTabs[0].state).toBe('busy');
			expect(updatedSession.executionQueue).toHaveLength(1);
			expect(updatedSession.executionQueue[0].text).toBe('where is my answer');
		});

		it('queues when active process reconciliation fails', async () => {
			const readOnlyTab = createMockTab({ readOnlyMode: true });
			const session = createMockSession({
				state: 'idle',
				aiTabs: [readOnlyTab],
				activeTabId: readOnlyTab.id,
			});
			vi.mocked(window.maestro.process.getActiveProcesses).mockRejectedValue(
				new Error('process IPC unavailable')
			);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'preserve this message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const updateSessions = mockSetSessions.mock.calls[0][0];
			const [updatedSession] = updateSessions([session]);
			expect(updatedSession.state).toBe('idle');
			expect(updatedSession.aiTabs[0].state).toBe('idle');
			expect(updatedSession.executionQueue).toHaveLength(1);
			expect(updatedSession.executionQueue[0].text).toBe('preserve this message');
			expect(updatedSession.executionQueue[0].waitingForConnection).toBe(true);
		});

		it.each([false, true])(
			'keeps an unsubmitted Lite draft without a host queue item (mention-only: %s)',
			async (mentionOnly) => {
				const runtime = vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(true);
				try {
					let draft = 'preserve this unsent Lite message';
					const session = createMockSession({ state: 'idle' });
					vi.mocked(window.maestro.process.getActiveProcesses).mockRejectedValue(
						new Error('host connection is unavailable')
					);
					const deps = createDeps({
						activeSession: session,
						sessionsRef: { current: [session] },
						getInputValue: () => draft,
						setInputValue: (value) => {
							draft = value;
						},
						stagedImages: ['data:image/png;base64,unsent'],
						onPlanCrossAgentMentions: mentionOnly
							? () => ({ targetSessionIds: ['backend'], suppressLocal: true })
							: undefined,
					});
					const { result } = renderHook(() => useInputProcessing(deps));

					await act(async () => {
						await result.current.processInput();
					});

					expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
					expect(draft).toBe('preserve this unsent Lite message');
					expect(mockSetStagedImages).not.toHaveBeenCalled();
					expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				} finally {
					runtime.mockRestore();
				}
			}
		);

		it('keeps a new message behind an existing connection-held message', async () => {
			const session = createMockSession({
				state: 'idle',
				executionQueue: [
					{
						id: 'held-a',
						timestamp: 1,
						tabId: 'tab-1',
						type: 'message',
						text: 'A',
						waitingForConnection: true,
					},
				],
			});
			session.executionQueue[0].tabId = session.activeTabId;
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'B',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const [updated] = useSessionStore.getState().sessions;
			expect(updated.executionQueue.map((queued) => queued.text)).toEqual(['A', 'B']);
			expect(updated.executionQueue.every((queued) => queued.waitingForConnection)).toBe(true);

			const released = releaseConnectionHeldQueueItems(updated.executionQueue);
			const first = takeNextRunnableQueueItem(released);
			const second = takeNextRunnableQueueItem(first.remaining);
			expect([first.item?.text, second.item?.text]).toEqual(['A', 'B']);
		});

		it('holds a send to an agent still moved onto a host in the queue, and spawns nothing', async () => {
			// Hosting is off, so hostedTargetOf() answers nothing; the agent is on its way home.
			const session = createMockSession({
				state: 'idle',
				executionQueue: [],
				liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'run once I am home',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const [updated] = useSessionStore.getState().sessions;
			expect(updated.executionQueue.map((queued) => queued.text)).toEqual(['run once I am home']);
		});

		it('keeps queue order when reconciliation releases the hold during a new send', async () => {
			let resolveProbe!: (value: []) => void;
			vi.mocked(window.maestro.process.getActiveProcesses).mockReturnValue(
				new Promise((resolve) => {
					resolveProbe = resolve;
				})
			);
			const session = createMockSession({
				state: 'idle',
				executionQueue: [
					{
						id: 'held-a',
						timestamp: 1,
						tabId: 'tab-1',
						type: 'message',
						text: 'A',
						waitingForConnection: true,
					},
				],
			});
			session.executionQueue[0].tabId = session.activeTabId;
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'B',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			let send!: Promise<void>;
			act(() => {
				send = result.current.processInput();
			});
			act(() => {
				const [live] = useSessionStore.getState().sessions;
				useSessionStore
					.getState()
					.setSessions([
						{ ...live, executionQueue: releaseConnectionHeldQueueItems(live.executionQueue) },
					]);
				resolveProbe([]);
			});
			await act(async () => {
				await send;
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const [updated] = useSessionStore.getState().sessions;
			expect(updated.executionQueue.map((queued) => queued.text)).toEqual(['A', 'B']);
			const first = takeNextRunnableQueueItem(updated.executionQueue);
			const second = takeNextRunnableQueueItem(first.remaining);
			expect([first.item?.text, second.item?.text]).toEqual(['A', 'B']);
		});

		it('stamps human composer sends as user turns', async () => {
			const session = createMockSession({ state: 'idle' });
			const deps = createDeps({ activeSession: session, inputValue: 'Read my mail' });
			const { result } = renderHook(() => useInputProcessing(deps));
			await act(async () => {
				await result.current.processInput();
			});
			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ querySource: 'user' })
			);
		});

		it.each(['idle', 'busy'] as const)(
			'preserves automatic context provenance when the tab is %s',
			async (state) => {
				const session = createMockSession({ state });
				if (state === 'busy') {
					vi.mocked(window.maestro.process.getActiveProcesses).mockResolvedValue([
						{
							sessionId: `${session.id}-ai-${session.activeTabId}`,
							toolType: session.toolType,
							pid: 32828,
							cwd: session.cwd,
							isTerminal: false,
							isBatchMode: true,
							startTime: 1700000000000,
						},
					]);
				}
				const deps = createDeps({ activeSession: session, inputValue: 'Transferred context' });
				const { result } = renderHook(() => useInputProcessing(deps));
				await act(async () => {
					await result.current.processInput(undefined, { querySource: 'auto' });
				});
				if (state === 'idle') {
					expect(window.maestro.process.spawn).toHaveBeenCalledWith(
						expect.objectContaining({ querySource: 'auto' })
					);
				} else {
					expect(window.maestro.process.spawn).not.toHaveBeenCalled();
					expect(useSessionStore.getState().sessions[0].executionQueue[0].querySource).toBe('auto');
				}
			}
		);

		it('re-queues the message when the spawn collides with a live turn', async () => {
			// "Agent process already running" means the tab was mid-turn when this
			// dispatch landed - the provider never saw the message. Dropping it is
			// how one stalled phone socket destroyed 34 of 35 messages and left
			// nothing but red system lines behind.
			const session = createMockSession({ state: 'idle' });
			vi.mocked(window.maestro.process.spawn).mockRejectedValue(
				new Error(agentAlreadyRunningMessage(`${session.id}-ai-${session.activeTabId}`))
			);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'do not lose me',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
				// The spawn runs in a fire-and-forget IIFE; let its rejection settle.
				await Promise.resolve();
				await Promise.resolve();
			});

			const [live] = useSessionStore.getState().sessions;
			expect(live.executionQueue).toHaveLength(1);
			expect(live.executionQueue[0].text).toBe('do not lose me');
			expect(live.executionQueue[0].querySource).toBe('user');
			// A collision leaves the busy state alone: a live process is still
			// streaming into that tab, and clearing it told every busy-based rule in
			// the app that the agent was free.
			expect(live.aiTabs[0].state).toBe('busy');
			expect(live.state).toBe('busy');
			expect(
				live.aiTabs[0].logs.some((log) => log.text?.includes('Failed to spawn agent process'))
			).toBe(false);
		});

		it('still reports a genuine spawn failure and frees the tab', async () => {
			// The other half of the branch: nothing is running, so the tab must be
			// released and the user told, rather than silently re-queued forever.
			const session = createMockSession({ state: 'idle' });
			vi.mocked(window.maestro.process.spawn).mockRejectedValue(new Error('ENOENT: claude'));
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'this one really failed',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
				await Promise.resolve();
				await Promise.resolve();
			});

			const [live] = useSessionStore.getState().sessions;
			expect(live.executionQueue).toHaveLength(0);
			expect(live.aiTabs[0].state).toBe('idle');
			expect(
				live.aiTabs[0].logs.some((log) => log.text?.includes('Failed to spawn agent process'))
			).toBe(true);
		});

		it('settles the tab with the refusal when the spawn is refused before it starts', async () => {
			// An SSH remote that does not resolve: main returns success:false and
			// starts no process, so no exit ever settles the tab. It stayed Thinking
			// until Stop.
			const session = createMockSession({ state: 'idle' });
			vi.mocked(window.maestro.process.spawn).mockResolvedValue({
				success: false,
				pid: 0,
				error: 'SSH remote "durable" could not be resolved',
			} as never);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'refused before it starts',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
				await Promise.resolve();
				await Promise.resolve();
			});

			const [live] = useSessionStore.getState().sessions;
			expect(live.aiTabs[0].state).toBe('idle');
			expect(
				live.aiTabs[0].logs.some((log) =>
					log.text?.includes(
						'Failed to spawn agent process - SSH remote "durable" could not be resolved'
					)
				)
			).toBe(true);
		});

		describe('a send the bridge refused while reconnecting (#2306)', () => {
			// The exact error the web-desktop shim throws for any invoke made while
			// its socket reconnects: the host never received the spawn.
			const reconnectingError = () =>
				new BridgeTransportError(
					'Not submitted: reconnecting to the host. Your current work is retained.',
					'BRIDGE_RECONNECTING',
					'not-sent',
					'process:spawn'
				);

			const sendWhileReconnecting = async (error: Error, otherTabBusy = false) => {
				const busyTab = createMockTab({ id: 'tab-other', state: 'busy', thinkingStartTime: 1 });
				const base = createMockSession({ state: 'idle' });
				// A read-only send spawns beside another tab's live turn (a write
				// would queue behind it before reaching the spawn).
				const session = otherTabBusy
					? {
							...base,
							state: 'busy' as const,
							busySource: 'ai' as const,
							aiTabs: [{ ...base.aiTabs[0], readOnlyMode: true }, busyTab],
						}
					: base;
				vi.mocked(window.maestro.process.spawn).mockRejectedValue(error);
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					inputValue: 'sent from a phone on cellular',
				});
				const reconcile = vi.fn();
				window.addEventListener(WEB_BRIDGE_RECONCILE_EVENT, reconcile);
				const { result } = renderHook(() => useInputProcessing(deps));
				try {
					await act(async () => {
						await result.current.processInput();
						await Promise.resolve();
						await Promise.resolve();
					});
				} finally {
					window.removeEventListener(WEB_BRIDGE_RECONCILE_EVENT, reconcile);
				}
				return { live: useSessionStore.getState().sessions[0], session, reconcile };
			};

			it('queues the message until reconnected instead of writing a spawn error', async () => {
				const { live, session, reconcile } = await sendWhileReconnecting(reconnectingError());

				// Quiet: no red "Failed to spawn" line for a message that is simply waiting.
				const tab = live.aiTabs.find((t) => t.id === session.activeTabId)!;
				expect(tab.logs.some((log) => log.text?.includes('Failed to spawn agent process'))).toBe(
					false
				);
				// Held for the reconnect, in its "waiting for connection" state.
				expect(live.executionQueue).toHaveLength(1);
				expect(live.executionQueue[0]).toMatchObject({
					text: 'sent from a phone on cellular',
					tabId: session.activeTabId,
					waitingForConnection: true,
				});
				// The card the send drew is taken back: the queued item draws its own
				// when it runs, so the message is never shown twice.
				expect(tab.logs.some((log) => log.text === 'sent from a phone on cellular')).toBe(false);
				// Nothing spawned, so nothing is Thinking.
				expect(tab.state).toBe('idle');
				expect(tab.thinkingStartTime).toBeUndefined();
				expect(live.state).toBe('idle');
				// The reconnect reconcile releases the hold (releaseConnectionHeldQueueItems).
				expect(reconcile).toHaveBeenCalled();
				const released = releaseConnectionHeldQueueItems(live.executionQueue);
				expect(released[0].waitingForConnection).toBeUndefined();
			});

			it('settles only its own tab when another tab keeps the agent busy', async () => {
				const { live, session } = await sendWhileReconnecting(reconnectingError(), true);
				const tab = live.aiTabs.find((t) => t.id === session.activeTabId)!;
				expect(tab.state).toBe('idle');
				expect(live.aiTabs.find((t) => t.id === 'tab-other')?.state).toBe('busy');
				expect(live.state).toBe('busy');
				expect(live.executionQueue[0]?.waitingForConnection).toBe(true);
			});

			it('never replays a submission whose delivery is unknown', async () => {
				// Sent, then the socket died before the ack: the host may have spawned it.
				const { live, session } = await sendWhileReconnecting(
					new BridgeTransportError(
						'bridge disconnected: Submission uncertainty: connection lost before acknowledgement of process:spawn.',
						'BRIDGE_SUBMISSION_UNCERTAIN',
						'unknown',
						'process:spawn'
					)
				);
				expect(live.executionQueue).toHaveLength(0);
				const tab = live.aiTabs.find((t) => t.id === session.activeTabId)!;
				expect(tab.logs.some((log) => log.text?.includes('Failed to spawn agent process'))).toBe(
					true
				);
			});
		});

		it('a second send that resumes after the first queues instead of racing it', async () => {
			// The ownership probe is the only await between Enter and the busy-state
			// write, and everything after it is synchronous. N sends parked on a
			// stalled bridge all resume holding the PRE-await snapshot, which said
			// idle for every one of them - so without a live re-read all N skip the
			// queue and all N spawn, one wins, and the rest are refused.
			const session = createMockSession({ state: 'idle' });
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'first',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1);
			const [live] = useSessionStore.getState().sessions;
			expect(live.executionQueue).toHaveLength(1);
			expect(live.executionQueue[0].text).toBe('first');
			expect(live.executionQueue[0].querySource).toBe('user');
		});

		describe('repeat submit while the ownership probe is out', () => {
			// Field report: one message was sent AND queued. Two Enters 12ms apart
			// both read the same draft before a 135ms probe; the first sent it, the
			// second re-read the store, saw busy, and queued a copy.
			const pendingProbe = () => {
				let resolveProbe!: (value: []) => void;
				vi.mocked(window.maestro.process.getActiveProcesses).mockReturnValue(
					new Promise((resolve) => {
						resolveProbe = resolve;
					})
				);
				return () => resolveProbe([]);
			};
			// A live composer: the draft the hook reads is whatever it last wrote.
			const liveComposer = (initial: string) => {
				const composer = { draft: initial };
				return {
					composer,
					getInputValue: () => composer.draft,
					setInputValue: vi.fn((value: string) => {
						composer.draft = value;
					}),
				};
			};
			const userLogs = () =>
				useSessionStore
					.getState()
					.sessions[0].aiTabs[0].logs.filter((log) => log.source === 'user')
					.map((log) => log.text);

			it('clears the composer before the probe, so a second Enter sends nothing', async () => {
				const resolveProbe = pendingProbe();
				const session = createMockSession({ state: 'idle' });
				const { composer, getInputValue, setInputValue } = liveComposer('only once');
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					getInputValue,
					setInputValue,
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				let first!: Promise<void>;
				let second!: Promise<void>;
				act(() => {
					first = result.current.processInput();
				});
				expect(composer.draft).toBe('');
				act(() => {
					second = result.current.processInput();
				});
				await act(async () => {
					resolveProbe();
					await Promise.all([first, second]);
				});

				expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1);
				const [live] = useSessionStore.getState().sessions;
				expect(live.executionQueue).toHaveLength(0);
				expect(userLogs()).toEqual(['only once']);
			});

			it('ignores a repeat that still holds the same staged images from a stale render', async () => {
				const resolveProbe = pendingProbe();
				const session = createMockSession({ state: 'idle' });
				const images = ['data:image/png;base64,AAAA'];
				const { getInputValue, setInputValue } = liveComposer('look at this');
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					getInputValue,
					setInputValue,
					// Not re-rendered between the two presses, so both calls close
					// over the same staged-images array.
					stagedImages: images,
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				let first!: Promise<void>;
				let second!: Promise<void>;
				act(() => {
					first = result.current.processInput();
					second = result.current.processInput();
				});
				await act(async () => {
					resolveProbe();
					await Promise.all([first, second]);
				});

				expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1);
				const [live] = useSessionStore.getState().sessions;
				expect(live.executionQueue).toHaveLength(0);
				expect(userLogs()).toEqual(['look at this']);
			});

			it('lets a NEW message typed during the probe through, queued behind the first', async () => {
				const resolveProbe = pendingProbe();
				const session = createMockSession({ state: 'idle' });
				const { composer, getInputValue, setInputValue } = liveComposer('A');
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					getInputValue,
					setInputValue,
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				let first!: Promise<void>;
				let second!: Promise<void>;
				act(() => {
					first = result.current.processInput();
				});
				composer.draft = 'B';
				act(() => {
					second = result.current.processInput();
				});
				await act(async () => {
					resolveProbe();
					await Promise.all([first, second]);
				});

				expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1);
				expect(userLogs()).toEqual(['A']);
				const [live] = useSessionStore.getState().sessions;
				expect(live.executionQueue.map((queued) => queued.text)).toEqual(['B']);
			});

			it.each([false, true])(
				'does not wipe a draft typed during readiness (remote: %s)',
				async (remote) => {
					const runtime = vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(remote);
					try {
						const resolveProbe = pendingProbe();
						const session = createMockSession({ state: 'idle' });
						const { composer, getInputValue, setInputValue } = liveComposer('sent');
						const deps = createDeps({
							activeSession: session,
							sessionsRef: { current: [session] },
							getInputValue,
							setInputValue,
						});
						const { result } = renderHook(() => useInputProcessing(deps));
						let send!: Promise<void>;
						act(() => {
							send = result.current.processInput();
						});
						composer.draft = 'still typing';
						await act(async () => {
							resolveProbe();
							await send;
						});
						expect(userLogs()).toEqual(['sent']);
						expect(composer.draft).toBe('still typing');
					} finally {
						runtime.mockRestore();
					}
				}
			);

			it.each(['tab', 'agent', 'edited', 'text', 'images'] as const)(
				'clears only the accepted original draft after switching (%s)',
				async (switchTo) => {
					const runtime = vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(true);
					try {
						const resolveProbe = pendingProbe();
						const images = ['data:image/png;base64,AAAA'];
						const submittedTab = createMockTab({
							id: 'submitted-tab',
							inputValue: 'sent',
							stagedImages: images,
						});
						const otherTab = createMockTab({ id: 'other-tab', inputValue: 'other draft' });
						const session = createMockSession({
							id: 'sending-agent',
							state: 'idle',
							aiTabs: [submittedTab, otherTab],
							activeTabId: submittedTab.id,
						});
						const { composer, getInputValue, setInputValue } = liveComposer('sent');
						const deps = createDeps({
							activeSession: session,
							activeSessionId: session.id,
							sessionsRef: { current: [session] },
							getInputValue,
							setInputValue,
							stagedImages: images,
						});
						const { result } = renderHook(() => useInputProcessing(deps));
						let send!: Promise<void>;
						act(() => {
							send = result.current.processInput();
						});
						const editedText = switchTo === 'edited' || switchTo === 'text';
						const editedImages = switchTo === 'edited' || switchTo === 'images';
						const switched = {
							...session,
							activeTabId: otherTab.id,
							aiTabs: [
								{
									...submittedTab,
									inputValue: editedText ? 'new original draft' : submittedTab.inputValue,
									stagedImages: editedImages ? ['data:image/png;base64,BBBB'] : [...images],
								},
								otherTab,
							],
						};
						const otherAgent = createMockSession({
							id: 'other-agent',
							aiTabs: [otherTab],
							activeTabId: otherTab.id,
						});
						act(() =>
							useSessionStore.setState({
								sessions: switchTo === 'agent' ? [session, otherAgent] : [switched],
								activeSessionId: switchTo === 'agent' ? otherAgent.id : session.id,
							})
						);
						composer.draft = 'other draft';
						await act(async () => {
							resolveProbe();
							await send;
						});
						const original = useSessionStore.getState().sessions[0].aiTabs[0];
						expect(original.inputValue).toBe(editedText ? 'new original draft' : '');
						expect(original.stagedImages).toEqual(
							editedImages ? ['data:image/png;base64,BBBB'] : []
						);
						expect(composer.draft).toBe('other draft');
						expect(mockSetStagedImages).not.toHaveBeenCalled();
						expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1);
					} finally {
						runtime.mockRestore();
					}
				}
			);
			it('releases the tab once the probe settles, so the next press sends normally', async () => {
				const session = createMockSession({ state: 'idle' });
				const { composer, getInputValue, setInputValue } = liveComposer('one');
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					getInputValue,
					setInputValue,
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput();
				});
				composer.draft = 'one';
				await act(async () => {
					await result.current.processInput();
				});

				// Same text, but sequential rather than overlapping: a deliberate
				// resend, queued behind the running turn rather than ignored.
				const [live] = useSessionStore.getState().sessions;
				expect(live.executionQueue.map((queued) => queued.text)).toEqual(['one']);
			});
		});

		it('keeps the submitted tab pinned when the active tab changes during reconciliation', async () => {
			const submittedTab = createMockTab({
				id: 'submitted-tab',
				agentSessionId: 'provider-session-submitted',
			});
			const switchedTab = createMockTab({
				id: 'switched-tab',
				agentSessionId: 'provider-session-switched',
			});
			const session = createMockSession({
				state: 'idle',
				aiTabs: [submittedTab, switchedTab],
				activeTabId: submittedTab.id,
			});
			const sessionsRef = { current: [session] };
			vi.mocked(window.maestro.process.getActiveProcesses).mockImplementation(async () => {
				sessionsRef.current = [{ ...session, activeTabId: switchedTab.id }];
				return [];
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef,
				inputValue: 'send this to the submitted tab',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: `${session.id}-ai-${submittedTab.id}`,
					agentSessionId: submittedTab.agentSessionId,
				})
			);
			const updateSessions = mockSetSessions.mock.calls[0][0];
			const [loggedSession] = updateSessions(sessionsRef.current);
			expect(
				loggedSession.aiTabs.find((tab: AITab) => tab.id === submittedTab.id)?.logs.at(-1)?.text
			).toBe('send this to the submitted tab');
			expect(
				loggedSession.aiTabs.find((tab: AITab) => tab.id === switchedTab.id)?.logs
			).toHaveLength(0);
		});
	});

	describe('Auto Run does not hijack the composer', () => {
		const runningBatchState: BatchRunState = {
			...defaultBatchState,
			isRunning: true,
		};

		afterEach(() => {
			useAutoRunSteeringStore.setState({ notes: {}, delivered: {} });
		});

		// Regression: a write-mode message typed during a run used to be swallowed
		// and re-routed into an Auto Run steering note, so a message addressed to
		// the agent silently meant something else. Steering is the Thought Stream's
		// Steer button now; the composer only ever talks to the agent.
		it('queues a write-mode message rather than parking it as a steering note', async () => {
			mockGetBatchState.mockReturnValue(runningBatchState);

			// Session state is irrelevant here: an Auto Run spawns its own isolated
			// process and never marks the session busy, so the queue decision keys
			// off the run, not the session.
			const session = createMockSession({ state: 'idle' });
			const deps = createDeps({
				activeSession: session,
				inputValue: 'change course',
				activeBatchRunState: runningBatchState,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(useAutoRunSteeringStore.getState().notes[session.id]).toBeUndefined();
			expect(mockSetSessions).toHaveBeenCalled();
			const updatedSessions = mockSetSessions.mock.calls[0][0]([session]);
			expect(updatedSessions[0].executionQueue[0].text).toBe('change course');
		});
	});

	describe('Queue Held (hold option)', () => {
		it('queues an idle pending tab before consuming its native context', async () => {
			const session = createMockSession({
				state: 'idle',
				customModel: 'opus',
				customEffort: 'high',
				aiTabs: [
					createMockTab({
						agentSessionId: null,
						providerSessions: { codex: { agentSessionId: 'source' } },
					}),
				],
			});
			const { result } = renderHook(() =>
				useInputProcessing(createDeps({ activeSession: session, inputValue: 'keep context' }))
			);
			await act(async () => {
				await result.current.processInput();
			});
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const [updated] = mockSetSessions.mock.calls[0][0]([session]);
			expect(updated.executionQueue[0]).toMatchObject({
				text: 'keep context',
				turnSettings: expect.objectContaining({
					provider: 'claude-code',
					model: 'opus',
					effort: 'high',
					runOn: { type: 'provider' },
				}),
			});
		});

		it('queues a message paused even when the agent is idle', async () => {
			const session = createMockSession({ state: 'idle' });
			const deps = createDeps({ activeSession: session, inputValue: 'later please' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { hold: true });
			});

			expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
			const updatedSessions = mockSetSessions.mock.calls[0][0]([session]);
			expect(updatedSessions[0].executionQueue).toHaveLength(1);
			expect(updatedSessions[0].executionQueue[0]).toMatchObject({
				text: 'later please',
				paused: true,
			});
		});

		it('leaves a plain queued message unpaused', async () => {
			const busySession = createMockSession({
				state: 'busy',
				aiTabs: [createMockTab({ state: 'busy' })],
			});
			const deps = createDeps({ activeSession: busySession, inputValue: 'next' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			const updatedSessions = mockSetSessions.mock.calls[0][0]([busySession]);
			expect(updatedSessions[0].executionQueue[0].paused).toBeUndefined();
		});
	});

	describe('Agent Resilience holds the composer', () => {
		// Regression: a quota wall used to eat a whole conversation. The failed turn
		// schedules a retry and leaves the tab IDLE, so every busy-based queue rule
		// said "send now"; each send burned against the same wall AND superseded the
		// pending retry (retryStore.noteDispatch), discarding the prompt it held.
		const holdTab = (sessionId: string, tabId: string): void => {
			useRetryStore.setState({
				retries: {
					[`${sessionId}:${tabId}`]: {
						sessionId,
						tabId,
						key: `${sessionId}:${tabId}`,
						outageId: 'outage-1',
						strategy: 'token-exhaustion',
						mode: 'resend',
						status: 'scheduled',
						attempt: 0,
						startedAt: Date.now(),
						nextRetryAt: Date.now() + 60_000,
						lastMessage: "You've hit your session limit",
					},
				},
			});
		};

		afterEach(() => {
			useRetryStore.setState({ retries: {}, outages: {} });
		});

		it('queues a message instead of dispatching into a tab held by a pending retry', async () => {
			const tab = createMockTab({ id: 'held-tab', state: 'idle' });
			const session = createMockSession({
				state: 'idle',
				aiTabs: [tab],
				activeTabId: 'held-tab',
			});
			holdTab(session.id, 'held-tab');

			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'second message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const updatedSessions = mockSetSessions.mock.calls[0][0]([session]);
			expect(updatedSessions[0].state).toBe('idle');
			expect(updatedSessions[0].executionQueue.length).toBe(1);
			expect(updatedSessions[0].executionQueue[0].text).toBe('second message');
		});

		it('holds even a forced-parallel send, since a provider wall is not tab busyness', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true });
			const tab = createMockTab({ id: 'held-tab', state: 'idle' });
			const session = createMockSession({
				state: 'idle',
				aiTabs: [tab],
				activeTabId: 'held-tab',
			});
			holdTab(session.id, 'held-tab');

			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'forced message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				// Two args, not three: the options bag is the SECOND parameter. Passing
				// it third silently dropped forceParallel, so this case used to assert
				// the retry hold against an ordinary send.
				await result.current.processInput(undefined, { forceParallel: true });
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const updatedSessions = mockSetSessions.mock.calls[0][0]([session]);
			expect(updatedSessions[0].executionQueue.length).toBe(1);
			expect(updatedSessions[0].executionQueue[0].text).toBe('forced message');
		});

		it('queues a slash command instead of spawning it immediately while held', async () => {
			const tab = createMockTab({ id: 'held-tab', state: 'idle' });
			const session = createMockSession({
				state: 'idle',
				aiTabs: [tab],
				activeTabId: 'held-tab',
			});
			holdTab(session.id, 'held-tab');

			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: '/test',
				customAICommands: [
					{ command: '/test', description: 'Test command', prompt: 'Do the thing' },
				] as CustomAICommand[],
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			await act(async () => {
				await Promise.resolve();
			});

			expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
			const queueCall = mockSetSessions.mock.calls.find(
				(call) => call[0]([session])[0].executionQueue.length > 0
			);
			expect(queueCall).toBeDefined();
			expect(queueCall![0]([session])[0].executionQueue[0].command).toBe('/test');
		});

		it('sends normally once the retry has cleared', async () => {
			const tab = createMockTab({ id: 'free-tab', state: 'idle' });
			const session = createMockSession({
				state: 'idle',
				aiTabs: [tab],
				activeTabId: 'free-tab',
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'after the wall',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			const queued = mockSetSessions.mock.calls.some(
				(call) => call[0]([session])[0].executionQueue.length > 0
			);
			expect(queued).toBe(false);
		});
	});

	describe('single-writer with orphaned (closed) tabs', () => {
		// Regression: Cmd+W on a running write tab parks it in orphanedThinkingTabs
		// and leaves a fresh idle aiTab while keeping the session busy. A new write
		// message must QUEUE (drain in the background when the orphan finishes), not
		// bypass the queue and spawn concurrently with the orphan. The bypass gate
		// previously scanned only aiTabs, so the invisible orphan writer let the new
		// message run immediately - two writers on one agent.
		it('queues a write message instead of bypassing while a busy orphan is still writing', async () => {
			const freshTab = createMockTab({ id: 'fresh', state: 'idle', readOnlyMode: false });
			const orphan = createMockTab({ id: 'orphan-1', state: 'busy', readOnlyMode: false });
			const session = createMockSession({
				state: 'busy',
				aiTabs: [freshTab],
				activeTabId: 'fresh',
				orphanedThinkingTabs: [orphan],
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'regular write message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Must queue, not spawn a concurrent writer.
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(mockSetSessions).toHaveBeenCalled();
			const setSessionsCall = mockSetSessions.mock.calls[0][0];
			const updatedSessions = setSessionsCall([session]);
			expect(updatedSessions[0].executionQueue.length).toBe(1);
			expect(updatedSessions[0].executionQueue[0].text).toBe('regular write message');
		});

		it('still bypasses the queue when the only busy orphan is read-only', async () => {
			// Read-only orphans don't hold the write slot, so a new write may run in
			// parallel (matches the existing all-busy-tabs-read-only bypass rule).
			const freshTab = createMockTab({ id: 'fresh', state: 'idle', readOnlyMode: false });
			const orphan = createMockTab({ id: 'orphan-ro', state: 'busy', readOnlyMode: true });
			const session = createMockSession({
				state: 'busy',
				aiTabs: [freshTab],
				activeTabId: 'fresh',
				orphanedThinkingTabs: [orphan],
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'regular write message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Bypass allowed: the write spawns immediately, nothing queued.
			expect(window.maestro.process.spawn).toHaveBeenCalled();
		});
	});

	describe('forced parallel execution', () => {
		it('queues with forceParallel flag when tab is busy', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true } as any);

			const busySession = createMockSession({
				state: 'busy',
				aiTabs: [createMockTab({ state: 'busy' })],
			});
			const deps = createDeps({
				activeSession: busySession,
				sessionsRef: { current: [busySession] },
				inputValue: 'forced message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { forceParallel: true });
			});

			// Should queue (tab is busy) but with forceParallel flag
			expect(mockSetSessions).toHaveBeenCalled();
			const setSessionsCall = mockSetSessions.mock.calls[0][0];
			const updatedSessions = setSessionsCall([busySession]);
			expect(updatedSessions[0].executionQueue.length).toBe(1);
			expect(updatedSessions[0].executionQueue[0].forceParallel).toBe(true);
		});

		it('sends immediately when tab is idle even if session is busy', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true } as any);

			// Session busy (another tab running), but active tab is idle
			const busySession = createMockSession({
				state: 'busy',
				aiTabs: [
					createMockTab({ id: 'tab-1', state: 'idle' }),
					createMockTab({ id: 'tab-2', state: 'busy' }),
				],
				activeTabId: 'tab-1',
			});
			const deps = createDeps({
				activeSession: busySession,
				sessionsRef: { current: [busySession] },
				inputValue: 'forced message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { forceParallel: true });
			});

			// Tab is idle - should send immediately, skipping cross-tab wait
			expect(window.maestro.process.spawn).toHaveBeenCalled();
		});

		it('sends immediately when forceParallel and AutoRun is active but tab is idle', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true } as any);

			const runningBatchState: BatchRunState = {
				...defaultBatchState,
				isRunning: true,
			};
			mockGetBatchState.mockReturnValue(runningBatchState);

			const session = createMockSession({ state: 'busy' });
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'forced during autorun',
				activeBatchRunState: runningBatchState,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { forceParallel: true });
			});

			// Tab is idle - should send immediately, skipping AutoRun wait
			expect(window.maestro.process.spawn).toHaveBeenCalled();
		});

		it('still queues when forceParallel is true but setting is disabled', async () => {
			useSettingsStore.setState({ forcedParallelExecution: false } as any);

			const busySession = createMockSession({
				state: 'busy',
				aiTabs: [createMockTab({ state: 'busy' })],
			});
			const deps = createDeps({
				activeSession: busySession,
				inputValue: 'should be queued',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { forceParallel: true });
			});

			// Should add to execution queue because setting is off
			expect(mockSetSessions).toHaveBeenCalled();
			const setSessionsCall = mockSetSessions.mock.calls[0][0];
			const updatedSessions = setSessionsCall([busySession]);
			expect(updatedSessions[0].executionQueue.length).toBe(1);
		});

		// "Always" force-send mode: resolveForceParallel() treats every send as
		// force-parallel, so callers no longer need to pass { forceParallel: true }.
		describe('always mode', () => {
			afterEach(() => {
				useSettingsStore.setState({ forcedParallelAlways: false } as any);
			});

			it('sends immediately without an explicit forceParallel option', async () => {
				useSettingsStore.setState({
					forcedParallelExecution: true,
					forcedParallelAlways: true,
				} as any);

				// Session busy (another tab running), but the active tab is idle.
				const busySession = createMockSession({
					state: 'busy',
					aiTabs: [
						createMockTab({ id: 'tab-1', state: 'idle' }),
						createMockTab({ id: 'tab-2', state: 'busy' }),
					],
					activeTabId: 'tab-1',
				});
				const deps = createDeps({
					activeSession: busySession,
					sessionsRef: { current: [busySession] },
					inputValue: 'always forced message',
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput();
				});

				expect(window.maestro.process.spawn).toHaveBeenCalled();
			});

			it('does not force-send when the master forcedParallelExecution gate is off', async () => {
				useSettingsStore.setState({
					forcedParallelExecution: false,
					forcedParallelAlways: true,
				} as any);

				const busySession = createMockSession({
					state: 'busy',
					aiTabs: [
						createMockTab({ id: 'tab-1', state: 'idle' }),
						createMockTab({ id: 'tab-2', state: 'busy' }),
					],
					activeTabId: 'tab-1',
				});
				const deps = createDeps({
					activeSession: busySession,
					sessionsRef: { current: [busySession] },
					inputValue: 'should not force send',
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput();
				});

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			});
		});

		it('queues normally when forceParallel is absent and session is busy', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true } as any);

			const busySession = createMockSession({
				state: 'busy',
				aiTabs: [createMockTab({ state: 'busy' })],
			});
			const deps = createDeps({
				activeSession: busySession,
				inputValue: 'regular message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(); // No forceParallel option
			});

			// Should queue normally
			expect(mockSetSessions).toHaveBeenCalled();
			const setSessionsCall = mockSetSessions.mock.calls[0][0];
			const updatedSessions = setSessionsCall([busySession]);
			expect(updatedSessions[0].executionQueue.length).toBe(1);
		});

		// Force Send replays a queued item by passing its images via options.images
		// (avoids a stale-closure race with stagedImages). These tests pin that
		// contract so the spawn payload actually carries the images.
		describe('options.images override (Force Send path)', () => {
			it('spawn payload includes images from options when text + image', async () => {
				useSettingsStore.setState({ forcedParallelExecution: true } as any);

				// Active tab idle, another tab busy - Force Send dispatches now.
				const session = createMockSession({
					state: 'busy',
					aiTabs: [
						createMockTab({ id: 'tab-1', state: 'idle' }),
						createMockTab({ id: 'tab-2', state: 'busy' }),
					],
					activeTabId: 'tab-1',
				});
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					inputValue: '', // input is empty - staged images must come from options
					stagedImages: [], // active tab has no staged images at click time
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				const queuedImage = 'data:image/png;base64,AAAA';

				await act(async () => {
					await result.current.processInput('look at this', {
						forceParallel: true,
						images: [queuedImage],
					});
				});

				expect(window.maestro.process.spawn).toHaveBeenCalled();
				const spawnArg = (window.maestro.process.spawn as ReturnType<typeof vi.fn>).mock
					.calls[0][0];
				expect(spawnArg.images).toEqual([queuedImage]);
				expect(spawnArg.prompt).toBe('look at this');
			});

			it('spawn payload includes images for image-only message (empty text)', async () => {
				useSettingsStore.setState({ forcedParallelExecution: true } as any);

				const session = createMockSession({
					state: 'busy',
					aiTabs: [
						createMockTab({ id: 'tab-1', state: 'idle' }),
						createMockTab({ id: 'tab-2', state: 'busy' }),
					],
					activeTabId: 'tab-1',
				});
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					inputValue: '',
					stagedImages: [],
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				const queuedImage = 'data:image/png;base64,BBBB';

				// Empty text + image-only - must not bail, must still spawn with images.
				await act(async () => {
					await result.current.processInput('', {
						forceParallel: true,
						images: [queuedImage],
					});
				});

				expect(window.maestro.process.spawn).toHaveBeenCalled();
				const spawnArg = (window.maestro.process.spawn as ReturnType<typeof vi.fn>).mock
					.calls[0][0];
				expect(spawnArg.images).toEqual([queuedImage]);
			});

			it('options.images takes precedence over stagedImages', async () => {
				useSettingsStore.setState({ forcedParallelExecution: true } as any);

				const session = createMockSession({
					state: 'busy',
					aiTabs: [
						createMockTab({ id: 'tab-1', state: 'idle' }),
						createMockTab({ id: 'tab-2', state: 'busy' }),
					],
					activeTabId: 'tab-1',
				});
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					inputValue: 'hello',
					// Tab has a different staged image - Force Send should use the
					// queued item's images, not whatever's currently staged on the tab.
					stagedImages: ['data:image/png;base64,STAGED'],
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				const queuedImage = 'data:image/png;base64,QUEUED';

				await act(async () => {
					await result.current.processInput('hello', {
						forceParallel: true,
						images: [queuedImage],
					});
				});

				const spawnArg = (window.maestro.process.spawn as ReturnType<typeof vi.fn>).mock
					.calls[0][0];
				expect(spawnArg.images).toEqual([queuedImage]);
				expect(spawnArg.images).not.toContain('data:image/png;base64,STAGED');
			});

			it('does not clear stagedImages when caller passes options.images', async () => {
				useSettingsStore.setState({ forcedParallelExecution: true } as any);

				const session = createMockSession({
					state: 'busy',
					aiTabs: [
						createMockTab({ id: 'tab-1', state: 'idle' }),
						createMockTab({ id: 'tab-2', state: 'busy' }),
					],
					activeTabId: 'tab-1',
				});
				const deps = createDeps({
					activeSession: session,
					sessionsRef: { current: [session] },
					inputValue: 'hi',
					stagedImages: ['data:image/png;base64,DRAFT'],
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput('hi', {
						forceParallel: true,
						images: ['data:image/png;base64,QUEUED'],
					});
				});

				// User's draft staged image must NOT be cleared by Force Send.
				expect(mockSetStagedImages).not.toHaveBeenCalledWith([]);
			});
		});

		afterEach(() => {
			useSettingsStore.setState({ forcedParallelExecution: false } as any);
		});
	});

	describe('flushBatchedUpdates', () => {
		it('calls flushBatchedUpdates before processing', async () => {
			const deps = createDeps({ inputValue: 'test message' });
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockFlushBatchedUpdates).toHaveBeenCalledTimes(1);
		});
	});

	describe('read-only mode suffix', () => {
		it('appends read-only instruction suffix when tab is in read-only mode', async () => {
			const readOnlyTab = createMockTab({ readOnlyMode: true });
			const session = createMockSession({
				aiTabs: [readOnlyTab],
				activeTabId: readOnlyTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'explain this code',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Verify spawn was called with the read-only suffix appended
			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = (window.maestro.process.spawn as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(spawnCall.prompt).toContain('explain this code');
			expect(spawnCall.prompt).toContain(
				'IMPORTANT: You are in read-only/plan mode. Do NOT write a plan file. Instead, return your plan directly to the user in beautiful markdown formatting.'
			);
			expect(spawnCall.readOnlyMode).toBe(true);
			expect(typeof spawnCall.transcriptBoundaryId).toBe('string');
			const recorded = mockSetSessions.mock.calls
				.map(([updater]) => (typeof updater === 'function' ? updater([session]) : updater))
				.flatMap((sessions) =>
					sessions.flatMap((agent: Session) => agent.aiTabs.flatMap((tab) => tab.logs))
				);
			expect(recorded).toContainEqual(
				expect.objectContaining({
					id: spawnCall.transcriptBoundaryId,
					source: 'user',
					text: 'explain this code',
				})
			);
		});

		it('appends read-only instruction suffix when Auto Run is active without worktree (read-only tab)', async () => {
			const runningBatchState: BatchRunState = {
				...defaultBatchState,
				isRunning: true,
				worktreeActive: false,
			};
			mockGetBatchState.mockReturnValue(runningBatchState);

			// Use a read-only tab so the message executes immediately (not queued)
			const readOnlyTab = createMockTab({ readOnlyMode: true });
			const session = createMockSession({
				aiTabs: [readOnlyTab],
				activeTabId: readOnlyTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'what does this function do',
				activeBatchRunState: runningBatchState,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Verify spawn was called with read-only suffix (Auto Run without worktree forces read-only)
			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = (window.maestro.process.spawn as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(spawnCall.prompt).toContain('what does this function do');
			expect(spawnCall.prompt).toContain('IMPORTANT: You are in read-only/plan mode');
			expect(spawnCall.readOnlyMode).toBe(true);
		});

		it('does NOT force read-only when Auto Run is active AND user force-sends (Cmd+Shift+Enter / Force Send)', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true } as any);

			const runningBatchState: BatchRunState = {
				...defaultBatchState,
				isRunning: true,
				worktreeActive: false,
			};
			mockGetBatchState.mockReturnValue(runningBatchState);

			// Idle write tab with an existing agent session so the prompt is sent verbatim.
			const writeTab = createMockTab({
				readOnlyMode: false,
				agentSessionId: 'existing-session-456',
				state: 'idle',
			});
			const session = createMockSession({
				aiTabs: [writeTab],
				activeTabId: writeTab.id,
				state: 'idle',
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'fix the migration',
				activeBatchRunState: runningBatchState,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput(undefined, { forceParallel: true });
			});

			// Auto Run normally forces read-only; Force Send must override that.
			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = (window.maestro.process.spawn as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(spawnCall.prompt).toBe('fix the migration');
			expect(spawnCall.prompt).not.toContain('read-only/plan mode');
			expect(spawnCall.readOnlyMode).toBeFalsy();

			useSettingsStore.setState({ forcedParallelExecution: false } as any);
			mockGetBatchState.mockReturnValue(defaultBatchState);
		});

		it('sends permissionMode "readonly" when Auto Run forces read-only despite tab permissionMode "full"', async () => {
			const runningBatchState: BatchRunState = {
				...defaultBatchState,
				isRunning: true,
				worktreeActive: false,
			};
			mockGetBatchState.mockReturnValue(runningBatchState);

			// Tab explicitly opts into full permissions, but Auto Run without a
			// worktree must still force the spawn config to readonly.
			const fullPermissionTab = createMockTab({ readOnlyMode: true, permissionMode: 'full' });
			const session = createMockSession({
				aiTabs: [fullPermissionTab],
				activeTabId: fullPermissionTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'what does this function do',
				activeBatchRunState: runningBatchState,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = (window.maestro.process.spawn as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(spawnCall.readOnlyMode).toBe(true);
			expect(spawnCall.permissionMode).toBe('readonly');
		});

		it('sends permissionMode "full" when tab permissionMode is "full" and Auto Run is not forcing read-only', async () => {
			// Use a tab WITH agentSessionId so the message sends immediately (not queued)
			const fullPermissionTab = createMockTab({
				readOnlyMode: false,
				permissionMode: 'full',
				agentSessionId: 'existing-session-789',
			});
			const session = createMockSession({
				aiTabs: [fullPermissionTab],
				activeTabId: fullPermissionTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'refactor this module',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = (window.maestro.process.spawn as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(spawnCall.permissionMode).toBe('full');
		});

		it('sends permissionMode "full" for a tab whose permissionMode was never set (matches the pill)', async () => {
			// The core drift bug: an unset permissionMode rendered "Full Access" in
			// the toolbar but previously spawned with an undefined permissionMode, so
			// buildAgentArgs withheld the bypass and the agent was silently denied.
			// resolveTabPermissionMode now maps unset -> 'full' on the spawn path too.
			const unsetTab = createMockTab({
				agentSessionId: 'existing-session-unset',
			});
			expect(unsetTab.permissionMode).toBeUndefined();
			const session = createMockSession({
				aiTabs: [unsetTab],
				activeTabId: unsetTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'run the build',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = vi.mocked(window.maestro.process.spawn).mock.calls[0][0];
			expect(spawnCall.permissionMode).toBe('full');
			expect(spawnCall.readOnlyMode).toBeFalsy();
		});

		it('sends permissionMode "standard" when tab permissionMode is "standard"', async () => {
			const standardTab = createMockTab({
				readOnlyMode: false,
				permissionMode: 'standard',
				agentSessionId: 'existing-session-standard',
			});
			const session = createMockSession({
				aiTabs: [standardTab],
				activeTabId: standardTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'refactor this module',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = (window.maestro.process.spawn as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(spawnCall.permissionMode).toBe('standard');
		});

		it('preserves Standard on image turns so main can refuse without escalating', async () => {
			const standardTab = createMockTab({
				permissionMode: 'standard',
				agentSessionId: 'opencode-session',
			});
			const session = createMockSession({
				toolType: 'opencode',
				aiTabs: [standardTab],
				activeTabId: standardTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'describe this image',
				stagedImages: ['data:image/png;base64,abc'],
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			const spawnCall = vi.mocked(window.maestro.process.spawn).mock.calls[0][0];
			expect(spawnCall.permissionMode).toBe('standard');
			expect(spawnCall.images).toEqual(['data:image/png;base64,abc']);
		});

		it('does not append read-only suffix when in normal write mode', async () => {
			// Use a tab WITH agentSessionId to skip system prompt prepending
			const writeTab = createMockTab({
				readOnlyMode: false,
				agentSessionId: 'existing-session-123',
			});
			const session = createMockSession({
				aiTabs: [writeTab],
				activeTabId: writeTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'fix this bug',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Verify spawn was called WITHOUT the read-only suffix
			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = (window.maestro.process.spawn as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(spawnCall.prompt).toBe('fix this bug');
			expect(spawnCall.prompt).not.toContain('read-only/plan mode');
			expect(spawnCall.readOnlyMode).toBeFalsy();
		});
	});

	describe('command history tracking', () => {
		it('adds slash command to aiCommandHistory', async () => {
			vi.useFakeTimers();
			const customCommands: CustomAICommand[] = [
				{ id: 'test', command: '/test', description: 'Test', prompt: 'Test prompt.' },
			];
			const session = createMockSession();
			const deps = createDeps({
				activeSession: session,
				inputValue: '/test',
				customAICommands: customCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Verify command history is updated
			expect(mockSetSessions).toHaveBeenCalled();
			const setSessionsCall = mockSetSessions.mock.calls[0][0];
			const updatedSessions = setSessionsCall([session]);
			expect(updatedSessions[0].aiCommandHistory).toContain('/test');
			vi.useRealTimers();
		});
	});

	describe('automatic tab naming', () => {
		const mockGenerateTabName = vi.fn();

		beforeEach(() => {
			mockGenerateTabName.mockClear();
			mockGenerateTabName.mockResolvedValue('Generated Tab Name');
			useSettingsStore.setState({ automaticTabNamingEnabled: true } as any);

			// Add tabNaming mock to window.maestro
			window.maestro = {
				...window.maestro,
				tabNaming: {
					generateTabName: mockGenerateTabName,
				},
			} as typeof window.maestro;
		});

		it('triggers tab naming for new AI session with text message', async () => {
			// Tab with no agentSessionId (new session) and no custom name
			const newTab = createMockTab({
				agentSessionId: null,
				name: null,
			});
			const session = createMockSession({
				aiTabs: [newTab],
				activeTabId: newTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'Help me implement a new feature',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should call generateTabName
			expect(mockGenerateTabName).toHaveBeenCalledTimes(1);
			expect(mockGenerateTabName).toHaveBeenCalledWith({
				userMessage: 'Help me implement a new feature',
				agentType: 'claude-code',
				cwd: '/test/project',
				sessionId: session.id,
				sessionSshRemoteConfig: undefined,
				// The agent the name is for, so main's hosted-launch check knows whose launch it is.
				ownerAgentId: 'session-1',
			});
		});

		it('names the tab from the typed text, not the Design Mode chips expanded around it', async () => {
			// A chip's block is page data; it would crowd the user's words out of
			// the namer's character budget.
			const newTab = createMockTab({
				agentSessionId: null,
				name: null,
				stagedDesignPicks: [createMockDesignPick({ text: 'Design Mode element from a page' })],
			});
			const session = createMockSession({ aiTabs: [newTab], activeTabId: newTab.id });
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'Make the signup button blue',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockGenerateTabName).toHaveBeenCalledTimes(1);
			expect(mockGenerateTabName).toHaveBeenCalledWith(
				expect.objectContaining({ userMessage: 'Make the signup button blue' })
			);
		});

		it('names a send of only chips from their blocks', async () => {
			const newTab = createMockTab({
				agentSessionId: null,
				name: null,
				stagedDesignPicks: [createMockDesignPick({ text: 'Design Mode element from a page' })],
			});
			const session = createMockSession({ aiTabs: [newTab], activeTabId: newTab.id });
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: '',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockGenerateTabName).toHaveBeenCalledWith(
				expect.objectContaining({ userMessage: 'Design Mode element from a page' })
			);
		});

		it('does not trigger tab naming when setting is disabled', async () => {
			const newTab = createMockTab({
				agentSessionId: null,
				name: null,
			});
			const session = createMockSession({
				aiTabs: [newTab],
				activeTabId: newTab.id,
			});
			useSettingsStore.setState({ automaticTabNamingEnabled: false } as any);
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'Help me with something',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should NOT call generateTabName
			expect(mockGenerateTabName).not.toHaveBeenCalled();
		});

		it('retries tab naming for existing session that still has no name', async () => {
			// An existing session whose first naming attempt failed/timed out: agentSessionId is
			// set but name is still null. Subsequent sends should keep retrying so the tab
			// isn't permanently stuck unnamed.
			const existingTab = createMockTab({
				agentSessionId: 'existing-session-123',
				name: null,
			});
			const session = createMockSession({
				aiTabs: [existingTab],
				activeTabId: existingTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'Follow up question',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockGenerateTabName).toHaveBeenCalledTimes(1);
		});

		it('does not trigger tab naming when a previous attempt is still in flight', async () => {
			const inFlightTab = createMockTab({
				agentSessionId: 'session-456',
				name: null,
				isGeneratingName: true,
			});
			const session = createMockSession({
				aiTabs: [inFlightTab],
				activeTabId: inFlightTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'Another message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockGenerateTabName).not.toHaveBeenCalled();
		});

		it('does not trigger tab naming when tab already has custom name', async () => {
			const namedTab = createMockTab({
				agentSessionId: null,
				name: 'My Custom Tab Name',
			});
			const session = createMockSession({
				aiTabs: [namedTab],
				activeTabId: namedTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'New message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should NOT call generateTabName when tab already has a name
			expect(mockGenerateTabName).not.toHaveBeenCalled();
		});

		it('does not trigger tab naming in terminal mode', async () => {
			const newTab = createMockTab({
				agentSessionId: null,
				name: null,
			});
			const session = createMockSession({
				inputMode: 'terminal',
				aiTabs: [newTab],
				activeTabId: newTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'ls -la',
				isAiMode: false,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should NOT call generateTabName in terminal mode
			expect(mockGenerateTabName).not.toHaveBeenCalled();
		});

		it('does not trigger tab naming for empty/whitespace-only message', async () => {
			const newTab = createMockTab({
				agentSessionId: null,
				name: null,
			});
			const session = createMockSession({
				aiTabs: [newTab],
				activeTabId: newTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: '',
				stagedImages: ['base64-image-data'], // Only images, no text
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should NOT call generateTabName for image-only messages
			expect(mockGenerateTabName).not.toHaveBeenCalled();
		});

		it('sets isGeneratingName flag while naming is in progress', async () => {
			// Use a promise that doesn't resolve immediately
			let resolveNaming: (value: string) => void;
			const namingPromise = new Promise<string>((resolve) => {
				resolveNaming = resolve;
			});
			mockGenerateTabName.mockReturnValue(namingPromise);

			const newTab = createMockTab({
				agentSessionId: null,
				name: null,
			});
			const session = createMockSession({
				aiTabs: [newTab],
				activeTabId: newTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'Test message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should have called setSessions to set isGeneratingName: true
			expect(mockSetSessions).toHaveBeenCalled();

			// Resolve the naming promise
			await act(async () => {
				resolveNaming!('Generated Name');
			});
		});

		it('uses quick-path naming for GitHub PR URLs without spawning agent', async () => {
			const newTab = createMockTab({
				agentSessionId: null,
				name: null,
			});
			const session = createMockSession({
				aiTabs: [newTab],
				activeTabId: newTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'https://github.com/RunMaestro/Maestro/pull/380 review this PR',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should NOT call generateTabName (quick-path handles it)
			expect(mockGenerateTabName).not.toHaveBeenCalled();

			// Should have called setSessions to set the name directly
			expect(mockSetSessions).toHaveBeenCalled();
		});

		it('uses quick-path naming for GitHub issue URLs without spawning agent', async () => {
			const newTab = createMockTab({
				agentSessionId: null,
				name: null,
			});
			const session = createMockSession({
				aiTabs: [newTab],
				activeTabId: newTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'thoughts on this issue? https://github.com/RunMaestro/Maestro/issues/381',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Should NOT call generateTabName (quick-path handles it)
			expect(mockGenerateTabName).not.toHaveBeenCalled();
		});

		it('handles tab naming failure gracefully', async () => {
			mockGenerateTabName.mockRejectedValue(new Error('Tab naming failed'));

			const newTab = createMockTab({
				agentSessionId: null,
				name: null,
			});
			const session = createMockSession({
				aiTabs: [newTab],
				activeTabId: newTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'Test message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			// Should not throw
			await act(async () => {
				await result.current.processInput();
			});

			// Tab naming was attempted
			expect(mockGenerateTabName).toHaveBeenCalled();
		});
	});

	describe('retry after agent error', () => {
		// Regression: on retry, thinking pill stayed hidden because session-level
		// agentError was still set. That pinned session.state to 'error' via the
		// `state === 'error' && agentError` branch in useAgentListeners (onExit:703,
		// onData:548), even though processInput flipped state to 'busy'.
		it('clears session and tab agent error state on AI retry', async () => {
			const priorError = {
				type: 'unknown' as const,
				message: 'Agent exited with code 143',
				timestamp: Date.now(),
				raw: 'Agent exited with code 143',
			};
			const erroredTab = createMockTab({
				state: 'idle',
				agentError: priorError,
			});
			const erroredSession = createMockSession({
				state: 'error',
				busySource: undefined,
				agentError: priorError,
				agentErrorTabId: erroredTab.id,
				agentErrorPaused: true,
				aiTabs: [erroredTab],
				activeTabId: erroredTab.id,
			});

			const deps = createDeps({
				activeSession: erroredSession,
				sessionsRef: { current: [erroredSession] },
				inputValue: 'retry after crash',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetSessions).toHaveBeenCalled();
			const updater = mockSetSessions.mock.calls[0][0];
			const [updated] = updater([erroredSession]);

			// Session transitions to busy with AI source - required by thinking pill
			expect(updated.state).toBe('busy');
			expect(updated.busySource).toBe('ai');
			// Prior error fields are wiped so late onAgentError/onExit branches
			// can't re-enter the 'error' state path
			expect(updated.agentError).toBeUndefined();
			expect(updated.agentErrorTabId).toBeUndefined();
			expect(updated.agentErrorPaused).toBe(false);
			// Active tab transitions to busy and its banner error is cleared too
			expect(updated.aiTabs[0].state).toBe('busy');
			expect(updated.aiTabs[0].agentError).toBeUndefined();
		});

		// Regression: a tab errored while another tab's message already waited in
		// the queue. The next send queued behind that item, and the queue never
		// drained because an agent in 'error' only drains once the error is
		// cleared - which only the banner's X did. Sending must clear it, as the
		// direct send above does.
		describe('a send queued behind earlier work', () => {
			const realClearAgentError = useAgentStore.getState().clearAgentError;
			const mockClearAgentError = vi.fn();

			beforeEach(() => {
				useAgentStore.setState({ clearAgentError: mockClearAgentError });
			});

			afterEach(() => {
				useAgentStore.setState({ clearAgentError: realClearAgentError });
			});

			const sendBehindQueuedWork = async (errorType: 'unknown' | 'rate_limited') => {
				const priorError = {
					type: errorType,
					message: 'Claude Code stopped with an error before finishing the turn.',
					timestamp: Date.now(),
					raw: '',
				};
				const waitingTab = createMockTab({ state: 'idle' });
				const erroredTab = createMockTab({ state: 'idle', agentError: priorError });
				const session = createMockSession({
					state: 'error',
					busySource: undefined,
					agentError: priorError,
					agentErrorTabId: erroredTab.id,
					agentErrorPaused: true,
					aiTabs: [waitingTab, erroredTab],
					activeTabId: erroredTab.id,
				});
				session.executionQueue = [
					{
						id: 'queued-earlier',
						timestamp: 1,
						tabId: waitingTab.id,
						type: 'message',
						text: 'sent while the other tab was busy',
					},
				];
				const deps = createDeps({
					activeSession: session,
					activeSessionId: session.id,
					sessionsRef: { current: [session] },
					inputValue: 'try again',
				});
				const { result } = renderHook(() => useInputProcessing(deps));

				await act(async () => {
					await result.current.processInput();
				});

				const [updated] = mockSetSessions.mock.calls[0][0]([session]);
				return { session, updated };
			};

			it('clears the error so the queue drains', async () => {
				const { session, updated } = await sendBehindQueuedWork('unknown');

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(updated.executionQueue.map((i: { id: string }) => i.id)).toEqual([
					'queued-earlier',
					expect.any(String),
				]);
				expect(updated.executionQueue[1].text).toBe('try again');
				expect(mockClearAgentError).toHaveBeenCalledWith(session.id);
			});

			it('leaves a provider-limit pause for the auto-resume coordinator', async () => {
				const { updated } = await sendBehindQueuedWork('rate_limited');

				expect(updated.executionQueue).toHaveLength(2);
				expect(mockClearAgentError).not.toHaveBeenCalled();
			});
		});
	});

	// Cross-agent @mention dispatch. `onPlanCrossAgentMentions` RESOLVES the
	// mentioned agents (it sends nothing) and reports whether the SOURCE agent's
	// own send should be suppressed - true when the message leads with an `@agent`
	// mention, so only the consulted agent(s) answer. The consult itself fires via
	// `onDispatchCrossAgentMentions`, and only when this message dispatches now: a
	// message that lands in the execution queue carries `crossAgentMention` and is
	// consulted at dequeue time instead.
	describe('cross-agent @mention dispatch', () => {
		// Parity M7: a hosted agent's `@mention` plans and consults on this machine, as a local
		// agent's does (the mentioned agent is in this machine's roster); only its turn goes to the
		// host, through this machine's queue (`sendTakenItemToHost()`, hostedQueuedTurn.test.ts).
		describe('in every mode (M7)', () => {
			beforeEach(() => useSettingsStore.setState({ federationHostedAgents: true }));
			afterEach(() => useSettingsStore.setState({ federationHostedAgents: false }));

			const modeSession = (mode: AgentMode) => {
				const tab = createMockTab();
				return createModeSession(mode, {
					state: 'idle',
					aiPid: 1234,
					aiTabs: [tab],
					activeTabId: tab.id,
				});
			};

			it.each(AGENT_MODES)(
				'%s: a message that leads with an @mention consults now, draws the bubble, and sends the agent nothing',
				async (mode) => {
					vi.mocked(sendHostedTurn).mockClear();
					const plan = { targetSessionIds: ['backend'], suppressLocal: true };
					const onPlanCrossAgentMentions = vi.fn().mockReturnValue(plan);
					const onDispatchCrossAgentMentions = vi.fn();
					const session = modeSession(mode);
					const deps = createDeps({
						activeSession: session,
						activeSessionId: session.id,
						sessionsRef: { current: [session] },
						inputValue: '@Backend does this look right?',
						onPlanCrossAgentMentions,
						onDispatchCrossAgentMentions,
					});
					const { result } = renderHook(() => useInputProcessing(deps));
					await act(async () => {
						await result.current.processInput();
					});

					expect(onDispatchCrossAgentMentions).toHaveBeenCalledWith(
						plan,
						'@Backend does this look right?',
						session,
						session.activeTabId,
						[]
					);
					expect(sendHostedTurn).not.toHaveBeenCalled();
					expect(window.maestro.process.spawn).not.toHaveBeenCalled();
					const bubble = mockSetSessions.mock.calls
						.map(([update]) => update([session])[0])
						.flatMap((s: Session) => s.aiTabs[0].logs)
						.find((entry: LogEntry) => entry.source === 'user');
					expect(bubble?.text).toBe('@Backend does this look right?');
					expect(mockSetInputValue).toHaveBeenCalledWith('');
				}
			);

			it.each(AGENT_MODES)(
				'%s: a follow-up waits behind the consult hold of the turn before it',
				async (mode) => {
					vi.mocked(sendHostedTurn).mockClear();
					const session = modeSession(mode);
					session.executionQueue = [
						{
							id: 'hold',
							timestamp: 1,
							tabId: session.activeTabId,
							type: 'message',
							text: 'Waiting for Backend to reply before finishing this answer.',
							awaitingConsult: {
								pending: [{ targetSessionId: 'backend', targetAgentName: 'Backend' }],
								replies: [],
							},
						},
					];
					const deps = createDeps({
						activeSession: session,
						activeSessionId: session.id,
						sessionsRef: { current: [session] },
						inputValue: 'and one more thing',
						onPlanCrossAgentMentions: vi.fn().mockReturnValue(null),
					});
					const { result } = renderHook(() => useInputProcessing(deps));
					await act(async () => {
						await result.current.processInput();
					});

					expect(sendHostedTurn).not.toHaveBeenCalled();
					expect(window.maestro.process.spawn).not.toHaveBeenCalled();
					const queue = mockSetSessions.mock.calls
						.map(([update]) => update([session])[0])
						.map((s: Session) => s.executionQueue.map((item: QueuedItem) => item.id));
					expect(queue.at(-1)?.[0]).toBe('hold');
					expect(queue.at(-1)).toHaveLength(2);
				}
			);

			it.each(AGENT_MODES)(
				'%s: a message that also mentions an agent keeps the mention for the turn that runs it',
				async (mode) => {
					vi.mocked(sendHostedTurn).mockClear();
					const plan = { targetSessionIds: ['backend'], suppressLocal: false };
					const onPlanCrossAgentMentions = vi.fn().mockReturnValue(plan);
					const onDispatchCrossAgentMentions = vi.fn();
					const session = modeSession(mode);
					const deps = createDeps({
						activeSession: session,
						activeSessionId: session.id,
						sessionsRef: { current: [session] },
						inputValue: 'does this look right to @Backend?',
						onPlanCrossAgentMentions,
						onDispatchCrossAgentMentions,
					});
					const { result } = renderHook(() => useInputProcessing(deps));
					await act(async () => {
						await result.current.processInput();
					});

					// Never the literal text to the host with the mention dropped.
					expect(sendHostedTurn).not.toHaveBeenCalled();
					if (mode === 'hosted') {
						// Its turn runs on the host: it queues here, still carrying the mention, and the
						// drain consults as it hands the turn over.
						expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
						expect(window.maestro.process.spawn).not.toHaveBeenCalled();
						const queued = mockSetSessions.mock.calls
							.map(([update]) => update([session])[0])
							.flatMap((s: Session) => s.executionQueue)
							.find((item: QueuedItem) => item.text === 'does this look right to @Backend?');
						expect(queued?.crossAgentMention).toBe(true);
						expect(queued?.crossAgentOnly).toBeUndefined();
					} else {
						expect(onDispatchCrossAgentMentions).toHaveBeenCalledTimes(1);
						expect(window.maestro.process.spawn).toHaveBeenCalled();
					}
					expect(mockSetInputValue).toHaveBeenCalledWith('');
				}
			);
		});

		it('suppresses the local send when the plan says the message is addressed elsewhere', async () => {
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['backend'], suppressLocal: true });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = createMockSession({ state: 'idle' });
			const deps = createDeps({
				activeSession: session,
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				inputValue: '@Backend does this look right?',
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// The mentions resolved against the message, source session, and its active tab...
			expect(onPlanCrossAgentMentions).toHaveBeenCalledTimes(1);
			expect(onPlanCrossAgentMentions).toHaveBeenCalledWith(
				'@Backend does this look right?',
				session,
				session.activeTabId
			);
			// ...and the consult fired: there is no local turn for it to wait behind.
			expect(onDispatchCrossAgentMentions).toHaveBeenCalledTimes(1);
			expect(onDispatchCrossAgentMentions).toHaveBeenCalledWith(
				{ targetSessionIds: ['backend'], suppressLocal: true },
				'@Backend does this look right?',
				session,
				session.activeTabId,
				// The message's images ride along: a consult-first hold carries them
				// into the turn that eventually answers it.
				[]
			);

			// Local dispatch is suppressed: no spawn/write to the source agent.
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(window.maestro.process.write).not.toHaveBeenCalled();

			// The user's bubble is still recorded (anchor for the streamed replies).
			expect(mockSetSessions).toHaveBeenCalled();
			const [updated] = mockSetSessions.mock.calls[0][0]([session]);
			const logs = updated.aiTabs[0].logs;
			const lastEntry = logs[logs.length - 1];
			expect(lastEntry.source).toBe('user');
			expect(lastEntry.text).toBe('@Backend does this look right?');
			// And appended to command history for arrow-up recall.
			expect(updated.aiCommandHistory).toContain('@Backend does this look right?');

			// The bubble is mirrored to other windows.
			expect(window.maestro.process.broadcastUserInput).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: session.id,
					inputMode: 'ai',
					entry: expect.objectContaining({ text: '@Backend does this look right?' }),
				})
			);

			// The composer is cleared.
			expect(mockSetInputValue).toHaveBeenCalledWith('');
		});

		it('proceeds with the local send when the plan does not suppress it', async () => {
			// A trailing mention (`... to @Backend?`) does not suppress: the source
			// agent answers too, so the normal spawn path must run.
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['backend'], suppressLocal: false });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = createMockSession({ state: 'idle' });
			const deps = createDeps({
				activeSession: session,
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				inputValue: 'does this look right to @Backend?',
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(onPlanCrossAgentMentions).toHaveBeenCalledTimes(1);
			// The agent is idle, so this message dispatches now - and so does the consult.
			expect(onDispatchCrossAgentMentions).toHaveBeenCalledTimes(1);
			// Not suppressed: the message dispatches to the source agent as usual.
			expect(window.maestro.process.spawn).toHaveBeenCalled();
		});

		it('defers the consult when the message is queued behind a busy agent', async () => {
			// The bug this guards: the consult used to fire the moment the user hit
			// send, so the mentioned agent started answering a question that was
			// still sitting in the queue behind other work.
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['backend'], suppressLocal: false });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = createMockSession({ state: 'busy' });
			session.aiTabs[0].state = 'busy';
			const deps = createDeps({
				activeSession: session,
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				inputValue: 'once that lands, ask @Backend to review',
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Resolved, but NOT consulted: that happens when the item is dispatched.
			expect(onPlanCrossAgentMentions).toHaveBeenCalledTimes(1);
			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();

			// The queued item carries the pending consult so the dequeue can fire it.
			const [updated] = mockSetSessions.mock.calls[0][0]([session]);
			const queued = updated.executionQueue[updated.executionQueue.length - 1];
			expect(queued.text).toBe('once that lands, ask @Backend to review');
			expect(queued.crossAgentMention).toBe(true);
		});

		// The reported bug: the user queued /commit, then sent "@rc sync up" meaning
		// "after the commit". Because the message LEADS with the mention, the source
		// agent does not answer it - but that does not mean it has nothing to wait
		// for. Its POSITION in the queue is the instruction.
		it('queues a mention-only message behind work the user already lined up', async () => {
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['rc'], suppressLocal: true });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = createMockSession({ state: 'idle' });
			session.executionQueue = [
				{
					id: 'queued-commit',
					timestamp: 1,
					tabId: session.aiTabs[0].id,
					type: 'command',
					command: '/commit',
				},
			];
			const deps = createDeps({
				activeSession: session,
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				inputValue: '@rc pull in the latest changes',
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// Resolved, but nobody consulted: /commit is still ahead of it.
			expect(onPlanCrossAgentMentions).toHaveBeenCalledTimes(1);
			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();

			const [updated] = mockSetSessions.mock.calls[0][0]([session]);
			// Queued AFTER the commit, flagged as consult-only so the drain fires the
			// mention without spawning a local turn.
			expect(updated.executionQueue.map((i: { id: string }) => i.id)).toEqual([
				'queued-commit',
				expect.any(String),
			]);
			const queued = updated.executionQueue[1];
			expect(queued.text).toBe('@rc pull in the latest changes');
			expect(queued.crossAgentMention).toBe(true);
			expect(queued.crossAgentOnly).toBe(true);
			// No user bubble yet - it is appended when the item actually dispatches.
			expect(updated.aiTabs[0].logs).toEqual([]);
		});

		it('queues a mention-only message while the agent is mid-turn', async () => {
			// Same rule with nothing in the queue: a turn in flight is still work
			// ahead, and the consulted agent should see the transcript after it lands.
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['rc'], suppressLocal: true });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = createMockSession({ state: 'busy' });
			session.aiTabs[0].state = 'busy';
			const deps = createDeps({
				activeSession: session,
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				inputValue: '@rc pull in the latest changes',
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			const [updated] = mockSetSessions.mock.calls[0][0]([session]);
			expect(updated.executionQueue[0].crossAgentOnly).toBe(true);
		});

		it('queues a mention-only message when only MAIN knows a turn is live', async () => {
			// The store can read idle for a moment after a turn starts. Trusting it
			// here fires the consult into a gap the user never saw - the same
			// premature ping this path exists to prevent - so the mention branch asks
			// main, exactly like the ordinary queue decision does.
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['rc'], suppressLocal: true });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = createMockSession({ state: 'idle' });
			vi.mocked(window.maestro.process.getActiveProcesses).mockResolvedValue([
				{
					sessionId: `${session.id}-ai-${session.activeTabId}`,
					toolType: session.toolType,
					pid: 4242,
					cwd: session.cwd,
					isTerminal: false,
					isBatchMode: true,
					startTime: 1700000000000,
				},
			]);
			const deps = createDeps({
				activeSession: session,
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				inputValue: '@rc pull in the latest changes',
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			const [updated] = mockSetSessions.mock.calls[0][0]([session]);
			expect(updated.executionQueue[0].crossAgentOnly).toBe(true);
		});

		it('holds a mention-only message when process reconciliation fails', async () => {
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['rc'], suppressLocal: true });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = createMockSession({ state: 'idle' });
			vi.mocked(window.maestro.process.getActiveProcesses).mockRejectedValue(
				new Error('bridge down')
			);
			const deps = createDeps({
				activeSession: session,
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				inputValue: '@rc pull in the latest changes',
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			const [updated] = mockSetSessions.mock.calls[0][0]([session]);
			expect(updated.executionQueue[0]).toMatchObject({
				crossAgentOnly: true,
				waitingForConnection: true,
			});
		});

		it('keeps a mention-only message behind an existing connection hold', async () => {
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['rc'], suppressLocal: true });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = createMockSession({
				state: 'idle',
				executionQueue: [
					{
						id: 'held-a',
						timestamp: 1,
						tabId: 'tab-1',
						type: 'message',
						text: 'A',
						waitingForConnection: true,
					},
				],
			});
			session.executionQueue[0].tabId = session.activeTabId;
			const deps = createDeps({
				activeSession: session,
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				inputValue: '@rc B',
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			const [updated] = useSessionStore.getState().sessions;
			expect(updated.executionQueue.map((queued) => queued.text)).toEqual(['A', '@rc B']);
			expect(updated.executionQueue[1]).toMatchObject({
				crossAgentOnly: true,
				waitingForConnection: true,
			});
		});

		it('does not resolve mentions on an override send (queued replay / force-send)', async () => {
			// Cross-agent resolution is gated on a real input-box submit
			// (`overrideInputValue === undefined`) so a queued replay never re-consults.
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['backend'], suppressLocal: true });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = createMockSession({ state: 'idle' });
			const deps = createDeps({
				activeSession: session,
				activeSessionId: session.id,
				sessionsRef: { current: [session] },
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput('@Backend replayed message');
			});

			expect(onPlanCrossAgentMentions).not.toHaveBeenCalled();
			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			// The override message dispatches normally (not suppressed).
			expect(window.maestro.process.spawn).toHaveBeenCalled();
		});
	});

	describe('automatic tab naming', () => {
		// Naming spawns an ephemeral agent through this bridge; the tests assert
		// that it is asked at all, not what it answers.
		const mockGenerateTabName = vi.fn().mockResolvedValue('Generated Name');

		beforeEach(() => {
			mockGenerateTabName.mockClear();
			useSettingsStore.setState({ automaticTabNamingEnabled: true } as any);
			window.maestro = {
				...window.maestro,
				tabNaming: { generateTabName: mockGenerateTabName },
				logger: { ...window.maestro?.logger, log: vi.fn().mockResolvedValue(undefined) },
			} as typeof window.maestro;
		});

		it('names the tab even when the message is queued behind another busy tab', async () => {
			// The regression: naming used to sit AFTER the execution-queue early
			// return, and the dequeue path never names. A first message sent while
			// any other tab was busy therefore left the tab permanently unnamed -
			// the per-send retry never fires because there is no second send.
			const busyOtherTab = createMockTab({ id: 'tab-busy', name: 'Other Work', state: 'busy' });
			const unnamedTab = createMockTab({ id: 'tab-new', name: null, state: 'idle' });
			const session = createMockSession({
				state: 'busy',
				aiTabs: [busyOtherTab, unnamedTab],
				activeTabId: unnamedTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'alphabetize the groups in this menu',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// The send really did queue - otherwise this test proves nothing.
			const queued = mockSetSessions.mock.calls
				.map((call) => call[0]([session])[0].executionQueue)
				.find((queue) => queue.length > 0);
			expect(queued?.[0]?.text).toBe('alphabetize the groups in this menu');

			// ...and naming still ran against the unnamed target tab.
			expect(mockGenerateTabName).toHaveBeenCalledTimes(1);
			expect(mockGenerateTabName.mock.calls[0][0].userMessage).toBe(
				'alphabetize the groups in this menu'
			);
		});

		it('names the tab on a direct (unqueued) send', async () => {
			const unnamedTab = createMockTab({ id: 'tab-new', name: null, state: 'idle' });
			const session = createMockSession({
				state: 'idle',
				aiPid: null,
				aiTabs: [unnamedTab],
				activeTabId: unnamedTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'add compress to folder right click',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockGenerateTabName).toHaveBeenCalledTimes(1);
		});

		it('does not name a tab that already has one', async () => {
			const namedTab = createMockTab({ id: 'tab-named', name: 'Already Named', state: 'idle' });
			const session = createMockSession({
				state: 'idle',
				aiPid: null,
				aiTabs: [namedTab],
				activeTabId: namedTab.id,
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'another message',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockGenerateTabName).not.toHaveBeenCalled();
		});
	});

	// ========================================================================
	// Agent Resilience snapshot on the idle send
	// ========================================================================

	// The 2026-09-10 incident: a message typed into an IDLE tab took the direct
	// spawn path, which never snapshotted the prompt. When it hit the weekly limit,
	// scheduleRetryForError logged "No prompt snapshot to resend; falling back to
	// modal" and the retry loop never started.
	describe('Agent Resilience snapshot on the idle send', () => {
		const weeklyLimit = {
			type: 'rate_limited',
			message: "You've hit your weekly limit · resets 10am (America/Chicago)",
			recoverable: true,
			timestamp: Date.now(),
			agentId: 'claude-code',
		} as never;

		afterEach(() => {
			registerDispatchDepsProvider(null);
		});

		it('snapshots the prompt before spawning, so a limit mid-send enters the retry loop', async () => {
			registerDispatchDepsProvider(() => ({
				conductorProfile: '',
				customAICommands: [],
				speckitCommands: [],
				openspecCommands: [],
			}));
			const tab = createMockTab({ id: 'tab-snapshot', state: 'idle' });
			// Default session id on purpose: createDeps pins activeSessionId to the
			// default mock session, and a mismatched id resolves no session at all.
			// The unique tab id is what isolates this retry key from other tests.
			const session = createMockSession({
				state: 'idle',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			useSessionStore.setState({ sessions: [session] });

			// Ask the retry engine the question the error listener asks, from INSIDE
			// the spawn: the limit error can arrive before the spawn promise settles,
			// so a snapshot taken after the await would already be too late.
			let wouldRetry: boolean | undefined;
			vi.mocked(window.maestro.process.spawn).mockImplementation(async () => {
				wouldRetry = scheduleRetryForError(session.id, tab.id, weeklyLimit);
				return undefined as never;
			});

			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'almost perfect, just move it to the left a bit',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1);
			expect(wouldRetry).toBe(true);
			expect(useRetryStore.getState().retries[`${session.id}:${tab.id}`]?.strategy).toBe(
				'token-exhaustion'
			);

			cancelRetry(session.id, tab.id);
		});
	});

	// A message sent on the Auto model: the tab takes the turn at once, the
	// model router is asked without holding the send, and the spawn launches on
	// what it answers. A message that has to queue is routed when it is queued.
	describe('a turn on the Auto model', () => {
		const routeTurn = () => vi.mocked(window.maestro.localModels.routeTurn);
		const ROUTED = {
			tier: 'medium' as const,
			effort: 'low' as const,
			engine: { id: 'embedding-router' as const, label: 'Embedding router', calibrated: false },
			latencyMs: 22,
		};
		const STAMP = { tier: 'medium', effort: 'low', engine: 'Embedding router', calibrated: false };
		const liveSession = () => useSessionStore.getState().sessions[0];

		beforeEach(() => {
			routeTurn().mockResolvedValue(ROUTED);
		});

		afterEach(() => {
			routeTurn().mockResolvedValue({
				skipped: 'off',
				detail: 'Model routing is off.',
				latencyMs: 0,
			});
		});

		const autoSession = (overrides: Partial<Session> = {}, tabOverrides = {}) => {
			const tab = createMockTab({ id: 'tab-auto', state: 'idle', ...tabOverrides });
			return createMockSession({
				state: 'idle',
				customModel: 'auto',
				customEffort: 'high',
				aiTabs: [tab],
				activeTabId: tab.id,
				...overrides,
			});
		};

		it('spawns on the tier and effort the router chose, never on the word auto', async () => {
			const session = autoSession({ nudgeMessage: 'Always run the linter.' });
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'rename formatDate to formatDay',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			await vi.waitFor(() => expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1));

			const spawned = vi.mocked(window.maestro.process.spawn).mock.calls[0][0];
			expect(spawned.sessionCustomModel).toBe('sonnet');
			expect(spawned.sessionCustomEffort).toBe('low');
			expect(spawned.runOnOverride).toEqual({ type: 'provider' });
			// The router judged what the user typed, not the nudge appended for the agent.
			expect(routeTurn()).toHaveBeenCalledTimes(1);
			expect(routeTurn().mock.calls[0][0]).toMatchObject({
				prompt: 'rename formatDate to formatDay',
				agentId: session.id,
				tabId: 'tab-auto',
			});
			expect(liveSession().aiTabs[0]).toMatchObject({
				turnModel: 'sonnet',
				turnEffort: 'low',
				turnAuto: { status: 'routed', route: STAMP },
			});
		});

		it('marks the tab busy with the user message before the router has answered', async () => {
			let answer: (value: typeof ROUTED) => void = () => {};
			routeTurn().mockReturnValue(new Promise((resolve) => (answer = resolve)));
			const session = autoSession();
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'rename formatDate',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			// The send did not wait: the bubble is in, the tab is busy, the stamp is pending.
			const tab = liveSession().aiTabs[0];
			expect(tab.state).toBe('busy');
			expect(tab.logs.at(-1)).toMatchObject({ source: 'user', text: 'rename formatDate' });
			expect(tab.turnAuto).toEqual({ status: 'pending' });
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();

			await act(async () => {
				answer(ROUTED);
			});
			await vi.waitFor(() => expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1));
		});

		it('rule 1: a warm session keeps its model and takes only the effort', async () => {
			const session = autoSession(
				{},
				{
					agentSessionId: 'claude-abc',
					turnProvider: 'claude-code',
					turnModel: 'haiku',
					logs: [{ id: 'l1', timestamp: Date.now() - 15_000, source: 'stdout', text: 'done' }],
				}
			);
			routeTurn().mockResolvedValue({ ...ROUTED, tier: 'high' });
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'now design the migration',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			await vi.waitFor(() => expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1));

			expect(vi.mocked(window.maestro.process.spawn).mock.calls[0][0]).toMatchObject({
				sessionCustomModel: 'haiku',
				sessionCustomEffort: 'low',
			});
			// The exchange before the prompt goes along, so a short prompt can be judged.
			expect(routeTurn().mock.calls[0][0].recent).toEqual({ assistant: 'done' });
		});

		it('rule 2: with the router off the turn runs on the agent default', async () => {
			routeTurn().mockResolvedValue({ skipped: 'off', detail: 'Off.', latencyMs: 0 });
			const session = autoSession();
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'rename formatDate',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			await vi.waitFor(() => expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1));

			const spawned = vi.mocked(window.maestro.process.spawn).mock.calls[0][0];
			expect(spawned.sessionCustomModel).toBeUndefined();
			expect(spawned.sessionCustomEffort).toBe('high');
			expect(liveSession().aiTabs[0].turnAuto?.status).toBe('router-off');
		});

		it('does not launch when the routed tier names a target that cannot be used', async () => {
			const session = autoSession({
				toolType: 'factory-droid',
				tierTargets: { medium: { type: 'source', endpointId: 'ep-x', model: 'qwen3' } },
			});
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'rename formatDate',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			await vi.waitFor(() => expect(liveSession().aiTabs[0].state).toBe('idle'));

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(liveSession().aiTabs[0].logs.at(-1)?.text).toMatch(/"medium" tier target/);
		});

		it('routes a message when it is QUEUED behind a busy agent, and freezes the answer on it', async () => {
			const session = autoSession({ state: 'busy' }, { state: 'busy' });
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'then rename formatDate',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(routeTurn()).toHaveBeenCalledTimes(1);
			expect(routeTurn().mock.calls[0][0]).toMatchObject({ prompt: 'then rename formatDate' });
			await vi.waitFor(() =>
				expect(liveSession().executionQueue[0].turnSettings).toMatchObject({
					provider: 'claude-code',
					model: 'auto',
					effort: 'high',
					route: STAMP,
				})
			);
		});

		it('asks the router nothing for an agent on a named model', async () => {
			const session = autoSession({ customModel: 'opus' });
			const deps = createDeps({
				activeSession: session,
				sessionsRef: { current: [session] },
				inputValue: 'rename formatDate',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			await vi.waitFor(() => expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1));

			expect(routeTurn()).not.toHaveBeenCalled();
			expect(vi.mocked(window.maestro.process.spawn).mock.calls[0][0]).toMatchObject({
				sessionCustomModel: 'opus',
				sessionCustomEffort: 'high',
			});
		});
	});
});
