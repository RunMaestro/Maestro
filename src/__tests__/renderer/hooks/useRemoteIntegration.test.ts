import { agentCommandScope } from '../../../renderer/utils/agentCommands';
import { useRef } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
// Pull in Window.maestro. Test files sit outside tsconfig.json include, so the
// IDE infers a bare DOM Window unless this module's global augmentation loads.
import type {} from '../../../renderer/global';
import { useRemoteIntegration } from '../../../renderer/hooks/remote/useRemoteIntegration';
import type { Session, AITab, QueuedItem } from '../../../renderer/types';
import { createMockAITab, createMockDesignPick } from '../../helpers/mockTab';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import {
	holdHostedTabLine,
	resetHostedTabLinesForTest,
} from '../../../renderer/utils/hostedTabLine';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useMovementStore } from '../../../renderer/stores/movementStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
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
import { steerQueuedItem } from '../../../renderer/services/chatSteering';
import { sendQueuedItemNow } from '../../../renderer/services/queuedPrompt';
import { registerMaestroBuiltinCommandHandlers } from '../../../renderer/services/maestroBuiltinCommands';
import {
	clearDesktopAiTabSelections,
	consumeDesktopAiTabSelection,
	noteDesktopAiTabSelection,
} from '../../../renderer/utils/desktopTabSelectionSync';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useQueueProcessing } from '../../../renderer/hooks/agent/useQueueProcessing';
import { buildUnifiedTabs } from '../../../renderer/utils/tabHelpers';
import * as tabHelpers from '../../../renderer/utils/tabHelpers';
import { captureException } from '../../../renderer/utils/sentry';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { AGENT_MODES, agentModeFields, type AgentMode } from '../../helpers';

// The planner's verdict is the seam under test: a queued CLI prompt must carry
// it as the same flags a composer-queued message does.
vi.mock('../../../renderer/services/crossAgentMentions', async (importOriginal) => ({
	// The real `queuedMentionFields`, so a CLI-queued item is stamped by the same
	// function a composer-queued one is.
	...(await importOriginal<typeof import('../../../renderer/services/crossAgentMentions')>()),
	planCrossAgentMentions: vi.fn(() => null),
}));

// The CLI's `ask` verb rides the shared consult service; the hook's job is to
// forward the request and answer the response channel with whatever it returns.
vi.mock('../../../renderer/services/crossAgentAsk', () => ({
	runCrossAgentAsk: vi.fn(),
}));

// `queue steer` rides the same steerQueuedItem() the Steer button uses; the hook
// only forwards the request and relays the result on the response channel.
vi.mock('../../../renderer/services/chatSteering', () => ({
	steerQueuedItem: vi.fn(),
}));

// A Federation send that carries its sender's own chips goes through the queue and is
// sent from there at once; the real function runs unless a test says otherwise.
vi.mock('../../../renderer/services/queuedPrompt', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../renderer/services/queuedPrompt')>();
	return { ...actual, sendQueuedItemNow: vi.fn(actual.sendQueuedItemNow) };
});

// A remote verb that rejects is a defect the CLI's error reply alone would hide.
vi.mock('../../../renderer/utils/sentry', () => ({
	captureException: vi.fn(),
	captureMessage: vi.fn(),
}));

