// Make the claude TUI use the ANTHROPIC_API_KEY its caller set, as `claude -p` does.
//
// `claude -p` uses an ANTHROPIC_API_KEY from its environment without asking. The
// interactive TUI does not: it checks the key against the approve/reject list in
// `.claude.json` (`customApiKeyResponses`, keyed by the key's last 20 chars).
//   * A key on the `rejected` list is IGNORED with no message. claude falls back
//     to the subscription login, and when that login is missing or expired the
//     turn fails with "Login reached its time limit · Please run /login". One
//     "No" in an interactive session, maybe months ago, is enough.
//   * A key on neither list makes claude ask "Do you want to use this API key?"
//     at startup, which defaults to "No".
// So an agent with an API key in its env vars works in API mode and fails in TUI
// mode, with an error that points at the login instead of at the key.
//
// claude does not apply that list to an `apiKeyHelper`, so maestro-p hands the
// TUI one that prints the same variable. The command reads the key from the
// environment at run time: the key itself never appears in claude's argv, where
// `ps` would show it. Auth precedence is unchanged: ANTHROPIC_AUTH_TOKEN and an
// approved ANTHROPIC_API_KEY still win over the helper.

import { isBlankEnvValue } from '../shared/agentEnvironment';

/** The shell command claude runs to read the key. Reads the env, never a literal. */
export const ENV_API_KEY_HELPER_COMMAND = 'printf %s "$ANTHROPIC_API_KEY"';

export interface EnvApiKeyHelperOptions {
	platform?: NodeJS.Platform;
}

function passesSettings(args: readonly string[]): boolean {
	return args.some((a) => a === '--settings' || a.startsWith('--settings='));
}

/**
 * Return `args` with `--settings {"apiKeyHelper": ...}` appended when `env` sets
 * ANTHROPIC_API_KEY. Returned unchanged when the key is unset or blank, when the
 * caller already passes its own `--settings` (claude reads one, and the caller's
 * wins), and on Windows, where the helper's POSIX command has no shell to run in.
 */
export function withEnvApiKeyHelper(
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	{ platform = process.platform }: EnvApiKeyHelperOptions = {}
): string[] {
	const key = env.ANTHROPIC_API_KEY;
	if (key === undefined || isBlankEnvValue(key)) return [...args];
	if (platform === 'win32' || passesSettings(args)) return [...args];
	return [...args, '--settings', JSON.stringify({ apiKeyHelper: ENV_API_KEY_HELPER_COMMAND })];
}
