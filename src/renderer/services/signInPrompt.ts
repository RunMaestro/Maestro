/**
 * Telling the user a provider needs a sign-in, and opening it when they ask.
 *
 * Nothing here starts a login. A login writes to the credential store every agent on the provider
 * shares (and `codex login` deletes the old one first), so it runs only from a person's click:
 * {@link signInAfterError}, a menu command, or the dialog's own Sign in button.
 */

import { getAgentDisplayName } from '../../shared/agentMetadata';
import { useAgentStore } from '../stores/agentStore';
import { reportAuthFailure, type ReportAuthFailureParams } from '../stores/authOutageStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { useModalStore } from '../stores/modalStore';
import { notifyToast, useNotificationStore } from '../stores/notificationStore';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';

/**
 * A turn failed on expired credentials. Classic opens the sign-in dialog. Studio keeps the failure
 * in its thread, where the bar offers Sign in; a thread that is not on screen, or a pipeline run
 * with no thread, says it once in a toast that opens the dialog.
 */
export function announceAuthFailure(failure: ReportAuthFailureParams): void {
	const { opened, providerKey } = reportAuthFailure(failure);
	if (!providerKey) return;
	const openDialog = () => useModalStore.getState().openModal('reauth', { providerKey });
	if (!selectStudioEnabled(useSettingsStore.getState())) {
		if (opened) openDialog();
		return;
	}
	const { activeSessionId, sessions } = useSessionStore.getState();
	const openTabId = sessions.find((s) => s.id === activeSessionId)?.activeTabId;
	const onScreen =
		!failure.fromPipeline &&
		activeSessionId === failure.sessionId &&
		(!failure.tabId || failure.tabId === openTabId) &&
		useGroupChatStore.getState().activeGroupChatId === null;
	if (onScreen) return;
	const session = selectSessionById(failure.sessionId)(useSessionStore.getState());
	if (!session) return;
	const title = `Sign in to ${getAgentDisplayName(session.toolType)}`;
	// One expired login fails every agent on the provider within seconds.
	if (useNotificationStore.getState().toasts.some((toast) => toast.title === title)) return;
	notifyToast({
		type: 'error',
		title,
		message: `The login expired. ${session.name} is stopped until you sign in.`,
		sessionId: failure.sessionId,
		tabId: failure.tabId,
		onClick: openDialog,
	});
}

/** The user asked to sign in from a failed turn: open the dialog and start the login. */
export function signInAfterError(sessionId: string, tabId?: string): void {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const { providerKey } = reportAuthFailure({
		sessionId,
		message:
			(session?.aiTabs.find((tab) => tab.id === tabId)?.agentError ?? session?.agentError)
				?.message ?? 'The provider rejected the stored credentials.',
		tabId: tabId ?? session?.agentErrorTabId,
		shownBefore: true,
	});
	useAgentStore.getState().authenticateAfterError(sessionId, tabId);
	const store = useModalStore.getState();
	store.closeModal('agentError');
	if (providerKey) store.openModal('reauth', { providerKey, startLogin: true });
}
