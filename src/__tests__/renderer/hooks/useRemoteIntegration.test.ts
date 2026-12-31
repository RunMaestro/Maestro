import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
// Pull in Window.maestro. Test files sit outside tsconfig.json include, so the
// IDE infers a bare DOM Window unless this module's global augmentation loads.
import type {} from '../../../renderer/global';
import { useRemoteIntegration } from '../../../renderer/hooks';
import type { Session, AITab } from '../../../renderer/types';
import { createMockAITab, createMockDesignPick } from '../../helpers/mockTab';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useMovementStore } from '../../../renderer/stores/movementStore';
import { useConcertoCreationActivityStore } from '../../../renderer/stores/concertoCreationActivityStore';
import type { MovementPayload } from '../../../shared/movement-types';
import type { AgentDelegationNotice } from '../../../shared/agentDelegation';
import { CONCERTO_DESIGNER_CHANNEL } from '../../../shared/concerto-html';
import {
	clearConcertoDesignerFramesForTests,
	handleConcertoDesignerMessage,
	registerConcertoDesignerFrame,
} from '../../../renderer/components/Concerto/concertoDesignerBridge';
import { markTabUnreadThroughDesktop } from '../../../renderer/services/desktopTabEdit';
import { planCrossAgentMentions } from '../../../renderer/services/crossAgentMentions';
import { runCrossAgentAsk } from '../../../renderer/services/crossAgentAsk';
import {
	clearDesktopAiTabSelections,
	noteDesktopAiTabSelection,
} from '../../../renderer/utils/desktopTabSelectionSync';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';

// The planner's verdict is the seam under test: a queued CLI prompt must carry
// it as the same flags a composer-queued message does.
vi.mock('../../../renderer/services/crossAgentMentions', () => ({
	planCrossAgentMentions: vi.fn(() => null),
}));

// The CLI's `ask` verb rides the shared consult service; the hook's job is to
// forward the request and answer the response channel with whatever it returns.
vi.mock('../../../renderer/services/crossAgentAsk', () => ({
	runCrossAgentAsk: vi.fn(),
}));

const createMockTab = (overrides: Partial<AITab> = {}): AITab =>
	createMockAITab({
		createdAt: 1700000000000,
		saveToHistory: true,
		...overrides,
	});

// Thin wrapper: pre-populates an AI tab so remote integration handlers
// have a tab to dispatch events to.
const createMockSession = (overrides: Partial<Session> = {}): Session => {
	const baseTab = createMockTab();
	return baseCreateMockSession({
		isGitRepo: true,
		aiTabs: [baseTab],
		activeTabId: baseTab.id,
		...overrides,
	});
};

