/**
 * Writes a tab's model and Codex Daybreak setting from a model picker. The
 * composer menu, the phone sheet and the Model & Effort modal all go through
 * here, so picking a model that cannot run with Daybreak turns it off in one
 * write and says so on every surface.
 */

import {
	codexDaybreakPatch,
	codexDaybreakPatchForModel,
	type CodexDaybreakControl,
} from '../../shared/codexCyberAccess';
import { notifyCenterFlash } from '../stores/centerFlashStore';
import { useTabStore } from '../stores/tabStore';

/** Say that picking `model` turned Daybreak off. `scope` names what it was turned off for. */
export function flashDaybreakOff(model: string, scope: 'tab' | 'message'): void {
	notifyCenterFlash({
		message: `Daybreak turned off for this ${scope}`,
		detail: `${model} does not support it`,
		color: 'yellow',
	});
}

/**
 * Pick a model for a tab (`''` inherits the agent's). `wantOn` is the switch
 * position the user is committing along with it, where a surface stages both;
 * it defaults to what the tab runs now.
 */
export function pickTabModel(
	tabId: string,
	model: string,
	daybreak: CodexDaybreakControl | null | undefined,
	wantOn: boolean = daybreak?.on ?? false
): void {
	const { setTabModel } = useTabStore.getState();
	const turnedOff = codexDaybreakPatchForModel(daybreak && { ...daybreak, on: wantOn }, model);
	const on = wantOn && !turnedOff;
	if (!daybreak || on === daybreak.on) {
		setTabModel(tabId, model || undefined);
		return;
	}
	setTabModel(tabId, model || undefined, codexDaybreakPatch(daybreak, on));
	if (turnedOff) flashDaybreakOff(model || daybreak.inheritedModel, 'tab');
}

/** Flip a tab's Daybreak switch. The caller has already checked that the model supports On. */
export function setTabDaybreak(tabId: string, daybreak: CodexDaybreakControl, on: boolean): void {
	useTabStore
		.getState()
		.setTabCyberAccess(tabId, codexDaybreakPatch(daybreak, on).cyberAccessProgram);
}
