/**
 * Tests for useInputHandlers hook (Phase 2J extraction from App.tsx)
 *
 * Tests cover:
 * - Hook initialization and return shape
 * - Input state management (AI vs terminal mode)
 * - Staged images (get/set)
 * - (thinkingSessions removed - replaced by thinkingItems in App.tsx)
 * - Completion suggestions (tab completion, @ mention)
 * - Tab switching effect (AI input persistence)
 * - Session switching effect (terminal input persistence)
 * - syncFileTreeToTabCompletion
 * - handleMainPanelInputBlur
 * - handleReplayMessage
 * - handlePaste (text pastes pass through untouched; image staging)
 * - handleDrop (image staging)
 * - processInputRef tracking
 * - Return value stability
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import type { Session, BatchRunState } from '../../../renderer/types';
import {
	AGENT_MODES,
	agentModeFields,
	createMockSession as baseCreateMockSession,
} from '../../helpers/mockSession';
import { resetStores } from '../../helpers/resetStores';
import { makeGrokCommandObservation } from '../../fixtures/grok-command-observation';
import type { GrokCommandDiscoveryResult } from '../../../main/agents/grok-skills';
import {
	assembleSlashCommandCompletions,
	grokCommandCompletions,
} from '../../../renderer/slashCommands';
import { useInputKeyDown } from '../../../renderer/hooks/input/useInputKeyDown';
import { tokenizeMentions } from '../../../shared/mentionPatterns';

// ============================================================================
// Mock InputContext
// ============================================================================

const mockInputContext = {
	slashCommandOpen: false,
	setSlashCommandOpen: vi.fn(),
	selectedSlashCommandIndex: 0,
	setSelectedSlashCommandIndex: vi.fn(),
	tabCompletionOpen: false,
	setTabCompletionOpen: vi.fn(),
	selectedTabCompletionIndex: 0,
	setSelectedTabCompletionIndex: vi.fn(),
	tabCompletionFilter: 'all' as const,
	setTabCompletionFilter: vi.fn(),
	atMentionOpen: false,
	setAtMentionOpen: vi.fn(),
	atMentionFilter: '',
	setAtMentionFilter: vi.fn(),
	atMentionStartIndex: -1,
	setAtMentionStartIndex: vi.fn(),
	selectedAtMentionIndex: 0,
	setSelectedAtMentionIndex: vi.fn(),
	atMentionCategory: 'all' as const,
	setAtMentionCategory: vi.fn(),
	commandHistoryOpen: false,
	setCommandHistoryOpen: vi.fn(),
	commandHistoryFilter: '',
	setCommandHistoryFilter: vi.fn(),
	commandHistorySelectedIndex: 0,
	setCommandHistorySelectedIndex: vi.fn(),
};

vi.mock('../../../renderer/contexts/InputContext', () => ({
	useInputContext: () => mockInputContext,
}));

// ============================================================================
// Mock sub-hooks
// ============================================================================

const mockSyncAiInputToSession = vi.fn();
const mockQueueAiDraftFlush = vi.fn();
const mockSyncTerminalInputToSession = vi.fn();

vi.mock('../../../renderer/hooks/input/useInputSync', () => ({
	useInputSync: vi.fn(() => ({
		syncAiInputToSession: mockSyncAiInputToSession,
		queueAiDraftFlush: mockQueueAiDraftFlush,
		syncTerminalInputToSession: mockSyncTerminalInputToSession,
	})),
}));

const mockGetTabCompletionSuggestions = vi.fn().mockReturnValue([]);
vi.mock('../../../renderer/hooks/input/useTabCompletion', () => ({
	useTabCompletion: vi.fn(() => ({
		getSuggestions: mockGetTabCompletionSuggestions,
	})),
}));

const mockGetAtMentionSuggestions = vi.fn().mockReturnValue([]);
vi.mock('../../../renderer/hooks/input/useAtMentionCompletion', () => ({
	useAtMentionCompletion: vi.fn(() => ({
		getSuggestions: mockGetAtMentionSuggestions,
	})),
}));

const mockProcessInput = vi.fn();
const mockProcessInputRef = { current: mockProcessInput };
vi.mock('../../../renderer/hooks/input/useInputProcessing', () => ({
	useInputProcessing: vi.fn(() => ({
		processInput: mockProcessInput,
		processInputRef: mockProcessInputRef,
	})),
	DEFAULT_IMAGE_ONLY_PROMPT: 'Describe this image',
}));

const mockHandleInputKeyDown = vi.fn();
vi.mock('../../../renderer/hooks/input/useInputKeyDown', () => ({
	useInputKeyDown: vi.fn(() => ({
		handleInputKeyDown: mockHandleInputKeyDown,
	})),
}));

// Mock useDebouncedValue to return value immediately (no debounce delay)
vi.mock('../../../renderer/hooks/utils', () => ({
	useDebouncedValue: vi.fn((value: string) => value),
}));

// ============================================================================
// Now import the hook and stores
// ============================================================================

import {
	useInputHandlers,
	type UseInputHandlersDeps,
} from '../../../renderer/hooks/input/useInputHandlers';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
vi.mock('../../../renderer/stores/centerFlashStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/centerFlashStore')>()),
	notifyCenterFlash: vi.fn(),
}));

import { useComposerInputStore } from '../../../renderer/stores/composerInputStore';
import { notifyCenterFlash } from '../../../renderer/stores/centerFlashStore';
import {
	setCapabilitiesCache,
	clearCapabilitiesCache,
	DEFAULT_CAPABILITIES,
} from '../../../renderer/hooks/agent/useAgentCapabilities';

const mockNotifyCenterFlash = vi.mocked(notifyCenterFlash);
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useFileExplorerStore } from '../../../renderer/stores/fileExplorerStore';
import { clearLiveDraft, getLiveDraft, setLiveDraft } from '../../../renderer/utils/liveDraftStore';
import { hasDraft } from '../../../renderer/utils/tabHelpers';

// ============================================================================
// Helpers
// ============================================================================

function createDefaultBatchState(overrides: Partial<BatchRunState> = {}): BatchRunState {
	return {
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
		totalTasks: 0,
		completedTasks: 0,
		currentTaskIndex: 0,
		startTime: null,
		currentTask: null,
		sessionIds: [],
		...overrides,
	};
}

// Thin wrapper: pre-populates an AI tab so input handlers have a tab to
// target.
function createMockSession(overrides: Partial<Session> = {}): Session {
	return baseCreateMockSession({
		name: 'Test Agent',
		cwd: '/test',
		fullPath: '/test',
		projectRoot: '/test',
		aiTabs: [
			{
				id: 'tab-1',
				name: 'Tab 1',
				inputValue: '',
				data: [],
				stagedImages: [],
			},
		] as any,
		activeTabId: 'tab-1',
		terminalDraftInput: '',
		...overrides,
	});
}

function createMockDeps(overrides: Partial<UseInputHandlersDeps> = {}): UseInputHandlersDeps {
	return {
		inputRef: { current: { focus: vi.fn(), blur: vi.fn() } } as any,
		terminalOutputRef: { current: { focus: vi.fn() } } as any,
		fileTreeKeyboardNavRef: { current: false },
		dragCounterRef: { current: 0 },
		setIsDraggingFile: vi.fn(),
		getBatchState: vi.fn().mockReturnValue(createDefaultBatchState()),
		activeBatchRunState: createDefaultBatchState(),
		processQueuedItemRef: { current: null },
		flushBatchedUpdates: vi.fn(),
		handleHistoryCommand: vi.fn().mockResolvedValue(undefined),
		handleWizardCommand: vi.fn(),
		sendWizardMessageWithThinking: vi.fn().mockResolvedValue(undefined),
		isWizardActiveForCurrentTab: false,
		handleSkillsCommand: vi.fn().mockResolvedValue(undefined),
		allSlashCommands: [],
		allCustomCommands: [],
		sessionsRef: { current: [] },
		activeSessionIdRef: { current: 'session-1' },
		...overrides,
	};
}

// ============================================================================
// Setup / Teardown
// ============================================================================

// Faithful drop-in for the old `inputVal()`: the live draft now
// lives in useComposerInputStore, read by the active session's mode - exactly
// what the hook's (removed) `inputValue` used to derive.
const inputVal = (): string => {
	const { sessions, activeSessionId } = useSessionStore.getState();
	const mode = sessions.find((s) => s.id === activeSessionId)?.inputMode;
	const composer = useComposerInputStore.getState();
	return mode === 'terminal' ? composer.terminalValue : composer.aiValue;
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	useComposerInputStore.setState({ aiValue: '', terminalValue: '', aiCommandMode: 'off' });
	clearLiveDraft('tab-1');
	clearLiveDraft('tab-2');

	// Reset InputContext mock
	Object.assign(mockInputContext, {
		slashCommandOpen: false,
		tabCompletionOpen: false,
		selectedTabCompletionIndex: 0,
		tabCompletionFilter: 'all',
		atMentionOpen: false,
		atMentionFilter: '',
		selectedAtMentionIndex: 0,
		atMentionCategory: 'all',
		commandHistoryOpen: false,
	});

	// Reset stores
	const session = createMockSession();
	useSessionStore.setState({
		sessions: [session],
		activeSessionId: 'session-1',
	} as any);

	useSettingsStore.setState({
		conductorProfile: 'default',
		automaticTabNamingEnabled: true,
	} as any);

	useGroupChatStore.setState({
		activeGroupChatId: null,
		setGroupChatStagedImages: vi.fn(),
	} as any);

	useUIStore.setState({
		activeRightTab: 'files',
		setActiveRightTab: vi.fn(),
		setSuccessFlashNotification: vi.fn(),
		outputSearchOpen: false,
	} as any);

	useFileExplorerStore.setState({
		flatFileList: [],
		setSelectedFileIndex: vi.fn(),
	} as any);
});

afterEach(() => {
	vi.useRealTimers();
	cleanup();
});

// ============================================================================
// Tests
// ============================================================================

describe('useInputHandlers', () => {
	// ========================================================================
	// Initialization & return shape
	// ========================================================================

	describe('initialization', () => {
		it('returns all expected properties', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			// inputValue / deferredInputValue intentionally removed: the live draft
			// now lives in useComposerInputStore (read by InputArea), not on the
			// hook return. setInputValue still dispatches writes into that store.
			expect(result.current).toHaveProperty('setInputValue');
			expect(result.current).toHaveProperty('stagedImages');
			expect(result.current).toHaveProperty('setStagedImages');
			expect(result.current).toHaveProperty('processInput');
			expect(result.current).toHaveProperty('processInputRef');
			expect(result.current).toHaveProperty('handleInputKeyDown');
			expect(result.current).toHaveProperty('handleMainPanelInputFocus');
			expect(result.current).toHaveProperty('handleMainPanelInputBlur');
			expect(result.current).toHaveProperty('handleReplayMessage');
			expect(result.current).toHaveProperty('handlePaste');
			expect(result.current).toHaveProperty('handleDrop');
			expect(result.current).toHaveProperty('tabCompletionSuggestions');
			expect(result.current).toHaveProperty('atMentionItems');
			expect(result.current).toHaveProperty('atMentionCounts');
			expect(result.current).toHaveProperty('syncFileTreeToTabCompletion');
		});

		it('initializes with empty input value in AI mode', () => {
			renderHook(() => useInputHandlers(createMockDeps()));
			expect(inputVal()).toBe('');
		});

		it('hydrates AI input from the active tab on first mount', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						aiTabs: [
							{
								id: 'tab-1',
								name: 'Tab 1',
								inputValue: 'restored AI draft',
								data: [],
								stagedImages: [],
							} as any,
						],
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			renderHook(() => useInputHandlers(createMockDeps()));

			expect(useComposerInputStore.getState().aiValue).toBe('restored AI draft');
			expect(getLiveDraft('tab-1')).toBe('restored AI draft');
		});

		it('hydrates terminal input from the active session on first mount', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						inputMode: 'terminal',
						terminalDraftInput: 'npm run test',
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			renderHook(() => useInputHandlers(createMockDeps()));

			expect(useComposerInputStore.getState().terminalValue).toBe('npm run test');
		});

		it('initializes with empty staged images', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.stagedImages).toEqual([]);
		});

		it('initializes with empty completion suggestions', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.tabCompletionSuggestions).toEqual([]);
			expect(result.current.atMentionItems).toEqual([]);
		});
	});

	// ========================================================================
	// Input state management
	// ========================================================================

	describe('input state', () => {
		it('setInputValue updates AI input in AI mode', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.setInputValue('hello AI');
			});

			expect(inputVal()).toBe('hello AI');
		});

		it('setInputValue updates terminal input in terminal mode', () => {
			useSessionStore.setState({
				sessions: [createMockSession({ inputMode: 'terminal' })],
				activeSessionId: 'session-1',
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.setInputValue('ls -la');
			});

			expect(inputVal()).toBe('ls -la');
		});

		it('setInputValue accepts function updater', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.setInputValue('hello');
			});
			act(() => {
				result.current.setInputValue((prev) => prev + ' world');
			});

			expect(inputVal()).toBe('hello world');
		});

		it('updates AI composer store without re-rendering the hook when completion is closed', () => {
			let renderCount = 0;
			const { result } = renderHook(() => {
				renderCount += 1;
				return useInputHandlers(createMockDeps());
			});
			const initialRenderCount = renderCount;

			act(() => {
				result.current.setInputValue('live AI draft');
			});

			expect(useComposerInputStore.getState().aiValue).toBe('live AI draft');
			expect(renderCount).toBe(initialRenderCount);
		});

		it('updates terminal composer store without re-rendering the hook when tab completion is closed', () => {
			useSessionStore.setState({
				sessions: [createMockSession({ inputMode: 'terminal' })],
				activeSessionId: 'session-1',
			} as any);

			let renderCount = 0;
			const { result } = renderHook(() => {
				renderCount += 1;
				return useInputHandlers(createMockDeps());
			});
			const initialRenderCount = renderCount;

			act(() => {
				result.current.setInputValue('git status');
			});

			expect(useComposerInputStore.getState().terminalValue).toBe('git status');
			expect(renderCount).toBe(initialRenderCount);
		});

		it('re-renders the hook for live terminal suggestions while tab completion is open', () => {
			mockInputContext.tabCompletionOpen = true;
			useSessionStore.setState({
				sessions: [createMockSession({ inputMode: 'terminal' })],
				activeSessionId: 'session-1',
			} as any);
			mockGetTabCompletionSuggestions.mockReturnValue([
				{ type: 'history', value: 'git status', display: 'git status' },
			]);

			let renderCount = 0;
			const { result } = renderHook(() => {
				renderCount += 1;
				return useInputHandlers(createMockDeps());
			});
			const initialRenderCount = renderCount;
			mockGetTabCompletionSuggestions.mockClear();

			act(() => {
				result.current.setInputValue('git status');
			});

			expect(renderCount).toBeGreaterThan(initialRenderCount);
			// Terminal mode: commandMode=false, so completion resolves against
			// shellCwd and the shell history rather than the agent's cwd.
			expect(mockGetTabCompletionSuggestions).toHaveBeenCalledWith('git status', 'all', false);
		});
	});

	// ========================================================================
	// Staged images
	// ========================================================================

	describe('staged images', () => {
		it('returns staged images from active tab', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						aiTabs: [
							{
								id: 'tab-1',
								name: 'Tab 1',
								inputValue: '',
								data: [],
								stagedImages: ['img1.png', 'img2.png'],
							} as any,
						],
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.stagedImages).toEqual(['img1.png', 'img2.png']);
		});

		it('returns empty array in terminal mode', () => {
			useSessionStore.setState({
				sessions: [createMockSession({ inputMode: 'terminal' })],
				activeSessionId: 'session-1',
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.stagedImages).toEqual([]);
		});

		it('setStagedImages updates staged images on active tab', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.setStagedImages(['new-image.png']);
			});

			const sessions = useSessionStore.getState().sessions;
			const tab = sessions[0].aiTabs.find((t: any) => t.id === 'tab-1');
			expect(tab?.stagedImages).toEqual(['new-image.png']);
		});

		it('setStagedImages accepts function updater', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						aiTabs: [
							{
								id: 'tab-1',
								name: 'Tab 1',
								inputValue: '',
								data: [],
								stagedImages: ['existing.png'],
							} as any,
						],
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.setStagedImages((prev) => [...prev, 'added.png']);
			});

			const sessions = useSessionStore.getState().sessions;
			const tab = sessions[0].aiTabs.find((t: any) => t.id === 'tab-1');
			expect(tab?.stagedImages).toEqual(['existing.png', 'added.png']);
		});
	});

	// ========================================================================
	// Tab switching effect
	// ========================================================================

	describe('tab switching effect', () => {
		it('loads new tab input value when switching tabs', () => {
			// Start on tab-1, then switch to tab-2
			useSessionStore.setState({
				sessions: [
					createMockSession({
						aiTabs: [
							{
								id: 'tab-1',
								name: 'Tab 1',
								inputValue: 'tab1 text',
								data: [],
								stagedImages: [],
							} as any,
							{
								id: 'tab-2',
								name: 'Tab 2',
								inputValue: 'tab2 text',
								data: [],
								stagedImages: [],
							} as any,
						],
						activeTabId: 'tab-1',
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));

			expect(inputVal()).toBe('tab1 text');

			// Switch to tab-2 - this triggers the effect
			act(() => {
				useSessionStore.setState({
					sessions: [
						createMockSession({
							aiTabs: [
								{
									id: 'tab-1',
									name: 'Tab 1',
									inputValue: 'tab1 text',
									data: [],
									stagedImages: [],
								} as any,
								{
									id: 'tab-2',
									name: 'Tab 2',
									inputValue: 'tab2 text',
									data: [],
									stagedImages: [],
								} as any,
							],
							activeTabId: 'tab-2',
						}),
					],
					activeSessionId: 'session-1',
				} as any);
			});

			rerender();
			expect(inputVal()).toBe('tab2 text');
		});

		it('mirrors the active tab draft on tab switch when the text value is unchanged', () => {
			const sharedDraft = 'same persisted draft';
			setLiveDraft('tab-2', '');
			useSessionStore.setState({
				sessions: [
					createMockSession({
						aiTabs: [
							{
								id: 'tab-1',
								name: 'Tab 1',
								inputValue: sharedDraft,
								data: [],
								stagedImages: [],
							} as any,
							{
								id: 'tab-2',
								name: 'Tab 2',
								inputValue: sharedDraft,
								data: [],
								stagedImages: [],
							} as any,
						],
						activeTabId: 'tab-1',
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const { rerender } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(useComposerInputStore.getState().aiValue).toBe(sharedDraft);

			act(() => {
				useSessionStore.setState({
					sessions: [
						createMockSession({
							aiTabs: [
								{
									id: 'tab-1',
									name: 'Tab 1',
									inputValue: sharedDraft,
									data: [],
									stagedImages: [],
								} as any,
								{
									id: 'tab-2',
									name: 'Tab 2',
									inputValue: sharedDraft,
									data: [],
									stagedImages: [],
								} as any,
							],
							activeTabId: 'tab-2',
						}),
					],
					activeSessionId: 'session-1',
				} as any);
			});

			rerender();

			const tab2 = useSessionStore
				.getState()
				.sessions[0].aiTabs.find((tab: any) => tab.id === 'tab-2');
			expect(getLiveDraft('tab-2')).toBe(sharedDraft);
			expect(hasDraft(tab2 as any)).toBe(true);
		});

		it('saves current input to previous tab on switch', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						aiTabs: [
							{ id: 'tab-1', name: 'Tab 1', inputValue: '', data: [], stagedImages: [] } as any,
							{ id: 'tab-2', name: 'Tab 2', inputValue: '', data: [], stagedImages: [] } as any,
						],
						activeTabId: 'tab-1',
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));

			// Type into tab-1
			act(() => {
				result.current.setInputValue('typed in tab 1');
			});

			// Switch to tab-2
			act(() => {
				useSessionStore.setState({
					sessions: [
						createMockSession({
							aiTabs: [
								{ id: 'tab-1', name: 'Tab 1', inputValue: '', data: [], stagedImages: [] } as any,
								{
									id: 'tab-2',
									name: 'Tab 2',
									inputValue: 'tab2 content',
									data: [],
									stagedImages: [],
								} as any,
							],
							activeTabId: 'tab-2',
						}),
					],
					activeSessionId: 'session-1',
				} as any);
			});

			rerender();

			// The draft is written back to the tab it was typed in, by id. Passing
			// the id is the point: without it the flush would target whatever tab
			// is active when it runs, which is already tab-2 here.
			expect(mockSyncAiInputToSession).toHaveBeenCalledWith('typed in tab 1', { tabId: 'tab-1' });
		});

		it('queues a write-back to the typed-in tab on every keystroke', () => {
			// No blur, no submit, no tab switch: the draft still has to reach
			// session state on its own, or a quit loses it.
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.setInputValue('half a thought');
			});

			expect(mockQueueAiDraftFlush).toHaveBeenCalledWith('tab-1', 'half a thought', 'off');
		});

		it('queues the write-back with command mode so the two cannot drift', () => {
			renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				useComposerInputStore.getState().setAiCommandMode(true);
			});

			expect(mockQueueAiDraftFlush).toHaveBeenLastCalledWith('tab-1', expect.any(String), true);
		});
	});

	// ========================================================================
	// Session switching effect
	// ========================================================================

	describe('session switching effect', () => {
		it('loads terminal input from new session when switching', () => {
			const session1 = createMockSession({
				id: 'session-1',
				inputMode: 'terminal',
				terminalDraftInput: 'session1 cmd',
			});
			const session2 = createMockSession({
				id: 'session-2',
				inputMode: 'terminal',
				terminalDraftInput: 'session2 cmd',
			});

			useSessionStore.setState({
				sessions: [session1, session2],
				activeSessionId: 'session-1',
			} as any);

			const deps = createMockDeps();
			const { result, rerender } = renderHook(() => useInputHandlers(deps));
			expect(inputVal()).toBe('session1 cmd');

			// Switch to session-2
			act(() => {
				useSessionStore.setState({
					sessions: [session1, session2],
					activeSessionId: 'session-2',
				} as any);
			});

			rerender();
			expect(inputVal()).toBe('session2 cmd');
		});
	});

	// ========================================================================
	// Completion suggestions
	// ========================================================================

	describe('tab completion suggestions', () => {
		it('returns empty when tab completion is not open', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.tabCompletionSuggestions).toEqual([]);
			expect(mockGetTabCompletionSuggestions).not.toHaveBeenCalled();
		});

		it('calls getSuggestions when tab completion is open in terminal mode', () => {
			mockInputContext.tabCompletionOpen = true;

			useSessionStore.setState({
				sessions: [createMockSession({ inputMode: 'terminal' })],
				activeSessionId: 'session-1',
			} as any);

			mockGetTabCompletionSuggestions.mockReturnValue([
				{ type: 'file', value: 'src/', display: 'src/' },
			]);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			expect(result.current.tabCompletionSuggestions).toHaveLength(1);
			expect(result.current.tabCompletionSuggestions[0].value).toBe('src/');
		});

		it('returns empty in AI mode even when tab completion is open', () => {
			mockInputContext.tabCompletionOpen = true;

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.tabCompletionSuggestions).toEqual([]);
		});
	});

	describe('@ mention picker items', () => {
		it('returns empty when @ mention is not open', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.atMentionItems).toEqual([]);
		});

		it('tags file suggestions into unified picker items when open in AI mode', () => {
			mockInputContext.atMentionOpen = true;
			mockInputContext.atMentionFilter = 'test';

			mockGetAtMentionSuggestions.mockReturnValue([
				{ type: 'file', value: 'test.ts', displayText: 'test.ts', fullPath: 'test.ts', score: 10 },
			]);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			// The picker wraps the raw file suggestion as a `@path ` token to insert.
			expect(result.current.atMentionItems).toHaveLength(1);
			expect(result.current.atMentionItems[0].kind).toBe('file');
			expect(result.current.atMentionItems[0].value).toBe('@test.ts ');
			expect(result.current.atMentionCounts.files).toBe(1);
		});

		it('returns empty in terminal mode even when @ mention is open', () => {
			mockInputContext.atMentionOpen = true;
			mockInputContext.atMentionFilter = 'test';

			useSessionStore.setState({
				sessions: [createMockSession({ inputMode: 'terminal' })],
				activeSessionId: 'session-1',
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.atMentionItems).toEqual([]);
		});
	});

	// ========================================================================
	// syncFileTreeToTabCompletion
	// ========================================================================

	describe('syncFileTreeToTabCompletion', () => {
		it('does nothing for undefined suggestion', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.syncFileTreeToTabCompletion(undefined);
			});

			expect(useFileExplorerStore.getState().setSelectedFileIndex).not.toHaveBeenCalled();
		});

		it('does nothing for history type suggestions', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.syncFileTreeToTabCompletion({
					type: 'history',
					value: 'ls',
					display: 'ls',
				} as any);
			});

			expect(useFileExplorerStore.getState().setSelectedFileIndex).not.toHaveBeenCalled();
		});

		it('does nothing when flatFileList is empty', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.syncFileTreeToTabCompletion({
					type: 'file',
					value: 'src/',
					display: 'src/',
				} as any);
			});

			expect(useFileExplorerStore.getState().setSelectedFileIndex).not.toHaveBeenCalled();
		});

		it('selects matching file in file tree', () => {
			const mockSetSelectedFileIndex = vi.fn();
			useFileExplorerStore.setState({
				flatFileList: [
					{ fullPath: 'src', name: 'src', isDirectory: true, depth: 0 },
					{ fullPath: 'package.json', name: 'package.json', isDirectory: false, depth: 0 },
				],
				setSelectedFileIndex: mockSetSelectedFileIndex,
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			act(() => {
				result.current.syncFileTreeToTabCompletion({
					type: 'directory',
					value: 'src/',
					display: 'src/',
				} as any);
			});

			expect(mockSetSelectedFileIndex).toHaveBeenCalledWith(0);
			expect(deps.fileTreeKeyboardNavRef.current).toBe(true);
		});
	});

	// ========================================================================
	// handleMainPanelInputBlur
	// ========================================================================

	describe('handleMainPanelInputBlur', () => {
		it('syncs AI input to session in AI mode', () => {
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				activeSessionIdRef: { current: 'session-1' },
			});

			const { result } = renderHook(() => useInputHandlers(deps));

			// Type some input first so the ref is populated
			act(() => {
				result.current.setInputValue('hello from AI');
			});

			act(() => {
				result.current.handleMainPanelInputBlur();
			});

			expect(mockSyncAiInputToSession).toHaveBeenCalled();
		});

		it('attributes the blurred draft to the tab it was typed in', () => {
			// Blur can arrive after the active tab already moved. Writing the text
			// to "the active tab" then overwrites a different tab's draft with it.
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				activeSessionIdRef: { current: 'session-1' },
			});

			const { result } = renderHook(() => useInputHandlers(deps));

			act(() => {
				result.current.setInputValue('hello from AI');
			});
			act(() => {
				result.current.handleMainPanelInputBlur();
			});

			expect(mockSyncAiInputToSession).toHaveBeenCalledWith(
				'hello from AI',
				expect.objectContaining({ tabId: 'tab-1' })
			);
		});

		it('syncs terminal input to session in terminal mode', () => {
			const session = createMockSession({ inputMode: 'terminal' });
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'session-1',
			} as any);

			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				activeSessionIdRef: { current: 'session-1' },
			});

			const { result } = renderHook(() => useInputHandlers(deps));

			act(() => {
				result.current.setInputValue('ls -la');
			});

			act(() => {
				result.current.handleMainPanelInputBlur();
			});

			expect(mockSyncTerminalInputToSession).toHaveBeenCalled();
		});
	});

	// ========================================================================
	// handleReplayMessage
	// ========================================================================

	describe('handleReplayMessage', () => {
		afterEach(() => {
			mockProcessInput.mockReset();
		});

		it('sends the replayed text pinned to the active agent and tab', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.handleReplayMessage('replay this');
			});

			expect(mockProcessInput).toHaveBeenCalledWith('replay this', {
				sessionId: 'session-1',
				tabId: 'tab-1',
				images: [],
			});
		});

		it('hands the replayed images to processInput instead of staging them', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.handleReplayMessage('describe these', ['img1.png', 'img2.png']);
			});

			expect(mockProcessInput).toHaveBeenCalledWith('describe these', {
				sessionId: 'session-1',
				tabId: 'tab-1',
				images: ['img1.png', 'img2.png'],
			});
			// The composer's staged images are the draft's, not the replay's.
			const sessions = useSessionStore.getState().sessions;
			const tab = sessions[0].aiTabs.find((t: any) => t.id === 'tab-1');
			expect(tab?.stagedImages ?? []).toEqual([]);
		});

		it('leaves the draft staged images alone', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						aiTabs: [
							{
								id: 'tab-1',
								name: 'Tab 1',
								inputValue: '',
								data: [],
								stagedImages: ['keep-me.png'],
							} as any,
						],
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.handleReplayMessage('with images', ['replayed.png']);
			});

			const sessions = useSessionStore.getState().sessions;
			const tab = sessions[0].aiTabs.find((t: any) => t.id === 'tab-1');
			expect(tab?.stagedImages).toEqual(['keep-me.png']);
		});
	});

	// ========================================================================
	// handlePaste
	// ========================================================================

	describe('handlePaste', () => {
		it('leaves surrounding whitespace on pasted text (dictation trailing space)', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			const mockPreventDefault = vi.fn();
			const pasteEvent = {
				preventDefault: mockPreventDefault,
				clipboardData: {
					items: { length: 0, [Symbol.iterator]: function* () {} },
					getData: vi.fn().mockReturnValue('dictated text '),
				},
				target: document.createElement('textarea'),
			} as unknown as React.ClipboardEvent;

			act(() => {
				result.current.handlePaste(pasteEvent);
			});

			// Native paste runs untouched, so the trailing space survives
			expect(mockPreventDefault).not.toHaveBeenCalled();
		});

		it('drops the trailing blank lines a copied chat message carries', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			const textarea = document.createElement('textarea');
			textarea.value = 'see: ';
			textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
			const onInput = vi.fn();
			textarea.addEventListener('input', onInput);

			const mockPreventDefault = vi.fn();
			const pasteEvent = {
				preventDefault: mockPreventDefault,
				clipboardData: {
					items: { length: 0, [Symbol.iterator]: function* () {} },
					getData: vi.fn().mockReturnValue('copied message\n\n\n\n'),
				},
				target: textarea,
			} as unknown as React.ClipboardEvent;

			act(() => {
				result.current.handlePaste(pasteEvent);
			});

			expect(mockPreventDefault).toHaveBeenCalled();
			expect(textarea.value).toBe('see: copied message');
			expect(textarea.selectionStart).toBe('see: copied message'.length);
			expect(onInput).toHaveBeenCalled();
		});

		it('does not intercept a plain text paste', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			const mockPreventDefault = vi.fn();
			const pasteEvent = {
				preventDefault: mockPreventDefault,
				clipboardData: {
					items: { length: 0, [Symbol.iterator]: function* () {} },
					getData: vi.fn().mockReturnValue('no trim needed'),
				},
				target: { selectionStart: 0, selectionEnd: 0, value: '' },
			} as unknown as React.ClipboardEvent;

			act(() => {
				result.current.handlePaste(pasteEvent);
			});

			expect(mockPreventDefault).not.toHaveBeenCalled();
		});

		it('ignores image paste in terminal mode', () => {
			useSessionStore.setState({
				sessions: [createMockSession({ inputMode: 'terminal' })],
				activeSessionId: 'session-1',
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			const mockItem = {
				type: 'image/png',
				getAsFile: vi.fn().mockReturnValue(new Blob(['data'], { type: 'image/png' })),
			};

			const pasteEvent = {
				preventDefault: vi.fn(),
				clipboardData: {
					items: {
						length: 1,
						0: mockItem,
						[Symbol.iterator]: function* () {
							yield mockItem;
						},
					},
					getData: vi.fn().mockReturnValue(''),
				},
			} as unknown as React.ClipboardEvent;

			act(() => {
				result.current.handlePaste(pasteEvent);
			});

			// Should not stage any images
			expect(result.current.stagedImages).toEqual([]);
		});
	});

	describe('command mode blocks attachments', () => {
		// Command mode pipes the draft to a shell. There is no agent on the other
		// end, so a staged image would be silently discarded by the send path.
		function imagePasteEvent() {
			const item = {
				type: 'image/png',
				getAsFile: vi.fn().mockReturnValue(new Blob(['data'], { type: 'image/png' })),
			};
			return {
				preventDefault: vi.fn(),
				clipboardData: {
					items: {
						length: 1,
						0: item,
						[Symbol.iterator]: function* () {
							yield item;
						},
					},
					getData: vi.fn().mockReturnValue(''),
				},
			} as unknown as React.ClipboardEvent;
		}

		/**
		 * Enter command mode the way the app does: mount first, THEN flip the flag.
		 * The hook hydrates `aiCommandMode` from the active tab on mount, so a value
		 * set before render is overwritten by that effect.
		 */
		function renderInCommandMode(commandMode: 'off' | 'shell' | 'ai' = 'shell') {
			useSessionStore.setState({
				sessions: [createMockSession({ inputMode: 'ai' })],
				activeSessionId: 'session-1',
			} as any);
			const rendered = renderHook(() => useInputHandlers(createMockDeps()));
			act(() => {
				useComposerInputStore.setState({ aiCommandMode: commandMode });
			});
			return rendered;
		}

		it('does not stage a pasted image while in command mode', () => {
			const { result } = renderInCommandMode();

			act(() => {
				result.current.handlePaste(imagePasteEvent());
			});

			expect(result.current.stagedImages).toEqual([]);
			expect(mockNotifyCenterFlash).toHaveBeenCalled();
		});

		it('still stages a pasted image in ordinary AI mode', () => {
			// Guard against over-blocking: the normal path must keep working.
			const { result } = renderInCommandMode('off');

			act(() => {
				result.current.handlePaste(imagePasteEvent());
			});

			expect(mockNotifyCenterFlash).not.toHaveBeenCalled();
		});

		it('tells the user why the paste was ignored', () => {
			const { result } = renderInCommandMode();

			act(() => {
				result.current.handlePaste(imagePasteEvent());
			});

			expect(mockNotifyCenterFlash).toHaveBeenCalledWith(
				expect.objectContaining({ message: expect.stringMatching(/command mode/i) })
			);
		});

		it('does not stage a pasted image while in AI command mode either', () => {
			// The second rung has nowhere to put an image any more than the first:
			// the request goes to the model as text and comes back as a command.
			const { result } = renderInCommandMode('ai');

			act(() => {
				result.current.handlePaste(imagePasteEvent());
			});

			expect(result.current.stagedImages).toEqual([]);
			expect(mockNotifyCenterFlash).toHaveBeenCalled();
		});

		it('refuses image paste in group chat mode when moderator cannot read images', () => {
			clearCapabilitiesCache();
			setCapabilitiesCache('terminal', {
				...DEFAULT_CAPABILITIES,
				supportsImageInput: false,
			});

			const mockSetGroupChatStagedImages = vi.fn();
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				groupChats: [{ id: 'group-1', moderatorAgentId: 'terminal' } as any],
				setGroupChatStagedImages: mockSetGroupChatStagedImages,
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const pasteEvt = imagePasteEvent();
			mockNotifyCenterFlash.mockClear();

			act(() => {
				result.current.handlePaste(pasteEvt);
			});

			expect(pasteEvt.preventDefault).toHaveBeenCalled();
			expect(mockNotifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
			});
			expect(mockSetGroupChatStagedImages).not.toHaveBeenCalled();
		});

		it('ignores a file drop while in command mode', () => {
			const { result } = renderInCommandMode();

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: { getData: vi.fn().mockReturnValue(''), files: [], items: [] },
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(result.current.stagedImages).toEqual([]);
			expect(mockNotifyCenterFlash).toHaveBeenCalled();
		});
	});

	// ========================================================================
	// handleDrop
	// ========================================================================

	describe('handleDrop', () => {
		it('resets drag state on drop', () => {
			const deps = createMockDeps();
			deps.dragCounterRef.current = 3;
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: { length: 0 } as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(deps.dragCounterRef.current).toBe(0);
			expect(deps.setIsDraggingFile).toHaveBeenCalledWith(false);
		});

		it('ignores drops in terminal mode', () => {
			useSessionStore.setState({
				sessions: [createMockSession({ inputMode: 'terminal' })],
				activeSessionId: 'session-1',
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: { type: 'image/png' },
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			// No images should be staged
			expect(result.current.stagedImages).toEqual([]);
		});

		it('accepts image drops in group chat mode', () => {
			const mockSetGroupChatStagedImages = vi.fn();
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				setGroupChatStagedImages: mockSetGroupChatStagedImages,
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			// Create a mock file with FileReader support
			const mockFile = new Blob(['mock-image-data'], { type: 'image/png' });
			Object.defineProperty(mockFile, 'type', { value: 'image/png' });

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: mockFile,
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			// The drop handler creates a FileReader - just verify it doesn't throw
			expect(dropEvent.preventDefault).toHaveBeenCalled();
		});

		it('inserts a dragged staged-image reference once in a room draft', () => {
			const mockSetGroupChatStagedImages = vi.fn();
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				groupChats: [
					{ id: 'group-1', draftMessage: 'compare', moderatorAgentId: 'claude-code' } as any,
				],
				setGroupChatStagedImages: mockSetGroupChatStagedImages,
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: (type: string) =>
						type === 'application/x-maestro-staged-image'
							? '1'
							: type === 'text/plain'
								? 'Screenshot 2'
								: '',
					files: { length: 0 } as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			const chat = useGroupChatStore.getState().groupChats.find((c) => c.id === 'group-1');
			expect(chat?.draftMessage).toBe('compare Screenshot 2 ');
			expect(chat?.draftMessage?.match(/Screenshot 2/g)).toHaveLength(1);
			// The image was already staged; the drop only writes text, so the
			// room's image gate is not bypassed.
			expect(mockSetGroupChatStagedImages).not.toHaveBeenCalled();
		});

		it('inserts a dragged staged-image reference once in the AI draft', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			act(() => {
				result.current.setInputValue('compare');
			});

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: (type: string) =>
						type === 'application/x-maestro-staged-image'
							? '1'
							: type === 'text/plain'
								? 'Screenshot 2'
								: '',
					files: { length: 0 } as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			const draft = inputVal();
			expect(draft).toBe('compare Screenshot 2 ');
			expect(draft.match(/Screenshot 2/g)).toHaveLength(1);
		});

		it('refuses image drop in group chat mode when moderator cannot read images and flashes once for multiple images', () => {
			clearCapabilitiesCache();
			setCapabilitiesCache('terminal', {
				...DEFAULT_CAPABILITIES,
				supportsImageInput: false,
			});

			const mockSetGroupChatStagedImages = vi.fn();
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				groupChats: [{ id: 'group-1', moderatorAgentId: 'terminal' } as any],
				setGroupChatStagedImages: mockSetGroupChatStagedImages,
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const img1 = new Blob(['data1'], { type: 'image/png' });
			Object.defineProperty(img1, 'type', { value: 'image/png' });
			const img2 = new Blob(['data2'], { type: 'image/png' });
			Object.defineProperty(img2, 'type', { value: 'image/png' });

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 2,
						0: img1,
						1: img2,
						item: (idx: number) => (idx === 0 ? img1 : img2),
						[Symbol.iterator]: function* () {
							yield img1;
							yield img2;
						},
					} as any,
				},
			} as unknown as React.DragEvent;

			mockNotifyCenterFlash.mockClear();

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(mockNotifyCenterFlash).toHaveBeenCalledTimes(1);
			expect(mockNotifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
			});
			expect(mockSetGroupChatStagedImages).not.toHaveBeenCalled();
		});

		it('keeps the documents from a mixed drop when the moderator cannot read images', () => {
			clearCapabilitiesCache();
			setCapabilitiesCache('terminal', {
				...DEFAULT_CAPABILITIES,
				supportsImageInput: false,
			});

			const mockSetGroupChatStagedImages = vi.fn();
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				groupChats: [{ id: 'group-1', moderatorAgentId: 'terminal', draftMessage: '' } as any],
				setGroupChatStagedImages: mockSetGroupChatStagedImages,
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const image = new Blob(['data1'], { type: 'image/png' });
			Object.defineProperty(image, 'type', { value: 'image/png' });
			const documentFile = {
				type: 'application/pdf',
				name: 'notes.pdf',
				path: '/tmp/notes.pdf',
			};

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: [image, documentFile] as any,
				},
			} as unknown as React.DragEvent;

			mockNotifyCenterFlash.mockClear();

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(mockNotifyCenterFlash).toHaveBeenCalledTimes(1);
			expect(mockNotifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
			});
			expect(mockSetGroupChatStagedImages).not.toHaveBeenCalled();
			expect(useGroupChatStore.getState().groupChats[0].draftMessage).toBe('@/tmp/notes.pdf ');
		});

		it('allows image drop in group chat mode when moderator capabilities are unknown / uncached', () => {
			clearCapabilitiesCache();

			const mockSetGroupChatStagedImages = vi.fn();
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				groupChats: [{ id: 'group-1', moderatorAgentId: 'fresh-uncached-agent' } as any],
				setGroupChatStagedImages: mockSetGroupChatStagedImages,
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const img1 = new Blob(['data1'], { type: 'image/png' });
			Object.defineProperty(img1, 'type', { value: 'image/png' });

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: img1,
						item: () => img1,
						[Symbol.iterator]: function* () {
							yield img1;
						},
					} as any,
				},
			} as unknown as React.DragEvent;

			mockNotifyCenterFlash.mockClear();

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(mockNotifyCenterFlash).not.toHaveBeenCalled();
			expect(dropEvent.preventDefault).toHaveBeenCalled();
		});
	});

	// ========================================================================
	// processInputRef
	// ========================================================================

	describe('processInputRef', () => {
		it('processInputRef tracks processInput function', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.processInputRef.current).toBeDefined();
			expect(typeof result.current.processInputRef.current).toBe('function');
		});
	});

	// ========================================================================
	// handleInputKeyDown delegation
	// ========================================================================

	describe('handleInputKeyDown', () => {
		it('delegates to useInputKeyDown hook', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.handleInputKeyDown).toBe(mockHandleInputKeyDown);
		});
	});

	// ========================================================================
	// Return value stability
	// ========================================================================

	describe('return stability', () => {
		it('maintains stable handler references across rerenders', () => {
			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));

			const firstRender = {
				handleInputKeyDown: result.current.handleInputKeyDown,
				handleMainPanelInputFocus: result.current.handleMainPanelInputFocus,
				handleMainPanelInputBlur: result.current.handleMainPanelInputBlur,
				handleReplayMessage: result.current.handleReplayMessage,
				syncFileTreeToTabCompletion: result.current.syncFileTreeToTabCompletion,
			};

			rerender();

			expect(result.current.handleInputKeyDown).toBe(firstRender.handleInputKeyDown);
			expect(result.current.handleMainPanelInputFocus).toBe(firstRender.handleMainPanelInputFocus);
			expect(result.current.handleMainPanelInputBlur).toBe(firstRender.handleMainPanelInputBlur);
			expect(result.current.handleReplayMessage).toBe(firstRender.handleReplayMessage);
			expect(result.current.syncFileTreeToTabCompletion).toBe(
				firstRender.syncFileTreeToTabCompletion
			);
		});

		it('maintains stable processInputRef across rerenders', () => {
			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));
			const ref1 = result.current.processInputRef;
			rerender();
			expect(result.current.processInputRef).toBe(ref1);
		});
	});

	// ========================================================================
	// Input state edge cases
	// ========================================================================

	describe('input state edge cases', () => {
		it('setInputValue when no active session does not throw', () => {
			useSessionStore.setState({
				sessions: [],
				activeSessionId: null,
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			expect(() => {
				act(() => {
					result.current.setInputValue('hello');
				});
			}).not.toThrow();
		});

		it('inputValue returns terminal draft input when in terminal mode', () => {
			const session = createMockSession({
				inputMode: 'terminal',
				terminalDraftInput: 'saved terminal cmd',
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'session-1',
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			// Terminal input starts as '' from local state (session switching loads it)
			// Set it explicitly to verify the mode routing
			act(() => {
				result.current.setInputValue('terminal text');
			});

			expect(inputVal()).toBe('terminal text');
		});
	});

	// ========================================================================
	// Staged images edge cases
	// ========================================================================

	describe('staged images edge cases', () => {
		it('setStagedImages when no active session returns early (no-op)', () => {
			useSessionStore.setState({
				sessions: [],
				activeSessionId: null,
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			// Should not throw and should not modify store
			expect(() => {
				act(() => {
					result.current.setStagedImages(['new-image.png']);
				});
			}).not.toThrow();

			// Sessions remain empty
			expect(useSessionStore.getState().sessions).toEqual([]);
		});

		it('stagedImages returns empty when session has no matching active tab', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						aiTabs: [],
						activeTabId: 'nonexistent-tab',
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.stagedImages).toEqual([]);
		});
	});

	// ========================================================================
	// Tab switching edge cases
	// ========================================================================

	describe('tab switching edge cases', () => {
		it('clears hasUnread when switching to a tab that has hasUnread=true', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						aiTabs: [
							{
								id: 'tab-1',
								name: 'Tab 1',
								inputValue: '',
								data: [],
								stagedImages: [],
							} as any,
							{
								id: 'tab-2',
								name: 'Tab 2',
								inputValue: '',
								data: [],
								stagedImages: [],
								hasUnread: true,
							} as any,
						],
						activeTabId: 'tab-1',
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));

			// Switch to tab-2 which has hasUnread=true
			act(() => {
				useSessionStore.setState({
					sessions: [
						createMockSession({
							aiTabs: [
								{
									id: 'tab-1',
									name: 'Tab 1',
									inputValue: '',
									data: [],
									stagedImages: [],
								} as any,
								{
									id: 'tab-2',
									name: 'Tab 2',
									inputValue: '',
									data: [],
									stagedImages: [],
									hasUnread: true,
								} as any,
							],
							activeTabId: 'tab-2',
						}),
					],
					activeSessionId: 'session-1',
				} as any);
			});

			rerender();

			// hasUnread should be cleared on tab-2
			const sessions = useSessionStore.getState().sessions;
			const tab2 = sessions[0].aiTabs.find((t: any) => t.id === 'tab-2');
			expect(tab2?.hasUnread).toBe(false);
		});

		it('handles switching when target tab has no inputValue property (defaults to empty)', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						aiTabs: [
							{
								id: 'tab-1',
								name: 'Tab 1',
								inputValue: 'some text',
								data: [],
								stagedImages: [],
							} as any,
							{
								id: 'tab-2',
								name: 'Tab 2',
								data: [],
								stagedImages: [],
								// inputValue intentionally omitted
							} as any,
						],
						activeTabId: 'tab-1',
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));

			// Type in tab-1
			act(() => {
				result.current.setInputValue('tab1 content');
			});

			// Switch to tab-2 (no inputValue property)
			act(() => {
				useSessionStore.setState({
					sessions: [
						createMockSession({
							aiTabs: [
								{
									id: 'tab-1',
									name: 'Tab 1',
									inputValue: 'some text',
									data: [],
									stagedImages: [],
								} as any,
								{
									id: 'tab-2',
									name: 'Tab 2',
									data: [],
									stagedImages: [],
								} as any,
							],
							activeTabId: 'tab-2',
						}),
					],
					activeSessionId: 'session-1',
				} as any);
			});

			rerender();

			// Should default to empty string
			expect(inputVal()).toBe('');
		});
	});

	// ========================================================================
	// Session switching edge cases
	// ========================================================================

	describe('session switching edge cases', () => {
		it('saves current terminal input to previous session terminalDraftInput on session switch', () => {
			const session1 = createMockSession({
				id: 'session-1',
				inputMode: 'terminal',
				terminalDraftInput: '',
			});
			const session2 = createMockSession({
				id: 'session-2',
				inputMode: 'terminal',
				terminalDraftInput: '',
			});

			useSessionStore.setState({
				sessions: [session1, session2],
				activeSessionId: 'session-1',
			} as any);

			const deps = createMockDeps();
			const { result, rerender } = renderHook(() => useInputHandlers(deps));

			// Type terminal input while on session-1
			act(() => {
				result.current.setInputValue('my command');
			});

			// Switch to session-2
			act(() => {
				useSessionStore.setState({
					sessions: [session1, session2],
					activeSessionId: 'session-2',
				} as any);
			});

			rerender();

			// Verify session-1 now has the typed terminal input saved
			const sessions = useSessionStore.getState().sessions;
			const s1 = sessions.find((s: any) => s.id === 'session-1');
			expect(s1?.terminalDraftInput).toBe('my command');
		});

		it('saves empty terminal input on session switch (persists cleared input)', () => {
			const session1 = createMockSession({
				id: 'session-1',
				inputMode: 'terminal',
				terminalDraftInput: 'previously saved',
			});
			const session2 = createMockSession({
				id: 'session-2',
				inputMode: 'terminal',
				terminalDraftInput: '',
			});

			useSessionStore.setState({
				sessions: [session1, session2],
				activeSessionId: 'session-1',
			} as any);

			const deps = createMockDeps();
			const { result, rerender } = renderHook(() => useInputHandlers(deps));

			expect(inputVal()).toBe('previously saved');
			act(() => {
				result.current.setInputValue('');
			});

			// Switch to session-2
			act(() => {
				useSessionStore.setState({
					sessions: [session1, session2],
					activeSessionId: 'session-2',
				} as any);
			});

			rerender();

			// Session-1 terminalDraftInput should be overwritten with '' (cleared input is persisted)
			const sessions = useSessionStore.getState().sessions;
			const s1 = sessions.find((s: any) => s.id === 'session-1');
			expect(s1?.terminalDraftInput).toBe('');
		});
	});

	// ========================================================================
	// handlePaste edge cases
	// ========================================================================

	describe('handlePaste edge cases', () => {
		it('stages image on active tab when pasting image in AI mode', () => {
			// Mock FileReader
			const mockReadAsDataURL = vi.fn();
			const originalFileReader = global.FileReader;

			class MockFileReaderLocal {
				result: string | null = null;
				onload: ((ev: any) => void) | null = null;
				readAsDataURL = vi.fn(function (this: MockFileReaderLocal) {
					this.result = 'data:image/png;base64,mockImageData';
					if (this.onload) {
						this.onload({ target: { result: this.result } });
					}
				});
			}
			global.FileReader = MockFileReaderLocal as unknown as typeof FileReader;

			try {
				const { result } = renderHook(() => useInputHandlers(createMockDeps()));

				const mockBlob = new Blob(['image-data'], { type: 'image/png' });
				const mockItem = {
					type: 'image/png',
					getAsFile: vi.fn().mockReturnValue(mockBlob),
				};

				const pasteEvent = {
					preventDefault: vi.fn(),
					clipboardData: {
						items: {
							length: 1,
							0: mockItem,
							[Symbol.iterator]: function* () {
								yield mockItem;
							},
						},
						getData: vi.fn().mockReturnValue(''),
					},
				} as unknown as React.ClipboardEvent;

				act(() => {
					result.current.handlePaste(pasteEvent);
				});

				expect(pasteEvent.preventDefault).toHaveBeenCalled();

				// Verify image was staged on the active tab
				const sessions = useSessionStore.getState().sessions;
				const tab = sessions[0].aiTabs.find((t: any) => t.id === 'tab-1');
				expect(tab?.stagedImages).toContain('data:image/png;base64,mockImageData');
			} finally {
				global.FileReader = originalFileReader;
			}
		});

		it('stages image in group chat store when pasting image during active group chat', () => {
			const mockSetGroupChatStagedImages = vi.fn().mockImplementation((updater: any) => {
				if (typeof updater === 'function') {
					updater([]);
				}
			});
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				setGroupChatStagedImages: mockSetGroupChatStagedImages,
			} as any);

			// Mock FileReader
			const originalFileReader = global.FileReader;
			class MockFileReaderLocal {
				result: string | null = null;
				onload: ((ev: any) => void) | null = null;
				readAsDataURL = vi.fn(function (this: MockFileReaderLocal) {
					this.result = 'data:image/png;base64,groupChatImage';
					if (this.onload) {
						this.onload({ target: { result: this.result } });
					}
				});
			}
			global.FileReader = MockFileReaderLocal as unknown as typeof FileReader;

			try {
				const { result } = renderHook(() => useInputHandlers(createMockDeps()));

				const mockBlob = new Blob(['image-data'], { type: 'image/png' });
				const mockItem = {
					type: 'image/png',
					getAsFile: vi.fn().mockReturnValue(mockBlob),
				};

				const pasteEvent = {
					preventDefault: vi.fn(),
					clipboardData: {
						items: {
							length: 1,
							0: mockItem,
							[Symbol.iterator]: function* () {
								yield mockItem;
							},
						},
						getData: vi.fn().mockReturnValue(''),
					},
				} as unknown as React.ClipboardEvent;

				act(() => {
					result.current.handlePaste(pasteEvent);
				});

				expect(pasteEvent.preventDefault).toHaveBeenCalled();
				// Addressed to the room active at paste time, not whichever is active
				// when the FileReader resolves.
				expect(mockSetGroupChatStagedImages).toHaveBeenCalledWith(expect.any(Function), 'group-1');
			} finally {
				global.FileReader = originalFileReader;
			}
		});

		it('does not call preventDefault for a single-word text paste', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			const mockPreventDefault = vi.fn();
			const pasteEvent = {
				preventDefault: mockPreventDefault,
				clipboardData: {
					items: { length: 0, [Symbol.iterator]: function* () {} },
					getData: vi.fn().mockReturnValue('no-whitespace'),
				},
				target: { selectionStart: 0, selectionEnd: 0, value: '' },
			} as unknown as React.ClipboardEvent;

			act(() => {
				result.current.handlePaste(pasteEvent);
			});

			expect(mockPreventDefault).not.toHaveBeenCalled();
		});
	});

	// ========================================================================
	// handleDrop edge cases
	// ========================================================================

	describe('handleDrop edge cases', () => {
		it('does not stage non-image file drops as images', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 2,
						0: { type: 'application/pdf', name: 'doc.pdf', path: '/tmp/doc.pdf' },
						1: { type: 'text/plain', name: 'readme.txt', path: '/tmp/readme.txt' },
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			// preventDefault is always called (for drag cleanup)
			expect(dropEvent.preventDefault).toHaveBeenCalled();
			// They become @mentions, not image attachments.
			const sessions = useSessionStore.getState().sessions;
			const tab = sessions[0].aiTabs.find((t: any) => t.id === 'tab-1');
			expect(tab?.stagedImages).toEqual([]);
			expect(inputVal()).toBe('@/tmp/doc.pdf @/tmp/readme.txt ');
		});

		// Regression: in the web-desktop (browser) build a dropped `File` has no
		// filesystem path, so these used to be skipped with no chip, no mention,
		// and no error - a completely silent failure. See issue #1411.
		describe('path-less (browser) file drops', () => {
			// This suite runs on fake timers, so jsdom's real async FileReader would
			// never fire. Stub it the way the image-drop tests above do.
			let originalFileReader: typeof FileReader;

			beforeEach(() => {
				originalFileReader = global.FileReader;
				class MockFileReaderLocal {
					result: string | null = null;
					onload: ((ev: any) => void) | null = null;
					onerror: ((ev: any) => void) | null = null;
					readAsDataURL = vi.fn(function (this: MockFileReaderLocal) {
						this.result = 'data:application/pdf;base64,cGRmLWJ5dGVz';
						this.onload?.({ target: { result: this.result } });
					});
				}
				global.FileReader = MockFileReaderLocal as unknown as typeof FileReader;
			});

			afterEach(() => {
				global.FileReader = originalFileReader;
			});

			function dropPathlessPdf() {
				return {
					preventDefault: vi.fn(),
					dataTransfer: {
						getData: () => '',
						files: {
							length: 1,
							// A browser `File` - no `path`, so `getPathForFile` returns ''.
							0: new File(['pdf-bytes'], 'doc.pdf', { type: 'application/pdf' }),
						} as any,
					},
				} as unknown as React.DragEvent;
			}

			it('uploads the file and @mentions the host copy', async () => {
				const deps = createMockDeps();
				const { result } = renderHook(() => useInputHandlers(deps));
				const dropEvent = dropPathlessPdf();

				await act(async () => {
					result.current.handleDrop(dropEvent);
				});

				expect(window.maestro.attachments.save).toHaveBeenCalledWith(
					'session-1',
					'cGRmLWJ5dGVz',
					// Uniquified so a second `doc.pdf` cannot overwrite this one.
					expect.stringMatching(/^doc-[0-9a-z]+\.pdf$/)
				);
				expect(inputVal()).toMatch(/^@\/userData\/attachments\/session-1\/doc-[0-9a-z]+\.pdf $/);
			});

			// Regression: the upload awaits the host, and the composer store holds
			// whichever draft is on screen when it resolves. Without a pin the
			// mention landed in the tab the user had switched to.
			it('mentions the tab the file was dropped into, not the one switched to', async () => {
				useSessionStore.setState({
					sessions: [
						createMockSession({
							id: 'session-1',
							inputMode: 'ai',
							aiTabs: [
								{ id: 'tab-1', name: 'Tab 1', inputValue: '', data: [], stagedImages: [] },
								{ id: 'tab-2', name: 'Tab 2', inputValue: '', data: [], stagedImages: [] },
							] as any,
							activeTabId: 'tab-1',
						}),
					],
					activeSessionId: 'session-1',
				} as any);

				let landTheUpload: () => void = () => {};
				vi.mocked(window.maestro.attachments.save).mockImplementationOnce(
					(sessionId: string, _b64: string, filename: string) =>
						new Promise((resolve) => {
							landTheUpload = () =>
								resolve({
									success: true,
									path: `/userData/attachments/${sessionId}/${filename}`,
								});
						})
				);

				const deps = createMockDeps();
				const { result, rerender } = renderHook(() => useInputHandlers(deps));

				// Awaited so the read finishes and the upload is actually in flight
				// (pending on the host) before the user moves on.
				await act(async () => {
					result.current.handleDrop(dropPathlessPdf());
				});

				// The user moves on while the bytes are still crossing the bridge.
				act(() => {
					useSessionStore.setState({
						sessions: useSessionStore
							.getState()
							.sessions.map((sn: any) => ({ ...sn, activeTabId: 'tab-2' })),
					} as any);
				});
				rerender();

				await act(async () => {
					landTheUpload();
				});

				const tabs = (useSessionStore.getState().sessions[0] as any).aiTabs;
				const droppedInto = tabs.find((t: any) => t.id === 'tab-1');
				const switchedTo = tabs.find((t: any) => t.id === 'tab-2');
				expect(droppedInto.inputValue).toMatch(
					/^@\/userData\/attachments\/session-1\/doc-[0-9a-z]+\.pdf $/
				);
				expect(switchedTo.inputValue).toBe('');
				// The on-screen composer (now tab-2's) was left alone.
				expect(inputVal()).toBe('');
			});

			it('normalises a Windows host path into the mention', async () => {
				// The host is whichever machine runs Maestro, so a browser drop can
				// land on a Windows path even when the browser is elsewhere.
				vi.mocked(window.maestro.attachments.save).mockResolvedValueOnce({
					success: true,
					path: 'C:\\Users\\dev\\AppData\\maestro\\attachments\\session-1\\doc-abc123.pdf',
				});

				const deps = createMockDeps();
				const { result } = renderHook(() => useInputHandlers(deps));

				await act(async () => {
					result.current.handleDrop(dropPathlessPdf());
				});

				expect(inputVal()).toBe(
					'@C:/Users/dev/AppData/maestro/attachments/session-1/doc-abc123.pdf '
				);
			});

			it('raises a toast when the upload fails', async () => {
				vi.mocked(window.maestro.attachments.save).mockResolvedValueOnce({
					success: false,
					error: 'disk full',
				});
				useNotificationStore.setState({ toasts: [] });

				const deps = createMockDeps();
				const { result } = renderHook(() => useInputHandlers(deps));

				await act(async () => {
					result.current.handleDrop(dropPathlessPdf());
				});

				const toasts = useNotificationStore.getState().toasts;
				expect(toasts).toHaveLength(1);
				expect(toasts[0].message).toBe('disk full');
				expect(toasts[0].color).toBe('red');
				// Nothing was mentioned, but the failure is visible.
				expect(inputVal()).toBe('');
			});
		});

		it('processes all image files when dropping multiple images', () => {
			const originalFileReader = global.FileReader;
			let readerCount = 0;

			class MockFileReaderLocal {
				result: string | null = null;
				onload: ((ev: any) => void) | null = null;
				readAsDataURL = vi.fn(function (this: MockFileReaderLocal) {
					readerCount++;
					const idx = readerCount;
					this.result = `data:image/png;base64,image${idx}Data`;
					if (this.onload) {
						this.onload({ target: { result: this.result } });
					}
				});
			}
			global.FileReader = MockFileReaderLocal as unknown as typeof FileReader;

			try {
				const deps = createMockDeps();
				const { result } = renderHook(() => useInputHandlers(deps));

				const dropEvent = {
					preventDefault: vi.fn(),
					dataTransfer: {
						getData: () => '',
						files: {
							length: 2,
							0: { type: 'image/png', name: 'img1.png' },
							1: { type: 'image/jpeg', name: 'img2.jpg' },
						} as any,
					},
				} as unknown as React.DragEvent;

				act(() => {
					result.current.handleDrop(dropEvent);
				});

				// Both images should have been processed
				const sessions = useSessionStore.getState().sessions;
				const tab = sessions[0].aiTabs.find((t: any) => t.id === 'tab-1');
				expect(tab?.stagedImages).toHaveLength(2);
				expect(tab?.stagedImages).toContain('data:image/png;base64,image1Data');
				expect(tab?.stagedImages).toContain('data:image/png;base64,image2Data');
			} finally {
				global.FileReader = originalFileReader;
			}
		});

		it('inserts @<path> into AI input when dropping an internal Files-panel drag', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: (type: string) =>
						type === 'application/x-maestro-file-path' ? 'src/main/index.ts' : '',
					files: { length: 0 } as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(inputVal()).toBe('@src/main/index.ts ');
		});

		it('inserts one @<path> per file when a multi-selection Files-panel drag is dropped', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const paths = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: (type: string) => {
						if (type === 'application/x-maestro-file-paths') return JSON.stringify(paths);
						// Drag start also packs the grabbed row in the single MIME; the
						// multi MIME must take precedence so every selected path lands.
						if (type === 'application/x-maestro-file-path') return 'src/a.ts';
						return '';
					},
					files: { length: 0 } as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(inputVal()).toBe('@src/a.ts @src/b.ts @src/c.ts ');
		});

		it('appends @<path> with a separating space when input already has content', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			act(() => {
				result.current.setInputValue('look at');
			});

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: (type: string) =>
						type === 'application/x-maestro-file-path' ? 'README.md' : '',
					files: { length: 0 } as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(inputVal()).toBe('look at @README.md ');
		});

		it('ignores internal Files-panel drag when group chat is active', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				setGroupChatStagedImages: vi.fn(),
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: (type: string) =>
						type === 'application/x-maestro-file-path' ? 'src/main/index.ts' : '',
					files: { length: 0 } as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(inputVal()).toBe('');
		});

		it('inserts @<relative-path> when an external file inside the project is dropped in AI mode', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: { type: 'text/plain', name: 'README.md', path: '/test/docs/README.md' },
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(inputVal()).toBe('@docs/README.md ');
		});

		it('inserts an absolute @<path> when an external file outside the project is dropped', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: { type: '', name: 'notes', path: '/Users/somebody/notes' },
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(inputVal()).toBe('@/Users/somebody/notes ');
		});

		it('inserts a Windows drive path as one file mention in AI chat when dropped from outside the project', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: { type: 'text/plain', name: 'a.md', path: 'C:\\Users\\Alice\\a.md' },
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			const draft = inputVal().trim();
			expect(draft).toBe('@C:/Users/Alice/a.md');
			expect(tokenizeMentions(draft)).toEqual([
				{
					kind: 'file',
					value: '@C:/Users/Alice/a.md',
					path: 'C:/Users/Alice/a.md',
					extension: 'md',
				},
			]);
		});

		it('joins multiple external file drops with spaces', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 2,
						0: { type: 'text/plain', name: 'a.ts', path: '/test/src/a.ts' },
						1: { type: '', name: 'docs', path: '/test/docs' },
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(inputVal()).toBe('@src/a.ts @docs ');
		});

		it('updates group chat draftMessage with absolute path even when inside active agent project root', () => {
			const initialChat = {
				id: 'group-1',
				name: 'g',
				draftMessage: '',
				participants: [],
				messages: [],
			};
			const setGroupChats = vi.fn((updater: any) => {
				const next = typeof updater === 'function' ? updater([initialChat as any]) : updater;
				useGroupChatStore.setState({ groupChats: next } as any);
			});
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				groupChats: [initialChat as any],
				setGroupChats,
				setGroupChatStagedImages: vi.fn(),
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: { type: 'text/plain', name: 'a.ts', path: '/test/src/a.ts' },
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(setGroupChats).toHaveBeenCalled();
			const updated = useGroupChatStore.getState().groupChats[0];
			expect(updated.draftMessage).toBe('@/test/src/a.ts ');
		});

		it('inserts an absolute path in group chat when dropping a file outside active agent project root', () => {
			const initialChat = {
				id: 'group-1',
				name: 'g',
				draftMessage: '',
				participants: [],
				messages: [],
			};
			const setGroupChats = vi.fn((updater: any) => {
				const next = typeof updater === 'function' ? updater([initialChat as any]) : updater;
				useGroupChatStore.setState({ groupChats: next } as any);
			});
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				groupChats: [initialChat as any],
				setGroupChats,
				setGroupChatStagedImages: vi.fn(),
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: { type: 'text/plain', name: 'notes.txt', path: '/other/path/notes.txt' },
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			const updated = useGroupChatStore.getState().groupChats[0];
			expect(updated.draftMessage).toBe('@/other/path/notes.txt ');
		});

		it('normalises Windows-style backslash paths to forward slashes as absolute paths in group chat', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						projectRoot: 'C:\\Users\\Alice\\proj',
						fullPath: 'C:\\Users\\Alice\\proj',
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const initialChat = {
				id: 'group-1',
				name: 'g',
				draftMessage: '',
				participants: [],
				messages: [],
			};
			const setGroupChats = vi.fn((updater: any) => {
				const next = typeof updater === 'function' ? updater([initialChat as any]) : updater;
				useGroupChatStore.setState({ groupChats: next } as any);
			});
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				groupChats: [initialChat as any],
				setGroupChats,
				setGroupChatStagedImages: vi.fn(),
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: {
							type: 'text/plain',
							name: 'index.ts',
							path: 'C:\\Users\\Alice\\proj\\src\\index.ts',
						},
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			const updated = useGroupChatStore.getState().groupChats[0];
			expect(updated.draftMessage).toBe('@C:/Users/Alice/proj/src/index.ts ');
			// The dropped path scans back as ONE file mention, so the room shows a
			// chip rather than `@C` plus plain text.
			expect(tokenizeMentions(updated.draftMessage.trim())).toEqual([
				{
					kind: 'file',
					value: '@C:/Users/Alice/proj/src/index.ts',
					path: 'C:/Users/Alice/proj/src/index.ts',
					extension: 'ts',
				},
			]);
		});

		it('quotes a Windows drive path with spaces so the room draft is one file mention', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						projectRoot: 'C:\\Users\\Alice\\proj',
						fullPath: 'C:\\Users\\Alice\\proj',
					}),
				],
				activeSessionId: 'session-1',
			} as any);

			const initialChat = {
				id: 'group-1',
				name: 'g',
				draftMessage: '',
				participants: [],
				messages: [],
			};
			const setGroupChats = vi.fn((updater: any) => {
				const next = typeof updater === 'function' ? updater([initialChat as any]) : updater;
				useGroupChatStore.setState({ groupChats: next } as any);
			});
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				groupChats: [initialChat as any],
				setGroupChats,
				setGroupChatStagedImages: vi.fn(),
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: {
							type: 'text/plain',
							name: 'a b.md',
							path: 'C:\\Users\\Alice\\proj\\My Docs\\a b.md',
						},
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			const updated = useGroupChatStore.getState().groupChats[0];
			expect(updated.draftMessage).toBe('@"C:/Users/Alice/proj/My Docs/a b.md" ');
			expect(tokenizeMentions(updated.draftMessage.trim())).toEqual([
				{
					kind: 'file',
					value: '@"C:/Users/Alice/proj/My Docs/a b.md"',
					path: 'C:/Users/Alice/proj/My Docs/a b.md',
					extension: 'md',
				},
			]);
		});

		it('appends to existing group chat draft with a separating space', () => {
			const initialChat = {
				id: 'group-1',
				name: 'g',
				draftMessage: 'check',
				participants: [],
				messages: [],
			};
			const setGroupChats = vi.fn((updater: any) => {
				const next =
					typeof updater === 'function'
						? updater(useGroupChatStore.getState().groupChats)
						: updater;
				useGroupChatStore.setState({ groupChats: next } as any);
			});
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				groupChats: [initialChat as any],
				setGroupChats,
				setGroupChatStagedImages: vi.fn(),
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: { type: 'text/plain', name: 'README.md', path: '/test/README.md' },
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			const updated = useGroupChatStore.getState().groupChats[0];
			expect(updated.draftMessage).toBe('check @/test/README.md ');
		});

		it('ignores files without a path (browser-only drops have no fs path)', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: { type: 'text/plain', name: 'pasted.txt' },
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(inputVal()).toBe('');
		});

		it('stages an image when an image path is dragged from the Files panel', async () => {
			const dataUrl = 'data:image/png;base64,FAKEPNG';
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce(dataUrl);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: (type: string) =>
						type === 'application/x-maestro-file-path' ? 'assets/logo.png' : '',
					files: { length: 0 } as any,
				},
			} as unknown as React.DragEvent;

			await act(async () => {
				result.current.handleDrop(dropEvent);
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(window.maestro.fs.readFile).toHaveBeenCalledWith('/test/assets/logo.png', undefined);
			const sessions = useSessionStore.getState().sessions;
			const tab = sessions[0].aiTabs.find((t: any) => t.id === 'tab-1');
			expect(tab?.stagedImages).toEqual([dataUrl]);
			// Image staging path must NOT also insert an @-mention.
			expect(inputVal()).toBe('');
		});

		it('does not stage anything when the IPC returns a non-data-url string for an image path', async () => {
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce('not a data url');

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: (type: string) =>
						type === 'application/x-maestro-file-path' ? 'assets/logo.png' : '',
					files: { length: 0 } as any,
				},
			} as unknown as React.DragEvent;

			await act(async () => {
				result.current.handleDrop(dropEvent);
				await Promise.resolve();
				await Promise.resolve();
			});

			const sessions = useSessionStore.getState().sessions;
			const tab = sessions[0].aiTabs.find((t: any) => t.id === 'tab-1');
			expect(tab?.stagedImages ?? []).toEqual([]);
			expect(inputVal()).toBe('');
		});

		it('still inserts @<path> for non-image extensions dragged from the Files panel', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: (type: string) =>
						type === 'application/x-maestro-file-path' ? 'src/util.ts' : '',
					files: { length: 0 } as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(inputVal()).toBe('@src/util.ts ');
			expect(window.maestro.fs.readFile).not.toHaveBeenCalled();
		});

		it('relativizes a Windows-style backslash path inside a Windows-style project root', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						projectRoot: 'C:\\Users\\Alice\\proj',
						fullPath: 'C:\\Users\\Alice\\proj',
					}),
				],
				activeSessionId: 'session-1',
			} as any);
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: {
							type: 'text/plain',
							name: 'index.ts',
							path: 'C:\\Users\\Alice\\proj\\src\\index.ts',
						},
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			expect(inputVal()).toBe('@src/index.ts ');
		});

		it('falls back to the absolute (forward-slash) path when Windows casing does not match', () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						projectRoot: 'C:\\Users\\Alice\\proj',
						fullPath: 'C:\\Users\\Alice\\proj',
					}),
				],
				activeSessionId: 'session-1',
			} as any);
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			const dropEvent = {
				preventDefault: vi.fn(),
				dataTransfer: {
					getData: () => '',
					files: {
						length: 1,
						0: {
							type: 'text/plain',
							name: 'index.ts',
							path: 'c:\\users\\alice\\proj\\src\\index.ts',
						},
					} as any,
				},
			} as unknown as React.DragEvent;

			act(() => {
				result.current.handleDrop(dropEvent);
			});

			// Casing differs from projectRoot - relative match must NOT fire.
			// The path is still emitted, just absolute, slash-normalised.
			expect(inputVal()).toBe('@c:/users/alice/proj/src/index.ts ');
		});
	});

	// ========================================================================
	// handleReplayMessage edge cases
	// ========================================================================

	describe('handleReplayMessage edge cases', () => {
		it('does not call setStagedImages when images parameter is undefined', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			// Set initial staged images
			act(() => {
				result.current.setStagedImages(['existing.png']);
			});

			act(() => {
				result.current.handleReplayMessage('replay without images');
			});

			// Staged images should remain unchanged
			const sessions = useSessionStore.getState().sessions;
			const tab = sessions[0].aiTabs.find((t: any) => t.id === 'tab-1');
			expect(tab?.stagedImages).toEqual(['existing.png']);
		});

		it('does not touch the draft text', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => {
				result.current.setInputValue('my draft message');
			});

			act(() => {
				result.current.handleReplayMessage('replayed message');
			});

			// processInput owns the "leave the composer alone" rule for override
			// sends (covered in useInputProcessing.test.ts); the handler itself must
			// neither clear nor rewrite the draft.
			expect(inputVal()).toBe('my draft message');
			expect(mockProcessInput).toHaveBeenCalledWith('replayed message', {
				sessionId: 'session-1',
				tabId: 'tab-1',
				images: [],
			});

			mockProcessInput.mockReset();
		});
	});

	// ========================================================================
	// syncFileTreeToTabCompletion edge cases
	// ========================================================================

	describe('syncFileTreeToTabCompletion edge cases', () => {
		it('switches right bar to files tab when not already on files tab', () => {
			const mockSetActiveRightTab = vi.fn();
			const mockSetSelectedFileIndex = vi.fn();

			useUIStore.setState({
				activeRightTab: 'history',
				setActiveRightTab: mockSetActiveRightTab,
			} as any);

			useFileExplorerStore.setState({
				flatFileList: [{ fullPath: 'src', name: 'src', isDirectory: true, depth: 0 }],
				setSelectedFileIndex: mockSetSelectedFileIndex,
			} as any);

			const deps = createMockDeps();
			const { result } = renderHook(() => useInputHandlers(deps));

			act(() => {
				result.current.syncFileTreeToTabCompletion({
					type: 'directory',
					value: 'src/',
					display: 'src/',
				} as any);
			});

			expect(mockSetSelectedFileIndex).toHaveBeenCalledWith(0);
			expect(mockSetActiveRightTab).toHaveBeenCalledWith('files');
		});

		it('sets fileTreeKeyboardNavRef to true when matching file found', () => {
			const mockSetSelectedFileIndex = vi.fn();

			useFileExplorerStore.setState({
				flatFileList: [
					{ fullPath: 'package.json', name: 'package.json', isDirectory: false, depth: 0 },
				],
				setSelectedFileIndex: mockSetSelectedFileIndex,
			} as any);

			const deps = createMockDeps();
			deps.fileTreeKeyboardNavRef.current = false;
			const { result } = renderHook(() => useInputHandlers(deps));

			act(() => {
				result.current.syncFileTreeToTabCompletion({
					type: 'file',
					value: 'package.json',
					display: 'package.json',
				} as any);
			});

			expect(deps.fileTreeKeyboardNavRef.current).toBe(true);
			expect(mockSetSelectedFileIndex).toHaveBeenCalledWith(0);
		});
	});
});

