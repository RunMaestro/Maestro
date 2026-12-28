/**
 * Moving an agent to a different working directory.
 *
 * An agent's location is spread across fields that are each written once at
 * creation: `cwd` (where the agent spawns), `fullPath`, `shellCwd`,
 * `projectRoot` (what the Files panel and the Edit dialog read), and
 * `autoRunFolderPath` (normally `<projectRoot>/.maestro/playbooks`). Updating
 * only some of them leaves an agent that runs in one directory while its Files
 * panel lists another (#1565), so a relocation goes through
 * `withWorkingDirectory()` and moves them together.
 */

import {
	isSameDirectory,
	rebasePathOntoRoot,
	workingDirectoryChangeBlocker,
} from '../../shared/agentWorkingDirectory';
import { relocateAgentPaths } from '../../shared/maestro-lib/agents/rules';
import { CLEARED_FILE_TREE_STATE } from './fileTreeRoot';
import type { Session } from '../types';

/**
 * Return `session` relocated to `newDir`, with every path field moved together
 * (`relocateAgentPaths`, shared with the headless runtime). State that describes
 * the OLD directory (file tree, changed files, git refs) is cleared, so the Files
 * panel reloads from the new root and git polling re-detects the repo instead of
 * showing the previous project's tree. Returns the session untouched when
 * `newDir` is blank or the agent already lives there.
 */
export function withWorkingDirectory(session: Session, newDir: string): Session {
	const moved = relocateAgentPaths(session, newDir);
	if (moved === session) return session;

	return {
		...moved,
		// Clears the old root's tree, including a load still in flight (see
		// CLEARED_FILE_TREE_STATE), so a fresh load starts from the new root.
		...CLEARED_FILE_TREE_STATE,
		// A relocated agent starts back on its own working directory in the Files
		// panel rather than on whichever additional directory it was browsing.
		fileTreeRoot: undefined,
	};
}

// Callers import the pure rules from here, as they always have.
export { isSameDirectory, rebasePathOntoRoot, workingDirectoryChangeBlocker };
