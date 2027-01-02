/**
 * useModalHandlers - Extracted from App.tsx (Phase 2C)
 *
 * Handles non-trivial modal lifecycle callbacks (agent error recovery,
 * lightbox navigation/mutation, celebration modals, leaderboard, quit confirmation,
 * git diff, and Director's Notes session resumption).
 *
 * Simple 1-line open/close handlers use `modalOpener(id)` / `modalCloser(id)`
 * from `modalStore` directly.
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { resolveErrorProvider } from '../../utils/providerTabSessions';
import type { Session, LeaderboardRegistration, AgentError } from '../../types';
import type { RecoveryAction } from '../../components/AgentErrorModal';
import type { UnifiedHistoryTabProps } from '../../components/DirectorNotes/UnifiedHistoryTab';
import type { UseAgentSessionManagementReturn } from '../agent/useAgentSessionManagement';
import { useModalStore } from '../../stores/modalStore';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import {
	useSessionStore,
	selectActiveSession,
	selectSessionById,
	updateAiTab,
	updateSessionWith,
} from '../../stores/sessionStore';
import { useTabStore } from '../../stores/tabStore';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { useAgentStore } from '../../stores/agentStore';
import { resendFailedMessage } from '../../services/failedMessageRetry';
import { signInAfterError } from '../../services/signInPrompt';
import { useFeedbackDraftStore } from '../../stores/feedbackDraftStore';
import { useQuitWhenIdleStore } from '../../stores/quitWhenIdleStore';
import { useAgentErrorRecovery } from '../agent/useAgentErrorRecovery';
import { aiTabFocusFields } from '../../utils/tabHelpers';
import { getSessionSshRemoteId, isSessionRemote } from '../../utils/sessionHelpers';
import { resolveActiveTabRef, resolveTabRefRenameValue, sameTabRef } from '../../utils/panelLayout';
import { CONDUCTOR_BADGES } from '../../constants/conductorBadges';
import { gitService } from '../../services/git';
import { jumpToAgent } from '../../services/agentNavigation';
import { cueService } from '../../services/cue';
import { resumeSelectionKey } from '../../services/resumableSession';
import { hostedTargetOf } from '../../services/hostedTurns';
import { openHostedHistoryConversation } from '../../services/quickChatRouter';
import { quitApp } from '../../services/appQuit';
import type { QuitConfirmOptions } from '../../components/QuitConfirmModal';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { useGitDetail } from '../../contexts/GitStatusContext';
import { useEventListener } from '../utils/useEventListener';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ModalHandlersReturn {
	// Derived state
	errorSession: Session | null;
	/** The error to display - live session error or historical from chat log */
	effectiveAgentError: AgentError | null;
	recoveryActions: RecoveryAction[];
	/**
	 * When defined, jumps the Left Bar to the failing agent and activates the
	 * failing AI tab. Undefined when not applicable (historical error, or the
	 * user is already viewing the failing tab).
	 */
	handleJumpToFailingAgent?: () => void;

	// Quit handlers
	handleConfirmQuit: (options?: QuitConfirmOptions) => Promise<void>;
	handleCancelQuit: () => void;
	handleQuitWhenIdle: (options?: QuitConfirmOptions) => void;

	// Celebration handlers
	onKeyboardMasteryLevelUp: (level: number) => void;
	handleKeyboardMasteryCelebrationClose: () => void;
	handleStandingOvationClose: () => void;

	// Leaderboard handlers
	handleSaveLeaderboardRegistration: (registration: LeaderboardRegistration) => void;
	handleLeaderboardOptOut: () => void;

	// Agent error handlers
	handleShowAgentErrorModal: (error?: AgentError) => void;
	handleClearAgentError: (sessionId: string, tabId?: string) => void;

	// Openers with logic / payload
	handleOpenFeedbackModal: () => void;
	handleEditAgent: (session: Session) => void;
	handleOpenCreatePRSession: (session: Session) => void;
	handleConfigureCue: (session: Session) => void;
	handleStartTour: () => void;

	// Lightbox
	handleSetLightboxImage: (
		image: string | null,
		contextImages?: string[],
		source?: 'staged' | 'history'
	) => void;
	handleCloseLightbox: () => void;
	handleNavigateLightbox: (img: string) => void;
	handleDeleteLightboxImage: (img: string) => void;
	handleUpdateLightboxImage: (oldImg: string, newDataUrl: string) => void;

	// Close handlers with side effects
	handleClosePromptComposer: () => void;
	handleCloseSendToAgent: () => void;

	// Quick actions modal openers with logic
	handleQuickActionsRenameTab: () => void;
	handleQuickActionsOpenTabSwitcher: () => void;

	// LogViewer shortcut handler
	handleLogViewerShortcutUsed: (shortcutId: string) => void;

	// Git diff opener (Tier 3C)
	handleViewGitDiff: () => Promise<void>;

	// Director's Notes session navigation (Tier 3C)
	handleDirectorNotesResumeSession: (
		...args: Parameters<NonNullable<UnifiedHistoryTabProps['onResumeSession']>>
	) => Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Selectors & Helpers
