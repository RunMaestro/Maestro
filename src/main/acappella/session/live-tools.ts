/**
 * What the live model may ask for, and the check every request passes first
 * (ADR-003). The model only asks. Nothing here runs anything.
 *
 * Two locks. The model is offered only its mode's tools, and every call is
 * checked in code against the mode, the live roster and what the user said.
 */

import type { RosterAgent, VoiceScope } from '../../../shared/acappella/protocol';
import type { RouteDecision } from '../../../shared/acappella/route-decision';
import { normalizeSpokenPhrase } from '../../../shared/acappella/speech-text';
import { isAgentModeScope, scopeAllowsTarget } from '../../../shared/acappella/voice-mode';
import { validateRouteDecision } from '../router/grammar';

export type LiveToolName = 'send_to_agent' | 'read_tab' | 'list_working' | 'use_maestro';

export interface LiveTool {
	type: 'function';
	name: LiveToolName;
	description: string;
	parameters: Record<string, unknown>;
}

/** A tool call as the model made it: unchecked. */
export interface LiveCall {
	callId: string;
	name: string;
	arguments: string;
}

export interface LiveTabRef {
	agentSessionId: string;
	tabId?: string;
}

/** A call after the check. Only `refused` is safe to answer without doing anything. */
export type LiveRequest =
	| { kind: 'send'; decision: RouteDecision }
	| { kind: 'read'; tab: LiveTabRef; agentName: string }
	| { kind: 'working' }
	| { kind: 'maestro'; command: string }
	| {
			kind: 'refused';
			reason: string;
			/** What a "yes" on the user's next line would allow. */
			offer?: LiveOffer;
	  };

/** Something the model wanted and the user had not asked for. */
export type LiveOffer = { kind: 'read'; tab: LiveTabRef } | { kind: 'command'; command: string };

const TAB_PARAMETERS = {
	tab: {
		type: 'string',
		enum: ['current', 'existing', 'new'],
		description:
			'"current" is the tab the agent has open. "existing" needs tab_id. "new" is for work the user wants apart from the rest.',
	},
	tab_id: { type: 'string', description: 'The id of an existing tab, from the list.' },
	new_tab_name: { type: 'string', description: 'A short name for a new tab.' },
	request: {
		type: 'string',
		description:
			"The user's request, whole, in their words, without the words that only said where it goes. Add nothing they did not ask for.",
	},
};

function sendTool(anyAgent: boolean): LiveTool {
	return {
		type: 'function',
		name: 'send_to_agent',
		description: anyAgent
			? 'Hand a request to an agent. Maestro tells the user when it is delivered.'
			: "Hand the user's request to their agent, in the tab it belongs in.",
		parameters: {
			type: 'object',
			properties: {
				...(anyAgent
					? { agent_id: { type: 'string', description: 'The id of the agent, from the list.' } }
					: {}),
				...TAB_PARAMETERS,
			},
			required: [...(anyAgent ? ['agent_id'] : []), 'tab', 'request'],
			additionalProperties: false,
		},
	};
}

const READ_TOOL: LiveTool = {
	type: 'function',
	name: 'read_tab',
	description:
		'Read the latest messages of a tab. Only when the user asks about that tab. Without ids it reads the tab in front.',
	parameters: {
		type: 'object',
		properties: {
			agent_id: { type: 'string', description: 'The id of the agent, from the list.' },
			tab_id: { type: 'string', description: 'The id of the tab, from the list.' },
		},
		additionalProperties: false,
	},
};

const CONDUCTOR_TOOLS: readonly LiveTool[] = [
	sendTool(true),
	READ_TOOL,
	{
		type: 'function',
		name: 'list_working',
		description:
			'Maestro tells the user which agents are working right now. Use it when they ask whether an agent is busy, still working or finished.',
		parameters: { type: 'object', properties: {}, additionalProperties: false },
	},
	{
		type: 'function',
		name: 'use_maestro',
		description:
			'Operate the Maestro window, only when the user asks to go somewhere or to open or change something: an agent, a tab, a panel, a setting. Never to answer a question, and never for work an agent should do.',
		parameters: {
			type: 'object',
			properties: {
				command: {
					type: 'string',
					description: 'The command as a user would say it: "open settings", "go to Backend".',
				},
			},
			required: ['command'],
			additionalProperties: false,
		},
	},
];

const AGENT_TOOLS: readonly LiveTool[] = [sendTool(false)];

/**
 * The tools of a mode. Conductor mode has all of them. Agent mode only places
 * the request in a tab of the bound agent, so it has no agent parameter and
 * nothing to read. Every other mode sends the words as said and has none.
 */
export function liveToolsFor(scope: VoiceScope): readonly LiveTool[] {
	if (scope.kind === 'conductor') return CONDUCTOR_TOOLS;
	return isAgentModeScope(scope) ? AGENT_TOOLS : [];
}

