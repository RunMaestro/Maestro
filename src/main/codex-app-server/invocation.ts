// src/main/codex-app-server/invocation.ts

/**
 * Desktop `ProcessConfig` adapter over the shared Codex app-server invocation
 * parser in `src/shared/maestro-lib/codex/invocation.ts`.
 *
 * On an SSH remote the config's own args are the ssh client's, so the exec turn
 * is read from `config.codexAppServerSsh` instead (see `ssh-launch.ts`).
 */

import type { ProcessConfig } from '../process-manager/types';
import {
	parseCodexExecArgs,
	type CodexAppServerInvocationResult,
} from '../../shared/maestro-lib/codex/invocation';

export * from '../../shared/maestro-lib/codex/invocation';

/**
 * The exec turn app-server would carry: its args, working directory and
 * prompt. Locally that is the config itself. On an SSH remote the config holds
 * the ssh client's args, the LOCAL cwd and no prompt (it rides the stdin
 * script), so the planned turn comes from the SSH launch.
 */
function execTurnOf(config: ProcessConfig): { args: string[]; cwd: string; prompt?: string } {
	const ssh = config.codexAppServerSsh;
	return ssh
		? { args: ssh.execArgs, cwd: ssh.cwd, prompt: ssh.prompt }
		: { args: config.args, cwd: config.cwd, prompt: config.prompt };
}

/**
 * Why this spawn cannot run on app-server, or null when it can. Covers the
 * config-level exclusions; the args themselves are checked by
 * `parseCodexAppServerInvocation()`.
 */
export function codexAppServerConfigBlocker(config: ProcessConfig): string | null {
	if (!execTurnOf(config).prompt) return 'no prompt';
	if (config.images && config.images.length > 0) return 'image prompt';
	// An SSH turn runs on app-server only through the launch the spawn handler
	// built for it; the exec wrapper's script cannot be repurposed.
	if ((config.sshRemoteId || config.sshStdinScript) && !config.codexAppServerSsh) {
		return 'SSH remote without an app-server launch';
	}
	if (config.promptAlreadyInArgs) return 'prompt embedded in args';
	return null;
}

export function parseCodexAppServerInvocation(
	config: ProcessConfig
): CodexAppServerInvocationResult {
	const blocker = codexAppServerConfigBlocker(config);
	if (blocker) return { ok: false, reason: blocker };
	const turn = execTurnOf(config);
	return parseCodexExecArgs(turn.args, turn.cwd);
}
