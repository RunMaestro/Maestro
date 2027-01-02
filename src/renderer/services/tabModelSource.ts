/**
 * Setting ONE tab's model source (`AITab.runOn`) from the composer's quick
 * model picker: the model pill and its phone sheet. Edit Agent > Models sets
 * the agent's target; this sets a tab's own, which wins over the agent's for
 * that tab only (`projectTabProvider`). `{ type: 'provider' }` pins the tab to
 * its provider's own models even while the agent runs on a source; `null`
 * drops the tab's target so it follows the agent again.
 *
 * The write is `tabStore.setTabSettings()`, the same validated write `maestro-cli
 * tab model-source` lands on through `update_session_config`: the target goes
 * through `parseRunOnEdit()` against the saved sources, and a tab on an SSH
 * remote is refused there. A send reads the tab's target when it codifies the
 * turn (`codifyTurnSettings`) and hands it to the spawn as `runOnOverride`, so
 * no flush is needed for the next message to run where the pill says.
 *
 * A source picked on a tab whose model is Auto clears the Auto model: Auto
 * chooses the place itself, and would otherwise hide the pick.
 */

import { isAutoModel } from '../../shared/autoModel';
import type { RunOnTarget } from '../../shared/local-models/run-on';
import { useSessionStore } from '../stores/sessionStore';
import { useTabStore } from '../stores/tabStore';
import { notifyToast } from '../stores/notificationStore';

/** Validate and store one tab's model source. Rejects with the reason it was refused. */
export async function setTabModelSource(
	sessionId: string,
	tabId: string,
	target: RunOnTarget | null
): Promise<void> {
	const tab = useSessionStore
		.getState()
		.sessions.find((s) => s.id === sessionId)
		?.aiTabs.find((t) => t.id === tabId);
	const clearsAuto = target?.type === 'source' && isAutoModel(tab?.customModel);
	await useTabStore
		.getState()
		.setTabSettings(sessionId, tabId, { runOn: target, ...(clearsAuto ? { model: null } : {}) });
}

/**
 * {@link setTabModelSource} for a click: a refusal is told to the user, since
 * the picker has already closed and has nowhere to show it.
 */
export function pickTabModelSource(
	sessionId: string,
	tabId: string,
	target: RunOnTarget | null
): void {
	setTabModelSource(sessionId, tabId, target).catch((error: unknown) => {
		notifyToast({
			color: 'red',
			title: 'Model source not changed',
			message: error instanceof Error ? error.message : String(error),
			dismissible: true,
			flashWhenToastsOff: true,
		});
	});
}
