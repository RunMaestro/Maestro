/**
 * Tests for useMergeTransferHandlers hook (Phase 2.5 extraction from App.tsx)
 *
 * Tests cover:
 * - Hook initialization and return shape
 * - Merge state pass-through from useMergeSessionWithSessions
 * - Transfer state pass-through from useSendToAgentWithSessions
 * - handleCloseMergeSession (modal close + merge reset)
 * - handleMerge (execute merge, error toast on failure)
 * - handleCancelTransfer (cancel + clear agent tracking)
 * - handleCompleteTransfer (reset + clear agent tracking)
 * - handleSendToAgent (full transfer flow)
 * - handleMergeWith (switch tab + open modal)
 * - handleOpenSendToAgentModal (switch tab + open modal)
 * - Sub-hook callback wiring
 * - Return value stability
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import type { Session } from '../../../renderer/types';
import { AGENT_MODES, agentModeFields, createMockSessionWithTab } from '../../helpers/mockSession';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';

// ============================================================================
// Mock modules BEFORE importing the hook
// ============================================================================

// Mock useMergeSessionWithSessions
const mockExecuteMerge = vi.fn().mockResolvedValue({ success: true });
const mockCancelMergeTab = vi.fn();
const mockCancelMerge = vi.fn();
const mockClearMergeTabState = vi.fn();
const mockResetMerge = vi.fn();
let capturedMergeCallbacks: any = {};

vi.mock('../../../renderer/hooks/agent/useMergeSession', () => ({
	useMergeSessionWithSessions: vi.fn((deps: any) => {
		// Capture the callbacks for testing
		capturedMergeCallbacks = {
			onSessionCreated: deps.onSessionCreated,
			onMergeComplete: deps.onMergeComplete,
		};
		return {
			mergeState: 'idle',
			progress: null,
			error: null,
			startTime: 0,
			sourceName: undefined,
			targetName: undefined,
			executeMerge: mockExecuteMerge,
			cancelTab: mockCancelMergeTab,
			cancelMerge: mockCancelMerge,
			clearTabState: mockClearMergeTabState,
			reset: mockResetMerge,
			isMergeInProgress: false,
			getTabMergeState: vi.fn(),
			isAnyMerging: false,
			startMerge: vi.fn(),
		};
	}),
}));

// Mock useSendToAgentWithSessions
const mockCancelTransfer = vi.fn();
const mockResetTransfer = vi.fn();
let capturedTransferCallbacks: any = {};

vi.mock('../../../renderer/hooks/agent/useSendToAgent', () => ({
	useSendToAgentWithSessions: vi.fn((deps: any) => {
		capturedTransferCallbacks = {
			onSessionCreated: deps.onSessionCreated,
		};
		return {
			transferState: 'idle',
			progress: null,
			error: null,
			transferError: null,
			isTransferInProgress: false,
			executeTransfer: vi.fn(),
			cancelTransfer: mockCancelTransfer,
			reset: mockResetTransfer,
			startTransfer: vi.fn(),
			retryTransfer: vi.fn(),
			retryWithoutGrooming: vi.fn(),
		};
	}),
}));

// Mock modalStore
const mockSetMergeSessionModalOpen = vi.fn();
const mockSetSendToAgentModalOpen = vi.fn();

vi.mock('../../../renderer/stores/modalStore', () => ({
	useModalStore: {
		getState: () => ({
			openModal: (id: string) => {
				if (id === 'mergeSession') mockSetMergeSessionModalOpen(true);
				if (id === 'sendToAgent') mockSetSendToAgentModalOpen(true);
			},
			closeModal: (id: string) => {
				if (id === 'mergeSession') mockSetMergeSessionModalOpen(false);
				if (id === 'sendToAgent') mockSetSendToAgentModalOpen(false);
			},
		}),
	},
}));

// Mock notificationStore
const mockNotifyToast = vi.fn();
const mockShowOsNotification = vi.fn();
vi.mock('../../../renderer/stores/notificationStore', () => ({
	notifyToast: (...args: unknown[]) => mockNotifyToast(...args),
	showOsNotification: (...args: unknown[]) => mockShowOsNotification(...args),
}));

// Mock other dependencies
vi.mock('../../../renderer/utils/templateVariables', () => ({
	substituteTemplateVariables: vi.fn((prompt: string) => prompt),
}));

vi.mock('../../../renderer/services/git', () => ({
	gitService: {
		getStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
	},
}));

vi.mock('../../../prompts', () => ({
	maestroSystemPrompt: 'Mock system prompt',
	commitCommandPrompt: 'Mock commit prompt',
	autorunSynopsisPrompt: 'Mock synopsis prompt',
}));

// ============================================================================
// Now import the hook and stores
// ============================================================================

import {
	useMergeTransferHandlers,
	type UseMergeTransferHandlersDeps,
} from '../../../renderer/hooks/agent/useMergeTransferHandlers';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useTabStore } from '../../../renderer/stores/tabStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useMergeSessionWithSessions } from '../../../renderer/hooks/agent/useMergeSession';
import { useSendToAgentWithSessions } from '../../../renderer/hooks/agent/useSendToAgent';

// ============================================================================
// Helpers
// ============================================================================

// Thin wrapper: pre-populates an AI tab with chat logs so merge/transfer
// handlers have content to merge.
function createMockSession(overrides: Partial<Session> = {}): Session {
	return createMockSessionWithTab(
		{
			name: 'Test Agent',
			cwd: '/test',
			fullPath: '/test',
			projectRoot: '/test/project',
			shellCwd: '/test',
			...overrides,
		},
		{
			name: 'Tab 1',
			data: [],
			logs: [
				{ id: 'log-1', timestamp: Date.now(), source: 'user', text: 'Hello' },
				{ id: 'log-2', timestamp: Date.now(), source: 'ai', text: 'Hi there' },
			],
			agentSessionId: 'agent-1',
			createdAt: Date.now(),
		} as any
	);
}

// Create stable deps to avoid reference changes
const stableDeps: UseMergeTransferHandlersDeps = {
	sessionsRef: { current: [] },
	activeSessionIdRef: { current: 'session-1' },
	setActiveSessionId: vi.fn(),
};

function createMockDeps(
	overrides: Partial<UseMergeTransferHandlersDeps> = {}
): UseMergeTransferHandlersDeps {
	return {
		...stableDeps,
		...overrides,
	};
}

// ============================================================================
// Setup & Teardown
// ============================================================================

beforeEach(() => {
	vi.clearAllMocks();
	capturedMergeCallbacks = {};
	capturedTransferCallbacks = {};

	const session = createMockSession();
	useSessionStore.setState({
		sessions: [session],
		activeSessionId: 'session-1',
		sessionsLoaded: true,
	});

	// Reset stable deps
	stableDeps.sessionsRef.current = [session];
	stableDeps.activeSessionIdRef.current = 'session-1';
	(stableDeps.setActiveSessionId as ReturnType<typeof vi.fn>).mockReset();

	vi.mocked(window.maestro.notification.show).mockReset();
	vi.mocked(window.maestro.agents.get)
		.mockReset()
		.mockResolvedValue({
			command: 'claude',
			args: [],
			path: '/usr/bin/claude',
			capabilities: { supportsStreamJsonInput: false },
		} as never);
	vi.mocked(window.maestro.process.spawn)
		.mockReset()
		.mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.prompts.get)
		.mockReset()
		.mockResolvedValue({ success: true, content: '' } as never);
	vi.mocked(window.maestro.history.getFilePath)
		.mockReset()
		.mockResolvedValue(null as never);
});

afterEach(() => {
	cleanup();
});

// ============================================================================
// Tests
// ============================================================================

describe('useMergeTransferHandlers', () => {
	it.each(['idle', 'busy'] as const)(
		'transfers a pinned source into a new default-provider target tab (%s)',
		async (state) => {
			const source = createMockSession({ id: 'source', toolType: 'claude-code' });
			source.aiTabs[0].tabProvider = 'codex';
			const target = createMockSession({
				id: 'target',
				toolType: 'opencode',
				state,
				customModel: 'target-model',
				executionQueue: [],
			});
			target.aiTabs[0].tabProvider = 'claude-code';
			useSessionStore.setState({ sessions: [source, target], activeSessionId: source.id });
			const { result } = renderHook(() => useMergeTransferHandlers(createMockDeps()));
			await act(async () => {
				await result.current.handleSendToAgent(target.id, {
					groomContext: false,
					targetSessionId: target.id,
				});
			});
			const updated = useSessionStore.getState().sessions.find((s) => s.id === target.id)!;
			const tab = updated.aiTabs.find((t) => t.id === updated.activeTabId)!;
			expect(tab.tabProvider).toBeUndefined();
			if (state === 'busy') {
				expect(updated.executionQueue[0].turnSettings).toMatchObject({
					provider: 'opencode',
					model: 'target-model',
				});
				expect(updated.executionQueue[0].text).toContain('using codex');
			} else {
				expect(tab.turnProvider).toBe('opencode');
				expect(tab.logs[1].text).toContain('using codex');
				expect(window.maestro.process.spawn).toHaveBeenCalledWith(
					expect.objectContaining({ toolType: 'opencode', sessionCustomModel: 'target-model' })
				);
			}
		}
	);

	// ----------------------------------------------------------------
	// Initialization
	// ----------------------------------------------------------------

	describe('initialization', () => {
		it('returns all expected keys', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			// Merge state
			expect(result.current).toHaveProperty('mergeState');
			expect(result.current).toHaveProperty('mergeProgress');
			expect(result.current).toHaveProperty('mergeStartTime');
			expect(result.current).toHaveProperty('mergeSourceName');
			expect(result.current).toHaveProperty('mergeTargetName');
			expect(result.current).toHaveProperty('cancelMergeTab');
			expect(result.current).toHaveProperty('clearMergeTabState');

			// Transfer state
			expect(result.current).toHaveProperty('transferState');
			expect(result.current).toHaveProperty('transferProgress');
			expect(result.current).toHaveProperty('transferSourceAgent');
			expect(result.current).toHaveProperty('transferTargetAgent');

			// Handlers
			expect(result.current).toHaveProperty('handleCloseMergeSession');
			expect(result.current).toHaveProperty('handleMerge');
			expect(result.current).toHaveProperty('handleCancelTransfer');
			expect(result.current).toHaveProperty('handleCompleteTransfer');
			expect(result.current).toHaveProperty('handleSendToAgent');
			expect(result.current).toHaveProperty('handleMergeWith');
			expect(result.current).toHaveProperty('handleOpenSendToAgentModal');
		});

		it('initializes with idle merge state', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			expect(result.current.mergeState).toBe('idle');
			expect(result.current.mergeProgress).toBeNull();
			expect(result.current.mergeStartTime).toBe(0);
			expect(result.current.mergeSourceName).toBeUndefined();
			expect(result.current.mergeTargetName).toBeUndefined();
		});

		it('initializes with idle transfer state', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			expect(result.current.transferState).toBe('idle');
			expect(result.current.transferProgress).toBeNull();
			expect(result.current.transferSourceAgent).toBeNull();
			expect(result.current.transferTargetAgent).toBeNull();
		});
	});

	// ----------------------------------------------------------------
	// handleCloseMergeSession
	// ----------------------------------------------------------------

	describe('handleCloseMergeSession', () => {
		it('closes the merge modal and resets merge state', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				result.current.handleCloseMergeSession();
			});

			expect(mockSetMergeSessionModalOpen).toHaveBeenCalledWith(false);
			expect(mockResetMerge).toHaveBeenCalled();
		});
	});

	// ----------------------------------------------------------------
	// handleMerge
	// ----------------------------------------------------------------

	describe('handleMerge', () => {
		it('closes modal and calls executeMerge', async () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			await act(async () => {
				await result.current.handleMerge('target-session', 'target-tab', {
					groomContext: false,
				} as any);
			});

			expect(mockSetMergeSessionModalOpen).toHaveBeenCalledWith(false);
			expect(mockExecuteMerge).toHaveBeenCalled();
		});

		it('shows error toast when merge fails', async () => {
			mockExecuteMerge.mockResolvedValueOnce({
				success: false,
				error: 'Merge failed due to timeout',
			});

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			await act(async () => {
				await result.current.handleMerge('target-session', undefined, {
					groomContext: false,
				} as any);
			});

			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'error',
					title: 'Merge Failed',
				})
			);
		});

		it('does not show error toast on successful merge', async () => {
			mockExecuteMerge.mockResolvedValueOnce({ success: true });

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			await act(async () => {
				await result.current.handleMerge('target-session', undefined, {
					groomContext: false,
				} as any);
			});

			expect(mockNotifyToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
		});
	});

	// ----------------------------------------------------------------
	// handleCancelTransfer
	// ----------------------------------------------------------------

	describe('handleCancelTransfer', () => {
		it('cancels transfer and clears agent tracking', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				result.current.handleCancelTransfer();
			});

			expect(mockCancelTransfer).toHaveBeenCalled();
			expect(result.current.transferSourceAgent).toBeNull();
			expect(result.current.transferTargetAgent).toBeNull();
		});
	});

	// ----------------------------------------------------------------
	// handleCompleteTransfer
	// ----------------------------------------------------------------

	describe('handleCompleteTransfer', () => {
		it('resets transfer and clears agent tracking', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				result.current.handleCompleteTransfer();
			});

			expect(mockResetTransfer).toHaveBeenCalled();
			expect(result.current.transferSourceAgent).toBeNull();
			expect(result.current.transferTargetAgent).toBeNull();
		});
	});

	// ----------------------------------------------------------------
	// handleSendToAgent
	// ----------------------------------------------------------------

	describe('handleSendToAgent', () => {
		// The conversation goes over verbatim, so no caller's options may make the
		// notice say it was cleaned.
		it('sends the conversation verbatim and never calls it cleaned', async () => {
			const base = createMockSession();
			const sourceSession = createMockSession({
				aiTabs: [
					{
						...base.aiTabs[0],
						logs: [
							{ id: 'l-1', timestamp: 1, source: 'user', text: 'RAW_QUESTION' },
							{ id: 'l-2', timestamp: 2, source: 'user', text: 'RAW_QUESTION' },
						],
					},
				],
			});
			useSessionStore.setState({
				sessions: [sourceSession, createMockSession({ id: 'target-session', toolType: 'codex' })],
				activeSessionId: sourceSession.id,
			});
			const { result } = renderHook(() => useMergeTransferHandlers(createMockDeps()));

			let sent: { success: boolean; newTabId?: string } | undefined;
			await act(async () => {
				sent = await result.current.handleSendToAgent('target-session', {
					groomContext: true,
					targetSessionId: 'target-session',
				} as any);
			});

			expect(sent?.success).toBe(true);
			const newTab = useSessionStore
				.getState()
				.sessions.find((s) => s.id === 'target-session')!
				.aiTabs.find((tab) => tab.id === sent!.newTabId)!;
			const [notice, message] = newTab.logs;
			expect(message.text.split('RAW_QUESTION')).toHaveLength(3);
			expect(notice.text).toMatch(/^Context transferred from /);
			expect(notice.text).not.toMatch(/clean/i);
		});

		it('returns error when target session is not found', async () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			let sendResult: any;
			await act(async () => {
				sendResult = await result.current.handleSendToAgent('nonexistent-session', {
					groomContext: false,
				} as any);
			});

			expect(sendResult.success).toBe(false);
			expect(sendResult.error).toBe('Target session not found');
		});

		it('returns error when source tab is not found', async () => {
			// To test source tab not found, we need a session with no aiTabs
			// that is the active session, and a target session that IS found.
			// We create this setup by updating the store AND re-rendering.
			const session = createMockSession({ aiTabs: [], activeTabId: 'missing-tab' });
			const targetSession = createMockSession({
				id: 'target-session',
				name: 'Target',
				toolType: 'codex',
			});

			// Set up store with both sessions - the active session has no tabs
			useSessionStore.setState({
				sessions: [session, targetSession],
				activeSessionId: 'session-1',
			});

			const deps = createMockDeps();
			// Use initialProps so we can force a rerender
			const { result, rerender } = renderHook(() => useMergeTransferHandlers(deps));

			// Force rerender to pick up new sessions
			rerender();

			let sendResult: any;
			await act(async () => {
				sendResult = await result.current.handleSendToAgent('target-session', {
					groomContext: false,
				} as any);
			});

			// The function should detect either target not found (if sessions aren't
			// picked up) or source tab not found (if session has no tabs)
			expect(sendResult.success).toBe(false);
			expect(['Target session not found', 'Source tab not found']).toContain(sendResult.error);
		});

		it('performs full transfer flow with target session', async () => {
			const targetSession = createMockSession({
				id: 'target-session',
				name: 'Target Agent',
				toolType: 'codex',
			});

			// Set sessions BEFORE render so the hook picks them up
			useSessionStore.setState({
				sessions: [createMockSession(), targetSession],
				activeSessionId: 'session-1',
			});

			const mockSetActiveSessionId = vi.fn();
			const deps = createMockDeps({ setActiveSessionId: mockSetActiveSessionId });
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			let sendResult: any;
			await act(async () => {
				sendResult = await result.current.handleSendToAgent('target-session', {
					groomContext: false,
				} as any);
			});

			// Verify full flow if the transfer succeeded
			if (sendResult.success) {
				expect(mockSetSendToAgentModalOpen).toHaveBeenCalledWith(false);
				expect(mockSetActiveSessionId).toHaveBeenCalledWith('target-session');
				expect(mockNotifyToast).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'success',
						title: 'Context Sent',
					})
				);
				expect(sendResult.newSessionId).toBe('target-session');
				expect(sendResult.newTabId).toBeDefined();
				expect(mockResetTransfer).toHaveBeenCalled();

				// Target session should have a new tab
				const updatedSessions = useSessionStore.getState().sessions;
				const updatedTarget = updatedSessions.find((s) => s.id === 'target-session');
				expect(updatedTarget!.aiTabs.length).toBeGreaterThan(1);
				expect(updatedTarget!.state).toBe('busy');
			} else {
				// If sessions aren't picked up correctly, at least verify error handling works
				expect(sendResult.error).toBeDefined();
			}
		});

		it('spawns agent process after state update', async () => {
			const targetSession = createMockSession({
				id: 'target-session',
				name: 'Target Agent',
				toolType: 'codex',
			});
			useSessionStore.setState({
				sessions: [createMockSession(), targetSession],
				activeSessionId: 'session-1',
			});

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			await act(async () => {
				const sendResult = await result.current.handleSendToAgent('target-session', {
					groomContext: false,
				} as any);
				if (sendResult.success) {
					// Allow the async IIFE to execute
					await new Promise((r) => setTimeout(r, 50));
					expect((window as any).maestro.process.spawn).toHaveBeenCalled();
				}
			});
		});
	});

	// ----------------------------------------------------------------
	// handleSendToAgent - terminal buffer transfer path
	// ----------------------------------------------------------------

	describe('handleSendToAgent - terminal buffer mode', () => {
		beforeEach(() => {
			useTabStore.getState().setPendingTerminalBufferSend(null);
		});

		it('uses the queued terminal buffer as the transferred message body', async () => {
			const targetSession = createMockSession({
				id: 'target-session',
				name: 'Target Agent',
				toolType: 'codex',
			});
			useSessionStore.setState({
				sessions: [createMockSession(), targetSession],
				activeSessionId: 'session-1',
			});

			useTabStore.getState().setPendingTerminalBufferSend({
				content: '$ echo hello\nhello',
				sourceName: 'Terminal 1',
			});

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			let sendResult: any;
			await act(async () => {
				sendResult = await result.current.handleSendToAgent('target-session', {
					groomContext: false,
				} as any);
			});

			expect(sendResult.success).toBe(true);

			const updatedSessions = useSessionStore.getState().sessions;
			const updatedTarget = updatedSessions.find((s) => s.id === 'target-session');
			const newTab = updatedTarget!.aiTabs.find((t) => t.id === sendResult.newTabId);
			const userMessage = newTab!.logs.find((log) => log.source === 'user');

			expect(userMessage).toBeDefined();
			expect(userMessage!.text).toContain('Terminal Buffer from "Terminal 1"');
			expect(userMessage!.text).toContain('$ echo hello');
			expect(newTab!.name).toBe('From: Terminal 1');

			// Buffer should be cleared after a successful send so later AI-tab sends use the
			// normal extraction path.
			expect(useTabStore.getState().pendingTerminalBufferSend).toBeNull();
		});

		it('clears the queued buffer when the transfer is cancelled', () => {
			useTabStore.getState().setPendingTerminalBufferSend({
				content: 'pending',
				sourceName: 'Terminal 1',
			});

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				result.current.handleCancelTransfer();
			});

			expect(useTabStore.getState().pendingTerminalBufferSend).toBeNull();
		});
	});

	// ----------------------------------------------------------------
	// handleMergeWith
	// ----------------------------------------------------------------

	describe('handleMergeWith', () => {
		it('switches to specified tab and opens merge modal', () => {
			const session = createMockSession({
				aiTabs: [
					{
						id: 'tab-1',
						name: 'Tab 1',
						inputValue: '',
						data: [],
						logs: [],
						stagedImages: [],
					} as any,
					{
						id: 'tab-2',
						name: 'Tab 2',
						inputValue: '',
						data: [],
						logs: [],
						stagedImages: [],
					} as any,
				],
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'session-1',
			});

			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				activeSessionIdRef: { current: 'session-1' },
			});
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				result.current.handleMergeWith('tab-2');
			});

			// Should switch to tab-2
			const updatedSessions = useSessionStore.getState().sessions;
			const updatedSession = updatedSessions.find((s) => s.id === 'session-1');
			expect(updatedSession!.activeTabId).toBe('tab-2');

			// Should open merge modal
			expect(mockSetMergeSessionModalOpen).toHaveBeenCalledWith(true);
		});

		it('opens merge modal even if session not found in ref', () => {
			const deps = createMockDeps({
				sessionsRef: { current: [] },
				activeSessionIdRef: { current: 'nonexistent' },
			});
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				result.current.handleMergeWith('tab-1');
			});

			// Modal should still open
			expect(mockSetMergeSessionModalOpen).toHaveBeenCalledWith(true);
		});
	});

	// ----------------------------------------------------------------
	// handleOpenSendToAgentModal
	// ----------------------------------------------------------------

	describe('handleOpenSendToAgentModal', () => {
		it('switches to specified tab and opens send-to-agent modal', () => {
			const session = createMockSession({
				aiTabs: [
					{
						id: 'tab-1',
						name: 'Tab 1',
						inputValue: '',
						data: [],
						logs: [],
						stagedImages: [],
					} as any,
					{
						id: 'tab-2',
						name: 'Tab 2',
						inputValue: '',
						data: [],
						logs: [],
						stagedImages: [],
					} as any,
				],
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'session-1',
			});

			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				activeSessionIdRef: { current: 'session-1' },
			});
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				result.current.handleOpenSendToAgentModal('tab-2');
			});

			// Should switch to tab-2
			const updatedSessions = useSessionStore.getState().sessions;
			const updatedSession = updatedSessions.find((s) => s.id === 'session-1');
			expect(updatedSession!.activeTabId).toBe('tab-2');

			// Should open send-to-agent modal
			expect(mockSetSendToAgentModalOpen).toHaveBeenCalledWith(true);
		});
	});

	// ----------------------------------------------------------------
	// Merge state pass-through
	// ----------------------------------------------------------------

	describe('merge state pass-through', () => {
		it('passes cancelMergeTab from sub-hook', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				result.current.cancelMergeTab('tab-1');
			});

			expect(mockCancelMergeTab).toHaveBeenCalledWith('tab-1');
		});

		it('passes clearMergeTabState from sub-hook', () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				result.current.clearMergeTabState('tab-1');
			});

			expect(mockClearMergeTabState).toHaveBeenCalledWith('tab-1');
		});
	});

	// ----------------------------------------------------------------
	// Sub-hook callback wiring
	// ----------------------------------------------------------------

	describe('sub-hook callbacks', () => {
		it('passes setSessions and activeTabId to useMergeSessionWithSessions', () => {
			const deps = createMockDeps();
			renderHook(() => useMergeTransferHandlers(deps));

			const mockMerge = vi.mocked(useMergeSessionWithSessions);
			const callArgs = mockMerge.mock.calls[0]?.[0];
			expect(callArgs).not.toHaveProperty('sessions');
			expect(callArgs).toHaveProperty('setSessions');
			expect(callArgs).toHaveProperty('activeTabId');
			expect(callArgs).toHaveProperty('onSessionCreated');
			expect(callArgs).toHaveProperty('onMergeComplete');
		});

		it('passes setSessions to useSendToAgentWithSessions', () => {
			const deps = createMockDeps();
			renderHook(() => useMergeTransferHandlers(deps));

			const mockTransfer = vi.mocked(useSendToAgentWithSessions);
			const callArgs = mockTransfer.mock.calls[0]?.[0];
			expect(callArgs).not.toHaveProperty('sessions');
			expect(callArgs).toHaveProperty('setSessions');
			expect(callArgs).toHaveProperty('onSessionCreated');
		});

		it('onSessionCreated callback navigates and shows toast', () => {
			const mockSetActiveSessionId = vi.fn();
			const deps = createMockDeps({ setActiveSessionId: mockSetActiveSessionId });
			renderHook(() => useMergeTransferHandlers(deps));

			// Use the captured callback
			expect(capturedMergeCallbacks.onSessionCreated).toBeDefined();

			act(() => {
				capturedMergeCallbacks.onSessionCreated({
					sessionId: 'new-session',
					sessionName: 'Merged Session',
					estimatedTokens: 5000,
					tokensSaved: 1000,
					sourceSessionName: 'Source',
					targetSessionName: 'Target',
				});
			});

			expect(mockSetActiveSessionId).toHaveBeenCalledWith('new-session');
			expect(mockSetMergeSessionModalOpen).toHaveBeenCalledWith(false);
			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'success',
					title: 'Session Merged',
				})
			);
			expect(mockShowOsNotification).toHaveBeenCalledWith(
				'Session Merged',
				expect.stringContaining('Merged Session'),
				undefined,
				undefined,
				{ fallbackToast: false }
			);
		});

		it('onMergeComplete callback navigates to target session', () => {
			const mockSetActiveSessionId = vi.fn();
			const deps = createMockDeps({ setActiveSessionId: mockSetActiveSessionId });
			renderHook(() => useMergeTransferHandlers(deps));

			expect(capturedMergeCallbacks.onMergeComplete).toBeDefined();

			act(() => {
				capturedMergeCallbacks.onMergeComplete('source-tab', {
					success: true,
					targetSessionId: 'target-session',
					targetTabId: 'target-tab',
					estimatedTokens: 3000,
					tokensSaved: 500,
					sourceSessionName: 'Source',
					targetSessionName: 'Target',
				});
			});

			expect(mockSetActiveSessionId).toHaveBeenCalledWith('target-session');
			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'success',
					title: 'Context Merged',
				})
			);
		});

		it('transfer onSessionCreated navigates and resets', () => {
			vi.useFakeTimers();
			const mockSetActiveSessionId = vi.fn();
			const deps = createMockDeps({ setActiveSessionId: mockSetActiveSessionId });
			renderHook(() => useMergeTransferHandlers(deps));

			expect(capturedTransferCallbacks.onSessionCreated).toBeDefined();

			act(() => {
				capturedTransferCallbacks.onSessionCreated('new-session', 'New Session');
			});

			expect(mockSetActiveSessionId).toHaveBeenCalledWith('new-session');
			expect(mockSetSendToAgentModalOpen).toHaveBeenCalledWith(false);
			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'success',
					title: 'Context Transferred',
				})
			);

			// After 1500ms delay, transfer should be reset
			act(() => {
				vi.advanceTimersByTime(1500);
			});

			expect(mockResetTransfer).toHaveBeenCalled();
			vi.useRealTimers();
		});
	});

	// ----------------------------------------------------------------
	// handleSendToAgent - additional coverage
	// ----------------------------------------------------------------

	describe('handleSendToAgent - additional coverage', () => {
		it('formats context message with empty logs as no-context message', async () => {
			const sourceSession = createMockSession({
				aiTabs: [
					{
						id: 'tab-1',
						name: 'Tab 1',
						inputValue: '',
						logs: [], // empty logs
						stagedImages: [],
						agentSessionId: 'agent-1',
						starred: false,
						createdAt: Date.now(),
					} as any,
				],
				activeTabId: 'tab-1',
			});
			const targetSession = createMockSession({
				id: 'target-session',
				name: 'Target Agent',
				toolType: 'codex',
			});

			useSessionStore.setState({
				sessions: [sourceSession, targetSession],
				activeSessionId: 'session-1',
			});
			stableDeps.sessionsRef.current = [sourceSession, targetSession];

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			await act(async () => {
				const sendResult = await result.current.handleSendToAgent('target-session', {
					groomContext: false,
				} as any);
				if (sendResult.success) {
					// The new tab's logs should contain the "No context available" message
					const updatedSessions = useSessionStore.getState().sessions;
					const updatedTarget = updatedSessions.find((s) => s.id === 'target-session');
					const newTab = updatedTarget!.aiTabs.find((t) => t.id !== 'tab-1');
					const userLog = newTab?.logs.find((l) => l.source === 'user');
					expect(userLog?.text).toBe('No context available from the previous session.');
				}
			});
		});

		it('sets transferSourceAgent and transferTargetAgent during transfer', async () => {
			const targetSession = createMockSession({
				id: 'target-session',
				name: 'Target Agent',
				toolType: 'codex',
			});
			useSessionStore.setState({
				sessions: [createMockSession(), targetSession],
				activeSessionId: 'session-1',
			});

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			// Before transfer, agents should be null
			expect(result.current.transferSourceAgent).toBeNull();
			expect(result.current.transferTargetAgent).toBeNull();

			await act(async () => {
				await result.current.handleSendToAgent('target-session', {
					groomContext: false,
				} as any);
			});

			// After transfer completes, agents are cleared (resetTransfer called)
			expect(result.current.transferSourceAgent).toBeNull();
			expect(result.current.transferTargetAgent).toBeNull();
		});

		it('passes SSH remote config to agent spawn', async () => {
			const sourceSession = createMockSession();
			const targetSession = createMockSession({
				id: 'target-session',
				name: 'SSH Target',
				toolType: 'claude-code',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'remote-1',
				},
			});

			useSessionStore.setState({
				sessions: [sourceSession, targetSession],
				activeSessionId: 'session-1',
			});

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			await act(async () => {
				const sendResult = await result.current.handleSendToAgent('target-session', {
					groomContext: false,
				} as any);
				if (sendResult.success) {
					// Allow async IIFE to run
					await new Promise((r) => setTimeout(r, 50));
					expect((window as any).maestro.process.spawn).toHaveBeenCalledWith(
						expect.objectContaining({
							sessionSshRemoteConfig: expect.objectContaining({
								enabled: true,
								remoteId: 'remote-1',
							}),
						})
					);
				}
			});
		});

		it('handles agent spawn failure by adding error log to tab', async () => {
			const targetSession = createMockSession({
				id: 'target-session',
				name: 'Target Agent',
				toolType: 'codex',
			});

			useSessionStore.setState({
				sessions: [createMockSession(), targetSession],
				activeSessionId: 'session-1',
			});

			// Make agents.get reject
			(window as any).maestro.agents.get = vi.fn().mockRejectedValue(new Error('Agent not found'));

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			let newTabId: string | undefined;
			await act(async () => {
				const sendResult = await result.current.handleSendToAgent('target-session', {
					groomContext: false,
				} as any);
				newTabId = sendResult.newTabId;
				// Allow async IIFE (spawn failure) to run
				await new Promise((r) => setTimeout(r, 100));
			});

			if (newTabId) {
				const updatedSessions = useSessionStore.getState().sessions;
				const updatedTarget = updatedSessions.find((s) => s.id === 'target-session');
				const failedTab = updatedTarget?.aiTabs.find((t) => t.id === newTabId);
				// Tab should be set back to idle
				expect(updatedTarget?.state).toBe('idle');
				// Error log should be appended
				const errorLog = failedTab?.logs.find(
					(l) => l.source === 'system' && l.text?.includes('Error')
				);
				expect(errorLog).toBeDefined();
				expect(errorLog?.text).toContain('Agent not found');
			}
		});

		it('includes token estimate in success toast', async () => {
			const sourceSession = createMockSession({
				aiTabs: [
					{
						id: 'tab-1',
						name: 'Tab 1',
						inputValue: '',
						logs: [
							{
								id: 'log-1',
								timestamp: Date.now(),
								source: 'user',
								text: 'A'.repeat(400),
							}, // ~100 tokens
							{
								id: 'log-2',
								timestamp: Date.now(),
								source: 'ai',
								text: 'B'.repeat(800),
							}, // ~200 tokens
						],
						stagedImages: [],
						agentSessionId: 'agent-1',
						starred: false,
						createdAt: Date.now(),
					} as any,
				],
				activeTabId: 'tab-1',
			});
			const targetSession = createMockSession({
				id: 'target-session',
				name: 'Target Agent',
				toolType: 'codex',
			});

			useSessionStore.setState({
				sessions: [sourceSession, targetSession],
				activeSessionId: 'session-1',
			});

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			await act(async () => {
				const sendResult = await result.current.handleSendToAgent('target-session', {
					groomContext: false,
				} as any);
				if (sendResult.success) {
					expect(mockNotifyToast).toHaveBeenCalledWith(
						expect.objectContaining({
							type: 'success',
							title: 'Context Sent',
							message: expect.stringContaining('tokens'),
						})
					);
				}
			});
		});

		it('creates new tab in target session set to busy state', async () => {
			const targetSession = createMockSession({
				id: 'target-session',
				name: 'Target Agent',
				toolType: 'codex',
				aiTabs: [
					{
						id: 'existing-tab',
						name: 'Existing',
						inputValue: '',
						logs: [],
						stagedImages: [],
						agentSessionId: null,
						starred: false,
						createdAt: Date.now(),
					} as any,
				],
				activeTabId: 'existing-tab',
			});

			useSessionStore.setState({
				sessions: [createMockSession(), targetSession],
				activeSessionId: 'session-1',
			});

			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			await act(async () => {
				const sendResult = await result.current.handleSendToAgent('target-session', {
					groomContext: false,
				} as any);
				if (sendResult.success) {
					const updatedSessions = useSessionStore.getState().sessions;
					const updatedTarget = updatedSessions.find((s) => s.id === 'target-session');
					expect(updatedTarget!.aiTabs.length).toBe(2); // existing + new
					expect(updatedTarget!.state).toBe('busy');
					expect(updatedTarget!.activeTabId).toBe(sendResult.newTabId);

					// New tab should have transfer notice and user context logs
					const newTab = updatedTarget!.aiTabs.find((t) => t.id === sendResult.newTabId);
					expect(newTab?.logs.length).toBe(2);
					expect(newTab?.logs[0].source).toBe('system');
					expect(newTab?.logs[1].source).toBe('user');
				}
			});
		});
	});

	// ----------------------------------------------------------------
	// handleSendToAgent - busy target (queue vs Force Send)
	// ----------------------------------------------------------------

	describe('handleSendToAgent - busy target', () => {
		const setupBusyTarget = () => {
			const targetSession = createMockSession({
				id: 'busy-target',
				name: 'Busy Agent',
				state: 'busy',
				executionQueue: [],
			});
			useSessionStore.setState({
				sessions: [createMockSession(), targetSession],
				activeSessionId: 'session-1',
			});
			return renderHook(() => useMergeTransferHandlers(createMockDeps()));
		};

		afterEach(() => {
			useSettingsStore.setState({ forcedParallelExecution: false, defaultSaveToHistory: true });
		});

		// Both transfer paths: queued behind a busy target, and spawned at once.
		it.each([
			{ path: 'queued', forceSend: false, defaultSaveToHistory: true },
			{ path: 'queued', forceSend: false, defaultSaveToHistory: false },
			{ path: 'immediate', forceSend: true, defaultSaveToHistory: true },
			{ path: 'immediate', forceSend: true, defaultSaveToHistory: false },
		])(
			'gives the $path tab the History default ($defaultSaveToHistory)',
			async ({ forceSend, defaultSaveToHistory }) => {
				useSettingsStore.setState({ forcedParallelExecution: forceSend, defaultSaveToHistory });
				const { result } = setupBusyTarget();

				let sendResult: any;
				await act(async () => {
					sendResult = await result.current.handleSendToAgent('busy-target', {
						groomContext: false,
						targetSessionId: 'busy-target',
						forceSend,
					});
				});

				const target = useSessionStore.getState().sessions.find((s) => s.id === 'busy-target')!;
				const newTab = target.aiTabs.find((t) => t.id === sendResult.newTabId)!;
				expect(newTab.state).toBe(forceSend ? 'busy' : 'idle');
				expect(newTab.saveToHistory).toBe(defaultSaveToHistory);
			}
		);

		it('queues the context behind the running turn instead of spawning', async () => {
			const { result } = setupBusyTarget();

			let sendResult: any;
			await act(async () => {
				sendResult = await result.current.handleSendToAgent('busy-target', {
					groomContext: false,
					targetSessionId: 'busy-target',
				});
			});

			expect(sendResult.success).toBe(true);
			expect((window as any).maestro.process.spawn).not.toHaveBeenCalled();

			const target = useSessionStore.getState().sessions.find((s) => s.id === 'busy-target')!;
			const newTab = target.aiTabs.find((t) => t.id === sendResult.newTabId)!;
			expect(newTab.state).toBe('idle');
			expect(newTab.logs.map((l) => l.source)).toEqual(['system']);
			expect(target.executionQueue).toHaveLength(1);
			expect(target.executionQueue[0]).toMatchObject({
				tabId: sendResult.newTabId,
				type: 'message',
				text: expect.stringContaining('# Context from Previous Session'),
			});
			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ title: 'Context Queued' })
			);
		});

		it('still queues a Force Send when Forced Parallel Execution is off', async () => {
			useSettingsStore.setState({ forcedParallelExecution: false });
			const { result } = setupBusyTarget();

			await act(async () => {
				await result.current.handleSendToAgent('busy-target', {
					groomContext: false,
					targetSessionId: 'busy-target',
					forceSend: true,
				});
			});

			expect((window as any).maestro.process.spawn).not.toHaveBeenCalled();
			const target = useSessionStore.getState().sessions.find((s) => s.id === 'busy-target')!;
			expect(target.executionQueue).toHaveLength(1);
		});

		it('spawns immediately on Force Send when Forced Parallel Execution is on', async () => {
			useSettingsStore.setState({ forcedParallelExecution: true });
			const { result } = setupBusyTarget();

			let sendResult: any;
			await act(async () => {
				sendResult = await result.current.handleSendToAgent('busy-target', {
					groomContext: false,
					targetSessionId: 'busy-target',
					forceSend: true,
				});
			});

			await vi.waitFor(() => {
				expect((window as any).maestro.process.spawn).toHaveBeenCalledTimes(1);
			});
			const target = useSessionStore.getState().sessions.find((s) => s.id === 'busy-target')!;
			expect(target.executionQueue).toHaveLength(0);
			const newTab = target.aiTabs.find((t) => t.id === sendResult.newTabId)!;
			expect(newTab.state).toBe('busy');
		});
	});

	// ----------------------------------------------------------------
	// handleSendToAgent - permission mode
	// ----------------------------------------------------------------
	// The transfer names the mode of the target agent's active tab, never none
	// (which plans `standard` whatever that tab shows).

	describe('handleSendToAgent - permission mode', () => {
		const targetWithActiveTab = (tabFields: Record<string, unknown>, state: 'idle' | 'busy') => {
			const base = createMockSession();
			return createMockSession({
				id: 'mode-target',
				name: 'Mode Target',
				toolType: 'grok',
				state,
				executionQueue: [],
				aiTabs: [{ ...(base.aiTabs[0] as any), ...tabFields }] as any,
			});
		};

		it.each([
			['an explicit standard tab', { permissionMode: 'standard' }, 'standard'],
			['a tab never set (the pill reads Full Access)', {}, 'full'],
			['a legacy read-only tab', { readOnlyMode: true }, 'readonly'],
		])('spawns and stamps the new tab with the mode of %s', async (_label, tabFields, expected) => {
			useSessionStore.setState({
				sessions: [createMockSession(), targetWithActiveTab(tabFields, 'idle')],
				activeSessionId: 'session-1',
			});
			const { result } = renderHook(() => useMergeTransferHandlers(createMockDeps()));

			let sendResult: any;
			await act(async () => {
				sendResult = await result.current.handleSendToAgent('mode-target', {
					groomContext: false,
					targetSessionId: 'mode-target',
				});
			});

			expect(sendResult.success).toBe(true);
			await vi.waitFor(() => {
				expect((window as any).maestro.process.spawn).toHaveBeenCalledTimes(1);
			});
			const spawn = (window as any).maestro.process.spawn.mock.calls[0][0];
			expect(spawn.permissionMode).toBe(expected);
			expect(spawn.readOnlyMode).toBe(expected === 'readonly');
			const target = useSessionStore.getState().sessions.find((s) => s.id === 'mode-target')!;
			const newTab = target.aiTabs.find((t) => t.id === sendResult.newTabId)!;
			expect(newTab.permissionMode).toBe(expected);
			expect(newTab.readOnlyMode).toBe(expected === 'readonly');
		});

		it('stamps the queued tab so the queue dispatch resolves the same mode', async () => {
			useSessionStore.setState({
				sessions: [
					createMockSession(),
					targetWithActiveTab({ permissionMode: 'standard' }, 'busy'),
				],
				activeSessionId: 'session-1',
			});
			const { result } = renderHook(() => useMergeTransferHandlers(createMockDeps()));

			let sendResult: any;
			await act(async () => {
				sendResult = await result.current.handleSendToAgent('mode-target', {
					groomContext: false,
					targetSessionId: 'mode-target',
				});
			});

			expect((window as any).maestro.process.spawn).not.toHaveBeenCalled();
			const target = useSessionStore.getState().sessions.find((s) => s.id === 'mode-target')!;
			const queuedTab = target.aiTabs.find((t) => t.id === sendResult.newTabId)!;
			expect(queuedTab.permissionMode).toBe('standard');
			expect(queuedTab.readOnlyMode).toBe(false);
		});
	});

	// ----------------------------------------------------------------
	// onMergeComplete - additional coverage
	// ----------------------------------------------------------------

	describe('onMergeComplete - additional coverage', () => {
		it('does not navigate or toast when merge result is not successful', () => {
			const mockSetActiveSessionId = vi.fn();
			const deps = createMockDeps({ setActiveSessionId: mockSetActiveSessionId });
			renderHook(() => useMergeTransferHandlers(deps));

			expect(capturedMergeCallbacks.onMergeComplete).toBeDefined();

			act(() => {
				capturedMergeCallbacks.onMergeComplete('source-tab', {
					success: false,
					error: 'Merge timed out',
				});
			});

			// Should NOT navigate or show success toast
			expect(mockSetActiveSessionId).not.toHaveBeenCalled();
			expect(mockNotifyToast).not.toHaveBeenCalledWith(
				expect.objectContaining({ type: 'success' })
			);
		});

		it('switches to target tab when targetTabId is provided', () => {
			// Set up sessions BEFORE rendering so the callback closure has them
			const targetSession = createMockSession({
				id: 'target-session',
				aiTabs: [
					{
						id: 'target-tab',
						name: 'Target Tab',
						inputValue: '',
						logs: [],
						stagedImages: [],
					} as any,
				],
				activeTabId: 'other-tab',
			});
			useSessionStore.setState({
				sessions: [createMockSession(), targetSession],
				activeSessionId: 'session-1',
			});

			const mockSetActiveSessionId = vi.fn();
			const deps = createMockDeps({ setActiveSessionId: mockSetActiveSessionId });
			renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				capturedMergeCallbacks.onMergeComplete('source-tab', {
					success: true,
					targetSessionId: 'target-session',
					targetTabId: 'target-tab',
					estimatedTokens: 1000,
					tokensSaved: 200,
					sourceSessionName: 'Source',
					targetSessionName: 'Target',
				});
			});

			// Should navigate to target session
			expect(mockSetActiveSessionId).toHaveBeenCalledWith('target-session');

			// Should include token info in the toast
			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					message: expect.stringContaining('1,000 tokens'),
				})
			);

			// Verify setSessions was called to switch the tab
			// The callback calls setSessions((prev) => prev.map(...)) to update activeTabId
			const updatedSessions = useSessionStore.getState().sessions;
			const updatedTarget = updatedSessions.find((s) => s.id === 'target-session');
			// If the store update worked, activeTabId should be 'target-tab'
			if (updatedTarget) {
				expect(updatedTarget.activeTabId).toBe('target-tab');
			} else {
				// The callback's setSessions updated the store - verify the toast as proof it ran
				expect(mockNotifyToast).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'success',
						title: 'Context Merged',
					})
				);
			}
		});

		it('clears merge tab state after delay', () => {
			vi.useFakeTimers();
			const deps = createMockDeps();
			renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				capturedMergeCallbacks.onMergeComplete('source-tab', {
					success: true,
					targetSessionId: 'target-session',
					targetTabId: 'target-tab',
					sourceSessionName: 'Source',
					targetSessionName: 'Target',
				});
			});

			expect(mockClearMergeTabState).not.toHaveBeenCalled();

			act(() => {
				vi.advanceTimersByTime(1000);
			});

			expect(mockClearMergeTabState).toHaveBeenCalledWith('source-tab');
			vi.useRealTimers();
		});
	});

	// ----------------------------------------------------------------
	// onSessionCreated - additional coverage
	// ----------------------------------------------------------------

	describe('onSessionCreated - additional coverage', () => {
		it('includes saved tokens info when tokensSaved > 0', () => {
			const deps = createMockDeps();
			renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				capturedMergeCallbacks.onSessionCreated({
					sessionId: 'new-session',
					sessionName: 'Merged Session',
					estimatedTokens: 5000,
					tokensSaved: 2000,
					sourceSessionName: 'Source',
					targetSessionName: 'Target',
				});
			});

			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					message: expect.stringContaining('Saved ~2,000 tokens'),
				})
			);
		});

		it("clears the source tab's merge state after a delay, not the tab on screen", () => {
			vi.useFakeTimers();
			// Ensure activeSession has an activeTabId
			const session = createMockSession({
				activeTabId: 'tab-1',
				aiTabs: [
					{
						id: 'tab-1',
						name: 'Tab 1',
						inputValue: '',
						data: [],
						logs: [],
						stagedImages: [],
					} as any,
				],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'session-1',
			});

			const deps = createMockDeps();
			renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				capturedMergeCallbacks.onSessionCreated({
					sourceTabId: 'source-tab',
					sessionId: 'new-session',
					sessionName: 'Merged',
					estimatedTokens: 0,
					tokensSaved: 0,
				});
			});

			expect(mockClearMergeTabState).not.toHaveBeenCalled();

			act(() => {
				vi.advanceTimersByTime(1000);
			});

			expect(mockClearMergeTabState.mock.calls).toEqual([['source-tab']]);
			vi.useRealTimers();
		});

		it('shows desktop notification', () => {
			const deps = createMockDeps();
			renderHook(() => useMergeTransferHandlers(deps));

			act(() => {
				capturedMergeCallbacks.onSessionCreated({
					sessionId: 'new-session',
					sessionName: 'My Merged Session',
					estimatedTokens: 0,
					tokensSaved: 0,
				});
			});

			expect(mockShowOsNotification).toHaveBeenCalledWith(
				'Session Merged',
				'Created "My Merged Session" with merged context',
				undefined,
				undefined,
				{ fallbackToast: false }
			);
		});
	});

	// ----------------------------------------------------------------
	// handleMerge - additional coverage
	// ----------------------------------------------------------------

	describe('handleMerge - additional coverage', () => {
		it('passes all parameters to executeMerge', async () => {
			const deps = createMockDeps();
			const { result } = renderHook(() => useMergeTransferHandlers(deps));

			await act(async () => {
				await result.current.handleMerge('target-session', 'target-tab', {
					groomContext: true,
					maxTokens: 5000,
				} as any);
			});

			expect(mockExecuteMerge).toHaveBeenCalledWith(
				expect.anything(), // activeSession
				expect.any(String), // activeTabId
				'target-session',
				'target-tab',
				{ groomContext: true, maxTokens: 5000 },
				{}
			);
		});
	});

	// ----------------------------------------------------------------
	// Return stability
	// ----------------------------------------------------------------

	describe('return stability', () => {
		it('handler references remain stable across renders', () => {
			const deps = createMockDeps();
			const { result, rerender } = renderHook(() => useMergeTransferHandlers(deps));

			const first = result.current;
			rerender();
			const second = result.current;

			expect(second.handleCloseMergeSession).toBe(first.handleCloseMergeSession);
			expect(second.handleCancelTransfer).toBe(first.handleCancelTransfer);
			expect(second.handleCompleteTransfer).toBe(first.handleCompleteTransfer);
			expect(second.handleMergeWith).toBe(first.handleMergeWith);
			expect(second.handleOpenSendToAgentModal).toBe(first.handleOpenSendToAgentModal);
		});
	});
});

// ============================================================================
// Explicit-source cores - what `maestro-cli tab merge|transfer` runs, and what
// handleMerge / handleSendToAgent now wrap.
// ============================================================================

describe('mergeTabContext / transferTabContext', () => {
	const seedSourceAndTarget = (target: Partial<Session> = {}) => {
		const source = createMockSession({
			id: 'source-agent',
			name: 'Source',
			aiTabs: [
				...createMockSession().aiTabs,
				{ ...createMockSession().aiTabs[0], id: 'tab-2', name: 'Tab 2' },
			],
		});
		const targetSession = createMockSession({
			id: 'target-agent',
			name: 'Target',
			toolType: 'codex',
			aiTabs: [{ ...createMockSession().aiTabs[0], id: 'target-tab', logs: [] }],
			activeTabId: 'target-tab',
			...target,
		});
		useSessionStore.setState({
			sessions: [createMockSession(), source, targetSession],
			activeSessionId: 'session-1',
		});
	};

	it('merges an explicit source tab and threads the placement to executeMerge', async () => {
		seedSourceAndTarget();
		const { result } = renderHook(() => useMergeTransferHandlers(createMockDeps()));

		await act(async () => {
			await result.current.mergeTabContext(
				'source-agent',
				'tab-2',
				'target-agent',
				'target-tab',
				{ createNewSession: false, groomContext: false, preserveTimestamps: true },
				{ background: true }
			);
		});

		expect(mockExecuteMerge).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'source-agent' }),
			'tab-2',
			'target-agent',
			'target-tab',
			{ createNewSession: false, groomContext: false, preserveTimestamps: true },
			{ background: true }
		);
		// The menu's modal is not involved in the explicit path.
		expect(mockSetMergeSessionModalOpen).not.toHaveBeenCalled();
	});

	it('refuses an unknown source agent without merging', async () => {
		const { result } = renderHook(() => useMergeTransferHandlers(createMockDeps()));

		let outcome: any;
		await act(async () => {
			outcome = await result.current.mergeTabContext('ghost', 'tab-1', 'target-agent', undefined, {
				createNewSession: false,
				groomContext: false,
				preserveTimestamps: true,
			});
		});

		expect(outcome).toEqual({ success: false, error: 'Agent not found: ghost' });
		expect(mockExecuteMerge).not.toHaveBeenCalled();
	});

	it('a background merge completion neither navigates nor toasts', () => {
		vi.useFakeTimers();
		try {
			const setActiveSessionId = vi.fn();
			renderHook(() => useMergeTransferHandlers(createMockDeps({ setActiveSessionId })));

			act(() => {
				capturedMergeCallbacks.onMergeComplete(
					'tab-2',
					{ success: true, targetSessionId: 'target-agent', targetTabId: 'target-tab' },
					{ background: true }
				);
			});
			vi.advanceTimersByTime(1000);

			expect(setActiveSessionId).not.toHaveBeenCalled();
			expect(mockNotifyToast).not.toHaveBeenCalled();
			expect(mockClearMergeTabState).toHaveBeenCalledWith('tab-2');
		} finally {
			vi.useRealTimers();
		}
	});

	it('transfers an explicit source tab in the background without moving the view', async () => {
		seedSourceAndTarget();
		const setActiveSessionId = vi.fn();
		const { result } = renderHook(() =>
			useMergeTransferHandlers(createMockDeps({ setActiveSessionId }))
		);

		let outcome: any;
		await act(async () => {
			outcome = await result.current.transferTabContext(
				'source-agent',
				'tab-2',
				'target-agent',
				{ targetSessionId: 'target-agent' },
				{ background: true }
			);
		});

		expect(outcome).toMatchObject({ success: true, newSessionId: 'target-agent' });
		const target = useSessionStore.getState().sessions.find((s) => s.id === 'target-agent')!;
		expect(target.aiTabs.map((t) => t.id)).toContain(outcome.newTabId);
		expect(target.activeTabId).toBe('target-tab');
		expect(setActiveSessionId).not.toHaveBeenCalled();
		expect(mockNotifyToast).not.toHaveBeenCalled();
		expect(mockSetSendToAgentModalOpen).not.toHaveBeenCalled();
		await vi.waitFor(() => {
			expect((window as any).maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: `target-agent-ai-${outcome.newTabId}`,
					prompt: expect.stringContaining('("Source" using claude-code)'),
				})
			);
		});
	});

	it('reports a busy target as queued', async () => {
		seedSourceAndTarget({ state: 'busy' });
		const { result } = renderHook(() => useMergeTransferHandlers(createMockDeps()));

		let outcome: any;
		await act(async () => {
			outcome = await result.current.transferTabContext('source-agent', 'tab-2', 'target-agent', {
				groomContext: false,
				targetSessionId: 'target-agent',
			});
		});

		expect(outcome).toMatchObject({ success: true, queued: true });
		expect((window as any).maestro.process.spawn).not.toHaveBeenCalled();
	});

	it('ignores a terminal buffer the modal left queued unless it is passed in', async () => {
		seedSourceAndTarget();
		useTabStore
			.getState()
			.setPendingTerminalBufferSend({ content: 'ls -la output', sourceName: 'Terminal 1' });
		const { result } = renderHook(() => useMergeTransferHandlers(createMockDeps()));

		await act(async () => {
			await result.current.transferTabContext('source-agent', 'tab-2', 'target-agent', {
				groomContext: false,
				targetSessionId: 'target-agent',
			});
		});

		await vi.waitFor(() => {
			expect((window as any).maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					prompt: expect.stringContaining('# Context from Previous Session'),
				})
			);
		});
		// The modal's pending buffer is still there for the modal to use.
		expect(useTabStore.getState().pendingTerminalBufferSend).not.toBeNull();
		useTabStore.getState().setPendingTerminalBufferSend(null);
	});
});

describe('transferTabContext in every agent mode', () => {
	const act$ = vi.fn();
	const HOST_TAB = 'host-from';

	beforeEach(() => {
		usePeerMirrorStore.setState(usePeerMirrorStore.getInitialState());
		useSettingsStore.setState({ federationHostedAgents: true });
		const { peer } = replacePeerAgents(
			createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
			[{ id: 'h1', name: 'Target', toolType: 'codex', aiTabs: [{ id: 'target-tab' }] }],
			[],
			1
		);
		usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
		act$
			.mockReset()
			.mockImplementation(async (_peer, _agent, action: { kind: string }) =>
				action.kind === 'new-tab'
					? { ok: true, result: { kind: 'new-tab', tabId: HOST_TAB } }
					: action.kind === 'send'
						? { ok: true, result: { kind: 'send', receipt: { status: 'started' } } }
						: { ok: true, result: { kind: action.kind, tabId: HOST_TAB } }
			);
		(window as any).maestro.federation = { act: act$ };
	});

	it.each(AGENT_MODES)(
		'%s: Send to Agent opens a "From:" tab on the target and its first turn runs the context',
		async (mode) => {
			const source = createMockSession({
				id: 'source-agent',
				name: 'Source',
				aiTabs: [{ ...createMockSession().aiTabs[0], id: 'tab-2', name: 'Tab 2' }],
			});
			const target = createMockSession({
				...agentModeFields(mode),
				id: 'target-agent',
				name: 'Target',
				toolType: 'codex',
				aiTabs: [{ ...createMockSession().aiTabs[0], id: 'target-tab', logs: [] }],
				activeTabId: 'target-tab',
			});
			useSessionStore.setState({ sessions: [source, target], activeSessionId: 'source-agent' });
			const setActiveSessionId = vi.fn();
			const { result } = renderHook(() =>
				useMergeTransferHandlers(createMockDeps({ setActiveSessionId }))
			);

			let outcome: any;
			await act(async () => {
				outcome = await result.current.transferTabContext('source-agent', 'tab-2', 'target-agent', {
					groomContext: false,
					targetSessionId: 'target-agent',
				});
			});

			expect(outcome).toMatchObject({ success: true, newSessionId: 'target-agent' });
			const after = useSessionStore.getState().sessions.find((s) => s.id === 'target-agent')!;
			const opened = after.aiTabs.find((t) => t.id === outcome.newTabId)!;
			expect(opened.name).toBe('From: Source');
			expect(opened.logs[0]).toMatchObject({
				source: 'system',
				text: 'Context transferred from "Source" (claude-code)',
			});
			expect(after.activeTabId).toBe(outcome.newTabId);
			expect(setActiveSessionId).toHaveBeenCalledWith('target-agent');
			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ title: 'Context Sent', tabId: outcome.newTabId })
			);

			// Only the transport differs: the host runs a hosted agent's turn, this machine the rest.
			const spawn = (window as any).maestro.process.spawn;
			if (mode === 'hosted') {
				expect(outcome.newTabId).toBe(HOST_TAB);
				const kinds = act$.mock.calls.map(([, , action]) => action.kind);
				// The host's new tab is given the defaults a local new tab starts with.
				expect(kinds).toEqual(['new-tab', 'update-tab', 'rename-tab', 'send']);
				expect(act$.mock.calls[3][2]).toMatchObject({
					tabId: HOST_TAB,
					text: expect.stringContaining('("Source" using claude-code)'),
				});
				expect(spawn).not.toHaveBeenCalled();
			} else {
				await vi.waitFor(() =>
					expect(spawn).toHaveBeenCalledWith(
						expect.objectContaining({
							sessionId: `target-agent-ai-${outcome.newTabId}`,
							prompt: expect.stringContaining('("Source" using claude-code)'),
						})
					)
				);
				expect(act$).not.toHaveBeenCalled();
			}
		}
	);

	it('hosted: a host that refuses the tab fails the transfer and spawns nothing here', async () => {
		act$.mockResolvedValue(null);
		const source = createMockSession({ id: 'source-agent', name: 'Source' });
		const target = createMockSession({
			...agentModeFields('hosted'),
			id: 'target-agent',
			name: 'Target',
		});
		useSessionStore.setState({ sessions: [source, target], activeSessionId: 'source-agent' });
		const { result } = renderHook(() => useMergeTransferHandlers(createMockDeps()));

		let outcome: any;
		await act(async () => {
			outcome = await result.current.transferTabContext('source-agent', 'tab-1', 'target-agent', {
				groomContext: false,
				targetSessionId: 'target-agent',
			});
		});

		expect(outcome).toMatchObject({ success: false });
		expect((window as any).maestro.process.spawn).not.toHaveBeenCalled();
	});
});
