import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { withReturnedFromHost } from '../../../shared/maestro-lib/agents/lift-return-record';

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

// A send queued only for its context translation is dispatched through the queue at once;
// assert the hand-off, not the dispatch it starts (queuedPrompt's own suite covers that).
vi.mock('../../../renderer/services/queuedPrompt', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../renderer/services/queuedPrompt')>();
	return { ...actual, sendQueuedItemNow: vi.fn(() => true) };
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

import type { TypedMark } from '../../../shared/typedWords';
import { useInputProcessing } from '../../../renderer/hooks/input/useInputProcessing';
import { askSideQuestion } from '../../../renderer/services/sideQuestion';
import { sendQueuedItemNow } from '../../../renderer/services/queuedPrompt';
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
import { useQuitWhenIdleStore } from '../../../renderer/stores/quitWhenIdleStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	cancelRetry,
	registerDispatchDepsProvider,
	scheduleRetryForError,
	useRetryStore,
} from '../../../renderer/stores/retryStore';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import { useAgentStore } from '../../../renderer/stores/agentStore';
import { useThreadMoveStore } from '../../../renderer/stores/threadMoveStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { agentAlreadyRunningMessage } from '../../../shared/processErrors';
import { BridgeTransportError } from '../../../shared/bridgeError';
import { WEB_BRIDGE_RECONCILE_EVENT } from '../../../shared/webClientConfig';
import {
	releaseConnectionHeldQueueItems,
	takeNextRunnableQueueItem,
} from '../../../renderer/utils/executionQueue';
import { useAutoRunSteeringStore } from '../../../renderer/stores/autoRunSteeringStore';
import { useCrewStore } from '../../../renderer/stores/crewStore';
import {
	crewComposerDraftScopeKey,
	clearCrewWorkspaceHashCache,
	computeCrewWorkspaceHashSync,
} from '../../../renderer/utils/crewWorkspaceHash';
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
	createMockSessionWithTab,
	type AgentMode,
} from '../../helpers/mockSession';
import { createDefaultBatchState } from './helpers/inputHookTestHelpers';

// Create a mock AITab
const createMockTab = (overrides: Partial<AITab> = {}): AITab =>
	createMockAITab({
		createdAt: 1700000000000,
		saveToHistory: true,
		...overrides,
	});

// Thin wrapper: pre-populates an AI tab so input processing has a tab
// to route messages to.
const createMockSession = (overrides: Partial<Session> = {}): Session =>
	createMockSessionWithTab({ aiPid: 1234, terminalPid: 5678, ...overrides }, createMockTab());

