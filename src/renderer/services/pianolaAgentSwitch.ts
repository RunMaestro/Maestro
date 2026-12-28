/**
 * Pianola for one agent: whether it keeps this agent moving, and what the person says about
 * this agent alone. It is the same Pianola as on its page, so switching it on here adds the
 * agent to what Pianola covers, and starts Pianola when it is off.
 */

import { watchLists } from '../../shared/pianola/pianola-everything';
import type { PianolaSupervisedTarget } from '../../shared/pianola/storage';
import {
	explainWatchRefusal,
	isAgentSelected,
	selectionOf,
	watchRefusal,
} from '../components/PianolaDashboard/watch';
import { useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import type { Session } from '../types';
import { ensurePianolaAgent } from './pianolaNavigation';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';

export interface AgentPianola {
	/** Pianola answers and continues this agent. */
	on: boolean;
	/** The person's words for this agent, added to the ones for all of Maestro. */
	words: string;
}

export const NO_AGENT_PIANOLA: AgentPianola = Object.freeze({ on: false, words: '' });

function keeps({ enabled, drive, selection, ...target }: PianolaSupervisedTarget, agent: Session) {
	if (!enabled || !drive) return false;
	if (selection?.mode === 'everything')
		return (
			!selection.excludedAgentIds.includes(agent.id) &&
			!(agent.groupId && selection.excludedGroupIds.includes(agent.groupId))
		);
	return isAgentSelected(selectionOf({ ...target, enabled, selection }), agent);
}

async function isKept(agent: Session): Promise<boolean> {
	const { targets } = await window.maestro.pianola.supervisor.list();
	return watchLists(targets).some((target) => keeps(target, agent));
}

export async function readAgentPianola(agent: Session): Promise<AgentPianola> {
	if (!useSettingsStore.getState().encoreFeatures.pianola) return NO_AGENT_PIANOLA;
	const [on, { agents }] = await Promise.all([
		isKept(agent),
		window.maestro.pianola.getInstructions(),
	]);
	return { on, words: agents[agent.id] ?? '' };
}

/** Switch Pianola itself on. Its agent comes first, so that it runs on this agent's provider. */
async function startPianola(agent: Session): Promise<void> {
	await ensurePianolaAgent(agent);
	if (!useSettingsStore.getState().encoreFeatures.pianola) {
		// As the switch in Settings does: the host grants what Pianola declares, then starts it.
		const { enabled } = await window.maestro.plugins.setFirstPartyEnabled('pianola', true);
		if (!enabled)
			throw new Error('Pianola could not be switched on. Try it in Settings, under Plugins.');
		const { encoreFeatures, setEncoreFeatures } = useSettingsStore.getState();
		setEncoreFeatures({ ...encoreFeatures, pianola: true });
	}
	// The host only takes a manager it knows.
	await flushSessionPersistenceNow();
}

async function keepMoving(agent: Session): Promise<void> {
	const { supervisor, leaveOut } = window.maestro.pianola;
	const lists = watchLists((await supervisor.list()).targets);
	const everything = lists.some(({ selection }) => selection.mode === 'everything');
	if (!everything && watchRefusal(agent))
		throw new Error(
			'Pianola reaches an agent on another machine only while it covers all of Maestro. Start that on its page.'
		);
	if (lists.length > 0) {
		if (!lists.some((list) => list.enabled && list.drive))
			throw new Error(
				'Pianola is paused or only watches right now. Let it keep your agents moving on its page first.'
			);
		await leaveOut({ agentId: agent.id }, false);
	} else {
		const { migration } = await supervisor.add({
			kind: 'watch-scope',
			enabled: true,
			drive: true,
			managerAgentId: useSessionStore.getState().sessions.find((s) => s.isPianola)?.id ?? '',
			selection: { ...selectionOf(), agentIds: [agent.id] },
		});
		if (migration?.status === 'NeedsConfiguration')
			throw new Error(
				`${agent.name} ${explainWatchRefusal(migration.reason ?? 'was not taken in.')}`
			);
	}
	if (!(await isKept(agent)))
		throw new Error(
			'Pianola does not cover this agent. Its page says why, under "agents included".'
		);
}

/** Save what changed. Throws with a reason a person can act on. */
export async function saveAgentPianola(
	agent: Session,
	was: AgentPianola,
	next: AgentPianola
): Promise<void> {
	const words = next.words.trim();
	const reworded = words !== was.words.trim();
	if (next.on) await startPianola(agent);
	// The words come first: nothing may be decided by an older text.
	if (reworded) await window.maestro.pianola.setInstructions({ agentId: agent.id }, words);
	if (next.on === was.on) return;
	if (next.on) await keepMoving(agent);
	else await window.maestro.pianola.leaveOut({ agentId: agent.id }, true);
}