/** The tools left once a tab was read in this turn: its text must not be able to act. */
export function toolsAfterReading(tools: readonly LiveTool[]): readonly LiveTool[] {
	return tools.filter((tool) => tool === READ_TOOL);
}

/**
 * Who is running and where the user is: names and ids, nothing any of them
 * wrote. Sent again only when it changes, so the conversation stays cached.
 */
export function describeLiveContext(
	scope: VoiceScope,
	roster: readonly RosterAgent[],
	front: LiveTabRef | null
): string {
	const bound = isAgentModeScope(scope) ? scope.sessionId : null;
	const agents = bound ? roster.filter((agent) => agent.sessionId === bound) : roster;
	const lines = [
		bound
			? 'The user is in Agent mode. Do not answer them. Call send_to_agent once: choose the tab and clean up the request.'
			: 'The user is in Conductor mode. Answer them, or use a tool.',
		'Agents and their tabs now:',
	];
	for (const agent of agents) {
		lines.push(`- ${agent.name} [${agent.sessionId}]`);
		for (const tab of agent.tabs) lines.push(`    tab ${tab.id}: ${tab.name || 'unnamed'}`);
	}
	if (agents.length === 0) lines.push('  (none)');
	if (front && agents.some((agent) => agent.sessionId === front.agentSessionId)) {
		lines.push(
			`In front of the user: agent ${front.agentSessionId}${front.tabId ? `, tab ${front.tabId}` : ''}.`
		);
	}
	return lines.join('\n');
}

export interface LiveCallContext {
	/** The mode the turn started in, even if the user has switched since. */
	scope: VoiceScope;
	/** Read when the call came in, not when the turn began. */
	roster: readonly RosterAgent[];
	front: LiveTabRef | null;
	/** What the user said, which is what decides whether a tab may be read. */
	utterance: string;
	/** What the user has just said yes to. */
	agreed: LiveOffer | null;
	/** The tools this response was offered. */
	offered: readonly LiveTool[];
}

/** Check one call. Anything the model got wrong comes back as a reason it can act on. */
export function checkLiveCall(call: LiveCall, context: LiveCallContext): LiveRequest {
	const tool = context.offered.find((candidate) => candidate.name === call.name);
	if (!tool) return refused(`${call.name} is not available now.`);
	const args = parseArguments(call.arguments);
	if (!args) return refused('The arguments were not valid JSON.');

	switch (tool.name) {
		case 'send_to_agent':
			return checkSend(args, context);
		case 'read_tab':
			return checkRead(args, context);
		case 'list_working':
			return { kind: 'working' };
		case 'use_maestro': {
			const command = text(args.command);
			if (!command) return refused('The command was empty.');
			// The command he agreed to, not whatever the model now makes of it.
			if (context.agreed?.kind === 'command') {
				return { kind: 'maestro', command: context.agreed.command };
			}
			if (asksToOperate(context.utterance)) return { kind: 'maestro', command };
			return {
				kind: 'refused',
				reason:
					'The user did not ask to go anywhere or change anything. Whether an agent is working is a question for list_working. Otherwise answer, or ask whether they want this.',
				offer: { kind: 'command', command },
			};
		}
	}
}

function checkSend(args: Record<string, unknown>, { scope, roster }: LiveCallContext): LiveRequest {
	const named = text(args.agent_id);
	const agentSessionId = isAgentModeScope(scope) ? named || scope.sessionId : named;
	// Before the roster, so a mode never confirms that another agent exists.
	if (!scopeAllowsTarget(scope, { agentSessionId })) {
		return refused('This mode may only send to its own agent.');
	}
	const agent = roster.find((candidate) => candidate.sessionId === agentSessionId);
	if (!agent) return refused(noSuchAgent(roster));

	const request = text(args.request);
	if (!request) return refused('The request was empty.');
	const tabId = text(args.tab_id);
	const tabName = text(args.new_tab_name);
	const decision: RouteDecision = {
		target: { sessionId: agentSessionId },
		...(args.tab === 'existing'
			? { tabAction: 'recall' as const, tabId }
			: args.tab === 'new'
				? { tabAction: 'new' as const, ...(tabName ? { tabName } : {}) }
				: { tabAction: 'current' as const }),
		prompt: request,
		confidence: 1,
		intent: 'send',
	};
	if (decision.tabAction === 'recall' && !agent.tabs.some((tab) => tab.id === tabId)) {
		return refused(noSuchTab(agent));
	}
	const { ok, errors } = validateRouteDecision(decision, roster);
	return ok ? { kind: 'send', decision } : refused(errors.join(' '));
}