// Observe actual hook-owned refs without exporting caches or changing their implementations.
vi.mock('react', async (importOriginal) => {
	const actual = await importOriginal<typeof import('react')>();
	return { ...actual, useRef: vi.fn(actual.useRef) };
});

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
	let onRemoteInterruptHandler:
		| Parameters<typeof window.maestro.process.onRemoteInterrupt>[0]
		| undefined;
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
		| ((sessionId: string, responseChannel: string, background?: boolean, tabId?: string) => void)
		| undefined;
	let onRemoteFocusAiTabHandler:
		| ((sessionId: string, tabId: string, responseChannel: string) => void)
		| undefined;
	let onRemoteCloseTabHandler:
		| ((sessionId: string, tabId: string, responseChannel: string) => void)
		| undefined;
	let onRemoteReopenTabHandler: typeof onRemoteCloseTabHandler;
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
	let onRemoteSnoozeCommandHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	let onRemoteClosedTabCommandHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	let onRemoteRecallCommandHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	let onRemoteMessagePinCommandHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	let onRemoteClearAgentErrorsHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	let onRemoteRefreshSessionHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	let onRemoteDeleteMessageHandler:
		| ((request: Record<string, unknown>, responseChannel: string) => void)
		| undefined;
	const contextOpHandlers: Record<
		string,
		((request: Record<string, unknown>, responseChannel: string) => void) | undefined
	> = {};
	let onRemoteThroughputGaugeCommandHandler:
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
		| Parameters<typeof window.maestro.process.onRemoteNewAITabWithPrompt>[0]
		| undefined;
	let onRemoteEnqueueCommandHandler:
		| Parameters<typeof window.maestro.process.onRemoteEnqueueCommand>[0]
		| undefined;
	let onRemoteSetQueueItemPausedHandler:
		| ((sessionId: string, itemId: string, paused: boolean, responseChannel: string) => void)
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
	let onRemoteSteerQueueItemHandler:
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
				allowSecrets: boolean,
				responseChannel: string
		  ) => void)
		| undefined;
	let onRemoteNotifyToastHandler:
		| Parameters<typeof window.maestro.process.onRemoteNotifyToast>[0]
		| undefined;
	let onRemoteMovementHandler:
		| ((params: MovementPayload, responseChannel?: string) => void)
		| undefined;

	const noopSub = () => vi.fn().mockReturnValue(() => {});
	const captureSub = <T>(assign: (handler: T) => void) =>
		vi.fn().mockImplementation((handler: T) => {
			assign(handler);
			return () => {};
		});

	const noopProcessSubs = [
		'onRemoteAccountCommand',
		'onRemoteOpenFileTab',
		'onRemoteRefreshFileTree',
		'onRemoteOpenBrowserTab',
		'onRemoteCloseBrowserTab',
		'onRemoteOpenTerminalTab',
		'onRemoteWriteTerminalTab',
		'onRemoteListTerminalTabs',
		'onRemoteRefreshAutoRunDocs',
		'onRemoteConfigureAutoRun',
		'onRemoteLaunchGoalRun',
		'onRemoteSetAutoRunFolder',
		'onRemoteGetAutoRunDocs',
		'onRemoteGetAutoRunDocContent',
		'onRemoteSaveAutoRunDoc',
		'onRemoteStopAutoRun',
		'onRemoteOpenModal',
		'onRemoteOpenDocumentGraph',
		'onRemoteCreateSession',
		'onRemoteCreateWorktreeSession',
		'onRemoteDeleteSession',
		'onRemoteRenameSession',
		'onRemoteUpdateSessionCwd',
		'onRemoteUpdateSessionSsh',
		'onRemoteUpdateSessionConfig',
		'onRemoteCreateGroup',
		'onRemoteRenameGroup',
		'onRemoteUpdateGroup',
		'onRemoteDeleteGroup',
		'onRemoteMoveSessionToGroup',
		'onRemoteGetGitStatus',
		'onRemoteGetGitDiff',
		'onRemoteGetGroupChats',
		'onRemoteStartGroupChat',
		'onRemoteGetGroupChatState',
		'onRemoteStopGroupChat',
		'onRemoteArchiveGroupChat',
		'onRemoteSetGroupChatUnread',
		'onRemoteSendGroupChatMessage',
		'onRemoteTriggerCueSubscription',
		'onRemoteResetAutoRunDocTasks',
		'onRemoteResumeAutoRunError',
		'onRemoteSkipAutoRunDocument',
		'onRemoteAbortAutoRunError',
		'onRemoteListPlaybooks',
		'onRemoteCreatePlaybook',
		'onRemoteUpdatePlaybook',
		'onRemoteDeletePlaybook',
		'onRemoteNotifyCenterFlash',
		'onRemoteChatShellCommand',
	] as const;

	const noopProcessResponses = [
		'sendRemoteInterruptResponse',
		'sendRemoteCloseTabResponse',
		'sendRemoteReopenTabResponse',
		'sendRemoteRenameTabResponse',
		'sendRemoteStarTabResponse',
		'sendRemoteReorderTabResponse',
		'sendRemoteOpenModalResponse',
		'sendRemoteSnoozeCommandResponse',
		'sendRemoteDraftCommandResponse',
		'sendRemoteChatShellCommandResponse',
		'sendRemoteClosedTabCommandResponse',
		'sendRemoteRecallCommandResponse',
		'sendRemoteMessagePinCommandResponse',
		'sendRemoteDeleteMessageResponse',
		'sendRemoteRefreshSessionResponse',
		'sendRemoteClearAgentErrorsResponse',
		'sendRemoteSummarizeContextResponse',
		'sendRemoteMergeContextResponse',
		'sendRemoteTransferContextResponse',
		'sendRemoteThroughputGaugeCommandResponse',
		'sendRemoteAccountCommandResponse',
		'sendRemoteAutoRunSteeringCommandResponse',
		'sendRemoteDiffReviewCommandResponse',
		'sendRemoteNewAITabWithPromptResponse',
		'sendRemoteCrossAgentAskResponse',
		'sendRemoteEnqueueCommandResponse',
		'sendRemoteListQueueResponse',
		'sendRemoteRemoveQueueItemResponse',
		'sendRemoteSteerQueueItemResponse',
		'sendRemoteSetQueueItemPausedResponse',
		'sendRemoteOpenBrowserTabResponse',
		'sendRemoteCloseBrowserTabResponse',
		'sendRemoteOpenTerminalTabResponse',
		'sendRemoteWriteTerminalTabResponse',
		'sendRemoteListTerminalTabsResponse',
		'sendRemoteLaunchGoalRunResponse',
		'sendRemoteNewTabResponse',
		'sendRemoteConfigureAutoRunResponse',
		'sendRemoteSetAutoRunFolderResponse',
		'sendRemoteSaveAutoRunDocResponse',
		'sendRemoteGetAutoRunDocsResponse',
		'sendRemoteGetAutoRunDocContentResponse',
		'sendRemoteSetSettingResponse',
		'sendRemoteCreateSessionResponse',
		'sendRemoteCreateWorktreeSessionResponse',
		'sendRemoteRenameSessionResponse',
		'sendRemoteUpdateSessionCwdResponse',
		'sendRemoteUpdateSessionSshResponse',
		'sendRemoteUpdateSessionConfigResponse',
		'sendRemoteCreateGroupResponse',
		'sendRemoteRenameGroupResponse',
		'sendRemoteUpdateGroupResponse',
		'sendRemoteMoveSessionToGroupResponse',
		'sendRemoteGetGitStatusResponse',
		'sendRemoteGetGitDiffResponse',
		'sendRemoteCreateGistResponse',
		'sendRemoteGetGroupChatsResponse',
		'sendRemoteStartGroupChatResponse',
		'sendRemoteGetGroupChatStateResponse',
		'sendRemoteStopGroupChatResponse',
		'sendRemoteArchiveGroupChatResponse',
		'sendRemoteSetGroupChatUnreadResponse',
		'sendRemoteSendGroupChatMessageResponse',
		'sendRemoteTriggerCueSubscriptionResponse',
		'sendRemoteResetAutoRunDocTasksResponse',
		'sendRemoteResumeAutoRunErrorResponse',
		'sendRemoteSkipAutoRunDocumentResponse',
		'sendRemoteAbortAutoRunErrorResponse',
		'sendRemoteListPlaybooksResponse',
		'sendRemoteCreatePlaybookResponse',
		'sendRemoteUpdatePlaybookResponse',
		'sendRemoteDeletePlaybookResponse',
		'sendMovementAppliedResponse',
		'sendMovementDesignerInspectionResponse',
	] as const;

	const mockProcess = {
		...window.maestro.process,
		...(Object.fromEntries(noopProcessSubs.map((k) => [k, noopSub()])) as Record<
			(typeof noopProcessSubs)[number],
			ReturnType<typeof vi.fn>
		>),
		...(Object.fromEntries(noopProcessResponses.map((k) => [k, vi.fn()])) as Record<
			(typeof noopProcessResponses)[number],
			ReturnType<typeof vi.fn>
		>),
		interrupt: vi.fn().mockResolvedValue(true),
		onRemoteCommand: captureSub((h) => (onRemoteCommandHandler = h)),
		onRemoteSwitchMode: captureSub((h) => (onRemoteSwitchModeHandler = h)),
		onRemoteInterrupt: captureSub((h) => (onRemoteInterruptHandler = h)),
		onRemoteSelectSession: captureSub((h) => (onRemoteSelectSessionHandler = h)),
		onRemoteSelectTab: captureSub((h) => (onRemoteSelectTabHandler = h)),
		onRemoteFocusAiTab: captureSub((h) => (onRemoteFocusAiTabHandler = h)),
		sendRemoteFocusAiTabResponse: vi.fn(),
		onRemoteNewTab: captureSub((h) => (onRemoteNewTabHandler = h)),
		onRemoteCloseTab: captureSub((h) => (onRemoteCloseTabHandler = h)),
		onRemoteReopenTab: captureSub((h) => (onRemoteReopenTabHandler = h)),
		onRemoteRenameTab: captureSub((h) => (onRemoteRenameTabHandler = h)),
		onRemoteStarTab: captureSub((h) => (onRemoteStarTabHandler = h)),
		onRemoteReorderTab: captureSub((h) => (onRemoteReorderTabHandler = h)),
		onRemoteSnoozeCommand: captureSub((h) => (onRemoteSnoozeCommandHandler = h)),
		onRemoteClosedTabCommand: captureSub((h) => (onRemoteClosedTabCommandHandler = h)),
		onRemoteRecallCommand: captureSub((h) => (onRemoteRecallCommandHandler = h)),
		onRemoteMessagePinCommand: captureSub((h) => (onRemoteMessagePinCommandHandler = h)),
		onRemoteDeleteMessage: captureSub<NonNullable<typeof onRemoteDeleteMessageHandler>>(
			(h) => (onRemoteDeleteMessageHandler = h)
		),
		onRemoteRefreshSession: captureSub((h) => (onRemoteRefreshSessionHandler = h)),
		onRemoteClearAgentErrors: captureSub((h) => (onRemoteClearAgentErrorsHandler = h)),
		onRemoteSummarizeContext: captureSub((h) => (contextOpHandlers.compact = h)),
		onRemoteMergeContext: captureSub((h) => (contextOpHandlers.merge = h)),
		onRemoteTransferContext: captureSub((h) => (contextOpHandlers.transfer = h)),
		onRemoteContinuityPreview: captureSub((h) => (contextOpHandlers.continuity = h)),
		sendRemoteContinuityPreviewResponse: vi.fn(),
		onRemoteThroughputGaugeCommand: captureSub((h) => (onRemoteThroughputGaugeCommandHandler = h)),
		onRemoteAutoRunSteeringCommand: captureSub((h) => (onRemoteAutoRunSteeringCommandHandler = h)),
		onRemoteDiffReviewCommand: captureSub((h) => (onRemoteDiffReviewCommandHandler = h)),
		onRemoteDesignPickCommand: captureSub((h) => (onRemoteDesignPickCommandHandler = h)),
		onRemoteToggleBookmark: captureSub((h) => (onRemoteToggleBookmarkHandler = h)),
		onRemoteNewAITabWithPrompt: captureSub((h) => (onRemoteNewAITabWithPromptHandler = h)),
		onRemoteCrossAgentAsk: captureSub((h) => (onRemoteCrossAgentAskHandler = h)),
		onRemoteAgentDelegation: captureSub((h) => (onRemoteAgentDelegationHandler = h)),
		onRemoteEnqueueCommand: captureSub((h) => (onRemoteEnqueueCommandHandler = h)),
		onRemoteReadTabHistory: captureSub((h) => (onRemoteReadTabHistoryHandler = h)),
		onRemoteListQueue: captureSub((h) => (onRemoteListQueueHandler = h)),
		onRemoteRemoveQueueItem: captureSub((h) => (onRemoteRemoveQueueItemHandler = h)),
		onRemoteSteerQueueItem: captureSub((h) => (onRemoteSteerQueueItemHandler = h)),
		onRemoteSetQueueItemPaused: captureSub((h) => (onRemoteSetQueueItemPausedHandler = h)),
		onRemoteSetSetting: captureSub((h) => (onRemoteSetSettingHandler = h)),
		onRemoteCreateGist: captureSub((h) => (onRemoteCreateGistHandler = h)),
		onRemoteNotifyToast: captureSub((h) => (onRemoteNotifyToastHandler = h)),
		onRemoteMovement: captureSub((h) => (onRemoteMovementHandler = h)),
		onRequestMovementDesignerInspection: captureSub(
			(h) => (onRequestMovementDesignerInspectionHandler = h)
		),
		onRemoteUpdateGroupSettings: noopSub(),
		sendRemoteUpdateGroupSettingsResponse: vi.fn(),
		onRemoteDraftCommand: captureSub<NonNullable<typeof onRemoteDraftCommandHandler>>(
			(h) => (onRemoteDraftCommandHandler = h)
		),
	};

	const mockLive = {
		...window.maestro.live,
		broadcastActiveSession: vi.fn(),
	};

	const mockWeb = {
		...window.maestro.web,
		onLiteReady: vi.fn((_getReady: () => boolean) => () => {}),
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
		onRemoteFocusAiTabHandler = undefined;
		onRemoteCloseTabHandler = undefined;
		onRemoteReopenTabHandler = undefined;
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
		onRemoteSteerQueueItemHandler = undefined;
		onRemoteSetQueueItemPausedHandler = undefined;
		onRemoteNotifyToastHandler = undefined;
		onRemoteMovementHandler = undefined;
		onRequestMovementDesignerInspectionHandler = undefined;
		onRemoteCreateGistHandler = undefined;
		onRemoteSetSettingHandler = undefined;

		// Reset zustand stores so cross-test state doesn't leak.
		useSessionStore.setState({ sessions: [], initialLoadComplete: false, sessionsReadOk: false });
		useNotificationStore.setState({ toasts: [] });
		useMovementStore.setState({ items: [], dismissedItems: [] });
		useModalStore.getState().closeModal('concertoStage');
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
		vi.useRealTimers();
	});

	const createDeps = (
		overrides: {
			sessions?: Session[];
			activeSessionId?: string;
			isLiveMode?: boolean;
		} = {}
	) => {
		const sessions = overrides.sessions ?? [createMockSession()];
		for (const session of sessions) {
			if (session.agentCommands && !session.agentCommandsScope)
				session.agentCommandsScope = agentCommandScope(session);
		}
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
			themeRef: { current: mockTheme },
		};
	};

	const mountRemote = (overrides: Parameters<typeof createDeps>[0] = {}) => {
		const deps = createDeps(overrides);
		const view = renderHook(() => useRemoteIntegration(deps));
		return { deps, ...view };
	};

	const getSession = (id = 'session-1') =>
		useSessionStore.getState().sessions.find((s) => s.id === id);

	const withDispatchSpy = <T>(fn: (spy: ReturnType<typeof vi.spyOn>) => T): T => {
		const spy = vi.spyOn(window, 'dispatchEvent');
		try {
			return fn(spy);
		} finally {
			spy.mockRestore();
		}
	};

	it('reports host readiness only after initialization and a successful session read', () => {
		const deps = createDeps({ sessions: [] });
		renderHook(() => useRemoteIntegration(deps));
		const probe = mockWeb.onLiteReady.mock.calls[0][0];
		expect(probe()).toBe(false);
		act(() => useSessionStore.setState({ initialLoadComplete: true }));
		expect(probe()).toBe(false);
		act(() => useSessionStore.setState({ sessionsReadOk: true }));
		expect(probe()).toBe(true);
	});

	describe('active session broadcast', () => {
		it.each([
			{ label: 'broadcasts active session when live mode is enabled', isLiveMode: true },
			{ label: 'does not broadcast when live mode is disabled', isLiveMode: false },
		])('$label', ({ isLiveMode }) => {
			mountRemote({ isLiveMode, activeSessionId: 'session-1' });
			if (isLiveMode) {
				expect(mockLive.broadcastActiveSession).toHaveBeenCalledWith('session-1');
			} else {
				expect(mockLive.broadcastActiveSession).not.toHaveBeenCalled();
			}
		});
	});

	describe('remote command handling', () => {
		it('passes a managed existing-tab dispatch marker into the renderer send event', () => {
			withDispatchSpy((spy) => {
				mountRemote({ sessions: [createMockSession({ id: 'session-1', state: 'idle' })] });
				act(() =>
					onRemoteCommandHandler?.(
						'session-1',
						'work',
						'ai',
						'tab',
						false,
						undefined,
						true,
						undefined,
						undefined,
						'reply',
						'dispatch-id'
					)
				);
				expect(spy).toHaveBeenCalledWith(
					expect.objectContaining({
						detail: expect.objectContaining({
							tabId: 'tab',
							receiptChannel: 'reply',
							pianolaDispatchId: 'dispatch-id',
						}),
					})
				);
			});
		});

		it('carries a dispatch --routing into the maestro:remoteCommand event', () => {
			withDispatchSpy((dispatchEventSpy) => {
				mountRemote({ sessions: [createMockSession({ id: 'session-1', state: 'idle' })] });

				act(() => {
					onRemoteCommandHandler?.(
						'session-1',
						'check with @Backend',
						'ai',
						undefined,
						undefined,
						undefined,
						true,
						undefined,
						'consult-first',
						'receipt-1',
						undefined,
						'log-9'
					);
				});

				expect(dispatchEventSpy).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'maestro:remoteCommand',
						detail: expect.objectContaining({
							command: 'check with @Backend',
							mentionRouting: 'consult-first',
							receiptChannel: 'receipt-1',
							ifLastMessageId: 'log-9',
						}),
					})
				);
			});
		});

		it('dispatches maestro:remoteCommand event when command is received', () => {
			withDispatchSpy((dispatchEventSpy) => {
				const { deps } = mountRemote({
					sessions: [createMockSession({ id: 'session-1', state: 'idle' })],
				});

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
			});
		});

		it('forwards force=true so `dispatch --force` survives the IPC boundary into the renderer', () => {
			withDispatchSpy((dispatchEventSpy) => {
				mountRemote({ sessions: [createMockSession({ id: 'session-1', state: 'busy' })] });

				act(() => {
					onRemoteCommandHandler?.('session-1', 'concurrent', 'ai', undefined, true);
				});

				expect(dispatchEventSpy).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'maestro:remoteCommand',
						detail: expect.objectContaining({ force: true }),
					})
				);
			});
		});

		it('does NOT switch the active session when background=true (background dispatch)', () => {
			withDispatchSpy((dispatchEventSpy) => {
				const { deps } = mountRemote({
					sessions: [createMockSession({ id: 'session-1', state: 'idle' })],
					activeSessionId: 'other-session',
				});

				act(() => {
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

				expect(deps.setActiveSessionId).not.toHaveBeenCalled();
				expect(dispatchEventSpy).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'maestro:remoteCommand',
						detail: expect.objectContaining({ sessionId: 'session-1', command: 'quietly' }),
					})
				);
			});
		});

		it('still selects the agent for anything that is not a literal true', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			for (const value of [undefined, false, 'yes', 1, null] as unknown[]) {
				const { deps, unmount } = mountRemote({ sessions: [session] });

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
			withDispatchSpy((dispatchEventSpy) => {
				const { deps } = mountRemote({ sessions: [] });

				act(() => {
					onRemoteCommandHandler?.('nonexistent', 'test command', 'ai');
				});

				expect(deps.setActiveSessionId).not.toHaveBeenCalled();
				expect(dispatchEventSpy).not.toHaveBeenCalled();
			});
		});

		it('forwards a command at a busy agent - the busy guard is per tab, downstream', () => {
			withDispatchSpy((dispatchEventSpy) => {
				mountRemote({ sessions: [createMockSession({ id: 'session-1', state: 'busy' })] });

				act(() => {
					onRemoteCommandHandler?.('session-1', 'test command', 'ai', 'tab-1');
				});

				expect(dispatchEventSpy).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'maestro:remoteCommand',
						detail: expect.objectContaining({ sessionId: 'session-1', tabId: 'tab-1' }),
					})
				);
			});
		});

		it('rejects the delivery receipt when the session is unknown', () => {
			mountRemote({ sessions: [] });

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
			withDispatchSpy((dispatchEventSpy) => {
				mountRemote({ sessions: [createMockSession({ id: 'session-1', state: 'idle' })] });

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
			});
		});

		it.each([
			{
				label: 'syncs input mode when web provides different mode',
				activeFileTabId: null as string | null,
				checkCleared: false,
			},
			{
				label: 'clears activeFileTabId when remote command syncs to terminal mode',
				activeFileTabId: 'file-tab-1' as string | null,
				checkCleared: true,
			},
		])('$label', ({ activeFileTabId, checkCleared }) => {
			mountRemote({
				sessions: [
					createMockSession({
						id: 'session-1',
						state: 'idle',
						inputMode: 'ai',
						...(activeFileTabId ? { activeFileTabId } : {}),
					}),
				],
			});

			act(() => {
				onRemoteCommandHandler?.('session-1', 'ls -la', 'terminal');
			});

			const updated = getSession();
			expect(updated?.inputMode).toBe('terminal');
			if (checkCleared) expect(updated?.activeFileTabId).toBeNull();
		});
	});

	describe('remote mode switching', () => {
		it('updates session mode when switch mode received', () => {
			mountRemote({ sessions: [createMockSession({ id: 'session-1', inputMode: 'ai' })] });

			act(() => {
				onRemoteSwitchModeHandler?.('session-1', 'terminal');
			});

			expect(getSession()?.inputMode).toBe('terminal');
		});

		it.each([
			{
				label: 'ignores switch mode when session not found',
				sessions: [] as Session[],
				sessionId: 'nonexistent',
				mode: 'terminal' as const,
			},
			{
				label: 'ignores switch mode when session already in mode',
				sessions: [createMockSession({ id: 'session-1', inputMode: 'ai' })],
				sessionId: 'session-1',
				mode: 'ai' as const,
			},
		])('$label', ({ sessions, sessionId, mode }) => {
			mountRemote({ sessions });
			const before = useSessionStore.getState().sessions;

			act(() => {
				onRemoteSwitchModeHandler?.(sessionId, mode);
			});

			expect(useSessionStore.getState().sessions).toBe(before);
		});

		it.each([
			{
				label: 'clears activeFileTabId when switching to terminal mode',
				from: 'ai' as const,
				to: 'terminal' as const,
				expectedFileTabId: null,
			},
			{
				label: 'preserves activeFileTabId when switching to ai mode',
				from: 'terminal' as const,
				to: 'ai' as const,
				expectedFileTabId: 'file-tab-1',
			},
		])('$label', ({ from, to, expectedFileTabId }) => {
			mountRemote({
				sessions: [
					createMockSession({
						id: 'session-1',
						inputMode: from,
						activeFileTabId: 'file-tab-1',
					}),
				],
			});

			act(() => {
				onRemoteSwitchModeHandler?.('session-1', to);
			});

			const updated = getSession();
			expect(updated?.inputMode).toBe(to);
			expect(updated?.activeFileTabId).toBe(expectedFileTabId);
		});
	});

	describe('remote interrupt handling', () => {
		// Every AI tab runs its turn as `{id}-ai-{tabId}`; the bare `{id}-ai` the
		// listener used to signal is spawned by nothing, so a REST stop ended
		// nothing while writing the agent idle.
		const busyAgent = () => {
			const tabA = createMockTab({ id: 'tab-a', state: 'busy' });
			const tabB = createMockTab({ id: 'tab-b', state: 'busy' });
			return createMockSession({
				id: 'session-1',
				state: 'busy',
				busySource: 'ai',
				inputMode: 'ai',
				aiTabs: [tabA, tabB],
				activeTabId: 'tab-a',
			});
		};

		it('signals every busy tab by its per-tab process id when no tab is named', async () => {
			const deps = createDeps({ sessions: [busyAgent()] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteInterruptHandler?.('session-1', undefined, 'interrupt-reply-1');
			});

			expect(mockProcess.interrupt).toHaveBeenCalledWith('session-1-ai-tab-a');
			expect(mockProcess.interrupt).toHaveBeenCalledWith('session-1-ai-tab-b');
			expect(mockProcess.interrupt).not.toHaveBeenCalledWith('session-1-ai');
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.state).toBe('idle');
			expect(mockProcess.sendRemoteInterruptResponse).toHaveBeenCalledWith(
				'interrupt-reply-1',
				expect.objectContaining({
					success: true,
					sessionId: 'session-1',
					tabId: null,
					wasBusy: true,
					stoppedTabIds: expect.arrayContaining(['tab-a', 'tab-b']),
				})
			);
		});

		it('stops only the named tab and leaves the other turn running', async () => {
			const deps = createDeps({ sessions: [busyAgent()] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteInterruptHandler?.('session-1', 'tab-b', 'interrupt-reply-2');
			});

			expect(mockProcess.interrupt).toHaveBeenCalledWith('session-1-ai-tab-b');
			expect(mockProcess.interrupt).not.toHaveBeenCalledWith('session-1-ai-tab-a');
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.aiTabs.find((t) => t.id === 'tab-b')?.state).toBe('idle');
			expect(updated?.aiTabs.find((t) => t.id === 'tab-a')?.state).toBe('busy');
			expect(updated?.state).toBe('busy');
			expect(mockProcess.sendRemoteInterruptResponse).toHaveBeenCalledWith(
				'interrupt-reply-2',
				expect.objectContaining({ success: true, tabId: 'tab-b', stoppedTabIds: ['tab-b'] })
			);
		});

		it('answers AGENT_NOT_FOUND without signalling anything', async () => {
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteInterruptHandler?.('nonexistent', undefined, 'interrupt-reply-3');
			});

			expect(mockProcess.interrupt).not.toHaveBeenCalled();
			expect(mockProcess.sendRemoteInterruptResponse).toHaveBeenCalledWith(
				'interrupt-reply-3',
				expect.objectContaining({ success: false, code: 'AGENT_NOT_FOUND' })
			);
		});

		it('reports an idle agent as nothing to stop', async () => {
			const session = createMockSession({ id: 'session-1', state: 'idle', inputMode: 'ai' });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteInterruptHandler?.('session-1', undefined, 'interrupt-reply-4');
			});

			expect(mockProcess.interrupt).not.toHaveBeenCalled();
			expect(mockProcess.sendRemoteInterruptResponse).toHaveBeenCalledWith(
				'interrupt-reply-4',
				expect.objectContaining({ success: true, wasBusy: false, interrupted: false })
			);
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

		it('reveals a hidden tab when explicitly selecting its session and tab', () => {
			const visible = createMockTab({ id: 'visible' });
			const hidden = createMockTab({ id: 'triage', hidden: true });
			const otherHidden = createMockTab({ id: 'consult', hidden: true });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [visible, hidden, otherHidden],
				activeTabId: visible.id,
				unifiedTabOrder: [visible, hidden, otherHidden].map((tab) => ({
					type: 'ai' as const,
					id: tab.id,
				})),
			});
			const deps = createDeps({ sessions: [session] });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectSessionHandler?.(session.id, hidden.id);
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(deps.setActiveSessionId).toHaveBeenCalledWith(session.id);
			expect(updated.activeTabId).toBe(hidden.id);
			expect(updated.aiTabs.find((tab) => tab.id === hidden.id)?.hidden).toBe(false);
			expect(updated.aiTabs.find((tab) => tab.id === otherHidden.id)).toBe(otherHidden);
			expect(buildUnifiedTabs(updated).map((tab) => tab.id)).toEqual([visible.id, hidden.id]);
		});

		it('ignores session selection when session not found', () => {
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectSessionHandler?.('nonexistent');
			});

			expect(deps.setActiveSessionId).not.toHaveBeenCalled();
		});

		it('keeps the current tab when selecting an unknown tab', () => {
			const session = createMockSession({
				id: 'session-1',
				inputMode: 'terminal',
				activeTerminalTabId: 'terminal-1',
			});
			const deps = createDeps({ sessions: [session] });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectSessionHandler?.(session.id, 'missing-tab');
			});

			expect(useSessionStore.getState().sessions[0]).toBe(session);
		});
	});

	describe('remote tab selection', () => {
		it('reveals a hidden tab on explicit selection', () => {
			const visible = createMockTab({ id: 'visible' });
			const hidden = createMockTab({ id: 'triage', hidden: true });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [visible, hidden],
				activeTabId: visible.id,
				unifiedTabOrder: [
					{ type: 'ai', id: visible.id },
					{ type: 'ai', id: hidden.id },
				],
			});
			const deps = createDeps({ sessions: [session] });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.(session.id, hidden.id);
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.activeTabId).toBe(hidden.id);
			expect(updated.aiTabs.find((tab) => tab.id === hidden.id)?.hidden).toBe(false);
			expect(buildUnifiedTabs(updated).map((tab) => tab.id)).toEqual([visible.id, hidden.id]);
		});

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

		it('keeps hidden tabs hidden and preserves selection during inventory sync', () => {
			const visible = createMockTab({ id: 'visible' });
			const hidden = createMockTab({ id: 'triage', hidden: true });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [visible, hidden],
				activeTabId: visible.id,
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.(session.id, hidden.id, [
					{ ...visible, agentSessionId: null, name: null },
					{ ...hidden, agentSessionId: null, name: null },
				]);
			});

			const state = useSessionStore.getState();
			expect(deps.setActiveSessionId).not.toHaveBeenCalled();
			expect(state.activeSessionId).toBe('other-session');
			expect(state.sessions[0].activeTabId).toBe(visible.id);
			expect(state.sessions[0].aiTabs.find((tab) => tab.id === hidden.id)?.hidden).toBe(true);
		});

		// The desktop's inventory names each tab's `hidden`: a consult it revealed shows here, and a
		// new consult arrives with no chip, as on the desktop.
		it('takes each tab hidden or shown as the desktop inventory says', () => {
			const visible = createMockTab({ id: 'visible' });
			const consult = createMockTab({ id: 'consult', hidden: true });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [visible, consult],
				activeTabId: visible.id,
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-1' });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.(session.id, visible.id, [
					{ ...visible, agentSessionId: null, name: null, hidden: false },
					{ ...consult, agentSessionId: null, name: null, hidden: false },
					{
						...createMockTab({ id: 'new-consult' }),
						agentSessionId: null,
						name: null,
						hidden: true,
					},
				]);
			});

			const tabs = useSessionStore.getState().sessions[0].aiTabs;
			expect(tabs.find((tab) => tab.id === 'consult')?.hidden).not.toBe(true);
			expect(tabs.find((tab) => tab.id === 'new-consult')?.hidden).toBe(true);
		});

		// The snapshot carries tab states only, and the Left Bar dot and the
		// Thinking pill read the AGENT's. A phone drew a tab mid-turn under a
		// green "Ready" agent until something else happened to set it.
		it('derives the agent state from the tab states the snapshot carries', () => {
			const tab = createMockTab({ id: 'tab-1', state: 'idle' });
			const session = createMockSession({
				id: 'session-1',
				state: 'idle',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'session-1' });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteSelectTabHandler?.('session-1', 'tab-1', [
					{ ...tab, state: 'busy', thinkingStartTime: 1234 },
				]);
			});
			let updated = useSessionStore.getState().sessions[0];
			expect(updated.state).toBe('busy');
			expect(updated.busySource).toBe('ai');

			act(() => {
				onRemoteSelectTabHandler?.('session-1', 'tab-1', [{ ...tab, state: 'idle' }]);
			});
			updated = useSessionStore.getState().sessions[0];
			expect(updated.state).toBe('idle');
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
						inputValue: 'private desktop draft',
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
				inputValue: '',
				logs: [],
				stagedImages: [],
				saveToHistory: true,
				showThinking: 'off',
			});
			expect(updated?.deferredContent?.tabIds).toEqual(['tab-2']);
			expect(updated?.activeTabId).toBe('tab-1');
			expect(updated?.unifiedTabOrder).toEqual([
				{ type: 'ai', id: 'tab-1' },
				{ type: 'ai', id: 'tab-2' },
			]);
		});

		// A tab closed or snoozed mid-turn in the browser is parked there, and comes back open while the
		// desktop still has it. The desktop's tab is the one that counts, and its rows load from there.
		it('drops the parked copy of a tab the desktop still has open', () => {
			const host = createMockTab({ id: 'host' });
			const parked = createMockTab({
				id: 'parked',
				state: 'busy',
				thinkingStartTime: 5,
				logs: [{ id: 'reply', timestamp: 1, source: 'stdout', text: 'par' }],
			});
			const gone = createMockTab({ id: 'gone', state: 'busy' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [host],
				activeTabId: host.id,
				orphanedThinkingTabs: [parked, gone],
			});
			const deps = createDeps({ sessions: [session], activeSessionId: session.id });
			renderHook(() => useRemoteIntegration(deps));
			act(() =>
				onRemoteSelectTabHandler?.(session.id, host.id, [host, createMockTab({ id: 'parked' })])
			);

			const updated = useSessionStore.getState().sessions.find((s) => s.id === session.id)!;
			expect(updated.aiTabs.map((tab) => [tab.id, tab.state])).toEqual([
				['host', 'idle'],
				['parked', 'idle'],
			]);
			expect(updated.deferredContent?.tabIds).toEqual(['parked']);
			expect(updated.orphanedThinkingTabs?.map((tab) => tab.id)).toEqual(['gone']);
		});

		it('preserves a client-only active wizard when the host inventory omits it', () => {
			const host = createMockTab({ id: 'host' });
			const wizard = createMockTab({
				id: 'local-wizard',
				inputValue: 'unfinished draft',
				wizardState: {
					isActive: true,
					conversationHistory: [{ role: 'user', text: 'unfinished wizard' }],
				} as AITab['wizardState'],
			});
			const stale = createMockTab({ id: 'removed-on-host' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [host, wizard, stale],
				activeTabId: wizard.id,
				unifiedTabOrder: [
					{ type: 'ai', id: wizard.id },
					{ type: 'ai', id: host.id },
					{ type: 'ai', id: stale.id },
				],
			});
			const deps = createDeps({ sessions: [session], activeSessionId: session.id });
			renderHook(() => useRemoteIntegration(deps));
			act(() =>
				onRemoteSelectTabHandler?.(session.id, host.id, [{ ...host, name: 'Renamed on host' }])
			);
			const current = useSessionStore.getState().sessions[0];
			expect(current.aiTabs.map((tab) => tab.id)).toEqual([host.id, wizard.id]);
			expect(current.aiTabs.find((tab) => tab.id === wizard.id)).toEqual(wizard);
			expect(current.activeTabId).toBe(wizard.id);
			expect(current.unifiedTabOrder).toEqual([
				{ type: 'ai', id: wizard.id },
				{ type: 'ai', id: host.id },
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

	describe('remote focus AI tab', () => {
		// A Cappella's spoken recall lands here. It answers on a response channel
		// because the caller narrates the result out loud, and main cannot see
		// whether the tab was focused, woken out of a snooze, or reopened.
		it('focuses an open tab and reports what that took', () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockAITab({ id: 'tab-1' })],
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteFocusAiTabHandler?.('session-1', 'tab-1', 'chan-1');
			});

			expect(deps.setActiveSessionId).toHaveBeenCalledWith('session-1');
			expect(mockProcess.sendRemoteFocusAiTabResponse).toHaveBeenCalledWith('chan-1', {
				ok: true,
				tabId: 'tab-1',
				action: 'focused',
			});
		});

		it('wakes a snoozed tab rather than landing on a tab that is not on screen', () => {
			const snoozedTab = createMockAITab({ id: 'tab-snoozed' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockAITab({ id: 'tab-1' })],
				snoozedTabs: [
					{
						// `type` is the discriminant on the snooze union - a snooze can
						// now hold a file, browser, terminal, or whole group, and the
						// wake path switches on it. Omitting it leaves the entry
						// matching no branch, so the tab reads as simply not there.
						type: 'ai',
						id: 'snooze-1',
						tab: snoozedTab,
						unifiedIndex: 0,
						snoozedAt: 1,
						wakeAt: Date.now() + 100_000,
					},
				],
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteFocusAiTabHandler?.('session-1', 'tab-snoozed', 'chan-1');
			});

			expect(mockProcess.sendRemoteFocusAiTabResponse).toHaveBeenCalledWith('chan-1', {
				ok: true,
				tabId: 'tab-snoozed',
				action: 'woke',
			});
		});

		it('says so rather than silently landing somewhere else when the tab is gone', () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockAITab({ id: 'tab-1' })],
			});
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteFocusAiTabHandler?.('session-1', 'tab-gone', 'chan-1');
			});

			expect(mockProcess.sendRemoteFocusAiTabResponse).toHaveBeenCalledWith('chan-1', {
				ok: false,
				reason: 'tab-not-found',
			});
		});
	});

	describe('remote new tab under a requested id (R15)', () => {
		it('takes the id a Federation client drew the tab under, and makes no second tab when that id is taken (R25)', () => {
			const session = createMockSession({ id: 'session-1' });
			const takenId = session.aiTabs[0].id;
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			act(() => {
				onRemoteNewTabHandler?.('session-1', 'chan-1', true, 'drawn-here-1');
			});
			expect(mockProcess.sendRemoteNewTabResponse).toHaveBeenCalledWith('chan-1', {
				tabId: 'drawn-here-1',
			});

			const count = useSessionStore.getState().sessions[0].aiTabs.length;
			// The same request again (its answer was lost), and an id a tab already has: the tab
			// under that id is answered, and no second tab is made.
			act(() => {
				onRemoteNewTabHandler?.('session-1', 'chan-2', true, 'drawn-here-1');
				onRemoteNewTabHandler?.('session-1', 'chan-3', true, takenId);
			});
			const tabs = useSessionStore.getState().sessions[0].aiTabs;
			expect(tabs).toHaveLength(count);
			expect(tabs.filter((tab) => tab.id === takenId)).toHaveLength(1);
			expect(tabs.filter((tab) => tab.id === 'drawn-here-1')).toHaveLength(1);
			expect(mockProcess.sendRemoteNewTabResponse).toHaveBeenCalledWith('chan-2', {
				tabId: 'drawn-here-1',
			});
			expect(mockProcess.sendRemoteNewTabResponse).toHaveBeenCalledWith('chan-3', {
				tabId: takenId,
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
			// Only a mid-turn tab can claim a delegation (resolveDelegationSourceTab).
			const callerTab = createMockTab({ id: 'caller-tab', logs: [], state: 'busy' });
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
		describe('Grok new-tab command producer', () => {
			beforeEach(() => {
				window.maestro.agents = {
					...window.maestro.agents,
					getConfig: vi.fn().mockResolvedValue({}),
					discoverSlashCommands: vi.fn().mockResolvedValue({
						status: 'discovered',
						commands: [{ name: 'advertised', description: 'Native action', kind: 'skill' }],
						binding: {
							route: 'grok-acp',
							sessionId: 'existing-native',
							agentVersion: '1.0.70',
							processGeneration: 'process-a',
							configGeneration: 'config-a',
							catalogRevision: 1,
							observedAt: Date.now(),
						},
					}),
				};
			});

			it.each(
				(['idle', 'busy'] as const).flatMap((state) =>
					['/persisted', '/advertised', '/login', '/unknown'].map((command) => ({ state, command }))
				)
			)(
				'refuses $command on a $state agent before creating or borrowing a conversation',
				async ({ state, command }) => {
					const tab = createMockTab({ id: 'existing-tab', agentSessionId: 'existing-native' });
					const session = createMockSession({
						id: 'grok-agent',
						toolType: 'grok',
						state,
						aiTabs: [tab],
						activeTabId: tab.id,
						agentCommands: [
							{ command: '/persisted', description: 'Old body', prompt: 'Never expand me' },
						],
					});
					const deps = createDeps({ sessions: [session], activeSessionId: 'other-agent' });
					const dispatch = vi.spyOn(window, 'dispatchEvent');
					try {
						renderHook(() => useRemoteIntegration(deps));
						await act(async () => {
							onRemoteNewAITabWithPromptHandler?.(
								session.id,
								`  ${command}\tprivate arguments`,
								'grok-refused',
								true
							);
						});
						expect(
							mockProcess.sendRemoteNewAITabWithPromptResponse
						).toHaveBeenCalledExactlyOnceWith('grok-refused', {
							success: false,
							error:
								'Grok native slash commands require discovery for this conversation. No command was sent.',
						});
						expect(useSessionStore.getState().sessions[0]).toBe(session);
						expect(session.aiTabs).toEqual([tab]);
						expect(session.executionQueue).toHaveLength(0);
						expect(window.maestro.agents.discoverSlashCommands).not.toHaveBeenCalled();
						expect(window.maestro.process.spawn).not.toHaveBeenCalled();
						expect(dispatch).not.toHaveBeenCalledWith(
							expect.objectContaining({ type: 'maestro:remoteCommand' })
						);
						expect(deps.setActiveSessionId).not.toHaveBeenCalled();
					} finally {
						dispatch.mockRestore();
					}
				}
			);

			it.each(
				(['idle', 'busy'] as const).flatMap((state) =>
					(
						[
							['customAICommandsRef', '', '\t'],
							['speckitCommandsRef', 'Spec $ARGUMENTS', '\n'],
							['openspecCommandsRef', 'Open $ARGUMENTS', ' '],
							['bmadCommandsRef', 'BMAD $ARGUMENTS', '\t'],
						] as const
					).map(([source, prompt, separator]) => ({ state, source, prompt, separator }))
				)
			)(
				'queues $source on a $state Grok agent with literal arguments and a fresh native identity',
				async ({ state, source, prompt, separator }) => {
					const tab = createMockTab({
						id: 'existing-tab',
						agentSessionId: 'existing-native',
						nativeSessionBinding: {
							version: 1,
							state: 'bound',
							provider: 'grok',
							nativeSessionId: 'existing-native',
							accountRef: 'grok:fixture-account-a',
							host: { kind: 'local', identity: 'fixture-host-a' },
							cwd: '/fixtures/project',
						},
					});
					const session = createMockSession({
						id: 'grok-agent',
						toolType: 'grok',
						state,
						aiTabs: [tab],
						activeTabId: tab.id,
						agentSessionId: 'legacy-native',
						customEnvVars: { GROK_HOME: '/fixtures/account-a' },
						agentCommands: [
							{
								command: '/advertised',
								description: 'Native collision',
								prompt: 'Never expand native',
							},
						],
					});
					const macro = { command: '/advertised', description: 'Explicit macro', prompt };
					const deps = {
						...createDeps({ sessions: [session], activeSessionId: 'other-agent' }),
						[source]: { current: [macro] },
					};
					const args = '$& $$ $` $\' {{AGENT_NAME}} "quoted"\nnext';
					const dispatch = vi.spyOn(window, 'dispatchEvent');
					try {
						renderHook(() => useRemoteIntegration(deps));
						await act(async () => {
							onRemoteNewAITabWithPromptHandler?.(
								session.id,
								` /advertised${separator}${args} `,
								'grok-queued',
								true,
								true
							);
						});
						const updated = useSessionStore.getState().sessions[0];
						const created = updated.aiTabs.at(-1)!;
						expect(updated.aiTabs).toHaveLength(2);
						expect(created.id).not.toBe(tab.id);
						expect(created).toMatchObject({ agentSessionId: null, logs: [], hidden: true });
						expect(created.nativeSessionBinding).toBeUndefined();
						expect(updated.aiTabs[0]).toBe(tab);
						expect(updated.activeTabId).toBe(tab.id);
						expect(updated.customEnvVars).toEqual(session.customEnvVars);
						expect(updated.executionQueue).toHaveLength(1);
						expect(updated.executionQueue[0]).toMatchObject({
							type: 'command',
							command: '/advertised',
							commandArgs: args,
							tabId: created.id,
							commandScope: { provider: 'grok' },
						});
						expect(updated.executionQueue[0].text).toBeUndefined();
						expect(macro.prompt).toBe(prompt);
						expect(
							mockProcess.sendRemoteNewAITabWithPromptResponse
						).toHaveBeenCalledExactlyOnceWith('grok-queued', {
							success: true,
							tabId: created.id,
							queued: true,
						});
						expect(window.maestro.agents.discoverSlashCommands).not.toHaveBeenCalled();
						expect(window.maestro.process.spawn).not.toHaveBeenCalled();
						expect(dispatch).not.toHaveBeenCalledWith(
							expect.objectContaining({ type: 'maestro:remoteCommand' })
						);
						expect(deps.setActiveSessionId).not.toHaveBeenCalled();
					} finally {
						dispatch.mockRestore();
					}
				}
			);

			it.each(['removed tab', 'switched provider'] as const)(
				'reports a failed delivery when creation synchronously encounters a %s',
				(change) => {
					const session = createMockSession({ id: 'grok-agent', toolType: 'grok' });
					const deps = {
						...createDeps({ sessions: [session] }),
						customAICommandsRef: {
							current: [{ command: '/macro', description: 'Macro', prompt: 'Work' }],
						},
					};
					const dispatch = vi.spyOn(window, 'dispatchEvent');
					let createdId: string | undefined;
					const unsubscribe = useSessionStore.subscribe(({ sessions }) => {
						const current = sessions[0];
						if (createdId || current.aiTabs.length !== 2) return;
						createdId = current.aiTabs.at(-1)!.id;
						useSessionStore.setState({
							sessions: [
								{
									...current,
									...(change === 'removed tab'
										? { aiTabs: [current.aiTabs[0]] }
										: { toolType: 'codex' as const }),
								},
							],
						});
					});
					try {
						renderHook(() => useRemoteIntegration(deps));
						act(() => {
							onRemoteNewAITabWithPromptHandler?.(
								session.id,
								'/macro literal',
								'grok-changed',
								true
							);
						});
						expect(createdId).toBeDefined();
						expect(
							mockProcess.sendRemoteNewAITabWithPromptResponse
						).toHaveBeenCalledExactlyOnceWith('grok-changed', {
							success: false,
							tabId: createdId,
							error: 'The new tab target changed before the prompt could be delivered',
						});
						expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(0);
						expect(window.maestro.process.spawn).not.toHaveBeenCalled();
						expect(dispatch).not.toHaveBeenCalledWith(
							expect.objectContaining({ type: 'maestro:remoteCommand' })
						);
						expect(deps.setActiveSessionId).not.toHaveBeenCalled();
					} finally {
						unsubscribe();
						dispatch.mockRestore();
					}
				}
			);
		});

		it('refuses supervised mention routing before creating or releasing a tab', async () => {
			const deps = createDeps({ sessions: [createMockSession({ id: 'session-1' })] });
			vi.mocked(planCrossAgentMentions).mockReturnValueOnce({ suppressLocal: true } as never);
			renderHook(() => useRemoteIntegration(deps));
			const before = useSessionStore.getState().sessions[0].aiTabs.length;
			await act(async () => {
				await onRemoteNewAITabWithPromptHandler?.(
					'session-1',
					'@Peer inspect',
					'mention-refused',
					true,
					false,
					undefined,
					undefined,
					{ phase: 'release', dispatchId: 'held-mention', tabId: 'held-tab' }
				);
			});
			expect(window.maestro.process.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith(
				'mention-refused',
				{ success: false, error: 'DispatchMentionRoutingUnavailable' }
			);
			expect(useSessionStore.getState().sessions[0].aiTabs).toHaveLength(before);
		});

		it('prepares and persists an empty exact tab, then releases once without moving focus', async () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');
			const persist = vi.spyOn(window.maestro.sessions, 'setMany').mockResolvedValue(true);
			renderHook(() => useRemoteIntegration(deps));
			const control = { phase: 'prepare' as const, dispatchId: 'host-dispatch', tabId: 'host-tab' };
			await act(async () => {
				await onRemoteNewAITabWithPromptHandler?.(
					'session-1',
					'',
					'prepare',
					true,
					false,
					undefined,
					undefined,
					control
				);
			});
			expect(persist).toHaveBeenCalledOnce();
			expect(
				useSessionStore.getState().sessions[0].aiTabs.find((t) => t.id === 'host-tab')?.logs
			).toEqual([]);
			expect(
				dispatchEventSpy.mock.calls.some(([event]) => event.type === 'maestro:remoteCommand')
			).toBe(false);
			expect(mockProcess.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith('prepare', {
				success: true,
				tabId: 'host-tab',
			});
			await act(async () => {
				await onRemoteNewAITabWithPromptHandler?.(
					'session-1',
					'Hello',
					'release',
					true,
					false,
					undefined,
					undefined,
					{ ...control, phase: 'release' }
				);
			});
			await act(async () => {
				await onRemoteNewAITabWithPromptHandler?.(
					'session-1',
					'Hello',
					'duplicate',
					true,
					false,
					undefined,
					undefined,
					{ ...control, phase: 'release' }
				);
			});
			expect(
				dispatchEventSpy.mock.calls.filter(([event]) => event.type === 'maestro:remoteCommand')
			).toHaveLength(1);
			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({
						tabId: 'host-tab',
						pianolaDispatchId: 'host-dispatch',
					}),
				})
			);
			expect(useSessionStore.getState().activeSessionId).toBe('other-session');
		});
		it('refuses a managed release while the agent is coming home, and keeps it retryable (#2199)', async () => {
			const session = createMockSession({
				id: 'session-1',
				state: 'idle',
				liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
			} as Partial<Session>);
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');
			vi.spyOn(window.maestro.sessions, 'setMany').mockResolvedValue(true);
			renderHook(() => useRemoteIntegration(deps));
			const control = { phase: 'prepare' as const, dispatchId: 'come-home', tabId: 'host-tab' };
			const send = (channel: string, phase: 'prepare' | 'release') =>
				act(async () => {
					await onRemoteNewAITabWithPromptHandler?.(
						'session-1',
						phase === 'prepare' ? '' : 'Hello',
						channel,
						true,
						false,
						undefined,
						undefined,
						{ ...control, phase }
					);
				});
			const remoteCommands = () =>
				dispatchEventSpy.mock.calls.filter(([event]) => event.type === 'maestro:remoteCommand');
			await send('prepare', 'prepare');
			await send('held', 'release');
			expect(mockProcess.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith('held', {
				success: false,
				error: 'DispatchTargetUnavailable',
			});
			expect(remoteCommands()).toHaveLength(0);
			// Home: the same release goes through, it was never recorded as released.
			act(() => {
				useSessionStore.setState({
					sessions: useSessionStore
						.getState()
						.sessions.map((s) => ({ ...s, liftedTo: undefined }) as Session),
				});
			});
			await send('home', 'release');
			expect(mockProcess.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith('home', {
				success: true,
				tabId: 'host-tab',
			});
			expect(remoteCommands()).toHaveLength(1);
		});
		it('keeps a prepared tab empty when persistence fails', async () => {
			const deps = createDeps({ sessions: [createMockSession({ id: 'session-1' })] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');
			vi.spyOn(window.maestro.sessions, 'setMany').mockResolvedValue(false);
			renderHook(() => useRemoteIntegration(deps));
			await act(async () => {
				await onRemoteNewAITabWithPromptHandler?.(
					'session-1',
					'',
					'prepare-failed',
					true,
					false,
					undefined,
					undefined,
					{ phase: 'prepare', dispatchId: 'host-dispatch', tabId: 'host-tab' }
				);
			});
			expect(mockProcess.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith(
				'prepare-failed',
				{ success: false, error: 'DispatchTabPersistenceFailed' }
			);
			expect(
				dispatchEventSpy.mock.calls.some(([event]) => event.type === 'maestro:remoteCommand')
			).toBe(false);
		});

		it.each(['idle', 'busy'] as const)(
			'creates a visible background tab on a %s agent without moving the view',
			(state) => {
				const session = createMockSession({
					id: 'session-1',
					state,
					inputMode: 'terminal',
					activeFileTabId: 'file-1',
					activeBrowserTabId: 'browser-1',
					activeTerminalTabId: 'terminal-1',
				});
				const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });
				renderHook(() => useRemoteIntegration(deps));

				act(() => {
					onRemoteNewAITabWithPromptHandler?.('session-1', 'Hello', 'chan-visible', true, false);
				});

				const updated = useSessionStore.getState().sessions[0];
				const newTab = updated.aiTabs.at(-1)!;
				expect(newTab.hidden).not.toBe(true);
				expect(buildUnifiedTabs(updated).map((tab) => tab.id)).toContain(newTab.id);
				expect(updated.unifiedTabOrder).toContainEqual({ type: 'ai', id: newTab.id });
				expect(updated).toMatchObject({
					activeTabId: session.activeTabId,
					activeFileTabId: 'file-1',
					activeBrowserTabId: 'browser-1',
					activeTerminalTabId: 'terminal-1',
					inputMode: 'terminal',
				});
				expect(useSessionStore.getState().activeSessionId).toBe('other-session');
				expect(deps.setActiveSessionId).not.toHaveBeenCalled();
				// A fresh tab runs its own turn beside a busy one; nothing is queued.
				expect(updated.executionQueue).toHaveLength(0);
			}
		);

		it.each([
			{
				label: 'forwards a dispatch --routing to the remote-command path on a busy agent',
				state: 'busy' as const,
				prompt: 'then tell @Reviewer',
				channel: 'chan-route',
				routing: 'parallel' as const,
				checkQueueEmpty: true,
			},
			{
				label: 'forwards a dispatch --routing to the remote-command path on an idle agent',
				state: 'idle' as const,
				prompt: '@Reviewer look',
				channel: 'chan-route-idle',
				routing: 'only' as const,
				checkQueueEmpty: false,
			},
		])('$label', ({ state, prompt, channel, routing, checkQueueEmpty }) => {
			withDispatchSpy((dispatchEventSpy) => {
				mountRemote({
					sessions: [createMockSession({ id: 'session-1', state, executionQueue: [] })],
				});

				act(() => {
					onRemoteNewAITabWithPromptHandler?.(
						'session-1',
						prompt,
						channel,
						true,
						true,
						undefined,
						routing
					);
				});

				const updated = useSessionStore.getState().sessions[0];
				if (checkQueueEmpty) expect(updated.executionQueue).toHaveLength(0);
				expect(dispatchEventSpy).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'maestro:remoteCommand',
						detail: expect.objectContaining({
							command: prompt,
							tabId: updated.aiTabs.at(-1)!.id,
							mentionRouting: routing,
						}),
					})
				);
			});
		});

		it('refuses terminal targets before creating a tab', () => {
			const session = createMockSession({ id: 'terminal-agent', toolType: 'terminal' });
			const deps = createDeps({ sessions: [session] });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('terminal-agent', '/triage', 'chan-terminal', true);
			});

			expect(useSessionStore.getState().sessions[0]).toBe(session);
			expect(deps.setActiveSessionId).not.toHaveBeenCalled();
			expect(mockProcess.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith(
				'chan-terminal',
				{ success: false, error: expect.stringContaining('terminal') }
			);
		});

		it('drains an idle project command into its background tab with arguments expanded', async () => {
			const session = createMockSession({
				id: 'session-1',
				state: 'idle',
				isGitRepo: false,
				agentCommands: [
					{ command: '/triage', description: 'Triage issues', prompt: 'Triage $ARGUMENTS' },
				],
			});
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });
			useSessionStore.setState({ sessionsLoaded: true });
			vi.mocked(window.maestro.agents.get).mockResolvedValueOnce({
				command: 'claude',
				args: [],
			} as Awaited<ReturnType<typeof window.maestro.agents.get>>);
			const { unmount } = renderHook(() => {
				useRemoteIntegration(deps);
				useQueueProcessing({
					conductorProfile: '',
					customAICommandsRef: { current: [] },
					speckitCommandsRef: { current: [] },
					openspecCommandsRef: { current: [] },
				});
			});

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('session-1', '/triage issue 123', 'chan-drain', true);
			});
			const created = useSessionStore.getState().sessions[0];
			const newTabId = created.aiTabs[created.aiTabs.length - 1].id;

			await waitFor(() =>
				expect(window.maestro.process.spawn).toHaveBeenCalledWith(
					expect.objectContaining({
						sessionId: `session-1-ai-${newTabId}`,
						prompt: 'Triage issue 123',
					})
				)
			);
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.activeTabId).toBe(session.activeTabId);
			expect(updated.executionQueue).toHaveLength(0);
			expect(updated.aiTabs.find((tab) => tab.id === newTabId)?.logs[0]).toMatchObject({
				aiCommand: { command: '/triage' },
				text: 'Triage issue 123',
			});
			unmount();
			useSessionStore.setState({ sessionsLoaded: false });
		});

		it.each(['idle', 'busy'] as const)(
			'queues project slash commands with arguments on a %s agent without changing focus',
			(state) => {
				const session = createMockSession({
					id: 'session-1',
					state,
					agentCommands: [
						{ command: '/triage', description: 'Triage issues', prompt: 'Triage $ARGUMENTS' },
					],
				});
				const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });
				renderHook(() => useRemoteIntegration(deps));

				act(() => {
					onRemoteNewAITabWithPromptHandler?.('session-1', '/triage issue 123', 'chan-slash', true);
				});

				const updated = useSessionStore.getState().sessions[0];
				const newTab = updated.aiTabs[updated.aiTabs.length - 1];
				expect(updated.executionQueue).toHaveLength(1);
				expect(updated.executionQueue[0]).toMatchObject({
					type: 'command',
					command: '/triage',
					commandArgs: 'issue 123',
					tabId: newTab.id,
				});
				expect(updated.activeTabId).toBe(session.activeTabId);
				expect(updated.unifiedTabOrder).toContainEqual({ type: 'ai', id: newTab.id });
				expect(deps.setActiveSessionId).not.toHaveBeenCalled();
				expect(mockProcess.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith(
					'chan-slash',
					{ success: true, tabId: newTab.id, queued: true }
				);
			}
		);

		it.each(['idle', 'busy'] as const)('queues custom slash commands on a %s agent', (state) => {
			const session = createMockSession({ id: 'session-1', state });
			const deps = {
				...createDeps({ sessions: [session] }),
				customAICommandsRef: {
					current: [{ command: '/triage', description: 'Triage', prompt: 'Triage $ARGUMENTS' }],
				},
			};
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('session-1', '/triage 123', 'chan-custom', true);
			});

			expect(useSessionStore.getState().sessions[0].executionQueue[0]).toMatchObject({
				type: 'command',
				command: '/triage',
				commandArgs: '123',
			});
		});

		it('forwards provider commands without a prompt as literal input on an idle agent', () => {
			const session = createMockSession({
				id: 'session-1',
				state: 'idle',
				agentCommands: [{ command: '/compact', description: 'Compact context', prompt: '' }],
			});
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('session-1', '/compact', 'chan-native', true);
			});

			expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(0);
			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({ command: '/compact', literalPrompt: true }),
				})
			);
			dispatchEventSpy.mockRestore();
		});

		it.each(['/compact', '/unknown'])(
			'forwards %s as literal input into the new tab even when the agent is busy',
			(command) => {
				const session = createMockSession({
					id: 'session-1',
					state: 'busy',
					agentCommands: [{ command: '/compact', description: 'Compact context', prompt: '' }],
				});
				const deps = createDeps({ sessions: [session] });
				const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');
				renderHook(() => useRemoteIntegration(deps));

				act(() => {
					onRemoteNewAITabWithPromptHandler?.('session-1', command, 'chan-literal', true);
				});

				expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(0);
				expect(dispatchEventSpy).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'maestro:remoteCommand',
						detail: expect.objectContaining({ command, literalPrompt: true }),
					})
				);
				dispatchEventSpy.mockRestore();
			}
		);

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
			// Not hidden unless the caller asked: `tab new --prompt` sends no flag.
			expect(updated?.aiTabs.at(-1)?.hidden).toBeUndefined();
			expect(buildUnifiedTabs(updated!).map((tab) => tab.id)).toContain(updated!.aiTabs.at(-1)!.id);

			dispatchEventSpy.mockRestore();
		});

		it('creates a hidden tab for a hidden background dispatch (the dispatch --new-tab default)', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const originalActiveTabId = session.activeTabId;
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('session-1', 'Hello', 'chan-hidden', true, true);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			const created = updated?.aiTabs.at(-1);
			expect(created?.hidden).toBe(true);
			expect(buildUnifiedTabs(updated!).map((tab) => tab.id)).not.toContain(created?.id);
			expect(deps.setActiveSessionId).not.toHaveBeenCalled();
			expect(updated?.activeTabId).toBe(originalActiveTabId);
			// The prompt still runs in the hidden tab.
			expect(dispatchEventSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({ tabId: created?.id }),
				})
			);

			dispatchEventSpy.mockRestore();
		});

		it('creates a quiet, History-saving hidden tab for a callback main opens', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.(
					'session-1',
					'[Maestro dispatch callback]',
					'chan-quiet',
					true,
					true,
					undefined,
					undefined,
					undefined,
					true
				);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			const created = updated?.aiTabs.at(-1);
			expect(created).toMatchObject({ hidden: true, quietCompletion: true, saveToHistory: true });
			expect(created?.hasUnread).toBeFalsy();
			expect(buildUnifiedTabs(updated!).map((tab) => tab.id)).not.toContain(created?.id);
			expect(deps.setActiveSessionId).not.toHaveBeenCalled();
		});

		it('keeps an ordinary hidden dispatch tab loud (its toast is how it is found)', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('session-1', 'Hello', 'chan-loud', true, true);
			});

			const created = useSessionStore
				.getState()
				.sessions.find((s) => s.id === 'session-1')
				?.aiTabs.at(-1);
			expect(created?.hidden).toBe(true);
			expect(created?.quietCompletion).toBeUndefined();
		});

		it('ignores hidden on a foreground dispatch (--focus)', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const deps = createDeps({ sessions: [session], activeSessionId: 'other-session' });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('session-1', 'Hello', 'chan-fg', false, true);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			const created = updated?.aiTabs.at(-1);
			expect(created?.hidden).toBeUndefined();
			expect(updated?.activeTabId).toBe(created?.id);
		});
	});

	// `maestro-cli dispatch` admits a delegation in the CLI and sends the place in
	// the consult chain the delegated turn takes. Whichever way the prompt reaches
	// a spawn (now, or from the queue), the chain has to reach it too.
	describe('the consult chain of a CLI dispatch', () => {
		const chain = { chainId: 'chain-a', depth: 2 };

		/** The detail of the one `maestro:remoteCommand` event a handler fired. */
		const remoteCommandDetail = (spy: ReturnType<typeof vi.spyOn>) =>
			spy.mock.calls
				.map(([event]) => event as CustomEvent)
				.find((event) => event.type === 'maestro:remoteCommand')?.detail;

		it('hands a plain dispatch its chain, and keeps the receipt channel after it', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCommandHandler?.(
					'session-1',
					'Take this over',
					'ai',
					undefined,
					undefined,
					undefined,
					true,
					chain,
					undefined,
					'receipt-chain'
				);
			});

			expect(remoteCommandDetail(dispatchEventSpy)).toMatchObject({
				sessionId: 'session-1',
				consultChain: chain,
				receiptChannel: 'receipt-chain',
			});

			dispatchEventSpy.mockRestore();
		});

		it('adds no chain to a command that carries none', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCommandHandler?.('session-1', 'test command', 'ai');
			});

			expect(remoteCommandDetail(dispatchEventSpy)).not.toHaveProperty('consultChain');

			dispatchEventSpy.mockRestore();
		});

		it('hands --new-tab its chain when the agent is idle', () => {
			const session = createMockSession({ id: 'session-1', state: 'idle' });
			const deps = createDeps({ sessions: [session] });
			const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.('session-1', 'Hello', 'chan-chain', true, false, chain);
			});

			expect(remoteCommandDetail(dispatchEventSpy)).toMatchObject({
				command: 'Hello',
				consultChain: chain,
			});

			dispatchEventSpy.mockRestore();
		});

		it('sends --new-tab with its chain while a sibling tab is busy', () => {
			const tab = createMockTab({ id: 'tab-1', state: 'busy' });
			const session = createMockSession({ id: 'session-1', state: 'busy', aiTabs: [tab] });
			const deps = createDeps({ sessions: [session] });

			const events = vi.spyOn(window, 'dispatchEvent');
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteNewAITabWithPromptHandler?.(
					'session-1',
					'Hello',
					'chan-chain-busy',
					true,
					false,
					chain
				);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.executionQueue).toHaveLength(0);
			expect(events).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'maestro:remoteCommand',
					detail: expect.objectContaining({
						command: 'Hello',
						consultChain: chain,
						tabId: expect.any(String),
					}),
				})
			);
			expect(updated?.aiTabs.find((t) => t.id === tab.id)?.state).toBe('busy');
		});

		it('queues --queue with its chain on a busy agent', () => {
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

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteEnqueueCommandHandler?.(
					'session-1',
					'Second task',
					'chan-chain-q',
					'ai',
					'tab-1',
					undefined,
					true,
					false,
					chain
				);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.executionQueue[0]).toMatchObject({
				text: 'Second task',
				consultChain: chain,
			});
		});

		it('hands --queue its chain when the agent is idle and the prompt runs now', () => {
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
				onRemoteEnqueueCommandHandler?.(
					'session-1',
					'Run now',
					'chan-chain-idle',
					'ai',
					'tab-1',
					undefined,
					true,
					false,
					chain
				);
			});

			expect(remoteCommandDetail(dispatchEventSpy)).toMatchObject({
				command: 'Run now',
				tabId: 'tab-1',
				consultChain: chain,
			});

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
				void onRemoteNewAITabWithPromptHandler?.(
					'target',
					prompt,
					'chan',
					true,
					false,
					undefined,
					undefined,
					undefined,
					undefined,
					fromSessionId
				);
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
		it.each(['idle', 'busy'] as const)(
			'holds host queue prepare even when %s and acknowledges only after save',
			async (state) => {
				const tab = createMockTab({ id: 'tab-1' });
				const session = createMockSession({
					id: 'session-1',
					state,
					aiTabs: [tab],
					activeTabId: tab.id,
					executionQueue: [],
				});
				useSessionStore.setState({ sessions: [session] });
				const deps = createDeps({ sessions: [session] });
				const item = {
					id: 'dispatch',
					timestamp: 1,
					type: 'message' as const,
					text: 'held task',
					tabId: tab.id,
					pendingAdmissionId: 'dispatch',
					turnSettings: { model: 'captured-model' },
					images: ['maestro-image://store/test.png'],
				};
				let resolveSave!: (result: boolean) => void;
				const save = vi.spyOn(window.maestro.sessions, 'setMany').mockImplementation(
					() =>
						new Promise((resolve) => {
							resolveSave = resolve;
						})
				);
				const events = vi.spyOn(window, 'dispatchEvent');
				renderHook(() => useRemoteIntegration(deps));
				act(() => {
					onRemoteEnqueueCommandHandler?.(
						session.id,
						item.text,
						'prepare',
						'ai',
						tab.id,
						undefined,
						true,
						false,
						undefined,
						undefined,
						undefined,
						{ dispatchId: item.id, item }
					);
				});
				expect(mockProcess.sendRemoteEnqueueCommandResponse).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([item]);
				expect(events).not.toHaveBeenCalled();
				await act(async () => {
					resolveSave(true);
				});
				expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
					'prepare',
					expect.objectContaining({ success: true, queued: true, itemId: item.id })
				);
				await act(async () => {
					onRemoteEnqueueCommandHandler?.(
						session.id,
						item.text,
						'duplicate',
						'ai',
						tab.id,
						undefined,
						true,
						false,
						undefined,
						undefined,
						undefined,
						{ dispatchId: item.id, item }
					);
				});
				expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(1);
				expect(save).toHaveBeenCalledOnce();
				save.mockRestore();
				events.mockRestore();
			}
		);

		const mountQueuedSession = (
			sessionOverrides: Partial<Session> = {},
			tabOverrides: Partial<AITab> = {}
		) => {
			const tab = createMockTab({ id: 'tab-1', ...tabOverrides });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: tab.id,
				executionQueue: [],
				...sessionOverrides,
			});
			return { session, tab, ...mountRemote({ sessions: [session] }) };
		};

		// F11: an agent an earlier release moved onto a host, coming home with hosting
		// off, is a line of its own. An idle tab must not send at once (main refuses that
		// spawn and the prompt was lost); the item waits and the reply says queued.
		it('queues on an idle tab of an agent coming home from a host, and acks queued', () => {
			useSettingsStore.setState({ federationHostedAgents: false } as any);
			withDispatchSpy((dispatchEventSpy) => {
				mountQueuedSession(
					{ state: 'idle', liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 } } as any,
					{ name: 'Build', state: 'idle' }
				);

				act(() => {
					onRemoteEnqueueCommandHandler?.('session-1', 'Run the build', 'chan-q', 'ai', 'tab-1');
				});

				expect(dispatchEventSpy).not.toHaveBeenCalled();
				const updated = getSession();
				expect(updated?.executionQueue).toHaveLength(1);
				expect(updated?.executionQueue[0]).toMatchObject({ text: 'Run the build', tabId: 'tab-1' });
				expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
					'chan-q',
					expect.objectContaining({ success: true, queued: true, itemId: expect.any(String) })
				);
			});
		});

		it('enqueues a message on a busy tab and acks the queue position', () => {
			withDispatchSpy((dispatchEventSpy) => {
				mountQueuedSession({ state: 'busy' }, { name: 'PR review', state: 'busy' });

				act(() => {
					onRemoteEnqueueCommandHandler?.('session-1', 'Second task', 'chan-q', 'ai', 'tab-1');
				});

				expect(dispatchEventSpy).not.toHaveBeenCalled();
				const updated = getSession();
				expect(updated?.executionQueue).toHaveLength(1);
				expect(updated?.executionQueue[0]).toMatchObject({
					type: 'message',
					text: 'Second task',
					tabId: 'tab-1',
					tabName: 'PR review',
					automated: true,
				});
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
			});
		});

		// A dispatch callback main queues behind a running turn must be marked, so
		// the queued card never offers to steer another agent's report into it.
		it('marks a dispatch callback queued on a busy tab, and nothing else', () => {
			mountQueuedSession({ state: 'busy' }, { name: 'Orchestrator', state: 'busy' });

			act(() => {
				onRemoteEnqueueCommandHandler?.(
					'session-1',
					'[Maestro dispatch callback]',
					'chan-cb',
					'ai',
					'tab-1',
					undefined,
					true,
					undefined,
					undefined,
					undefined,
					true
				);
				onRemoteEnqueueCommandHandler?.(
					'session-1',
					'plain dispatch --queue',
					'chan-q',
					'ai',
					'tab-1'
				);
			});

			const queue = getSession()?.executionQueue;
			expect(queue).toHaveLength(2);
			expect(queue?.[0].dispatchCallback).toBe(true);
			expect(queue?.[1].dispatchCallback).toBeUndefined();
		});

		// A hosted agent's `/history` and `/skills` arrive here as the typed text: the host runs the
		// same handler for the named tab that its composer runs for the active one.
		it.each([
			['/history', 'history', 'claude-code'],
			['/skills', 'skills', 'claude-code'],
			['/history', 'history', 'codex'],
		] as const)(
			'runs %s for the named tab, busy or not, and replies that it ran (%s, %s)',
			(command, handler, toolType) => {
				const history = vi.fn().mockResolvedValue(undefined);
				const skills = vi.fn().mockResolvedValue(undefined);
				registerMaestroBuiltinCommandHandlers({ history, skills });
				try {
					withDispatchSpy((dispatchEventSpy) => {
						mountQueuedSession({
							toolType,
							aiTabs: [
								createMockTab({ id: 'tab-1' }),
								createMockTab({ id: 'tab-2', state: 'busy' }),
							],
						});

						act(() => {
							onRemoteEnqueueCommandHandler?.('session-1', command, 'chan-b', 'ai', 'tab-2');
						});

						const ran = handler === 'history' ? history : skills;
						expect(ran).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session-1', tabId: 'tab-2' });
						expect(dispatchEventSpy).not.toHaveBeenCalled();
						expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
						expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith('chan-b', {
							success: true,
							tabId: 'tab-2',
							queued: false,
							ran: true,
						});
					});
				} finally {
					registerMaestroBuiltinCommandHandlers(null);
				}
			}
		);

		it('sends /skills to a non-Claude provider as typed, and queues a held /history as a message', () => {
			const history = vi.fn().mockResolvedValue(undefined);
			const skills = vi.fn().mockResolvedValue(undefined);
			registerMaestroBuiltinCommandHandlers({ history, skills });
			try {
				mountQueuedSession({ toolType: 'codex' }, { state: 'busy' });

				act(() => {
					onRemoteEnqueueCommandHandler?.('session-1', '/skills', 'chan-s', 'ai', 'tab-1');
					onRemoteEnqueueCommandHandler?.(
						'session-1',
						'/history',
						'chan-h',
						'ai',
						'tab-1',
						undefined,
						true,
						true
					);
				});

				expect(history).not.toHaveBeenCalled();
				expect(skills).not.toHaveBeenCalled();
				const queue = useSessionStore.getState().sessions[0].executionQueue;
				expect(queue.map((item) => item.text)).toEqual(['/skills', '/history']);
				expect(queue[1].paused).toBe(true);
			} finally {
				registerMaestroBuiltinCommandHandlers(null);
			}
		});

		it('queues a held send paused even when the agent is idle (dispatch --held)', () => {
			withDispatchSpy((dispatchEventSpy) => {
				mountQueuedSession({ state: 'idle' });

				act(() => {
					onRemoteEnqueueCommandHandler?.(
						'session-1',
						'Later',
						'chan-held',
						'ai',
						'tab-1',
						undefined,
						true,
						true
					);
				});

				expect(dispatchEventSpy).not.toHaveBeenCalled();
				expect(getSession()?.executionQueue[0]).toMatchObject({ text: 'Later', paused: true });
				expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
					'chan-held',
					expect.objectContaining({ success: true, queued: true, queuePosition: 1 })
				);
			});
		});

		it('stamps cross-agent mention intent on the queued item so the dequeue consults', () => {
			mountQueuedSession({ state: 'busy' }, { state: 'busy' });
			vi.mocked(planCrossAgentMentions).mockReturnValueOnce({
				targetSessionIds: ['reviewer-1'],
				suppressLocal: true,
			} as any);

			act(() => {
				onRemoteEnqueueCommandHandler?.(
					'session-1',
					'@Reviewer check this',
					'chan-m',
					'ai',
					'tab-1'
				);
			});

			expect(planCrossAgentMentions).toHaveBeenCalledWith(
				'@Reviewer check this',
				'session-1',
				undefined
			);
			const queued = getSession()?.executionQueue[0];
			expect(queued?.mentionRouting).toBeUndefined();
			expect(queued).toMatchObject({
				text: '@Reviewer check this',
				crossAgentMention: true,
				crossAgentOnly: true,
			});
		});

		it('stamps a dispatch --routing on the queued item, as the routing strip does', () => {
			mountQueuedSession({ state: 'busy' }, { state: 'busy' });
			vi.mocked(planCrossAgentMentions).mockReturnValueOnce({
				targetSessionIds: ['reviewer-1'],
				routing: 'handoff',
				inferredRouting: 'parallel',
				routingSource: 'explicit',
				suppressLocal: false,
			});

			act(() => {
				onRemoteEnqueueCommandHandler?.(
					'session-1',
					'fix it, @Reviewer too',
					'chan-r',
					'ai',
					'tab-1',
					undefined,
					true,
					false,
					undefined,
					'handoff'
				);
			});

			expect(planCrossAgentMentions).toHaveBeenCalledWith(
				'fix it, @Reviewer too',
				'session-1',
				'handoff'
			);
			expect(getSession()?.executionQueue[0]).toMatchObject({
				crossAgentMention: true,
				crossAgentOnly: false,
				mentionRouting: 'handoff',
			});
		});

		it('hands a dispatch --routing to the shared remote-command path on an idle agent', () => {
			withDispatchSpy((dispatchEventSpy) => {
				mountQueuedSession({ state: 'idle' });

				act(() => {
					onRemoteEnqueueCommandHandler?.(
						'session-1',
						'@Reviewer look',
						'chan-ri',
						'ai',
						'tab-1',
						undefined,
						true,
						false,
						undefined,
						'only'
					);
				});

				expect(dispatchEventSpy).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'maestro:remoteCommand',
						detail: expect.objectContaining({ tabId: 'tab-1', mentionRouting: 'only' }),
					})
				);
			});
		});

		it('appends after existing items so ordering stays FIFO and position advances', () => {
			const existing = {
				id: 'existing-1',
				timestamp: 1,
				tabId: 'tab-1',
				type: 'message' as const,
				text: 'first',
			};
			mountQueuedSession({ state: 'busy', executionQueue: [existing] });

			act(() => {
				onRemoteEnqueueCommandHandler?.('session-1', 'second', 'chan-q2', 'ai', 'tab-1');
			});

			expect(getSession()?.executionQueue.map((i: { text?: string }) => i.text)).toEqual([
				'first',
				'second',
			]);
			expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
				'chan-q2',
				expect.objectContaining({ queued: true, queuePosition: 2, queueLength: 2 })
			);
		});

		describe('a message over the client protocol (a hosted agent turn)', () => {
			const sendHosted = (tabState: 'idle' | 'busy', channel: string) => {
				const tab = createMockTab({ id: 'tab-1', state: tabState });
				const session = createMockSession({
					id: 'session-1',
					state: tabState,
					aiTabs: [tab],
					activeTabId: 'tab-1',
					executionQueue: [],
				});
				useSessionStore.setState({ sessions: [session] });
				renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));
				act(() => {
					onRemoteEnqueueCommandHandler?.(
						'session-1',
						'From a conductor',
						channel,
						'ai',
						'tab-1',
						undefined,
						true,
						false,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						true
					);
				});
				return useSessionStore
					.getState()
					.sessions.find((s) => s.id === 'session-1')
					?.executionQueue.find((item) => item.text === 'From a conductor');
			};

			it('marks the queued item on a busy tab', () => {
				expect(sendHosted('busy', 'chan-hosted-busy')).toMatchObject({ hostedTurn: true });
			});

			it('goes through the queue on an idle tab, so the mark reaches the spawn', () => {
				vi.mocked(sendQueuedItemNow).mockReturnValueOnce(true);
				const dispatchEventSpy = vi.spyOn(window, 'dispatchEvent');
				const queued = sendHosted('idle', 'chan-hosted-idle');
				expect(dispatchEventSpy).not.toHaveBeenCalledWith(
					expect.objectContaining({ type: 'maestro:remoteCommand' })
				);
				expect(queued).toMatchObject({ hostedTurn: true });
				expect(sendQueuedItemNow).toHaveBeenCalledWith('session-1', queued?.id);
				dispatchEventSpy.mockRestore();
			});
		});

		describe("a Federation sender's turn overrides", () => {
			const overrides = { model: 'opus', effort: 'high', readOnly: true, saveToHistory: false };

			it('queue the item under them on a busy tab, and leave the tab as it was', () => {
				mountQueuedSession(
					{ state: 'busy' },
					{ state: 'busy', customModel: 'sonnet', customEffort: 'low' }
				);

				act(() => {
					onRemoteEnqueueCommandHandler?.(
						'session-1',
						'Mine',
						'chan-ov',
						'ai',
						'tab-1',
						undefined,
						true,
						false,
						undefined,
						undefined,
						undefined,
						undefined,
						overrides
					);
				});

				const updated = getSession();
				expect(updated?.executionQueue[0]).toMatchObject({
					text: 'Mine',
					turnSettings: { model: 'opus', effort: 'high' },
					readOnlyMode: true,
				});
				expect(updated?.aiTabs[0]).toMatchObject({ customModel: 'sonnet', customEffort: 'low' });
				expect(updated?.aiTabs[0].readOnlyMode).not.toBe(true);
			});

			it('send at once through the queue on an idle tab, never the plain remote command', () => {
				vi.mocked(sendQueuedItemNow).mockReturnValueOnce(true);
				withDispatchSpy((dispatchEventSpy) => {
					mountQueuedSession({ state: 'idle' }, { customModel: 'sonnet' });

					act(() => {
						onRemoteEnqueueCommandHandler?.(
							'session-1',
							'Now',
							'chan-ov-idle',
							'ai',
							'tab-1',
							undefined,
							true,
							false,
							undefined,
							undefined,
							undefined,
							undefined,
							{ model: 'opus' }
						);
					});

					expect(dispatchEventSpy).not.toHaveBeenCalledWith(
						expect.objectContaining({ type: 'maestro:remoteCommand' })
					);
					const queued = getSession()?.executionQueue.find((item) => item.text === 'Now');
					// The named model runs on the provider, and the capture's other settings stay.
					expect(queued?.turnSettings).toMatchObject({
						provider: 'claude-code',
						model: 'opus',
						effort: undefined,
						runOn: { type: 'provider' },
						routing: { runOn: { type: 'provider' } },
					});
					expect(sendQueuedItemNow).toHaveBeenCalledWith('session-1', queued?.id);
					expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
						'chan-ov-idle',
						expect.objectContaining({ success: true, tabId: 'tab-1', queued: false })
					);
				});
			});

			it('report the item as waiting when nothing can run it yet', () => {
				vi.mocked(sendQueuedItemNow).mockReturnValueOnce(false);
				mountQueuedSession({ state: 'idle' });

				act(() => {
					onRemoteEnqueueCommandHandler?.(
						'session-1',
						'Later',
						'chan-ov-wait',
						'ai',
						'tab-1',
						undefined,
						true,
						false,
						undefined,
						undefined,
						undefined,
						undefined,
						{ effort: 'high' }
					);
				});

				expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
					'chan-ov-wait',
					expect.objectContaining({
						success: true,
						queued: true,
						queuePosition: 1,
						queueLength: 1,
						itemId: expect.any(String),
					})
				);
			});
		});

		describe("a Federation sender's agent-only text (M16)", () => {
			const agentText = {
				agentContext: 'Replies:\nBackend: the cache is fine.',
				agentNotes: 'Your answer goes to Backend.',
			};
			const enqueue = (channel: string) =>
				act(() => {
					onRemoteEnqueueCommandHandler?.(
						'session-1',
						'Finish your answer.',
						channel,
						'ai',
						'tab-1',
						undefined,
						true,
						false,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						agentText
					);
				});
			const queuedItem = () =>
				getSession()?.executionQueue.find((item) => item.text === 'Finish your answer.');

			it('rides on the queued item an idle tab sends at once, never the plain remote command', () => {
				vi.mocked(sendQueuedItemNow).mockReturnValueOnce(true);
				withDispatchSpy((dispatchEventSpy) => {
					mountQueuedSession({ state: 'idle' });
					enqueue('chan-agent-text-idle');

					expect(dispatchEventSpy).not.toHaveBeenCalledWith(
						expect.objectContaining({ type: 'maestro:remoteCommand' })
					);
					expect(queuedItem()).toMatchObject(agentText);
					expect(sendQueuedItemNow).toHaveBeenCalledWith('session-1', queuedItem()?.id);
				});
			});

			it("rides on the item a hosted agent's own line holds here, for its drain to send on (CodeRabbit on #2148)", () => {
				useSettingsStore.setState({ federationHostedAgents: true });
				mountQueuedSession({
					...agentModeFields('hosted'),
					state: 'idle',
					executionQueue: [
						{ id: 'hold', timestamp: 1, tabId: 'tab-1', type: 'message', text: 'held line' },
					],
				});

				enqueue('chan-agent-text-hosted-line');
				expect(queuedItem()).toMatchObject(agentText);
			});

			it("waits in this machine's line while a turn of the hosted tab is on its way to the host (Greptile on #2166)", () => {
				useSettingsStore.setState({ federationHostedAgents: true });
				holdHostedTabLine('session-1', 'tab-1', 'send:on-its-way', { handingOver: true });
				try {
					mountQueuedSession({ ...agentModeFields('hosted'), state: 'idle' });
					enqueue('chan-agent-text-hosted-in-flight');
					expect(queuedItem()).toMatchObject(agentText);
				} finally {
					resetHostedTabLinesForTest();
				}
			});

			it('rides on the item a busy tab queues', () => {
				mountQueuedSession({ state: 'busy' }, { state: 'busy' });
				enqueue('chan-agent-text-busy');

				expect(queuedItem()).toMatchObject(agentText);
				expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
					'chan-agent-text-busy',
					expect.objectContaining({ success: true, queued: true })
				);
			});
		});

		// Parity R26: a desktop host writes a Federation client's message under the id the client
		// named (`TurnInput.entryId`), as a headless host does, so the client's kept bubble and the
		// host's copy are one entry. The agent on the host may itself be local or SSH.
		describe("a Federation sender's entry id (R26)", () => {
			const enqueue = (channel: string, automated?: boolean) =>
				act(() => {
					onRemoteEnqueueCommandHandler?.(
						'session-1',
						'continue',
						channel,
						'ai',
						'tab-1',
						undefined,
						true,
						false,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						'kept-1',
						'laptop.local',
						automated
					);
				});
			const queuedItem = () =>
				getSession()?.executionQueue.find((item) => item.text === 'continue');

			it.each(['local', 'ssh'] as const)(
				'rides on the queued item an idle %s tab sends at once, never the plain remote command',
				(mode) => {
					vi.mocked(sendQueuedItemNow).mockReturnValueOnce(true);
					withDispatchSpy((dispatchEventSpy) => {
						mountQueuedSession({ ...agentModeFields(mode), state: 'idle' });
						enqueue(`chan-entry-id-${mode}`);

						expect(dispatchEventSpy).not.toHaveBeenCalledWith(
							expect.objectContaining({ type: 'maestro:remoteCommand' })
						);
						expect(queuedItem()).toMatchObject({ entryId: 'kept-1', originHost: 'laptop.local' });
						expect(sendQueuedItemNow).toHaveBeenCalledWith('session-1', queuedItem()?.id);
					});
				}
			);

			it('rides on the item a busy tab queues', () => {
				mountQueuedSession({ state: 'busy' }, { state: 'busy' });
				enqueue('chan-entry-id-busy');
				expect(queuedItem()).toMatchObject({ entryId: 'kept-1', originHost: 'laptop.local' });
				// A person typed it on the other computer.
				expect(queuedItem()?.automated).toBeUndefined();
			});

			it('keeps one queued copy when the sender lost the receipt and sends it again', () => {
				mountQueuedSession({ state: 'busy' }, { state: 'busy' });
				enqueue('chan-first-copy');
				const first = queuedItem() as QueuedItem;
				// Another message waits behind it, so a copy queued again at the end would show.
				const queue = [first, { ...first, id: 'behind', entryId: 'kept-2', text: 'next' }];
				useSessionStore.setState((state) => ({
					sessions: state.sessions.map((session) => ({ ...session, executionQueue: queue })),
				}));

				enqueue('chan-second-copy');
				expect(getSession()?.executionQueue).toEqual(queue);
				const replyOf = (channel: string) =>
					mockProcess.sendRemoteEnqueueCommandResponse.mock.calls.find(
						([to]: unknown[]) => to === channel
					)?.[1];
				expect(replyOf('chan-first-copy')).toMatchObject({ itemId: first.id, queuePosition: 1 });
				expect(replyOf('chan-second-copy')).toMatchObject({
					success: true,
					queued: true,
					itemId: first.id,
					queuePosition: 1,
					queueLength: 2,
				});
			});

			it('queues no second copy of a message whose first copy just left the queue to run', () => {
				const startedAt = Date.now();
				mountQueuedSession(
					{ state: 'busy' },
					{
						state: 'busy',
						thinkingStartTime: startedAt,
						logs: [{ id: 'kept-1', timestamp: startedAt, source: 'user', text: 'continue' }],
					}
				);
				enqueue('chan-running-copy');
				expect(getSession()?.executionQueue).toEqual([]);
				expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenLastCalledWith(
					'chan-running-copy',
					expect.objectContaining({ success: true, queued: false })
				);
			});

			it.each([
				['answered', { source: 'ai', text: 'Done.', turnEnded: true }, 0],
				['failed', { source: 'error', text: 'Overloaded', turnEnded: true }, 1],
			] as const)(
				'takes a resend whose first copy just %s as the host rule says',
				(_fate, end, queued) => {
					mountQueuedSession(
						{ state: 'busy' },
						{
							state: 'busy',
							thinkingStartTime: Date.now() + 60_000,
							logs: [
								{ id: 'kept-1', timestamp: 1, source: 'user', text: 'continue' },
								{ id: 'end-1', timestamp: 2, ...end },
							],
						}
					);
					enqueue('chan-ended-copy');
					expect(getSession()?.executionQueue).toHaveLength(queued);
					if (queued === 0) {
						expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
							'chan-ended-copy',
							expect.objectContaining({ success: true, queued: false, answered: true })
						);
					}
				}
			);

			// Lost here, the turn would root a new chain, and two computers could hand work back and
			// forth without end.
			it.each(['idle', 'busy'] as const)(
				'keeps the consult chain of a dispatch to an %s tab',
				(state) => {
					if (state === 'idle') vi.mocked(sendQueuedItemNow).mockReturnValueOnce(true);
					mountQueuedSession({ state }, { state });
					const consultChain = { chainId: 'chain-a', depth: 2 };
					act(() => {
						onRemoteEnqueueCommandHandler?.(
							'session-1',
							'continue',
							`chan-chain-${state}`,
							'ai',
							'tab-1',
							undefined,
							true,
							false,
							consultChain,
							undefined,
							undefined,
							undefined,
							undefined,
							undefined,
							undefined,
							'laptop.local',
							true
						);
					});
					expect(queuedItem()).toMatchObject({ consultChain });
				}
			);

			it('marks a dispatch from the other computer, and still names that computer', () => {
				mountQueuedSession({ state: 'busy' }, { state: 'busy' });
				enqueue('chan-dispatched-busy', true);
				expect(queuedItem()).toMatchObject({ automated: true, originHost: 'laptop.local' });
			});
		});

		it('dispatches immediately (queued=false) into an idle tab while another tab is busy', () => {
			withDispatchSpy((dispatchEventSpy) => {
				mountQueuedSession({
					state: 'busy',
					aiTabs: [
						createMockTab({ id: 'tab-busy', state: 'busy' }),
						createMockTab({ id: 'tab-1' }),
					],
					activeTabId: 'tab-busy',
				});

				act(() => {
					onRemoteEnqueueCommandHandler?.('session-1', 'Side task', 'chan-par', 'ai', 'tab-1');
				});

				expect(dispatchEventSpy).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'maestro:remoteCommand',
						detail: expect.objectContaining({ tabId: 'tab-1', command: 'Side task' }),
					})
				);
				expect(getSession()?.executionQueue).toHaveLength(0);
				expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
					'chan-par',
					expect.objectContaining({ success: true, tabId: 'tab-1', queued: false })
				);
			});
		});

		it('dispatches immediately (queued=false) when the session is idle', () => {
			withDispatchSpy((dispatchEventSpy) => {
				mountQueuedSession({ state: 'idle' });

				act(() => {
					onRemoteEnqueueCommandHandler?.('session-1', 'Run now', 'chan-idle', 'ai', 'tab-1');
				});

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
			});
		});

		it.each([
			{
				label: 'acks an error when the explicit tab does not exist (no silent reroute)',
				sessions: () => [
					createMockSession({
						id: 'session-1',
						state: 'busy',
						aiTabs: [createMockTab({ id: 'tab-1' })],
						activeTabId: 'tab-1',
					}),
				],
				args: ['session-1', 'x', 'chan-badtab', 'ai', 'ghost-tab'] as const,
				expectedChannel: 'chan-badtab',
				expectedError: expect.stringContaining('ghost-tab'),
				expectedReason: 'tab-not-found',
			},
			{
				label: 'acks an error when the session is missing',
				sessions: () => [],
				args: ['nope', 'x', 'chan-nosession'] as const,
				expectedChannel: 'chan-nosession',
				expectedError: 'Session not found',
				expectedReason: 'session-not-found',
			},
			{
				label: 'acks a distinct reason when the session has no AI tabs at all',
				sessions: () => [
					createMockSession({ id: 'session-1', aiTabs: [], activeTabId: undefined }),
				],
				args: ['session-1', 'x', 'chan-notabs'] as const,
				expectedChannel: 'chan-notabs',
				expectedError: 'Session has no AI tabs',
				expectedReason: 'no-ai-tabs',
			},
		])('$label', ({ sessions, args, expectedChannel, expectedError, expectedReason }) => {
			mountRemote({ sessions: sessions() });
			const before = useSessionStore.getState().sessions;

			act(() => {
				onRemoteEnqueueCommandHandler?.(...args);
			});

			expect(useSessionStore.getState().sessions).toBe(before);
			expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith(
				expectedChannel,
				expect.objectContaining({
					success: false,
					error: expectedError,
					reason: expectedReason,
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
			mountRemote({ sessions: [session] });

			expect(onRemoteReadTabHistoryHandler?.('tab-1', { tail: 1 })).toMatchObject({
				agentId: 'session-1',
				agentSessionId: 'provider-1',
				messages: [{ id: 'log-2', role: 'user', content: 'The first' }],
				lastTimestamp: 200,
			});
			expect(onRemoteReadTabHistoryHandler?.('tab-elsewhere', {})).toBeNull();
		});
	});
	describe('remote queue admin (queue list / remove / steer)', () => {
		it('lists sessions with queued items and acks the snapshot', () => {
			const tab = createMockTab({ id: 'tab-1', name: 'PR review' });
			const item = {
				id: 'q1',
				timestamp: 5,
				tabId: 'tab-1',
				type: 'message' as const,
				text: 'queued prompt',
				tabName: 'PR review',
				mentionRouting: 'handoff' as const,
				images: ['maestro-image://store/abc.png'],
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
							// The picked routing is the read-back for `dispatch --routing`.
							items: [
								expect.objectContaining({
									id: 'q1',
									text: 'queued prompt',
									mentionRouting: 'handoff',
									// As stored: main inlines them for a Federation client that asks.
									images: ['maestro-image://store/abc.png'],
									readOnly: false,
								}),
							],
						}),
					],
				})
			);
		});

		it('says whether each item runs read-only and its save to History choice (#2195 Move Back)', () => {
			const tab = createMockTab({ id: 'tab-1', readOnlyMode: true });
			const fromTab = {
				id: 'q1',
				timestamp: 5,
				tabId: 'tab-1',
				type: 'message' as const,
				text: 'a',
			};
			const chosen = {
				id: 'q2',
				timestamp: 6,
				tabId: 'tab-1',
				type: 'message' as const,
				text: 'b',
				turnReadOnly: false,
				turnSaveToHistory: true,
			};
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				executionQueue: [fromTab, chosen],
			});
			useSessionStore.setState({ sessions: [session] });
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));
			act(() => {
				onRemoteListQueueHandler?.('session-1', 'chan-ro');
			});
			const answer = mockProcess.sendRemoteListQueueResponse.mock.calls.find(
				(call: unknown[]) => call[0] === 'chan-ro'
			)?.[1] as { queues: Array<{ items: Array<Record<string, unknown>> }> };
			expect(answer.queues[0].items).toEqual([
				expect.objectContaining({ id: 'q1', readOnly: true }),
				expect.objectContaining({
					id: 'q2',
					readOnly: false,
					readOnlyChoice: 'sender',
					saveToHistory: true,
				}),
			]);
			expect(answer.queues[0].items[0]).not.toHaveProperty('saveToHistory');
			// q1 only took the tab's read-only, so a Move Back lets the tab decide (#2199).
			expect(answer.queues[0].items[0]).not.toHaveProperty('readOnlyChoice');
		});

		it('says read-only for an item whose tab is gone when the tab dispatch runs it in is read-only (#2199)', () => {
			const active = createMockTab({ id: 'tab-1', readOnlyMode: true });
			const orphan = createMockTab({ id: 'tab-closed', readOnlyMode: true });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [active],
				activeTabId: 'tab-1',
				orphanedThinkingTabs: [orphan],
				executionQueue: [
					{ id: 'q1', timestamp: 5, tabId: 'tab-gone', type: 'message' as const, text: 'a' },
					{ id: 'q2', timestamp: 6, tabId: 'tab-closed', type: 'message' as const, text: 'b' },
				],
			});
			useSessionStore.setState({ sessions: [session] });
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));
			act(() => {
				onRemoteListQueueHandler?.('session-1', 'chan-target');
			});
			const answer = mockProcess.sendRemoteListQueueResponse.mock.calls.find(
				(call: unknown[]) => call[0] === 'chan-target'
			)?.[1] as { queues: Array<{ items: Array<Record<string, unknown>> }> };
			expect(answer.queues[0].items).toEqual([
				expect.objectContaining({ id: 'q1', readOnly: true }),
				expect.objectContaining({ id: 'q2', readOnly: true }),
			]);
		});

		it('removes a queued item by id and acks removed:true', async () => {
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

			await act(async () => {
				onRemoteRemoveQueueItemHandler?.('session-1', 'q1', 'chan-rm');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.executionQueue).toHaveLength(0);
			expect(mockProcess.sendRemoteRemoveQueueItemResponse).toHaveBeenCalledWith(
				'chan-rm',
				expect.objectContaining({ success: true, removed: true })
			);
		});

		it('holds and resumes a queued item by id (queue hold / resume)', async () => {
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
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			await act(async () => {
				onRemoteSetQueueItemPausedHandler?.('session-1', 'q1', true, 'chan-hold');
			});
			const held = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(held?.executionQueue[0].paused).toBe(true);
			expect(mockProcess.sendRemoteSetQueueItemPausedResponse).toHaveBeenCalledWith('chan-hold', {
				success: true,
				found: true,
				paused: true,
			});

			await act(async () => {
				onRemoteSetQueueItemPausedHandler?.('session-1', 'q1', false, 'chan-resume');
			});
			const resumed = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(resumed?.executionQueue[0].paused).toBeUndefined();

			await act(async () => {
				onRemoteSetQueueItemPausedHandler?.('session-1', 'ghost', true, 'chan-ghost');
			});
			expect(mockProcess.sendRemoteSetQueueItemPausedResponse).toHaveBeenCalledWith('chan-ghost', {
				success: true,
				found: false,
			});
		});

		it('acks removed:false when the item id is not in the queue', async () => {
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

			await act(async () => {
				onRemoteRemoveQueueItemHandler?.('session-1', 'ghost', 'chan-rm2');
			});

			expect(mockProcess.sendRemoteRemoveQueueItemResponse).toHaveBeenCalledWith(
				'chan-rm2',
				expect.objectContaining({ success: true, removed: false })
			);
		});

		it('steers a queued item through steerQueuedItem and relays its result', async () => {
			vi.mocked(steerQueuedItem).mockResolvedValue({ outcome: 'delivered', verdict: 'delivered' });
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));
			onRemoteSteerQueueItemHandler?.('session-1', 'q1', 'chan-steer');

			await vi.waitFor(() => {
				expect(mockProcess.sendRemoteSteerQueueItemResponse).toHaveBeenCalledWith('chan-steer', {
					success: true,
					result: { outcome: 'delivered', verdict: 'delivered' },
				});
			});
			expect(steerQueuedItem).toHaveBeenCalledWith('session-1', 'q1');
		});

		it('answers the steer channel with an error rather than leaving the CLI waiting', async () => {
			vi.mocked(steerQueuedItem).mockRejectedValue(new Error('boom'));
			const deps = createDeps({ sessions: [] });

			renderHook(() => useRemoteIntegration(deps));
			onRemoteSteerQueueItemHandler?.('session-1', 'q1', 'chan-steer2');

			await vi.waitFor(() => {
				expect(mockProcess.sendRemoteSteerQueueItemResponse).toHaveBeenCalledWith('chan-steer2', {
					success: false,
					error: 'boom',
				});
			});
		});
	});

	describe('remote close tab', () => {
		it('publishes the committed replacement inventory before acknowledging a close, without waiting for a poll', () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockTab({ id: 'tab-1' })],
				activeTabId: 'tab-1',
			});
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));
			act(() => onRemoteCloseTabHandler?.('session-1', 'tab-1', 'close-response'));
			const updated = useSessionStore.getState().sessions[0];
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledWith(
				'session-1',
				[expect.objectContaining({ id: updated.aiTabs[0].id })],
				updated.activeTabId,
				false
			);
			expect(mockWeb.broadcastTabsChange.mock.invocationCallOrder[0]).toBeLessThan(
				mockProcess.sendRemoteCloseTabResponse.mock.invocationCallOrder[0]
			);
		});

		it('keeps the last-tab replacement stable across duplicate closes and browser inventory sync', () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockTab({ id: 'tab-1' })],
				activeTabId: 'tab-1',
			});
			const deps = createDeps({ sessions: [session] });
			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteCloseTabHandler?.('session-1', 'tab-1', 'close-response');
				onRemoteCloseTabHandler?.('session-1', 'tab-1', 'close-response');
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
			act(() => onRemoteCloseTabHandler?.('session-1', 'wizard', 'close-response'));
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.closedTabHistory ?? []).toEqual([]);
			expect(updated.unifiedClosedTabHistory ?? []).toEqual([]);
		});

		it('answers false for a missing tab or session', () => {
			renderHook(() => useRemoteIntegration(createDeps()));
			act(() => {
				onRemoteCloseTabHandler?.('missing-agent', 'missing-tab', 'missing-agent-response');
				onRemoteCloseTabHandler?.('session-1', 'missing-tab', 'missing-tab-response');
			});
			expect(mockProcess.sendRemoteCloseTabResponse).toHaveBeenCalledWith(
				'missing-agent-response',
				false
			);
			expect(mockProcess.sendRemoteCloseTabResponse).toHaveBeenCalledWith(
				'missing-tab-response',
				false
			);
		});

		it('acknowledges a close and restores that exact history item on the desktop', () => {
			const original = createMockTab({ id: 'tab-1', name: 'Conversation' });
			renderHook(() =>
				useRemoteIntegration(
					createDeps({
						sessions: [
							createMockSession({ id: 'session-1', aiTabs: [original], activeTabId: original.id }),
						],
					})
				)
			);
			mockProcess.sendRemoteCloseTabResponse.mockImplementationOnce(() => {
				expect(
					useSessionStore.getState().sessions[0].aiTabs.some((t) => t.id === original.id)
				).toBe(false);
			});
			act(() => onRemoteCloseTabHandler?.('session-1', original.id, 'closed'));
			expect(mockProcess.sendRemoteCloseTabResponse).toHaveBeenCalledWith('closed', true);
			act(() => onRemoteReopenTabHandler?.('session-1', original.id, 'reopened'));
			const restored = useSessionStore
				.getState()
				.sessions[0].aiTabs.find((t) => t.name === 'Conversation');
			expect(restored).toBeDefined();
			expect(mockProcess.sendRemoteReopenTabResponse).toHaveBeenCalledWith('reopened', {
				tabId: restored!.id,
			});
			act(() => onRemoteReopenTabHandler?.('session-1', original.id, 'duplicate'));
			expect(mockProcess.sendRemoteReopenTabResponse).toHaveBeenCalledWith('duplicate', null);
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
				onRemoteCloseTabHandler?.('session-1', 'tab-1', 'close-response');
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.aiTabs.some((t) => t.id === 'tab-1')).toBe(false);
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

	describe('remote closed-tab command', () => {
		// `maestro-cli tab closed` / `tab reopen` block on this reply. The
		// service is covered in closedTabCommands.test.ts; this pins the wiring.
		it('lists the live stack on its response channel', async () => {
			const closed = createMockTab({ id: 'closed-1', name: 'Old chat' });
			const session = createMockSession({
				id: 'session-1',
				unifiedClosedTabHistory: [{ type: 'ai', tab: closed, unifiedIndex: 1, closedAt: 100 }],
			});
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			act(() => {
				onRemoteClosedTabCommandHandler?.(
					{ action: 'list', sessionId: 'session-1' },
					'closed-response'
				);
			});

			const send = window.maestro.process.sendRemoteClosedTabCommandResponse as ReturnType<
				typeof vi.fn
			>;
			await waitFor(() =>
				expect(send).toHaveBeenCalledWith('closed-response', {
					success: true,
					closedTabs: [
						{ index: 0, type: 'ai', label: 'Old chat', tabId: 'closed-1', closedAt: 100 },
					],
				})
			);
		});

		it('answers an empty stack with a failure rather than silence', async () => {
			const session = createMockSession({ id: 'session-1', unifiedClosedTabHistory: [] });
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			act(() => {
				onRemoteClosedTabCommandHandler?.(
					{ action: 'reopen', sessionId: 'session-1' },
					'closed-response'
				);
			});

			const send = window.maestro.process.sendRemoteClosedTabCommandResponse as ReturnType<
				typeof vi.fn
			>;
			await waitFor(() =>
				expect(send).toHaveBeenCalledWith('closed-response', {
					success: false,
					error: 'No closed tabs to reopen',
				})
			);
		});
	});

	describe('remote Recall command', () => {
		// `maestro-cli recall search` / `recall open` block on this reply. Recall is
		// the built-in Search (no Encore flag), so the reply is the search result.
		// The service is covered with the Recall service tests; this pins the wiring.
		it('answers on its response channel with the search result', async () => {
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [createMockSession()] })));

			act(() => {
				onRemoteRecallCommandHandler?.({ action: 'search', query: 'deploy' }, 'recall-response');
			});

			const send = window.maestro.process.sendRemoteRecallCommandResponse as ReturnType<
				typeof vi.fn
			>;
			await waitFor(() =>
				expect(send).toHaveBeenCalledWith(
					'recall-response',
					expect.objectContaining({
						success: true,
						hits: [],
					})
				)
			);
		});
	});

	describe('remote message-pin command', () => {
		// `maestro-cli tab pins` blocks on this reply. The service is covered in
		// messagePins.test.ts; this pins the wiring.
		it('answers a list with the tab pins on its response channel', async () => {
			const tab = createMockTab({
				id: 'tab-1',
				logs: [{ id: 'm1', timestamp: 10, source: 'user', text: 'Hello there' }],
				pinnedMessages: [
					{
						id: 'pin-1',
						logId: 'm1',
						source: 'user',
						timestamp: 10,
						title: 'Hello there',
						excerpt: 'Hello there',
						pinnedAt: 20,
					},
				],
			});
			const session = createMockSession({ id: 'session-1', aiTabs: [tab], activeTabId: 'tab-1' });
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			await act(async () => {
				onRemoteMessagePinCommandHandler?.(
					{ action: 'list', sessionId: 'session-1', tabId: 'tab-1' },
					'pin-response'
				);
			});

			const send = window.maestro.process.sendRemoteMessagePinCommandResponse as ReturnType<
				typeof vi.fn
			>;
			expect(send).toHaveBeenCalledWith(
				'pin-response',
				expect.objectContaining({
					success: true,
					pins: [expect.objectContaining({ id: 'pin-1', label: 'Hello there', loaded: true })],
				})
			);
		});

		it('answers an unknown tab with a failure rather than silence', async () => {
			renderHook(() => useRemoteIntegration(createDeps()));

			await act(async () => {
				onRemoteMessagePinCommandHandler?.(
					{ action: 'list', sessionId: 'session-1', tabId: 'missing' },
					'pin-response'
				);
			});

			const send = window.maestro.process.sendRemoteMessagePinCommandResponse as ReturnType<
				typeof vi.fn
			>;
			expect(send).toHaveBeenCalledWith('pin-response', {
				success: false,
				error: 'AI tab not found: missing',
			});
		});
	});

	describe('remote message delete', () => {
		// `maestro-cli tab delete-message` and a host's `delete_message` arrive
		// here. A refusal must reach the caller as a failure, never as silence.
		it('answers a delete on an unknown agent with a failure on its own channel', async () => {
			renderHook(() => useRemoteIntegration(createDeps()));

			act(() => {
				onRemoteDeleteMessageHandler?.(
					{ sessionId: 'missing', tabId: 'tab-1', messageId: 'm1' },
					'delete-response'
				);
			});

			const send = window.maestro.process.sendRemoteDeleteMessageResponse as ReturnType<
				typeof vi.fn
			>;
			await vi.waitFor(() => expect(send).toHaveBeenCalled(), { interval: 5 });
			expect(send).toHaveBeenCalledWith(
				'delete-response',
				expect.objectContaining({
					success: false,
					error: expect.stringContaining('No agent missing.'),
				})
			);
		});
	});

	describe('remote session refresh', () => {
		it('answers a refresh of an unknown tab with a failure on its own channel', async () => {
			renderHook(() => useRemoteIntegration(createDeps()));

			act(() => {
				onRemoteRefreshSessionHandler?.(
					{ action: 'refresh', sessionId: 'missing', tabId: 'tab-1' },
					'refresh-response'
				);
			});

			const send = window.maestro.process.sendRemoteRefreshSessionResponse as ReturnType<
				typeof vi.fn
			>;
			await vi.waitFor(() => expect(send).toHaveBeenCalled(), { interval: 5 });
			expect(send).toHaveBeenCalledWith('refresh-response', {
				success: false,
				error: 'That tab is no longer open.',
			});
		});
	});

	describe('remote clear error', () => {
		it('answers a clear on an unknown agent with a failure on its own channel', async () => {
			renderHook(() => useRemoteIntegration(createDeps()));

			act(() => {
				onRemoteClearAgentErrorsHandler?.(
					{ action: 'clear', sessionId: 'missing' },
					'clear-response'
				);
			});

			const send = window.maestro.process.sendRemoteClearAgentErrorsResponse as ReturnType<
				typeof vi.fn
			>;
			await vi.waitFor(() => expect(send).toHaveBeenCalled(), { interval: 5 });
			expect(send).toHaveBeenCalledWith('clear-response', {
				success: false,
				error: 'That agent is no longer open.',
			});
		});
	});

	describe('remote context operations', () => {
		// `maestro-cli tab compact|merge|transfer|continuity`. The handlers live in App's
		// hooks, so this hook only forwards; useAppRemoteEventListeners answers.
		// Each reply must reach the preload sender for its own channel.
		it.each([
			['compact', 'sendRemoteSummarizeContextResponse'],
			['merge', 'sendRemoteMergeContextResponse'],
			['transfer', 'sendRemoteTransferContextResponse'],
			['continuity', 'sendRemoteContinuityPreviewResponse'],
		] as const)('forwards %s as a window event whose reply uses %s', (op, sender) => {
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [] })));
			const listener = vi.fn((e: Event) => {
				(e as CustomEvent).detail.reply({ success: true, newTabId: 'tab-new' });
			});
			window.addEventListener('maestro:tabContextOp', listener);
			try {
				const request = { op, sessionId: 'session-1' };
				act(() => {
					contextOpHandlers[op]?.(request, `${op}-response`);
				});

				expect(listener).toHaveBeenCalledTimes(1);
				expect((listener.mock.calls[0][0] as CustomEvent).detail.request).toEqual(request);
				expect(window.maestro.process[sender]).toHaveBeenCalledWith(`${op}-response`, {
					success: true,
					newTabId: 'tab-new',
				});
			} finally {
				window.removeEventListener('maestro:tabContextOp', listener);
			}
		});
	});

	describe('remote Throughput Gauge command', () => {
		// Same contract as snooze: the CLI blocks on the reply, so every outcome
		// answers on the response channel. The service itself is covered in
		// throughputGaugeCommands.test.ts.
		const sent = () =>
			window.maestro.process.sendRemoteThroughputGaugeCommandResponse as ReturnType<typeof vi.fn>;

		it('answers a status read on its response channel', async () => {
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [] })));

			act(() => {
				onRemoteThroughputGaugeCommandHandler?.({ action: 'status' }, 'gauge-response');
			});

			await waitFor(() =>
				expect(sent()).toHaveBeenCalledWith(
					'gauge-response',
					expect.objectContaining({ success: true, status: expect.any(Object) })
				)
			);
		});

		it('answers a write with the enable hint while the feature is off', async () => {
			useSettingsStore.setState({
				encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, throughputGauge: false },
			});
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [] })));

			act(() => {
				onRemoteThroughputGaugeCommandHandler?.({ action: 'show' }, 'gauge-response');
			});

			await waitFor(() =>
				expect(sent()).toHaveBeenCalledWith(
					'gauge-response',
					expect.objectContaining({
						success: false,
						error: expect.stringContaining('maestro-cli encore enable throughput-gauge'),
					})
				)
			);
		});

		it('reports a verb that rejects to Sentry and still answers the caller', async () => {
			const failure = new Error('settings bridge gone');
			const { encoreFeatures, setThroughputGaugeSettings } = useSettingsStore.getState();
			useSettingsStore.setState({
				encoreFeatures: { ...encoreFeatures, throughputGauge: true },
				setThroughputGaugeSettings: vi.fn().mockRejectedValue(failure),
			});
			try {
				renderHook(() => useRemoteIntegration(createDeps({ sessions: [] })));

				act(() => {
					onRemoteThroughputGaugeCommandHandler?.(
						{ action: 'set', patch: { style: 'lcd' } },
						'gauge-response'
					);
				});

				await waitFor(() =>
					expect(sent()).toHaveBeenCalledWith('gauge-response', {
						success: false,
						error: 'settings bridge gone',
					})
				);
				expect(captureException).toHaveBeenCalledWith(
					failure,
					expect.objectContaining({ extra: expect.objectContaining({ action: 'set' }) })
				);
			} finally {
				useSettingsStore.setState({ encoreFeatures, setThroughputGaugeSettings });
			}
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

		it('answers a steering verb on its response channel', async () => {
			const deps = createDeps({ sessions: [createMockSession({ id: 'session-1' })] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				onRemoteAutoRunSteeringCommandHandler?.(
					{ action: 'list', sessionId: 'session-1' },
					'steer-response'
				);
			});

			// The answer is awaited (a hosted agent's comes from its host).
			await vi.waitFor(() =>
				expect(sent()).toHaveBeenCalledWith(
					'steer-response',
					expect.objectContaining({ success: true, steerable: false, pending: [], deliveries: [] })
				)
			);
		});

		it('reports a refusal rather than leaving the caller waiting', async () => {
			const deps = createDeps({ sessions: [createMockSession({ id: 'session-1' })] });

			renderHook(() => useRemoteIntegration(deps));

			act(() => {
				// No Auto Run is active, so there is no next task to hand a note to.
				onRemoteAutoRunSteeringCommandHandler?.(
					{ action: 'send', sessionId: 'session-1', text: 'steer left' },
					'steer-response'
				);
			});

			await vi.waitFor(() =>
				expect(sent()).toHaveBeenCalledWith(
					'steer-response',
					expect.objectContaining({ success: false })
				)
			);
		});
	});

	describe('remote rename tab', () => {
		it.each([
			['grok', undefined],
			['grok', 'claude-code'],
			['codex', 'grok'],
		] as const)(
			'keeps %s tabs with %s turn ownership locally named',
			async (toolType, turnProvider) => {
				const binding: NonNullable<AITab['nativeSessionBinding']> = {
					version: 1,
					state: 'bound',
					provider: 'grok',
					nativeSessionId: 'shared-native',
					accountRef: 'grok:fixture-account-a',
					host: { kind: 'ssh', identity: 'fixture-host-a' },
					cwd: '/fixture/project',
				};
				const tab = createMockTab({
					id: 'grok-tab',
					agentSessionId: 'shared-native',
					name: 'Original label',
					turnProvider,
					isGeneratingName: true,
					nativeSessionBinding: { ...binding, provider: toolType },
					providerSessions:
						toolType === 'codex'
							? { grok: { agentSessionId: 'shared-native', nativeSessionBinding: binding } }
							: undefined,
				});
				const sibling = createMockTab({
					id: 'sibling',
					agentSessionId: 'shared-native',
					name: 'Sibling',
					nativeSessionBinding: binding,
				});
				const session = createMockSession({ id: 'grok-agent', toolType, aiTabs: [tab, sibling] });
				const others = [
					{ ...binding, accountRef: 'grok:fixture-account-b' },
					{ ...binding, host: { kind: 'ssh' as const, identity: 'fixture-host-b' } },
				].map((nativeSessionBinding, index) =>
					createMockSession({
						id: `other-agent-${index}`,
						toolType: 'grok',
						aiTabs: [
							createMockTab({
								id: `other-tab-${index}`,
								agentSessionId: 'shared-native',
								name: 'Other label',
								nativeSessionBinding,
							}),
						],
					})
				);
				const deps = createDeps({ sessions: [session, ...others] });
				renderHook(() => useRemoteIntegration(deps));

				for (const name of ['Maestro local label', '']) {
					await act(async () => {
						await onRemoteRenameTabHandler?.(session.id, tab.id, name, 'grok-rename');
					});
					const [renamed, ...unchanged] = useSessionStore.getState().sessions;
					expect(renamed).toEqual({
						...session,
						aiTabs: [{ ...tab, name: name || null, isGeneratingName: false }, sibling],
					});
					expect(unchanged).toEqual(others);
					expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenLastCalledWith('grok-rename', {
						success: true,
					});
				}
				expect(mockAgentSessions.setSessionName).not.toHaveBeenCalled();
				expect(mockAgentSessions.updateSessionName).not.toHaveBeenCalled();
				expect(mockClaude.updateSessionName).not.toHaveBeenCalled();
				expect(mockHistory.updateSessionName).not.toHaveBeenCalled();
				expect(captureException).not.toHaveBeenCalled();
			}
		);

		it.each(['Codex label', ''])(
			'retains non-Grok metadata and History writes for %j',
			async (name) => {
				const tab = createMockTab({ id: 'codex-tab', agentSessionId: 'codex-native', name: 'Old' });
				const session = createMockSession({ id: 'codex-agent', toolType: 'codex', aiTabs: [tab] });
				const deps = createDeps({ sessions: [session] });
				renderHook(() => useRemoteIntegration(deps));
				await act(async () => {
					await onRemoteRenameTabHandler?.(session.id, tab.id, name, 'codex-rename');
				});
				expect(mockAgentSessions.setSessionName).toHaveBeenCalledWith(
					'codex',
					session.projectRoot,
					'codex-native',
					name || null
				);
				expect(mockHistory.updateSessionName).toHaveBeenCalledWith('codex-native', name);
				expect(useSessionStore.getState().sessions[0].aiTabs[0].name).toBe(name || null);
				expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('codex-rename', {
					success: true,
				});
				expect(mockClaude.updateSessionName).not.toHaveBeenCalled();
			}
		);

		const makeClaudeRenameSession = (
			tabOverrides: Partial<AITab> = {},
			sessionOverrides: Partial<Session> = {}
		) =>
			createMockSession({
				id: 'session-1',
				aiTabs: [
					createMockTab({
						id: 'tab-1',
						agentSessionId: 'agent-session-1',
						name: 'Old',
						...tabOverrides,
					}),
				],
				projectRoot: '/test/project',
				toolType: 'claude-code',
				...sessionOverrides,
			});

		const getTabName = (sessionId = 'session-1', tabId = 'tab-1') =>
			getSession(sessionId)?.aiTabs.find((t) => t.id === tabId)?.name;

		it('renames tab and persists to agent session before reporting success', async () => {
			mountRemote({ sessions: [makeClaudeRenameSession({ name: null })] });

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New Tab Name', 'rename-response');
			});

			expect(getTabName()).toBe('New Tab Name');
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

		it.each([
			{
				label: 'reports failure when session is not found',
				sessionId: 'missing-session',
				tabId: 'tab-1',
				expectedError: 'Session not found: missing-session',
			},
			{
				label: 'reports failure when tab is not found',
				sessionId: 'session-1',
				tabId: 'nonexistent',
				expectedError: 'Tab not found: nonexistent',
			},
		])('$label', async ({ sessionId, tabId, expectedError }) => {
			mountRemote({ sessions: [createMockSession({ id: 'session-1' })] });

			await act(async () => {
				await onRemoteRenameTabHandler?.(sessionId, tabId, 'New Name', 'rename-response');
			});

			expect(mockClaude.updateSessionName).not.toHaveBeenCalled();
			expect(mockAgentSessions.setSessionName).not.toHaveBeenCalled();
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('rename-response', {
				success: false,
				error: expectedError,
			});
		});

		it('does not report success when persistence fails', async () => {
			mockClaude.updateSessionName.mockRejectedValueOnce(new Error('disk full'));
			mountRemote({ sessions: [makeClaudeRenameSession()] });

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New Name', 'rename-response');
			});

			expect(getTabName()).toBe('Old');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('rename-response', {
				success: false,
				error: 'disk full',
			});
		});

		it('still renames when there are no history entries to relabel', async () => {
			mockHistory.updateSessionName.mockResolvedValueOnce(0);
			mountRemote({ sessions: [makeClaudeRenameSession()] });

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New Name', 'rename-response');
			});

			expect(getTabName()).toBe('New Name');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('rename-response', {
				success: true,
			});
		});

		it('still fails the rename when the history update throws', async () => {
			mockHistory.updateSessionName.mockRejectedValueOnce(new Error('history unreadable'));
			mountRemote({ sessions: [makeClaudeRenameSession()] });

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New Name', 'rename-response');
			});

			expect(getTabName()).toBe('Old');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('rename-response', {
				success: false,
				error: 'history unreadable',
			});
			expect(window.maestro.logger.log).toHaveBeenCalledWith(
				'error',
				'Failed to persist remote tab name:',
				undefined,
				expect.objectContaining({ message: 'history unreadable' })
			);
		});

		it('keeps the newest rename authoritative when an abandoned older one finishes last', async () => {
			mountRemote({ sessions: [makeClaudeRenameSession()] });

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

			const olderDone = onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Older', 'response-older');
			const newerDone = onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Newer', 'response-newer');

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

			expect(persistOrder).toEqual(['Older', 'Newer', 'Newer']);
			expect(getTabName()).toBe('Newer');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-older', {
				success: true,
			});
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-newer', {
				success: true,
			});
		});

		it('runs a newer rename when an older one never settles, and keeps it when the old one lands', async () => {
			vi.useFakeTimers();
			try {
				mountRemote({ sessions: [makeClaudeRenameSession()] });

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

				const hungDone = onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Hung', 'response-hung');
				await vi.advanceTimersByTimeAsync(0);
				expect(persistOrder).toEqual([]);

				const newerDone = onRemoteRenameTabHandler?.(
					'session-1',
					'tab-1',
					'Newer',
					'response-newer'
				);
				await vi.advanceTimersByTimeAsync(60_000);

				expect(persistOrder).toEqual(['Newer']);
				expect(getTabName()).toBe('Newer');
				expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-newer', {
					success: true,
				});
				await newerDone;

				landHung!();
				await vi.advanceTimersByTimeAsync(0);
				await hungDone;

				expect(persistOrder).toEqual(['Newer', 'Hung', 'Newer']);
				expect(getTabName()).toBe('Newer');
			} finally {
				vi.useRealTimers();
			}
		});

		it('re-applies a name the tab lost to a rename made outside this queue', async () => {
			vi.useFakeTimers();
			try {
				mountRemote({
					sessions: [makeClaudeRenameSession({ id: 'tab-parked' }, { id: 'session-parked' })],
				});
				const persistOrder: string[] = [];
				const neverSettles = new Promise<void>(() => {});
				mockClaude.updateSessionName.mockImplementation(
					async (_projectRoot: string, _agentSessionId: string, name: string) => {
						if (name === 'Hung') await neverSettles;
						persistOrder.push(name);
					}
				);

				void onRemoteRenameTabHandler?.('session-parked', 'tab-parked', 'Hung', 'response-hung');
				await vi.advanceTimersByTimeAsync(60_000);

				void onRemoteRenameTabHandler?.('session-parked', 'tab-parked', 'Beta', 'response-1');
				await vi.advanceTimersByTimeAsync(0);
				expect(persistOrder).toEqual(['Beta']);

				act(() => {
					updateAiTab('session-parked', 'tab-parked', (t) => ({ ...t, name: 'Gamma' }));
				});

				void onRemoteRenameTabHandler?.('session-parked', 'tab-parked', 'Beta', 'response-2');
				await vi.advanceTimersByTimeAsync(0);

				expect(persistOrder).toEqual(['Beta', 'Beta']);
				expect(getTabName('session-parked', 'tab-parked')).toBe('Beta');
				expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-2', {
					success: true,
				});
			} finally {
				vi.useRealTimers();
			}
		});

		it('reconciles the newest name when a stale rename writes the provider then fails on history', async () => {
			vi.useFakeTimers();
			try {
				mountRemote({ sessions: [makeClaudeRenameSession()] });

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
				mockHistory.updateSessionName.mockImplementation(async (_id: string, name: string) => {
					if (name === 'Stale') throw new Error('history write failed');
					return 1;
				});

				void onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Stale', 'response-stale');
				await vi.advanceTimersByTimeAsync(60_000);
				expect(providerName).toBeUndefined();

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

				landStaleProviderWrite!();
				await vi.advanceTimersByTimeAsync(0);

				expect(providerName).toBe('Newer');
				expect(getTabName()).toBe('Newer');
				expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenCalledWith('response-stale', {
					success: false,
					error: 'history write failed',
				});
			} finally {
				vi.useRealTimers();
			}
		});

		it('persists a remote rename to the name a tab was already auto-named', async () => {
			mountRemote({ sessions: [makeClaudeRenameSession({ name: null })] });
			const persistOrder: string[] = [];
			mockClaude.updateSessionName.mockImplementation(
				async (_projectRoot: string, _agentSessionId: string, name: string) => {
					persistOrder.push(name);
				}
			);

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
			mountRemote({
				sessions: [
					makeClaudeRenameSession(
						{},
						{
							aiTabs: [
								createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1', name: 'Old A' }),
								createMockTab({ id: 'tab-2', agentSessionId: 'agent-session-2', name: 'Old B' }),
							],
						}
					),
				],
			});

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

			const firstDone = onRemoteRenameTabHandler?.('session-1', 'tab-1', 'Tab One', 'response-one');
			const secondDone = onRemoteRenameTabHandler?.(
				'session-1',
				'tab-2',
				'Tab Two',
				'response-two'
			);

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
					false,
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
					false,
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
					false,
					'response-channel'
				);
			});

			expect(mockGit.createGist).not.toHaveBeenCalled();
			expect(mockProcess.sendRemoteCreateGistResponse).toHaveBeenCalledWith(
				'response-channel',
				expect.objectContaining({ success: false })
			);
		});

		// The CLI path raises no dialog. The secret screen's refusal goes back to
		// the caller as it is, and only `--allow-secrets` publishes past it.
		it('passes allowSecrets through and returns a secret-screen refusal untouched', async () => {
			const refusal = {
				success: false,
				error: 'Found 1 possible secret in the gist. Nothing was sent.',
				code: 'SECRETS_FOUND',
				secretFindings: [{ kind: 'github-token', line: 3, preview: '••••••••abcd' }],
			};
			mockGit.createGist.mockResolvedValueOnce(refusal);
			const tab = createMockTab({ id: 'tab-a', logs: [gistLog('user', 'topic A')] });
			const session = createMockSession({ id: 'session-1', aiTabs: [tab] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteCreateGistHandler?.(
					'session-1',
					'',
					false,
					undefined,
					false,
					'response-channel'
				);
			});

			expect(mockGit.createGist.mock.calls[0][5]).toEqual({ allowSecrets: false });
			expect(mockProcess.sendRemoteCreateGistResponse).toHaveBeenCalledWith(
				'response-channel',
				refusal
			);

			await act(async () => {
				await onRemoteCreateGistHandler?.(
					'session-1',
					'',
					false,
					undefined,
					true,
					'response-channel'
				);
			});

			expect(mockGit.createGist.mock.calls[1][5]).toEqual({ allowSecrets: true });
		});

		it('still publishes every open tab when no session is requested', async () => {
			const tabA = createMockTab({ id: 'tab-a', logs: [gistLog('user', 'topic A')] });
			const tabB = createMockTab({ id: 'tab-b', logs: [gistLog('user', 'topic B')] });
			const session = createMockSession({ id: 'session-1', aiTabs: [tabA, tabB] });
			const deps = createDeps({ sessions: [session] });

			renderHook(() => useRemoteIntegration(deps));

			await act(async () => {
				await onRemoteCreateGistHandler?.(
					'session-1',
					'',
					false,
					undefined,
					false,
					'response-channel'
				);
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
				mountRemote();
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

		it('does NOT synthesize a tabId from activeTabId when caller omits tabId', () => {
			mountRemote({
				sessions: [
					createMockSession({
						id: 'session-1',
						name: 'Pedsidian-chain-7',
						aiTabs: [createMockTab({ id: 'tab-foreground', name: 'Foreground Tab' })],
						activeTabId: 'tab-foreground',
					}),
				],
			});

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
			mountRemote({
				sessions: [
					createMockSession({
						id: 'session-1',
						name: 'Some Agent',
						aiTabs: [
							createMockTab({ id: 'tab-foreground', name: 'Foreground Tab' }),
							createMockTab({ id: 'tab-target', name: 'Target Tab' }),
						],
						activeTabId: 'tab-foreground',
					}),
				],
			});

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

		it.each([
			{
				label: 'still resolves project (agent) name when sessionId is provided without tabId',
				sessions: [createMockSession({ id: 'session-1', name: 'Pedsidian', aiTabs: [] })],
				payload: {
					title: 'Heads up',
					message: 'Cron fired',
					color: 'theme',
					sessionId: 'session-1',
				},
				expectedProject: 'Pedsidian',
				expectedSessionId: 'session-1',
			},
			{
				label: 'shows an explicit sourceAgent label in the header without any sessionId',
				sessions: [] as Session[],
				payload: {
					title: 'Watchdog',
					message: 'Discover broken',
					color: 'red',
					sourceAgent: 'Maestro Marketing · Twitter Watchdog',
				},
				expectedProject: 'Maestro Marketing · Twitter Watchdog',
				expectedSessionId: undefined,
			},
			{
				label: 'prefers an explicit sourceAgent label over the store-resolved session name',
				sessions: [createMockSession({ id: 'session-1', name: 'Maestro Marketing', aiTabs: [] })],
				payload: {
					title: 'Post stalled',
					message: 'Approved drafts not posting',
					color: 'orange',
					sessionId: 'session-1',
					sourceAgent: 'Twitter Post',
				},
				expectedProject: 'Twitter Post',
				expectedSessionId: 'session-1',
			},
		])('$label', ({ sessions, payload, expectedProject, expectedSessionId }) => {
			mountRemote({ sessions });

			act(() => {
				onRemoteNotifyToastHandler?.(payload as any);
			});

			const toasts = useNotificationStore.getState().toasts;
			expect(toasts).toHaveLength(1);
			expect(toasts[0]?.project).toBe(expectedProject);
			expect(toasts[0]?.sessionId).toBe(expectedSessionId);
			expect(toasts[0]?.tabId).toBeUndefined();
			expect(toasts[0]?.tabName).toBeUndefined();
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

		it('acknowledges the ready HTML revision even while its stage is hidden', async () => {
			const deps = createDeps();
			renderHook(() => useRemoteIntegration(deps));
			const frame = document.createElement('iframe');
			document.body.appendChild(frame);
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
			expect(useModalStore.getState().isOpen('concertoStage')).toBe(false);
			frame.remove();
		});

		it('leaves the stage closed when an agent requests a designer inspection', () => {
			renderHook(() => useRemoteIntegration(createDeps()));
			act(() => {
				onRemoteMovementHandler?.({ op: 'begin', id: 'mockup', title: 'Mockup' });
			});
			useModalStore.getState().closeModal('concertoStage');

			act(() => {
				onRequestMovementDesignerInspectionHandler?.('mockup', 21, 'inspection-response');
			});

			expect(useModalStore.getState().isOpen('concertoStage')).toBe(false);
			expect(mockProcess.sendMovementDesignerInspectionResponse).toHaveBeenCalledWith(
				'inspection-response',
				null
			);
		});

		it('leaves a minimized panel minimized when an agent requests a designer inspection', () => {
			renderHook(() => useRemoteIntegration(createDeps()));
			act(() => {
				onRemoteMovementHandler?.({ op: 'begin', id: 'mockup', title: 'Mockup' });
				useMovementStore.getState().setItemMinimized('mockup', true);
				useModalStore.getState().openModal('concertoStage');
			});
			const items = useMovementStore.getState().items;

			act(() => {
				onRequestMovementDesignerInspectionHandler?.('mockup', 21, 'inspection-response');
			});

			expect(useMovementStore.getState().items[0].minimized).toBe(true);
			expect(useMovementStore.getState().items).toBe(items);
			expect(mockProcess.sendMovementDesignerInspectionResponse).toHaveBeenCalledWith(
				'inspection-response',
				null
			);
			expect(useModalStore.getState().isOpen('concertoStage')).toBe(true);
		});

		it('returns unavailable when the requested inspection panel does not exist', () => {
			renderHook(() => useRemoteIntegration(createDeps()));
			useModalStore.getState().openModal('concertoStage');

			act(() => {
				onRequestMovementDesignerInspectionHandler?.('missing', 21, 'inspection-response');
			});

			expect(mockProcess.sendMovementDesignerInspectionResponse).toHaveBeenCalledWith(
				'inspection-response',
				null
			);
			expect(useMovementStore.getState().items).toEqual([]);
			expect(useModalStore.getState().isOpen('concertoStage')).toBe(true);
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
				useModalStore.getState().openModal('concertoStage');
				renderHook(() => useRemoteIntegration(createDeps()));
				act(() => {
					onRemoteMovementHandler?.({
						op: 'add',
						id: 'mockup',
						viewType: 'html',
						body: '<button>Continue</button>',
						revision: 21,
					});
					onRemoteMovementHandler?.({ op: 'begin', id: 'overlapping-panel' });
					onRequestMovementDesignerInspectionHandler?.('mockup', 21, 'inspection-response');
				});

				expect(useMovementStore.getState().items.map((item) => item.id)).toEqual([
					'overlapping-panel',
					'mockup',
				]);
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
				useModalStore.getState().closeModal('concertoStage');
				rafSpy.mockRestore();
				frame.remove();
			}
		});
	});

	describe('tab change broadcasting', () => {
		const findSessionCaches = (sessionId: string) =>
			vi
				.mocked(useRef)
				.mock.results.map(({ value }) => value?.current)
				.filter(
					(value): value is Map<string, unknown> => value instanceof Map && value.has(sessionId)
				);

		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('releases removed session IDs from the live comparison caches after a tick', () => {
			const session = createMockSession({ id: 'retired-session' });
			const { unmount } = mountRemote({ sessions: [session], isLiveMode: true });
			vi.advanceTimersByTime(500);
			expect(mockWeb.broadcastSessionState).toHaveBeenCalledWith(
				session.id,
				session.state,
				expect.objectContaining({ name: session.name })
			);
			const caches = findSessionCaches(session.id);
			expect(caches.length).toBeGreaterThanOrEqual(2);
			act(() => useSessionStore.setState({ sessions: [] }));
			vi.advanceTimersByTime(500);
			for (const cache of caches) expect([...cache.keys()]).toEqual([]);
			unmount();
		});

		it('discards an unconsumed selection when its session disappears before the next tick', () => {
			const session = createMockSession({ id: 'retired-selection' });
			const { unmount } = mountRemote({ sessions: [session], isLiveMode: true });
			vi.advanceTimersByTime(500);
			noteDesktopAiTabSelection(session.id, session.activeTabId!);
			act(() => useSessionStore.setState({ sessions: [] }));
			vi.advanceTimersByTime(500);
			expect(consumeDesktopAiTabSelection(session.id, session.activeTabId!)).toBe(false);
			unmount();
		});

		it('does not retain desktop selections while Live mode is inactive', () => {
			const session = createMockSession({ id: 'offline-selection' });
			const { unmount } = mountRemote({ sessions: [session], isLiveMode: false });
			noteDesktopAiTabSelection(session.id, session.activeTabId!);
			expect(consumeDesktopAiTabSelection(session.id, session.activeTabId!)).toBe(false);
			unmount();
		});

		it('releases comparison and pending selection state when Live mode stops', () => {
			const session = createMockSession({ id: 'stopped-session' });
			const deps = createDeps({ sessions: [session], isLiveMode: true });
			const { rerender, unmount } = renderHook(
				({ live }) => useRemoteIntegration({ ...deps, isLiveMode: live }),
				{ initialProps: { live: true } }
			);
			vi.advanceTimersByTime(500);
			const caches = findSessionCaches(session.id);
			expect(caches.length).toBeGreaterThanOrEqual(2);
			noteDesktopAiTabSelection(session.id, session.activeTabId!);
			rerender({ live: false });
			for (const cache of caches) expect(cache.size).toBe(0);
			expect(consumeDesktopAiTabSelection(session.id, session.activeTabId!)).toBe(false);
			unmount();
		});

		it('bounds bookkeeping to current inventory through fixed ticks and session churn', () => {
			const tab = createMockTab({
				inputValue: 'Synthetic input',
				logs: [{ id: 'response', timestamp: 10, source: 'ai', text: 'Synthetic response' }],
			});
			const session = createMockSession({
				id: 'inventory-one',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			const { unmount } = mountRemote({ sessions: [session], isLiveMode: true });
			vi.advanceTimersByTime(500);
			const caches = findSessionCaches(session.id);
			expect(caches.length).toBeGreaterThanOrEqual(2);
			vi.advanceTimersByTime(2000);
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(1);
			expect(mockWeb.broadcastSessionState).toHaveBeenCalledTimes(1);
			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				session.id,
				expect.arrayContaining([
					expect.objectContaining({ id: tab.id, inputValue: 'Synthetic input' }),
				]),
				tab.id,
				false
			);
			expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual(tab.logs);
			for (const id of ['inventory-two', 'inventory-three', session.id]) {
				act(() => useSessionStore.setState({ sessions: [{ ...session, id }] }));
				vi.advanceTimersByTime(500);
				for (const cache of caches) expect([...cache.keys()]).toEqual([id]);
			}
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(4);
			expect(mockWeb.broadcastSessionState).toHaveBeenCalledTimes(4);
			unmount();
			for (const cache of caches) expect(cache.size).toBe(0);
		});

		it('rebroadcasts a tab only when the tab or the agent settings it reports change', () => {
			const tab = createMockTab({ id: 'cached-tab', name: 'First' });
			const session = createMockSession({
				id: 'cached-agent',
				customModel: 'opus',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			const { unmount } = mountRemote({ sessions: [session], isLiveMode: true });
			vi.advanceTimersByTime(500);
			const tick = (next: Session) => {
				act(() => useSessionStore.setState({ sessions: [next] }));
				vi.advanceTimersByTime(500);
			};
			const lastBroadcastTab = () => mockWeb.broadcastTabsChange.mock.lastCall![1][0];
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(1);

			// The agent is replaced, its tabs and their settings are not.
			tick({ ...session, name: 'Renamed agent' });
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(1);

			// The same tab object reports a new effective model.
			const retuned = { ...session, customModel: 'sonnet' };
			tick(retuned);
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(2);
			expect(lastBroadcastTab()).toEqual(expect.objectContaining({ effectiveModel: 'sonnet' }));

			tick({ ...retuned, aiTabs: [{ ...tab, name: 'Second' }] });
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(3);
			expect(lastBroadcastTab()).toEqual(expect.objectContaining({ name: 'Second' }));
			unmount();
		});

		it('restarts with an initial broadcast without replaying off-mode intent or multiplying owners', () => {
			const originalSubscribe = mockProcess.onRemoteCommand.getMockImplementation()!;
			const released = vi.fn();
			mockProcess.onRemoteCommand.mockImplementation((...args) => {
				const stop = originalSubscribe(...args);
				return () => {
					released();
					stop();
				};
			});
			try {
				const session = createMockSession({ id: 'lifecycle-session' });
				const deps = createDeps({ sessions: [session], isLiveMode: true });
				const before = vi.getTimerCount();
				const { rerender, unmount } = renderHook(
					({ live }) => useRemoteIntegration({ ...deps, isLiveMode: live }),
					{ initialProps: { live: true } }
				);
				expect(vi.getTimerCount()).toBe(before + 1);
				vi.advanceTimersByTime(500);
				rerender({ live: false });
				expect(vi.getTimerCount()).toBe(before);
				noteDesktopAiTabSelection(session.id, session.activeTabId!);
				rerender({ live: true });
				expect(vi.getTimerCount()).toBe(before + 1);
				vi.advanceTimersByTime(500);
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(2);
				expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
					session.id,
					expect.any(Array),
					session.activeTabId,
					false
				);
				noteDesktopAiTabSelection(session.id, session.activeTabId!);
				expect(mockProcess.onRemoteCommand).toHaveBeenCalledTimes(1);
				unmount();
				expect(released).toHaveBeenCalledTimes(1);
				expect(vi.getTimerCount()).toBe(before);
				expect(consumeDesktopAiTabSelection(session.id, session.activeTabId!)).toBe(false);
				noteDesktopAiTabSelection(session.id, session.activeTabId!);
				expect(consumeDesktopAiTabSelection(session.id, session.activeTabId!)).toBe(false);
				const again = renderHook(() => useRemoteIntegration(deps));
				vi.advanceTimersByTime(500);
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(3);
				expect(mockProcess.onRemoteCommand).toHaveBeenCalledTimes(2);
				again.unmount();
				expect(released).toHaveBeenCalledTimes(2);
				expect(vi.getTimerCount()).toBe(before);
			} finally {
				mockProcess.onRemoteCommand.mockImplementation(originalSubscribe);
			}
		});

		it('broadcasts an empty surviving tab inventory without treating a closed tab as navigation', () => {
			const session = createMockSession({ id: 'closed-tab-session' });
			const { unmount } = mountRemote({ sessions: [session], isLiveMode: true });
			vi.advanceTimersByTime(500);
			noteDesktopAiTabSelection(session.id, session.activeTabId!);
			act(() =>
				useSessionStore.setState({ sessions: [{ ...session, aiTabs: [], activeTabId: '' }] })
			);
			vi.advanceTimersByTime(500);
			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(session.id, [], '', false);
			unmount();
		});

		it('skips an unchanged agent object but still sees a replaced one and a desktop selection', () => {
			const tab = createMockTab({ name: 'Before' });
			const session = createMockSession({
				id: 'gated-session',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			const { unmount } = mountRemote({ sessions: [session], isLiveMode: true });
			vi.advanceTimersByTime(500);
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(1500);
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(1);

			noteDesktopAiTabSelection(session.id, tab.id);
			act(() => useSessionStore.setState({ sessions: [session] }));
			vi.advanceTimersByTime(500);
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(2);
			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				session.id,
				expect.any(Array),
				tab.id,
				true
			);

			act(() =>
				useSessionStore.setState({
					sessions: [{ ...session, aiTabs: [{ ...tab, name: 'After' }] }],
				})
			);
			vi.advanceTimersByTime(500);
			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(3);
			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				session.id,
				expect.arrayContaining([expect.objectContaining({ id: tab.id, name: 'After' })]),
				tab.id,
				false
			);
			unmount();
		});

		it('broadcasts tab changes to web clients when in live mode', () => {
			mountRemote({
				sessions: [
					createMockSession({
						id: 'session-1',
						aiTabs: [createMockTab({ id: 'tab-1' })],
						activeTabId: 'tab-1',
					}),
				],
				isLiveMode: true,
			});

			vi.advanceTimersByTime(500);

			expect(mockWeb.broadcastTabsChange).toHaveBeenCalledWith(
				'session-1',
				expect.arrayContaining([expect.objectContaining({ id: 'tab-1' })]),
				'tab-1',
				false
			);
		});

		it.each([
			{
				label: 'does not mark a lifecycle-driven active-tab transition as focus-changing',
				explicitDesktop: false,
			},
			{
				label: 'marks an explicit desktop AI-tab selection as focus-changing',
				explicitDesktop: true,
			},
		])('$label', ({ explicitDesktop }) => {
			mountRemote({
				sessions: [
					createMockSession({
						id: 'session-1',
						aiTabs: [createMockTab({ id: 'tab-1' }), createMockTab({ id: 'tab-2' })],
						activeTabId: 'tab-1',
					}),
				],
				isLiveMode: true,
			});
			vi.advanceTimersByTime(500);

			if (explicitDesktop) noteDesktopAiTabSelection('session-1', 'tab-2');
			useSessionStore.getState().updateSession('session-1', { activeTabId: 'tab-2' });
			vi.advanceTimersByTime(500);

			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				'session-1',
				expect.arrayContaining([expect.objectContaining({ id: 'tab-2' })]),
				'tab-2',
				explicitDesktop
			);
		});

		it.each([
			{ label: 'marks a foreground remote tab create as focus-changing', background: undefined },
			{ label: 'leaves a background remote tab create unfocused', background: true },
		])('$label', ({ background }) => {
			mountRemote({ sessions: [createMockSession({ id: 'session-1' })], isLiveMode: true });
			vi.advanceTimersByTime(500);

			act(() => {
				onRemoteNewTabHandler?.('session-1', 'response-channel-1', background);
			});
			vi.advanceTimersByTime(500);

			const createdTab = getSession()?.aiTabs.at(-1);
			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				'session-1',
				background
					? expect.anything()
					: expect.arrayContaining([expect.objectContaining({ id: createdTab?.id })]),
				background ? expect.anything() : createdTab?.id,
				!background
			);
		});

		it('does not broadcast when live mode is disabled', () => {
			mountRemote({
				sessions: [
					createMockSession({
						id: 'session-1',
						aiTabs: [createMockTab({ id: 'tab-1' })],
						activeTabId: 'tab-1',
					}),
				],
				isLiveMode: false,
			});

			vi.advanceTimersByTime(1000);
			expect(mockWeb.broadcastTabsChange).not.toHaveBeenCalled();
		});

		it('does zero periodic polling and zero broadcasts when 0 web clients are connected, and syncs immediately when a client connects', async () => {
			let clientCount = 0;
			let notifySubscribers: ((active: boolean) => void) | undefined;
			const getConnectedClients = vi.fn(async () => clientCount);
			const prevWebserver = window.maestro.webserver;
			const prevSessions = window.maestro.sessions;
			window.maestro = {
				...window.maestro,
				webserver: {
					...prevWebserver,
					getConnectedClients,
				} as typeof window.maestro.webserver,
				sessions: {
					...prevSessions,
					onTranscriptSubscribersChanged: (handler) => {
						notifySubscribers = handler;
						return () => {
							notifySubscribers = undefined;
						};
					},
				} as typeof window.maestro.sessions,
			};
			try {
				const tab = createMockTab({ id: 'tab-1', name: 'Initial' });
				const session = createMockSession({
					id: 'gated-clients-session',
					state: 'idle',
					aiTabs: [tab],
					activeTabId: 'tab-1',
				});
				const beforeTimers = vi.getTimerCount();
				const { unmount } = mountRemote({ sessions: [session], isLiveMode: true });
				await act(async () => {
					await Promise.resolve();
				});

				// 0 web clients -> zero timers scheduled and zero broadcasts even across store churn & time.
				expect(getConnectedClients).toHaveBeenCalledTimes(1);
				expect(vi.getTimerCount()).toBe(beforeTimers);
				act(() => {
					useSessionStore.setState({
						sessions: [{ ...session, state: 'busy' }],
					});
				});
				vi.advanceTimersByTime(10_000);
				expect(mockWeb.broadcastTabsChange).not.toHaveBeenCalled();
				expect(mockWeb.broadcastSessionState).not.toHaveBeenCalled();
				expect(vi.getTimerCount()).toBe(beforeTimers);

				// Client connects (0 -> 1): immediate initial sync without waiting for any interval!
				clientCount = 1;
				await act(async () => {
					notifySubscribers?.(true);
					await Promise.resolve();
				});
				expect(mockWeb.broadcastSessionState).toHaveBeenCalledTimes(1);
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(1);
				// Idle after sync: zero periodic timers remain running.
				expect(vi.getTimerCount()).toBe(beforeTimers);

				// Subsequent store updates coalesce via debounced subscription.
				act(() => {
					useSessionStore.setState({
						sessions: [{ ...session, state: 'idle', aiTabs: [{ ...tab, name: 'Edit 1' }] }],
					});
					useSessionStore.setState({
						sessions: [{ ...session, state: 'idle', aiTabs: [{ ...tab, name: 'Edit 2' }] }],
					});
				});
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(1);
				vi.advanceTimersByTime(250);
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(2);
				expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
					'gated-clients-session',
					expect.arrayContaining([expect.objectContaining({ id: 'tab-1', name: 'Edit 2' })]),
					'tab-1',
					false
				);
				expect(vi.getTimerCount()).toBe(beforeTimers);

				// Last web client disconnects (1 -> 0): stops store sync and clears caches.
				clientCount = 0;
				act(() => {
					notifySubscribers?.(false);
				});
				act(() => {
					useSessionStore.setState({
						sessions: [{ ...session, state: 'busy', aiTabs: [{ ...tab, name: 'Edit 3' }] }],
					});
				});
				vi.advanceTimersByTime(5_000);
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(2);
				expect(vi.getTimerCount()).toBe(beforeTimers);

				unmount();
			} finally {
				window.maestro = {
					...window.maestro,
					webserver: prevWebserver,
					sessions: prevSessions,
				};
			}
		});

		it('resumes broadcasting immediately when a client reconnects during replay grace after an undelivered mutation and ignores stale false replies', async () => {
			let clientCount = 1;
			let notifySubscribers: ((active: boolean) => void) | undefined;
			const getConnectedClients = vi.fn(async () => clientCount);
			let resolveStaleBroadcast: ((delivered: boolean) => void) | undefined;
			const prevWebserver = window.maestro.webserver;
			const prevSessions = window.maestro.sessions;
			mockWeb.broadcastSessionState.mockImplementation(async () => clientCount > 0);
			mockWeb.broadcastTabsChange.mockImplementation(async () => clientCount > 0);
			window.maestro = {
				...window.maestro,
				webserver: {
					...prevWebserver,
					getConnectedClients,
				} as typeof window.maestro.webserver,
				sessions: {
					...prevSessions,
					onTranscriptSubscribersChanged: (handler) => {
						notifySubscribers = handler;
						return () => {
							notifySubscribers = undefined;
						};
					},
				} as typeof window.maestro.sessions,
			};
			try {
				const tab = createMockTab({ id: 'tab-1', name: 'Initial' });
				const session = createMockSession({
					id: 'reconnect-grace-session',
					state: 'idle',
					aiTabs: [tab],
					activeTabId: 'tab-1',
				});
				const { unmount } = mountRemote({ sessions: [session], isLiveMode: true });
				await act(async () => {
					await Promise.resolve();
				});
				expect(mockWeb.broadcastSessionState).toHaveBeenCalledTimes(1);
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(1);

				// Last client disconnects, and a desktop mutation runs while disconnected -> broadcast returns false.
				clientCount = 0;
				await act(async () => {
					useSessionStore.setState({
						sessions: [{ ...session, state: 'busy', aiTabs: [{ ...tab, name: 'While Gone' }] }],
					});
					vi.advanceTimersByTime(250);
					await Promise.resolve();
					await Promise.resolve();
				});
				expect(mockWeb.broadcastSessionState).toHaveBeenCalledTimes(2);

				// Store updates while disconnected are skipped (detached from session store).
				const callsBeforeReconnect = mockWeb.broadcastTabsChange.mock.calls.length;
				act(() => {
					useSessionStore.setState({
						sessions: [{ ...session, state: 'idle', aiTabs: [{ ...tab, name: 'Still Gone' }] }],
					});
					vi.advanceTimersByTime(1000);
				});
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(callsBeforeReconnect);

				// Client reconnects within replay grace: main pushes `true` (connected clients 0 -> 1).
				clientCount = 1;
				await act(async () => {
					notifySubscribers?.(true);
					await Promise.resolve();
					await Promise.resolve();
				});
				const stateCallsAfterReconnect = mockWeb.broadcastSessionState.mock.calls.length;
				const tabCallsAfterReconnect = mockWeb.broadcastTabsChange.mock.calls.length;
				expect(tabCallsAfterReconnect).toBeGreaterThan(callsBeforeReconnect);

				// Subsequent desktop changes broadcast immediately.
				await act(async () => {
					useSessionStore.setState({
						sessions: [
							{ ...session, state: 'busy', aiTabs: [{ ...tab, name: 'After Reconnect' }] },
						],
					});
					vi.advanceTimersByTime(250);
					await Promise.resolve();
				});
				expect(mockWeb.broadcastSessionState).toHaveBeenCalledTimes(stateCallsAfterReconnect + 1);
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(tabCallsAfterReconnect + 1);
				expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
					'reconnect-grace-session',
					expect.arrayContaining([
						expect.objectContaining({ id: 'tab-1', name: 'After Reconnect' }),
					]),
					'tab-1',
					false
				);

				// A stale in-flight broadcast returning `false` after a newer reconnect must NOT detach sync.
				mockWeb.broadcastSessionState.mockImplementationOnce(
					() =>
						new Promise<boolean>((resolve) => {
							resolveStaleBroadcast = resolve;
						})
				);
				await act(async () => {
					useSessionStore.setState({
						sessions: [{ ...session, state: 'idle', aiTabs: [{ ...tab, name: 'In Flight' }] }],
					});
					vi.advanceTimersByTime(250);
					await Promise.resolve();
				});
				// Newer presence refresh advances epoch before the stale reply settles.
				await act(async () => {
					notifySubscribers?.(true);
					await Promise.resolve();
				});
				await act(async () => {
					resolveStaleBroadcast?.(false);
					await Promise.resolve();
					await Promise.resolve();
				});
				const tabCallsBeforeFinal = mockWeb.broadcastTabsChange.mock.calls.length;
				await act(async () => {
					useSessionStore.setState({
						sessions: [{ ...session, state: 'busy', aiTabs: [{ ...tab, name: 'Still Active' }] }],
					});
					vi.advanceTimersByTime(250);
					await Promise.resolve();
				});
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(tabCallsBeforeFinal + 1);

				unmount();
			} finally {
				window.maestro = {
					...window.maestro,
					webserver: prevWebserver,
					sessions: prevSessions,
				};
			}
		});

		it('starts broadcasting live session states when first legacy/CLI client joins a bridge-only host', async () => {
			let clientCount = 1;
			let nonBridge = false;
			let notifySubscribers: ((active: boolean) => void) | undefined;
			const getConnectedClients = vi.fn(async () => clientCount);
			const hasNonBridgeClients = vi.fn(async () => nonBridge);
			const prevWebserver = window.maestro.webserver;
			const prevSessions = window.maestro.sessions;
			mockWeb.broadcastSessionState.mockResolvedValue(true);
			mockWeb.broadcastTabsChange.mockResolvedValue(true);
			window.maestro = {
				...window.maestro,
				webserver: {
					...prevWebserver,
					getConnectedClients,
					hasNonBridgeClients,
				} as typeof window.maestro.webserver,
				sessions: {
					...prevSessions,
					onTranscriptSubscribersChanged: (handler) => {
						notifySubscribers = handler;
						return () => {
							notifySubscribers = undefined;
						};
					},
				} as typeof window.maestro.sessions,
			};
			try {
				const tab = createMockTab({ id: 'tab-1', name: 'Initial' });
				const session = createMockSession({
					id: 'bridge-to-cli-session',
					state: 'idle',
					aiTabs: [tab],
					activeTabId: 'tab-1',
				});
				const { unmount } = mountRemote({ sessions: [session], isLiveMode: true });
				await act(async () => {
					await Promise.resolve();
					await Promise.resolve();
				});

				// Bridge-only host: tab inventory broadcasts, legacy session state broadcasts stay gated off.
				expect(mockWeb.broadcastTabsChange).toHaveBeenCalledTimes(1);
				expect(mockWeb.broadcastSessionState).not.toHaveBeenCalled();

				// Desktop state change while bridge-only does not broadcast session state.
				await act(async () => {
					useSessionStore.setState({
						sessions: [{ ...session, state: 'busy' }],
					});
					vi.advanceTimersByTime(250);
					await Promise.resolve();
				});
				expect(mockWeb.broadcastSessionState).not.toHaveBeenCalled();

				// First CLI/legacy client joins (total clients 1 -> 2, hasNonBridgeClients false -> true).
				clientCount = 2;
				nonBridge = true;
				await act(async () => {
					notifySubscribers?.(true);
					await Promise.resolve();
					await Promise.resolve();
					vi.advanceTimersByTime(250);
					await Promise.resolve();
				});
				expect(mockWeb.broadcastSessionState).toHaveBeenCalledTimes(1);
				expect(mockWeb.broadcastSessionState).toHaveBeenLastCalledWith(
					'bridge-to-cli-session',
					'busy',
					expect.objectContaining({ name: session.name })
				);

				// Subsequent desktop state transitions broadcast immediately on the debounce tick.
				await act(async () => {
					useSessionStore.setState({
						sessions: [{ ...session, state: 'idle' }],
					});
					vi.advanceTimersByTime(250);
					await Promise.resolve();
				});
				expect(mockWeb.broadcastSessionState).toHaveBeenCalledTimes(2);
				expect(mockWeb.broadcastSessionState).toHaveBeenLastCalledWith(
					'bridge-to-cli-session',
					'idle',
					expect.objectContaining({ name: session.name })
				);

				unmount();
			} finally {
				window.maestro = {
					...window.maestro,
					webserver: prevWebserver,
					sessions: prevSessions,
				};
			}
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
	describe('Ensemble provider bridge ownership', () => {
		it('renames native metadata with the target tab provider', async () => {
			const tab = createMockTab({
				id: 'tab-1',
				agentSessionId: 'codex-native',
				tabProvider: 'codex',
			});
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				projectRoot: '/test/project',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));
			await act(async () => {
				await onRemoteRenameTabHandler?.(session.id, tab.id, 'New name', 'response');
			});
			expect(mockAgentSessions.setSessionName).toHaveBeenCalledWith(
				'codex',
				'/test/project',
				'codex-native',
				'New name'
			);
			expect(mockClaude.updateSessionName).not.toHaveBeenCalled();
		});

		it('broadcasts provider-only selection changes with separate default and turn owners', () => {
			vi.useFakeTimers();
			const tab = createMockTab({ id: 'tab-1', tabProvider: 'codex', turnProvider: 'claude-code' });
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session], isLiveMode: true })));
			vi.advanceTimersByTime(500);
			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				session.id,
				expect.arrayContaining([
					expect.objectContaining({
						provider: 'codex',
						tabProvider: 'codex',
						agentProvider: 'claude-code',
						turnProvider: 'claude-code',
					}),
				]),
				tab.id,
				false
			);
			useSessionStore
				.getState()
				.updateSession(session.id, { aiTabs: [{ ...tab, tabProvider: 'claude-code' }] });
			vi.advanceTimersByTime(500);
			expect(mockWeb.broadcastTabsChange).toHaveBeenLastCalledWith(
				session.id,
				expect.arrayContaining([
					expect.objectContaining({ provider: 'claude-code', tabProvider: 'claude-code' }),
				]),
				tab.id,
				false
			);
		});

		it('reads a parked native transcript through its captured provider', async () => {
			mockAgentSessions.read.mockResolvedValueOnce({ messages: [], total: 0, hasMore: false });
			const tab = createMockTab({
				id: 'tab-1',
				agentSessionId: 'claude-native',
				providerSessions: { codex: { agentSessionId: 'codex-native' } },
			});
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				projectRoot: '/test/project',
				aiTabs: [tab],
			});
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));
			await act(async () => {
				await onRemoteCreateGistHandler?.(session.id, '', false, 'codex-native', false, 'response');
			});
			expect(mockAgentSessions.read).toHaveBeenCalledWith(
				'codex',
				'/test/project',
				'codex-native',
				expect.anything(),
				undefined
			);
		});
	});

	// `maestro-cli tab rename` and `tab star` act on the tab the same way in every mode, and a hosted
	// agent's host gets them first, as the Rename Tab modal and the tab strip's star send them. The
	// sixth live pass found both answered success on a hosted tab while the next sync drew the old
	// name and no star again.
	const hydrateBoxPeer = (tabIds: string[] = ['tab-1']) => {
		const { peer } = replacePeerAgents(
			createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
			[{ id: 'h1', name: 'Docs', toolType: 'claude-code', aiTabs: tabIds.map((id) => ({ id })) }],
			[],
			1
		);
		usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
	};

	describe('mode parity: maestro-cli tab rename and star reach a hosted agent host', () => {
		const act$ = vi.fn();
		const hostCalls = () => act$.mock.calls.map(([, , action]) => action);

		beforeEach(() => {
			usePeerMirrorStore.setState(usePeerMirrorStore.getInitialState());
			useSettingsStore.setState({ federationHostedAgents: true });
			act$.mockReset();
			act$.mockImplementation(async (_peer: string, _agent: string, action: { kind: string }) => ({
				ok: true,
				result: { kind: action.kind, tabId: 'tab-1' },
			}));
			hydrateBoxPeer();
		});

		afterEach(() => {
			usePeerMirrorStore.setState(usePeerMirrorStore.getInitialState());
			useSettingsStore.setState({ federationHostedAgents: false });
		});

		const seed = (mode: AgentMode) => {
			const session = createMockSession({
				...agentModeFields(mode),
				id: 'session-1',
				aiTabs: [
					createMockTab({ id: 'tab-1', agentSessionId: 'sess-1', name: 'Old', starred: false }),
				],
				activeTabId: 'tab-1',
			});
			// `window.maestro` is rebuilt in the outer beforeEach; add the host link after it.
			(window.maestro as unknown as Record<string, unknown>).federation = { act: act$ };
			useSessionStore.setState({ sessions: [session] });
			return session;
		};
		const storedTab = () => useSessionStore.getState().sessions[0].aiTabs[0];

		it.each(AGENT_MODES)('%s: a rename names the tab and answers success', async (mode) => {
			const session = seed(mode);
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New', 'rename-chan');
			});

			expect(storedTab().name).toBe('New');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenLastCalledWith('rename-chan', {
				success: true,
			});
			expect(hostCalls()).toEqual(
				mode === 'hosted' ? [{ kind: 'rename-tab', tabId: 'tab-1', name: 'New' }] : []
			);
		});

		it('hosted: nothing is renamed here until the host took the name', async () => {
			let answer!: (value: unknown) => void;
			act$.mockReturnValue(
				new Promise((resolve) => {
					answer = resolve;
				})
			);
			const session = seed('hosted');
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			let pending!: Promise<void>;
			act(() => {
				pending = Promise.resolve(
					onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New', 'rename-chan')
				);
			});
			await waitFor(() => expect(act$).toHaveBeenCalled());
			expect(storedTab().name).toBe('Old');
			expect(mockClaude.updateSessionName).not.toHaveBeenCalled();
			expect(mockProcess.sendRemoteRenameTabResponse).not.toHaveBeenCalled();

			await act(async () => {
				answer({ ok: true, result: { kind: 'rename-tab', tabId: 'tab-1' } });
				await pending;
			});
			expect(storedTab().name).toBe('New');
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenLastCalledWith('rename-chan', {
				success: true,
			});
		});

		it('hosted: a name the host refuses changes nothing here and answers its reason', async () => {
			act$.mockResolvedValue({ ok: false, error: 'The host refused the name.' });
			const session = seed('hosted');
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			await act(async () => {
				await onRemoteRenameTabHandler?.('session-1', 'tab-1', 'New', 'rename-chan');
			});

			expect(storedTab().name).toBe('Old');
			expect(mockClaude.updateSessionName).not.toHaveBeenCalled();
			expect(mockProcess.sendRemoteRenameTabResponse).toHaveBeenLastCalledWith('rename-chan', {
				success: false,
				error: 'The host refused the name.',
			});
		});

		it.each(AGENT_MODES)('%s: a star stars the tab', async (mode) => {
			const session = seed(mode);
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			await act(async () => {
				await onRemoteStarTabHandler?.('session-1', 'tab-1', true, 'star-chan');
			});

			expect(storedTab().starred).toBe(true);
			expect(mockClaude.updateSessionStarred).toHaveBeenCalledWith(
				session.projectRoot,
				'sess-1',
				true
			);
			expect(hostCalls()).toEqual(
				mode === 'hosted' ? [{ kind: 'star-tab', tabId: 'tab-1', starred: true }] : []
			);
		});
	});

	// A send from a web or phone client, a CLI dispatch, and a new tab with a prompt reach the
	// machine that runs the agent's turns, with the same answer in every mode. Local and SSH run
	// here (the remote-command path spawns); a hosted agent's go to its host (`sendHostedTurn()`,
	// `openHostedTab()`), never to a local-only tab or a spawn main would refuse.
	describe('mode parity: a remote send reaches the machine that runs the turn', () => {
		const act$ = vi.fn();
		const hostSends = () => act$.mock.calls.filter(([, , action]) => action?.kind === 'send');
		let receipt: Record<string, unknown>;

		beforeEach(() => {
			usePeerMirrorStore.setState(usePeerMirrorStore.getInitialState());
			useSettingsStore.setState({ federationHostedAgents: true });
			receipt = { status: 'started' };
			act$.mockReset();
			act$.mockImplementation(async (_peer: string, _agent: string, action: { kind: string }) =>
				action.kind === 'new-tab'
					? { ok: true, result: { kind: 'new-tab', tabId: 'host-tab' } }
					: { ok: true, result: { kind: 'send', receipt } }
			);
			hydrateBoxPeer();
		});

		afterEach(() => {
			usePeerMirrorStore.setState(usePeerMirrorStore.getInitialState());
			useSettingsStore.setState({ federationHostedAgents: false });
		});

		const seed = (mode: AgentMode, tabState: 'idle' | 'busy' = 'idle') => {
			const session = createMockSession({
				...agentModeFields(mode),
				id: 'session-1',
				aiTabs: [createMockTab({ id: 'tab-1', state: tabState })],
				activeTabId: 'tab-1',
				executionQueue: [],
			});
			// `window.maestro` is rebuilt in the outer beforeEach; add the host link after it.
			(window.maestro as unknown as Record<string, unknown>).federation = { act: act$ };
			return session;
		};
		const remoteCommands = (spy: { mock: { calls: unknown[][] } }) =>
			spy.mock.calls
				.map(([event]) => event as CustomEvent<{ command: string; tabId?: string }>)
				.filter((event) => event.type === 'maestro:remoteCommand')
				.map((event) => ({ command: event.detail.command, tabId: event.detail.tabId }));
		// Where the turn went: spawned here (the remote-command path) or sent to the host.
		const ranOn = (mode: AgentMode, spy: { mock: { calls: unknown[][] } }) =>
			mode === 'hosted'
				? hostSends().map(([, , action]) => ({ command: action.text, tabId: action.tabId }))
				: remoteCommands(spy);

		// Parity R42: `maestro-cli tab new --agent <id>` makes one tab, the one its id names, in
		// every mode; for a hosted agent through the window's New Tab service, so the host is asked
		// once and the printed id is the host's tab (usable in later `--tab` calls).
		it.each(AGENT_MODES)(
			'%s: maestro-cli tab new makes one tab and answers its id (R42)',
			async (mode) => {
				const session = seed(mode);
				renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

				await act(async () => {
					onRemoteNewTabHandler?.('session-1', 'chan-new', true);
				});
				await waitFor(() =>
					expect(mockProcess.sendRemoteNewTabResponse).toHaveBeenCalledWith('chan-new', {
						tabId: expect.any(String),
					})
				);
				const answered = mockProcess.sendRemoteNewTabResponse.mock.calls.find(
					([channel]) => channel === 'chan-new'
				)![1] as { tabId: string };
				const tabs = useSessionStore.getState().sessions[0].aiTabs;
				expect({
					tabs: tabs.length,
					answeredIsATab: tabs.some((tab) => tab.id === answered.tabId),
					// A background create leaves the visible tab alone.
					active: useSessionStore.getState().sessions[0].activeTabId,
				}).toEqual({ tabs: 2, answeredIsATab: true, active: 'tab-1' });
				const hostAsks = act$.mock.calls.filter(([, , action]) => action?.kind === 'new-tab');
				expect(hostAsks).toHaveLength(mode === 'hosted' ? 1 : 0);
				if (mode === 'hosted') expect(answered.tabId).toBe('host-tab');
			}
		);

		// Parity R42: `maestro-cli tab close --agent <id>` closes the tab as the window's close
		// does: for a hosted agent on its host too, so the host sync does not bring it back.
		it.each(AGENT_MODES)(
			'%s: maestro-cli tab close closes the tab where it lives (R42)',
			async (mode) => {
				const session = {
					...seed(mode),
					aiTabs: [createMockTab({ id: 'tab-1' }), createMockTab({ id: 'tab-2' })],
				};
				hydrateBoxPeer(['tab-1', 'tab-2']);
				act$.mockResolvedValue({ ok: true, result: { kind: 'close-tab' } });
				mountRemote({ sessions: [session] });

				await act(async () => {
					onRemoteCloseTabHandler?.('session-1', 'tab-2', 'chan-close');
				});
				expect(mockProcess.sendRemoteCloseTabResponse).toHaveBeenCalledWith('chan-close', true);
				expect(useSessionStore.getState().sessions[0].aiTabs.map((tab) => tab.id)).toEqual([
					'tab-1',
				]);
				const hostCloses = act$.mock.calls.filter(([, , action]) => action?.kind === 'close-tab');
				expect(hostCloses).toEqual(
					mode === 'hosted'
						? [[{ remoteId: 'r1' }, 'h1', { kind: 'close-tab', tabId: 'tab-2' }]]
						: []
				);
			}
		);

		// CodeRabbit on #2171: a tab the CLI or a browser closed is reopened where it was closed, on
		// its host for a hosted agent (the window's reopen), so its conversation goes on in that
		// host tab, never a second one.
		it.each(AGENT_MODES)(
			'%s: a remote reopen brings the closed tab back where it lives',
			async (mode) => {
				const session = {
					...seed(mode),
					aiTabs: [createMockTab({ id: 'tab-1' }), createMockTab({ id: 'tab-2' })],
				};
				hydrateBoxPeer(['tab-1', 'tab-2']);
				act$.mockImplementation(async (_peer: string, _agent: string, action: { kind: string }) =>
					action.kind === 'reopen-tab'
						? { ok: true, result: { kind: 'reopen-tab', tabId: 'tab-2' } }
						: { ok: true, result: { kind: action.kind } }
				);
				mountRemote({ sessions: [session] });

				await act(async () => {
					onRemoteCloseTabHandler?.('session-1', 'tab-2', 'chan-close');
				});
				await act(async () => {
					onRemoteReopenTabHandler?.('session-1', 'tab-2', 'chan-reopen');
				});
				await waitFor(() =>
					expect(mockProcess.sendRemoteReopenTabResponse).toHaveBeenCalledWith('chan-reopen', {
						tabId: expect.any(String),
					})
				);
				const answered = mockProcess.sendRemoteReopenTabResponse.mock.calls.find(
					([channel]) => channel === 'chan-reopen'
				)![1] as { tabId: string };
				// Back as a tab of the agent, under the id the caller hears (the host's own on a host).
				expect(
					useSessionStore.getState().sessions[0].aiTabs.some((tab) => tab.id === answered.tabId)
				).toBe(true);
				if (mode === 'hosted') expect(answered.tabId).toBe('tab-2');
				const hostReopens = act$.mock.calls.filter(([, , action]) => action?.kind === 'reopen-tab');
				expect(hostReopens).toEqual(
					mode === 'hosted'
						? [[{ remoteId: 'r1' }, 'h1', { kind: 'reopen-tab', tabId: 'tab-2' }]]
						: []
				);
				act$.mockReset();
			}
		);

		// Parity R57: a close this machine refuses leaves the tab open on the host as well, so the CLI's
		// "not closed" is true in both places.
		it.each(AGENT_MODES)(
			'%s: maestro-cli tab close the window refuses closes nothing on the host (R57)',
			async (mode) => {
				const session = {
					...seed(mode),
					aiTabs: [createMockTab({ id: 'tab-1' }), createMockTab({ id: 'tab-2' })],
				};
				hydrateBoxPeer(['tab-1', 'tab-2']);
				act$.mockResolvedValue({ ok: true, result: { kind: 'close-tab' } });
				const refuse = vi.spyOn(tabHelpers, 'closeTab').mockReturnValue(null);
				mountRemote({ sessions: [session] });

				await act(async () => {
					onRemoteCloseTabHandler?.('session-1', 'tab-2', 'chan-close');
				});
				refuse.mockRestore();
				expect(mockProcess.sendRemoteCloseTabResponse).toHaveBeenCalledWith('chan-close', false);
				expect(useSessionStore.getState().sessions[0].aiTabs.map((tab) => tab.id)).toEqual([
					'tab-1',
					'tab-2',
				]);
				expect(act$.mock.calls.filter(([, , action]) => action?.kind === 'close-tab')).toEqual([]);
			}
		);

		it.each(AGENT_MODES)('%s: an idle tab runs a dispatched message now', async (mode) => {
			const session = seed(mode);
			const spy = vi.spyOn(window, 'dispatchEvent');
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			await act(async () => {
				await onRemoteEnqueueCommandHandler?.('session-1', 'hello', 'chan', 'ai', 'tab-1');
			});

			expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith('chan', {
				success: true,
				tabId: 'tab-1',
				queued: false,
			});
			expect(ranOn(mode, spy)).toEqual([{ command: 'hello', tabId: 'tab-1' }]);
			if (mode === 'hosted') expect(remoteCommands(spy)).toEqual([]);
			expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
			spy.mockRestore();
		});

		it.each(AGENT_MODES)(
			'%s: a busy tab puts the message first in line and answers its place',
			async (mode) => {
				const session = seed(mode, 'busy');
				receipt = { status: 'queued', itemId: 'host-item', position: 1, queueLength: 1 };
				renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

				await act(async () => {
					await onRemoteEnqueueCommandHandler?.('session-1', 'later', 'chan', 'ai', 'tab-1');
				});

				const [, answer] = mockProcess.sendRemoteEnqueueCommandResponse.mock.calls[0];
				expect(answer).toMatchObject({
					success: true,
					tabId: 'tab-1',
					queued: true,
					queuePosition: 1,
					queueLength: 1,
				});
				// The line is the queue of the machine that runs the turn: this one, or the host's.
				const local = useSessionStore.getState().sessions[0].executionQueue;
				expect(local.map((item) => item.text)).toEqual(mode === 'hosted' ? [] : ['later']);
				expect(hostSends()).toHaveLength(mode === 'hosted' ? 1 : 0);
				// `dispatch --queue`: nobody typed it, here or on the host.
				const [sent] = mode === 'hosted' ? hostSends().map(([, , action]) => action) : local;
				expect(sent.automated).toBe(true);
			}
		);

		// M3: a headless host now queues a held message paused, as this desktop does for a local or
		// SSH agent (`createRuntimeTurns` send with `held`, proven in runtime/__tests__/turns.test.ts).
		it.each(AGENT_MODES)(
			'%s: a held send on an idle tab waits paused, first in line, and runs nothing',
			async (mode) => {
				const session = seed(mode);
				receipt = { status: 'queued', itemId: 'host-item', position: 1, queueLength: 1 };
				const spy = vi.spyOn(window, 'dispatchEvent');
				renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

				await act(async () => {
					await onRemoteEnqueueCommandHandler?.(
						'session-1',
						'later',
						'chan',
						'ai',
						'tab-1',
						undefined,
						true,
						true
					);
				});

				const [, answer] = mockProcess.sendRemoteEnqueueCommandResponse.mock.calls[0];
				expect(answer).toMatchObject({ success: true, queued: true, queuePosition: 1 });
				expect(remoteCommands(spy)).toEqual([]);
				const local = useSessionStore.getState().sessions[0].executionQueue;
				if (mode === 'hosted') {
					expect(local).toEqual([]);
					expect(hostSends().map(([, , action]) => [action.text, action.held])).toEqual([
						['later', true],
					]);
				} else {
					expect(local).toEqual([expect.objectContaining({ text: 'later', paused: true })]);
				}
				spy.mockRestore();
			}
		);

		it.each(AGENT_MODES)(
			'%s: /history runs for the named tab and answers that it ran',
			async (mode) => {
				const history = vi.fn().mockResolvedValue(undefined);
				registerMaestroBuiltinCommandHandlers({ history, skills: vi.fn() });
				const session = seed(mode);
				receipt = { status: 'ran' };
				renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

				await act(async () => {
					await onRemoteEnqueueCommandHandler?.('session-1', '/history', 'chan', 'ai', 'tab-1');
				});

				expect(mockProcess.sendRemoteEnqueueCommandResponse).toHaveBeenCalledWith('chan', {
					success: true,
					tabId: 'tab-1',
					queued: false,
					ran: true,
				});
				// Run where the tab's transcript lives: here, or by the host for its own tab.
				expect(history).toHaveBeenCalledTimes(mode === 'hosted' ? 0 : 1);
				expect(hostSends().map(([, , action]) => action.text)).toEqual(
					mode === 'hosted' ? ['/history'] : []
				);
				registerMaestroBuiltinCommandHandlers(null);
			}
		);

		// Parity M8 (found by the refusal audit): `maestro-cli dispatch` with an `@mention` to a
		// hosted agent used to hand the host the text alone, dropping the mention and its routing.
		it.each(AGENT_MODES)(
			'%s: a dispatched @mention behind a busy tab waits in this line with its routing, for the drain to consult',
			async (mode) => {
				const session = seed(mode, 'busy');
				// Every call in this case resolves the mention (the composer and the queue builder ask).
				vi.mocked(planCrossAgentMentions).mockReturnValue({
					targetSessionIds: ['reviewer'],
					routing: 'handoff',
					inferredRouting: 'handoff',
					routingSource: 'explicit',
					suppressLocal: false,
				});
				renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

				await act(async () => {
					await onRemoteEnqueueCommandHandler?.(
						'session-1',
						'look at this, then send it to @Reviewer',
						'chan',
						'ai',
						'tab-1',
						undefined,
						true,
						false,
						undefined,
						'handoff'
					);
				});

				const [, answer] = mockProcess.sendRemoteEnqueueCommandResponse.mock.calls[0];
				expect(answer).toMatchObject({ success: true, tabId: 'tab-1', queued: true });
				const local = useSessionStore.getState().sessions[0].executionQueue;
				expect(local).toHaveLength(1);
				expect(local[0]).toMatchObject({
					text: 'look at this, then send it to @Reviewer',
					crossAgentMention: true,
					mentionRouting: 'handoff',
				});
				expect(hostSends()).toEqual([]);
				vi.mocked(planCrossAgentMentions).mockImplementation(() => null);
			}
		);

		it('hosted: a dispatched @mention on an idle tab answers its place and id, so a refusal can be found', async () => {
			const session = seed('hosted');
			vi.mocked(planCrossAgentMentions).mockReturnValue({
				targetSessionIds: ['reviewer'],
				routing: 'parallel',
				inferredRouting: 'parallel',
				routingSource: 'wording',
				suppressLocal: false,
			});
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));
			await act(async () => {
				await onRemoteEnqueueCommandHandler?.('session-1', 'with @Reviewer', 'chan', 'ai', 'tab-1');
			});
			const [, answer] = mockProcess.sendRemoteEnqueueCommandResponse.mock.calls[0];
			const local = useSessionStore.getState().sessions[0].executionQueue;
			expect(answer).toMatchObject({ success: true, queued: true, itemId: local[0].id });
			vi.mocked(planCrossAgentMentions).mockImplementation(() => null);
		});

		it.each(AGENT_MODES)(
			'%s: a dispatched follow-up waits behind the consult hold of the turn before it',
			async (mode) => {
				const session = {
					...seed(mode),
					executionQueue: [
						{
							id: 'hold',
							timestamp: 1,
							tabId: 'tab-1',
							type: 'message' as const,
							text: 'Waiting for Backend to reply before finishing this answer.',
							awaitingConsult: {
								pending: [{ targetSessionId: 'backend', targetAgentName: 'Backend' }],
								replies: [],
							},
						},
					],
				};
				useSessionStore.setState({ sessions: [session] });
				renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

				await act(async () => {
					await onRemoteEnqueueCommandHandler?.(
						'session-1',
						'one more thing',
						'chan',
						'ai',
						'tab-1'
					);
				});

				const [, answer] = mockProcess.sendRemoteEnqueueCommandResponse.mock.calls[0];
				expect(answer).toMatchObject({ success: true, tabId: 'tab-1', queued: true });
				const local = useSessionStore.getState().sessions[0].executionQueue;
				expect(local.map((item) => item.id)[0]).toBe('hold');
				expect(local.map((item) => item.text)).toContain('one more thing');
				expect(hostSends()).toEqual([]);
			}
		);

		it.each(AGENT_MODES)(
			'%s: a new tab with a prompt opens hidden in the background and runs the prompt there',
			async (mode) => {
				const session = seed(mode);
				const spy = vi.spyOn(window, 'dispatchEvent');
				const deps = createDeps({ sessions: [session] });
				renderHook(() => useRemoteIntegration(deps));

				await act(async () => {
					await onRemoteNewAITabWithPromptHandler?.('session-1', 'go', 'chan', true, true);
				});

				const [, answer] = mockProcess.sendRemoteNewAITabWithPromptResponse.mock.calls[0];
				expect(answer).toMatchObject({ success: true });
				const created = useSessionStore
					.getState()
					.sessions[0].aiTabs.find((tab) => tab.id === answer.tabId);
				expect(created).toMatchObject({ hidden: true });
				expect(useSessionStore.getState().sessions[0].activeTabId).toBe('tab-1');
				expect(deps.setActiveSessionId).not.toHaveBeenCalled();
				expect(ranOn(mode, spy)).toEqual([{ command: 'go', tabId: answer.tabId }]);
				if (mode === 'hosted') {
					expect(answer.tabId).toBe('host-tab');
					expect(remoteCommands(spy)).toEqual([]);
				}
				spy.mockRestore();
			}
		);

		it.each(AGENT_MODES)(
			'%s: a tab another agent dispatched is named after it, on the host too',
			async (mode) => {
				useSettingsStore.setState({ automaticTabNamingEnabled: false });
				const session = seed(mode);
				const source = createMockSession({ id: 'source', name: 'Pedsidian' });
				renderHook(() => useRemoteIntegration(createDeps({ sessions: [session, source] })));

				await act(async () => {
					await onRemoteNewAITabWithPromptHandler?.(
						'session-1',
						'fix the checkout bug',
						'chan',
						true,
						true,
						undefined,
						undefined,
						undefined,
						undefined,
						'source'
					);
				});

				const [, answer] = mockProcess.sendRemoteNewAITabWithPromptResponse.mock.calls[0];
				const created = useSessionStore
					.getState()
					.sessions[0].aiTabs.find((tab) => tab.id === answer.tabId);
				expect(created?.name).toBe('↩ Pedsidian fix the checkout bug');
				expect(
					act$.mock.calls.map(([, , action]) => action).filter(({ kind }) => kind === 'rename-tab')
				).toEqual(
					mode === 'hosted'
						? [{ kind: 'rename-tab', tabId: 'host-tab', name: '↩ Pedsidian fix the checkout bug' }]
						: []
				);
			}
		);

		it('hosted: a dispatch keeps its consult chain on the way to the host', async () => {
			const consultChain = { chainId: 'chain-a', depth: 2 };
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [seed('hosted')] })));

			await act(async () => {
				await onRemoteNewAITabWithPromptHandler?.(
					'session-1',
					'one',
					'chan-tab',
					true,
					true,
					consultChain
				);
				await onRemoteEnqueueCommandHandler?.(
					'session-1',
					'two',
					'chan-queue',
					'ai',
					'tab-1',
					undefined,
					true,
					false,
					consultChain
				);
			});

			await waitFor(() => expect(hostSends()).toHaveLength(2));
			expect(hostSends().map(([, , action]) => [action.text, action.consultChain])).toEqual([
				['one', consultChain],
				['two', consultChain],
			]);
		});

		it('hosted: a host that refuses the new tab fails the dispatch and makes no local tab', async () => {
			const session = seed('hosted');
			act$.mockResolvedValue(null);
			renderHook(() => useRemoteIntegration(createDeps({ sessions: [session] })));

			await act(async () => {
				await onRemoteNewAITabWithPromptHandler?.('session-1', 'go', 'chan', true, true);
			});

			expect(mockProcess.sendRemoteNewAITabWithPromptResponse).toHaveBeenCalledWith('chan', {
				success: false,
				error: 'The host did not open a new tab',
			});
			expect(useSessionStore.getState().sessions[0].aiTabs.map((tab) => tab.id)).toEqual(['tab-1']);
		});
	});
});
