/**
 * Which account dir one agent's processes run under: where its provider reads
 * and writes that agent's transcripts (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, ...).
 *
 * A session browser must read the agent's OWN account. The provider resumes a
 * session only from the config dir it was started with, so listing another
 * account's pool offers sessions the agent cannot open.
 *
 * Pure and store-free, so the main process and the CLI resolve it the same way;
 * each caller reads its own stores and passes the layers in. Uses Node's `path`,
 * so it is for main and CLI only, never the renderer.
 */

import path from 'path';
import { isBlankEnvValue } from './agentEnvironment';
import { expandTilde } from './pathUtils';
import { effectiveAgentCustomEnvVars, getProviderProfileConfig } from './providerProfiles';

export interface AgentAccountDirInput {
	toolType: string;
	/** The agent's own env vars. */
	customEnvVars?: Record<string, string>;
	/** Whether the agent runs on an SSH remote. */
	sshRemote?: boolean;
}

export interface AgentAccountDirLayers {
	/** Provider-level env vars (Settings -> Agents). */
	agentLevelEnvVars?: Record<string, string>;
	/** Settings -> Environment. */
	globalShellEnvVars?: Record<string, string>;
	/** The env the host process was launched with. */
	env?: Record<string, string | undefined>;
	homeDir: string;
}

/**
 * Same precedence as `buildChildProcessEnv`: the agent's own env vars (or the
 * provider-level set it inherits, which REPLACES rather than layers), then
 * Settings -> Environment, then the host env, then the provider default.
 *
 * An SSH agent carries only its custom vars to the remote host, so only that
 * layer counts; the value is a remote path and is returned as is (no `~`
 * expansion on this machine), and `undefined` with none set so the caller
 * keeps its remote default. `undefined` too for a provider with no account dir.
 */
export function resolveAgentAccountDir(
	agent: AgentAccountDirInput,
	layers: AgentAccountDirLayers
): string | undefined {
	const config = getProviderProfileConfig(agent.toolType);
	if (!config) return undefined;

	const usable = (value: unknown): value is string =>
		typeof value === 'string' && !isBlankEnvValue(value);
	const holds = (vars: Record<string, string> | undefined): vars is Record<string, string> =>
		!!vars && Object.prototype.hasOwnProperty.call(vars, config.envVar);
	const agentVars = effectiveAgentCustomEnvVars(agent.customEnvVars, layers.agentLevelEnvVars);
	const custom = agentVars[config.envVar];

	if (agent.sshRemote) return usable(custom) ? custom.trim() : undefined;

	// The first user layer that HOLDS the key decides, as in the spawner: a blank
	// there deletes the var from the child env, so the provider runs on its
	// default dir. Skipping that blank to a lower layer reports the account the
	// global setting or Maestro's own launch env names, which the process never
	// sees. Only with no user layer holding the key does the host env count.
	const deciding = [agentVars, layers.globalShellEnvVars].find(holds);
	const chosen = deciding ? deciding[config.envVar] : layers.env?.[config.envVar];
	if (!usable(chosen)) return path.join(layers.homeDir, config.defaultSubdir);
	return path.resolve(expandTilde(chosen.trim(), layers.homeDir));
}
