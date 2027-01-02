/**
 * Agent-to-agent delegation: who handed what to whom, so the chat can say so.
 *
 * A typed `@mention` leaves a trace in the conversation it was typed in: the
 * consulted agent's reply streams into a bubble whose header names the agent
 * that answered. An agent reaching another agent ON ITS OWN left none. It runs
 * `maestro-cli dispatch` (hand over work) or `maestro-cli ask` (put a question)
 * from its shell, and the only record was a command line inside a tool card -
 * exactly what someone skimming the transcript does not read. The two paths
 * meet more often than it seems: a mention that does not resolve to a known
 * agent is plain text, so the source agent reads "@proxmox take care of it" as
 * an instruction and delegates by hand. Same intent, a pill one way and nothing
 * the other.
 *
 * Attributing a CLI delegation needs two facts the CLI cannot work out for
 * itself: which agent is calling, and from which tab. So Maestro states them in
 * the environment of every agent it spawns ({@link CALLER_AGENT_ID_ENV_VAR},
 * {@link CALLER_TAB_ID_ENV_VAR}), the CLI forwards them on the wire as
 * `fromSessionId` / `fromTabId`, and the desktop records an
 * {@link AgentDelegationNotice} into the caller's transcript.
 *
 * These are deliberately NOT `MAESTRO_AGENT_ID`. That variable already means
 * "you are Pianola" to `maestro-cli pianola watch`, which switches on its
 * judgment handoff when it is set; stamping it on every agent would hand that
 * role to any agent that happens to run a watch.
 */

import type { ToolType } from './types';

/** The Maestro agent id a spawned agent process runs as. */
export const CALLER_AGENT_ID_ENV_VAR = 'MAESTRO_CALLER_AGENT_ID';

/** The AI tab within that agent whose turn spawned the process, when known. */
export const CALLER_TAB_ID_ENV_VAR = 'MAESTRO_CALLER_TAB_ID';

/**
 * What an agent must do after it arms a `dispatch --notify-on-complete`
 * callback. The callback is a new turn that waits in the caller tab's queue
 * behind the turn that dispatched, and no provider takes it mid-turn. A turn
 * that waits for the peer's result (a sleep loop, a poll) therefore waits for
 * its own queued callback: a deadlock until someone interrupts it. Said in the
 * Peer Agents block and in the `dispatch` output, where the agent reads it at
 * the moment it decides what to do next.
 */
export const DISPATCH_CALLBACK_TURN_RULE =
	'The result arrives as a new turn, queued until your current turn ends. After you dispatch, do not wait, sleep, or poll for the result in the same turn: finish the work that does not depend on it, then end your turn.';

/**
 * The Auto Run a spawned agent process is a task (or goal iteration) of. Set
 * only on Auto Run spawns, so `maestro-cli dispatch` can hand the dispatched
 * work's completion back to the run instead of losing it: the run waits for it
 * before its next turn and feeds the result into that turn's prompt (see
 * `src/shared/autoRunDelegation.ts`).
 */
export const CALLER_AUTORUN_ID_ENV_VAR = 'MAESTRO_CALLER_AUTORUN_ID';

/** Private host-issued proof delivery, separate from display attribution. */
export const CALLER_RUN_PROOF_FILE_ENV_VAR = 'MAESTRO_CALLER_RUN_PROOF_FILE';
export const CALLER_RUN_PROOF_HEADER = 'x-maestro-caller-run-proof';

/** All per-turn caller identity env vars that must not leak into unrelated spawns. */
export const CALLER_IDENTITY_ENV_VARS = [
	CALLER_AGENT_ID_ENV_VAR,
	CALLER_TAB_ID_ENV_VAR,
	CALLER_AUTORUN_ID_ENV_VAR,
	CALLER_RUN_PROOF_FILE_ENV_VAR,
] as const;

/** Public correlation data. These fields alone never establish caller authority. */
export interface CallerRunIdentity {
	agentId: string;
	tabId: string;
	spawnGeneration: string;
}

/**
 * The agent that owns the terminal tab a shell runs in.
 *
 * Separate from {@link CALLER_AGENT_ID_ENV_VAR} on purpose: a terminal is a
 * shell the user drives, not an agent turn, so it must not make `dispatch` or
 * `ask` record a delegation in a transcript. It only answers "which agent is
 * this shell in?" for verbs that default to one (`open-file`, `open-graph`).
 */
export const TERMINAL_AGENT_ID_ENV_VAR = 'MAESTRO_TERMINAL_AGENT_ID';

/** The env entry that tells a terminal tab's shell which agent owns it. */
export function buildTerminalOwnerEnv(agentId: string): Record<string, string> {
	return { [TERMINAL_AGENT_ID_ENV_VAR]: agentId };
}

/**
 * The agent a shell belongs to: the agent whose turn spawned it, else the agent
 * whose terminal tab it runs in. Undefined for a shell outside Maestro.
 */
export function readShellOwnerAgentId(env: Record<string, string | undefined>): string | undefined {
	return readCallerIdentity(env)?.agentId ?? (env[TERMINAL_AGENT_ID_ENV_VAR]?.trim() || undefined);
}

