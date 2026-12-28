/**
 * Pianola for one agent: whether it keeps this agent moving, and what the person says about
 * this agent alone. It is the same Pianola as on its page, so switching it on here adds the
 * agent to what Pianola covers, and starts Pianola for this agent alone when it is off.
 */

import { watchLists } from '../../shared/pianola/pianola-everything';
import type { PianolaSupervisedTarget } from '../../shared/pianola/storage';
import {
	explainWatchRefusal,
	isAgentSelected,
	selectionOf,
} from '../components/PianolaDashboard/watch';
import { useSettingsStore } from '../stores/settingsStore';
import type { Session } from '../types';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';
import { ensurePianolaAgent } from './pianolaNavigation';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';

export interface AgentPianola {
	/** Pianola answers and continues this agent. */
	on: boolean;
	/** The person's words for this agent, added to the ones for all of Maestro. */
	words: string;
}

const isPianolaOn = (): boolean => !!useSettingsStore.getState().encoreFeatures.pianola;

function keeps(target: PianolaSupervisedTarget, agent: Session): boolean {
	const { enabled, drive, selection } = target;
	if (!enabled || !drive) return false;
	if (selection?.mode === 'everything')
		return (
			!selection.excludedAgentIds.includes(agent.id) &&
			!(agent.groupId && selection.excludedGroupIds.includes(agent.groupId))
		);
	return isAgentSelected(selectionOf(target), agent);
}

const isKeptBy = (targets: readonly PianolaSupervisedTarget[], agent: Session): boolean =>
	watchLists(targets).some((target) => keeps(target, agent));

export async function readAgentPianola(agent: Session): Promise<AgentPianola> {
	const { savedInstructions, supervisor } = window.maestro.pianola;
	const { agents } = await savedInstructions();
	return {
		on: isPianolaOn() && isKeptBy((await supervisor.list()).targets, agent),
		words: agents[agent.id] ?? '',
	};
}

/** Switch Pianola itself on, for `agent` alone and on its provider. */
async function startPianola(agent: Session): Promise<void> {
	await ensurePianolaAgent(agent);
	// The host only takes a manager it knows.
	if (!(await flushSessionPersistenceNow()))
		throw new Error("Pianola's own agent could not be saved. Please try again.");
	if (isPianolaOn()) return;
	await window.maestro.pianola.holdSavedWork();
	// As the switch in Settings does: the host grants what Pianola declares, then starts it.
	const { enabled } = await window.maestro.plugins.setFirstPartyEnabled('pianola', true);
	if (!enabled)
		throw new Error('Pianola could not be switched on. Try it in Settings, under Plugins.');
	const { encoreFeatures, setEncoreFeatures } = useSettingsStore.getState();
	setEncoreFeatures({ ...encoreFeatures, pianola: true });
}

/** Save what changed. Throws with a reason a person can act on. */
export async function saveAgentPianola(
	agent: Session,
	was: AgentPianola,
	next: AgentPianola
): Promise<void> {
	const { keepAgent, leaveOut, setInstructions } = window.maestro.pianola;
	const words = next.words.trim();
	// Off everywhere: the field hides the words, so an edit to them is not kept.
	const wasRunning = isPianolaOn();
	if (!next.on && !wasRunning) return;
	if (next.on) await startPianola(agent);
	// The words come first: nothing may be decided by an older text.
	if (words !== was.words.trim()) await setInstructions({ agentId: agent.id }, words);
	// Switched off elsewhere while the form was open, everything is on hold by now.
	if (next.on === was.on && wasRunning) return;
	if (!next.on) {
		await leaveOut({ agentId: agent.id }, true);
		return;
	}
	const { targets } = await keepAgent(agent.id).catch((cause: unknown) => {
		const reason = explainWatchRefusal(ipcErrorMessage(cause));
		// Some reasons are written to follow the agent's name.
		throw new Error(/^is /.test(reason) ? `${agent.name} ${reason}` : reason);
	});
	if (!isKeptBy(targets, agent))
		throw new Error(
			'Pianola does not cover this agent. Its page says why, under "agents included".'
		);
}

/** Switch only, as an agent's menu does. Its words stay as they are. */
export async function switchAgentPianola(agent: Session, on: boolean): Promise<void> {
	const was = await readAgentPianola(agent);
	await saveAgentPianola(agent, was, { ...was, on });
}
