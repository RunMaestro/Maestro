/**
 * Where an agent's playbooks are stored: `<dataDir>/playbooks/<agentId>.json`.
 *
 * The id arrives over IPC, the web bridge and the command line, so it is held to one file name here,
 * at the only place that turns it into a path. An id with a separator in it would name another file.
 */

import * as path from 'path';

const PLAYBOOKS_DIR_NAME = 'playbooks';

/** The playbooks file of an agent. Throws when the id could name a file outside the folder. */
export function playbooksFilePath(
	dataDir: string,
	agentId: string,
	platform: NodeJS.Platform = process.platform
): string {
	if (
		typeof agentId !== 'string' ||
		/[/\\\0]/.test(agentId) ||
		// `name:stream` opens another stream, and `C:name` another drive.
		(platform === 'win32' && agentId.includes(':'))
	) {
		throw new Error('Invalid agent id for playbooks');
	}
	return path.join(dataDir, PLAYBOOKS_DIR_NAME, `${agentId}.json`);
}
