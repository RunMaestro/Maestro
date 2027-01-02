/**
 * Where a remote agent's own output begins on the stdout of an ssh process.
 *
 * `buildSshProtocolCommand()` makes the remote print a marker, its home and its working
 * directory right before it becomes the agent. A login shell can print a greeting before
 * that, which would break the protocol of the agent.
 */

/** First of the three lines. */
export const SSH_PROTOCOL_START_MARKER = 'MAESTRO_REMOTE_AGENT_START';
/** Printed on stderr when the remote has no such working directory, or it may not be entered. */
export const SSH_PROTOCOL_NO_CWD = 'MAESTRO_REMOTE_CWD_UNAVAILABLE';
/** Printed on stderr when the remote could not make the temporary directory asked for. */
export const SSH_PROTOCOL_NO_TEMP_DIR = 'MAESTRO_REMOTE_TEMP_DIR_UNAVAILABLE';

const START_LINES = new RegExp(`(?:^|\\n)${SSH_PROTOCOL_START_MARKER}\\n(.*)\\n(.*)\\n`);
/** More than the three lines can be. What came before them is of no use to the reader. */
const PENDING_LIMIT = 64 * 1024;

export interface RemoteAgentStart {
	/** The remote user's home directory. */
	home: string;
	/** The real path of the directory the agent started in: absolute, with no symbolic link. */
	cwd: string;
}

/** Makes a function that takes each chunk of stdout, and returns what the agent printed in it. */
export function createRemoteStartFilter(
	onStart?: (start: RemoteAgentStart) => void
): (chunk: string) => string {
	let pending: string | undefined = '';
	return (chunk) => {
		if (pending === undefined) return chunk;
		pending += chunk;
		const found = START_LINES.exec(pending);
		if (!found) {
			pending = pending.slice(-PENDING_LIMIT);
			return '';
		}
		const agentOutput = pending.slice(found.index + found[0].length);
		pending = undefined;
		onStart?.({ home: found[1], cwd: found[2] });
		return agentOutput;
	};
}
