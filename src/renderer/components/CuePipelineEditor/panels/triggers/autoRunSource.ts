/**
 * The "Source agent" box of an `autorun.completed` trigger.
 *
 * The box is comma-separated text, but what it edits is a set of agents, and a
 * trigger stores that set twice: `source_session` (names, or ids) and
 * `source_session_ids` (stable ids, so renaming an agent does not break the
 * trigger). The runtime fires on an agent that either field names.
 *
 * Two rules keep an edit from losing a source or widening one:
 *
 *  - An agent is written as its name only when the name identifies it here:
 *    it has no comma (the box would split it), no other agent shares it, and
 *    it is not another agent's id. Otherwise the agent is written as its id.
 *  - The text is resolved back to agents, and the trigger changes only when
 *    the set of sources does. A space or a trailing comma changes nothing, so
 *    the ids a hand-written cue.yaml carries survive until the user really
 *    edits the list. When they do, each agent the text names is stored with
 *    its id again, and a word that names no agent is kept as typed.
 */

import type {
	CuePipelineSessionInfo,
	TriggerNodeData,
} from '../../../../../shared/cue-pipeline-types';

type Sessions = readonly CuePipelineSessionInfo[] | undefined;
type SourceConfig = Pick<TriggerNodeData['config'], 'source_session' | 'source_session_ids'>;

function asList(value: string | string[] | undefined): string[] {
	return Array.isArray(value) ? value : value ? [value] : [];
}

/** The words typed into a comma-separated box, each once, in order. */
export function parseAgentList(raw: string): string[] {
	return Array.from(
		new Set(
			raw
				.split(',')
				.map((entry) => entry.trim())
				.filter(Boolean)
		)
	);
}

/** The agent a word names: by id, or by a name that exactly one agent has. */
function agentNamed(word: string, sessions: Sessions): CuePipelineSessionInfo | undefined {
	const byId = sessions?.find((session) => session.id === word);
	if (byId) return byId;
	const named = sessions?.filter((session) => session.name === word) ?? [];
	return named.length === 1 ? named[0] : undefined;
}

/** How an agent is written in the box: its name when that reads back as this agent, else its id. */
function wordFor(agent: CuePipelineSessionInfo, sessions: Sessions): string {
	const { name } = agent;
	const readsBack =
		name !== '' &&
		name === name.trim() &&
		!name.includes(',') &&
		agentNamed(name, sessions)?.id === agent.id;
	return readsBack ? name : agent.id;
}

/**
 * The sources a trigger names, as the words the box shows: `source_session`
 * first, then any agent only `source_session_ids` names. An agent both fields
 * name appears once.
 */
export function autoRunSourceWords(config: SourceConfig, sessions: Sessions): string[] {
	const words: string[] = [];
	const shown = new Set<string>();
	for (const entry of asList(config.source_session)) {
		const agent = agentNamed(entry, sessions);
		if (!agent) {
			words.push(entry);
		} else if (!shown.has(agent.id)) {
			shown.add(agent.id);
			words.push(wordFor(agent, sessions));
		}
	}
	for (const id of asList(config.source_session_ids)) {
		if (shown.has(id)) continue;
		shown.add(id);
		const agent = sessions?.find((session) => session.id === id);
		words.push(agent ? wordFor(agent, sessions) : id);
	}
	return Array.from(new Set(words));
}

/** The text the box shows for a trigger's sources. */
export function autoRunSourceText(config: SourceConfig, sessions: Sessions): string {
	return autoRunSourceWords(config, sessions).join(', ');
}

/**
 * What a list of words stores: each agent a word names by its word and its id,
 * and a word that names no agent as it was typed.
 */
export function autoRunSourceFields(
	words: readonly string[],
	sessions: Sessions
): { names: string[]; ids: string[] } {
	const names: string[] = [];
	const ids: string[] = [];
	for (const word of words) {
		const agent = agentNamed(word, sessions);
		names.push(agent ? wordFor(agent, sessions) : word);
		if (agent) ids.push(agent.id);
	}
	return { names: Array.from(new Set(names)), ids: Array.from(new Set(ids)) };
}

/**
 * Identity of the set of sources a list of words names, whatever their order
 * and whichever way each agent is spelled. Equal keys mean an edit between
 * the two lists changes nothing the runtime would see.
 */
export function autoRunSourceKey(words: readonly string[], sessions: Sessions): string {
	return JSON.stringify(
		Array.from(
			new Set(
				words.map((word) => {
					const agent = agentNamed(word, sessions);
					return agent ? `agent:${agent.id}` : `name:${word}`;
				})
			)
		).sort()
	);
}
