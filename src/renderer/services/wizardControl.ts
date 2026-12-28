/** Actions on an inline wizard that must work the same on the desktop and on the web interface. */
import type { WizardRemoteAction } from '../../shared/wizardRemote';
import { ipcErrorMessage } from '../../shared/serializeError';
import { notifyToast } from '../stores/notificationStore';
import { selectSessionById, updateAiTab, useSessionStore } from '../stores/sessionStore';
import { isMirroredWizard } from '../utils/wizardMirror';

/** Send one action to the desktop that runs the wizard. Says so in a toast when it is refused. */
export async function controlMirroredWizard(
	sessionId: string,
	tabId: string,
	action: WizardRemoteAction
): Promise<boolean> {
	let reason: string | undefined;
	try {
		const result = await window.maestro.web.controlWizard(sessionId, tabId, action);
		if (result.success) return true;
		reason = result.error;
	} catch (error) {
		reason = ipcErrorMessage(error);
	}
	notifyToast({
		color: 'red',
		title: 'Wizard action failed',
		message: reason || 'The desktop did not confirm the action.',
	});
	return false;
}

/** Show or hide the wizard's thinking on the tab. The desktop owns the setting for a mirror. */
export function setWizardThinking(sessionId: string, tabId: string, enabled: boolean): void {
	const tab = selectSessionById(sessionId)(useSessionStore.getState())?.aiTabs.find(
		(candidate) => candidate.id === tabId
	);
	if (!tab?.wizardState) return;
	if (isMirroredWizard(tab)) {
		void controlMirroredWizard(sessionId, tabId, { action: 'show-thinking', enabled });
		return;
	}
	updateAiTab(sessionId, tabId, (current) =>
		current.wizardState
			? {
					...current,
					wizardState: {
						...current.wizardState,
						showWizardThinking: enabled,
						thinkingContent: enabled ? '' : current.wizardState.thinkingContent,
					},
				}
			: current
	);
}

/** The Thinking pill of the wizard composer, and its shortcut. */
export function toggleWizardThinking(sessionId: string, tabId: string): void {
	const tab = selectSessionById(sessionId)(useSessionStore.getState())?.aiTabs.find(
		(candidate) => candidate.id === tabId
	);
	if (tab?.wizardState) setWizardThinking(sessionId, tabId, !tab.wizardState.showWizardThinking);
}
