// Files root command - choose which directory an agent's Files panel shows.
//
// Mirrors the `⋯` switcher beside the path in the Files panel: the panel can
// list the agent's working directory or any of its Additional Directories.
// Like the switcher, this changes only the view; the agent keeps running in its
// working directory.
//
//   maestro-cli files-root                 read: current root and every option
//   maestro-cli files-root <directory>     browse that Additional Directory
//   maestro-cli files-root --main          back to the working directory
//
// The write routes through the same `update_session_config` message as the
// other per-agent settings, where the renderer applies it with the same
// `withFileTreeRoot()` the switcher calls and flushes it to disk before the
// command returns, so a read straight afterwards sees the new value.

import { resolveTargetSessionId } from '../services/maestro-client';
import { getSessionById } from '../services/storage';
import { failCommand, reportResult, sendSimpleCommand } from '../services/session-command';
import { resolveAgentCwdArg } from '../utils/parse';
import {
	describeDirectoryAccess,
	fileTreeRootOptions,
	findBrowsableDirectory,
	resolveFileTreeRoot,
	workingDirectoryOf,
} from '../../shared/fileTreeRoot';
import { isSameDirectory } from '../../shared/sameDirectory';

interface FilesRootOptions {
	agent?: string;
	main?: boolean;
	/**
	 * Accepted and intentionally ignored: switching the Files panel root moves
	 * no selection and raises no notice. See `ALREADY_QUIET_VERBS` in
	 * `shared/focusPlacement.ts`.
	 */
	background?: boolean;
	json?: boolean;
}

export async function filesRoot(
	directory: string | undefined,
	options: FilesRootOptions
): Promise<void> {
	let sessionId: string;
	try {
		sessionId = resolveTargetSessionId(options.agent);
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
	const agent = getSessionById(sessionId);
	if (!agent) failCommand(`Agent not found: ${sessionId}`, options.json);

	if (directory !== undefined && options.main) {
		failCommand('Pass a directory or --main, not both.', options.json);
	}

	// Read: no directory and no --main.
	if (directory === undefined && !options.main) {
		const root = resolveFileTreeRoot(agent);
		const choices = fileTreeRootOptions(agent);
		if (options.json) {
			console.log(
				JSON.stringify({
					success: true,
					agentId: sessionId,
					root,
					workingDirectory: workingDirectoryOf(agent),
					options: choices.map((o) => ({ ...o, current: isSameDirectory(o.path, root) })),
				})
			);
			return;
		}
		console.log(`Files panel root: ${root}`);
		if (choices.length === 0) {
			console.log('This agent has no Additional Directories, so there is nothing to switch to.');
			return;
		}
		for (const o of choices) {
			const marker = isSameDirectory(o.path, root) ? '*' : ' ';
			const kind = o.isWorkingDirectory ? 'working directory' : describeDirectoryAccess(o);
			console.log(` ${marker} ${o.path}  (${kind})`);
		}
		return;
	}

	// Write: resolve the target to the stored Additional Directory path, or null
	// for the working directory.
	let target: string | null = null;
	if (directory !== undefined) {
		const resolved = resolveAgentCwdArg(directory);
		if (!isSameDirectory(resolved, workingDirectoryOf(agent))) {
			const match = findBrowsableDirectory(agent.additionalDirectories, resolved);
			if (!match) {
				const known = fileTreeRootOptions(agent)
					.filter((o) => !o.isWorkingDirectory)
					.map((o) => o.path);
				failCommand(
					known.length > 0
						? `${resolved} is not one of this agent's Additional Directories: ${known.join(', ')}`
						: `${resolved} is not an Additional Directory of this agent (it has none).`,
					options.json
				);
			}
			target = match.path;
		}
	}

	try {
		const result = await sendSimpleCommand(
			{
				type: 'update_session_config',
				sessionId,
				configPatch: { fileTreeRoot: target },
			},
			'update_session_config_result'
		);
		const shown = target ?? workingDirectoryOf(agent);
		reportResult(result, {
			json: options.json,
			successMessage: `Files panel now shows ${shown}`,
			jsonExtra: { agentId: sessionId, root: shown },
		});
	} catch (error) {
		failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
}
