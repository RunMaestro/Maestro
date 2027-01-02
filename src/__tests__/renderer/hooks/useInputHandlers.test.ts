/**
 * Tests for useInputHandlers hook (Phase 2J extraction from App.tsx)
 *
 * Tests cover:
 * - Hook initialization and return shape
 * - Input state management (AI vs terminal mode)
 * - Staged images (get/set)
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
import type { Session } from '../../../renderer/types';
import { AGENT_MODES, agentModeFields, createMockSessionWithTab } from '../../helpers/mockSession';
import { resetStores } from '../../helpers/resetStores';
import { makeGrokCommandObservation } from '../../fixtures/grok-command-observation';
import type { GrokCommandDiscoveryResult } from '../../../main/agents/grok-skills';
import {
	assembleSlashCommandCompletions,
	grokCommandCompletions,
} from '../../../renderer/slashCommands';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { useInputKeyDown } from '../../../renderer/hooks/input/useInputKeyDown';
import { tokenizeMentions } from '../../../shared/mentionPatterns';
import {
	createDefaultBatchState,
	createImageBlob,
	createImagePasteEvent,
	createMockDropEvent,
	createMockInputContext,
	createMockPasteEvent,
	installMockFileReader,
	resetMockInputContext,
	withMockFileReader,
} from './helpers/inputHookTestHelpers';

// ============================================================================
// Mock InputContext
// ============================================================================

const mockInputContext = createMockInputContext();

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
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useFileExplorerStore } from '../../../renderer/stores/fileExplorerStore';
import { clearLiveDraft, getLiveDraft, setLiveDraft } from '../../../renderer/utils/liveDraftStore';
import { hasDraft } from '../../../renderer/utils/tabHelpers';

const mockNotifyCenterFlash = vi.mocked(notifyCenterFlash);

// ============================================================================
// Helpers
// ============================================================================

function makeAiTab(id: string, overrides: Record<string, unknown> = {}) {
	return {
		id,
		name: id === 'tab-1' ? 'Tab 1' : id === 'tab-2' ? 'Tab 2' : id,
		inputValue: '',
		data: [],
		stagedImages: [],
		...overrides,
	} as any;
}

// Thin wrapper: pre-populates an AI tab so input handlers have a tab to target.
function createMockSession(overrides: Partial<Session> = {}): Session {
	return createMockSessionWithTab(
		{
			name: 'Test Agent',
			cwd: '/test',
			fullPath: '/test',
			projectRoot: '/test',
			terminalDraftInput: '',
			...overrides,
		},
		{ name: 'Tab 1', data: [] } as any
	);
}

function setSingleSession(overrides: Partial<Session> = {}) {
	const session = createMockSession(overrides);
	useSessionStore.setState({
		sessions: [session],
		activeSessionId: session.id,
	} as any);
	return session;
}

function getTab(tabId = 'tab-1') {
	return useSessionStore.getState().sessions[0].aiTabs.find((t: any) => t.id === tabId) as any;
}

function seedGroupChat(
	chatOverrides: Record<string, unknown> = {},
	storeOverrides: Record<string, unknown> = {}
) {
	const initialChat = {
		id: 'group-1',
		name: 'g',
		draftMessage: '',
		participants: [],
		messages: [],
		...chatOverrides,
	};
	const setGroupChats = vi.fn((updater: any) => {
		const next =
			typeof updater === 'function' ? updater(useGroupChatStore.getState().groupChats) : updater;
		useGroupChatStore.setState({ groupChats: next } as any);
	});
	const mockSetGroupChatStagedImages = vi.fn();
	useGroupChatStore.setState({
		activeGroupChatId: 'group-1',
		groupChats: [initialChat as any],
		setGroupChats,
		setGroupChatStagedImages: mockSetGroupChatStagedImages,
		...storeOverrides,
	} as any);
	return { initialChat, setGroupChats, mockSetGroupChatStagedImages };
}

function seedNonImageModeratorRoom(chatOverrides: Record<string, unknown> = {}) {
	clearCapabilitiesCache();
	setCapabilitiesCache('terminal', {
		...DEFAULT_CAPABILITIES,
		supportsImageInput: false,
	});
	return seedGroupChat({ moderatorAgentId: 'terminal', ...chatOverrides });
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

// Faithful drop-in for the old `inputVal()`: the live draft now
// lives in useComposerInputStore, read by the active session's mode - exactly
// what the hook's (removed) `inputValue` used to derive.
const inputVal = (): string => {
	const { sessions, activeSessionId } = useSessionStore.getState();
	const mode = sessions.find((s) => s.id === activeSessionId)?.inputMode;
	const composer = useComposerInputStore.getState();
	return mode === 'terminal' ? composer.terminalValue : composer.aiValue;
};

// ============================================================================
// Setup / Teardown
// ============================================================================

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	useComposerInputStore.setState({ aiValue: '', terminalValue: '', aiCommandMode: 'off' });
	clearLiveDraft('tab-1');
	clearLiveDraft('tab-2');
	resetMockInputContext(mockInputContext);

	setSingleSession();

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

			for (const prop of [
				'setInputValue',
				'stagedImages',
				'setStagedImages',
				'processInput',
				'processInputRef',
				'handleInputKeyDown',
				'handleMainPanelInputFocus',
				'handleMainPanelInputBlur',
				'handleReplayMessage',
				'handlePaste',
				'handleDrop',
				'tabCompletionSuggestions',
				'atMentionItems',
				'atMentionCounts',
				'syncFileTreeToTabCompletion',
			]) {
				expect(result.current).toHaveProperty(prop);
			}
		});

		it('initializes with empty input value in AI mode', () => {
			renderHook(() => useInputHandlers(createMockDeps()));
			expect(inputVal()).toBe('');
		});

		it('hydrates AI input from the active tab on first mount', () => {
			setSingleSession({ aiTabs: [makeAiTab('tab-1', { inputValue: 'restored AI draft' })] });
			renderHook(() => useInputHandlers(createMockDeps()));

			expect(useComposerInputStore.getState().aiValue).toBe('restored AI draft');
			expect(getLiveDraft('tab-1')).toBe('restored AI draft');
		});

		it('hydrates terminal input from the active session on first mount', () => {
			setSingleSession({ inputMode: 'terminal', terminalDraftInput: 'npm run test' });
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
		it.each([
			['AI', 'ai', 'hello AI'],
			['terminal', 'terminal', 'ls -la'],
		] as const)('setInputValue updates %s input in %s mode', (_label, inputMode, value) => {
			setSingleSession({ inputMode });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.setInputValue(value));
			expect(inputVal()).toBe(value);
		});

		it('setInputValue accepts function updater', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.setInputValue('hello'));
			act(() => result.current.setInputValue((prev) => prev + ' world'));
			expect(inputVal()).toBe('hello world');
		});

		it.each([
			['AI', 'ai', 'aiValue', 'live AI draft'],
			['terminal', 'terminal', 'terminalValue', 'git status'],
		] as const)(
			'updates %s composer store without re-rendering the hook when completion is closed',
			(_label, inputMode, storeField, value) => {
				setSingleSession({ inputMode });
				let renderCount = 0;
				const { result } = renderHook(() => {
					renderCount += 1;
					return useInputHandlers(createMockDeps());
				});
				const initialRenderCount = renderCount;

				act(() => result.current.setInputValue(value));

				expect(useComposerInputStore.getState()[storeField]).toBe(value);
				expect(renderCount).toBe(initialRenderCount);
			}
		);

		it('re-renders the hook for live terminal suggestions while tab completion is open', () => {
			mockInputContext.tabCompletionOpen = true;
			setSingleSession({ inputMode: 'terminal' });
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

			act(() => result.current.setInputValue('git status'));

			expect(renderCount).toBeGreaterThan(initialRenderCount);
			expect(mockGetTabCompletionSuggestions).toHaveBeenCalledWith('git status', 'all', false);
		});
	});

	// ========================================================================
	// Staged images
	// ========================================================================

	describe('staged images', () => {
		it('returns staged images from active tab', () => {
			setSingleSession({
				aiTabs: [makeAiTab('tab-1', { stagedImages: ['img1.png', 'img2.png'] })],
			});
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.stagedImages).toEqual(['img1.png', 'img2.png']);
		});

		it('returns empty array in terminal mode', () => {
			setSingleSession({ inputMode: 'terminal' });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.stagedImages).toEqual([]);
		});

		it('setStagedImages updates staged images on active tab', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.setStagedImages(['new-image.png']));
			expect(getTab()?.stagedImages).toEqual(['new-image.png']);
		});

		it('setStagedImages accepts function updater', () => {
			setSingleSession({ aiTabs: [makeAiTab('tab-1', { stagedImages: ['existing.png'] })] });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.setStagedImages((prev) => [...prev, 'added.png']));
			expect(getTab()?.stagedImages).toEqual(['existing.png', 'added.png']);
		});
	});

	// ========================================================================
	// Tab switching effect
	// ========================================================================

	describe('tab switching effect', () => {
		it('loads new tab input value when switching tabs', () => {
			const tabs = [
				makeAiTab('tab-1', { inputValue: 'tab1 text' }),
				makeAiTab('tab-2', { inputValue: 'tab2 text' }),
			];
			setSingleSession({ aiTabs: tabs, activeTabId: 'tab-1' });

			const { rerender } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(inputVal()).toBe('tab1 text');

			act(() => setSingleSession({ aiTabs: tabs, activeTabId: 'tab-2' }));
			rerender();
			expect(inputVal()).toBe('tab2 text');
		});

		it('mirrors the active tab draft on tab switch when the text value is unchanged', () => {
			const sharedDraft = 'same persisted draft';
			const tabs = [
				makeAiTab('tab-1', { inputValue: sharedDraft }),
				makeAiTab('tab-2', { inputValue: sharedDraft }),
			];
			setLiveDraft('tab-2', '');
			setSingleSession({ aiTabs: tabs, activeTabId: 'tab-1' });

			const { rerender } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(useComposerInputStore.getState().aiValue).toBe(sharedDraft);

			act(() => setSingleSession({ aiTabs: tabs, activeTabId: 'tab-2' }));
			rerender();

			expect(getLiveDraft('tab-2')).toBe(sharedDraft);
			expect(hasDraft(getTab('tab-2'))).toBe(true);
		});

		it('saves current input to previous tab on switch', () => {
			setSingleSession({
				aiTabs: [makeAiTab('tab-1'), makeAiTab('tab-2')],
				activeTabId: 'tab-1',
			});

			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));
			act(() => result.current.setInputValue('typed in tab 1'));

			act(() =>
				setSingleSession({
					aiTabs: [makeAiTab('tab-1'), makeAiTab('tab-2', { inputValue: 'tab2 content' })],
					activeTabId: 'tab-2',
				})
			);
			rerender();

			expect(mockSyncAiInputToSession).toHaveBeenCalledWith('typed in tab 1', { tabId: 'tab-1' });
		});

		it('queues a write-back to the typed-in tab on every keystroke', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.setInputValue('half a thought'));
			expect(mockQueueAiDraftFlush).toHaveBeenCalledWith('tab-1', 'half a thought', 'off');
		});

		it('queues the write-back with command mode so the two cannot drift', () => {
			renderHook(() => useInputHandlers(createMockDeps()));

			act(() => useComposerInputStore.getState().setAiCommandMode(true));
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

			const { rerender } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(inputVal()).toBe('session1 cmd');

			act(() =>
				useSessionStore.setState({
					sessions: [session1, session2],
					activeSessionId: 'session-2',
				} as any)
			);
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
			setSingleSession({ inputMode: 'terminal' });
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

			expect(result.current.atMentionItems).toHaveLength(1);
			expect(result.current.atMentionItems[0].kind).toBe('file');
			expect(result.current.atMentionItems[0].value).toBe('@test.ts ');
			expect(result.current.atMentionCounts.files).toBe(1);
		});

		it('returns empty in terminal mode even when @ mention is open', () => {
			mockInputContext.atMentionOpen = true;
			mockInputContext.atMentionFilter = 'test';
			setSingleSession({ inputMode: 'terminal' });

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.atMentionItems).toEqual([]);
		});
	});

	// ========================================================================
	// syncFileTreeToTabCompletion
	// ========================================================================

	describe('syncFileTreeToTabCompletion', () => {
		it.each([
			['undefined suggestion', undefined],
			['history type suggestions', { type: 'history', value: 'ls', display: 'ls' }],
			['empty flatFileList', { type: 'file', value: 'src/', display: 'src/' }],
		])('does nothing for %s', (_label, suggestion) => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.syncFileTreeToTabCompletion(suggestion as any));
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

			act(() =>
				result.current.syncFileTreeToTabCompletion({
					type: 'directory',
					value: 'src/',
					display: 'src/',
				} as any)
			);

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

			act(() => result.current.setInputValue('hello from AI'));
			act(() => result.current.handleMainPanelInputBlur());

			expect(mockSyncAiInputToSession).toHaveBeenCalled();
		});

		it('attributes the blurred draft to the tab it was typed in', () => {
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				activeSessionIdRef: { current: 'session-1' },
			});
			const { result } = renderHook(() => useInputHandlers(deps));

			act(() => result.current.setInputValue('hello from AI'));
			act(() => result.current.handleMainPanelInputBlur());

			expect(mockSyncAiInputToSession).toHaveBeenCalledWith(
				'hello from AI',
				expect.objectContaining({ tabId: 'tab-1' })
			);
		});

		it('syncs terminal input to session in terminal mode', () => {
			const session = setSingleSession({ inputMode: 'terminal' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				activeSessionIdRef: { current: 'session-1' },
			});
			const { result } = renderHook(() => useInputHandlers(deps));

			act(() => result.current.setInputValue('ls -la'));
			act(() => result.current.handleMainPanelInputBlur());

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

			act(() => result.current.handleReplayMessage('replay this'));
			expect(mockProcessInput).toHaveBeenCalledWith('replay this', {
				sessionId: 'session-1',
				tabId: 'tab-1',
				images: [],
			});
		});

		it('hands the replayed images to processInput instead of staging them', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.handleReplayMessage('describe these', ['img1.png', 'img2.png']));

			expect(mockProcessInput).toHaveBeenCalledWith('describe these', {
				sessionId: 'session-1',
				tabId: 'tab-1',
				images: ['img1.png', 'img2.png'],
			});
			expect(getTab()?.stagedImages ?? []).toEqual([]);
		});

		it('leaves the draft staged images alone', () => {
			setSingleSession({ aiTabs: [makeAiTab('tab-1', { stagedImages: ['keep-me.png'] })] });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.handleReplayMessage('with images', ['replayed.png']));
			expect(getTab()?.stagedImages).toEqual(['keep-me.png']);
		});
	});

	// ========================================================================
	// handlePaste
	// ========================================================================

	describe('handlePaste', () => {
		it.each([
			[
				'leaves surrounding whitespace on pasted text (dictation trailing space)',
				'dictated text ',
				() => document.createElement('textarea'),
			],
			[
				'does not intercept a plain text paste',
				'no trim needed',
				() => ({ selectionStart: 0, selectionEnd: 0, value: '' }),
			],
		])('%s', (_label, text, makeTarget) => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const pasteEvent = createMockPasteEvent({ text, target: makeTarget() });

			act(() => result.current.handlePaste(pasteEvent));
			expect(pasteEvent.preventDefault).not.toHaveBeenCalled();
		});

		it('drops the trailing blank lines a copied chat message carries', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const textarea = document.createElement('textarea');
			textarea.value = 'see: ';
			textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
			const onInput = vi.fn();
			textarea.addEventListener('input', onInput);

			const pasteEvent = createMockPasteEvent({
				text: 'copied message\n\n\n\n',
				target: textarea,
			});

			act(() => result.current.handlePaste(pasteEvent));

			expect(pasteEvent.preventDefault).toHaveBeenCalled();
			expect(textarea.value).toBe('see: copied message');
			expect(textarea.selectionStart).toBe('see: copied message'.length);
			expect(onInput).toHaveBeenCalled();
		});

		it('ignores image paste in terminal mode', () => {
			setSingleSession({ inputMode: 'terminal' });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.handlePaste(createImagePasteEvent()));
			expect(result.current.stagedImages).toEqual([]);
		});
	});

	describe('command mode blocks attachments', () => {
		/**
		 * Enter command mode the way the app does: mount first, THEN flip the flag.
		 * The hook hydrates `aiCommandMode` from the active tab on mount, so a value
		 * set before render is overwritten by that effect.
		 */
		function renderInCommandMode(commandMode: 'off' | 'shell' | 'ai' = 'shell') {
			setSingleSession({ inputMode: 'ai' });
			const rendered = renderHook(() => useInputHandlers(createMockDeps()));
			act(() => useComposerInputStore.setState({ aiCommandMode: commandMode }));
			return rendered;
		}

		it.each([
			['command mode', 'shell'],
			['AI command mode', 'ai'],
		] as const)('does not stage a pasted image while in %s', (_label, mode) => {
			const { result } = renderInCommandMode(mode);

			act(() => result.current.handlePaste(createImagePasteEvent()));

			expect(result.current.stagedImages).toEqual([]);
			expect(mockNotifyCenterFlash).toHaveBeenCalled();
		});

		it('still stages a pasted image in ordinary AI mode', () => {
			const { result } = renderInCommandMode('off');

			act(() => result.current.handlePaste(createImagePasteEvent()));
			expect(mockNotifyCenterFlash).not.toHaveBeenCalled();
		});

		it('tells the user why the paste was ignored', () => {
			const { result } = renderInCommandMode();

			act(() => result.current.handlePaste(createImagePasteEvent()));
			expect(mockNotifyCenterFlash).toHaveBeenCalledWith(
				expect.objectContaining({ message: expect.stringMatching(/command mode/i) })
			);
		});

		it('refuses image paste in group chat mode when moderator cannot read images', () => {
			const { mockSetGroupChatStagedImages } = seedNonImageModeratorRoom();
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const pasteEvt = createImagePasteEvent();
			mockNotifyCenterFlash.mockClear();

			act(() => result.current.handlePaste(pasteEvt));

			expect(pasteEvt.preventDefault).toHaveBeenCalled();
			expect(mockNotifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
			});
			expect(mockSetGroupChatStagedImages).not.toHaveBeenCalled();
		});

		it('ignores a file drop while in command mode', () => {
			const { result } = renderInCommandMode();

			act(() => result.current.handleDrop(createMockDropEvent({ items: [] })));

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

			act(() => result.current.handleDrop(createMockDropEvent()));

			expect(deps.dragCounterRef.current).toBe(0);
			expect(deps.setIsDraggingFile).toHaveBeenCalledWith(false);
		});

		it('ignores drops in terminal mode', () => {
			setSingleSession({ inputMode: 'terminal' });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.handleDrop(createMockDropEvent({ files: [{ type: 'image/png' }] })));
			expect(result.current.stagedImages).toEqual([]);
		});

		it('accepts image drops in group chat mode', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				setGroupChatStagedImages: vi.fn(),
			} as any);
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const dropEvent = createMockDropEvent({ files: [createImageBlob('mock-image-data')] });

			act(() => result.current.handleDrop(dropEvent));
			expect(dropEvent.preventDefault).toHaveBeenCalled();
		});

		it('inserts a dragged staged-image reference once in a room draft', () => {
			const { mockSetGroupChatStagedImages } = seedGroupChat({
				draftMessage: 'compare',
				moderatorAgentId: 'claude-code',
			});
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const dropEvent = createMockDropEvent({
				data: { 'application/x-maestro-staged-image': '1', 'text/plain': 'Screenshot 2' },
			});

			act(() => result.current.handleDrop(dropEvent));

			const chat = useGroupChatStore.getState().groupChats.find((c) => c.id === 'group-1');
			expect(chat?.draftMessage).toBe('compare Screenshot 2 ');
			expect(chat?.draftMessage?.match(/Screenshot 2/g)).toHaveLength(1);
			expect(mockSetGroupChatStagedImages).not.toHaveBeenCalled();
		});

		it('inserts a dragged staged-image reference once in the AI draft', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			act(() => result.current.setInputValue('compare'));

			act(() =>
				result.current.handleDrop(
					createMockDropEvent({
						data: { 'application/x-maestro-staged-image': '1', 'text/plain': 'Screenshot 2' },
					})
				)
			);

			const draft = inputVal();
			expect(draft).toBe('compare Screenshot 2 ');
			expect(draft.match(/Screenshot 2/g)).toHaveLength(1);
		});

		it('refuses image drop in group chat mode when moderator cannot read images and flashes once for multiple images', () => {
			const { mockSetGroupChatStagedImages } = seedNonImageModeratorRoom();
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const dropEvent = createMockDropEvent({
				files: [createImageBlob('data1'), createImageBlob('data2')],
			});
			mockNotifyCenterFlash.mockClear();

			act(() => result.current.handleDrop(dropEvent));

			expect(mockNotifyCenterFlash).toHaveBeenCalledTimes(1);
			expect(mockNotifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
			});
			expect(mockSetGroupChatStagedImages).not.toHaveBeenCalled();
		});

		it('keeps the documents from a mixed drop when the moderator cannot read images', () => {
			const { mockSetGroupChatStagedImages } = seedNonImageModeratorRoom({ draftMessage: '' });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const dropEvent = createMockDropEvent({
				files: [
					createImageBlob('data1'),
					{ type: 'application/pdf', name: 'notes.pdf', path: '/tmp/notes.pdf' },
				],
			});
			mockNotifyCenterFlash.mockClear();

			act(() => result.current.handleDrop(dropEvent));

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
			seedGroupChat({ moderatorAgentId: 'fresh-uncached-agent' });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const dropEvent = createMockDropEvent({ files: [createImageBlob('data1')] });
			mockNotifyCenterFlash.mockClear();

			act(() => result.current.handleDrop(dropEvent));

			expect(mockNotifyCenterFlash).not.toHaveBeenCalled();
			expect(dropEvent.preventDefault).toHaveBeenCalled();
		});
	});

	// ========================================================================
	// processInputRef / handleInputKeyDown / return stability
	// ========================================================================

	describe('processInputRef', () => {
		it('processInputRef tracks processInput function', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.processInputRef.current).toBeDefined();
			expect(typeof result.current.processInputRef.current).toBe('function');
		});
	});

	describe('handleInputKeyDown', () => {
		it('delegates to useInputKeyDown hook', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.handleInputKeyDown).toBe(mockHandleInputKeyDown);
		});
	});

	describe('return stability', () => {
		it('maintains stable handler references across rerenders', () => {
			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));
			const keys = [
				'handleInputKeyDown',
				'handleMainPanelInputFocus',
				'handleMainPanelInputBlur',
				'handleReplayMessage',
				'syncFileTreeToTabCompletion',
			] as const;
			const firstRender = Object.fromEntries(keys.map((k) => [k, result.current[k]]));

			rerender();
			for (const k of keys) {
				expect(result.current[k]).toBe(firstRender[k]);
			}
		});

		it('maintains stable processInputRef across rerenders', () => {
			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));
			const ref1 = result.current.processInputRef;
			rerender();
			expect(result.current.processInputRef).toBe(ref1);
		});
	});

	// ========================================================================
	// Edge cases: input state, staged images, tab & session switching
	// ========================================================================

	describe('input state edge cases', () => {
		it('setInputValue when no active session does not throw', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null } as any);
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			expect(() => {
				act(() => result.current.setInputValue('hello'));
			}).not.toThrow();
		});

		it('inputValue returns terminal draft input when in terminal mode', () => {
			setSingleSession({ inputMode: 'terminal', terminalDraftInput: 'saved terminal cmd' });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.setInputValue('terminal text'));
			expect(inputVal()).toBe('terminal text');
		});
	});

	describe('staged images edge cases', () => {
		it('setStagedImages when no active session returns early (no-op)', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null } as any);
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			expect(() => {
				act(() => result.current.setStagedImages(['new-image.png']));
			}).not.toThrow();
			expect(useSessionStore.getState().sessions).toEqual([]);
		});

		it('stagedImages returns empty when session has no matching active tab', () => {
			setSingleSession({ aiTabs: [], activeTabId: 'nonexistent-tab' });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			expect(result.current.stagedImages).toEqual([]);
		});
	});

	describe('tab switching edge cases', () => {
		it('clears hasUnread when switching to a tab that has hasUnread=true', () => {
			const tabs = [makeAiTab('tab-1'), makeAiTab('tab-2', { hasUnread: true })];
			setSingleSession({ aiTabs: tabs, activeTabId: 'tab-1' });
			const { rerender } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => setSingleSession({ aiTabs: tabs, activeTabId: 'tab-2' }));
			rerender();

			expect(getTab('tab-2')?.hasUnread).toBe(false);
		});

		it('handles switching when target tab has no inputValue property (defaults to empty)', () => {
			const tab2 = { id: 'tab-2', name: 'Tab 2', data: [], stagedImages: [] } as any;
			const tabs = [makeAiTab('tab-1', { inputValue: 'some text' }), tab2];
			setSingleSession({ aiTabs: tabs, activeTabId: 'tab-1' });
			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.setInputValue('tab1 content'));
			act(() => setSingleSession({ aiTabs: tabs, activeTabId: 'tab-2' }));
			rerender();

			expect(inputVal()).toBe('');
		});
	});

	describe('session switching edge cases', () => {
		it.each([
			[
				'saves current terminal input to previous session terminalDraftInput on session switch',
				'',
				'my command',
			],
			[
				'saves empty terminal input on session switch (persists cleared input)',
				'previously saved',
				'',
			],
		])('%s', (_label, initialDraft, nextDraft) => {
			const session1 = createMockSession({
				id: 'session-1',
				inputMode: 'terminal',
				terminalDraftInput: initialDraft,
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

			const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));
			if (initialDraft) expect(inputVal()).toBe(initialDraft);

			act(() => result.current.setInputValue(nextDraft));
			act(() =>
				useSessionStore.setState({
					sessions: [session1, session2],
					activeSessionId: 'session-2',
				} as any)
			);
			rerender();

			const s1 = useSessionStore.getState().sessions.find((s: any) => s.id === 'session-1');
			expect(s1?.terminalDraftInput).toBe(nextDraft);
		});
	});

	// ========================================================================
	// handlePaste edge cases
	// ========================================================================

	describe('handlePaste edge cases', () => {
		it('stages image on active tab when pasting image in AI mode', () => {
			withMockFileReader('data:image/png;base64,mockImageData', () => {
				const { result } = renderHook(() => useInputHandlers(createMockDeps()));
				const pasteEvent = createImagePasteEvent('image-data');

				act(() => result.current.handlePaste(pasteEvent));

				expect(pasteEvent.preventDefault).toHaveBeenCalled();
				expect(getTab()?.stagedImages).toContain('data:image/png;base64,mockImageData');
			});
		});

		it('stages image in group chat store when pasting image during active group chat', () => {
			const mockSetGroupChatStagedImages = vi.fn().mockImplementation((updater: any) => {
				if (typeof updater === 'function') updater([]);
			});
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				setGroupChatStagedImages: mockSetGroupChatStagedImages,
			} as any);

			withMockFileReader('data:image/png;base64,groupChatImage', () => {
				const { result } = renderHook(() => useInputHandlers(createMockDeps()));
				const pasteEvent = createImagePasteEvent('image-data');

				act(() => result.current.handlePaste(pasteEvent));

				expect(pasteEvent.preventDefault).toHaveBeenCalled();
				expect(mockSetGroupChatStagedImages).toHaveBeenCalledWith(expect.any(Function), 'group-1');
			});
		});

		it('does not call preventDefault for a single-word text paste', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const pasteEvent = createMockPasteEvent({
				text: 'no-whitespace',
				target: { selectionStart: 0, selectionEnd: 0, value: '' },
			});

			act(() => result.current.handlePaste(pasteEvent));
			expect(pasteEvent.preventDefault).not.toHaveBeenCalled();
		});
	});

	// ========================================================================
	// handleDrop edge cases
	// ========================================================================

	describe('handleDrop edge cases', () => {
		it('does not stage non-image file drops as images', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const dropEvent = createMockDropEvent({
				files: [
					{ type: 'application/pdf', name: 'doc.pdf', path: '/tmp/doc.pdf' },
					{ type: 'text/plain', name: 'readme.txt', path: '/tmp/readme.txt' },
				],
			});

			act(() => result.current.handleDrop(dropEvent));

			expect(dropEvent.preventDefault).toHaveBeenCalled();
			expect(getTab()?.stagedImages).toEqual([]);
			expect(inputVal()).toBe('@/tmp/doc.pdf @/tmp/readme.txt ');
		});

		describe('SSH Linked Station file drops', () => {
			const dropPdf = () =>
				createMockDropEvent({
					files: [new File(['pdf'], 'report.pdf', { type: 'application/pdf' })],
				});

			beforeEach(() => {
				setSingleSession({
					id: 'session-1',
					inputMode: 'ai',
					aiTabs: [makeAiTab('tab-1'), makeAiTab('tab-2')],
					activeTabId: 'tab-1',
					liftedTo: { peer: 'station', agentId: 'host-agent', at: 1, stationRemoteId: 'ssh-1' },
				});
				vi.mocked(window.maestro.fs.getPathForFile).mockReturnValueOnce('/local/report.pdf');
			});

			it('mentions only the uploaded path in the original tab after switching', async () => {
				let resolveUpload!: (result: { paths: string[]; errors: string[] }) => void;
				vi.mocked(window.maestro.attachments.uploadToStation).mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							resolveUpload = resolve;
						})
				);
				const { result } = renderHook(() => useInputHandlers(createMockDeps()));
				act(() => result.current.handleDrop(dropPdf()));
				expect(window.maestro.attachments.uploadToStation).toHaveBeenCalledWith({
					sessionId: 'session-1',
					tabId: 'tab-1',
					files: ['/local/report.pdf'],
				});
				expect(inputVal()).toBe('');

				act(() => {
					useSessionStore
						.getState()
						.setSessions((sessions) => sessions.map((s) => ({ ...s, activeTabId: 'tab-2' })));
				});
				await act(async () => resolveUpload({ paths: ['/host/report.pdf'], errors: [] }));
				expect(inputVal()).toBe('');
				expect(useSessionStore.getState().sessions[0].aiTabs[0].inputValue).toBe(
					'@/host/report.pdf '
				);
			});

			it('uses the upload path for a reused hosted row and keeps successful refs on partial failure', async () => {
				useSessionStore.getState().setSessions((sessions) =>
					sessions.map((s) => ({
						...s,
						liftedTo: { peer: 'station', agentId: 'host-agent', at: 1, hostRemoteId: 'ssh-1' },
					}))
				);
				vi.mocked(window.maestro.attachments.uploadToStation).mockResolvedValueOnce({
					paths: ['/host/report.pdf'],
					errors: ['other.pdf: upload failed'],
				});
				const { result } = renderHook(() => useInputHandlers(createMockDeps()));
				await act(async () => result.current.handleDrop(dropPdf()));
				expect(inputVal()).toBe('@/host/report.pdf ');
				expect(useNotificationStore.getState().toasts).toEqual(
					expect.arrayContaining([expect.objectContaining({ message: 'other.pdf: upload failed' })])
				);
			});

			it('leaves the draft unchanged after cancellation', async () => {
				const { result } = renderHook(() => useInputHandlers(createMockDeps()));
				await act(async () => result.current.handleDrop(dropPdf()));
				expect(window.maestro.attachments.uploadToStation).toHaveBeenCalledOnce();
				expect(inputVal()).toBe('');
			});
		});

		// Regression: in the web-desktop (browser) build a dropped `File` has no
		// filesystem path, so these used to be skipped with no chip, no mention,
		// and no error - a completely silent failure. See issue #1411.
		describe('path-less (browser) file drops', () => {
			let restoreFileReader: () => void;

			beforeEach(() => {
				restoreFileReader = installMockFileReader('data:application/pdf;base64,cGRmLWJ5dGVz');
			});

			afterEach(() => {
				restoreFileReader();
			});

			const dropPathlessPdf = () =>
				createMockDropEvent({
					files: [new File(['pdf-bytes'], 'doc.pdf', { type: 'application/pdf' })],
				});

			it('uploads the file and @mentions the host copy', async () => {
				const { result } = renderHook(() => useInputHandlers(createMockDeps()));

				await act(async () => {
					result.current.handleDrop(dropPathlessPdf());
				});

				expect(window.maestro.attachments.save).toHaveBeenCalledWith(
					'session-1',
					'cGRmLWJ5dGVz',
					expect.stringMatching(/^doc-[0-9a-z]+\.pdf$/)
				);
				expect(inputVal()).toMatch(/^@\/userData\/attachments\/session-1\/doc-[0-9a-z]+\.pdf $/);
			});

			it('mentions the tab the file was dropped into, not the one switched to', async () => {
				setSingleSession({
					id: 'session-1',
					inputMode: 'ai',
					aiTabs: [makeAiTab('tab-1'), makeAiTab('tab-2')],
					activeTabId: 'tab-1',
				});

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

				const { result, rerender } = renderHook(() => useInputHandlers(createMockDeps()));

				await act(async () => {
					result.current.handleDrop(dropPathlessPdf());
				});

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

				expect(getTab('tab-1').inputValue).toMatch(
					/^@\/userData\/attachments\/session-1\/doc-[0-9a-z]+\.pdf $/
				);
				expect(getTab('tab-2').inputValue).toBe('');
				expect(inputVal()).toBe('');
			});

			it('normalises a Windows host path into the mention', async () => {
				vi.mocked(window.maestro.attachments.save).mockResolvedValueOnce({
					success: true,
					path: 'C:\\Users\\dev\\AppData\\maestro\\attachments\\session-1\\doc-abc123.pdf',
				});

				const { result } = renderHook(() => useInputHandlers(createMockDeps()));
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

				const { result } = renderHook(() => useInputHandlers(createMockDeps()));
				await act(async () => {
					result.current.handleDrop(dropPathlessPdf());
				});

				const toasts = useNotificationStore.getState().toasts;
				expect(toasts).toHaveLength(1);
				expect(toasts[0].message).toBe('disk full');
				expect(toasts[0].color).toBe('red');
				expect(inputVal()).toBe('');
			});
		});

		it('processes all image files when dropping multiple images', () => {
			withMockFileReader(
				(idx) => `data:image/png;base64,image${idx}Data`,
				() => {
					const { result } = renderHook(() => useInputHandlers(createMockDeps()));
					const dropEvent = createMockDropEvent({
						files: [
							{ type: 'image/png', name: 'img1.png' },
							{ type: 'image/jpeg', name: 'img2.jpg' },
						],
					});

					act(() => result.current.handleDrop(dropEvent));

					expect(getTab()?.stagedImages).toHaveLength(2);
					expect(getTab()?.stagedImages).toContain('data:image/png;base64,image1Data');
					expect(getTab()?.stagedImages).toContain('data:image/png;base64,image2Data');
				}
			);
		});

		it.each([
			[
				'inserts @<path> into AI input when dropping an internal Files-panel drag',
				'',
				{ 'application/x-maestro-file-path': 'src/main/index.ts' },
				'@src/main/index.ts ',
			],
			[
				'inserts one @<path> per file when a multi-selection Files-panel drag is dropped',
				'',
				{
					'application/x-maestro-file-paths': JSON.stringify(['src/a.ts', 'src/b.ts', 'src/c.ts']),
					'application/x-maestro-file-path': 'src/a.ts',
				},
				'@src/a.ts @src/b.ts @src/c.ts ',
			],
			[
				'appends @<path> with a separating space when input already has content',
				'look at',
				{ 'application/x-maestro-file-path': 'README.md' },
				'look at @README.md ',
			],
			[
				'still inserts @<path> for non-image extensions dragged from the Files panel',
				'',
				{ 'application/x-maestro-file-path': 'src/util.ts' },
				'@src/util.ts ',
			],
		])('%s', (_label, initialInput, data, expected) => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			if (initialInput) act(() => result.current.setInputValue(initialInput));

			act(() => result.current.handleDrop(createMockDropEvent({ data })));

			expect(inputVal()).toBe(expected);
			expect(window.maestro.fs.readFile).not.toHaveBeenCalled();
		});

		it('ignores internal Files-panel drag when group chat is active', () => {
			useGroupChatStore.setState({
				activeGroupChatId: 'group-1',
				setGroupChatStagedImages: vi.fn(),
			} as any);
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() =>
				result.current.handleDrop(
					createMockDropEvent({ data: { 'application/x-maestro-file-path': 'src/main/index.ts' } })
				)
			);
			expect(inputVal()).toBe('');
		});

		it.each([
			[
				'inserts @<relative-path> when an external file inside the project is dropped in AI mode',
				undefined,
				[{ type: 'text/plain', name: 'README.md', path: '/test/docs/README.md' }],
				'@docs/README.md ',
			],
			[
				'inserts an absolute @<path> when an external file outside the project is dropped',
				undefined,
				[{ type: '', name: 'notes', path: '/Users/somebody/notes' }],
				'@/Users/somebody/notes ',
			],
			[
				'joins multiple external file drops with spaces',
				undefined,
				[
					{ type: 'text/plain', name: 'a.ts', path: '/test/src/a.ts' },
					{ type: '', name: 'docs', path: '/test/docs' },
				],
				'@src/a.ts @docs ',
			],
			[
				'ignores files without a path (browser-only drops have no fs path)',
				undefined,
				[{ type: 'text/plain', name: 'pasted.txt' }],
				'',
			],
			[
				'relativizes a Windows-style backslash path inside a Windows-style project root',
				{ projectRoot: 'C:\\Users\\Alice\\proj', fullPath: 'C:\\Users\\Alice\\proj' },
				[{ type: 'text/plain', name: 'index.ts', path: 'C:\\Users\\Alice\\proj\\src\\index.ts' }],
				'@src/index.ts ',
			],
			[
				'falls back to the absolute (forward-slash) path when Windows casing does not match',
				{ projectRoot: 'C:\\Users\\Alice\\proj', fullPath: 'C:\\Users\\Alice\\proj' },
				[{ type: 'text/plain', name: 'index.ts', path: 'c:\\users\\alice\\proj\\src\\index.ts' }],
				'@c:/users/alice/proj/src/index.ts ',
			],
		])('%s', (_label, sessionOverrides, files, expected) => {
			if (sessionOverrides) setSingleSession(sessionOverrides);
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.handleDrop(createMockDropEvent({ files })));
			expect(inputVal()).toBe(expected);
		});

		it('inserts a Windows drive path as one file mention in AI chat when dropped from outside the project', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() =>
				result.current.handleDrop(
					createMockDropEvent({
						files: [{ type: 'text/plain', name: 'a.md', path: 'C:\\Users\\Alice\\a.md' }],
					})
				)
			);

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

		it.each([
			[
				'updates group chat draftMessage with absolute path even when inside active agent project root',
				undefined,
				'',
				{ type: 'text/plain', name: 'a.ts', path: '/test/src/a.ts' },
				'@/test/src/a.ts ',
				undefined,
			],
			[
				'inserts an absolute path in group chat when dropping a file outside active agent project root',
				undefined,
				'',
				{ type: 'text/plain', name: 'notes.txt', path: '/other/path/notes.txt' },
				'@/other/path/notes.txt ',
				undefined,
			],
			[
				'normalises Windows-style backslash paths to forward slashes as absolute paths in group chat',
				{ projectRoot: 'C:\\Users\\Alice\\proj', fullPath: 'C:\\Users\\Alice\\proj' },
				'',
				{ type: 'text/plain', name: 'index.ts', path: 'C:\\Users\\Alice\\proj\\src\\index.ts' },
				'@C:/Users/Alice/proj/src/index.ts ',
				{
					kind: 'file',
					value: '@C:/Users/Alice/proj/src/index.ts',
					path: 'C:/Users/Alice/proj/src/index.ts',
					extension: 'ts',
				},
			],
			[
				'quotes a Windows drive path with spaces so the room draft is one file mention',
				{ projectRoot: 'C:\\Users\\Alice\\proj', fullPath: 'C:\\Users\\Alice\\proj' },
				'',
				{
					type: 'text/plain',
					name: 'a b.md',
					path: 'C:\\Users\\Alice\\proj\\My Docs\\a b.md',
				},
				'@"C:/Users/Alice/proj/My Docs/a b.md" ',
				{
					kind: 'file',
					value: '@"C:/Users/Alice/proj/My Docs/a b.md"',
					path: 'C:/Users/Alice/proj/My Docs/a b.md',
					extension: 'md',
				},
			],
			[
				'appends to existing group chat draft with a separating space',
				undefined,
				'check',
				{ type: 'text/plain', name: 'README.md', path: '/test/README.md' },
				'check @/test/README.md ',
				undefined,
			],
		])('%s', (_label, sessionOverrides, draftMessage, file, expectedDraft, expectedToken) => {
			if (sessionOverrides) setSingleSession(sessionOverrides);
			const { setGroupChats } = seedGroupChat({ draftMessage });
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));

			act(() => result.current.handleDrop(createMockDropEvent({ files: [file] })));

			expect(setGroupChats).toHaveBeenCalled();
			const updated = useGroupChatStore.getState().groupChats[0];
			expect(updated.draftMessage).toBe(expectedDraft);
			if (expectedToken) {
				expect(tokenizeMentions(updated.draftMessage.trim())).toEqual([expectedToken]);
			}
		});

		it.each([
			[
				'stages an image when an image path is dragged from the Files panel',
				'data:image/png;base64,FAKEPNG',
				['data:image/png;base64,FAKEPNG'],
			],
			[
				'does not stage anything when the IPC returns a non-data-url string for an image path',
				'not a data url',
				[],
			],
		])('%s', async (_label, readFileResult, expectedImages) => {
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce(readFileResult);
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			const dropEvent = createMockDropEvent({
				data: { 'application/x-maestro-file-path': 'assets/logo.png' },
			});

			await act(async () => {
				result.current.handleDrop(dropEvent);
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(window.maestro.fs.readFile).toHaveBeenCalledWith('/test/assets/logo.png', undefined);
			expect(getTab()?.stagedImages ?? []).toEqual(expectedImages);
			expect(inputVal()).toBe('');
		});
	});

	// ========================================================================
	// handleReplayMessage edge cases
	// ========================================================================

	describe('handleReplayMessage edge cases', () => {
		it('does not call setStagedImages when images parameter is undefined', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			act(() => result.current.setStagedImages(['existing.png']));
			act(() => result.current.handleReplayMessage('replay without images'));

			expect(getTab()?.stagedImages).toEqual(['existing.png']);
		});

		it('does not touch the draft text', () => {
			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			act(() => result.current.setInputValue('my draft message'));
			act(() => result.current.handleReplayMessage('replayed message'));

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

			const { result } = renderHook(() => useInputHandlers(createMockDeps()));
			act(() =>
				result.current.syncFileTreeToTabCompletion({
					type: 'directory',
					value: 'src/',
					display: 'src/',
				} as any)
			);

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

			act(() =>
				result.current.syncFileTreeToTabCompletion({
					type: 'file',
					value: 'package.json',
					display: 'package.json',
				} as any)
			);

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
							// The menu groups by where a command comes from.
							source: getAgentDisplayName(toolType),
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
		let reads = 0;
		withMockFileReader(
			() => {
				reads++;
				return `data:image/png;base64,image${reads}`;
			},
			() => {
				const outcomes = AGENT_MODES.map((mode) => {
					reads = 0;
					setSingleSession({ ...agentModeFields(mode), inputMode: 'ai' });
					const { result, unmount } = renderHook(() => useInputHandlers(createMockDeps()));
					const pasteEvent = createImagePasteEvent('x');
					const dropEvent = createMockDropEvent({
						files: [{ type: 'image/jpeg', name: 'shot.jpg' }],
					});
					act(() => result.current.handlePaste(pasteEvent));
					act(() => result.current.handleDrop(dropEvent));
					const tab = getTab();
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
			}
		);
	});
});
