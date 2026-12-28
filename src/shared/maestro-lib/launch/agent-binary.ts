/**
 * Which binary an agent's turn executes.
 *
 * Same precedence a tab spawn uses (`process:spawn`): the agent's OWN custom
 * path, then the provider-level one (Settings -> Agents), then local detection
 * or the remote's bare binary name. Cue, `maestro-cli send`, CLI Auto Run and
 * group chat participants each used to skip the first rung, so an agent pinned
 * to a specific binary ran the provider's binary whenever they drove it: the
 * same agent executed two programs depending on the turn source. Every spawn
 * path that knows the agent resolves through here.
 *
 * Locally, an agent's own path is checked before it is used, exactly as the tab
 * spawn does, and an invalid one falls through with a warning rather than
 * failing the run. Over SSH, only the agent's own path is used, preserved as
 * supplied: it names a file on the remote host, so neither local validation nor
 * detection applies. The provider-level path names a file on THIS machine, so it
 * never reaches the remote (the same rule `process:spawn` applies to
 * `remoteCommand`). Without an agent override the launch plan uses the remote's
 * bare binary.
 */

import { checkBinaryExists, checkCustomPath } from './path-prober';

export interface ResolveAgentBinaryInput {
	/** The agent's own custom path (`Session.customPath`). */
	sessionCustomPath?: string;
	/** The provider-level custom path from the agent configs store. */
	providerCustomPath?: string;
	/** True when the agent runs on an SSH remote. */
	sshEnabled: boolean;
	/** Local detector result, or undefined when unavailable. Never called for SSH. */
	getDetectedPath: () => Promise<string | undefined>;
	onWarn?: (message: string) => void;
	/** Injected by tests. */
	checkPath?: typeof checkCustomPath;
}

/**
 * The file on this machine that a typed command runs, a path or a bare name to find on
 * PATH, or undefined when there is none.
 */
export async function findAgentOwnCommand(command: string): Promise<string | undefined> {
	const wanted = command.trim();
	if (!wanted) return undefined;
	const isPath = /[\\/]/.test(wanted);
	const found = await (isPath ? checkCustomPath(wanted) : checkBinaryExists(wanted));
	return found.exists ? found.path || wanted : undefined;
}

/**
 * The local executable of a provider with no program of its own (`acp`), from the command
 * its agent names. There is no provider binary to fall back to, so a command that is not
 * found comes back as typed. The turn then fails naming it, instead of running something
 * else.
 */
export async function resolveAgentOwnCommand(command: string): Promise<string> {
	return (await findAgentOwnCommand(command)) ?? command.trim();
}

/**
 * Resolve the selected host's binary for a Cue run, or undefined to let the spawn
 * builder fall back to the provider's bare command name.
 */
export async function resolveAgentBinary(
	input: ResolveAgentBinaryInput
): Promise<string | undefined> {
	const { sessionCustomPath, providerCustomPath, sshEnabled } = input;

	if (sshEnabled) return sessionCustomPath || undefined;

	if (sessionCustomPath) {
		const detection = await (input.checkPath ?? checkCustomPath)(sessionCustomPath);
		if (detection.exists && detection.path) return detection.path;
		input.onWarn?.(
			`Ignoring invalid custom path "${sessionCustomPath}" for this agent; using the provider's binary`
		);
	}

	if (providerCustomPath) return providerCustomPath;
	return input.getDetectedPath();
}
