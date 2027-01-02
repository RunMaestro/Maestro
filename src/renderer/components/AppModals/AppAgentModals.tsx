import { lazy, memo, useCallback, useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { LazyBoundary } from '../LazyBoundary';
import { selectModalData, useModalStore } from '../../stores/modalStore';
import { selectAuthOutage, useAuthOutageStore } from '../../stores/authOutageStore';
import { selectActiveSession, selectSessionById, useSessionStore } from '../../stores/sessionStore';
import { resolveErrorProvider } from '../../utils/providerTabSessions';
import { notifyToast } from '../../stores/notificationStore';
import type {
	Theme,
	Session,
	GroupChat,
	AgentError,
	ToolType,
	KeyboardMasteryStats,
	AutoRunStats,
	LeaderboardRegistration,
} from '../../types';
import type { GroomingProgress, MergeResult } from '../../types/contextMerge';

// Agent/Transfer Modal Components (lazy-loaded on demand)
import type { RecoveryAction } from '../AgentErrorModal';
import type { MergeOptions } from '../MergeSessionModal';
import type { SendToAgentOptions } from '../SendToAgentModal';
const AgentErrorModal = lazy(() =>
	import('../AgentErrorModal').then((m) => ({ default: m.AgentErrorModal }))
);
const ReauthModal = lazy(() => import('../ReauthModal').then((m) => ({ default: m.ReauthModal })));
const ProviderInstallModal = lazy(() =>
	import('../ProviderInstallModal').then((m) => ({ default: m.ProviderInstallModal }))
);
import { useAgentStore } from '../../stores/agentStore';
import { replayAfterAuth } from '../../stores/retryStore';
import {
	outageScopeOf,
	selectOpenSshOutages,
	useSshOutageStore,
} from '../../stores/sshOutageStore';
const SshUnreachableModal = lazy(() =>
	import('../SshUnreachableModal').then((m) => ({ default: m.SshUnreachableModal }))
);
const MergeSessionModal = lazy(() =>
	import('../MergeSessionModal').then((m) => ({ default: m.MergeSessionModal }))
);
const SendToAgentModal = lazy(() =>
	import('../SendToAgentModal').then((m) => ({ default: m.SendToAgentModal }))
);
const TransferProgressModal = lazy(() =>
	import('../TransferProgressModal').then((m) => ({ default: m.TransferProgressModal }))
);
const LeaderboardRegistrationModal = lazy(() =>
	import('../LeaderboardRegistrationModal').then((m) => ({
		default: m.LeaderboardRegistrationModal,
	}))
);
import { useSettingsStore } from '../../stores/settingsStore';
import { lastCommandOfFailedTurn } from '../../utils/agentErrorReport';
import { filterSessionsVisibleInSidebar } from '../../utils/sessionVisibility';
import { getAgentDisplayName } from '../../../shared/agentMetadata';

// Re-export types used by consumers
export type { RecoveryAction, MergeOptions, SendToAgentOptions };

/**
 * Group chat error structure (used for displaying agent errors in group chat context)
 */
export interface GroupChatErrorInfo {
	groupChatId: string;
	participantId?: string;
	participantName?: string;
	error: AgentError;
}

/**
 * Props for the AppAgentModals component
 */
export interface AppAgentModalsProps {
	theme: Theme;
	sessions: Session[];
	activeSession: Session | null;
	groupChats: GroupChat[];

	// LeaderboardRegistrationModal
	leaderboardRegistrationOpen: boolean;
	onCloseLeaderboardRegistration: () => void;
	autoRunStats: AutoRunStats;
	keyboardMasteryStats: KeyboardMasteryStats;
	leaderboardRegistration: LeaderboardRegistration | null;
	onSaveLeaderboardRegistration: (registration: LeaderboardRegistration) => void;
	onLeaderboardOptOut: () => void;
	onSyncAutoRunStats?: (stats: {
		cumulativeTimeMs: number;
		totalRuns: number;
		currentBadgeLevel: number;
		longestRunMs: number;
		longestRunTimestamp: number;
	}) => void;

	// AgentErrorModal (for individual agents)
	errorSession: Session | null | undefined;
	/** The effective error to display - live or historical from chat log */
	effectiveAgentError: AgentError | null;
	recoveryActions: RecoveryAction[];
	onDismissAgentError: () => void;
	/**
	 * When provided, the modal renders a "Jump to failing tab" button that
	 * switches the Left Bar selection to the failing agent and activates the
	 * failing tab. Should be undefined when not applicable (e.g. user is
	 * already on the failing tab, or the error is historical).
	 */
	onJumpToAgent?: () => void;

	// AgentErrorModal (for group chats)
	groupChatError: GroupChatErrorInfo | null;
	groupChatRecoveryActions: RecoveryAction[];
	onClearGroupChatError: () => void;

	// MergeSessionModal
	mergeSessionModalOpen: boolean;
	onCloseMergeSession: () => void;
	onMerge: (
		targetSessionId: string,
		targetTabId: string | undefined,
		options: MergeOptions
	) => Promise<MergeResult>;

	// TransferProgressModal
	transferState: 'idle' | 'grooming' | 'creating' | 'complete' | 'error';
	transferProgress: GroomingProgress | null;
	transferSourceAgent: ToolType | null;
	transferTargetAgent: ToolType | null;
	onCancelTransfer: () => void;
	onCompleteTransfer: () => void;

	// SendToAgentModal
	sendToAgentModalOpen: boolean;
	onCloseSendToAgent: () => void;
	onSendToAgent: (targetSessionId: string, options: SendToAgentOptions) => Promise<MergeResult>;
}

/**
 * AppAgentModals - Renders agent error and context transfer modals
 *
 * Contains:
 * - LeaderboardRegistrationModal: Register for the runmaestro.ai leaderboard
 * - AgentErrorModal: Display agent errors with recovery options (agents and group chats)
 * - MergeSessionModal: Merge current context into another session
 * - TransferProgressModal: Show progress during cross-agent context transfer
 * - SendToAgentModal: Send session context to another Maestro session
 */
export const AppAgentModals = memo(function AppAgentModals({
	theme,
	sessions,
	activeSession,
	groupChats,
	// LeaderboardRegistrationModal
	leaderboardRegistrationOpen,
	onCloseLeaderboardRegistration,
	autoRunStats,
	keyboardMasteryStats,
	leaderboardRegistration,
	onSaveLeaderboardRegistration,
	onLeaderboardOptOut,
	onSyncAutoRunStats,
	// AgentErrorModal (for individual agents)
	errorSession,
	effectiveAgentError,
	recoveryActions,
	onDismissAgentError,
	onJumpToAgent,
	// AgentErrorModal (for group chats)
	groupChatError,
	groupChatRecoveryActions,
	onClearGroupChatError,
	// MergeSessionModal
	mergeSessionModalOpen,
	onCloseMergeSession,
	onMerge,
	// TransferProgressModal
	transferState,
	transferProgress,
	transferSourceAgent,
	transferTargetAgent,
	onCancelTransfer,
	onCompleteTransfer,
	// SendToAgentModal
	sendToAgentModalOpen,
	onCloseSendToAgent,
	onSendToAgent,
}: AppAgentModalsProps) {
	// Transfer targets follow the Left Bar: the Pianola agent outlives its Encore
	// flag in the session store, and must not be offered while the flag is off.
	const pianolaEnabled = useSettingsStore((st) => st.encoreFeatures?.pianola);
	const transferTargets = filterSessionsVisibleInSidebar(sessions, { pianolaEnabled });
	const sshOutages = useSshOutageStore((s) => s.outages);
	const surfaceSshOutage = useSshOutageStore((s) => s.surface);
	const activeOutageScope = useSessionStore(
		useShallow((s) => outageScopeOf(selectActiveSession(s)))
	);
	const openSshOutage = useMemo(
		() => selectOpenSshOutages({ outages: sshOutages }, activeOutageScope)[0],
		[sshOutages, activeOutageScope]
	);
	const openSshOutageRemoteId = openSshOutage?.event.remoteId;
	// Eagerly surface the outage before the lazy modal UI finishes loading so
	// switching agents while the dialog chunk loads never drops the alert or
	// its subsequent recovery toast.
	useEffect(() => {
		if (openSshOutageRemoteId) {
			surfaceSshOutage(openSshOutageRemoteId);
		}
	}, [openSshOutageRemoteId, surfaceSshOutage]);
	// Self-sourced (Tier 1B): the re-authentication modal is opened from the
	// agent-error listener and from Cue pipeline failures, neither of which
	// routes through App.tsx's modal props. It is keyed by PROVIDER - the roster
	// of blocked agents lives in authOutageStore and grows while the dialog is
	// open, so it is read live rather than captured at open time.
	const reauthData = useModalStore(selectModalData('reauth'));
	const closeReauthModal = useModalStore((s) => s.closeModal);
	const reauthOutage = useAuthOutageStore(selectAuthOutage(reauthData?.providerKey));
	// Any blocked agent can host the login shell; they share the credential
	// store. The first is the one that failed first.
	// An account login names its own host: the outage's first blocked agent
	// may be on a different account of the same provider.
	const reauthSession = reauthOutage
		? (reauthData?.host ??
			reauthOutage.host ??
			reauthOutage.blocked[0]?.hostAgent ??
			sessions.find((s) => s.id === reauthOutage.blocked[0]?.sessionId))
		: undefined;
	// An outage can end without the dialog: its last agent switched accounts.
	useEffect(() => {
		if (reauthData && !reauthOutage) closeReauthModal('reauth');
	}, [reauthData, reauthOutage, closeReauthModal]);

	// Self-sourced for the same reason: opened from the agent error dialog's
	// Install action, which lives in useModalHandlers rather than App.tsx.
	const providerInstallData = useModalStore(selectModalData('providerInstall'));
	const providerInstallSession = providerInstallData
		? sessions.find((s) => s.id === providerInstallData.sessionId)
		: undefined;
	const handleProviderInstallRetry = useCallback(async () => {
		if (!providerInstallData) return;
		const { sessionId, tabId, agentId: failedAgentId } = providerInstallData;
		closeReauthModal('providerInstall');
		const initialSession = selectSessionById(sessionId)(useSessionStore.getState());
		if (!initialSession) {
			notifyToast({
				color: 'yellow',
				title: 'Nothing to resend',
				message:
					'The agent where the message failed was closed. Send it again in an open tab to continue.',
			});
			return;
		}
		// Refresh agent detection so a cached "not found" result does not survive
		// into the retried spawn.
		const failedTab = tabId ? initialSession.aiTabs?.find((t) => t.id === tabId) : undefined;
		const reprobeTarget =
			failedAgentId ??
			resolveErrorProvider(failedTab, initialSession, initialSession.agentError ?? undefined);
		await window.maestro?.agents?.reprobe?.(reprobeTarget)?.catch(() => undefined);
		// Re-read live session/tab state after the await: the user may have closed
		// the agent or tab while reprobe was running.
		const liveSession = selectSessionById(sessionId)(useSessionStore.getState());
		if (!liveSession) {
			notifyToast({
				color: 'yellow',
				title: 'Nothing to resend',
				message:
					'The agent where the message failed was closed. Send it again in an open tab to continue.',
			});
			return;
		}
		if (!tabId || !liveSession.aiTabs?.some((t) => t.id === tabId)) {
			notifyToast({
				color: 'yellow',
				title: 'Nothing to resend',
				message:
					'The tab where the message failed was closed. Send it again in an open tab to continue.',
			});
			return;
		}
		useAgentStore.getState().clearAgentError(sessionId, tabId);
		replayAfterAuth(sessionId, [tabId], 'install');
	}, [providerInstallData, closeReauthModal]);

	return (
		<>
			{/* --- LEADERBOARD REGISTRATION MODAL --- */}
			{leaderboardRegistrationOpen && (
				<LazyBoundary>
					<LeaderboardRegistrationModal
						theme={theme}
						autoRunStats={autoRunStats}
						keyboardMasteryStats={keyboardMasteryStats}
						existingRegistration={leaderboardRegistration}
						onClose={onCloseLeaderboardRegistration}
						onSave={onSaveLeaderboardRegistration}
						onOptOut={onLeaderboardOptOut}
						onSyncStats={onSyncAutoRunStats}
					/>
				</LazyBoundary>
			)}

			{/* --- AGENT ERROR MODAL (individual agents) --- */}
			{effectiveAgentError && (
				<LazyBoundary>
					<AgentErrorModal
						theme={theme}
						error={effectiveAgentError}
						agentName={getAgentDisplayName(
							effectiveAgentError.agentId || errorSession?.toolType || ''
						)}
						sessionName={errorSession?.name}
						recoveryActions={recoveryActions}
						onDismiss={onDismissAgentError}
						dismissible={effectiveAgentError.recoverable !== false}
						onJumpToAgent={onJumpToAgent}
						lastCommand={lastCommandOfFailedTurn(errorSession, effectiveAgentError)}
					/>
				</LazyBoundary>
			)}

			{/* --- PROVIDER RE-AUTHENTICATION MODAL --- */}
			{reauthOutage && reauthSession && (
				<LazyBoundary>
					<ReauthModal
						// The login, its shell and its sign-in check belong to one agent on one
						// provider login. When that agent switches accounts, the next blocked
						// one starts over; so does a tab's login on another provider.
						key={`${reauthOutage.providerKey}:${reauthSession.id}`}
						theme={theme}
						outage={reauthOutage}
						session={reauthSession}
						startLogin={reauthData?.startLogin}
						onClose={() => closeReauthModal('reauth')}
					/>
				</LazyBoundary>
			)}

			{/* --- PROVIDER CLI INSTALL MODAL --- */}
			{providerInstallData && providerInstallSession && (
				<LazyBoundary>
					<ProviderInstallModal
						theme={theme}
						session={providerInstallSession}
						agentId={providerInstallData.agentId}
						tabId={providerInstallData.tabId}
						reason={providerInstallData.reason}
						onClose={() => closeReauthModal('providerInstall')}
						onRetry={handleProviderInstallRetry}
					/>
				</LazyBoundary>
			)}

			{/* --- SSH REMOTE UNREACHABLE (one per remote, eager outage selection, lazy dialog UI) --- */}
			{openSshOutage && (
				<LazyBoundary>
					<SshUnreachableModal theme={theme} sessions={sessions} outage={openSshOutage} />
				</LazyBoundary>
			)}

			{/* --- AGENT ERROR MODAL (group chats) --- */}
			{groupChatError && (
				<LazyBoundary>
					<AgentErrorModal
						theme={theme}
						error={groupChatError.error}
						agentName={groupChatError.participantName || 'Group Chat'}
						sessionName={
							groupChats.find((c) => c.id === groupChatError.groupChatId)?.name || 'Unknown'
						}
						recoveryActions={groupChatRecoveryActions}
						onDismiss={onClearGroupChatError}
						dismissible={groupChatError.error.recoverable !== false}
					/>
				</LazyBoundary>
			)}

			{/* --- MERGE SESSION MODAL --- */}
			{mergeSessionModalOpen && activeSession && activeSession.activeTabId && (
				<LazyBoundary>
					<MergeSessionModal
						theme={theme}
						isOpen={mergeSessionModalOpen}
						sourceSession={activeSession}
						sourceTabId={activeSession.activeTabId}
						allSessions={transferTargets}
						onClose={onCloseMergeSession}
						onMerge={onMerge}
					/>
				</LazyBoundary>
			)}

			{/* --- TRANSFER PROGRESS MODAL --- */}
			{(transferState === 'grooming' ||
				transferState === 'creating' ||
				transferState === 'complete') &&
				transferProgress &&
				transferSourceAgent &&
				transferTargetAgent && (
					<LazyBoundary>
						<TransferProgressModal
							theme={theme}
							isOpen={true}
							progress={transferProgress}
							sourceAgent={transferSourceAgent}
							targetAgent={transferTargetAgent}
							onCancel={onCancelTransfer}
							onComplete={onCompleteTransfer}
						/>
					</LazyBoundary>
				)}

			{/* --- SEND TO AGENT MODAL --- */}
			{sendToAgentModalOpen && activeSession && activeSession.activeTabId && (
				<LazyBoundary>
					<SendToAgentModal
						theme={theme}
						isOpen={sendToAgentModalOpen}
						sourceSession={activeSession}
						sourceTabId={activeSession.activeTabId}
						allSessions={transferTargets}
						onClose={onCloseSendToAgent}
						onSend={onSendToAgent}
					/>
				</LazyBoundary>
			)}
		</>
	);
});