describe('Grok completion assembly and real keyboard acceptance', () => {
	let discovery: GrokCommandDiscoveryResult;
	beforeEach(async () => {
		resetStores(useSessionStore, useSettingsStore);
		resetStores(useUIStore, useGroupChatStore, useComposerInputStore);
		useSettingsStore.setState({ customAICommands: [] });
		const actual = await vi.importActual<
			typeof import('../../../renderer/hooks/input/useInputKeyDown')
		>('../../../renderer/hooks/input/useInputKeyDown');
		vi.mocked(useInputKeyDown).mockImplementation(actual.useInputKeyDown);
		mockInputContext.selectedSlashCommandIndex = 0;
		mockInputContext.setSelectedSlashCommandIndex.mockImplementation((value) => {
			mockInputContext.selectedSlashCommandIndex =
				typeof value === 'function' ? value(mockInputContext.selectedSlashCommandIndex) : value;
		});
		mockInputContext.setSlashCommandOpen.mockImplementation((value) => {
			mockInputContext.slashCommandOpen = value;
		});
		const session = createMockSession({ toolType: 'grok' });
		session.agentCommands = [{ command: '/persisted', description: '', prompt: 'NEVER EXPAND' }];
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		const receipt = makeGrokCommandObservation({
			cwd: useSessionStore.getState().sessions[0].cwd,
			sessionId: 'native-1',
			environment: { surface: 'cli' },
		});
		discovery = {
			status: 'discovered',
			commands: (
				[
					['repo:review', 'skill', 'repo'],
					['plugin:review', 'workflow', 'plugin'],
					['history', 'native-command', 'server'],
				] as const
			).map(([name, kind, scope], index) => ({
				name,
				kind,
				scope,
				description: name,
				argumentHint: index === 0 ? 'x'.repeat(1024) : '<path>',
			})),
			binding: {
				route: 'grok-acp',
				sessionId: receipt.sessionId,
				processGeneration: receipt.processGeneration,
				configGeneration: receipt.configGeneration,
				catalogRevision: receipt.catalogRevision,
				agentVersion: receipt.agentVersion,
				observedAt: receipt.observedAt,
			},
		};
	});

	afterEach(() => {
		cleanup();
		resetStores(useSessionStore, useSettingsStore);
		resetStores(useUIStore, useGroupChatStore, useComposerInputStore);
		vi.mocked(useInputKeyDown).mockImplementation(() => ({
			handleInputKeyDown: mockHandleInputKeyDown,
		}));
		mockInputContext.setSelectedSlashCommandIndex.mockReset();
		mockInputContext.setSlashCommandOpen.mockReset();
	});

	const completions = (
		overrides: Partial<Parameters<typeof assembleSlashCommandCompletions>[0]> = {}
	) =>
		assembleSlashCommandCompletions({
			toolType: 'grok',
			supportsProviderCommands: true,
			customCommands: useSettingsStore.getState().customAICommands,
			agentCommands: useSessionStore.getState().sessions[0].agentCommands,
			grokDiscovery: discovery,
			...overrides,
		});

	it('preserves exact advisory provenance, argument hints and owned binding without prompt bodies', () => {
		expect(grokCommandCompletions(discovery)).toEqual(
			discovery.commands.map((metadata) => ({
				command: `/${metadata.name}`,
				description: metadata.description,
				aiOnly: true,
				nativeCommand: { provider: 'grok', metadata, binding: discovery.binding },
				selectable: false,
			}))
		);
		expect(grokCommandCompletions(discovery)[0].nativeCommand?.metadata.argumentHint).toHaveLength(
			1024
		);
	});

	it.each(['Tab', 'Enter'])('accepts %s with Maestro/custom/bundled precedence', (key) => {
		const custom = [
			['/history', 'CUSTOM HISTORY'],
			['/repo:review', 'Review $ARGUMENTS'],
			['/speckit.plan', 'PLAN'],
			['/openspec.proposal', 'PROPOSAL'],
			['/bmad-help', 'HELP'],
		].map(([command, prompt], index) => ({
			id: command,
			command,
			prompt,
			description: command,
			isBuiltIn: index >= 2,
		}));
		useSettingsStore.setState({ customAICommands: custom });
		const session = useSessionStore.getState().sessions[0];
		const commands = completions();
		expect(commands.map((command) => command.command)).toEqual([
			'/history',
			'/wizard',
			...custom.map(({ command }) => command),
		]);
		expect(commands.find((command) => command.command === '/history')?.prompt).toBeUndefined();
		expect(commands.find((command) => command.command === '/repo:review')?.prompt).toBe(
			'Review $ARGUMENTS'
		);
		expect(commands.every((command) => !command.nativeCommand)).toBe(true);
		const deps = createMockDeps({ allSlashCommands: commands, allCustomCommands: custom });
		const { result, rerender } = renderHook(() => useInputHandlers(deps));
		const press = (pressed: string) =>
			act(() =>
				result.current.handleInputKeyDown(
					new KeyboardEvent('keydown', { key: pressed }) as unknown as React.KeyboardEvent
				)
			);
		for (const [draft, accepted] of [
			['/', '/wizard '],
			['/plugin:review', '/plugin:review'],
			['/persisted', '/persisted'],
		]) {
			act(() => result.current.setInputValue(draft));
			mockInputContext.slashCommandOpen = true;
			rerender();
			if (draft === '/') {
				press('ArrowDown');
				rerender();
				expect(mockInputContext.selectedSlashCommandIndex).toBe(1);
			}
			press(key);
			expect(inputVal()).toBe(accepted);
			expect(mockInputContext.slashCommandOpen).toBe(draft !== '/');
		}
		expect(mockProcessInput).not.toHaveBeenCalled();
		expect(session.agentCommands?.[0].prompt).toBe('NEVER EXPAND');
		expect(useSettingsStore.getState().customAICommands).toEqual(custom);
	});

	describe.each(['claude-code', 'codex', 'opencode', 'copilot-cli', 'antigravity'] as const)(
		'%s completion compatibility',
		(toolType) => {
			it.each([false, true])(
				'preserves provider capability gating (%s) and ignores Grok receipts',
				(supportsProviderCommands) => {
					const agentCommands = [
						{
							command: '/provider:review',
							description: 'Review the selected project',
							prompt: 'PRIVATE PROVIDER PROMPT BODY',
						},
					];
					useSessionStore.setState({
						sessions: [{ ...useSessionStore.getState().sessions[0], toolType, agentCommands }],
					});
					const sessionsBefore = structuredClone(useSessionStore.getState().sessions);
					const options = { toolType, supportsProviderCommands };
					const commands = completions(options);
					expect(commands).toEqual(completions({ ...options, grokDiscovery: null }));
					expect(commands.map(({ command }) => command)).toEqual([
						'/history',
						'/wizard',
						...(toolType === 'claude-code' ? ['/btw', '/skills'] : []),
						...(supportsProviderCommands ? ['/provider:review'] : []),
					]);
					if (supportsProviderCommands) {
						expect(commands.at(-1)).toEqual({
							command: '/provider:review',
							description: 'Review the selected project',
							aiOnly: true,
						});
					}
					expect(commands.every((command) => !command.nativeCommand && !command.prompt)).toBe(true);
					expect(useSessionStore.getState().sessions).toEqual(sessionsBefore);
					expect(useSettingsStore.getState().customAICommands).toEqual([]);
				}
			);
		}
	);

	it.each([
		['object', {}],
		['sparse', new Array(1)],
		['empty name', [{ name: '', description: '', kind: 'skill' }]],
		['kind', [{ name: 'x', description: '', kind: 'tui-command' }]],
		['scope', [{ name: 'x', description: '', kind: 'skill', scope: 'all' }]],
		['hint', [{ name: 'x', description: '', kind: 'skill', argumentHint: 'x'.repeat(1025) }]],
	])('rejects %s catalogs before completion rendering', (_label, commands) => {
		const malformed = { ...discovery, commands } as unknown as GrokCommandDiscoveryResult;
		expect(grokCommandCompletions(malformed)).toEqual([]);
		expect(completions({ grokDiscovery: malformed }).map((command) => command.command)).toEqual([
			'/history',
			'/wizard',
		]);
	});
});