// ---------------------------------------------------------------------------

const selectAgentErrorSessionId = (s: ReturnType<typeof useModalStore.getState>) =>
	s.getData('agentError')?.sessionId ?? null;
const selectAgentErrorHistorical = (s: ReturnType<typeof useModalStore.getState>) =>
	s.getData('agentError')?.historicalError ?? null;
const selectLogViewerOpen = (s: ReturnType<typeof useModalStore.getState>) => s.isOpen('logViewer');

function mutateLightboxImages(transform: (images: string[]) => string[]): void {
	const lightboxData = useModalStore.getState().getData('lightbox');
	if (lightboxData?.isGroupChat) {
		useGroupChatStore.getState().setGroupChatStagedImages(transform);
	} else {
		const { sessions, activeSessionId } = useSessionStore.getState();
		const session = sessions.find((s) => s.id === activeSessionId);
		if (session?.activeTabId) {
			updateAiTab(session.id, session.activeTabId, (tab) => ({
				...tab,
				stagedImages: transform(tab.stagedImages || []),
			}));
		}
	}
	useModalStore.getState().updateModalData('lightbox', {
		images: transform(lightboxData?.images ?? []),
	});
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useModalHandlers(
	inputRef: React.RefObject<HTMLTextAreaElement | null>,
	terminalOutputRef: React.RefObject<HTMLDivElement | null>,
	handleResumeSessionRef?: React.MutableRefObject<
		UseAgentSessionManagementReturn['handleResumeSession'] | null
	>,
	groupChatInputRef?: React.RefObject<HTMLTextAreaElement | null>
): ModalHandlersReturn {
	const agentErrorModalSessionId = useModalStore(selectAgentErrorSessionId);
	const historicalAgentError = useModalStore(selectAgentErrorHistorical);
	const logViewerOpen = useModalStore(selectLogViewerOpen);
	const settingsLoaded = useSettingsStore((s) => s.settingsLoaded);
	const sessionsLoaded = useSessionStore((s) => s.sessionsLoaded);

	// ====================================================================
	// Derived State
	// ====================================================================

	const errorSessionSelector = useMemo(
		() =>
			agentErrorModalSessionId ? selectSessionById(agentErrorModalSessionId) : () => undefined,
		[agentErrorModalSessionId]
	);
	const errorSession = useSessionStore(errorSessionSelector) ?? null;
	const shownTabId = useModalStore((s) => s.getData('agentError')?.tabId);

	// ====================================================================
	// Quit Handlers
	// ====================================================================

	const handleConfirmQuit = useCallback(async (options?: QuitConfirmOptions) => {
		useModalStore.getState().closeModal('quitConfirm');
		// Save each running Auto Run's place so the next launch continues it,
		// unless the user unchecked the option: then the quit is an emergency
		// stop and nothing is saved.
		await quitApp({ resumeAutoRuns: options?.resumeAutoRuns ?? true });
	}, []);

	const handleCancelQuit = useCallback(() => {
		useModalStore.getState().closeModal('quitConfirm');
		window.maestro.app.cancelQuit();
	}, []);

	// Defer the quit: close the modal, release this quit attempt so the app keeps
	// running, and arm the idle watcher (useQuitWhenIdle) to quit once everything
	// finishes. With resumeAutoRuns on, Auto Runs do not hold the quit up: they
	// are saved at quit time and continue on the next launch. With holdQueue on,
	// queued messages wait for the next launch too.
	const handleQuitWhenIdle = useCallback((options?: QuitConfirmOptions) => {
		useModalStore.getState().closeModal('quitConfirm');
		useQuitWhenIdleStore.getState().arm({
			resumeAutoRuns: options?.resumeAutoRuns ?? false,
			holdQueue: options?.holdQueue ?? false,
		});
		window.maestro.app.cancelQuit();
	}, []);

	// ====================================================================
	// Celebration Handlers
	// ====================================================================

	const onKeyboardMasteryLevelUp = useCallback((level: number) => {
		useModalStore.getState().openModal('keyboardMastery', { level });
	}, []);

	const handleKeyboardMasteryCelebrationClose = useCallback(() => {
		const pendingLevel = useModalStore.getState().getData('keyboardMastery')?.level ?? null;
		if (pendingLevel !== null) {
			useSettingsStore.getState().acknowledgeKeyboardMasteryLevel(pendingLevel);
		}
		useModalStore.getState().closeModal('keyboardMastery');
	}, []);

	const handleStandingOvationClose = useCallback(() => {
		const data = useModalStore.getState().getData('standingOvation');
		if (data) {
			useSettingsStore.getState().acknowledgeBadge(data.badge.level);
		}
		useModalStore.getState().closeModal('standingOvation');
	}, []);

	const handleLogViewerShortcutUsed = useCallback(
		(shortcutId: string) => {
			const result = useSettingsStore.getState().recordShortcutUsage(shortcutId);
			if (result.newLevel !== null) {
				onKeyboardMasteryLevelUp(result.newLevel);
			}
			// Also bump the daily-firings counter so the Usage Dashboard bar
			// chart includes shortcuts handled inside the System Log Viewer.
			void window.maestro?.stats?.recordShortcutUsage?.(Date.now(), shortcutId);
		},
		[onKeyboardMasteryLevelUp]
	);

	// ====================================================================
	// Leaderboard Handlers
	// ====================================================================

	const handleSaveLeaderboardRegistration = useCallback((registration: LeaderboardRegistration) => {
		useSettingsStore.getState().setLeaderboardRegistration(registration);
	}, []);

	const handleLeaderboardOptOut = useCallback(() => {
		useSettingsStore.getState().setLeaderboardRegistration(null);
	}, []);

	// ====================================================================
	// Agent Error Handlers
	// ====================================================================

	const handleShowAgentErrorModal = useCallback((historicalError?: AgentError) => {
		const { sessions: currentSessions, activeSessionId } = useSessionStore.getState();
		const currentSession = currentSessions.find((s) => s.id === activeSessionId);
		if (!currentSession) return;

		if (historicalError) {
			useModalStore
				.getState()
				.openModal('agentError', { sessionId: currentSession.id, historicalError });
		} else {
			const activeTab = currentSession.aiTabs.find((t) => t.id === currentSession.activeTabId);
			if (!activeTab?.agentError) return;
			useModalStore.getState().openModal('agentError', {
				sessionId: currentSession.id,
				// Another tab may have failed since; these are the details of this one.
				...(selectStudioEnabled(useSettingsStore.getState()) ? { tabId: activeTab.id } : {}),
			});
		}
	}, []);

	const handleClearAgentError = useCallback((sessionId: string, tabId?: string) => {
		useAgentStore.getState().clearAgentError(sessionId, tabId);
		useModalStore.getState().closeModal('agentError');
	}, []);

	const handleStartNewSessionAfterError = useCallback(
		(sessionId: string, tabId?: string) => {
			const { defaultSaveToHistory, defaultShowThinking } = useSettingsStore.getState();
			useAgentStore.getState().startNewSessionAfterError(sessionId, {
				saveToHistory: defaultSaveToHistory,
				showThinking: defaultShowThinking,
				tabId,
			});
			useModalStore.getState().closeModal('agentError');
			setTimeout(() => inputRef.current?.focus(), 0);
		},
		[inputRef]
	);

	const handleRetryAfterError = useCallback(
		(sessionId: string) => {
			useAgentStore.getState().retryAfterError(sessionId);
			useModalStore.getState().closeModal('agentError');
			setTimeout(() => inputRef.current?.focus(), 0);
		},
		[inputRef]
	);

	// The picker edits a tab of the agent on screen, so go to the tab that failed first (or
	// to the active one, when the failed tab was closed under the dialog).
	const handleChooseModelAfterError = useCallback(
		(sessionId: string, failedTabId?: string) => {
			const session = selectSessionById(sessionId)(useSessionStore.getState());
			const tab =
				session?.aiTabs.find((t) => t.id === failedTabId) ??
				session?.aiTabs.find((t) => t.id === session.activeTabId);
			handleClearAgentError(sessionId, failedTabId);
			if (tab && jumpToAgent(sessionId, { tabId: tab.id, stayInTiledGroup: true })) {
				useModalStore.getState().openModal('modelEffort', { tabId: tab.id });
			}
		},
		[handleClearAgentError]
	);

	const handleRestartAgentAfterError = useCallback(
		async (sessionId: string) => {
			await useAgentStore.getState().restartAgentAfterError(sessionId);
			useModalStore.getState().closeModal('agentError');
			setTimeout(() => inputRef.current?.focus(), 0);
		},
		[inputRef]
	);

	// The CLI never started, so the fix is an install, not a restart. The install
	// runs in its own terminal dialog, which replays the failed turn on Retry.
	const handleInstallAfterError = useCallback((sessionId: string, tabId?: string) => {
		const session = selectSessionById(sessionId)(useSessionStore.getState());
		const errorTab = session?.aiTabs.find((tab) => tab.id === session.agentErrorTabId);
		const agentId = session
			? resolveErrorProvider(errorTab, session, session.agentError ?? undefined)
			: undefined;
		const store = useModalStore.getState();
		store.closeModal('agentError');
		store.openModal('providerInstall', {
			sessionId,
			tabId: tabId ?? session?.agentErrorTabId,
			agentId,
			reason: session?.agentError?.message,
		});
	}, []);

	// Determine the effective error: historical wins when explicitly requested (user clicked Details),
	// otherwise fall back to live session error
	const isHistorical = !!historicalAgentError;
	const effectiveError = isHistorical
		? historicalAgentError
		: shownTabId
			? errorSession?.aiTabs.find((tab) => tab.id === shownTabId)?.agentError
			: (errorSession?.agentError ?? undefined);

	// The tab this failure belongs to, which need not be the open one.
	const errorTabId =
		shownTabId ??
		errorSession?.agentErrorTabId ??
		errorSession?.aiTabs.find((tab) => tab.agentError?.timestamp === effectiveError?.timestamp)?.id;
	const studio = useSettingsStore(selectStudioEnabled);

	// Use the agent error recovery hook to get recovery actions
	// Historical errors get no recovery actions (they're read-only)
	const { recoveryActions } = useAgentErrorRecovery({
		error: effectiveError,
		agentId: errorSession
			? resolveErrorProvider(
					errorSession.aiTabs.find((tab) => tab.id === errorSession.agentErrorTabId),
					errorSession,
					effectiveError
				)
			: 'claude-code',
		sessionId: errorSession?.id || '',
		onNewSession:
			!isHistorical && errorSession
				? () => handleStartNewSessionAfterError(errorSession.id, shownTabId)
				: undefined,
		onRetry:
			!isHistorical && errorSession ? () => handleRetryAfterError(errorSession.id) : undefined,
		onClearError:
			!isHistorical && errorSession
				? () => handleClearAgentError(errorSession.id, shownTabId)
				: undefined,
		onResend:
			studio && !isHistorical && errorSession && errorTabId
				? () => {
						useModalStore.getState().closeModal('agentError');
						resendFailedMessage(errorSession.id, errorTabId);
					}
				: undefined,
		onRestartAgent:
			!isHistorical && errorSession
				? () => handleRestartAgentAfterError(errorSession.id)
				: undefined,
		onAuthenticate:
			!isHistorical && errorSession
				? () => signInAfterError(errorSession.id, shownTabId)
				: undefined,
		onInstall:
			!isHistorical && errorSession
				? () => handleInstallAfterError(errorSession.id, shownTabId)
				: undefined,
		onChooseModel:
			!isHistorical && errorSession
				? () => handleChooseModelAfterError(errorSession.id, errorTabId)
				: undefined,
		isRemote: isSessionRemote(errorSession),
	});

	// ====================================================================
	// Openers with Logic / Payloads
	// ====================================================================

	const handleOpenFeedbackModal = useCallback(() => {
		// If the modal is minimized to the sidebar Feedback button, restore it
		// instead of opening a fresh one (preserves the in-flight draft).
		const draft = useFeedbackDraftStore.getState();
		// Refresh the persisted drafts list so it is current when the modal opens.
		void draft.loadDrafts();
		if (draft.isMinimized) {
			draft.setMinimized(false);
			return;
		}
		useModalStore.getState().openModal('feedback');
	}, []);

	const handleEditAgent = useCallback((session: Session) => {
		useModalStore.getState().openModal('editAgent', { session });
	}, []);

	const handleOpenCreatePRSession = useCallback((session: Session) => {
		useModalStore.getState().openModal('createPR', { session });
	}, []);

	const handleConfigureCue = useCallback(async (session: Session) => {
		// Pick the initial tab from whether THIS agent already has Cue config:
		// an agent that is already wired up lands on its own section of Pipeline
		// List (grouped by agent, with its Edit YAML / Run Now / Remove actions),
		// one that is not lands in the Pipeline Graph where its first pipeline
		// gets built. Asking "does *any* agent have config" instead dumps someone
		// who just right-clicked a fresh agent onto a view that says nothing
		// about it. Falls back to 'pipeline' if the status query fails - first-run
		// is the safer landing for a user who has nothing configured yet.
		let initialTab: 'pipeline-list' | 'pipeline' = 'pipeline';
		try {
			const sessions = await cueService.getStatus();
			if (sessions.some((s) => s.sessionId === session.id)) initialTab = 'pipeline-list';
		} catch {
			initialTab = 'pipeline';
		}
		// Carrying the id through is what lets Pipeline List scroll to and mark
		// the agent the user actually right-clicked.
		useModalStore.getState().openModal('cueModal', { initialTab, focusSessionId: session.id });
	}, []);

	const handleStartTour = useCallback(() => {
		useModalStore.getState().openModal('tour', { fromWizard: false });
	}, []);

	// ====================================================================
	// Lightbox Handlers
	// ====================================================================

	const handleSetLightboxImage = useCallback(
		(image: string | null, contextImages?: string[], source: 'staged' | 'history' = 'history') => {
			if (!image) {
				useModalStore.getState().closeModal('lightbox');
				return;
			}
			const isGroupChat = useGroupChatStore.getState().activeGroupChatId !== null;
			useModalStore.getState().openModal('lightbox', {
				image,
				images: contextImages || [],
				source,
				isGroupChat,
				allowDelete: source === 'staged',
			});
		},
		[]
	);

	const handleCloseLightbox = useCallback(() => {
		useModalStore.getState().closeModal('lightbox');
		setTimeout(() => inputRef.current?.focus(), 0);
	}, [inputRef]);

	const handleNavigateLightbox = useCallback((image: string) => {
		const store = useModalStore.getState();
		const current = store.getData('lightbox');
		store.openModal('lightbox', {
			image,
			images: current?.images ?? [],
			source: current?.source ?? 'history',
			isGroupChat: current?.isGroupChat ?? false,
			allowDelete: current?.allowDelete ?? false,
		});
	}, []);

	const handleDeleteLightboxImage = useCallback((img: string) => {
		mutateLightboxImages((images) => images.filter((i) => i !== img));
	}, []);

	const handleUpdateLightboxImage = useCallback((oldImg: string, newDataUrl: string) => {
		mutateLightboxImages((images) => images.map((i) => (i === oldImg ? newDataUrl : i)));
	}, []);

	// ====================================================================
	// Close Handlers with Side Effects
	// ====================================================================

	const handleClosePromptComposer = useCallback(() => {
		useModalStore.getState().closeModal('promptComposer');
		// The composer serves both the agent composer and a group chat room, so
		// hand the caret back to whichever one is actually on screen. The AI
		// input isn't rendered while a room is open, so focusing it there lands
		// the caret nowhere and the next keystroke goes to the document.
		const inGroupChat = useGroupChatStore.getState().activeGroupChatId !== null;
		const targetRef = inGroupChat && groupChatInputRef ? groupChatInputRef : inputRef;
		setTimeout(() => targetRef.current?.focus(), 0);
	}, [inputRef, groupChatInputRef]);

	const handleCloseSendToAgent = useCallback(() => {
		useModalStore.getState().closeModal('sendToAgent');
		// Drop any queued terminal-buffer send so it doesn't bleed into the next open
		useTabStore.getState().setPendingTerminalBufferSend(null);
	}, []);

	// ====================================================================
	// Quick Actions Modal Openers with Logic
	// ====================================================================

	const handleQuickActionsRenameTab = useCallback(() => {
		const { sessions: currentSessions, activeSessionId } = useSessionStore.getState();
		const currentSession = currentSessions.find((s) => s.id === activeSessionId);
		if (!currentSession) return;

		// Same target resolution as the Cmd+Shift+R shortcut: the focused pane when a
		// tiled group is active, else the visible single-view tab.
		const renameRef = resolveActiveTabRef(currentSession);
		if (!renameRef) return;
		const renameValue = resolveTabRefRenameValue(currentSession, renameRef);
		if (renameValue === null) return;

		useModalStore.getState().openModal('renameTab', {
			tabId: renameRef.id,
			initialName: renameValue,
		});
	}, []);

	const handleQuickActionsOpenTabSwitcher = useCallback(() => {
		const { sessions: currentSessions, activeSessionId } = useSessionStore.getState();
		const currentSession = currentSessions.find((s) => s.id === activeSessionId);
		if (currentSession?.aiTabs) {
			useModalStore.getState().openModal('tabSwitcher');
		}
	}, []);

	// ====================================================================
	// Effects
	// ====================================================================

	// Restore focus when LogViewer closes to ensure global hotkeys work
	useEffect(() => {
		if (logViewerOpen) return;
		const timer = setTimeout(() => {
			if (inputRef.current) {
				inputRef.current.focus();
			} else if (terminalOutputRef.current) {
				terminalOutputRef.current.focus();
			} else {
				(document.activeElement as HTMLElement)?.blur();
				document.body.focus();
			}
		}, 50);
		// An unmount inside the 50 ms window must not reach for a torn-down document.
		return () => clearTimeout(timer);
	}, [logViewerOpen, inputRef, terminalOutputRef]);

	// Check for unacknowledged badges on startup (show missed standing ovations)
	useEffect(() => {
		if (settingsLoaded && sessionsLoaded) {
			const { getUnacknowledgedBadgeLevel, autoRunStats } = useSettingsStore.getState();
			const unacknowledgedLevel = getUnacknowledgedBadgeLevel();
			if (unacknowledgedLevel !== null) {
				const badge = CONDUCTOR_BADGES.find((b) => b.level === unacknowledgedLevel);
				if (badge) {
					setTimeout(() => {
						useModalStore.getState().openModal('standingOvation', {
							badge,
							isNewRecord: false,
							recordTimeMs: autoRunStats.longestRunMs,
						});
					}, 1000);
				}
			}
		}
	}, [settingsLoaded, sessionsLoaded]);

	// Check for unacknowledged badges when user returns to the app
	// (catches badges earned during overnight Auto Runs when display was off)
	const badgeCheckPendingRef = useRef(false);
	const lastMouseBadgeCheckRef = useRef(0);
	const checkForUnacknowledgedBadge = useCallback(() => {
		if (useModalStore.getState().getData('standingOvation') || badgeCheckPendingRef.current) return;
		const { getUnacknowledgedBadgeLevel, autoRunStats } = useSettingsStore.getState();
		const unacknowledgedLevel = getUnacknowledgedBadgeLevel();
		if (unacknowledgedLevel === null) return;
		const badge = CONDUCTOR_BADGES.find((b) => b.level === unacknowledgedLevel);
		if (!badge) return;
		badgeCheckPendingRef.current = true;
		setTimeout(() => {
			if (!useModalStore.getState().getData('standingOvation')) {
				useModalStore.getState().openModal('standingOvation', {
					badge,
					isNewRecord: false,
					recordTimeMs: autoRunStats.longestRunMs,
				});
			}
			badgeCheckPendingRef.current = false;
		}, 500);
	}, []);

	const badgeChecksEnabled = settingsLoaded && sessionsLoaded;
	useEventListener(
		'visibilitychange',
		() => {
			if (!document.hidden) checkForUnacknowledgedBadge();
		},
		{ target: document, enabled: badgeChecksEnabled }
	);
	useEventListener('focus', checkForUnacknowledgedBadge, { enabled: badgeChecksEnabled });
	useEventListener(
		'mousemove',
		() => {
			const now = Date.now();
			if (now - lastMouseBadgeCheckRef.current > 30000) {
				lastMouseBadgeCheckRef.current = now;
				checkForUnacknowledgedBadge();
			}
		},
		{ target: document, passive: true, enabled: badgeChecksEnabled }
	);

	// Check for unacknowledged keyboard mastery levels on startup
	useEffect(() => {
		if (settingsLoaded && sessionsLoaded) {
			const unacknowledgedLevel = useSettingsStore
				.getState()
				.getUnacknowledgedKeyboardMasteryLevel();
			if (unacknowledgedLevel !== null) {
				setTimeout(() => {
					useModalStore.getState().openModal('keyboardMastery', { level: unacknowledgedLevel });
				}, 1200);
			}
		}
	}, [settingsLoaded, sessionsLoaded]);

	// ====================================================================
	// Active session (narrow) - Git Diff / Director's Notes / jump-to-failing
	// ====================================================================
	// PERF: Never useSessionStore(selectActiveSession). Streamed logs/tokens
	// would wake App via this hook. Handlers resolve via getState(); jump-to-
	// failing only needs primitive focus fields. Use the resolved agent id
	// (same fallback as selectActiveSession) with those fields.
	const activeSessionId = useSessionStore((s) => selectActiveSession(s)?.id);
	const activeTabId = useSessionStore((s) => selectActiveSession(s)?.activeTabId);
	const activeInputMode = useSessionStore((s) => selectActiveSession(s)?.inputMode);

	// ====================================================================
	// Agent Error: Jump to Failing Tab
	// ====================================================================

	const failingTabId = !isHistorical ? (shownTabId ?? errorSession?.agentErrorTabId) : undefined;
	const isAlreadyOnFailingTab =
		errorSession != null &&
		failingTabId != null &&
		activeSessionId === errorSession.id &&
		activeTabId === failingTabId &&
		activeInputMode === 'ai';

	const handleJumpToFailingAgent = useMemo(() => {
		if (!errorSession || !failingTabId || isAlreadyOnFailingTab) return undefined;
		return () => {
			useSessionStore.getState().setActiveSessionId(errorSession.id);
			updateSessionWith(errorSession.id, (s) => ({
				...s,
				...aiTabFocusFields(
					s.aiTabs?.some((t) => t.id === failingTabId) ? failingTabId : undefined
				),
			}));
		};
	}, [errorSession, failingTabId, isAlreadyOnFailingTab]);

	// ====================================================================
	// Git Diff Opener (Tier 3C)
	// ====================================================================

	const { refreshGitStatus } = useGitDetail();

	const handleViewGitDiff = useCallback(async () => {
		const activeSession = selectActiveSession(useSessionStore.getState());
		if (!activeSession || !activeSession.isGitRepo) return;

		const sessionId = activeSession.id;
		const cwd =
			activeSession.inputMode === 'terminal'
				? activeSession.shellCwd || activeSession.cwd
				: activeSession.cwd;
		const sshRemoteId = getSessionSshRemoteId(activeSession);
		const diff = selectStudioEnabled(useSettingsStore.getState())
			? await gitService.getReviewDiff(cwd, sshRemoteId)
			: await gitService.getDiff(cwd, undefined, sshRemoteId);

		if (diff.diff) {
			useModalStore
				.getState()
				.openModal('gitDiff', { diff: diff.diff, cwd, sessionId, sshRemoteId });
		} else {
			notifyCenterFlash({ message: 'No diff to examine', color: 'theme' });
			// Polling cache said there were changes but `git diff` is empty -
			// repo state changed since the last poll. Re-sync so the widget
			// stops advertising stale stats.
			void refreshGitStatus();
		}
	}, [refreshGitStatus]);

	// ====================================================================
	// Director's Notes Session Navigation (Tier 3C)
	// ====================================================================

	const directorNotesResumeRequestRef = useRef(0);
	const directorNotesResumeCleanupRef = useRef<(() => void) | null>(null);
	useEffect(() => {
		return () => {
			directorNotesResumeRequestRef.current++;
			directorNotesResumeCleanupRef.current?.();
			directorNotesResumeCleanupRef.current = null;
		};
	}, []);

	const handleDirectorNotesResumeSession = useCallback<
		ModalHandlersReturn['handleDirectorNotesResumeSession']
	>(
		async (sourceSessionId, agentSessionId, sessionName, projectPath, opts, isCurrent) => {
			const request = ++directorNotesResumeRequestRef.current;
			directorNotesResumeCleanupRef.current?.();
			directorNotesResumeCleanupRef.current = null;
			const resume = handleResumeSessionRef?.current;
			const state = useSessionStore.getState();
			const owner = selectSessionById(sourceSessionId)(state);
			if (
				!sourceSessionId ||
				!agentSessionId ||
				!owner ||
				!resume ||
				isCurrent?.() === false ||
				!useModalStore.getState().isOpen('directorNotes') ||
				(opts?.targetSessionId !== undefined && opts.targetSessionId !== sourceSessionId)
			) {
				return false;
			}
			const showOwner = () => {
				useSessionStore.getState().setActiveSessionId(sourceSessionId);
				useGroupChatStore.getState().setActiveGroupChatId(null);
				useModalStore.getState().closeModal('directorNotes');
			};
			if (hostedTargetOf(owner)) {
				// The conversation is on the agent's host: open it there, as the History panel does.
				const stillAsked = () =>
					directorNotesResumeRequestRef.current === request &&
					isCurrent?.() !== false &&
					useModalStore.getState().isOpen('directorNotes');
				const opened = await openHostedHistoryConversation(
					owner,
					{ agentSessionId, nativeSessionBinding: opts?.nativeSessionBinding },
					stillAsked
				);
				if (!stillAsked()) return false;
				if (opened !== true) {
					notifyCenterFlash({
						message: opened
							? opened.error
							: 'Cannot reopen this conversation on its Federation host',
						color: 'yellow',
					});
					return false;
				}
				showOwner();
				return true;
			}
			const scope = {
				...opts,
				targetSessionId: sourceSessionId,
				nativeSessionBinding:
					opts?.nativeSessionBinding === undefined
						? undefined
						: structuredClone(opts.nativeSessionBinding),
			};
			const ownerKey = resumeSelectionKey(owner);
			const initialGroupChatId = useGroupChatStore.getState().activeGroupChatId;
			let invalidated = false;
			let expectedOwner = owner;
			let expectedActive = selectSessionById(state.activeSessionId)(state);
			let expectedCommit: Session | undefined;
			const navigationMatches = (current: Session | undefined, expected: Session | undefined) => {
				if (!current || !expected) return current === expected;
				const currentTab = resolveActiveTabRef(current);
				const expectedTab = resolveActiveTabRef(expected);
				return (
					current.inputMode === expected.inputMode &&
					current.activeGroupId === expected.activeGroupId &&
					current.tabGroups?.find((group) => group.id === current.activeGroupId)?.focusedPaneId ===
						expected.tabGroups?.find((group) => group.id === expected.activeGroupId)
							?.focusedPaneId &&
					(currentTab && expectedTab
						? sameTabRef(currentTab, expectedTab)
						: currentTab === expectedTab)
				);
			};
			const selectionIsCurrent = (nextSession?: Session) => {
				const currentState = useSessionStore.getState();
				const currentOwner = selectSessionById(sourceSessionId)(currentState);
				if (expectedCommit && currentOwner === expectedCommit) {
					expectedOwner = expectedCommit;
					if (expectedActive?.id === sourceSessionId) expectedActive = expectedCommit;
					expectedCommit = undefined;
				}
				return (
					!invalidated &&
					directorNotesResumeRequestRef.current === request &&
					isCurrent?.() !== false &&
					currentState.activeSessionId === state.activeSessionId &&
					useGroupChatStore.getState().activeGroupChatId === initialGroupChatId &&
					useModalStore.getState().isOpen('directorNotes') &&
					!!currentOwner &&
					resumeSelectionKey(currentOwner) === ownerKey &&
					navigationMatches(currentOwner, expectedOwner) &&
					navigationMatches(
						selectSessionById(state.activeSessionId)(currentState),
						expectedActive
					) &&
					opts?.canResume?.(nextSession) !== false
				);
			};
			const invalidateSelection = () => {
				if (!selectionIsCurrent()) invalidated = true;
			};
			const unsubscribeSession = useSessionStore.subscribe(invalidateSelection);
			const unsubscribeGroupChat = useGroupChatStore.subscribe(invalidateSelection);
			const unsubscribeModal = useModalStore.subscribe(invalidateSelection);
			const cleanup = () => {
				unsubscribeSession();
				unsubscribeGroupChat();
				unsubscribeModal();
			};
			directorNotesResumeCleanupRef.current = cleanup;
			try {
				if (!selectionIsCurrent()) return false;
				const resumed = await resume(
					agentSessionId,
					undefined,
					sessionName,
					undefined,
					undefined,
					projectPath,
					{
						...scope,
						canResume: (nextSession) => {
							if (!selectionIsCurrent(nextSession)) return false;
							if (nextSession) expectedCommit = nextSession;
							return true;
						},
					}
				);
				if (resumed !== true || !selectionIsCurrent()) return false;

				cleanup();
				showOwner();
				return true;
			} finally {
				cleanup();
				if (directorNotesResumeCleanupRef.current === cleanup) {
					directorNotesResumeCleanupRef.current = null;
				}
			}
		},
		[handleResumeSessionRef]
	);

	// ====================================================================
	// Return
	// ====================================================================

	return {
		errorSession,
		effectiveAgentError: effectiveError ?? null,
		recoveryActions,
		handleJumpToFailingAgent,
		handleConfirmQuit,
		handleCancelQuit,
		handleQuitWhenIdle,
		onKeyboardMasteryLevelUp,
		handleKeyboardMasteryCelebrationClose,
		handleStandingOvationClose,
		handleSaveLeaderboardRegistration,
		handleLeaderboardOptOut,
		handleShowAgentErrorModal,
		handleClearAgentError,
		handleOpenFeedbackModal,
		handleEditAgent,
		handleOpenCreatePRSession,
		handleConfigureCue,
		handleStartTour,
		handleSetLightboxImage,
		handleCloseLightbox,
		handleNavigateLightbox,
		handleDeleteLightboxImage,
		handleUpdateLightboxImage,
		handleClosePromptComposer,
		handleCloseSendToAgent,
		handleQuickActionsRenameTab,
		handleQuickActionsOpenTabSwitcher,
		handleLogViewerShortcutUsed,
		handleViewGitDiff,
		handleDirectorNotesResumeSession,
	};
}
