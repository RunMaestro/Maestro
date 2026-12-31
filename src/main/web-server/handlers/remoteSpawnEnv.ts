/**
 * Per-agent environment for a spawn that arrives over the web bridge.
 *
 * The bridge strips `customEnvVars` from every `sessions:*` and `agents:*`
 * reply (`sanitizeRemoteConfiguration`), so a browser never holds an agent's
 * own env vars. A browser-built `process:spawn` therefore carries no
 * `sessionCustomEnvVars`, and the turn ran under the provider-level and global
 * env instead: an agent pinned to its own `CODEX_HOME` or `CLAUDE_CONFIG_DIR`
 * resumed against the global profile ("Session not found") and wrote new
 * rollouts there (#2088).
 *
 * The host owns that record, so the host puts it back before the spawn
 * handler runs, the same value a desktop spawn sends (`session.customEnvVars`).
 * Values the client did send win over the saved ones: the browser cannot see
 * the saved values, so anything it sends is a deliberate choice.
 *
 * The same holds for the one-shot turns main runs on an agent's behalf (tab
 * naming, summaries, AI command, /btw): see {@link withHostHelperTurnEnv}.
 */

import type { StoredSession } from '../../stores/types';

type EnvRecord = Record<string, string>;

/**
 * The saved agents, read at call time. Required lazily (as bridgePathGuard
 * does) so loading the bridge does not pull the store modules in with it.
 */
function storedAgents(): StoredSession[] {
	const { getSessionsStore } =
		require('../../stores/getters') as typeof import('../../stores/getters');
	return getSessionsStore().get('sessions', []);
}

let savedAgents: () => readonly StoredSession[] = storedAgents;

/** Test seam. Pass null to restore the store-backed default. */
export function setRemoteSpawnSessionsProvider(
	provider: (() => readonly StoredSession[]) | null
): void {
	savedAgents = provider ?? storedAgents;
}

/** The SSH remote an agent's files are on, or undefined for an agent on this computer. */
export function savedAgentRemoteId(agentId: string): string | undefined {
	let agents: readonly StoredSession[];
	try {
		agents = savedAgents();
	} catch {
		// The stores are not open yet, so no agent is known to be remote.
		return undefined;
	}
	const ssh = agents.find((agent) => agent.id === agentId)?.sessionSshRemoteConfig;
	return ssh?.enabled ? (ssh.remoteId ?? undefined) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isEnvRecord(value: unknown): value is EnvRecord {
	return isRecord(value);
}

/** `config` with `owner`'s saved env layered under whatever `field` already holds. */
function withSavedEnv<T extends Record<string, unknown>>(
	config: T,
	field: string,
	owner: StoredSession | undefined
): T {
	const saved = owner?.customEnvVars;
	if (!isEnvRecord(saved) || Object.keys(saved).length === 0) return config;
	const sent = config[field];
	return { ...config, [field]: { ...saved, ...(isEnvRecord(sent) ? sent : {}) } };
}

/**
 * The saved agent a process session id belongs to. Process ids are the agent
 * id plus a `-` suffix (`{agentId}-ai-{tabId}`, `{agentId}-batch-...`), so the
 * longest agent id that is the whole id or a `-` prefix of it is the owner.
 */
export function findSpawnOwner(
	processSessionId: string,
	sessions: readonly StoredSession[]
): StoredSession | undefined {
	let owner: StoredSession | undefined;
	for (const session of sessions) {
		const id = session?.id;
		if (typeof id !== 'string' || !id) continue;
		if (processSessionId !== id && !processSessionId.startsWith(`${id}-`)) continue;
		if (!owner || id.length > owner.id.length) owner = session;
	}
	return owner;
}

/**
 * Return `config` with the owning agent's saved `customEnvVars` layered under
 * any `sessionCustomEnvVars` the client sent. Returns `config` unchanged when
 * the spawn has no saved owner or the owner has no env vars of its own.
 */
export function withHostAgentEnv<T extends Record<string, unknown>>(
	config: T,
	sessions: readonly StoredSession[] = savedAgents()
): T & { sessionCustomEnvVars?: EnvRecord } {
	const processSessionId = config.sessionId;
	if (typeof processSessionId !== 'string' || !processSessionId) return config;
	return withSavedEnv(config, 'sessionCustomEnvVars', findSpawnOwner(processSessionId, sessions));
}

/**
 * The channels that run a one-shot turn as an agent, with the argument that
 * carries its config and the field that config keeps the agent's env in. Each
 * config names the agent in `ownerAgentId`.
 */
const HELPER_TURN_ENV: Readonly<Record<string, { arg: number; field: string }>> = {
	'aiCommand:suggest': { arg: 0, field: 'customEnvVars' },
	'autorun:runVerifyCommand': { arg: 0, field: 'customEnvVars' },
	'context:groomContext': { arg: 3, field: 'customEnvVars' },
	'sideQuestion:ask': { arg: 0, field: 'customEnvVars' },
	'tabNaming:generateTabName': { arg: 0, field: 'sessionCustomEnvVars' },
};

/**
 * Return a helper turn's arguments with the owning agent's saved env restored,
 * or `args` unchanged for any other channel, or when the turn names no saved
 * agent.
 */
export function withHostHelperTurnEnv(
	channel: string,
	args: unknown[],
	sessions?: readonly StoredSession[]
): unknown[] {
	if (!Object.prototype.hasOwnProperty.call(HELPER_TURN_ENV, channel)) return args;
	const { arg, field } = HELPER_TURN_ENV[channel];
	const config = args[arg];
	if (!isRecord(config) || typeof config.ownerAgentId !== 'string') return args;
	const owner = (sessions ?? savedAgents()).find((agent) => agent.id === config.ownerAgentId);
	const restored = withSavedEnv(config, field, owner);
	return restored === config ? args : args.map((value, i) => (i === arg ? restored : value));
}
