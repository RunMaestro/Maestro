/**
 * Setting an agent's model source (`runOn`) from a quick model picker: the
 * composer's model pill and its phone sheet.
 *
 * Edit Agent > Models writes the same field on Save, and `maestro-cli
 * update-agent --run-on` writes it through the remote config patch. All three
 * validate with `parseRunOnEdit` against the saved sources, so nothing is
 * stored that a launch would refuse as malformed. The target is the AGENT's,
 * never the tab's: per-tab model sources were removed with Ensemble, and the
 * picker mirrors what the agent settings do.
 *
 * The write is FLUSHED to main before it resolves (`flushAgentToStore`),
 * because the desktop spawn reads the target from the main-process store and
 * the renderer's own persistence is debounced: a message sent straight after
 * the pick must run where the pill says it runs.
 *
 * A tab that still carries a saved per-tab target from before that removal
 * would hide the agent's choice from that tab, so the pick clears it there. A
 * tab on the Auto model would let Auto pick the place instead, so a pick of a
 * source clears the tab's Auto model too.
 */

import { isAutoModel } from '../../shared/autoModel';
import { parseRunOnEdit, type RunOnTarget } from '../../shared/local-models/run-on';
import { updateSessionWith, useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { notifyToast } from '../stores/notificationStore';
import { flushAgentToStore } from './agentGateway';

export type SetAgentModelSourceResult = { ok: true } | { ok: false; error: string };

/**
 * Validate and store an agent's model source, from the tab it was picked on.
 * `{ type: 'provider' }` runs the agent on its provider's own models again.
 * Resolves once main holds the new target.
 */
export async function setAgentModelSource(
	sessionId: string,
	tabId: string | undefined,
	target: RunOnTarget
): Promise<SetAgentModelSourceResult> {
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!session) return { ok: false, error: 'Agent not found' };

	const edit = parseRunOnEdit(
		session.toolType,
		target,
		useSettingsStore.getState().localModelEndpoints ?? []
	);
	if (!edit.ok) return edit;

	updateSessionWith(sessionId, (s) => ({
		...s,
		runOn: edit.target,
		aiTabs: s.aiTabs.map((tab) => {
			if (tab.id !== tabId) return tab;
			const clearsAuto = edit.target !== undefined && isAutoModel(tab.customModel);
			if (tab.runOn === undefined && !clearsAuto) return tab;
			return {
				...tab,
				runOn: undefined,
				...(clearsAuto ? { customModel: undefined } : {}),
			};
		}),
	}));
	try {
		await flushAgentToStore(sessionId, { required: true });
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	return { ok: true };
}

/**
 * {@link setAgentModelSource} for a click: a refusal is told to the user, since
 * the picker has already closed and has nowhere to show it.
 */
export function pickAgentModelSource(
	sessionId: string,
	tabId: string | undefined,
	target: RunOnTarget
): void {
	void setAgentModelSource(sessionId, tabId, target).then((result) => {
		if (result.ok) return;
		notifyToast({
			color: 'red',
			title: 'Model source not changed',
			message: result.error,
			dismissible: true,
			flashWhenToastsOff: true,
		});
	});
}