describe('useRemoteIntegration', () => {
	const originalMaestro = { ...window.maestro };

	let onRemoteCommandHandler:
		| Parameters<typeof window.maestro.process.onRemoteCommand>[0]
		| undefined;
	let onRemoteSwitchModeHandler: ((sessionId: string, mode: 'ai' | 'terminal') => void) | undefined;
	let onRemoteInterruptHandler: ((sessionId: string) => void) | undefined;
	let onRemoteSelectSessionHandler: ((sessionId: string, tabId?: string) => void) | undefined;
	let onRemoteSelectTabHandler:
		| ((
				sessionId: string,
				tabId: string,
				aiTabs?: Array<{
					id: string;
					agentSessionId: string | null;
					name: string | null;
					starred: boolean;
					inputValue: string;
					usageStats?: AITab['usageStats'];
					createdAt: number;
					state: 'idle' | 'busy';
					thinkingStartTime?: number | null;
					hasUnread?: boolean;
				}>
		  ) => void)
		| undefined;
	let onRemoteNewTabHandler:
		| ((sessionId: string, responseChannel: string, background?: boolean) => void)
		| undefined;
	let onRemoteCloseTabHandler: ((sessionId: string, tabId: string) => void) | undefined;
	let onRemoteRenameTabHandler:
		| ((
				sessionId: string,
				tabId: string,
				newName: string,
				responseChannel: string
		  ) => void | Promise<void>)
		| undefined;
	let onRemoteStarTabHandler:
		| ((
				sessionId: string,
				tabId: string,
				starred: boolean,
				responseChannel: string
		  ) => void | Promise<void>)
		| undefined;
	let onRemoteReorderTabHandler:
		| ((sessionId: string, tabId: string, toIndex: number, responseChannel: string) => void)
		| undefined;
	let onRemoteReopenClosedTabHandler:
		| ((sessionId: string, background: boolean, responseChannel: string) => void)
		| undefined;
	let onRemoteSnoozeCommandHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	let onRemoteDraftCommandHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	let onRemoteAutoRunSteeringCommandHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	let onRemoteDiffReviewCommandHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	let onRemoteDesignPickCommandHandler:
		| ((request: Record<string, unknown>) => Record<string, unknown>)
		| undefined;
	let onRemoteToggleBookmarkHandler: ((sessionId: string) => void) | undefined;
	let onRequestMovementDesignerInspectionHandler:
		| ((id: string, expectedRevision: number, responseChannel: string) => void)
		| undefined;
	let onRemoteAgentDelegationHandler: ((notice: AgentDelegationNotice) => void) | undefined;
	let onRemoteCrossAgentAskHandler:
		| ((
				request: {
					targetSessionId: string;
					question: string;
					fromSessionId?: string;
					withContext?: boolean;
				},
				responseChannel: string
		  ) => void)
		| undefined;
	let onRemoteNewAITabWithPromptHandler:
		| ((
				sessionId: string,
				prompt: string,
				responseChannel: string,
				background?: boolean,
				fromSessionId?: string
		  ) => void)
		| undefined;
	let onRemoteEnqueueCommandHandler:
		| ((
				sessionId: string,
				command: string,
				responseChannel: string,
				inputMode?: 'ai' | 'terminal',
				tabId?: string,
				images?: string[],
				background?: boolean
		  ) => void)
		| undefined;
	let onRemoteReadTabHistoryHandler:
		| Parameters<typeof window.maestro.process.onRemoteReadTabHistory>[0]
		| undefined;
	let onRemoteListQueueHandler:
		| ((sessionId: string | undefined, responseChannel: string) => void)
		| undefined;
	let onRemoteRemoveQueueItemHandler:
		| ((sessionId: string, itemId: string, responseChannel: string) => void)
		| undefined;
	let onRemoteSetSettingHandler:
		| ((key: string, value: unknown, responseChannel: string) => void | Promise<void>)
		| undefined;
	let onRemoteCreateGistHandler:
		| ((
				sessionId: string,
				description: string,
				isPublic: boolean,
				agentSessionId: string | undefined,
				responseChannel: string
		  ) => void)
		| undefined;
	let onRemoteNotifyToastHandler:
		| Parameters<typeof window.maestro.process.onRemoteNotifyToast>[0]
		| undefined;
	let onRemoteMovementHandler:
		| ((params: MovementPayload, responseChannel?: string) => void)
		| undefined;

	const mockProcess = {
		...window.maestro.process,
		interrupt: vi.fn().mockResolvedValue(true),
		onRemoteCommand: vi.fn().mockImplementation((handler) => {
			onRemoteCommandHandler = handler;
			return () => {};
		}),
		onRemoteSwitchMode: vi.fn().mockImplementation((handler) => {
			onRemoteSwitchModeHandler = handler;
			return () => {};
		}),
		onRemoteInterrupt: vi.fn().mockImplementation((handler) => {
			onRemoteInterruptHandler = handler;
			return () => {};
		}),
		onRemoteSelectSession: vi.fn().mockImplementation((handler) => {
			onRemoteSelectSessionHandler = handler;
			return () => {};
		}),
		onRemoteSelectTab: vi.fn().mockImplementation((handler) => {
			onRemoteSelectTabHandler = handler;
			return () => {};
		}),
		onRemoteNewTab: vi.fn().mockImplementation((handler) => {
			onRemoteNewTabHandler = handler;
			return () => {};
		}),
		onRemoteCloseTab: vi.fn().mockImplementation((handler) => {
			onRemoteCloseTabHandler = handler;
			return () => {};
		}),
		onRemoteRenameTab: vi.fn().mockImplementation((handler) => {
			onRemoteRenameTabHandler = handler;
			return () => {};
		}),
		sendRemoteRenameTabResponse: vi.fn(),
		onRemoteStarTab: vi.fn().mockImplementation((handler) => {
			onRemoteStarTabHandler = handler;
			return () => {};
		}),
		sendRemoteStarTabResponse: vi.fn(),
		onRemoteReorderTab: vi.fn().mockImplementation((handler) => {
			onRemoteReorderTabHandler = handler;
			return () => {};
		}),
		sendRemoteReorderTabResponse: vi.fn(),
		onRemoteReopenClosedTab: vi.fn().mockImplementation((handler) => {
			onRemoteReopenClosedTabHandler = handler;
			return () => {};
		}),
		sendRemoteReopenClosedTabResponse: vi.fn(),
		onRemoteSnoozeCommand: vi.fn().mockImplementation((handler) => {
			onRemoteSnoozeCommandHandler = handler;
			return () => {};
		}),
		sendRemoteSnoozeCommandResponse: vi.fn(),
		onRemoteDraftCommand: vi.fn().mockImplementation((handler) => {
			onRemoteDraftCommandHandler = handler;
			return () => {};
		}),
		sendRemoteDraftCommandResponse: vi.fn(),
		onRemoteAccountCommand: vi.fn().mockImplementation(() => () => {}),
		sendRemoteAccountCommandResponse: vi.fn(),
		onRemoteChatShellCommand: vi.fn().mockImplementation(() => () => {}),
		sendRemoteChatShellCommandResponse: vi.fn(),
		onRemoteAutoRunSteeringCommand: vi.fn().mockImplementation((handler) => {
			onRemoteAutoRunSteeringCommandHandler = handler;
			return () => {};
		}),
		sendRemoteAutoRunSteeringCommandResponse: vi.fn(),
		onRemoteDiffReviewCommand: vi.fn().mockImplementation((handler) => {
			onRemoteDiffReviewCommandHandler = handler;
			return () => {};
		}),
		sendRemoteDiffReviewCommandResponse: vi.fn(),
		onRemoteDesignPickCommand: vi.fn().mockImplementation((handler) => {
			onRemoteDesignPickCommandHandler = handler;
			return () => {};
		}),
		onRemoteToggleBookmark: vi.fn().mockImplementation((handler) => {
			onRemoteToggleBookmarkHandler = handler;
			return () => {};
		}),
		onRemoteNewAITabWithPrompt: vi.fn().mockImplementation((handler) => {
			onRemoteNewAITabWithPromptHandler = handler;
			return () => {};
		}),
		sendRemoteNewAITabWithPromptResponse: vi.fn(),
		onRemoteCrossAgentAsk: vi.fn().mockImplementation((handler) => {
			onRemoteCrossAgentAskHandler = handler;
			return () => {};
		}),
		sendRemoteCrossAgentAskResponse: vi.fn(),
		onRemoteAgentDelegation: vi.fn().mockImplementation((handler) => {
			onRemoteAgentDelegationHandler = handler;
			return () => {};
		}),
		onRemoteEnqueueCommand: vi.fn().mockImplementation((handler) => {
			onRemoteEnqueueCommandHandler = handler;
			return () => {};
		}),
		sendRemoteEnqueueCommandResponse: vi.fn(),
		onRemoteReadTabHistory: vi.fn().mockImplementation((handler) => {
			onRemoteReadTabHistoryHandler = handler;
			return () => {};
		}),
		onRemoteListQueue: vi.fn().mockImplementation((handler) => {
			onRemoteListQueueHandler = handler;
			return () => {};
		}),
		sendRemoteListQueueResponse: vi.fn(),
		onRemoteRemoveQueueItem: vi.fn().mockImplementation((handler) => {
			onRemoteRemoveQueueItemHandler = handler;
			return () => {};
		}),
		sendRemoteRemoveQueueItemResponse: vi.fn(),
		onRemoteOpenFileTab: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		onRemoteRefreshFileTree: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		onRemoteOpenBrowserTab: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteOpenBrowserTabResponse: vi.fn(),
		onRemoteCloseBrowserTab: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteCloseBrowserTabResponse: vi.fn(),
		onRemoteOpenTerminalTab: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteOpenTerminalTabResponse: vi.fn(),
		onRemoteWriteTerminalTab: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteWriteTerminalTabResponse: vi.fn(),
		onRemoteListTerminalTabs: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteListTerminalTabsResponse: vi.fn(),
		onRemoteRefreshAutoRunDocs: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		onRemoteConfigureAutoRun: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		onRemoteLaunchGoalRun: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteLaunchGoalRunResponse: vi.fn(),
		onRemoteSetAutoRunFolder: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteNewTabResponse: vi.fn(),
		sendRemoteConfigureAutoRunResponse: vi.fn(),
		sendRemoteSetAutoRunFolderResponse: vi.fn(),
		onRemoteGetAutoRunDocs: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		onRemoteGetAutoRunDocContent: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		onRemoteSaveAutoRunDoc: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteSaveAutoRunDocResponse: vi.fn(),
		sendRemoteGetAutoRunDocsResponse: vi.fn(),
		sendRemoteGetAutoRunDocContentResponse: vi.fn(),
		onRemoteStopAutoRun: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		onRemoteSetSetting: vi.fn().mockImplementation((handler) => {
			onRemoteSetSettingHandler = handler;
			return () => {};
		}),
		// Added with `maestro-cli open`: the hook subscribes to this on mount, so
		// leaving it out makes every test in this file throw before it asserts.
		onRemoteOpenModal: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteOpenModalResponse: vi.fn(),
		// Same story for `maestro-cli open-graph`.
		onRemoteOpenDocumentGraph: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteSetSettingResponse: vi.fn(),
		onRemoteCreateSession: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteCreateSessionResponse: vi.fn(),
		onRemoteCreateWorktreeSession: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteCreateWorktreeSessionResponse: vi.fn(),
		onRemoteDeleteSession: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		onRemoteRenameSession: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteRenameSessionResponse: vi.fn(),
		onRemoteUpdateSessionCwd: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteUpdateSessionCwdResponse: vi.fn(),
		onRemoteUpdateSessionSsh: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteUpdateSessionSshResponse: vi.fn(),
		onRemoteUpdateSessionConfig: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteUpdateSessionConfigResponse: vi.fn(),
		onRemoteCreateGroup: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteCreateGroupResponse: vi.fn(),
		onRemoteRenameGroup: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteRenameGroupResponse: vi.fn(),
		onRemoteUpdateGroup: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteUpdateGroupResponse: vi.fn(),
		onRemoteDeleteGroup: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		onRemoteMoveSessionToGroup: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteMoveSessionToGroupResponse: vi.fn(),
		onRemoteGetGitStatus: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteGetGitStatusResponse: vi.fn(),
		onRemoteGetGitDiff: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteGetGitDiffResponse: vi.fn(),
		onRemoteCreateGist: vi.fn().mockImplementation((handler) => {
			onRemoteCreateGistHandler = handler;
			return () => {};
		}),
		sendRemoteCreateGistResponse: vi.fn(),
		// Group chat bridge (mounted through useRemoteGroupChat)
		onRemoteGetGroupChats: vi.fn().mockReturnValue(() => {}),
		sendRemoteGetGroupChatsResponse: vi.fn(),
		onRemoteStartGroupChat: vi.fn().mockReturnValue(() => {}),
		sendRemoteStartGroupChatResponse: vi.fn(),
		onRemoteGetGroupChatState: vi.fn().mockReturnValue(() => {}),
		sendRemoteGetGroupChatStateResponse: vi.fn(),
		onRemoteStopGroupChat: vi.fn().mockReturnValue(() => {}),
		sendRemoteStopGroupChatResponse: vi.fn(),
		onRemoteArchiveGroupChat: vi.fn().mockReturnValue(() => {}),
		sendRemoteArchiveGroupChatResponse: vi.fn(),
		onRemoteSetGroupChatUnread: vi.fn().mockReturnValue(() => {}),
		sendRemoteSetGroupChatUnreadResponse: vi.fn(),
		onRemoteSendGroupChatMessage: vi.fn().mockReturnValue(() => {}),
		sendRemoteSendGroupChatMessageResponse: vi.fn(),
		onRemoteTriggerCueSubscription: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		sendRemoteTriggerCueSubscriptionResponse: vi.fn(),
		// Auto Run parity additions - playbook CRUD + task reset + error recovery.
		// Each hook subscribes but the tests here don't drive these handlers;
		// a no-op unsubscribe keeps useRemoteIntegration setup from throwing.
		onRemoteResetAutoRunDocTasks: vi.fn().mockImplementation(() => () => {}),
		sendRemoteResetAutoRunDocTasksResponse: vi.fn(),
		onRemoteResumeAutoRunError: vi.fn().mockImplementation(() => () => {}),
		sendRemoteResumeAutoRunErrorResponse: vi.fn(),
		onRemoteSkipAutoRunDocument: vi.fn().mockImplementation(() => () => {}),
		sendRemoteSkipAutoRunDocumentResponse: vi.fn(),
		onRemoteAbortAutoRunError: vi.fn().mockImplementation(() => () => {}),
		sendRemoteAbortAutoRunErrorResponse: vi.fn(),
		onRemoteListPlaybooks: vi.fn().mockImplementation(() => () => {}),
		sendRemoteListPlaybooksResponse: vi.fn(),
		onRemoteCreatePlaybook: vi.fn().mockImplementation(() => () => {}),
		sendRemoteCreatePlaybookResponse: vi.fn(),
		onRemoteUpdatePlaybook: vi.fn().mockImplementation(() => () => {}),
		sendRemoteUpdatePlaybookResponse: vi.fn(),
		onRemoteDeletePlaybook: vi.fn().mockImplementation(() => () => {}),
		sendRemoteDeletePlaybookResponse: vi.fn(),
		onRemoteNotifyToast: vi.fn().mockImplementation((handler) => {
			onRemoteNotifyToastHandler = handler;
			return () => {};
		}),
		onRemoteNotifyCenterFlash: vi.fn().mockImplementation(() => {
			return () => {};
		}),
		onRemoteMovement: vi.fn().mockImplementation((handler) => {
			onRemoteMovementHandler = handler;
			return () => {};
		}),
		sendMovementAppliedResponse: vi.fn(),
		onRequestMovementDesignerInspection: vi.fn().mockImplementation((handler) => {
			onRequestMovementDesignerInspectionHandler = handler;
			return () => {};
		}),
		sendMovementDesignerInspectionResponse: vi.fn(),
	};

	const mockLive = {
		...window.maestro.live,
		broadcastActiveSession: vi.fn(),
	};

	const mockWeb = {
		...window.maestro.web,
		broadcastTabsChange: vi.fn(),
		broadcastSessionState: vi.fn(),
	};

	const mockClaude = {
		...window.maestro.claude,
		updateSessionName: vi.fn().mockResolvedValue(undefined),
		updateSessionStarred: vi.fn().mockResolvedValue(undefined),
	};

	const mockAgentSessions = {
		...window.maestro.agentSessions,
		read: vi.fn(),
		updateSessionName: vi.fn().mockResolvedValue(true),
		setSessionName: vi.fn().mockResolvedValue(undefined),
	};

	const mockHistory = {
		...window.maestro.history,
		updateSessionName: vi.fn().mockResolvedValue(1),
	};

	const mockGit = {
		...window.maestro.git,
		createGist: vi
			.fn()
			.mockResolvedValue({ success: true, gistUrl: 'https://gist.github.com/abc' }),
	};

	const mockCue = {
		...window.maestro.cue,
		triggerSubscription: vi.fn().mockResolvedValue(true),
	};

	beforeEach(() => {
		vi.clearAllMocks();
		onRemoteCommandHandler = undefined;
		onRemoteSwitchModeHandler = undefined;
		onRemoteInterruptHandler = undefined;
		onRemoteSelectSessionHandler = undefined;
		onRemoteSelectTabHandler = undefined;
		onRemoteNewTabHandler = undefined;
		onRemoteCloseTabHandler = undefined;
		onRemoteRenameTabHandler = undefined;
		onRemoteStarTabHandler = undefined;
		onRemoteReorderTabHandler = undefined;
		onRemoteToggleBookmarkHandler = undefined;
		onRemoteNewAITabWithPromptHandler = undefined;
		onRemoteCrossAgentAskHandler = undefined;
		onRemoteAgentDelegationHandler = undefined;
		onRemoteEnqueueCommandHandler = undefined;
		onRemoteReadTabHistoryHandler = undefined;
		onRemoteListQueueHandler = undefined;
		onRemoteRemoveQueueItemHandler = undefined;
		onRemoteNotifyToastHandler = undefined;
		onRemoteMovementHandler = undefined;
		onRequestMovementDesignerInspectionHandler = undefined;
		onRemoteCreateGistHandler = undefined;
		onRemoteSetSettingHandler = undefined;

		// Reset zustand stores so cross-test state doesn't leak.
		useSessionStore.setState({ sessions: [] });
		useNotificationStore.setState({ toasts: [] });
		useMovementStore.setState({ items: [], dismissedItems: [] });
		useConcertoCreationActivityStore.setState({ tracks: [] });
		clearConcertoDesignerFramesForTests();
		clearDesktopAiTabSelections();
		mockClaude.updateSessionName.mockResolvedValue(undefined);
		mockClaude.updateSessionStarred.mockResolvedValue(undefined);
		mockAgentSessions.setSessionName.mockResolvedValue(undefined);
		mockHistory.updateSessionName.mockResolvedValue(true);

		window.maestro = {
			...originalMaestro,
			process: mockProcess as typeof window.maestro.process,
			live: mockLive as typeof window.maestro.live,
			web: mockWeb as typeof window.maestro.web,
			claude: mockClaude as typeof window.maestro.claude,
			agentSessions: mockAgentSessions as typeof window.maestro.agentSessions,
			history: mockHistory as typeof window.maestro.history,
			cue: mockCue as typeof window.maestro.cue,
			git: mockGit as typeof window.maestro.git,
		};
	});

	afterEach(() => {
		clearConcertoDesignerFramesForTests();
		window.maestro = originalMaestro;
	});

	const createDeps = (
		overrides: {
			sessions?: Session[];
			activeSessionId?: string;
			isLiveMode?: boolean;
		} = {}
	) => {
		const sessions = overrides.sessions ?? [createMockSession()];
		const activeSessionId = overrides.activeSessionId ?? sessions[0]?.id ?? '';
		// The hook now mutates state through updateSessionWith/updateAiTab, which
		// operate directly on useSessionStore - so sessionsRef must mirror
		// App.tsx's live getter over the store rather than a frozen snapshot, or
		// a store mutation from the hook would be invisible to later lookups.
		useSessionStore.setState({ sessions, activeSessionId });
		const sessionsRef: { current: Session[] } = {
			get current() {
				return useSessionStore.getState().sessions;
			},
		};
		const activeSessionIdRef = { current: activeSessionId };
		const setActiveSessionId = vi.fn();

		return {
			activeSessionId,
			isLiveMode: overrides.isLiveMode ?? false,
			sessionsRef,
			activeSessionIdRef,
			setActiveSessionId,
			defaultSaveToHistory: true,
			defaultShowThinking: 'off' as const,
		};
	};

	describe('active session broadcast', () => {
		it('broadcasts active session when live mode is enabled', () => {
			const deps = createDeps({ isLiveMode: true, activeSessionId: 'session-1' });

			renderHook(() => useRemoteIntegration(deps));

			expect(mockLive.broadcastActiveSession).toHaveBeenCalledWith('session-1');
		});

		it('does not broadcast when live mode is disabled', () => {
			const deps = createDeps({ isLiveMode: false, activeSessionId: 'session-1' });

			renderHook(() => useRemoteIntegration(deps));

			expect(mockLive.broadcastActiveSession).not.toHaveBeenCalled();
		});
	});

	describe('remote command handling', () => {
		it('dispatches maestro:remoteCommand event when command is received', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCommandHandler?.('session-1', 'test command', 'ai');
			});

			expect(deps.setActiveSessionId).toHaveBeenCalledWith('session-1');
			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: {
						sessionId: 'session-1',
						command: 'test command',
						inputMode: 'ai',
						tabId: undefined,
						force: undefined,
						images: undefined,
					},
				})
			);

			dispatchEventSpy.mockRestore();
		});

		it('forwards force=true so `dispatch --force` survives the IPC boundary into the renderer', () => {
			const session = createMockSession({ id: 'session-1', state: 'busy' });
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCommandHandler?.('session-1', 'concurrent', 'ai', undefined, true);
			});

			// busy guard is bypassed when force=true
			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({ force: true }),
				})
			);

			dispatchEventSpy.mockRestore();
		});

		it('does NOT switch the active session when background=true (background dispatch)', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				// (sessionId, command, inputMode, tabId, force, images, background)
				onRemoteCommandHandler?.(
					'session-1',
					'quietly',
					'ai',
					undefined,
					undefined,
					undefined,
					true
				);
			});

			// Focus side effect suppressed, but the command still runs.
			expect(deps.setActiveSessionId).not.toHaveBeenCalled();
			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({ sessionId: 'session-1', command: 'quietly' }),
				})
			);

			dispatchEventSpy.mockRestore();
		});

		it('still selects the agent for anything that is not a literal true', () => {
			// The regression this guards: reading the absent field as an opt-in
			// would stop the web and mobile clients focusing, and they never send it.
			const session = createMockSession({ id: 'session-1', state: 'idle' });

			for (const value of [undefined, false, 'yes', 1, null] as unknown[]) {
				const deps = createDeps({ sessions: [session] });
				const { unmount } = renderHook(() => useRemoteIntegration(deps));

				act(() => {
					onRemoteCommandHandler?.(
						'session-1',
						'loud work',
						'ai',
						undefined,
						undefined,
						undefined,
						value as boolean | undefined
					);
				});

				expect(deps.setActiveSessionId, String(value)).toHaveBeenCalledWith('session-1');
				unmount();
			}
		});

		it('ignores command when session not found', () => {
			const deps = createDeps({ sessions: [] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCommandHandler?.('nonexistent', 'test command', 'ai');
			});

			expect(deps.setActiveSessionId).not.toHaveBeenCalled();
			expect(dispatchEventSpy).not.toHaveBeenCalled();

			dispatchEventSpy.mockRestore();
		});

		it('forwards a command at a busy agent - the busy guard is per tab, downstream', () => {
			// handleRemoteCommand resolves the target tab and refuses only a tab that
			// is itself mid-turn. Refusing here on the agent-level state would block
			// an idle tab just because a sibling tab is working.
			const session = createMockSession({ id: 'session-1', state: 'busy' });
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCommandHandler?.('session-1', 'test command', 'ai', 'tab-1');
			});

			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({ sessionId: 'session-1', tabId: 'tab-1' }),
				})
			);

			dispatchEventSpy.mockRestore();
		});

		// The receipt is what `maestro-cli dispatch` reports as success, so a
		// command this listener drops must say so rather than time out into a
		// generic failure - and the accept ack belongs downstream, not here.
		it('rejects the delivery receipt when the session is unknown', () => {
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCommandHandler?.(
					'nonexistent',
					'test command',
					'ai',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					'receipt-1'
				);
			});

			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
				'receipt-1',
				false,
				'session-not-found'
			);
		});

		it('forwards the receipt channel to handleRemoteCommand without acking it here', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCommandHandler?.(
					'session-1',
					'test command',
					'ai',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					'receipt-3'
				);
			});

			const event = dispatchEventSpy.mock.calls
				.map(([e]) => e as CustomEvent)
				.find((e) => e.type === 'maestro:remoteCommand');
			expect(event?.detail).toEqual(
				expect.objectContaining({ sessionId: 'session-1', receiptChannel: 'receipt-3' })
			);
			expect(window.maestro.process.sendRemoteCommandReceipt).not.toHaveBeenCalled();

			dispatchEventSpy.mockRestore();
		});

		it('syncs input mode when web provides different mode', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle', inputMode: 'ai' });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCommandHandler?.('session-1', 'ls -la', 'terminal');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.inputMode).toBe('terminal');
		});

		it('clears activeFileTabId when remote command syncs to terminal mode', () => {
			const session = createMockSession({
				id: 'session-1',
				state: 'idle',
				inputMode: 'ai',
				activeFileTabId: 'file-tab-1',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCommandHandler?.('session-1', 'ls -la', 'terminal');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.inputMode).toBe('terminal');
			expect(updated?.activeFileTabId).toBeNull();
		});
	});

	describe('remote mode switching', () => {
		it('updates session mode when switch mode received', () => {
			const session = createMockSession({ id: 'session-1', inputMode: 'ai' });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSwitchModeHandler?.('session-1', 'terminal');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.inputMode).toBe('terminal');
		});

		it('ignores switch mode when session not found', () => {
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));

			const before = useSessionStore.getState().sessions;
			act(() => {
				onRemoteSwitchModeHandler?.('nonexistent', 'terminal');
			});

			expect(useSessionStore.getState().sessions).toBe(before);
		});

		it('ignores switch mode when session already in mode', () => {
			const session = createMockSession({ id: 'session-1', inputMode: 'ai' });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			const before = useSessionStore.getState().sessions;
			act(() => {
				onRemoteSwitchModeHandler?.('session-1', 'ai');
			});

			expect(useSessionStore.getState().sessions).toBe(before);
		});

		it('clears activeFileTabId when switching to terminal mode', () => {
			const session = createMockSession({
				id: 'session-1',
				inputMode: 'ai',
				activeFileTabId: 'file-tab-1',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSwitchModeHandler?.('session-1', 'terminal');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.inputMode).toBe('terminal');
			expect(updated?.activeFileTabId).toBeNull();
		});

		it('preserves activeFileTabId when switching to ai mode', () => {
			const session = createMockSession({
				id: 'session-1',
				inputMode: 'terminal',
				activeFileTabId: 'file-tab-1',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSwitchModeHandler?.('session-1', 'ai');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.inputMode).toBe('ai');
			expect(updated?.activeFileTabId).toBe('file-tab-1');
		});
	});

	describe('remote interrupt handling', () => {
		it('sends interrupt and sets session to idle', async () => {
			const session = createMockSession({ id: 'session-1', state: 'busy', inputMode: 'ai' });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteInterruptHandler?.('session-1');
			});

			expect(mockProcess.interrupt).toHaveBeenCalledWith('session-1-ai');
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.state).toBe('idle');
		});

		it('ignores interrupt when session not found', async () => {
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteInterruptHandler?.('nonexistent');
			});

			expect(mockProcess.interrupt).not.toHaveBeenCalled();
		});

		it('interrupts terminal process when session is in terminal mode', async () => {
			const session = createMockSession({ id: 'session-1', state: 'busy', inputMode: 'terminal' });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteInterruptHandler?.('session-1');
			});

			expect(mockProcess.interrupt).toHaveBeenCalledWith('session-1-terminal');
		});
	});

	describe('remote tab reorder', () => {
		it('moves the chip in the strip order, past tabs of other kinds', () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: ['a', 'b', 'c'].map((id) => createMockTab({ id })),
				activeTabId: 'a',
				filePreviewTabs: [{ id: 'f' }] as unknown as Session['filePreviewTabs'],
				unifiedTabOrder: [
					{ type: 'ai', id: 'c' },
					{ type: 'file', id: 'f' },
					{ type: 'ai', id: 'a' },
					{ type: 'ai', id: 'b' },
				],
			});
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			act(() => {
				onRemoteReorderTabHandler?.('session-1', 'c', 99, 'move-1');
				onRemoteReorderTabHandler?.('session-1', 'gone', 0, 'move-2');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.unifiedTabOrder.map((ref) => ref.id)).toEqual(['f', 'a', 'b', 'c']);
			expect(mockProcess.sendRemoteReorderTabResponse).toHaveBeenCalledWith('move-1', {
				success: true,
				fromIndex: 0,
				toIndex: 2,
			});
			expect(mockProcess.sendRemoteReorderTabResponse).toHaveBeenCalledWith('move-2', {
				success: false,
				error: 'Tab not found: gone',
			});
		});
	});

	describe('remote session selection', () => {
		it('switches to selected session', () => {
			const session = createMockSession({ id: 'session-1' });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectSessionHandler?.('session-1');
			});

			expect(deps.setActiveSessionId).toHaveBeenCalledWith('session-1');
		});

		it('leaves the group chat and opens the collapsed group that hides the agent', () => {
			const session = createMockSession({ id: 'session-1', groupId: 'g1' });
			const deps = createDeps({ sessions: [session] });
			useSessionStore.setState({
				groups: [{ id: 'g1', name: 'Work', emoji: '', collapsed: true }],
			});
			useGroupChatStore.getState().setActiveGroupChatId('chat-1');

			renderHook(() => useRemoteIntegration(deps));
			act(() => {
				onRemoteSelectSessionHandler?.('session-1');
			});

			expect(useGroupChatStore.getState().activeGroupChatId).toBeNull();
			expect(useSessionStore.getState().groups[0].collapsed).toBe(false);
		});

		it('switches to session and tab when tabId provided', () => {
			const tab = createMockTab({ id: 'tab-2' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockTab(), tab],
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectSessionHandler?.('session-1', 'tab-2');
			});

			expect(deps.setActiveSessionId).toHaveBeenCalledWith('session-1');
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.activeTabId).toBe('tab-2');
		});

		it('ignores session selection when session not found', () => {
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectSessionHandler?.('nonexistent');
			});

			expect(deps.setActiveSessionId).not.toHaveBeenCalled();
		});
	});

	describe('remote tab selection', () => {
		it('switches to tab within session', () => {
			const tab = createMockTab({ id: 'tab-2' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockTab(), tab],
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.('session-1', 'tab-2');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.activeTabId).toBe('tab-2');
		});

		it('switches session first if not active', () => {
			const tab = createMockTab({ id: 'tab-2' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockTab(), tab],
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.('session-1', 'tab-2');
			});

			expect(deps.setActiveSessionId).toHaveBeenCalledWith('session-1');
		});

		it('reconciles a background tab snapshot without switching sessions', () => {
			const tab = createMockTab({ id: 'tab-1', hasUnread: false });
			const session = createMockSession({ id: 'session-1', aiTabs: [tab], activeTabId: tab.id });
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-2' });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.('session-1', 'tab-1', [tab]);
				onRemoteSelectTabHandler?.('session-1', 'tab-1', [
					{
						...tab,
						hasUnread: true,
					},
				]);
			});

			expect(deps.setActiveSessionId).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].aiTabs[0].hasUnread).toBe(true);
		});

		it('reconciles the complete desktop tab inventory without discarding local transcripts', () => {
			const existingLogs: AITab['logs'] = [
				{ id: 'kept-1', timestamp: 1, source: 'stdout', text: 'kept transcript' },
			];
			const existing = createMockTab({
				id: 'tab-1',
				logs: existingLogs,
				inputValue: 'newer browser draft',
			});
			const stale = createMockTab({ id: 'stale-tab' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [existing, stale],
				activeTabId: existing.id,
				unifiedTabOrder: [
					{ type: 'ai', id: existing.id },
					{ type: 'ai', id: stale.id },
				],
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.('session-1', 'tab-2', [
					{
						id: 'tab-1',
						agentSessionId: 'provider-1',
						name: 'Renamed on desktop',
						starred: true,
						inputValue: 'desktop draft',
						createdAt: existing.createdAt,
						state: 'idle',
					},
					{
						id: 'tab-2',
						agentSessionId: null,
						name: 'New desktop tab',
						starred: false,
						inputValue: '',
						createdAt: 1700000001000,
						state: 'idle',
					},
				]);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.aiTabs.map((tab) => tab.id)).toEqual(['tab-1', 'tab-2']);
			expect(updated?.aiTabs[0]).toMatchObject({
				name: 'Renamed on desktop',
				starred: true,
				inputValue: 'newer browser draft',
				logs: existingLogs,
			});
			expect(updated?.aiTabs[1]).toMatchObject({
				id: 'tab-2',
				logs: [],
				stagedImages: [],
				saveToHistory: true,
				showThinking: 'off',
			});
			expect(updated?.activeTabId).toBe('tab-1');
			expect(updated?.unifiedTabOrder).toEqual([
				{ type: 'ai', id: 'tab-1' },
				{ type: 'ai', id: 'tab-2' },
			]);
		});

		it('keeps the browser on its own tab when the desktop changes selection in the viewed session', () => {
			const tab1 = createMockTab({ id: 'tab-1' });
			const tab2 = createMockTab({ id: 'tab-2' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab1, tab2],
				activeTabId: tab1.id,
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.('session-1', 'tab-2', [tab1, tab2]);
			});

			expect(deps.setActiveSessionId).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].activeTabId).toBe('tab-1');
		});

		it('moves to the neighbor of a closed tab, not to the desktop selection or the first tab', () => {
			const tabs = ['tab-1', 'tab-2', 'tab-3', 'tab-4'].map((id) => createMockTab({ id }));
			const session = createMockSession({
				id: 'session-1',
				aiTabs: tabs,
				activeTabId: 'tab-3',
				unifiedTabOrder: tabs.map((tab) => ({ type: 'ai' as const, id: tab.id })),
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-1' });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.(
					'session-1',
					'tab-4',
					tabs.filter((tab) => tab.id !== 'tab-3')
				);
			});

			expect(useSessionStore.getState().sessions[0].activeTabId).toBe('tab-2');
		});

		it('repairs a removed active tab with a visible tab instead of a hidden consult', () => {
			const hiddenTab = createMockTab({ id: 'hidden-tab', hidden: true });
			const removedTab = createMockTab({ id: 'removed-tab' });
			const visibleTab = createMockTab({ id: 'visible-tab' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [hiddenTab, removedTab],
				activeTabId: removedTab.id,
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.('session-1', hiddenTab.id, [hiddenTab, visibleTab]);
			});

			expect(useSessionStore.getState().sessions[0].activeTabId).toBe('visible-tab');
		});

		it('keeps the terminal in front when the remembered AI tab was closed', () => {
			const tabs = ['tab-1', 'tab-2'].map((id) => createMockTab({ id }));
			const session = createMockSession({
				id: 'session-1',
				aiTabs: tabs,
				activeTabId: 'tab-2',
				terminalTabs: [{ id: 'term-1' }] as any,
				activeTerminalTabId: 'term-1',
				inputMode: 'terminal',
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-1' });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.('session-1', 'tab-1', [tabs[0]]);
			});

			expect(useSessionStore.getState().sessions[0]).toMatchObject({
				activeTabId: 'tab-1',
				activeTerminalTabId: 'term-1',
				inputMode: 'terminal',
			});
		});

		it('keeps what the browser user changed when a frame repeats the old values', () => {
			const tabs = ['tab-1', 'tab-2'].map((id) =>
				createMockTab({ id, name: `Name ${id}`, hasUnread: id === 'tab-2' })
			);
			const session = createMockSession({
				id: 'session-1',
				aiTabs: tabs,
				activeTabId: 'tab-1',
				unifiedTabOrder: tabs.map((tab) => ({ type: 'ai' as const, id: tab.id })),
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-1' });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.('session-1', 'tab-1', tabs);
			});
			// The browser user reads, renames and stars tab-2.
			act(() => {
				useSessionStore.setState((state) => ({
					sessions: state.sessions.map((s) => ({
						...s,
						aiTabs: s.aiTabs.map((tab) =>
							tab.id === 'tab-2'
								? { ...tab, name: 'Renamed here', starred: true, hasUnread: false }
								: tab
						),
					})),
				}));
			});
			// Another tab starts a turn on the desktop, which sends every tab again.
			act(() => {
				onRemoteSelectTabHandler?.('session-1', 'tab-1', [{ ...tabs[0], state: 'busy' }, tabs[1]]);
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.aiTabs.map((tab) => tab.id)).toEqual(['tab-1', 'tab-2']);
			expect(updated.aiTabs[0].state).toBe('busy');
			expect(updated.aiTabs[1]).toMatchObject({
				name: 'Renamed here',
				starred: true,
				hasUnread: false,
			});
		});

		it('keeps an unread mark on the front tab when an older frame follows the answer', async () => {
			const tabs = [createMockTab({ id: 'tab-1', hasUnread: false })];
			const session = createMockSession({ id: 'session-1', aiTabs: tabs, activeTabId: 'tab-1' });
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-1' });
			(window.maestro as any).web = {
				...window.maestro.web,
				requestMarkTabUnread: vi.fn().mockResolvedValue({ success: true }),
			};
			renderHook(() => useRemoteIntegration(deps));
			const frame = (hasUnread: boolean) =>
				act(() => {
					onRemoteSelectTabHandler?.('session-1', 'tab-1', [{ ...tabs[0], hasUnread }]);
				});
			const isUnread = () => useSessionStore.getState().sessions[0].aiTabs[0].hasUnread;

			frame(false);
			await act(async () => {
				await markTabUnreadThroughDesktop('session-1', 'tab-1', true);
			});
			frame(false);
			expect(isUnread()).toBe(true);
			frame(true);
			expect(isUnread()).toBe(true);

			// Read on the desktop after that: the dot goes away here too.
			frame(false);
			expect(isUnread()).toBe(false);
		});
	});

	describe('remote new tab', () => {
		it('commits the new tab before responding with its ID', () => {
			const session = createMockSession({ id: 'session-1' });
			const originalTabCount = session.aiTabs.length;
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewTabHandler?.('session-1', 'response-channel-1');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			const createdTab = updated?.aiTabs.at(-1);
			expect(updated?.aiTabs).toHaveLength(originalTabCount + 1);
			expect(createdTab).toBeDefined();
			expect(mockProcess.sendRemoteNewTabResponse).toHaveBeenCalledWith('response-channel-1', {
				tabId: createdTab?.id,
			});
		});
	});

	describe('remote cross-agent ask', () => {
		it('forwards the consult and answers the response channel with the result', async () => {
			const deps = createDeps({ sessions: [createMockSession({ id: 'session-1' })] });
			vi.mocked(runCrossAgentAsk).mockResolvedValue({
				success: true,
				answer: 'Signed cookie, no session table.',
				targetAgentName: 'PedTome',
				targetTabId: 'consult-1',
			});

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				onRemoteCrossAgentAskHandler?.(
					{
						targetSessionId: 'session-1',
						question: 'How does the gate work?',
						fromSessionId: 'caller',
					},
					'ask-chan'
				);
			});

			expect(runCrossAgentAsk).toHaveBeenCalledWith({
				targetSessionId: 'session-1',
				question: 'How does the gate work?',
				fromSessionId: 'caller',
			});
			expect(mockProcess.sendRemoteCrossAgentAskResponse).toHaveBeenCalledWith('ask-chan', {
				success: true,
				answer: 'Signed cookie, no session table.',
				targetAgentName: 'PedTome',
				targetTabId: 'consult-1',
			});
		});

		it('answers the channel on a thrown consult so the caller is never left hanging', async () => {
			const deps = createDeps({ sessions: [createMockSession({ id: 'session-1' })] });
			vi.mocked(runCrossAgentAsk).mockRejectedValue(new Error('store exploded'));

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				onRemoteCrossAgentAskHandler?.(
					{ targetSessionId: 'session-1', question: 'q' },
					'ask-chan-2'
				);
			});

			expect(mockProcess.sendRemoteCrossAgentAskResponse).toHaveBeenCalledWith('ask-chan-2', {
				success: false,
				error: 'store exploded',
			});
		});
	});

	describe('remote agent delegation', () => {
		it('marks a CLI dispatch in the delegating tab, never the target', () => {
			const callerTab = createMockTab({ id: 'caller-tab', logs: [] });
			const caller = createMockSession({
				id: 'maestro',
				aiTabs: [callerTab],
				activeTabId: 'caller-tab',
			});
			const target = createMockSession({ id: 'proxmox', name: '🖥 Proxmox' });
			const deps = createDeps({ sessions: [caller, target] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteAgentDelegationHandler?.({
					kind: 'dispatch',
					fromSessionId: 'maestro',
					fromTabId: 'caller-tab',
					targetSessionId: 'proxmox',
					prompt: 'Take care of the advisory bug',
				});
			});

			const sessions = useSessionStore.getState().sessions;
			const callerLogs = sessions.find((s) => s.id === 'maestro')!.aiTabs[0].logs;
			expect(callerLogs).toHaveLength(1);
			expect(callerLogs[0].delegation).toMatchObject({
				kind: 'dispatch',
				toSessionId: 'proxmox',
				toAgentName: '🖥 Proxmox',
			});
			expect(sessions.find((s) => s.id === 'proxmox')!.aiTabs[0].logs).toHaveLength(0);
		});
	});

	describe('remote new AI tab with prompt', () => {
		it('creates tab, dispatches remoteCommand, and acks true with the new tab id on idle session', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const originalTabCount = session.aiTabs.length;
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('session-1', 'Hello', 'chan-1');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.aiTabs).toHaveLength(originalTabCount + 1);
			expect(deps.setActiveSessionId).toHaveBeenCalledWith('session-1');
			// The dispatched event carries the freshly-created tabId so
			// useRemoteHandlers writes into the new tab even if the user
			// switches active tabs while the event is in flight.
			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({
						sessionId: 'session-1',
						command: 'Hello',
						inputMode: 'ai',
						tabId: expect.any(String),
					}),
				})
			);
			// The renderer surfaces the new tab id through the IPC ack so
			// `maestro-cli dispatch --new-tab` can return an addressable id.
			expect(mockProcess.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith('chan-1', {
				success: true,
				tabId: expect.any(String),
			});

			dispatchEventSpy.mockRestore();
		});

		it('acks the failure reason and skips dispatch when session is missing', () => {
			const deps = createDeps({ sessions: [] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			const before = useSessionStore.getState().sessions;
			act(() => {
				onRemoteNewAITabWithPromptHandler?.('nonexistent', 'Hello', 'chan-missing');
			});

			expect(useSessionStore.getState().sessions).toBe(before);
			expect(dispatchEventSpy).not.toHaveBeenCalled();
			// The reason travels with the ack - the CLI used to have only a
			// missing tab id to go on and reported every refusal as a protocol
			// fault (NEW_TAB_NO_ID).
			expect(mockProcess.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith(
				'chan-missing',
				{ success: false, error: expect.stringContaining('nonexistent') }
			);

			dispatchEventSpy.mockRestore();
		});

		it('creates the tab and RUNS the prompt now when another tab is busy (#1602)', () => {
			// A fresh tab is never mid-turn, so a busy agent is neither a refusal
			// (#1602) nor a reason to queue: the turn starts in the new tab beside
			// the one already running, the same as a new desktop tab.
			const tab = createMockTab({ id: 'tab-1', state: 'busy' });
			const session = createMockSession({ id: 'session-1', state: 'busy', aiTabs: [tab] });
			const originalTabCount = session.aiTabs.length;
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('session-1', 'Hello', 'chan-busy', true);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.aiTabs).toHaveLength(originalTabCount + 1);
			const newTabId = updated?.aiTabs[updated.aiTabs.length - 1]?.id;
			expect(updated?.executionQueue ?? []).toHaveLength(0);
			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({ command: 'Hello', tabId: newTabId }),
				})
			);
			expect(mockProcess.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith('chan-busy', {
				success: true,
				tabId: newTabId,
			});

			dispatchEventSpy.mockRestore();
		});

		it('creates the tab in the background without focusing when background=true (background new-tab dispatch)', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const originalActiveTabId = session.activeTabId;
			const originalTabCount = session.aiTabs.length;
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('session-1', 'Hello', 'chan-bg', true);
			});

			// Tab was created and the prompt still dispatched...
			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({
						sessionId: 'session-1',
						command: 'Hello',
						tabId: expect.any(String),
					}),
				})
			);
			// ...but the agent is NOT brought to the foreground.
			expect(deps.setActiveSessionId).not.toHaveBeenCalled();

			// The new tab is appended but NOT made active: the previously-active
			// tab is preserved so the user's visible view never changes.
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.aiTabs).toHaveLength(originalTabCount + 1);
			expect(updated?.activeTabId).toBe(originalActiveTabId);

			dispatchEventSpy.mockRestore();
		});
	});

	describe('naming a tab another agent dispatched', () => {
		const generateTabName = vi.fn<(config: unknown) => Promise<string | null>>();
		const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

		beforeEach(() => {
			generateTabName.mockReset();
			generateTabName.mockResolvedValue('Checkout Bug Fix');
			useSettingsStore.setState({ automaticTabNamingEnabled: true });
			window.maestro = {
				...window.maestro,
				tabNaming: { generateTabName },
			} as typeof window.maestro;
			renderHook(() =>
				useRemoteIntegration(
					createDeps({
						sessions: [
							createMockSession({ id: 'target', name: 'Maestro' }),
							createMockSession({ id: 'source', name: 'Pedsidian' }),
						],
					})
				)
			);
		});

		const dispatchNewTab = (prompt: string, fromSessionId?: string) =>
			act(() => {
				onRemoteNewAITabWithPromptHandler?.('target', prompt, 'chan', true, fromSessionId);
			});
		const newTab = () =>
			useSessionStore
				.getState()
				.sessions.find((s) => s.id === 'target')!
				.aiTabs.at(-1)!;

		it('names it after the sender and the subject, then swaps in the generated title', async () => {
			dispatchNewTab('fix the checkout bug', 'source');
			expect(newTab().name).toBe('↩ Pedsidian fix the checkout bug');
			// Visible work, not a consult: it must keep its chip in the tab strip.
			expect(newTab().consultOrigin).toBeUndefined();
			expect(newTab().hidden).toBeFalsy();

			await flush();
			expect(newTab().name).toBe('↩ Pedsidian Checkout Bug Fix');
			expect(generateTabName).toHaveBeenCalledTimes(1);
		});

		it('keeps the derived subject when automatic naming is off', async () => {
			useSettingsStore.setState({ automaticTabNamingEnabled: false });
			dispatchNewTab('fix the checkout bug', 'source');
			await flush();

			expect(generateTabName).not.toHaveBeenCalled();
			expect(newTab().name).toBe('↩ Pedsidian fix the checkout bug');
		});

		it.each([
			['no sender', undefined],
			['a sender that is not a known agent', 'gone'],
			['the agent itself', 'target'],
		])('leaves the tab for ordinary naming with %s', async (_case, fromSessionId) => {
			dispatchNewTab('fix the checkout bug', fromSessionId);
			await flush();

			expect(newTab().name).toBeNull();
			expect(generateTabName).not.toHaveBeenCalled();
		});

		it('does not rename the tab when a later dispatch lands in it', async () => {
			dispatchNewTab('fix the checkout bug', 'source');
			await flush();
			const { id } = newTab();
			act(() => {
				onRemoteCommandHandler?.('target', 'now write the release notes', 'ai', id);
			});
			await flush();

			expect(newTab().name).toBe('↩ Pedsidian Checkout Bug Fix');
			expect(generateTabName).toHaveBeenCalledTimes(1);
		});

		it('never replaces a name the user typed while the namer ran', async () => {
			dispatchNewTab('fix the checkout bug', 'source');
			act(() => updateAiTab('target', newTab().id, (tab) => ({ ...tab, name: 'Mine' })));
			await flush();

			expect(newTab().name).toBe('Mine');
		});
	});

	describe('remote enqueue command (dispatch --queue)', () => {
		it('enqueues a message on a busy tab and acks the queue position', () => {
			const tab = createMockTab({ id: 'tab-1', name: 'PR review', state: 'busy' });
			const session = createMockSession({
				id: 'session-1',
				state: 'busy',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				executionQueue: [],
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteEnqueueCommandHandler?.('session-1', 'Second task', 'chan-q', 'ai', 'tab-1');
			});

			// Busy target: no immediate dispatch, the prompt is appended to the queue.
			expect(dispatchEventSpy).not.toHaveBeenCalled();
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.executionQueue).toHaveLength(1);
			expect(updated?.executionQueue[0]).toMatchObject({
				type: 'message',
				text: 'Second task',
				tabId: 'tab-1',
				tabName: 'PR review',
			});

			// Ack carries queued=true + a 1-based position + the item id.
			expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
				'chan-q',
				expect.objectContaining({
					success: true,
					tabId: 'tab-1',
					queued: true,
					queuePosition: 1,
					itemId: expect.any(String),
				})
			);

			dispatchEventSpy.mockRestore();
		});

		it('stamps cross-agent mention intent on the queued item so the dequeue consults', () => {
			// Without the flags the mention is inert: processQueuedItem only fires a
			// consult for items marked crossAgentMention, and a CLI-queued item
			// used to be built without it.
			const tab = createMockTab({ id: 'tab-1', state: 'busy' });
			const session = createMockSession({
				id: 'session-1',
				state: 'busy',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				executionQueue: [],
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });
			vi.mocked(planCrossAgentMentions).mockReturnValueOnce({
				targetSessionIds: ['reviewer-1'],
				suppressLocal: true,
			} as any);

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteEnqueueCommandHandler?.(
					'session-1',
					'@Reviewer check this',
					'chan-m',
					'ai',
					'tab-1'
				);
			});

			expect(planCrossAgentMentions).toHaveBeenCalledWith('@Reviewer check this', 'session-1');
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.executionQueue[0]).toMatchObject({
				text: '@Reviewer check this',
				crossAgentMention: true,
				crossAgentOnly: true,
			});
		});

		it('appends after existing items so ordering stays FIFO and position advances', () => {
			const tab = createMockTab({ id: 'tab-1' });
			const existing = {
				id: 'existing-1',
				timestamp: 1,
				tabId: 'tab-1',
				type: 'message' as const,
				text: 'first',
			};
			const session = createMockSession({
				id: 'session-1',
				state: 'busy',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				executionQueue: [existing],
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteEnqueueCommandHandler?.('session-1', 'second', 'chan-q2', 'ai', 'tab-1');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.executionQueue.map((i: { text?: string }) => i.text)).toEqual([
				'first',
				'second',
			]);
			expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
				'chan-q2',
				expect.objectContaining({ queued: true, queuePosition: 2, queueLength: 2 })
			);
		});

		it('dispatches immediately (queued=false) into an idle tab while another tab is busy', () => {
			// Another tab of the agent working is not a line for this tab: its turn
			// runs beside that one, the same as a desktop tab.
			const busyTab = createMockTab({ id: 'tab-busy', state: 'busy' });
			const idleTab = createMockTab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'session-1',
				state: 'busy',
				aiTabs: [busyTab, idleTab],
				activeTabId: 'tab-busy',
				executionQueue: [],
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteEnqueueCommandHandler?.('session-1', 'Side task', 'chan-par', 'ai', 'tab-1');
			});

			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({ tabId: 'tab-1', command: 'Side task' }),
				})
			);
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.executionQueue).toHaveLength(0);
			expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
				'chan-par',
				expect.objectContaining({ success: true, tabId: 'tab-1', queued: false })
			);

			dispatchEventSpy.mockRestore();
		});

		it('dispatches immediately (queued=false) when the session is idle', () => {
			const tab = createMockTab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'session-1',
				state: 'idle',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteEnqueueCommandHandler?.('session-1', 'Run now', 'chan-idle', 'ai', 'tab-1');
			});

			// Idle target: no queue mutation, dispatched through the shared path.
			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({
						sessionId: 'session-1',
						command: 'Run now',
						inputMode: 'ai',
						tabId: 'tab-1',
					}),
				})
			);
			expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
				'chan-idle',
				expect.objectContaining({ success: true, tabId: 'tab-1', queued: false })
			);

			dispatchEventSpy.mockRestore();
		});

		it('acks an error when the explicit tab does not exist (no silent reroute)', () => {
			const tab = createMockTab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'session-1',
				state: 'busy',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			const before = useSessionStore.getState().sessions;
			act(() => {
				onRemoteEnqueueCommandHandler?.('session-1', 'x', 'chan-badtab', 'ai', 'ghost-tab');
			});

			expect(useSessionStore.getState().sessions).toBe(before);
			expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
				'chan-badtab',
				expect.objectContaining({
					success: false,
					error: expect.stringContaining('ghost-tab'),
					// Machine-readable cause: this is what lets a dispatch callback
					// fall back to agent-level delivery instead of dropping the wake.
					reason: 'tab-not-found',
				})
			);
		});

		it('acks an error when the session is missing', () => {
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));

			const before = useSessionStore.getState().sessions;
			act(() => {
				onRemoteEnqueueCommandHandler?.('nope', 'x', 'chan-nosession');
			});

			expect(useSessionStore.getState().sessions).toBe(before);
			expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
				'chan-nosession',
				expect.objectContaining({
					success: false,
					error: 'Session not found',
					reason: 'session-not-found',
				})
			);
		});

		it('acks a distinct reason when the session has no AI tabs at all', () => {
			const session = createMockSession({ id: 'session-1', aiTabs: [], activeTabId: undefined });
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			const before = useSessionStore.getState().sessions;
			act(() => {
				onRemoteEnqueueCommandHandler?.('session-1', 'x', 'chan-notabs');
			});

			expect(useSessionStore.getState().sessions).toBe(before);
			expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
				'chan-notabs',
				expect.objectContaining({
					success: false,
					error: 'Session has no AI tabs',
					reason: 'no-ai-tabs',
				})
			);
		});
	});

	describe('live transcript read (session show)', () => {
		it('answers from the live store, including a turn that is still running', () => {
			const tab = createMockTab({
				id: 'tab-1',
				state: 'busy',
				agentSessionId: 'provider-1',
				logs: [
					{ id: 'log-1', timestamp: 100, source: 'ai', text: 'Which one?' },
					{ id: 'log-2', timestamp: 200, source: 'user', text: 'The first' },
				],
			});
			const session = createMockSession({ id: 'session-1', aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session] });
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			expect(onRemoteReadTabHistoryHandler?.('tab-1', { tail: 1 })).toMatchObject({
				agentId: 'session-1',
				agentSessionId: 'provider-1',
				messages: [{ id: 'log-2', role: 'user', content: 'The first' }],
				lastTimestamp: 200,
			});
			expect(onRemoteReadTabHistoryHandler?.('tab-elsewhere', {})).toBeNull();
		});
	});

	describe('remote queue admin (queue list / remove)', () => {
		it('lists sessions with queued items and acks the snapshot', () => {
			const tab = createMockTab({ id: 'tab-1', name: 'PR review' });
			const item = {
				id: 'q1',
				timestamp: 5,
				tabId: 'tab-1',
				type: 'message' as const,
				text: 'queued prompt',
				tabName: 'PR review',
			};
			const session = createMockSession({
				id: 'session-1',
				state: 'busy',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				executionQueue: [item],
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteListQueueHandler?.(undefined, 'chan-list');
			});

			expect(mockProcess.sendRemoteListQueueResponse).toHaveBeenCalledWith(
				'chan-list',
				expect.objectContaining({
					success: true,
					queues: [
						expect.objectContaining({
							sessionId: 'session-1',
							items: [expect.objectContaining({ id: 'q1', text: 'queued prompt' })],
						}),
					],
				})
			);
		});

		it('removes a queued item by id and acks removed:true', () => {
			const tab = createMockTab({ id: 'tab-1' });
			const item = { id: 'q1', timestamp: 1, tabId: 'tab-1', type: 'message' as const, text: 'x' };
			const session = createMockSession({
				id: 'session-1',
				state: 'busy',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				executionQueue: [item],
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteRemoveQueueItemHandler?.('session-1', 'q1', 'chan-rm');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.executionQueue).toHaveLength(0);
			expect(mockProcess.sendRemoteRemoveQueueItemResponse).toHaveBeenCalledWith(
				'chan-rm',
				expect.objectContaining({ success: true, removed: true })
			);
		});

		it('acks removed:false when the item id is not in the queue', () => {
			const tab = createMockTab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'session-1',
				state: 'busy',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				executionQueue: [],
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteRemoveQueueItemHandler?.('session-1', 'ghost', 'chan-rm2');
			});

			expect(mockProcess.sendRemoteRemoveQueueItemResponse).toHaveBeenCalledWith(
				'chan-rm2',
				expect.objectContaining({ success: true, removed: false })
			);
		});
	});

	describe('remote close tab', () => {
		it('keeps the last-tab replacement stable across duplicate closes and browser inventory sync', () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockTab({ id: 'tab-1' })],
				activeTabId: 'tab-1',
			});
			const deps = createDeps({ sessions: [session] });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCloseTabHandler?.('session-1', 'tab-1');
				onRemoteCloseTabHandler?.('session-1', 'tab-1');
			});
			const desktop = useSessionStore.getState().sessions[0];
			expect(desktop.aiTabs).toHaveLength(1);
			expect(desktop.aiTabs[0].id).not.toBe('tab-1');
			expect(desktop.unifiedClosedTabHistory).toEqual([
				expect.objectContaining({ type: 'ai', tab: expect.objectContaining({ id: 'tab-1' }) }),
			]);

			// Apply the authoritative inventory to a browser still holding the old
			// tab. Its next save and bootstrap must contain the desktop's one id.
			act(() => {
				useSessionStore.setState({ sessions: [session] });
				onRemoteSelectTabHandler?.('session-1', '', desktop.aiTabs);
			});
			const browser = useSessionStore.getState().sessions[0];
			expect(browser.aiTabs.map((tab) => tab.id)).toEqual(desktop.aiTabs.map((tab) => tab.id));
			expect(browser.activeTabId).toBe(desktop.activeTabId);
		});

		it('does not put closed wizard progress in reopen history', () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockTab({ id: 'wizard', wizardState: { isActive: true } as any })],
				activeTabId: 'wizard',
			});
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));
			act(() => onRemoteCloseTabHandler?.('session-1', 'wizard'));
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.closedTabHistory ?? []).toEqual([]);
			expect(updated.unifiedClosedTabHistory ?? []).toEqual([]);
		});

		it('closes tab in session', () => {
			const tab1 = createMockTab({ id: 'tab-1' });
			const tab2 = createMockTab({ id: 'tab-2' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab1, tab2],
				activeTabId: 'tab-1',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCloseTabHandler?.('session-1', 'tab-1');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.aiTabs.some((t) => t.id === 'tab-1')).toBe(false);
		});
	});

	describe('remote reopen closed tab', () => {
		const sent = () =>
			window.maestro.process.sendRemoteReopenClosedTabResponse as ReturnType<typeof vi.fn>;

		it('answers with the tab it restored', () => {
			const closed = createMockTab({ id: 'closed-tab', agentSessionId: 'closed-provider' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockTab()],
				unifiedClosedTabHistory: [{ type: 'ai', tab: closed, unifiedIndex: 1, closedAt: 1 }],
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteReopenClosedTabHandler?.('session-1', false, 'reopen-response');
			});

			expect(sent()).toHaveBeenCalledWith(
				'reopen-response',
				expect.objectContaining({ success: true, tabType: 'ai', background: false })
			);
		});

		it('answers a failure when there is nothing to reopen', () => {
			const deps = createDeps({
				sessions: [
					createMockSession({ id: 'session-1', unifiedClosedTabHistory: [], closedTabHistory: [] }),
				],
			});

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteReopenClosedTabHandler?.('session-1', true, 'reopen-response');
			});

			expect(sent()).toHaveBeenCalledWith(
				'reopen-response',
				expect.objectContaining({ success: false })
			);
		});
	});

	describe('remote star tab', () => {
		it('stars a tab with a provider session and reports success after the write', async () => {
			const tab = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', starred: false });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				projectRoot: '/test/project',
				toolType: 'claude-code',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteStarTabHandler?.('session-1', 'tab-1', true, 'star-response');
			});

			expect(mockClaude.updateSessionStarred).toHaveBeenCalledWith(
				'/test/project',
				'agent-session-1',
				true
			);
			const updatedTab = useSessionStore
				.getState()
				.sessions.find((s) => s.id === 'session-1')
				?.aiTabs.find((t) => t.id === 'tab-1');
			expect(updatedTab?.starred).toBe(true);
			expect(mockProcess.sendRemoteStarTabResponse).toHaveBeenCalledWith('star-response', {
				success: true,
			});
		});

		// Regression: a fresh tab (no provider session yet) used to be dropped
		// silently while the CLI printed a success check. The tab bar offers no
		// Star there, so the CLI is refused with the reason.
		it('refuses a tab with no provider session instead of dropping it', async () => {
			const tab = createMockTab({ id: 'fresh-tab', agentSessionId: null, starred: false });
			const session = createMockSession({ id: 'session-1', aiTabs: [tab] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteStarTabHandler?.('session-1', 'fresh-tab', true, 'star-response');
			});

			expect(mockProcess.sendRemoteStarTabResponse).toHaveBeenCalledWith('star-response', {
				success: false,
				error:
					'Tab fresh-tab has no conversation yet, so there is nothing to star. Star it after its first turn.',
			});
			expect(mockClaude.updateSessionStarred).not.toHaveBeenCalled();
			expect(
				useSessionStore.getState().sessions[0].aiTabs.find((t) => t.id === 'fresh-tab')?.starred
			).toBe(false);
		});

		it('refuses a tab the agent does not have', async () => {
			const deps = createDeps({ sessions: [createMockSession({ id: 'session-1' })] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteStarTabHandler?.('session-1', 'missing-tab', true, 'star-response');
			});

			expect(mockProcess.sendRemoteStarTabResponse).toHaveBeenCalledWith('star-response', {
				success: false,
				error: 'Tab not found: missing-tab',
			});
		});

		it('reports a failed write instead of claiming the star', async () => {
			mockClaude.updateSessionStarred.mockRejectedValueOnce(new Error('disk full'));
			const tab = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', starred: false });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				toolType: 'claude-code',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteStarTabHandler?.('session-1', 'tab-1', true, 'star-response');
			});

			expect(mockProcess.sendRemoteStarTabResponse).toHaveBeenCalledWith('star-response', {
				success: false,
				error: 'disk full',
			});
			expect(useSessionStore.getState().sessions[0].aiTabs[0].starred).toBe(false);
		});
	});

	describe('remote snooze command', () => {
		// The CLI process on the far end blocks on this reply, so the listener has
		// to answer on the response channel for every outcome - a verb that throws
		// inside the service is still a command that must come back.
		it('answers a snooze verb on its response channel', () => {
			const session = createMockSession({ id: 'session-1', aiTabs: [createMockTab()] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSnoozeCommandHandler?.({ action: 'list' }, 'snooze-response');
			});

			const send = window.maestro.process.sendRemoteSnoozeCommandResponse as ReturnType<
				typeof vi.fn
			>;
			expect(send).toHaveBeenCalledWith(
				'snooze-response',
				expect.objectContaining({ success: true })
			);
		});

		it('reports a failure rather than leaving the caller waiting', () => {
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				// An id that names nothing: an answer, not a thrown error and not silence.
				onRemoteSnoozeCommandHandler?.({ action: 'wake', snoozeId: 'nope' }, 'snooze-response');
			});

			const send = window.maestro.process.sendRemoteSnoozeCommandResponse as ReturnType<
				typeof vi.fn
			>;
			expect(send).toHaveBeenCalledWith(
				'snooze-response',
				expect.objectContaining({ success: false })
			);
		});
	});

	describe('remote draft command', () => {
		// Same contract as snooze: the CLI blocks on the reply, so every outcome
		// is answered on the response channel.
		it('answers a draft verb on its response channel', () => {
			const session = createMockSession({ id: 'session-1', aiTabs: [createMockTab()] });
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			act(() => {
				onRemoteDraftCommandHandler?.({ action: 'list' }, 'draft-response');
			});

			expect(window.maestro.process.sendRemoteDraftCommandResponse).toHaveBeenCalledWith(
				'draft-response',
				expect.objectContaining({ success: true })
			);
		});

		it('reports a miss rather than leaving the caller waiting', () => {
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [] })));

			act(() => {
				onRemoteDraftCommandHandler?.(
					{ action: 'edit', tabIds: ['nope'], text: 'x' },
					'draft-response'
				);
			});

			expect(window.maestro.process.sendRemoteDraftCommandResponse).toHaveBeenCalledWith(
				'draft-response',
				expect.objectContaining({ success: false })
			);
		});
	});

	describe('remote diff review command', () => {
		// The CLI blocks on this reply, so every outcome is answered on the channel.
		it('answers a diff review verb on its response channel, refusal included', async () => {
			const deps = createDeps({
				sessions: [createMockSession({ id: 'session-1', toolType: 'terminal' })],
			});
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteDiffReviewCommandHandler?.(
					{ action: 'list', sessionId: 'session-1' },
					'dr-response'
				);
			});

			const sent = window.maestro.process.sendRemoteDiffReviewCommandResponse as ReturnType<
				typeof vi.fn
			>;
			await waitFor(() =>
				expect(sent).toHaveBeenCalledWith(
					'dr-response',
					expect.objectContaining({ success: false, error: expect.stringContaining('terminal') })
				)
			);
		});
	});

	describe('remote Design Mode chip command', () => {
		// The preload answers the CLI with whatever the subscribed callback
		// returns, so the hook must subscribe the service that reads the live store.
		it('answers browser-picks from the chips staged in the composer', () => {
			const tab = createMockTab({ stagedDesignPicks: [createMockDesignPick({ id: 'pick-1' })] });
			const deps = createDeps({
				sessions: [createMockSession({ id: 'session-1', aiTabs: [tab], activeTabId: tab.id })],
			});
			renderHook(() => useRemoteIntegration(deps));

			expect(window.maestro.process.onRemoteDesignPickCommand).toHaveBeenCalledTimes(1);
			expect(
				onRemoteDesignPickCommandHandler?.({ action: 'list', sessionId: 'session-1' })
			).toEqual({
				success: true,
				aiTabId: tab.id,
				picks: [expect.objectContaining({ id: 'pick-1', screenshot: false })],
			});
		});
	});

	describe('remote Auto Run steering command', () => {
		// The CLI process on the far end blocks on this reply, so the listener has
		// to answer on the response channel for every outcome.
		const sent = () =>
			window.maestro.process.sendRemoteAutoRunSteeringCommandResponse as ReturnType<typeof vi.fn>;

		it('answers a steering verb on its response channel', () => {
			const deps = createDeps({ sessions: [createMockSession({ id: 'session-1' })] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteAutoRunSteeringCommandHandler?.(
					{ action: 'list', sessionId: 'session-1' },
					'steer-response'
				);
			});

			expect(sent()).toHaveBeenCalledWith(
				'steer-response',
				expect.objectContaining({ success: true, steerable: false, pending: [], deliveries: [] })
			);
		});

		it('reports a refusal rather than leaving the caller waiting', () => {
			const deps = createDeps({ sessions: [createMockSession({ id: 'session-1' })] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				// No Auto Run is active, so there is no next task to hand a note to.
				onRemoteAutoRunSteeringCommandHandler?.(
					{ action: 'send', sessionId: 'session-1', text: 'steer left' },
					'steer-response'
				);
			});

			expect(sent()).toHaveBeenCalledWith(
				'steer-response',
				expect.objectContaining({ success: false })
			);
		});
	});

	describe('remote rename tab', () => {
		it('renames tab and persists to agent session before reporting success', async () => {
			const tab = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				projectRoot: '/test/project',
				toolType: 'claude-code',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New Tab Name', 'rename-response');
			});

			const updatedSession = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			const updatedTab = updatedSession?.aiTabs.find((t) => t.id === 'tab-1');
			expect(updatedTab?.name).toBe('New Tab Name');
			// For claude-code sessions, it uses window.maestro.claude.updateSessionName
			expect(mockClaude.updateSessionName).toHaveBeenCalledWith(
				'/test/project',
				'agent-session-1',
				'New Tab Name'
			);
			expect(mockHistory.updateSessionName).toHaveBeenCalledWith('agent-session-1', 'New Tab Name');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('rename-response', {
				success: true,
			});
		});

		it('reports failure when session is not found', async () => {
			const deps = createDeps({ sessions: [createMockSession({ id: 'session-1' })] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteRenameTabHandler?.('missing-session', 'tab-1', 'New Name', 'rename-response');
			});

			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('rename-response', {
				success: false,
				error: 'Session not found: missing-session',
			});
			expect(mockClaude.updateSessionName).not.toHaveBeenCalled();
		});

		it('reports failure when tab is not found', async () => {
			const session = createMockSession({ id: 'session-1' });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'nonexistent', 'New Name', 'rename-response');
			});

			expect(mockClaude.updateSessionName).not.toHaveBeenCalled();
			expect(mockAgentSessions.setSessionName).not.toHaveBeenCalled();
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('rename-response', {
				success: false,
				error: 'Tab not found: nonexistent',
			});
		});

		it('does not report success when persistence fails', async () => {
			mockClaude.updateSessionName.mockRejectedValueOnce(new Error('disk full'));
			const tab = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', name: 'Old' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				projectRoot: '/test/project',
				toolType: 'claude-code',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New Name', 'rename-response');
			});

			const updatedSession = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updatedSession?.aiTabs.find((t) => t.id === 'tab-1')?.name).toBe('Old');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('rename-response', {
				success: false,
				error: 'disk full',
			});
		});

		it('still renames when there are no history entries to relabel', async () => {
			// A tab renamed during its first turn has an agentSessionId (stamped when
			// the provider emits its id) but no history entry yet (written by the exit
			// listener at the end of the turn), so the count is legitimately 0. The
			// provider metadata write above is the authoritative persistence, and the
			// desktop path treats this same call as best effort, so the rename must
			// not fail here.
			mockHistory.updateSessionName.mockResolvedValueOnce(0);
			const tab = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', name: 'Old' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				projectRoot: '/test/project',
				toolType: 'claude-code',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New Name', 'rename-response');
			});

			const updatedSession = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updatedSession?.aiTabs.find((t) => t.id === 'tab-1')?.name).toBe('New Name');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('rename-response', {
				success: true,
			});
		});

		it('still fails the rename when the history update throws', async () => {
			mockHistory.updateSessionName.mockRejectedValueOnce(new Error('history unreadable'));
			const tab = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', name: 'Old' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				projectRoot: '/test/project',
				toolType: 'claude-code',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New Name', 'rename-response');
			});

			const updatedSession = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updatedSession?.aiTabs.find((t) => t.id === 'tab-1')?.name).toBe('Old');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('rename-response', {
				success: false,
				error: 'history unreadable',
			});
		});

		// `tabCallbacks.ts` stops waiting on a rename after a bounded delay and
		// dispatches the next one while the abandoned one may still be running
		// here, so ordering cannot rely on the server having waited: an older
		// rename finishing last would overwrite the newer name in BOTH the
		// provider metadata and the store.
		it('keeps the newest rename authoritative when an abandoned older one finishes last', async () => {
			const tab = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', name: 'Old' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				projectRoot: '/test/project',
				toolType: 'claude-code',
			});
			const deps = createDeps({ sessions: [session] });

			// The older rename's persistence is held open, and is released only
			// AFTER the newer rename has been dispatched and given room to run.
			let releaseOlder: (() => void) | undefined;
			const olderPersisted = new Promise<void>((resolve) => {
				releaseOlder = resolve;
			});
			const persistOrder: string[] = [];
			mockClaude.updateSessionName.mockImplementation(
				async (_projectRoot: string, _agentSessionId: string, name: string) => {
					if (name === 'Older') await olderPersisted;
					persistOrder.push(name);
				}
			);

			renderHook(() => useRemoteIntegration(deps));

			const olderDone = onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Older', 'response-older');
			const newerDone = onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Newer', 'response-newer');

			// Let both handlers run as far as they can. The newer one must be
			// parked behind the older one rather than racing it.
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(persistOrder).toEqual([]);

			await act(async () => {
				releaseOlder!();
				await olderDone;
				await newerDone;
			});

			// Persistence happened in request order, so the last name written to the
			// provider is the newest request, not the one that was abandoned. The
			// trailing repeat is the newer request writing its own name after the
			// older runner had already reconciled to it: writes are idempotent and
			// unconditional, because nothing available in the renderer proves the
			// provider already agrees with the tab.
			expect(persistOrder).toEqual(['Older', 'Newer', 'Newer']);

			const updatedSession = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updatedSession?.aiTabs.find((t) => t.id === 'tab-1')?.name).toBe('Newer');

			// Both callers still get a truthful answer; neither is left hanging.
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-older', {
				success: true,
			});
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-newer', {
				success: true,
			});
		});

		// The persistence calls are `ipcRenderer.invoke`, which never times out, so a
		// main-process handler that never returns leaves its promise pending for the
		// life of the window. Without a bounded handoff every later rename for the
		// tab would queue behind it and never be attempted, and the tab would be
		// stuck on its old name no matter how many times the user renamed it.
		it('runs a newer rename when an older one never settles, and keeps it when the old one lands', async () => {
			vi.useFakeTimers();
			try {
				const tab = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', name: 'Old' });
				const session = createMockSession({
					id: 'session-1',
					aiTabs: [tab],
					projectRoot: '/test/project',
					toolType: 'claude-code',
				});
				const deps = createDeps({ sessions: [session] });

				// The first rename's persistence is never resolved on its own; the test
				// releases it by hand at the very end to model a hung call finally
				// landing rather than one that was cancelled.
				let landHung: (() => void) | undefined;
				const hungPersisted = new Promise<void>((resolve) => {
					landHung = resolve;
				});
				const persistOrder: string[] = [];
				mockClaude.updateSessionName.mockImplementation(
					async (_projectRoot: string, _agentSessionId: string, name: string) => {
						if (name === 'Hung') await hungPersisted;
						persistOrder.push(name);
					}
				);

				renderHook(() => useRemoteIntegration(deps));

				const hungDone = onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Hung', 'response-hung');
				await vi.advanceTimersByTimeAsync(0);
				expect(persistOrder).toEqual([]);

				// The newer rename arrives while the first is still pending. It must
				// not be blocked forever behind it.
				const newerDone = onRemoteRenameTabHandler?.(
					'session-1',
					'tab-1',
					'Newer',
					'response-newer'
				);
				await vi.advanceTimersByTimeAsync(60_000);

				expect(persistOrder).toEqual(['Newer']);
				expect(
					useSessionStore
						.getState()
						.sessions.find((s) => s.id === 'session-1')
						?.aiTabs.find((t) => t.id === 'tab-1')?.name
				).toBe('Newer');
				expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-newer', {
					success: true,
				});
				await newerDone;

				// The hung call finally lands and writes its stale name. The newest
				// requested name has to come back in persistence AND in the tab, so a
				// late write can never be the last word.
				landHung!();
				await vi.advanceTimersByTimeAsync(0);
				await hungDone;

				expect(persistOrder).toEqual(['Newer', 'Hung', 'Newer']);
				expect(
					useSessionStore
						.getState()
						.sessions.find((s) => s.id === 'session-1')
						?.aiTabs.find((t) => t.id === 'tab-1')?.name
				).toBe('Newer');
			} finally {
				vi.useRealTimers();
			}
		});

		// The tab is renamed from outside this queue too: `useSessionLifecycle`
		// writes the same provider metadata, history and store name for a desktop
		// rename. A repeat remote rename of a name this queue already wrote must
		// still be written, because something else has changed the tab since.
		// Its own session and tab ids are deliberately unique: the parked rename
		// below never settles, so its bookkeeping entry outlives the test, and a
		// shared id would couple every later test in this file to it.
		it('re-applies a name the tab lost to a rename made outside this queue', async () => {
			vi.useFakeTimers();
			try {
				const tab = createMockTab({
					id: 'tab-parked',
					agentSessionId: 'agent-session-1',
					name: 'Old',
				});
				const session = createMockSession({
					id: 'session-parked',
					aiTabs: [tab],
					projectRoot: '/test/project',
					toolType: 'claude-code',
				});
				const deps = createDeps({ sessions: [session] });
				const persistOrder: string[] = [];
				const neverSettles = new Promise<void>(() => {});
				mockClaude.updateSessionName.mockImplementation(
					async (_projectRoot: string, _agentSessionId: string, name: string) => {
						if (name === 'Hung') await neverSettles;
						persistOrder.push(name);
					}
				);

				renderHook(() => useRemoteIntegration(deps));

				// A rename that never settles keeps this tab's bookkeeping alive, so
				// anything remembered in it outlives the rename that recorded it.
				void onRemoteRenameTabHandler?.('session-parked', 'tab-parked', 'Hung', 'response-hung');
				await vi.advanceTimersByTimeAsync(60_000);

				void onRemoteRenameTabHandler?.('session-parked', 'tab-parked', 'Beta', 'response-1');
				await vi.advanceTimersByTimeAsync(0);
				expect(persistOrder).toEqual(['Beta']);

				// The desktop renames the tab, bypassing the remote rename queue.
				act(() => {
					updateAiTab('session-parked', 'tab-parked', (t) => ({ ...t, name: 'Gamma' }));
				});

				// The same remote name is requested again. It must be written, not
				// skipped as something this queue believes it already applied.
				void onRemoteRenameTabHandler?.('session-parked', 'tab-parked', 'Beta', 'response-2');
				await vi.advanceTimersByTimeAsync(0);

				expect(persistOrder).toEqual(['Beta', 'Beta']);
				expect(
					useSessionStore
						.getState()
						.sessions.find((s) => s.id === 'session-parked')
						?.aiTabs.find((t) => t.id === 'tab-parked')?.name
				).toBe('Beta');
				expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-2', {
					success: true,
				});
			} finally {
				vi.useRealTimers();
			}
		});

		// `applyRename` writes the provider name BEFORE the history relabel, so a
		// history rejection lands after the provider is already on disk with the
		// old name. When that happens to a rename a newer one has superseded, the
		// stale provider write has to be reconciled anyway: reporting the failure
		// and stopping would leave the provider disagreeing with the tab and with
		// the success the newer request was already told.
		it('reconciles the newest name when a stale rename writes the provider then fails on history', async () => {
			vi.useFakeTimers();
			try {
				const tab = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', name: 'Old' });
				const session = createMockSession({
					id: 'session-1',
					aiTabs: [tab],
					projectRoot: '/test/project',
					toolType: 'claude-code',
				});
				const deps = createDeps({ sessions: [session] });

				// Stands in for the provider metadata on disk.
				let providerName: string | undefined;
				let landStaleProviderWrite: (() => void) | undefined;
				const staleProviderWrite = new Promise<void>((resolve) => {
					landStaleProviderWrite = resolve;
				});
				mockClaude.updateSessionName.mockImplementation(
					async (_projectRoot: string, _agentSessionId: string, name: string) => {
						if (name === 'Stale') await staleProviderWrite;
						providerName = name;
					}
				);
				// The history relabel rejects only for the stale name, which is what
				// makes that rename fail AFTER it has already written the provider.
				mockHistory.updateSessionName.mockImplementation(async (_id: string, name: string) => {
					if (name === 'Stale') throw new Error('history write failed');
					return 1;
				});

				renderHook(() => useRemoteIntegration(deps));

				void onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Stale', 'response-stale');
				await vi.advanceTimersByTimeAsync(60_000);
				expect(providerName).toBeUndefined();

				// The newer rename completes while the older provider write is still
				// pending, and is told it succeeded.
				const newerDone = onRemoteRenameTabHandler?.(
					'session-1',
					'tab-1',
					'Newer',
					'response-newer'
				);
				await vi.advanceTimersByTimeAsync(0);
				await newerDone;
				expect(providerName).toBe('Newer');
				expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-newer', {
					success: true,
				});

				// Now the stale provider write lands and its history relabel throws.
				landStaleProviderWrite!();
				await vi.advanceTimersByTimeAsync(0);

				// The provider must not be left on the stale name.
				expect(providerName).toBe('Newer');
				expect(
					useSessionStore
						.getState()
						.sessions.find((s) => s.id === 'session-1')
						?.aiTabs.find((t) => t.id === 'tab-1')?.name
				).toBe('Newer');

				// The stale request is still told the truth about its own rename.
				expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-stale', {
					success: false,
					error: 'history write failed',
				});
			} finally {
				vi.useRealTimers();
			}
		});

		// Auto-naming (`useSessionLifecycle`, `useInputProcessing`) sets `tab.name`
		// through `updateAiTab` alone and writes nothing to the provider, so a tab
		// showing a name is NOT evidence that the provider carries it. Renaming
		// remotely to the name the tab already displays therefore has to write, not
		// skip and claim success for something never persisted.
		it('persists a remote rename to the name a tab was already auto-named', async () => {
			const tab = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', name: null });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				projectRoot: '/test/project',
				toolType: 'claude-code',
			});
			const deps = createDeps({ sessions: [session] });
			const persistOrder: string[] = [];
			mockClaude.updateSessionName.mockImplementation(
				async (_projectRoot: string, _agentSessionId: string, name: string) => {
					persistOrder.push(name);
				}
			);

			renderHook(() => useRemoteIntegration(deps));

			// Auto-naming puts the name on the tab without touching the provider.
			act(() => {
				updateAiTab('session-1', 'tab-1', (t) => ({ ...t, name: 'Auto Name' }));
			});
			expect(persistOrder).toEqual([]);

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Auto Name', 'response-1');
			});

			expect(persistOrder).toEqual(['Auto Name']);
			expect(mockHistory.updateSessionName).toHaveBeenCalledWith('agent-session-1', 'Auto Name');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-1', {
				success: true,
			});
		});

		it('does not serialize renames of different tabs behind each other', async () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [
					createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', name: 'Old A' }),
					createMockTab({ id: 'tab-2', agentSessionId: 'agent-session-2', name: 'Old B' }),
				],
				projectRoot: '/test/project',
				toolType: 'claude-code',
			});
			const deps = createDeps({ sessions: [session] });

			let releaseFirst: (() => void) | undefined;
			const firstPersisted = new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			const persistOrder: string[] = [];
			mockClaude.updateSessionName.mockImplementation(
				async (_projectRoot: string, _agentSessionId: string, name: string) => {
					if (name === 'Tab One') await firstPersisted;
					persistOrder.push(name);
				}
			);

			renderHook(() => useRemoteIntegration(deps));

			const firstDone = onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Tab One', 'response-one');
			const secondDone = onRemoteRenameTabHandler?.(
				'session-1',
				'tab-2',
				'Tab Two',
				'response-two'
			);

			// tab-2 is not held up by tab-1: the key is per tab, so this must not
			// become an app-wide rename lock.
			await act(async () => {
				await secondDone;
			});
			expect(persistOrder).toEqual(['Tab Two']);

			await act(async () => {
				releaseFirst!();
				await firstDone;
			});
			expect(persistOrder).toEqual(['Tab Two', 'Tab One']);
		});
	});

	describe('remote create gist', () => {
		const gistLog = (source: 'user' | 'stdout', text: string) => ({
			id: `${source}-${text}`,
			timestamp: 1700000000000,
			source,
			text,
		});

		// `gist create <agent> --session <id>` must publish the named conversation
		// and nothing else. Headless callers (Relay, playbooks, Cue, CI) hold a
		// provider session id, and a gist is readable by anyone with the URL, so
		// publishing the agent's open tabs instead leaks an unrelated chat.
		it('publishes only the tab holding the requested provider session', async () => {
			const targetTab = createMockTab({
				id: 'tab-target',
				agentSessionId: 'provider-session-9',
				logs: [gistLog('user', 'question about topic B')],
			});
			const otherTab = createMockTab({
				id: 'tab-other',
				agentSessionId: 'provider-session-1',
				logs: [gistLog('user', 'unrelated topic A')],
			});
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [otherTab, targetTab],
				activeTabId: 'tab-other',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteCreateGistHandler?.(
					'session-1',
					'desc',
					false,
					'provider-session-9',
					'response-channel'
				);
			});

			expect(mockGit.createGist).toHaveBeenCalledTimes(1);
			const [filename, content] = mockGit.createGist.mock.calls[0];
			expect(content).toContain('question about topic B');
			expect(content).not.toContain('unrelated topic A');
			expect(content).toContain('provider-session-9');
			expect(filename).toContain('provider');
			expect(mockProcess.sendRemoteCreateGistResponse).toHaveBeenCalledWith('response-channel', {
				success: true,
				gistUrl: 'https://gist.github.com/abc',
			});
		});

		// The relay case: the conversation was run headlessly with `send -s <id>`,
		// so no desktop tab holds it and the transcript only exists on disk.
		it('reads the provider transcript when no open tab holds the session', async () => {
			mockAgentSessions.read.mockResolvedValueOnce({
				messages: [
					{
						type: 'user',
						content: 'headless question',
						timestamp: '2026-08-26T00:00:00.000Z',
						uuid: 'u1',
					},
					{
						type: 'assistant',
						content: 'headless answer',
						timestamp: '2026-08-26T00:00:01.000Z',
						uuid: 'a1',
					},
				],
				total: 2,
				hasMore: false,
			});
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				projectRoot: '/test/project',
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteCreateGistHandler?.(
					'session-1',
					'',
					false,
					'headless-session-4',
					'response-channel'
				);
			});

			expect(mockAgentSessions.read).toHaveBeenCalledWith(
				'claude-code',
				'/test/project',
				'headless-session-4',
				expect.objectContaining({ offset: 0 }),
				undefined
			);
			const [, content] = mockGit.createGist.mock.calls[0];
			expect(content).toContain('headless question');
			expect(content).toContain('headless answer');
		});

		// No silent fallback: publishing the open tabs for a session that could not
		// be found is exactly the leak this option exists to close.
		it('fails instead of falling back to the open tabs when the session is unknown', async () => {
			mockAgentSessions.read.mockRejectedValueOnce(new Error('ENOENT'));
			const tab = createMockTab({
				id: 'tab-other',
				agentSessionId: 'provider-session-1',
				logs: [gistLog('user', 'unrelated topic A')],
			});
			const session = createMockSession({ id: 'session-1', aiTabs: [tab] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteCreateGistHandler?.(
					'session-1',
					'',
					false,
					'missing-session',
					'response-channel'
				);
			});

			expect(mockGit.createGist).not.toHaveBeenCalled();
			expect(mockProcess.sendRemoteCreateGistResponse).toHaveBeenCalledWith(
				'response-channel',
				expect.objectContaining({ success: false })
			);
		});

		it('still publishes every open tab when no session is requested', async () => {
			const tabA = createMockTab({ id: 'tab-a', logs: [gistLog('user', 'topic A')] });
			const tabB = createMockTab({ id: 'tab-b', logs: [gistLog('user', 'topic B')] });
			const session = createMockSession({ id: 'session-1', aiTabs: [tabA, tabB] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteCreateGistHandler?.('session-1', '', false, undefined, 'response-channel');
			});

			const [, content] = mockGit.createGist.mock.calls[0];
			expect(content).toContain('topic A');
			expect(content).toContain('topic B');
			expect(mockAgentSessions.read).not.toHaveBeenCalled();
		});
	});

	describe('remote notify toast', () => {
		it('keeps CLI milliseconds unchanged and expires a five-second toast after five seconds', () => {
			vi.useFakeTimers();
			try {
				renderHook(() => useRemoteIntegration(createDeps()));
				act(() => {
					onRemoteNotifyToastHandler?.({
						title: 'Timeout test',
						message: 'Hello',
						color: 'theme',
						duration: 5000,
					});
				});
				const toast = useNotificationStore.getState().toasts[0];
				expect(toast.duration).toBe(5000);
				act(() => {
					vi.advanceTimersByTime(5000);
				});
				expect(
					useNotificationStore.getState().toasts.find((n) => n.id === toast.id)
				).toBeUndefined();
			} finally {
				vi.useRealTimers();
			}
		});

		// Regression: the renderer used to fall back to `session.activeTabId` when
		// the IPC payload omitted `tabId`. That caused every agent-scoped toast
		// (e.g. cron-fired notifications) to be stamped with whatever AI tab was
		// front-most in that agent, leaking an unrelated tab name into the toast.
		it('does NOT synthesize a tabId from activeTabId when caller omits tabId', () => {
			const tab = createMockTab({ id: 'tab-foreground', name: 'Foreground Tab' });
			const session = createMockSession({
				id: 'session-1',
				name: 'Pedsidian-chain-7',
				aiTabs: [tab],
				activeTabId: 'tab-foreground',
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNotifyToastHandler?.({
					title: 'New stars',
					message: 'Hello world',
					color: 'yellow',
					dismissible: true,
					sessionId: 'session-1',
					clickAction: {
						kind: 'open-file',
						sessionId: 'session-1',
						path: '/notes/stars.md',
					},
				});
			});

			const toasts = useNotificationStore.getState().toasts;
			expect(toasts).toHaveLength(1);
			expect(toasts[0]).toMatchObject({
				title: 'New stars',
				message: 'Hello world',
				project: 'Pedsidian-chain-7',
				sessionId: 'session-1',
			});
			expect(toasts[0].tabId).toBeUndefined();
			expect(toasts[0].tabName).toBeUndefined();
		});

		it('honors an explicit tabId from the caller', () => {
			const tab = createMockTab({ id: 'tab-target', name: 'Target Tab' });
			const otherTab = createMockTab({ id: 'tab-foreground', name: 'Foreground Tab' });
			const session = createMockSession({
				id: 'session-1',
				name: 'Some Agent',
				aiTabs: [otherTab, tab],
				activeTabId: 'tab-foreground',
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNotifyToastHandler?.({
					title: 'Done',
					message: 'Task finished',
					color: 'green',
					sessionId: 'session-1',
					tabId: 'tab-target',
				});
			});

			const toasts = useNotificationStore.getState().toasts;
			expect(toasts).toHaveLength(1);
			expect(toasts[0]).toMatchObject({
				project: 'Some Agent',
				sessionId: 'session-1',
				tabId: 'tab-target',
				tabName: 'Target Tab',
			});
		});

		it('still resolves project (agent) name when sessionId is provided without tabId', () => {
			const session = createMockSession({
				id: 'session-1',
				name: 'Pedsidian',
				aiTabs: [],
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNotifyToastHandler?.({
					title: 'Heads up',
					message: 'Cron fired',
					color: 'theme',
					sessionId: 'session-1',
				});
			});

			const toasts = useNotificationStore.getState().toasts;
			expect(toasts[0]?.project).toBe('Pedsidian');
			expect(toasts[0]?.tabId).toBeUndefined();
			expect(toasts[0]?.tabName).toBeUndefined();
		});

		it('shows an explicit sourceAgent label in the header without any sessionId', () => {
			useSessionStore.setState({ sessions: [] });
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNotifyToastHandler?.({
					title: 'Watchdog',
					message: 'Discover broken',
					color: 'red',
					sourceAgent: 'Maestro Marketing · Twitter Watchdog',
				});
			});

			const toasts = useNotificationStore.getState().toasts;
			expect(toasts).toHaveLength(1);
			expect(toasts[0]?.project).toBe('Maestro Marketing · Twitter Watchdog');
			expect(toasts[0]?.sessionId).toBeUndefined();
		});

		it('prefers an explicit sourceAgent label over the store-resolved session name', () => {
			const session = createMockSession({
				id: 'session-1',
				name: 'Maestro Marketing',
				aiTabs: [],
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNotifyToastHandler?.({
					title: 'Post stalled',
					message: 'Approved drafts not posting',
					color: 'orange',
					sessionId: 'session-1',
					sourceAgent: 'Twitter Post',
				});
			});

			const toasts = useNotificationStore.getState().toasts;
			// Label wins for display; sessionId still rides along for click-to-jump.
			expect(toasts[0]?.project).toBe('Twitter Post');
			expect(toasts[0]?.sessionId).toBe('session-1');
		});
	});

	describe('movement commit acknowledgements', () => {
		it('tracks the current HTML Concerto phase for one unambiguous busy tab', () => {
			const thinkingStartTime = Date.now() - 1000;
			const tab = createMockTab({
				id: 'design-tab',
				state: 'busy',
				thinkingStartTime,
			});
			const session = createMockSession({
				id: 'design-session',
				state: 'busy',
				busySource: 'ai',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			useSessionStore.setState({ sessions: [session] });
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			act(() => {
				onRemoteMovementHandler?.({
					op: 'begin',
					id: 'checkout-flow',
					viewType: 'html',
					title: 'Checkout flow',
					width: 880,
					height: 560,
				});
			});

			expect(useConcertoCreationActivityStore.getState().tracks[0]).toMatchObject({
				sessionId: 'design-session',
				tabId: 'design-tab',
				thinkingStartTime,
				movementId: 'checkout-flow',
				title: 'Checkout flow',
				phase: 'composing',
				width: 880,
				height: 560,
			});
			expect(useMovementStore.getState().items[0]).toMatchObject({
				id: 'checkout-flow',
				preparing: true,
			});

			act(() => {
				onRemoteMovementHandler?.({
					op: 'update',
					id: 'checkout-flow',
					x: 30,
					y: 40,
					width: 840,
				});
			});
			expect(useConcertoCreationActivityStore.getState().tracks[0]?.phase).toBe('composing');

			act(() => {
				onRemoteMovementHandler?.({
					op: 'add',
					id: 'checkout-flow',
					viewType: 'html',
					title: 'Checkout flow',
					body: '<main>Checkout</main>',
				});
			});
			expect(useMovementStore.getState().items[0]?.preparing).toBe(false);

			act(() => {
				onRemoteMovementHandler?.({
					op: 'update',
					id: 'checkout-flow',
					body: '<main>Refined checkout</main>',
				});
			});
			expect(useConcertoCreationActivityStore.getState().tracks[0]?.phase).toBe('refining');

			act(() => {
				onRemoteMovementHandler?.({ op: 'move', id: 'checkout-flow', x: 40, y: 60 });
			});
			expect(useConcertoCreationActivityStore.getState().tracks[0]?.phase).toBe('arranging');
		});

		it('starts independent Concerto tracks before their windows are mounted', () => {
			const thinkingStartTime = Date.now() - 1000;
			const tab = createMockTab({ id: 'design-tab', state: 'busy', thinkingStartTime });
			const session = createMockSession({
				id: 'design-session',
				state: 'busy',
				busySource: 'ai',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			useSessionStore.setState({ sessions: [session] });
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			act(() => {
				onRemoteMovementHandler?.({
					op: 'progress',
					id: 'startup',
					title: 'Loopline startup',
					phase: 'composing',
					step: 2,
					steps: 4,
					notes: [
						{ value: 'sixteenth' },
						{ value: 'sixteenth', dotted: true },
						{ value: 'sixteenth', triad: true },
						{ value: 'eighth' },
					],
				});
				onRemoteMovementHandler?.({
					op: 'progress',
					id: 'runner',
					title: 'Subway runner',
					phase: 'refining',
				});
			});

			expect(useConcertoCreationActivityStore.getState().tracks).toMatchObject([
				{
					movementId: 'startup',
					title: 'Loopline startup',
					phase: 'composing',
					step: 2,
					steps: 4,
					notes: [
						{ value: 'sixteenth' },
						{ value: 'sixteenth', dotted: true },
						{ value: 'sixteenth', triad: true },
						{ value: 'eighth' },
					],
				},
				{
					movementId: 'runner',
					title: 'Subway runner',
					phase: 'refining',
					step: 1,
					steps: 1,
				},
			]);
			expect(useMovementStore.getState().items).toEqual([]);
		});

		it('keeps native Movement updates on the ordinary thinking status', () => {
			const thinkingStartTime = Date.now() - 1000;
			const tab = createMockTab({ state: 'busy', thinkingStartTime });
			const session = createMockSession({
				state: 'busy',
				busySource: 'ai',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			useSessionStore.setState({ sessions: [session] });
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			act(() => {
				onRemoteMovementHandler?.({
					op: 'add',
					id: 'metrics',
					viewType: 'view',
					body: '{"blocks":[]}',
				});
			});

			expect(useConcertoCreationActivityStore.getState().tracks).toEqual([]);
		});

		it('does not guess which agent owns a Concerto when multiple tabs are busy', () => {
			const firstTab = createMockTab({
				id: 'first-tab',
				state: 'busy',
				thinkingStartTime: Date.now() - 2000,
			});
			const secondTab = createMockTab({
				id: 'second-tab',
				state: 'busy',
				thinkingStartTime: Date.now() - 1000,
			});
			const sessions = [
				createMockSession({
					id: 'first-session',
					state: 'busy',
					busySource: 'ai',
					aiTabs: [firstTab],
					activeTabId: firstTab.id,
				}),
				createMockSession({
					id: 'second-session',
					state: 'busy',
					busySource: 'ai',
					aiTabs: [secondTab],
					activeTabId: secondTab.id,
				}),
			];
			useSessionStore.setState({ sessions });
			renderHook(() => useRemoteIntegration(createDeps({ sessions })));

			act(() => {
				onRemoteMovementHandler?.({
					op: 'add',
					id: 'ambiguous-mockup',
					viewType: 'html',
					body: '<main>Mockup</main>',
				});
			});

			expect(useConcertoCreationActivityStore.getState().tracks).toEqual([]);
		});

		it('still applies plugin movements that do not carry a response channel', () => {
			const deps = createDeps();
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteMovementHandler?.({
					op: 'add',
					id: 'com.acme.metrics/summary',
					body: '{"blocks":[]}',
				});
			});

			expect(useMovementStore.getState().items).toHaveLength(1);
			expect(mockProcess.sendMovementAppliedResponse).not.toHaveBeenCalled();
		});

		it('waits for the routed HTML revision to register and become ready', async () => {
			const deps = createDeps();
			renderHook(() => useRemoteIntegration(deps));
			const frame = document.createElement('iframe');
			document.body.appendChild(frame);
			vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
				x: 0,
				y: 0,
				width: 640,
				height: 480,
				top: 0,
				right: 640,
				bottom: 480,
				left: 0,
				toJSON: () => ({}),
			});
			registerConcertoDesignerFrame('movement', 'mockup', 21, frame);

			act(() => {
				onRemoteMovementHandler?.(
					{
						op: 'add',
						id: 'mockup',
						viewType: 'html',
						body: '<button>Continue</button>',
						revision: 21,
					},
					'movement-response'
				);
			});
			expect(mockProcess.sendMovementAppliedResponse).not.toHaveBeenCalled();

			await act(async () => {
				handleConcertoDesignerMessage('movement', 'mockup', {
					source: frame.contentWindow,
					data: { channel: CONCERTO_DESIGNER_CHANNEL, kind: 'ready' },
				} as MessageEvent);
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(mockProcess.sendMovementAppliedResponse).toHaveBeenCalledWith(
				'movement-response',
				true
			);
			frame.remove();
		});

		it('waits for the surfaced movement to cross a paint boundary before inspection', async () => {
			const animationFrames: FrameRequestCallback[] = [];
			const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
				animationFrames.push(callback);
				return animationFrames.length;
			});
			const frame = document.createElement('iframe');
			document.body.appendChild(frame);
			vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
				x: 8,
				y: 12,
				width: 640,
				height: 480,
				top: 12,
				right: 648,
				bottom: 492,
				left: 8,
				toJSON: () => ({}),
			});
			registerConcertoDesignerFrame('movement', 'mockup', 21, frame);
			handleConcertoDesignerMessage('movement', 'mockup', {
				source: frame.contentWindow,
				data: { channel: CONCERTO_DESIGNER_CHANNEL, kind: 'ready' },
			} as MessageEvent);

			try {
				renderHook(() => useRemoteIntegration(createDeps()));
				act(() => {
					onRequestMovementDesignerInspectionHandler?.('mockup', 21, 'inspection-response');
				});

				expect(animationFrames).toHaveLength(1);
				expect(mockProcess.sendMovementDesignerInspectionResponse).not.toHaveBeenCalled();

				await act(async () => {
					animationFrames.shift()?.(0);
					await Promise.resolve();
				});
				expect(animationFrames).toHaveLength(1);
				expect(mockProcess.sendMovementDesignerInspectionResponse).not.toHaveBeenCalled();

				await act(async () => {
					animationFrames.shift()?.(16);
					await Promise.resolve();
					await Promise.resolve();
				});

				expect(mockProcess.sendMovementDesignerInspectionResponse).toHaveBeenCalledWith(
					'inspection-response',
					expect.objectContaining({ id: 'mockup', ready: true, revision: 21 })
				);
			} finally {
				rafSpy.mockRestore();
				frame.remove();
			}
		});
	});

	describe('tab change broadcasting', () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('broadcasts tab changes to web clients when in live mode', () => {
			const tab = createMockTab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});
			// IMPORTANT: isLiveMode must be true for broadcast interval to be set up
			const deps = createDeps({ sessions: [session], isLiveMode: true });

			renderHook(() => useRemoteIntegration(deps));

			// Broadcast happens on 500ms interval, advance timers
			vi.advanceTimersByTime(500);

			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledWith(
				'session-1',
				expect.arrayContaining([expect.objectContaining({ id: 'tab-1' })]),
				'tab-1',
				false
			);
		});

		it('does not mark a lifecycle-driven active-tab transition as focus-changing', () => {
			const tab1 = createMockTab({ id: 'tab-1' });
			const tab2 = createMockTab({ id: 'tab-2' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab1, tab2],
				activeTabId: 'tab-1',
			});
			const deps = createDeps({ sessions: [session], isLiveMode: true });

			renderHook(() => useRemoteIntegration(deps));
			vi.advanceTimersByTime(500);

			useSessionStore.getState().updateSession('session-1', { activeTabId: 'tab-2' });
			vi.advanceTimersByTime(500);

			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				'session-1',
				expect.arrayContaining([expect.objectContaining({ id: 'tab-2' })]),
				'tab-2',
				false
			);
		});

		it('marks an explicit desktop AI-tab selection as focus-changing', () => {
			const tab1 = createMockTab({ id: 'tab-1' });
			const tab2 = createMockTab({ id: 'tab-2' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab1, tab2],
				activeTabId: 'tab-1',
			});
			const deps = createDeps({ sessions: [session], isLiveMode: true });

			renderHook(() => useRemoteIntegration(deps));
			vi.advanceTimersByTime(500);

			noteDesktopAiTabSelection('session-1', 'tab-2');
			useSessionStore.getState().updateSession('session-1', { activeTabId: 'tab-2' });
			vi.advanceTimersByTime(500);

			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				'session-1',
				expect.arrayContaining([expect.objectContaining({ id: 'tab-2' })]),
				'tab-2',
				true
			);
		});

		it('marks a foreground remote tab create as focus-changing', () => {
			const session = createMockSession({ id: 'session-1' });
			const deps = createDeps({ sessions: [session], isLiveMode: true });

			renderHook(() => useRemoteIntegration(deps));
			vi.advanceTimersByTime(500);

			act(() => {
				onRemoteNewTabHandler?.('session-1', 'response-channel-1');
			});
			vi.advanceTimersByTime(500);

			// Without the flag a browser client adds the chip and keeps rendering
			// the tab the user was already on, so its + button looks inert.
			const createdTab = useSessionStore
				.getState()
				.sessions.find((s) => s.id === 'session-1')
				?.aiTabs.at(-1);
			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				'session-1',
				expect.arrayContaining([expect.objectContaining({ id: createdTab?.id })]),
				createdTab?.id,
				true
			);
		});

		it('leaves a background remote tab create unfocused', () => {
			const session = createMockSession({ id: 'session-1' });
			const deps = createDeps({ sessions: [session], isLiveMode: true });

			renderHook(() => useRemoteIntegration(deps));
			vi.advanceTimersByTime(500);

			act(() => {
				onRemoteNewTabHandler?.('session-1', 'response-channel-1', true);
			});
			vi.advanceTimersByTime(500);

			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				'session-1',
				expect.anything(),
				expect.anything(),
				false
			);
		});

		it('does not broadcast when live mode is disabled', () => {
			const tab = createMockTab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});
			const deps = createDeps({ sessions: [session], isLiveMode: false });

			renderHook(() => useRemoteIntegration(deps));

			// Advance timers - should not broadcast since not in live mode
			vi.advanceTimersByTime(1000);

			expect(mockWeb.broadcastTabsChange).not.toHaveBeenCalled();
		});
	});

	describe('group chat bridge', () => {
		it('subscribes to all seven group chat requests and unsubscribes on unmount', () => {
			const unsubscribe = vi.fn();
			const listeners = [
				mockProcess.onRemoteGetGroupChats,
				mockProcess.onRemoteStartGroupChat,
				mockProcess.onRemoteGetGroupChatState,
				mockProcess.onRemoteStopGroupChat,
				mockProcess.onRemoteSendGroupChatMessage,
				mockProcess.onRemoteArchiveGroupChat,
				mockProcess.onRemoteSetGroupChatUnread,
			];
			for (const listener of listeners) listener.mockReturnValue(unsubscribe);

			const { unmount } = renderHook(() => useRemoteIntegration(createDeps()));
			for (const listener of listeners) expect(listener).toHaveBeenCalledTimes(1);

			unmount();
			expect(unsubscribe).toHaveBeenCalledTimes(7);
		});
	});

	describe('remote set setting', () => {
		afterEach(() => {
			useSettingsStore.setState({ activeThemeId: 'dracula', settingsLoaded: false });
		});

		// `maestro-cli set-theme` lands here. Persisting alone left the live UI on
		// the old theme until the next launch, so the CLI reported success and
		// nothing changed on screen.
		it('reflects a CLI theme change in the live store, not just on disk', async () => {
			useSettingsStore.setState({ activeThemeId: 'dracula', settingsLoaded: false });
			const setSetting = vi.fn().mockResolvedValue(undefined);
			const getAll = vi.fn().mockResolvedValue({ activeThemeId: 'nord' });
			window.maestro.settings = {
				...window.maestro.settings,
				set: setSetting,
				getAll,
			} as typeof window.maestro.settings;

			renderHook(() => useRemoteIntegration(createDeps({ sessions: [] })));

			await act(async () => {
				await onRemoteSetSettingHandler?.('activeThemeId', 'nord', 'response-channel-1');
			});

			expect(setSetting).toHaveBeenCalledWith('activeThemeId', 'nord');
			expect(getAll).toHaveBeenCalled();
			expect(useSettingsStore.getState().activeThemeId).toBe('nord');
			expect(mockProcess.sendRemoteSetSettingResponse).toHaveBeenCalledWith(
				'response-channel-1',
				true
			);
		});

		it('reports failure and leaves the store alone when the write fails', async () => {
			useSettingsStore.setState({ activeThemeId: 'dracula', settingsLoaded: false });
			const getAll = vi.fn().mockResolvedValue({ activeThemeId: 'nord' });
			window.maestro.settings = {
				...window.maestro.settings,
				set: vi.fn().mockRejectedValue(new Error('disk full')),
				getAll,
			} as typeof window.maestro.settings;

			renderHook(() => useRemoteIntegration(createDeps({ sessions: [] })));

			await act(async () => {
				await onRemoteSetSettingHandler?.('activeThemeId', 'nord', 'response-channel-2');
			});

			expect(getAll).not.toHaveBeenCalled();
			expect(useSettingsStore.getState().activeThemeId).toBe('dracula');
			expect(mockProcess.sendRemoteSetSettingResponse).toHaveBeenCalledWith(
				'response-channel-2',
				false
			);
		});
	});
});