// docs/parity/agent-ux-parity.md, Composer "Image paste / drop / attach": a pasted and a
// dropped image stage on the active tab the same way for a local, an SSH, and a hosted agent.
describe('useInputHandlers mode parity: image paste and drop', () => {
	it('stages pasted and dropped images identically in every mode', () => {
		const originalFileReader = global.FileReader;
		let reads = 0;
		class MockFileReaderLocal {
			result: string | null = null;
			onload: ((ev: any) => void) | null = null;
			readAsDataURL = vi.fn(function (this: MockFileReaderLocal) {
				reads++;
				this.result = `data:image/png;base64,image${reads}`;
				this.onload?.({ target: { result: this.result } });
			});
		}
		global.FileReader = MockFileReaderLocal as unknown as typeof FileReader;
		try {
			const outcomes = AGENT_MODES.map((mode) => {
				reads = 0;
				useSessionStore.setState({
					sessions: [createMockSession({ ...agentModeFields(mode), inputMode: 'ai' })],
					activeSessionId: 'session-1',
				} as any);
				const { result, unmount } = renderHook(() => useInputHandlers(createMockDeps()));
				const pasted = {
					type: 'image/png',
					getAsFile: () => new Blob(['x'], { type: 'image/png' }),
				};
				const pasteEvent = {
					preventDefault: vi.fn(),
					clipboardData: {
						items: {
							length: 1,
							0: pasted,
							[Symbol.iterator]: function* () {
								yield pasted;
							},
						},
						getData: () => '',
					},
				} as unknown as React.ClipboardEvent;
				const dropEvent = {
					preventDefault: vi.fn(),
					dataTransfer: {
						getData: () => '',
						files: { length: 1, 0: { type: 'image/jpeg', name: 'shot.jpg' } } as any,
					},
				} as unknown as React.DragEvent;
				act(() => {
					result.current.handlePaste(pasteEvent);
				});
				act(() => {
					result.current.handleDrop(dropEvent);
				});
				const tab = useSessionStore.getState().sessions[0].aiTabs.find((t) => t.id === 'tab-1');
				unmount();
				return {
					stagedImages: tab?.stagedImages,
					pastePrevented: vi.mocked(pasteEvent.preventDefault).mock.calls.length > 0,
					composer: useComposerInputStore.getState().aiValue,
				};
			});
			expect(outcomes[0]).toEqual({
				stagedImages: ['data:image/png;base64,image1', 'data:image/png;base64,image2'],
				pastePrevented: true,
				composer: '',
			});
			expect(outcomes[1]).toEqual(outcomes[0]);
			expect(outcomes[2]).toEqual(outcomes[0]);
		} finally {
			global.FileReader = originalFileReader;
		}
	});
});