function checkRead(
	args: Record<string, unknown>,
	{ scope, roster, front, utterance, agreed: offer }: LiveCallContext
): LiveRequest {
	const agentSessionId = text(args.agent_id) || front?.agentSessionId;
	if (!agentSessionId) return refused('No tab is in front. Name the agent.');
	const agent = roster.find((candidate) => candidate.sessionId === agentSessionId);
	if (!agent) return refused(noSuchAgent(roster));

	const isFrontAgent = front?.agentSessionId === agentSessionId;
	const tabId = text(args.tab_id) || (isFrontAgent ? front?.tabId : undefined);
	const tab = agent.tabs.find((candidate) => candidate.id === tabId);
	if (tabId && !tab) return refused(noSuchTab(agent));

	const target: LiveTabRef = { agentSessionId, ...(tabId ? { tabId } : {}) };
	if (!scopeAllowsTarget(scope, target)) return refused('This mode may not read that tab.');
	const isFront = isFrontAgent && tabId === front?.tabId;
	const agreed =
		offer?.kind === 'read' &&
		offer.tab.agentSessionId === agentSessionId &&
		offer.tab.tabId === target.tabId;
	if (!agreed && !asksAbout(utterance, [agent.name, tab?.name ?? ''], isFront)) {
		return {
			kind: 'refused',
			reason: `The user did not ask about that tab. Ask them whether to read ${agent.name}.`,
			offer: { kind: 'read', tab: target },
		};
	}
	return { kind: 'read', tab: target, agentName: agent.name };
}

/** Words a request to operate the window has, and a question about work does not need. */
const OPERATES =
	/\b(?:go|open|show|take me|get me|bring|pull up|switch|move|jump|land|navigate|close|hide|collapse|expand|fold|toggle|turn|focus|select|pick|press|click|set|change|rename|star|unstar|mute|unmute|make|new|next|previous|back|scroll|zoom|search|find|run|play|pause|let me see|look at)\b/;
/** A question about how things are. "Can you open it" and "where is it, show me" are requests. */
const ASKS_HOW_THINGS_ARE =
	/^(?:(?:so|and|well|ok|okay|hey|um|uh|now|then|but) )*(?:has|have|is|are|was|were|did|does|do|whats|what|how|hows|why|who|whos|when|which)\b/;

/** Whether the user's own words ask to go, open or change something in Maestro. */
export function asksToOperate(utterance: string): boolean {
	const said = normalizeSpokenPhrase(utterance);
	return OPERATES.test(said) && !ASKS_HOW_THINGS_ARE.test(said);
}

/**
 * Whether a piece of an answer is a tool call that leaked into the words: a tool
 * name, code or JSON, or a word that changes script halfway. A whole sentence in
 * another script is a language, and is left alone.
 */
export function isToolJunk(piece: string): boolean {
	return TOOL_JUNK.test(piece) || MIXED_SCRIPT_WORD.test(piece);
}

const TOOL_JUNK =
	/\bfunctions?\.\w|\b[a-z]+_[a-z]+(?:_[a-z]+)*\b|[{}<>`\\]|"\s*:|\btool[ -]?calls?\b/i;
const MIXED_SCRIPT_WORD =
	/\p{Script=Latin}(?=[^\p{Script=Latin}])\p{L}|(?!\p{Script=Latin})\p{L}(?=\p{Script=Latin})/u;

/** Points at the tab in front, or asks how the work in it stands. */
const ABOUT_THE_TAB_IN_FRONT =
	/\b(?:here|(?:this|that|the|current|front) (?:tab|agent|one|screen|conversation)|(?:what|whats|how|hows|did|does|is|has|have|are|where|any) (?:\w+ ){0,3}(?:it|they|he|she))\b/;

/** Words in a name that would match a sentence about anything. */
const WEAK_NAME_WORDS = new Set([
	'agent',
	'claude',
	'code',
	'main',
	'work',
	'test',
	'with',
	'from',
]);

/** Whether the user's own words ask about a tab. The model saying so is not enough. */
export function asksAbout(utterance: string, names: readonly string[], isFront: boolean): boolean {
	const said = ` ${normalizeSpokenPhrase(utterance)} `;
	const named = names.map(normalizeSpokenPhrase).some((name) => {
		if (!name) return false;
		if (said.includes(` ${name} `)) return true;
		return name
			.split(' ')
			.some((word) => word.length > 3 && !WEAK_NAME_WORDS.has(word) && said.includes(` ${word} `));
	});
	return named || (isFront && ABOUT_THE_TAB_IN_FRONT.test(said));
}

function parseArguments(json: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(json || '{}');
		return value && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function text(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

function refused(reason: string): LiveRequest {
	return { kind: 'refused', reason };
}

function noSuchAgent(roster: readonly RosterAgent[]): string {
	const names = roster.map((agent) => `${agent.name} [${agent.sessionId}]`).join(', ');
	return `No agent has that id. The running agents are: ${names || 'none'}.`;
}

function noSuchTab(agent: RosterAgent): string {
	const tabs = agent.tabs.map((tab) => `${tab.name || 'unnamed'} [${tab.id}]`).join(', ');
	return `${agent.name} has no tab with that id. Its tabs are: ${tabs || 'none'}.`;
}