/** The agent (and, when known, the AI tab) a CLI invocation is running under. */
export interface CallerIdentity {
	agentId: string;
	tabId?: string;
}

/** The env entries that tell a spawned agent's shell who it is. */
export function buildCallerIdentityEnv(agentId: string, tabId?: string): Record<string, string> {
	return {
		[CALLER_AGENT_ID_ENV_VAR]: agentId,
		...(tabId ? { [CALLER_TAB_ID_ENV_VAR]: tabId } : {}),
	};
}

/**
 * An env override record with the caller identity removed, for anything that
 * keys a cache on how an agent is CONFIGURED (the omp model catalog). The
 * identity says which agent is running, not how it is set up, so keeping it
 * gives every agent its own cache entry and misses the shared warm-up the
 * detector primes with no overrides at all. Returns undefined when nothing else
 * is left, which is exactly what an agent with no overrides passes.
 */
export function withoutCallerIdentityEnv(
	env: Record<string, string> | undefined
): Record<string, string> | undefined {
	if (!env) return undefined;
	const rest = { ...env };
	for (const key of CALLER_IDENTITY_ENV_VARS) {
		delete rest[key];
	}
	return Object.keys(rest).length > 0 ? rest : undefined;
}

/** The env entry that tells an Auto Run task's shell which run it belongs to. */
export function buildAutoRunCallerEnv(autoRunId: string | undefined): Record<string, string> {
	const id = autoRunId?.trim();
	return id ? { [CALLER_AUTORUN_ID_ENV_VAR]: id } : {};
}

/** The Auto Run a CLI invocation runs under, or undefined outside one. */
export function readCallerAutoRunId(env: Record<string, string | undefined>): string | undefined {
	return env[CALLER_AUTORUN_ID_ENV_VAR]?.trim() || undefined;
}

/**
 * Read the caller identity from an environment. A blank value counts as absent,
 * the same way a blank env entry means "unset" everywhere else in Maestro, and
 * a tab with no agent is meaningless so it is dropped along with it.
 */
export function readCallerIdentity(
	env: Record<string, string | undefined>
): CallerIdentity | undefined {
	const agentId = env[CALLER_AGENT_ID_ENV_VAR]?.trim();
	if (!agentId) return undefined;
	const tabId = env[CALLER_TAB_ID_ENV_VAR]?.trim();
	return tabId ? { agentId, tabId } : { agentId };
}

/**
 * The wire fields a delegating CLI message carries. The names are the ones
 * `cross_agent_ask` already used for its `--from`, so both verbs speak one
 * vocabulary.
 */
export interface CallerMessageFields {
	fromSessionId: string;
	fromTabId?: string;
}

/** Spreadable message fields for a caller; empty when there is none. */
export function callerMessageFields(
	caller: CallerIdentity | undefined
): Partial<CallerMessageFields> {
	if (!caller) return {};
	return {
		fromSessionId: caller.agentId,
		...(caller.tabId ? { fromTabId: caller.tabId } : {}),
	};
}

/** The receiving half of {@link callerMessageFields}: narrow an untrusted message. */
export function readCallerMessageFields(
	message: Record<string, unknown>
): CallerMessageFields | undefined {
	const fromSessionId =
		typeof message.fromSessionId === 'string' ? message.fromSessionId.trim() : '';
	if (!fromSessionId) return undefined;
	const fromTabId = typeof message.fromTabId === 'string' ? message.fromTabId.trim() : '';
	return fromTabId ? { fromSessionId, fromTabId } : { fromSessionId };
}

/** `dispatch` hands over work; `ask` puts a question and waits for the answer. */
export type AgentDelegationKind = 'dispatch' | 'ask';

/** One hand-off, as delivered to the renderer that owns the caller's transcript. */
export interface AgentDelegationNotice {
	kind: AgentDelegationKind;
	/** The delegating agent. */
	fromSessionId: string;
	/** The delegating agent's AI tab, when the spawn stamped it. */
	fromTabId?: string;
	/** The agent the work or question went to. */
	targetSessionId: string;
	/** The tab it landed in, when known (a `--new-tab`, a named `--tab`, a queue). */
	targetTabId?: string;
	/** Provider captured when the destination accepted the dispatch, when available. */
	targetProvider?: ToolType;
	/** What was handed over. The card shows a one-line subject of it. */
	prompt: string;
	/** The dispatch created a fresh tab on the target. */
	newTab?: boolean;
	/** The dispatch joined the target's execution queue rather than running now. */
	queued?: boolean;
	/** The result comes back to the delegating tab as a turn (`--notify-on-complete`). */
	reportsBack?: boolean;
}

/**
 * Whether a dispatch is the caller writing into its own conversation, which is
 * a loop rather than a hand-off - a pill there would claim the agent delegated
 * to itself. A dispatch to the caller's own agent that names no tab lands in
 * whatever tab is active, which is the caller's own in practice, so it counts
 * too. A new tab or a different named tab in the same agent IS a hand-off.
 */
export function isSelfDispatch(
	caller: CallerMessageFields,
	targetSessionId: string,
	targetTabId?: string
): boolean {
	if (caller.fromSessionId !== targetSessionId) return false;
	if (!targetTabId) return true;
	return caller.fromTabId === targetTabId;
}