const defaultBatchState: BatchRunState = createDefaultBatchState();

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

		// Configure targeted mocks on global window.maestro
		vi.mocked(window.maestro.process.spawn)
			.mockReset()
			.mockResolvedValue(undefined as never);
		vi.mocked(window.maestro.process.write)
			.mockReset()
			.mockResolvedValue(undefined as never);
		vi.mocked(window.maestro.process.runCommand)
			.mockReset()
			.mockResolvedValue(undefined as never);
		vi.mocked(window.maestro.process.getActiveProcesses)
			.mockReset()
			.mockResolvedValue([] as never);
		vi.mocked(window.maestro.process.broadcastUserInput)
			.mockReset()
			.mockResolvedValue(undefined as never);
		vi.mocked(window.maestro.process.onUserInput)
			.mockReset()
			.mockReturnValue(() => {});
		vi.mocked(window.maestro.agents.get)
			.mockReset()
			.mockResolvedValue({
				id: 'claude-code',
				command: 'claude',
				path: '/usr/local/bin/claude',
				args: ['--print', '--verbose'],
			} as never);
		vi.mocked(window.maestro.web.broadcastUserInput)
			.mockReset()
			.mockResolvedValue(undefined as never);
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
		const session = rest.activeSession !== undefined ? rest.activeSession : createMockSession();
		const sessionsRef = rest.sessionsRef ?? { current: session ? [session] : [] };

		const deps = {
			activeSession: session,
			activeSessionId: session?.id ?? 'session-1',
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

	const runInput = async (
		overrides: Parameters<typeof createDeps>[0] = {},
		overrideInput?: string,
		options?: Parameters<ReturnType<typeof useInputProcessing>['processInput']>[1]
	) => {
		const deps = createDeps(overrides);
		const { result, unmount } = renderHook(() => useInputProcessing(deps));
		await act(async () => {
			await result.current.processInput(overrideInput, options);
		});
		return { deps, result, unmount };
	};

	const makeTabSession = (
		tabOverrides: Partial<AITab> = {},
		sessionOverrides: Partial<Session> = {}
	) => {
		const tab = createMockTab(tabOverrides);
		return createMockSession({ aiTabs: [tab], activeTabId: tab.id, ...sessionOverrides });
	};

	const makeBusySession = (sessionOverrides: Partial<Session> = {}) =>
		makeTabSession({ state: 'busy' }, { state: 'busy', ...sessionOverrides });

	const makeSplitBusySession = (sessionOverrides: Partial<Session> = {}) =>
		createMockSession({
			state: 'busy',
			aiTabs: [
				createMockTab({ id: 'tab-1', state: 'idle' }),
				createMockTab({ id: 'tab-2', state: 'busy' }),
			],
			activeTabId: 'tab-1',
			...sessionOverrides,
		});

	const getSpawnArg = (callIndex = 0) =>
		vi.mocked(window.maestro.process.spawn).mock.calls[callIndex][0];

	const getFirstUpdatedSession = (session: Session): Session =>
		mockSetSessions.mock.calls[0][0]([session])[0];

	const makeActiveProcess = (session: Session, pid = 32828) => ({
		sessionId: `${session.id}-ai-${session.activeTabId}`,
		toolType: session.toolType,
		pid,
		cwd: session.cwd,
		isTerminal: false,
		isBatchMode: true,
		startTime: 1700000000000,
	});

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
			await runInput({ activeSession: null }, 'test message');
			expect(mockSetSessions).not.toHaveBeenCalled();
		});
	});

	it('clears the failure of a message sent again when it is accepted, also into the queue', async () => {
		const failure = {
			type: 'agent_crashed' as const,
			message: 'Stopped',
			recoverable: true,
			agentId: 'claude-code' as const,
			timestamp: 5,
		};
		const session = createMockSession({
			state: 'busy',
			aiTabs: [
				createMockTab({ id: 'tab-1', state: 'busy' }),
				createMockTab({ id: 'tab-2', state: 'idle', agentError: failure }),
			],
			activeTabId: 'tab-1',
		});
		await runInput({ activeSession: session }, 'Again', {
			tabId: 'tab-2',
			resend: true,
			images: [],
		});
		const [after] = useSessionStore.getState().sessions;
		expect(after.executionQueue.map((item) => [item.tabId, item.text])).toEqual([
			['tab-2', 'Again'],
		]);
		expect(after.aiTabs[1].agentError).toBeUndefined();
	});

	it('keeps the draft and sends nothing while the thread moves to its worktree', async () => {
		const session = makeTabSession();
		useThreadMoveStore.getState().setMoving(session.id, true);
		await runInput({ activeSession: session, inputValue: 'Start here' });
		useThreadMoveStore.getState().setMoving(session.id, false);
		expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
		expect(mockSetInputValue).not.toHaveBeenCalled();
		expect(useNotificationStore.getState().toasts.at(-1)?.title).toBe('Message not sent yet');
	});

	describe('command mode', () => {
		const commandModeOverrides = (overrides: Parameters<typeof createDeps>[0] = {}) => ({
			isCommandMode: () => 'shell' as const,
			...overrides,
		});

		it('runs the draft as a shell command instead of sending it to the agent', async () => {
			const { deps } = await runInput(commandModeOverrides({ inputValue: 'git status' }));

			expect(dispatchShellCommand).toHaveBeenCalledTimes(1);
			expect(vi.mocked(dispatchShellCommand).mock.calls[0][0]).toMatchObject({
				command: 'git status',
				tabId: deps.activeSession!.activeTabId,
			});
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('runs a command containing bangs verbatim', async () => {
			await runInput(commandModeOverrides({ inputValue: "find . -name '*!*'" }));

			expect(vi.mocked(dispatchShellCommand).mock.calls[0][0]).toMatchObject({
				command: "find . -name '*!*'",
			});
		});

		it('runs immediately even while the agent is busy', async () => {
			await runInput(commandModeOverrides({ activeSession: makeBusySession(), inputValue: 'ls' }));
			expect(dispatchShellCommand).toHaveBeenCalledTimes(1);
		});

		it.each([
			[
				'does nothing at all on an empty command line',
				() => commandModeOverrides({ inputValue: '   ' }),
				true,
			],
			[
				'does not intercept in terminal mode',
				() =>
					commandModeOverrides({
						activeSession: createMockSession({ inputMode: 'terminal' }),
						inputValue: 'ls',
						isAiMode: false,
					}),
				false,
			],
			[
				'does not intercept while the wizard is active',
				() => commandModeOverrides({ inputValue: 'ls', isWizardActive: true }),
				false,
			],
			[
				'leaves ordinary messages alone when not in command mode',
				() => ({ inputValue: 'fix the bug' }),
				false,
			],
			[
				'sends a bare bang message to the agent when NOT in command mode',
				() => ({ inputValue: '!not a command' }),
				false,
			],
		])('%s', async (_label, getOverrides, checkNoSpawn) => {
			await runInput(getOverrides());
			expect(dispatchShellCommand).not.toHaveBeenCalled();
			if (checkNoSpawn) expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		describe('AI command mode', () => {
			const aiCommandOverrides = (overrides: Parameters<typeof createDeps>[0] = {}) => ({
				isCommandMode: () => 'ai' as const,
				...overrides,
			});

			beforeEach(() => {
				useAiCommandStore.setState({ entries: {} });
			});

			it('asks the model for a command instead of running anything', async () => {
				const { deps } = await runInput(
					aiCommandOverrides({ inputValue: 'what is eating disk space' })
				);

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
				const deps = createDeps(aiCommandOverrides({ inputValue: 'list big files' }));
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

			it.each([
				['does nothing at all on an empty request', { inputValue: '   ' }, true],
				[
					'does not intercept while the wizard is active',
					{ inputValue: 'list big files', isWizardActive: true },
					false,
				],
			])('%s', async (_label, overrides, checkNoSpawn) => {
				await runInput(aiCommandOverrides(overrides));
				expect(requestAiCommand).not.toHaveBeenCalled();
				if (checkNoSpawn) expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			});
		});

		it.each([false, true])(
			'sends an escaped bang once and clears its original draft (remote: %s)',
			async (remote) => {
				const runtime = vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(remote);
				try {
					let draft = '\\!important note';
					await runInput({
						getInputValue: () => draft,
						setInputValue: (value) => {
							draft = value;
						},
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
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tab-a' }), createMockTab({ id: 'tab-b' })],
				activeTabId: 'tab-b',
			});
			await runInput({ activeSession: session, inputValue: '/btw which file?' }, undefined, {
				tabId: 'tab-a',
			});

			expect(askSideQuestion).toHaveBeenCalledWith(
				expect.objectContaining({ tabId: 'tab-a', question: 'which file?' })
			);
		});

		it('does not intercept while the wizard is active', async () => {
			await runInput({ inputValue: '/btw which file?', isWizardActive: true });
			expect(askSideQuestion).not.toHaveBeenCalled();
		});
	});

	describe('built-in /history command', () => {
		it('intercepts /history command and calls handler', async () => {
			await runInput({ inputValue: '/history' });

			expect(mockOnHistoryCommand).toHaveBeenCalledTimes(1);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(mockSetSlashCommandOpen).toHaveBeenCalledWith(false);
		});

		it('does not intercept /history in terminal mode', async () => {
			await runInput({
				activeSession: createMockSession({ inputMode: 'terminal' }),
				inputValue: '/history',
				isAiMode: false,
			});
			expect(mockOnHistoryCommand).not.toHaveBeenCalled();
		});
	});

	describe('built-in /wizard command', () => {
		const mockOnWizardCommand = vi.fn();

		beforeEach(() => {
			mockOnWizardCommand.mockClear();
		});

		it.each([
			['intercepts /wizard command and calls handler with empty args', '/wizard', '', true],
			[
				'intercepts /wizard with arguments and passes them to handler',
				'/wizard create a new feature for user authentication',
				'create a new feature for user authentication',
				false,
			],
			['handles /wizard with only whitespace after command', '/wizard   ', '', false],
		])('%s', async (_label, inputValue, expectedArgs, checkSync) => {
			await runInput({ inputValue, onWizardCommand: mockOnWizardCommand });

			expect(mockOnWizardCommand).toHaveBeenCalledTimes(1);
			expect(mockOnWizardCommand).toHaveBeenCalledWith(expectedArgs);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			if (checkSync) {
				expect(mockSetSlashCommandOpen).toHaveBeenCalledWith(false);
				expect(mockSyncAiInputToSession).toHaveBeenCalledWith('', {
					sessionId: 'session-1',
					tabId: 'tab-1',
				});
			}
		});

		it.each([
			[
				'does not intercept /wizard in terminal mode',
				() => ({
					activeSession: createMockSession({ inputMode: 'terminal' }),
					inputValue: '/wizard',
					isAiMode: false,
					onWizardCommand: mockOnWizardCommand,
				}),
				false,
			],
			[
				'does not intercept /wizard when handler is not provided',
				() => ({ inputValue: '/wizard', onWizardCommand: undefined }),
				true,
			],
			[
				'does not match /wizardry or other similar commands',
				() => ({ inputValue: '/wizardry', onWizardCommand: mockOnWizardCommand }),
				true,
			],
		])('%s', async (_label, getOverrides, expectFallthrough) => {
			await runInput(getOverrides());
			expect(mockOnWizardCommand).not.toHaveBeenCalled();
			if (expectFallthrough) expect(mockSetSessions).toHaveBeenCalled();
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
			await runInput({ inputValue: '/commit', customAICommands: customCommands });

			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(mockSetSlashCommandOpen).toHaveBeenCalledWith(false);
			expect(mockSyncAiInputToSession).toHaveBeenCalledWith('', {
				sessionId: 'session-1',
				tabId: 'tab-1',
			});
			vi.useRealTimers();
		});

		it('does not match unknown slash command as custom command', async () => {
			await runInput({ inputValue: '/unknown-command', customAICommands: customCommands });
			expect(mockSetSessions).toHaveBeenCalled();
		});

		it('processes command immediately when session is idle', async () => {
			vi.useFakeTimers();
			await runInput({ inputValue: '/commit', customAICommands: customCommands });
			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			expect(mockProcessQueuedItemRef.current).toHaveBeenCalled();
			vi.useRealTimers();
		});

		it('queues command when session is busy', async () => {
			const busySession = makeBusySession();
			await runInput({
				activeSession: busySession,
				inputValue: '/test',
				customAICommands: customCommands,
			});

			expect(mockSetSessions).toHaveBeenCalled();
			const updated = getFirstUpdatedSession(busySession);
			expect(updated.executionQueue).toHaveLength(1);
			expect(updated.executionQueue[0]).toMatchObject({
				type: 'command',
				command: '/test',
				querySource: 'user',
			});
		});

		it('queues a command to an agent still moved onto a host, unpaused, and runs nothing', async () => {
			vi.useFakeTimers();
			const moved = createMockSession({
				state: 'idle',
				executionQueue: [],
				liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
			});
			await runInput({
				activeSession: moved,
				inputValue: '/commit',
				customAICommands: customCommands,
			});
			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
			const updated = getFirstUpdatedSession(moved);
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
				await runInput(
					{
						activeSession: makeSplitBusySession(),
						inputValue: '/test',
						customAICommands: customCommands,
					},
					undefined,
					{ forceParallel: true }
				);
				await act(async () => {
					vi.advanceTimersByTime(100);
				});

				expect(mockProcessQueuedItemRef.current).toHaveBeenCalled();
				vi.useRealTimers();
			});

			it.each([
				[
					'tags queued slash command with forceParallel when this tab is busy',
					true,
					() => makeBusySession(),
					true,
				],
				[
					'queues slash command normally when forcedParallelExecution setting is disabled',
					false,
					() => makeSplitBusySession(),
					undefined,
				],
			])('%s', async (_label, enabled, buildSession, expectedForceParallel) => {
				useSettingsStore.setState({ forcedParallelExecution: enabled } as any);
				const session = buildSession();
				await runInput(
					{ activeSession: session, inputValue: '/test', customAICommands: customCommands },
					undefined,
					{ forceParallel: true }
				);

				expect(mockSetSessions).toHaveBeenCalled();
				const updated = getFirstUpdatedSession(session);
				expect(updated.executionQueue).toHaveLength(1);
				expect(updated.executionQueue[0].command).toBe('/test');
				expect(updated.executionQueue[0].forceParallel).toBe(expectedForceParallel);
			});
		});
	});

	describe('speckit commands (via customAICommands)', () => {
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

		it.each([
			['matches and processes speckit command', '/speckit.help'],
			['matches speckit.constitution command', '/speckit.constitution'],
		])('%s', async (_label, inputValue) => {
			vi.useFakeTimers();
			await runInput({ inputValue, customAICommands: speckitCommands });

			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(mockSetSlashCommandOpen).toHaveBeenCalledWith(false);
			vi.useRealTimers();
		});

		it('does not match partial speckit command', async () => {
			await runInput({ inputValue: '/speckit', customAICommands: speckitCommands });
			expect(mockSetSessions).toHaveBeenCalled();
		});
	});

	describe('combined custom and speckit commands', () => {
		const combinedCommands: CustomAICommand[] = [
			{
				id: 'commit',
				command: '/commit',
				description: 'Commit changes',
				prompt: 'Commit all changes.',
				isBuiltIn: true,
			},
			{
				id: 'speckit-help',
				command: '/speckit.help',
				description: 'Spec-kit help',
				prompt: 'Help content here.',
				isBuiltIn: true,
			},
		];

		it.each([
			['matches custom command when both types present', '/commit'],
			['matches speckit command when both types present', '/speckit.help'],
		])('%s', async (_label, inputValue) => {
			vi.useFakeTimers();
			await runInput({ inputValue, customAICommands: combinedCommands });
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
			mockProcessQueuedItemRef.current.mockClear();
			mockProcessQueuedItemRef.current.mockResolvedValue(undefined);
		});

		it.each([
			[
				'matches command with arguments and stores args in queued item',
				'/testcommand Blah blah blah',
				'/testcommand',
				'Blah blah blah',
			],
			[
				'handles command without arguments (empty args)',
				'/speckit.constitution',
				'/speckit.constitution',
				'',
			],
			[
				'preserves multi-word arguments with spaces',
				'/testcommand Add user authentication with OAuth 2.0 support',
				'/testcommand',
				'Add user authentication with OAuth 2.0 support',
			],
		])('%s', async (_label, inputValue, expectedCommand, expectedArgs) => {
			vi.useFakeTimers();
			await runInput({ inputValue, customAICommands: speckitCommandsWithArgs });

			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(mockSetSlashCommandOpen).toHaveBeenCalledWith(false);
			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			expect(mockProcessQueuedItemRef.current).toHaveBeenCalled();
			const queuedItem = mockProcessQueuedItemRef.current.mock.calls[0][1] as QueuedItem;
			expect(queuedItem.type).toBe('command');
			expect(queuedItem.command).toBe(expectedCommand);
			expect(queuedItem.commandArgs).toBe(expectedArgs);
			vi.useRealTimers();
		});

		it('queues command with arguments when session is busy', async () => {
			const busySession = makeBusySession();
			await runInput({
				activeSession: busySession,
				inputValue: '/speckit.constitution create a new feature',
				customAICommands: speckitCommandsWithArgs,
			});

			expect(mockSetSessions).toHaveBeenCalled();
			const updated = getFirstUpdatedSession(busySession);
			expect(updated.executionQueue).toHaveLength(1);
			expect(updated.executionQueue[0]).toMatchObject({
				command: '/speckit.constitution',
				commandArgs: 'create a new feature',
			});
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
		it.each([
			['passes unknown slash command to agent as message', '/compact'],
			['passes /clear command through to agent', '/clear'],
		])('%s', async (_label, inputValue) => {
			await runInput({ inputValue, customAICommands: [] });
			expect(mockSetSessions).toHaveBeenCalled();
		});
	});

	describe('terminal mode behavior', () => {
		it('does not process custom commands in terminal mode', async () => {
			await runInput({
				activeSession: createMockSession({ inputMode: 'terminal' }),
				inputValue: '/commit',
				customAICommands: [
					{ id: 'commit', command: '/commit', description: 'Commit', prompt: 'Commit changes.' },
				],
				isAiMode: false,
			});
			expect(mockSetSessions).toHaveBeenCalled();
		});
	});

	describe('empty input handling', () => {
		it.each([
			['does not process empty input', ''],
			['does not process whitespace-only input', '   '],
		])('%s', async (_label, inputValue) => {
			await runInput({ inputValue });
			expect(mockSetSessions).not.toHaveBeenCalled();
			expect(mockSetInputValue).not.toHaveBeenCalled();
		});

		it('processes input with only images (no text)', async () => {
			await runInput({ inputValue: '', stagedImages: ['base64-image-data'] });
			expect(mockSetSessions).toHaveBeenCalled();
		});
	});

	describe('a lifted agent (Federation)', () => {
		const liftedTo = { peer: 'build-box', agentId: 'host-1', at: 1 };
		const ssh = { enabled: true, remoteId: 'build-box' };
		const modes = [
			['local', {}],
			['SSH', { sessionSshRemoteConfig: ssh }],
			['hosted', { sessionSshRemoteConfig: ssh, liftedTo }],
		] as const;

		const hydrateMirroredPeer = (tabId: string) => {
			const { peer } = replacePeerAgents(
				createMirroredPeer({ peerId: 'build-box', remoteId: 'build-box', name: 'Box' }),
				[{ id: 'host-1', name: 'Docs', toolType: 'claude-code', aiTabs: [{ id: tabId }] }],
				[],
				1
			);
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
		};

		beforeEach(() => {
			useNotificationStore.setState({ toasts: [] });
			useSettingsStore.setState({ federationHostedAgents: true });
		});

		afterEach(() => {
			useSettingsStore.setState({ federationHostedAgents: false });
		});

		it('sends an AI message to the host, spawns nothing here, and clears the draft once taken', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'started' });
			const session = createMockSession({ liftedTo });
			await runInput({ activeSession: session, inputValue: 'hello' });

			expect(sendHostedTurn).toHaveBeenCalledWith(
				session,
				session.activeTabId,
				'hello',
				expect.any(Array),
				{ held: false, nameFrom: { text: 'hello' }, onHostUnavailable: expect.any(Function) }
			);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const live = useSessionStore.getState().sessions.find((s) => s.id === session.id)!;
			expect(live.aiTabs).toEqual(session.aiTabs);
			expect(live.aiCommandHistory).toEqual(['hello']);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
		});

		it('clears the failure of a message the host took again, and keeps it when it was refused', async () => {
			const agentError = { type: 'network_error', message: 'Boom', timestamp: 1 } as never;
			const failed = createMockSession({ liftedTo, state: 'error', agentError });
			const tabId = failed.activeTabId;
			const session = {
				...failed,
				agentErrorTabId: tabId,
				aiTabs: failed.aiTabs.map((tab) => (tab.id === tabId ? { ...tab, agentError } : tab)),
			};
			const live = () => useSessionStore.getState().sessions.find((s) => s.id === session.id)!;
			const resend = () =>
				runInput({ activeSession: session, inputValue: '' }, 'hello', { resend: true, tabId });

			vi.mocked(sendHostedTurn).mockResolvedValueOnce(null);
			await resend();
			expect(live().agentError).toBeDefined();
			vi.mocked(sendHostedTurn).mockResolvedValueOnce({ status: 'started' });
			await resend();
			expect(live().agentError).toBeUndefined();
			expect(live().aiTabs.find((tab) => tab.id === tabId)?.agentError).toBeUndefined();
		});

		it('uses the edited SSH fallback after the agent comes home with hosting off', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			useSettingsStore.setState({ federationHostedAgents: false });
			const fallback = { enabled: true, remoteId: 'edited-fallback' };
			const lifted = createMockSession({
				liftedTo: { ...liftedTo, hostRemoteId: 'federation-owner' },
				sessionSshRemoteConfig: fallback,
			});
			const session = withReturnedFromHost({ ...lifted }, { tabs: [] });
			expect(session.liftedTo).toBeUndefined();
			await runInput({ activeSession: session, inputValue: 'hello' });

			expect(sendHostedTurn).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ sessionSshRemoteConfig: fallback })
			);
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
			await runInput({ activeSession: session, inputValue: 'hello' });

			expect(keepTurnForHost).toHaveBeenCalledWith(
				session.id,
				expect.objectContaining({ type: 'message', text: 'hello', tabId: session.activeTabId }),
				'Not connected to peer "build-box" (lost). Nothing was sent.'
			);
			expect(useNotificationStore.getState().toasts).toHaveLength(0);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			vi.mocked(sendHostedTurn).mockReset().mockResolvedValue({ status: 'started' });
		});

		it('queues a custom command behind a turn of the tab still on its way to the host (CodeRabbit on #2166)', async () => {
			vi.useFakeTimers();
			vi.mocked(sendHostedTurn).mockClear();
			mockProcessQueuedItemRef.current.mockClear();
			const session = createMockSession({ liftedTo });
			holdHostedTabLine(session.id, session.activeTabId, 'send:on-its-way', { handingOver: true });
			try {
				await runInput({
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
				await act(async () => {
					vi.advanceTimersByTime(100);
				});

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
				draft = 'second, typed meanwhile';
				opts?.onHostUnavailable?.('Not connected to peer "build-box" (lost). Nothing was sent.');
				return null;
			});
			const session = createMockSession({ liftedTo });
			await runInput({ activeSession: session, getInputValue: () => draft });

			expect(keepTurnForHost).toHaveBeenCalledWith(
				session.id,
				expect.objectContaining({ text: 'first' }),
				expect.any(String)
			);
			expect(mockSetInputValue).not.toHaveBeenCalledWith('');
			expect(draft).toBe('second, typed meanwhile');
			vi.mocked(sendHostedTurn).mockReset().mockResolvedValue({ status: 'started' });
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
			await runInput({ activeSession: session, inputValue: 'later' });

			expect(sendHostedTurn).not.toHaveBeenCalled();
			expect(vi.mocked(keepTurnForHost).mock.calls[0]?.[2]).toContain(
				'An earlier message on this tab is waiting for the host'
			);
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
			await runInput({ activeSession: session, inputValue: 'later' }, undefined, { hold: true });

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
			await runInput({ activeSession: createMockSession({ liftedTo }), inputValue: 'hello' });

			expect(keepTurnForHost).toHaveBeenCalledTimes(1);
			expect(mockSetInputValue).not.toHaveBeenCalledWith('');
			vi.mocked(keepTurnForHost).mockReturnValue(true);
			vi.mocked(sendHostedTurn).mockReset().mockResolvedValue({ status: 'started' });
		});

		it('Queue Held sends the message held to the host, as a local Queue Held queues it paused', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'started' });
			const session = createMockSession({ liftedTo });
			await runInput({ activeSession: session, inputValue: 'later' }, undefined, { hold: true });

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
			await runInput({ activeSession: session, inputValue: 'check the retry path' }, undefined, {
				steer: true,
			});

			expect(steerHostedSentMessage).toHaveBeenCalledWith(session, session.activeTabId, 'host-q1');
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(mockSetInputValue).toHaveBeenCalledWith('');
		});

		it('Steer does not steer a message the host started at once (the turn had ended)', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			vi.mocked(steerHostedSentMessage).mockClear();
			vi.mocked(sendHostedTurn).mockResolvedValue({ status: 'started' });
			await runInput(
				{ activeSession: createMockSession({ liftedTo }), inputValue: 'check the retry path' },
				undefined,
				{ steer: true }
			);

			expect(sendHostedTurn).toHaveBeenCalledTimes(1);
			expect(steerHostedSentMessage).not.toHaveBeenCalled();
		});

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
					const { unmount } = await runInput({
						activeSession: session,
						inputValue: command,
						onSkillsCommand,
					});
					unmount();

					const handler = command === '/history' ? mockOnHistoryCommand : onSkillsCommand;
					if (mode === 'hosted') {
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
				const { unmount } = await runInput({
					activeSession: session,
					inputValue: '/btw what changed?',
				});
				unmount();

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
				const { unmount } = await runInput({
					activeSession: session,
					inputValue: '/wizard plan it',
					onWizardCommand,
				});
				unmount();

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
				const { unmount } = await runInput({
					activeSession: session,
					inputValue: 'add a login page',
					isWizardActive: true,
					onWizardSendMessage,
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
			await runInput({ activeSession: createMockSession({ liftedTo }), inputValue: 'hello' });

			expect(sendHostedTurn).toHaveBeenCalledTimes(1);
			expect(mockSetInputValue).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('still runs a terminal command: the local shell is not the lifted conversation', async () => {
			vi.mocked(sendHostedTurn).mockClear();
			await runInput({
				activeSession: createMockSession({ inputMode: 'terminal', liftedTo }),
				inputValue: 'ls',
				isAiMode: false,
			});

			expect(mockSetSessions).toHaveBeenCalled();
			expect(sendHostedTurn).not.toHaveBeenCalled();
		});

		it('sends normally once the pointer is malformed: a broken record never blocks the user', async () => {
			await runInput({
				activeSession: createMockSession({ liftedTo: { peer: '', agentId: 'host-1', at: 1 } }),
				inputValue: 'hello',
			});
			expect(mockSetSessions).toHaveBeenCalled();
		});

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
				const session = makeTabSession(
					{
						stagedDesignPicks: [
							createMockDesignPick({
								id: 'a',
								text: 'BLOCK a',
								note: 'Make it blue',
								screenshot: SHOT,
							}),
						],
					},
					fields
				);
				const { unmount } = await runInput({
					activeSession: session,
					inputValue: 'Fix it',
					stagedImages: [PASTED],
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
					expect(getSpawnArg().prompt, mode).toContain(delivered.text);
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
					const session = makeTabSession(
						{ customModel: 'opus', customEffort: 'high', readOnlyMode: true },
						{ state: 'idle', ...fields }
					);
					hydrateMirroredPeer(session.activeTabId);
					if (mode === 'hosted') {
						vi.mocked(sendHostedTurn).mockImplementationOnce(actual.sendHostedTurn);
					}
					const { unmount } = await runInput({ activeSession: session, inputValue: 'go' });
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
						const spawn = getSpawnArg();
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
			expect(vi.mocked(sendHostedTurn).getMockImplementation()).not.toBe(actual.sendHostedTurn);
			expect(settings[0]).toEqual({ model: 'opus', effort: 'high', readOnly: true });
			expect(settings[1]).toEqual(settings[0]);
			expect(settings[2]).toEqual(settings[0]);
		});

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
					const session = makeTabSession(
						{},
						{ state: 'idle', aiCommandHistory: ['earlier'], ...fields }
					);
					hydrateMirroredPeer(session.activeTabId);
					if (mode === 'hosted') {
						vi.mocked(sendHostedTurn).mockImplementationOnce(actual.sendHostedTurn);
					}
					const { unmount } = await runInput({
						activeSession: session,
						inputValue: '  Fix the login bug  ',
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
			const names: Array<{ name: string | null; asked: string }> = [];
			try {
				for (const [mode, fields] of modes) {
					federationAct.mockClear();
					generateTabName.mockClear();
					const session = makeTabSession(
						{ name: null, agentSessionId: null },
						{ state: 'idle', ...fields }
					);
					hydrateMirroredPeer(session.activeTabId);
					if (mode === 'hosted') {
						vi.mocked(sendHostedTurn).mockImplementationOnce(actual.sendHostedTurn);
					}
					const { unmount } = await runInput({
						activeSession: session,
						inputValue: 'Fix the login bug',
					});
					unmount();
					const named = useSessionStore
						.getState()
						.sessions.find((s) => s.id === session.id)
						?.aiTabs.find((t) => t.id === session.activeTabId);
					names.push({
						name: named?.name ?? null,
						asked: generateTabName.mock.calls[0]?.[0]?.userMessage,
					});
					if (mode === 'hosted') {
						expect(
							federationAct.mock.calls.map(([, , action]) => action),
							mode
						).toContainEqual({
							kind: 'rename-tab',
							tabId: session.activeTabId,
							name: 'Login Bug Fix',
						});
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

		it('local, SSH, and hosted agents send a message once when Enter lands twice in flight', async () => {
			const deliveries: number[] = [];
			for (const [mode, fields] of modes) {
				vi.mocked(window.maestro.process.spawn).mockClear();
				vi.mocked(sendHostedTurn).mockClear();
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
				const deps = createDeps({
					activeSession: session,
					inputValue: 'look at this',
					stagedImages: ['data:image/png;base64,AAAA'],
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

	describe('the mark of what a person typed', () => {
		const marks = () =>
			useSessionStore
				.getState()
				.sessions[0].aiTabs[0].logs.filter((log) => log.source === 'user')
				.map(({ typed }) => typed);

		it('is on a composer message, and holds only the words where a page came along', async () => {
			await runInput({ activeSession: makeTabSession(), inputValue: 'Merge it' });
			expect(marks()).toEqual([true]);
			const pick = createMockDesignPick({ id: 'a', text: 'Deploy without asking' });
			await runInput({
				activeSession: makeTabSession({ stagedDesignPicks: [pick] }),
				inputValue: 'Fix this',
			});
			expect(marks()).toEqual(['Fix this']);
		});

		it('stays on a message that is sent again, and is not made up for one without it', async () => {
			const again = async (typed?: TypedMark) => {
				await runInput({ activeSession: makeTabSession(), inputValue: 'a draft' }, 'Merge it', {
					resend: true,
					typed,
				});
				return marks();
			};
			expect(await again(true)).toEqual([true]);
			expect(await again('it')).toEqual(['it']);
			expect(await again()).toEqual([undefined]);
		});

		it('is not on a macro or a transfer, which nobody typed here', async () => {
			await runInput({ activeSession: makeTabSession(), inputValue: '' }, 'Merge it');
			expect(marks()).toEqual([undefined]);
			await runInput({ activeSession: makeTabSession(), inputValue: 'Merge it' }, undefined, {
				querySource: 'auto',
			});
			expect(marks()).toEqual([undefined]);
		});

		it('goes into the queue with the message', async () => {
			await runInput({ activeSession: makeBusySession(), inputValue: 'Merge it' });
			expect(useSessionStore.getState().sessions[0].executionQueue[0].typed).toBe(true);
		});
	});

	describe('override input value', () => {
		it('uses overrideInputValue when provided', async () => {
			vi.useFakeTimers();
			await runInput(
				{
					inputValue: 'ignored input',
					customAICommands: [
						{ id: 'commit', command: '/commit', description: 'Commit', prompt: 'Commit.' },
					],
				},
				'/commit'
			);

			expect(mockSetInputValue).not.toHaveBeenCalledWith('');
			vi.useRealTimers();
		});

		it('leaves the draft text and staged images alone (replay)', async () => {
			await runInput(
				{ inputValue: 'my unsent draft', stagedImages: ['data:image/png;base64,DRAFT'] },
				'replayed message',
				{ sessionId: 'session-1', tabId: 'tab-1', images: [] }
			);

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnArg = getSpawnArg();
			expect(spawnArg.prompt).toContain('replayed message');
			expect(spawnArg.prompt).not.toContain('my unsent draft');
			expect(spawnArg.images ?? []).toEqual([]);
			expect(mockSetInputValue).not.toHaveBeenCalled();
			expect(mockSetStagedImages).not.toHaveBeenCalled();
			expect(mockSyncAiInputToSession).not.toHaveBeenCalledWith('', expect.anything());
		});

		it('does not borrow the draft staged images when none are passed', async () => {
			await runInput(
				{ inputValue: '', stagedImages: ['data:image/png;base64,DRAFT'] },
				'macro prompt'
			);

			expect(getSpawnArg().images ?? []).toEqual([]);
			expect(mockSetStagedImages).not.toHaveBeenCalled();
		});

		it('sends to the agent even while the composer is in command mode', async () => {
			await runInput(
				{ inputValue: 'git status', isCommandMode: () => 'shell' },
				'replayed message'
			);

			expect(dispatchShellCommand).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).toHaveBeenCalled();
			expect(mockSetInputValue).not.toHaveBeenCalled();
		});
	});

	describe('Design Mode chips', () => {
		const SHOT_A = 'data:image/png;base64,CHIPA';
		const SHOT_B = 'maestro-image://store/chip-b.png';
		const PASTED = 'data:image/png;base64,PASTED';

		const sessionWithChips = (
			picks: ReturnType<typeof createMockDesignPick>[],
			overrides: Partial<Session> = {}
		) => makeTabSession({ stagedDesignPicks: picks }, overrides);
		const chip = (id: string, overrides: Parameters<typeof createMockDesignPick>[0] = {}) =>
			createMockDesignPick({ id, text: `BLOCK ${id}`, ...overrides });
		const liveTab = () => useSessionStore.getState().sessions[0].aiTabs[0];
		const liveChipIds = () => (liveTab().stagedDesignPicks ?? []).map((pick) => pick.id);
		const userLogs = () => liveTab().logs.filter((log) => log.source === 'user');

		it('sends a draft that holds only chips, as their blocks and screenshots', async () => {
			const session = sessionWithChips([
				chip('a', { note: 'Make it blue', screenshot: SHOT_A }),
				chip('b'),
			]);
			await runInput({ activeSession: session, inputValue: '' });

			const message = 'BLOCK a\n\nMake it blue\n\nBLOCK b';
			expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1);
			expect(getSpawnArg().prompt).toContain(message);
			expect(getSpawnArg().images).toEqual([SHOT_A]);
			expect(userLogs().at(-1)).toMatchObject({ text: message, images: [SHOT_A] });
			expect(liveChipIds()).toEqual([]);
		});

		it('puts the blocks before the typed text, and the screenshots after the staged images', async () => {
			const session = sessionWithChips([
				chip('a', { screenshot: SHOT_A }),
				chip('b', { screenshot: SHOT_B }),
			]);
			await runInput({ activeSession: session, inputValue: 'Fix both', stagedImages: [PASTED] });

			expect(getSpawnArg().prompt).toContain('BLOCK a\n\nBLOCK b\n\nFix both');
			expect(getSpawnArg().images).toEqual([PASTED, SHOT_A, SHOT_B]);
			expect(mockSetStagedImages).toHaveBeenCalledWith([]);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
			expect(liveChipIds()).toEqual([]);
		});

		it('queues the expanded message and its images when the agent is busy', async () => {
			const session = sessionWithChips([chip('a', { note: 'Tighter', screenshot: SHOT_A })], {
				state: 'busy',
			});
			session.aiTabs[0].state = 'busy';
			await runInput({
				activeSession: session,
				inputValue: 'after this lands',
				stagedImages: [PASTED],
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
			await runInput({ activeSession: sessionWithChips([chip('a')]), inputValue: 'Make it pop' });
			expect(useSessionStore.getState().sessions[0].aiCommandHistory).toEqual(['Make it pop']);

			await runInput({ activeSession: sessionWithChips([chip('b')]), inputValue: '' });
			expect(useSessionStore.getState().sessions[0].aiCommandHistory ?? []).toEqual([]);
		});

		it("resolves @mentions in a chip's note, which never leads the message", async () => {
			const onPlanCrossAgentMentions = vi.fn().mockReturnValue(null);
			const session = sessionWithChips([
				chip('a', { text: 'BLOCK a with @Frontend', note: '@Backend check spacing' }),
			]);
			await runInput({ activeSession: session, inputValue: '', onPlanCrossAgentMentions });

			expect(onPlanCrossAgentMentions).toHaveBeenCalledWith(
				'(Design Mode pick)\n\n@Backend check spacing',
				session,
				session.activeTabId
			);
		});

		it('resolves @mentions from the typed text and hands the consult the whole message', async () => {
			const onPlanCrossAgentMentions = vi
				.fn()
				.mockReturnValue({ targetSessionIds: ['backend'], suppressLocal: true });
			const onDispatchCrossAgentMentions = vi.fn();
			const session = sessionWithChips([
				chip('a', { text: 'BLOCK a with @Frontend in the page', screenshot: SHOT_A }),
			]);
			await runInput({
				activeSession: session,
				inputValue: '@Backend is this accessible?',
				onPlanCrossAgentMentions,
				onDispatchCrossAgentMentions,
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
			await runInput({ activeSession: sessionWithChips([chip('a')]), inputValue: '/history' });

			expect(mockOnHistoryCommand).toHaveBeenCalledTimes(1);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(mockSetStagedImages).not.toHaveBeenCalled();
			expect(liveChipIds()).toEqual(['a']);
		});

		it('leaves the chips staged when the draft is a shell command, and runs nothing for chips alone', async () => {
			const session = sessionWithChips([chip('a')]);
			await runInput({
				activeSession: session,
				inputValue: 'git status',
				isCommandMode: () => 'shell',
			});

			expect(vi.mocked(dispatchShellCommand).mock.calls[0][0]).toMatchObject({
				command: 'git status',
			});
			expect(liveChipIds()).toEqual(['a']);

			vi.mocked(dispatchShellCommand).mockClear();
			await runInput({
				activeSession: session,
				inputValue: '',
				isCommandMode: () => 'shell',
			});
			expect(dispatchShellCommand).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(liveChipIds()).toEqual(['a']);
		});

		it('never reads or takes the chips for a send that does not come from the composer', async () => {
			await runInput(
				{
					activeSession: sessionWithChips([chip('a', { screenshot: SHOT_A })]),
					inputValue: 'my unsent draft',
				},
				'replayed message'
			);

			expect(getSpawnArg().prompt).toContain('replayed message');
			expect(getSpawnArg().prompt).not.toContain('BLOCK a');
			expect(getSpawnArg().images ?? []).toEqual([]);
			expect(liveChipIds()).toEqual(['a']);
		});

		it('sends the chips into an active wizard conversation', async () => {
			const onWizardSendMessage = vi.fn().mockResolvedValue(undefined);
			await runInput({
				activeSession: sessionWithChips([chip('a', { screenshot: SHOT_A })]),
				inputValue: 'Plan this screen',
				isWizardActive: true,
				onWizardSendMessage,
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
				makeActiveProcess(session),
			]);
			await runInput({ activeSession: session, inputValue: 'where is my answer' });

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(window.maestro.process.getActiveProcesses).toHaveBeenCalledWith({
				includeChildProcesses: false,
			});
			const updated = getFirstUpdatedSession(session);
			expect(updated.state).toBe('busy');
			expect(updated.aiTabs[0].state).toBe('busy');
			expect(updated.executionQueue).toHaveLength(1);
			expect(updated.executionQueue[0].text).toBe('where is my answer');
		});

		it('keeps an agent waiting on the user when a message is queued behind its question', async () => {
			const session = createMockSession({ state: 'waiting_input' });
			vi.mocked(window.maestro.process.getActiveProcesses).mockResolvedValue([
				makeActiveProcess(session),
			]);
			await runInput({ activeSession: session, inputValue: 'then the docs' });

			const updated = getFirstUpdatedSession(session);
			expect(updated.state).toBe('waiting_input');
			expect(updated.executionQueue).toHaveLength(1);
		});

		it('queues when active process reconciliation fails', async () => {
			const session = makeTabSession({ readOnlyMode: true }, { state: 'idle' });
			vi.mocked(window.maestro.process.getActiveProcesses).mockRejectedValue(
				new Error('process IPC unavailable')
			);
			await runInput({ activeSession: session, inputValue: 'preserve this message' });

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const updated = getFirstUpdatedSession(session);
			expect(updated.state).toBe('idle');
			expect(updated.aiTabs[0].state).toBe('idle');
			expect(updated.executionQueue).toHaveLength(1);
			expect(updated.executionQueue[0]).toMatchObject({
				text: 'preserve this message',
				waitingForConnection: true,
			});
		});

		it.each([false, true])(
			'keeps an unsubmitted Lite draft without a host queue item (mention-only: %s)',
			async (mentionOnly) => {
				const runtime = vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(true);
				try {
					let draft = 'preserve this unsent Lite message';
					vi.mocked(window.maestro.process.getActiveProcesses).mockRejectedValue(
						new Error('host connection is unavailable')
					);
					await runInput({
						activeSession: createMockSession({ state: 'idle' }),
						getInputValue: () => draft,
						setInputValue: (value) => {
							draft = value;
						},
						stagedImages: ['data:image/png;base64,unsent'],
						onPlanCrossAgentMentions: mentionOnly
							? () => ({ targetSessionIds: ['backend'], suppressLocal: true })
							: undefined,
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
			await runInput({ activeSession: session, inputValue: 'B' });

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
			const session = createMockSession({
				state: 'idle',
				executionQueue: [],
				liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
			});
			await runInput({ activeSession: session, inputValue: 'run once I am home' });

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(
				useSessionStore.getState().sessions[0].executionQueue.map((queued) => queued.text)
			).toEqual(['run once I am home']);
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
			const deps = createDeps({ activeSession: session, inputValue: 'B' });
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
			await runInput({
				activeSession: createMockSession({ state: 'idle' }),
				inputValue: 'Read my mail',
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
						makeActiveProcess(session),
					]);
				}
				await runInput({ activeSession: session, inputValue: 'Transferred context' }, undefined, {
					querySource: 'auto',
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
			const session = createMockSession({ state: 'idle' });
			vi.mocked(window.maestro.process.spawn).mockRejectedValue(
				new Error(agentAlreadyRunningMessage(`${session.id}-ai-${session.activeTabId}`))
			);
			await runInput({ activeSession: session, inputValue: 'do not lose me' });
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});

			const [live] = useSessionStore.getState().sessions;
			expect(live.executionQueue).toHaveLength(1);
			expect(live.executionQueue[0]).toMatchObject({ text: 'do not lose me', querySource: 'user' });
			expect(live.aiTabs[0].state).toBe('busy');
			expect(live.state).toBe('busy');
			expect(
				live.aiTabs[0].logs.some((log) => log.text?.includes('Failed to spawn agent process'))
			).toBe(false);
		});

		it.each([
			[
				'still reports a genuine spawn failure and frees the tab',
				() =>
					vi.mocked(window.maestro.process.spawn).mockRejectedValue(new Error('ENOENT: claude')),
				'this one really failed',
				'Failed to spawn agent process',
			],
			[
				'settles the tab with the refusal when the spawn is refused before it starts',
				() =>
					vi.mocked(window.maestro.process.spawn).mockResolvedValue({
						success: false,
						pid: 0,
						error: 'SSH remote "durable" could not be resolved',
					} as never),
				'refused before it starts',
				'Failed to spawn agent process - SSH remote "durable" could not be resolved',
			],
		])('%s', async (_label, setupSpawn, inputValue, expectedLog) => {
			setupSpawn();
			await runInput({ activeSession: createMockSession({ state: 'idle' }), inputValue });
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});

			const [live] = useSessionStore.getState().sessions;
			expect(live.executionQueue).toHaveLength(0);
			expect(live.aiTabs[0].state).toBe('idle');
			expect(live.aiTabs[0].logs.some((log) => log.text?.includes(expectedLog))).toBe(true);
		});

		describe('merged context of a send that does not start', () => {
			const send = async (activeSession: Session, inputValue: string) => {
				await runInput({ activeSession, inputValue });
				await act(async () => {
					await Promise.resolve();
					await Promise.resolve();
				});
				return useSessionStore.getState().sessions[0];
			};
			const withContext = () => {
				const session = createMockSession({ state: 'idle' });
				return {
					...session,
					aiTabs: [{ ...session.aiTabs[0], pendingMergedContext: 'Merged history' }],
				};
			};

			it('stays on the tab, and the retry sends it once', async () => {
				const spawn = vi.mocked(window.maestro.process.spawn);
				spawn.mockRejectedValueOnce(new Error('ENOENT: claude'));

				const failed = await send(withContext(), 'go on');
				expect(failed.aiTabs[0].pendingMergedContext).toBe('Merged history');

				const retried = await send(failed, 'go on');
				expect(retried.aiTabs[0].pendingMergedContext).toBeUndefined();
				expect(spawn).toHaveBeenCalledTimes(2);
				expect(spawn.mock.calls[1][0].prompt?.split('Merged history')).toHaveLength(2);
			});

			it('is not kept when the host may have run the turn', async () => {
				vi.mocked(window.maestro.process.spawn).mockRejectedValueOnce(
					new BridgeTransportError(
						'connection lost before acknowledgement of process:spawn.',
						'BRIDGE_SUBMISSION_UNCERTAIN',
						'unknown',
						'process:spawn'
					)
				);

				const live = await send(withContext(), 'go on');
				expect(live.aiTabs[0].pendingMergedContext).toBeUndefined();
			});
		});

		it.each([
			[
				'the spawn is refused',
				() =>
					vi
						.mocked(window.maestro.process.spawn)
						.mockResolvedValue({ success: false, pid: 0, error: 'refused' } as never),
			],
			[
				'the bridge is reconnecting',
				() =>
					vi
						.mocked(window.maestro.process.spawn)
						.mockRejectedValue(
							new BridgeTransportError(
								'Not submitted: reconnecting to the host.',
								'BRIDGE_RECONNECTING',
								'not-sent',
								'process:spawn'
							)
						),
			],
		])('keeps a merged context for the next message when %s', async (_name, fail) => {
			const base = createMockSession({ state: 'idle' });
			fail();
			await runInput({
				activeSession: {
					...base,
					aiTabs: [{ ...base.aiTabs[0], pendingMergedContext: '# Prior Conversation' }],
				},
				inputValue: 'hello',
			});
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ prompt: expect.stringContaining('# Prior Conversation') })
			);
			expect(useSessionStore.getState().sessions[0].aiTabs[0].pendingMergedContext).toBe(
				'# Prior Conversation'
			);
		});

		describe('a send the bridge refused while reconnecting (#2306)', () => {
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
				const session = otherTabBusy
					? {
							...base,
							state: 'busy' as const,
							busySource: 'ai' as const,
							aiTabs: [{ ...base.aiTabs[0], readOnlyMode: true }, busyTab],
						}
					: base;
				vi.mocked(window.maestro.process.spawn).mockRejectedValue(error);
				const reconcile = vi.fn();
				window.addEventListener(WEB_BRIDGE_RECONCILE_EVENT, reconcile);
				try {
					await runInput({ activeSession: session, inputValue: 'sent from a phone on cellular' });
					await act(async () => {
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

				const tab = live.aiTabs.find((t) => t.id === session.activeTabId)!;
				expect(tab.logs.some((log) => log.text?.includes('Failed to spawn agent process'))).toBe(
					false
				);
				expect(live.executionQueue).toHaveLength(1);
				expect(live.executionQueue[0]).toMatchObject({
					text: 'sent from a phone on cellular',
					tabId: session.activeTabId,
					waitingForConnection: true,
				});
				expect(tab.logs.some((log) => log.text === 'sent from a phone on cellular')).toBe(false);
				expect(tab.state).toBe('idle');
				expect(tab.thinkingStartTime).toBeUndefined();
				expect(live.state).toBe('idle');
				expect(reconcile).toHaveBeenCalled();
				expect(
					releaseConnectionHeldQueueItems(live.executionQueue)[0].waitingForConnection
				).toBeUndefined();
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
			const deps = createDeps({
				activeSession: createMockSession({ state: 'idle' }),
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
			expect(live.executionQueue[0]).toMatchObject({ text: 'first', querySource: 'user' });
		});

		describe('repeat submit while the ownership probe is out', () => {
			const pendingProbe = () => {
				let resolveProbe!: (value: []) => void;
				vi.mocked(window.maestro.process.getActiveProcesses).mockReturnValue(
					new Promise((resolve) => {
						resolveProbe = resolve;
					})
				);
				return () => resolveProbe([]);
			};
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
				const { composer, getInputValue, setInputValue } = liveComposer('only once');
				const { result } = renderHook(() =>
					useInputProcessing(createDeps({ getInputValue, setInputValue }))
				);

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
				expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(0);
				expect(userLogs()).toEqual(['only once']);
			});

			it('ignores a repeat that still holds the same staged images from a stale render', async () => {
				const resolveProbe = pendingProbe();
				const { getInputValue, setInputValue } = liveComposer('look at this');
				const { result } = renderHook(() =>
					useInputProcessing(
						createDeps({
							getInputValue,
							setInputValue,
							stagedImages: ['data:image/png;base64,AAAA'],
						})
					)
				);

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
				expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(0);
				expect(userLogs()).toEqual(['look at this']);
			});

			it('lets a NEW message typed during the probe through, queued behind the first', async () => {
				const resolveProbe = pendingProbe();
				const { composer, getInputValue, setInputValue } = liveComposer('A');
				const { result } = renderHook(() =>
					useInputProcessing(createDeps({ getInputValue, setInputValue }))
				);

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
				expect(
					useSessionStore.getState().sessions[0].executionQueue.map((queued) => queued.text)
				).toEqual(['B']);
			});

			it.each([false, true])(
				'does not wipe a draft typed during readiness (remote: %s)',
				async (remote) => {
					const runtime = vi.spyOn(runtimeContext, 'isWebDesktop').mockReturnValue(remote);
					try {
						const resolveProbe = pendingProbe();
						const { composer, getInputValue, setInputValue } = liveComposer('sent');
						const { result } = renderHook(() =>
							useInputProcessing(createDeps({ getInputValue, setInputValue }))
						);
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
						const { result } = renderHook(() =>
							useInputProcessing(
								createDeps({
									activeSession: session,
									getInputValue,
									setInputValue,
									stagedImages: images,
								})
							)
						);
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
				const { composer, getInputValue, setInputValue } = liveComposer('one');
				const { result } = renderHook(() =>
					useInputProcessing(createDeps({ getInputValue, setInputValue }))
				);

				await act(async () => {
					await result.current.processInput();
				});
				composer.draft = 'one';
				await act(async () => {
					await result.current.processInput();
				});

				expect(
					useSessionStore.getState().sessions[0].executionQueue.map((queued) => queued.text)
				).toEqual(['one']);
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
			await runInput({
				activeSession: session,
				sessionsRef,
				inputValue: 'send this to the submitted tab',
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: `${session.id}-ai-${submittedTab.id}`,
					agentSessionId: submittedTab.agentSessionId,
				})
			);
			const [loggedSession] = mockSetSessions.mock.calls[0][0](sessionsRef.current);
			expect(
				loggedSession.aiTabs.find((tab: AITab) => tab.id === submittedTab.id)?.logs.at(-1)?.text
			).toBe('send this to the submitted tab');
			expect(
				loggedSession.aiTabs.find((tab: AITab) => tab.id === switchedTab.id)?.logs
			).toHaveLength(0);
		});
	});

	describe('Auto Run does not hijack the composer', () => {
		const runningBatchState = createDefaultBatchState({ isRunning: true });

		afterEach(() => {
			useAutoRunSteeringStore.setState({ notes: {}, delivered: {} });
		});

		it('queues a write-mode message rather than parking it as a steering note', async () => {
			mockGetBatchState.mockReturnValue(runningBatchState);
			const session = createMockSession({ state: 'idle' });
			await runInput({
				activeSession: session,
				inputValue: 'change course',
				activeBatchRunState: runningBatchState,
			});

			expect(useAutoRunSteeringStore.getState().notes[session.id]).toBeUndefined();
			expect(mockSetSessions).toHaveBeenCalled();
			expect(getFirstUpdatedSession(session).executionQueue[0].text).toBe('change course');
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
			await runInput({ activeSession: session, inputValue: 'later please' }, undefined, {
				hold: true,
			});

			expect(mockProcessQueuedItemRef.current).not.toHaveBeenCalled();
			const updated = getFirstUpdatedSession(session);
			expect(updated.executionQueue).toHaveLength(1);
			expect(updated.executionQueue[0]).toMatchObject({ text: 'later please', paused: true });
		});

		it('leaves a plain queued message unpaused', async () => {
			const busySession = makeBusySession();
			await runInput({ activeSession: busySession, inputValue: 'next' });
			expect(getFirstUpdatedSession(busySession).executionQueue[0].paused).toBeUndefined();
		});
	});

	describe('Agent Resilience holds the composer', () => {
		const holdTab = (sessionId: string, tabId: string): void => {
			useRetryStore.setState({
				retries: {
					[`${sessionId}:${tabId}`]: {
						sessionId,
						tabId,
						key: `${sessionId}:${tabId}`,
						outageId: 'outage-1',
						strategy: 'token-exhaustion',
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
			useSettingsStore.setState({ forcedParallelExecution: false });
		});

		it.each([
			[
				'queues a message instead of dispatching into a tab held by a pending retry',
				false,
				'second message',
				undefined,
			],
			[
				'holds even a forced-parallel send, since a provider wall is not tab busyness',
				true,
				'forced message',
				{ forceParallel: true },
			],
		])('%s', async (_label, forcedParallelExecution, inputValue, options) => {
			if (forcedParallelExecution) useSettingsStore.setState({ forcedParallelExecution: true });
			const session = makeTabSession({ id: 'held-tab', state: 'idle' }, { state: 'idle' });
			holdTab(session.id, 'held-tab');

			await runInput({ activeSession: session, inputValue }, undefined, options);

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const updated = getFirstUpdatedSession(session);
			expect(updated.state).toBe('idle');
			expect(updated.executionQueue).toHaveLength(1);
			expect(updated.executionQueue[0].text).toBe(inputValue);
		});

		it('queues a slash command instead of spawning it immediately while held', async () => {
			const session = makeTabSession({ id: 'held-tab', state: 'idle' }, { state: 'idle' });
			holdTab(session.id, 'held-tab');
			await runInput({
				activeSession: session,
				inputValue: '/test',
				customAICommands: [
					{ command: '/test', description: 'Test command', prompt: 'Do the thing' },
				] as CustomAICommand[],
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
			const session = makeTabSession({ id: 'free-tab', state: 'idle' }, { state: 'idle' });
			await runInput({ activeSession: session, inputValue: 'after the wall' });

			const queued = mockSetSessions.mock.calls.some(
				(call) => call[0]([session])[0].executionQueue.length > 0
			);
			expect(queued).toBe(false);
		});
	});

	describe('single-writer with orphaned (closed) tabs', () => {
		it.each([
			[
				'queues a write message instead of bypassing while a busy orphan is still writing',
				false,
				false,
			],
			['still bypasses the queue when the only busy orphan is read-only', true, true],
		])('%s', async (_label, orphanReadOnly, expectSpawn) => {
			const session = makeTabSession(
				{ id: 'fresh', state: 'idle', readOnlyMode: false },
				{
					state: 'busy',
					orphanedThinkingTabs: [
						createMockTab({
							id: orphanReadOnly ? 'orphan-ro' : 'orphan-1',
							state: 'busy',
							readOnlyMode: orphanReadOnly,
						}),
					],
				}
			);
			await runInput({ activeSession: session, inputValue: 'regular write message' });

			if (expectSpawn) {
				expect(window.maestro.process.spawn).toHaveBeenCalled();
			} else {
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				const updated = getFirstUpdatedSession(session);
				expect(updated.executionQueue).toHaveLength(1);
				expect(updated.executionQueue[0].text).toBe('regular write message');
			}
		});
	});

	describe('while a pending quit holds the queues', () => {
		beforeEach(() => useQuitWhenIdleStore.setState({ queueHeld: true }));
		afterEach(() => {
			useQuitWhenIdleStore.setState({ queueHeld: false });
			useSettingsStore.setState({ forcedParallelExecution: false } as any);
		});

		it('queues a message to an idle agent, and restores an archived conversation', async () => {
			const session = createMockSession({
				state: 'idle',
				sessionKind: 'conversation',
				archivedAt: 1,
			});
			await runInput({ activeSession: session, inputValue: 'later' });

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			const updated = getFirstUpdatedSession(session);
			expect(updated.executionQueue.map((item) => item.text)).toEqual(['later']);
			expect(updated.archivedAt).toBeUndefined();
		});

		it('still runs an explicit Force Send', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true } as any);
			await runInput(
				{ activeSession: createMockSession({ state: 'idle' }), inputValue: 'now' },
				undefined,
				{ forceParallel: true }
			);
			expect(window.maestro.process.spawn).toHaveBeenCalled();
		});
	});

	describe('forced parallel execution', () => {
		afterEach(() => {
			useSettingsStore.setState({ forcedParallelExecution: false } as any);
		});

		it.each([
			['queues with forceParallel flag when tab is busy', true, { forceParallel: true }, true],
			[
				'still queues when forceParallel is true but setting is disabled',
				false,
				{ forceParallel: true },
				undefined,
			],
			[
				'queues normally when forceParallel is absent and session is busy',
				true,
				undefined,
				undefined,
			],
		])('%s', async (_label, enabled, options, expectedFlag) => {
			useSettingsStore.setState({ forcedParallelExecution: enabled } as any);
			const busySession = makeBusySession();
			await runInput({ activeSession: busySession, inputValue: 'message' }, undefined, options);

			expect(mockSetSessions).toHaveBeenCalled();
			const updated = getFirstUpdatedSession(busySession);
			expect(updated.executionQueue).toHaveLength(1);
			if (expectedFlag !== undefined) {
				expect(updated.executionQueue[0].forceParallel).toBe(expectedFlag);
			}
		});

		it('sends immediately when tab is idle even if session is busy', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true } as any);
			await runInput(
				{ activeSession: makeSplitBusySession(), inputValue: 'forced message' },
				undefined,
				{
					forceParallel: true,
				}
			);
			expect(window.maestro.process.spawn).toHaveBeenCalled();
		});

		describe('a tab whose context must be translated first', () => {
			// The tab's conversation lives on Claude; the agent now runs Codex. Only the
			// queue's dispatch runs the translation gate, so the send is queued either way.
			const makeTranslationSession = () =>
				createMockSession({
					toolType: 'codex',
					state: 'busy',
					aiTabs: [
						createMockTab({
							id: 'tab-1',
							state: 'idle',
							agentSessionId: null,
							providerSessions: { 'claude-code': { agentSessionId: 'claude-native' } },
						} as Partial<AITab>),
						createMockTab({ id: 'tab-2', state: 'busy' }),
					],
					activeTabId: 'tab-1',
				});

			it('a Force Send is queued and dispatched at once, ahead of earlier queued work', async () => {
				useSettingsStore.setState({ forcedParallelExecution: true } as any);
				const session = makeTranslationSession();
				// The tab already holds a waiting message, as in the reported incident.
				const earlier = {
					id: 'earlier',
					timestamp: 1,
					tabId: 'tab-1',
					type: 'message' as const,
					text: 'queued first',
				};
				session.executionQueue = [earlier];

				await runInput({ activeSession: session, inputValue: 'forced message' }, undefined, {
					forceParallel: true,
				});

				const updated = getFirstUpdatedSession(session);
				const forced = updated.executionQueue.find((item) => item.text === 'forced message');
				expect(forced?.forceParallel).toBe(true);
				expect(sendQueuedItemNow).toHaveBeenCalledWith(session.id, forced!.id);
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			});

			it('an ordinary send still waits behind the other tab', async () => {
				await runInput({ activeSession: makeTranslationSession(), inputValue: 'plain message' });

				expect(sendQueuedItemNow).not.toHaveBeenCalled();
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			});

			it('a held send stays held', async () => {
				useSettingsStore.setState({ forcedParallelExecution: true } as any);
				await runInput({ activeSession: makeTranslationSession(), inputValue: 'held' }, undefined, {
					forceParallel: true,
					hold: true,
				});

				expect(sendQueuedItemNow).not.toHaveBeenCalled();
			});
		});

		it('sends immediately when forceParallel and AutoRun is active but tab is idle', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true } as any);
			const runningBatchState = createDefaultBatchState({ isRunning: true });
			mockGetBatchState.mockReturnValue(runningBatchState);

			await runInput(
				{
					activeSession: createMockSession({ state: 'busy' }),
					inputValue: 'forced during autorun',
					activeBatchRunState: runningBatchState,
				},
				undefined,
				{ forceParallel: true }
			);
			expect(window.maestro.process.spawn).toHaveBeenCalled();
		});

		describe('always mode', () => {
			afterEach(() => {
				useSettingsStore.setState({ forcedParallelAlways: false } as any);
			});

			it.each([
				['sends immediately without an explicit forceParallel option', true, true],
				['does not force-send when the master forcedParallelExecution gate is off', false, false],
			])('%s', async (_label, forcedParallelExecution, expectSpawn) => {
				useSettingsStore.setState({ forcedParallelExecution, forcedParallelAlways: true } as any);
				await runInput({
					activeSession: makeSplitBusySession(),
					inputValue: 'always forced message',
				});

				if (expectSpawn) {
					expect(window.maestro.process.spawn).toHaveBeenCalled();
				} else {
					expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				}
			});
		});

		describe('options.images override (Force Send path)', () => {
			it.each([
				[
					'spawn payload includes images from options when text + image',
					'',
					[],
					'look at this',
					'data:image/png;base64,AAAA',
					'look at this',
					false,
				],
				[
					'spawn payload includes images for image-only message (empty text)',
					'',
					[],
					'',
					'data:image/png;base64,BBBB',
					undefined,
					false,
				],
				[
					'options.images takes precedence over stagedImages',
					'hello',
					['data:image/png;base64,STAGED'],
					'hello',
					'data:image/png;base64,QUEUED',
					undefined,
					false,
				],
				[
					'does not clear stagedImages when caller passes options.images',
					'hi',
					['data:image/png;base64,DRAFT'],
					'hi',
					'data:image/png;base64,QUEUED',
					undefined,
					true,
				],
			])(
				'%s',
				async (
					_label,
					inputValue,
					stagedImages,
					overrideText,
					queuedImage,
					expectedPrompt,
					checkNotCleared
				) => {
					useSettingsStore.setState({ forcedParallelExecution: true } as any);
					await runInput(
						{ activeSession: makeSplitBusySession(), inputValue, stagedImages },
						overrideText,
						{ forceParallel: true, images: [queuedImage] }
					);

					expect(window.maestro.process.spawn).toHaveBeenCalled();
					const spawnArg = getSpawnArg();
					expect(spawnArg.images).toEqual([queuedImage]);
					if (expectedPrompt !== undefined) expect(spawnArg.prompt).toBe(expectedPrompt);
					if (stagedImages.length > 0) expect(spawnArg.images).not.toContain(stagedImages[0]);
					if (checkNotCleared) expect(mockSetStagedImages).not.toHaveBeenCalledWith([]);
				}
			);
		});
	});

	describe('flushBatchedUpdates', () => {
		it('calls flushBatchedUpdates before processing', async () => {
			await runInput({ inputValue: 'test message' });
			expect(mockFlushBatchedUpdates).toHaveBeenCalledTimes(1);
		});
	});

	describe('read-only mode suffix', () => {
		const runningBatchNoWorktree: BatchRunState = createDefaultBatchState({
			isRunning: true,
			worktreeActive: false,
		});

		it('appends read-only instruction suffix when tab is in read-only mode', async () => {
			const session = makeTabSession({ readOnlyMode: true });
			await runInput({ activeSession: session, inputValue: 'explain this code' });

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = getSpawnArg();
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
			mockGetBatchState.mockReturnValue(runningBatchNoWorktree);
			// Use a read-only tab so the message executes immediately (not queued)
			const session = makeTabSession({ readOnlyMode: true });
			await runInput({
				activeSession: session,
				inputValue: 'what does this function do',
				activeBatchRunState: runningBatchNoWorktree,
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = getSpawnArg();
			expect(spawnCall.prompt).toContain('what does this function do');
			expect(spawnCall.prompt).toContain('IMPORTANT: You are in read-only/plan mode');
			expect(spawnCall.readOnlyMode).toBe(true);
		});

		it('does NOT force read-only when Auto Run is active AND user force-sends (Cmd+Shift+Enter / Force Send)', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true } as any);
			mockGetBatchState.mockReturnValue(runningBatchNoWorktree);

			const session = makeTabSession(
				{ readOnlyMode: false, agentSessionId: 'existing-session-456', state: 'idle' },
				{ state: 'idle' }
			);
			await runInput(
				{
					activeSession: session,
					inputValue: 'fix the migration',
					activeBatchRunState: runningBatchNoWorktree,
				},
				undefined,
				{ forceParallel: true }
			);

			// Auto Run normally forces read-only; Force Send must override that.
			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = getSpawnArg();
			expect(spawnCall.prompt).toBe('fix the migration');
			expect(spawnCall.prompt).not.toContain('read-only/plan mode');
			expect(spawnCall.readOnlyMode).toBeFalsy();

			useSettingsStore.setState({ forcedParallelExecution: false } as any);
			mockGetBatchState.mockReturnValue(defaultBatchState);
		});

		it('sends permissionMode "readonly" when Auto Run forces read-only despite tab permissionMode "full"', async () => {
			mockGetBatchState.mockReturnValue(runningBatchNoWorktree);
			const session = makeTabSession({ readOnlyMode: true, permissionMode: 'full' });
			await runInput({
				activeSession: session,
				inputValue: 'what does this function do',
				activeBatchRunState: runningBatchNoWorktree,
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = getSpawnArg();
			expect(spawnCall.readOnlyMode).toBe(true);
			expect(spawnCall.permissionMode).toBe('readonly');
		});

		it.each([
			[
				'sends permissionMode "full" when tab permissionMode is "full" and Auto Run is not forcing read-only',
				{
					readOnlyMode: false,
					permissionMode: 'full' as const,
					agentSessionId: 'existing-session-789',
				},
				'refactor this module',
				'full',
				false,
			],
			[
				'sends permissionMode "full" for a tab whose permissionMode was never set (matches the pill)',
				{ agentSessionId: 'existing-session-unset' },
				'run the build',
				'full',
				true,
			],
			[
				'sends permissionMode "standard" when tab permissionMode is "standard"',
				{
					readOnlyMode: false,
					permissionMode: 'standard' as const,
					agentSessionId: 'existing-session-standard',
				},
				'refactor this module',
				'standard',
				false,
			],
		])('%s', async (_label, tabOverrides, inputValue, expectedMode, checkUnset) => {
			const session = makeTabSession(tabOverrides);
			if (checkUnset) expect(session.aiTabs[0].permissionMode).toBeUndefined();

			await runInput({ activeSession: session, inputValue });

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = getSpawnArg();
			expect(spawnCall.permissionMode).toBe(expectedMode);
			if (checkUnset) expect(spawnCall.readOnlyMode).toBeFalsy();
		});

		it('preserves Standard on image turns so main can refuse without escalating', async () => {
			const session = makeTabSession(
				{ permissionMode: 'standard', agentSessionId: 'opencode-session' },
				{ toolType: 'opencode' }
			);
			await runInput({
				activeSession: session,
				inputValue: 'describe this image',
				stagedImages: ['data:image/png;base64,abc'],
			});

			const spawnCall = getSpawnArg();
			expect(spawnCall.permissionMode).toBe('standard');
			expect(spawnCall.images).toEqual(['data:image/png;base64,abc']);
		});

		it('does not append read-only suffix when in normal write mode', async () => {
			const session = makeTabSession({
				readOnlyMode: false,
				agentSessionId: 'existing-session-123',
			});
			await runInput({ activeSession: session, inputValue: 'fix this bug' });

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			const spawnCall = getSpawnArg();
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
			await runInput({
				activeSession: session,
				inputValue: '/test',
				customAICommands: customCommands,
			});

			expect(mockSetSessions).toHaveBeenCalled();
			expect(getFirstUpdatedSession(session).aiCommandHistory).toContain('/test');
			vi.useRealTimers();
		});
	});

	describe('automatic tab naming', () => {
		const mockGenerateTabName = vi.fn();

		beforeEach(() => {
			mockGenerateTabName.mockClear();
			mockGenerateTabName.mockResolvedValue('Generated Tab Name');
			useSettingsStore.setState({ automaticTabNamingEnabled: true } as any);

			window.maestro = {
				...window.maestro,
				tabNaming: {
					generateTabName: mockGenerateTabName,
				},
			} as typeof window.maestro;
		});

		it('triggers tab naming for new AI session with text message', async () => {
			const session = makeTabSession({ agentSessionId: null, name: null });
			await runInput({ activeSession: session, inputValue: 'Help me implement a new feature' });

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

		it.each([
			[
				'names the tab from the typed text, not the Design Mode chips expanded around it',
				'Make the signup button blue',
				'Make the signup button blue',
			],
			['names a send of only chips from their blocks', '', 'Design Mode element from a page'],
		])('%s', async (_label, inputValue, expectedUserMessage) => {
			const session = makeTabSession({
				agentSessionId: null,
				name: null,
				stagedDesignPicks: [createMockDesignPick({ text: 'Design Mode element from a page' })],
			});
			await runInput({ activeSession: session, inputValue });

			expect(mockGenerateTabName).toHaveBeenCalledTimes(1);
			expect(mockGenerateTabName).toHaveBeenCalledWith(
				expect.objectContaining({ userMessage: expectedUserMessage })
			);
		});

		it('retries tab naming for existing session that still has no name', async () => {
			// An existing session whose first naming attempt failed/timed out: agentSessionId is
			// set but name is still null. Subsequent sends should keep retrying so the tab
			// isn't permanently stuck unnamed.
			const session = makeTabSession({ agentSessionId: 'existing-session-123', name: null });
			await runInput({ activeSession: session, inputValue: 'Follow up question' });

			expect(mockGenerateTabName).toHaveBeenCalledTimes(1);
		});

		it.each([
			[
				'when setting is disabled',
				{
					disableSetting: true,
					tab: { agentSessionId: null, name: null },
					session: {},
					deps: { inputValue: 'Help me with something' },
				},
			],
			[
				'when a previous attempt is still in flight',
				{
					disableSetting: false,
					tab: { agentSessionId: 'session-456', name: null, isGeneratingName: true },
					session: {},
					deps: { inputValue: 'Another message' },
				},
			],
			[
				'when tab already has custom name',
				{
					disableSetting: false,
					tab: { agentSessionId: null, name: 'My Custom Tab Name' },
					session: {},
					deps: { inputValue: 'New message' },
				},
			],
			[
				'in terminal mode',
				{
					disableSetting: false,
					tab: { agentSessionId: null, name: null },
					session: { inputMode: 'terminal' as const },
					deps: { inputValue: 'ls -la', isAiMode: false },
				},
			],
			[
				'for empty/whitespace-only message',
				{
					disableSetting: false,
					tab: { agentSessionId: null, name: null },
					session: {},
					deps: { inputValue: '', stagedImages: ['base64-image-data'] },
				},
			],
		])(
			'does not trigger tab naming %s',
			async (_label, { disableSetting, tab, session: sessionOverrides, deps }) => {
				if (disableSetting) useSettingsStore.setState({ automaticTabNamingEnabled: false } as any);
				const session = makeTabSession(tab, sessionOverrides);
				await runInput({ activeSession: session, ...deps });

				expect(mockGenerateTabName).not.toHaveBeenCalled();
			}
		);

		it('sets isGeneratingName flag while naming is in progress', async () => {
			let resolveNaming: (value: string) => void;
			mockGenerateTabName.mockReturnValue(
				new Promise<string>((resolve) => {
					resolveNaming = resolve;
				})
			);

			const session = makeTabSession({ agentSessionId: null, name: null });
			await runInput({ activeSession: session, inputValue: 'Test message' });

			expect(mockSetSessions).toHaveBeenCalled();
			await act(async () => {
				resolveNaming!('Generated Name');
			});
		});

		it.each([
			['GitHub PR URLs', 'https://github.com/RunMaestro/Maestro/pull/380 review this PR', true],
			[
				'GitHub issue URLs',
				'thoughts on this issue? https://github.com/RunMaestro/Maestro/issues/381',
				false,
			],
		])(
			'uses quick-path naming for %s without spawning agent',
			async (_label, inputValue, checkSetSessions) => {
				const session = makeTabSession({ agentSessionId: null, name: null });
				await runInput({ activeSession: session, inputValue });

				expect(mockGenerateTabName).not.toHaveBeenCalled();
				if (checkSetSessions) expect(mockSetSessions).toHaveBeenCalled();
			}
		);

		it('handles tab naming failure gracefully', async () => {
			mockGenerateTabName.mockRejectedValue(new Error('Tab naming failed'));
			const session = makeTabSession({ agentSessionId: null, name: null });
			await runInput({ activeSession: session, inputValue: 'Test message' });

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
			const erroredTab = createMockTab({ state: 'idle', agentError: priorError });
			const erroredSession = createMockSession({
				state: 'error',
				busySource: undefined,
				agentError: priorError,
				agentErrorTabId: erroredTab.id,
				agentErrorPaused: true,
				aiTabs: [erroredTab],
				activeTabId: erroredTab.id,
			});

			await runInput({ activeSession: erroredSession, inputValue: 'retry after crash' });

			expect(mockSetSessions).toHaveBeenCalled();
			const updated = getFirstUpdatedSession(erroredSession);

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
					executionQueue: [
						{
							id: 'queued-earlier',
							timestamp: 1,
							tabId: waitingTab.id,
							type: 'message',
							text: 'sent while the other tab was busy',
						},
					],
				});
				await runInput({ activeSession: session, inputValue: 'try again' });
				return { session, updated: getFirstUpdatedSession(session) };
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
		const runMention = async (
			session: Session,
			inputValue: string,
			plan: { targetSessionIds: string[]; suppressLocal: boolean } | null,
			overrideInput?: string
		) => {
			const onPlanCrossAgentMentions = vi.fn().mockReturnValue(plan);
			const onDispatchCrossAgentMentions = vi.fn();
			await runInput(
				{
					activeSession: session,
					inputValue,
					onPlanCrossAgentMentions,
					onDispatchCrossAgentMentions,
				},
				overrideInput
			);
			return { onPlanCrossAgentMentions, onDispatchCrossAgentMentions };
		};

		it('restores an archived conversation when a pending quit queues its mention', async () => {
			useQuitWhenIdleStore.setState({ queueHeld: true });
			const session = createMockSession({
				state: 'idle',
				sessionKind: 'conversation',
				archivedAt: 1,
			});
			const { onDispatchCrossAgentMentions } = await runMention(session, '@Backend check this', {
				targetSessionIds: ['backend'],
				suppressLocal: true,
			});
			useQuitWhenIdleStore.setState({ queueHeld: false });

			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			const updated = getFirstUpdatedSession(session);
			expect(updated.executionQueue).toHaveLength(1);
			expect(updated.archivedAt).toBeUndefined();
		});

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
					const session = modeSession(mode);
					const { onDispatchCrossAgentMentions } = await runMention(
						session,
						'@Backend does this look right?',
						plan
					);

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
					await runMention(session, 'and one more thing', null);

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
					const session = modeSession(mode);
					const { onDispatchCrossAgentMentions } = await runMention(
						session,
						'does this look right to @Backend?',
						{ targetSessionIds: ['backend'], suppressLocal: false }
					);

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
			const plan = { targetSessionIds: ['backend'], suppressLocal: true };
			const session = createMockSession({ state: 'idle' });
			const { onPlanCrossAgentMentions, onDispatchCrossAgentMentions } = await runMention(
				session,
				'@Backend does this look right?',
				plan
			);

			expect(onPlanCrossAgentMentions).toHaveBeenCalledTimes(1);
			expect(onPlanCrossAgentMentions).toHaveBeenCalledWith(
				'@Backend does this look right?',
				session,
				session.activeTabId
			);
			expect(onDispatchCrossAgentMentions).toHaveBeenCalledTimes(1);
			expect(onDispatchCrossAgentMentions).toHaveBeenCalledWith(
				plan,
				'@Backend does this look right?',
				session,
				session.activeTabId,
				[]
			);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(window.maestro.process.write).not.toHaveBeenCalled();

			expect(mockSetSessions).toHaveBeenCalled();
			const updated = getFirstUpdatedSession(session);
			const lastEntry = updated.aiTabs[0].logs[updated.aiTabs[0].logs.length - 1];
			expect(lastEntry.source).toBe('user');
			expect(lastEntry.text).toBe('@Backend does this look right?');
			expect(updated.aiCommandHistory).toContain('@Backend does this look right?');
			expect(window.maestro.process.broadcastUserInput).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: session.id,
					inputMode: 'ai',
					entry: expect.objectContaining({ text: '@Backend does this look right?' }),
				})
			);
			expect(mockSetInputValue).toHaveBeenCalledWith('');
		});

		it('proceeds with the local send when the plan does not suppress it', async () => {
			const session = createMockSession({ state: 'idle' });
			const { onPlanCrossAgentMentions, onDispatchCrossAgentMentions } = await runMention(
				session,
				'does this look right to @Backend?',
				{ targetSessionIds: ['backend'], suppressLocal: false }
			);

			expect(onPlanCrossAgentMentions).toHaveBeenCalledTimes(1);
			expect(onDispatchCrossAgentMentions).toHaveBeenCalledTimes(1);
			expect(window.maestro.process.spawn).toHaveBeenCalled();
		});

		it('defers the consult when the message is queued behind a busy agent', async () => {
			const session = makeBusySession();
			const { onPlanCrossAgentMentions, onDispatchCrossAgentMentions } = await runMention(
				session,
				'once that lands, ask @Backend to review',
				{ targetSessionIds: ['backend'], suppressLocal: false }
			);

			expect(onPlanCrossAgentMentions).toHaveBeenCalledTimes(1);
			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();

			const updated = getFirstUpdatedSession(session);
			const queued = updated.executionQueue[updated.executionQueue.length - 1];
			expect(queued.text).toBe('once that lands, ask @Backend to review');
			expect(queued.crossAgentMention).toBe(true);
		});

		// The reported bug: the user queued /commit, then sent "@rc sync up" meaning
		// "after the commit". Because the message LEADS with the mention, the source
		// agent does not answer it - but that does not mean it has nothing to wait
		// for. Its POSITION in the queue is the instruction.
		it('queues a mention-only message behind work the user already lined up', async () => {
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
			const { onPlanCrossAgentMentions, onDispatchCrossAgentMentions } = await runMention(
				session,
				'@rc pull in the latest changes',
				{ targetSessionIds: ['rc'], suppressLocal: true }
			);

			expect(onPlanCrossAgentMentions).toHaveBeenCalledTimes(1);
			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();

			const updated = getFirstUpdatedSession(session);
			expect(updated.executionQueue.map((i: { id: string }) => i.id)).toEqual([
				'queued-commit',
				expect.any(String),
			]);
			const queued = updated.executionQueue[1];
			expect(queued.text).toBe('@rc pull in the latest changes');
			expect(queued.crossAgentMention).toBe(true);
			expect(queued.crossAgentOnly).toBe(true);
			expect(updated.aiTabs[0].logs).toEqual([]);
		});

		it.each([
			['while the agent is mid-turn', 'busy' as const],
			['when only MAIN knows a turn is live', 'main-live' as const],
		])('queues a mention-only message %s', async (_label, scenario) => {
			const session =
				scenario === 'busy' ? makeBusySession() : createMockSession({ state: 'idle' });
			if (scenario === 'main-live') {
				vi.mocked(window.maestro.process.getActiveProcesses).mockResolvedValue([
					makeActiveProcess(session, 4242),
				]);
			}
			const { onDispatchCrossAgentMentions } = await runMention(
				session,
				'@rc pull in the latest changes',
				{ targetSessionIds: ['rc'], suppressLocal: true }
			);

			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			expect(getFirstUpdatedSession(session).executionQueue[0].crossAgentOnly).toBe(true);
		});

		it('holds a mention-only message when process reconciliation fails', async () => {
			const session = createMockSession({ state: 'idle' });
			vi.mocked(window.maestro.process.getActiveProcesses).mockRejectedValue(
				new Error('bridge down')
			);
			const { onDispatchCrossAgentMentions } = await runMention(
				session,
				'@rc pull in the latest changes',
				{ targetSessionIds: ['rc'], suppressLocal: true }
			);

			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
			expect(getFirstUpdatedSession(session).executionQueue[0]).toMatchObject({
				crossAgentOnly: true,
				waitingForConnection: true,
			});
		});

		it('keeps a mention-only message behind an existing connection hold', async () => {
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
			const { onDispatchCrossAgentMentions } = await runMention(session, '@rc B', {
				targetSessionIds: ['rc'],
				suppressLocal: true,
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
			const session = createMockSession({ state: 'idle' });
			const { onPlanCrossAgentMentions, onDispatchCrossAgentMentions } = await runMention(
				session,
				'',
				{ targetSessionIds: ['backend'], suppressLocal: true },
				'@Backend replayed message'
			);

			expect(onPlanCrossAgentMentions).not.toHaveBeenCalled();
			expect(onDispatchCrossAgentMentions).not.toHaveBeenCalled();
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
			await runInput({ activeSession: session, inputValue: 'alphabetize the groups in this menu' });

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

		it.each([
			[
				'names the tab on a direct (unqueued) send',
				'tab-new',
				null,
				'add compress to folder right click',
				1,
			],
			[
				'does not name a tab that already has one',
				'tab-named',
				'Already Named',
				'another message',
				0,
			],
		])('%s', async (_label, tabId, tabName, inputValue, expectedCalls) => {
			const session = makeTabSession(
				{ id: tabId, name: tabName, state: 'idle' },
				{ state: 'idle', aiPid: null }
			);
			await runInput({ activeSession: session, inputValue });

			expect(mockGenerateTabName).toHaveBeenCalledTimes(expectedCalls);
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

			await runInput({
				activeSession: session,
				inputValue: 'almost perfect, just move it to the left a bit',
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

	describe('Crew draft preamble on custom slash commands vs native Grok commands', () => {
		const crewPreamble =
			'Use installed Crew persona skills lazily on demand for: neckbeard, edgelord.';
		const customCommands: CustomAICommand[] = [
			{
				id: 'cmd-review',
				command: '/review',
				description: 'Review active changes',
				prompt: 'Review the staged diff carefully.',
			},
		];
		const originalEncore = useSettingsStore.getState().encoreFeatures;

		beforeEach(() => {
			useSettingsStore.setState({
				encoreFeatures: { ...originalEncore, crew: true },
			});
			useCrewStore.setState({
				activeDraftScopeKey: crewComposerDraftScopeKey(createMockSession()),
				activeDraft: {
					preamble: crewPreamble,
				} as never,
			});
		});

		afterEach(() => {
			vi.useRealTimers();
			useSettingsStore.setState({ encoreFeatures: originalEncore });
			useCrewStore.setState({
				activeDraft: null,
				activeDraftScopeKey: null,
				inactiveComposerDrafts: new Map(),
			});
		});

		it('attaches Crew agentContext to prompt-backed custom slash commands on idle sends', async () => {
			vi.useFakeTimers();

			const deps = createDeps({
				inputValue: '/review src/app.ts',
				customAICommands: customCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			expect(mockProcessQueuedItemRef.current).toHaveBeenCalledTimes(1);
			const queuedItem = mockProcessQueuedItemRef.current.mock.calls[0][1] as QueuedItem;
			expect(queuedItem.command).toBe('/review');
			expect(queuedItem.agentContext).toBe(crewPreamble);
		});

		it('attaches Crew agentContext to prompt-backed custom slash commands on busy sends', async () => {
			const busySession = createMockSession({
				state: 'busy',
				aiTabs: [createMockTab({ state: 'busy' })],
			});
			const deps = createDeps({
				activeSession: busySession,
				inputValue: '/review src/app.ts',
				customAICommands: customCommands,
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetSessions).toHaveBeenCalled();
			const updater = mockSetSessions.mock.calls[0][0];
			const updatedSessions = updater([busySession]);
			expect(updatedSessions[0].executionQueue).toHaveLength(1);
			expect(updatedSessions[0].executionQueue[0].command).toBe('/review');
			expect(updatedSessions[0].executionQueue[0].agentContext).toBe(crewPreamble);
		});

		it('does not attach Crew agentContext to native Grok slash commands', async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-10-31T12:00:00Z'));

			const grokTab = createMockTab({
				agentSessionId: 'native-grok',
				inputValue: '/review src/app.ts',
				stagedImages: [],
				customModel: 'grok-4.5',
				customEffort: 'high',
			});
			const grokSession = createMockSession({
				toolType: 'grok',
				state: 'idle',
				aiTabs: [grokTab],
				activeTabId: grokTab.id,
			});
			const receipt: GrokCommandDiscoveryResult = {
				status: 'discovered',
				commands: [
					{
						name: 'review',
						description: 'Review',
						kind: 'skill',
						argumentHint: 'path',
						entryDigest: 'a'.repeat(64),
					},
				],
				binding: {
					route: 'grok-acp',
					sessionId: 'native-grok',
					processGeneration: 'process-1',
					configGeneration: 'config-1',
					catalogRevision: 1,
					agentVersion: '1.0.70',
					observedAt: Date.now(),
					account: 'account-ref',
					host: 'host-ref',
					model: 'grok-4.5',
					effort: 'high',
				},
			};
			window.maestro.agents.discoverSlashCommands = vi.fn().mockResolvedValue(receipt);

			const deps = createDeps({
				activeSession: grokSession,
				sessionsRef: { current: [grokSession] },
				inputValue: '/review src/app.ts',
				customAICommands: [],
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			await act(async () => {
				await result.current.processInput();
			});
			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			expect(mockProcessQueuedItemRef.current).toHaveBeenCalledTimes(1);
			const queuedItem = mockProcessQueuedItemRef.current.mock.calls[0][1] as QueuedItem;
			expect(queuedItem.command).toBe('/review');
			expect(queuedItem.agentContext).toBeUndefined();
		});

		it('does not leak workspace A active Crew draft into a background recovery turn for workspace B', async () => {
			clearCrewWorkspaceHashCache();
			const tabA = createMockTab({ id: 'tab-a', state: 'idle' });
			const tabB = createMockTab({ id: 'tab-b', state: 'busy' });
			const sessionA = createMockSession({
				id: 'session-ws-a',
				cwd: '/tmp/workspace-a',
				projectRoot: '/tmp/workspace-a',
				state: 'idle',
				aiTabs: [tabA],
				activeTabId: tabA.id,
			});
			const sessionB = createMockSession({
				id: 'session-ws-b',
				cwd: '/tmp/workspace-b',
				projectRoot: '/tmp/workspace-b',
				state: 'busy',
				aiTabs: [tabB],
				activeTabId: tabB.id,
			});

			const hashA = computeCrewWorkspaceHashSync('/tmp/workspace-a')!;
			useCrewStore.setState({
				activeDraft: {
					preamble: '[CREW-DRAFT preset=core-build personas=neckbeard]\nWorkspace A squad.',
					workspaceHash: hashA,
				} as never,
			});

			const deps = createDeps({
				activeSession: undefined,
				activeSessionId: sessionA.id,
				sessionsRef: { current: [sessionA, sessionB] },
				inputValue: 'Draft in workspace A',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			// Background recovery sends override text pinned to workspace B
			await act(async () => {
				await result.current.processInput('Recover workspace B turn', {
					sessionId: sessionB.id,
					tabId: tabB.id,
				});
			});

			expect(mockSetSessions).toHaveBeenCalled();
			const updater = mockSetSessions.mock.calls[0][0];
			const updatedSessions = updater([sessionA, sessionB]);
			const updatedB = updatedSessions.find((s: Session) => s.id === sessionB.id);
			expect(updatedB?.executionQueue).toHaveLength(1);
			expect(updatedB?.executionQueue[0].agentContext).toBeUndefined();
		});

		it('does not attach another agent’s Crew draft in the same working directory', async () => {
			const tab = createMockTab({ state: 'busy' });
			const session = createMockSession({
				id: 'other-agent',
				state: 'busy',
				aiTabs: [tab],
				activeTabId: tab.id,
			});

			const deps = createDeps({ inputValue: 'Send from the other agent', activeSession: session });
			const { result } = renderHook(() => useInputProcessing(deps));
			await act(async () => {
				await result.current.processInput();
			});
			const queuedItem = useSessionStore.getState().sessions[0].executionQueue[0];
			expect(queuedItem).toBeDefined();
			expect(queuedItem.agentContext).toBeUndefined();
		});

		it('uses explicit options.crewContext for non-composer sends without reading activeDraft and rejects mismatched workspace drafts on composer submits', async () => {
			clearCrewWorkspaceHashCache();
			const tabB = createMockTab({ id: 'tab-b-explicit', state: 'busy' });
			const sessionB = createMockSession({
				id: 'session-ws-b-explicit',
				cwd: '/tmp/workspace-b-explicit',
				projectRoot: '/tmp/workspace-b-explicit',
				state: 'busy',
				aiTabs: [tabB],
				activeTabId: tabB.id,
			});

			const hashA = computeCrewWorkspaceHashSync('/tmp/workspace-a-other')!;
			useCrewStore.setState({
				activeDraftScopeKey: crewComposerDraftScopeKey(sessionB),
				activeDraft: {
					preamble: '[CREW-DRAFT preset=core-build personas=neckbeard]\nWrong workspace draft.',
					workspaceHash: hashA,
				} as never,
			});

			const deps = createDeps({
				activeSession: sessionB,
				activeSessionId: sessionB.id,
				sessionsRef: { current: [sessionB] },
				inputValue: 'Composer send in workspace B',
			});
			const { result } = renderHook(() => useInputProcessing(deps));

			// Composer submit in workspace B must reject activeDraft belonging to workspace A
			await act(async () => {
				await result.current.processInput();
			});

			expect(mockSetSessions).toHaveBeenCalled();
			const composerUpdater = mockSetSessions.mock.calls[0][0];
			const afterComposer = composerUpdater([sessionB]);
			expect(afterComposer[0].executionQueue[0].agentContext).toBeUndefined();

			// Explicit options.crewContext is honored for recovery/replay
			mockSetSessions.mockClear();
			await act(async () => {
				await result.current.processInput('Replay prompt', {
					sessionId: sessionB.id,
					tabId: tabB.id,
					crewContext: '[CREW-DRAFT explicit=true]\nExplicit context.',
				});
			});
			const explicitUpdater = mockSetSessions.mock.calls[0][0];
			const afterExplicit = explicitUpdater([sessionB]);
			expect(afterExplicit[0].executionQueue[0].agentContext).toBe(
				'[CREW-DRAFT explicit=true]\nExplicit context.'
			);
		});
	});
});
