// Worktree checkpoints - snapshot and roll back an agent's working tree.
//
//   maestro-cli worktree checkpoint create  [-a <agent>] [-m <label>] [--include-ignored]
//   maestro-cli worktree checkpoint list    [-a <agent>] [--all-worktrees]
//   maestro-cli worktree checkpoint restore <id> [-a <agent>]
//   maestro-cli worktree checkpoint delete  <id> [-a <agent>]
//
// Every verb runs in the desktop's main process (see
// `web-server/handlers/messageHandlers/checkpoints.ts`) rather than shelling out
// to git here. The desktop is what knows an agent's live working directory and
// its SSH remote, and a CLI that re-derived either would checkpoint a different
// tree than the one the app shows for that agent.
//
// See `src/shared/gitCheckpoints.ts` for what a checkpoint is and why it is
// ref-backed rather than a copy of the tree.

import { CommandTimeoutError, withMaestroClient } from '../services/maestro-client';
import { failFromError, failPlain, resolveOptionalAgentOrFail } from '../services/session-command';
import { resolveTargetAgent } from '../utils/owning-agent';
import { callerMessageFields, readCallerIdentity } from '../../shared/agentDelegation';
import {
	describeCheckpointOrigin,
	type CheckpointListResult,
	type CheckpointResult,
	type DeleteCheckpointResult,
	type GitCheckpoint,
	type RestoreCheckpointResult,
} from '../../shared/gitCheckpoints';

interface CheckpointOptions {
	agent?: string;
	message?: string;
	includeIgnored?: boolean;
	allWorktrees?: boolean;
	json?: boolean;
}

/**
 * How long a snapshot or a restore may run on the desktop before the CLI stops
 * waiting. Both hash the whole working tree, and with `--include-ignored` that
 * can mean every file under `node_modules`, over SSH for a remote agent. The
 * 10s bridge default would give up mid-restore while the desktop kept going,
 * and the caller would never see the safety checkpoint id.
 */
const CHECKPOINT_WRITE_TIMEOUT_MS = 10 * 60 * 1000;
/** `list` and `delete` read or drop refs, which is quick even over SSH. */
const CHECKPOINT_READ_TIMEOUT_MS = 60_000;

/**
 * The agent a checkpoint verb acts on.
 *
 * `--agent` when given (id or name). Otherwise the shared rule every
 * path-scoped verb uses: the agent whose shell runs this command, else the
 * agent whose working directory holds the current directory. Never "the first
 * agent in the store": a snapshot, a restore or a delete aimed at an agent the
 * caller did not mean is the one mistake this verb cannot make.
 */
function resolveCheckpointAgent(options: CheckpointOptions): string {
	const named = resolveOptionalAgentOrFail(options.agent, options.json);
	if (named) return named;
	const resolved = resolveTargetAgent(null, undefined);
	if ('error' in resolved) return failPlain(resolved.error, options.json);
	return resolved.agent.id;
}

/**
 * Report a failed create or restore and exit. A timed-out one may still be
 * running on the desktop, so say so, and how to check. The `list` command names
 * the agent the write was for: run from another agent's directory, a bare
 * `list` would show that agent's checkpoints instead.
 */
function failWrite(error: unknown, sessionId: string, json: boolean): never {
	if (error instanceof CommandTimeoutError) {
		error.message = `${error.message} The desktop may still be working on it: run "maestro-cli worktree checkpoint list --agent ${sessionId}" to see whether it finished.`;
	}
	return failFromError(error, json);
}

/** The command that restores a safety checkpoint, aimed at the agent it belongs to. */
function undoCommand(safetyCheckpointId: string, sessionId: string): string {
	return `maestro-cli worktree checkpoint restore ${safetyCheckpointId} --agent ${sessionId}`;
}

function formatCheckpointLine(checkpoint: GitCheckpoint): string {
	const when = new Date(checkpoint.createdAt).toLocaleString();
	const flags = [describeCheckpointOrigin(checkpoint.origin)];
	if (checkpoint.includesIgnored) flags.push('includes ignored');
	if (checkpoint.branch) flags.push(checkpoint.branch);
	return `  ${checkpoint.id}\n    ${checkpoint.label}\n    ${when} - ${flags.join(' - ')}`;
}

export async function worktreeCheckpointCreate(options: CheckpointOptions): Promise<void> {
	const json = !!options.json;
	const sessionId = resolveCheckpointAgent(options);

	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<CheckpointResult>(
				{
					type: 'worktree_checkpoint_create',
					sessionId,
					label: options.message?.trim() || undefined,
					includeIgnored: options.includeIgnored === true,
				},
				'worktree_checkpoint_create_result',
				CHECKPOINT_WRITE_TIMEOUT_MS
			)
		);

		if (!result.success || !result.checkpoint) {
			return failPlain(result.error || 'Failed to create checkpoint', json);
		}

		if (json) {
			console.log(JSON.stringify({ success: true, checkpoint: result.checkpoint }));
		} else {
			console.log(`Created checkpoint ${result.checkpoint.id}`);
			console.log(`  ${result.checkpoint.label}`);
			if (result.checkpoint.includesIgnored) {
				console.log('  Includes ignored files');
			}
		}
	} catch (error) {
		return failWrite(error, sessionId, json);
	}
}

export async function worktreeCheckpointList(options: CheckpointOptions): Promise<void> {
	const json = !!options.json;
	const sessionId = resolveCheckpointAgent(options);

	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<CheckpointListResult>(
				{
					type: 'worktree_checkpoint_list',
					sessionId,
					allWorktrees: options.allWorktrees === true,
				},
				'worktree_checkpoint_list_result',
				CHECKPOINT_READ_TIMEOUT_MS
			)
		);

		if (!result.success) {
			return failPlain(result.error || 'Failed to list checkpoints', json);
		}

		// The contract says `checkpoints` is always present on success. A reply
		// without it is a transport regression, not an empty list.
		if (!Array.isArray(result.checkpoints)) {
			return failPlain('Malformed reply from Maestro: no checkpoint list', json);
		}
		const checkpoints = result.checkpoints;
		if (json) {
			console.log(JSON.stringify({ success: true, checkpoints }));
			return;
		}

		if (checkpoints.length === 0) {
			console.log('No checkpoints for this agent.');
			return;
		}

		console.log(`${checkpoints.length} checkpoint${checkpoints.length === 1 ? '' : 's'}:`);
		for (const checkpoint of checkpoints) {
			console.log(formatCheckpointLine(checkpoint));
		}
	} catch (error) {
		return failFromError(error, json);
	}
}

export async function worktreeCheckpointRestore(
	checkpointId: string,
	options: CheckpointOptions
): Promise<void> {
	const json = !!options.json;
	if (!checkpointId || checkpointId.trim() === '') {
		return failPlain('A checkpoint id is required (see "worktree checkpoint list")', json);
	}
	const sessionId = resolveCheckpointAgent(options);

	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<RestoreCheckpointResult>(
				{
					type: 'worktree_checkpoint_restore',
					sessionId,
					checkpointId: checkpointId.trim(),
					// A restore is refused while an agent works in the tree. This is
					// how the turn that runs this command is told from the others.
					...callerMessageFields(readCallerIdentity(process.env)),
				},
				'worktree_checkpoint_restore_result',
				CHECKPOINT_WRITE_TIMEOUT_MS
			)
		);

		if (!result.success) {
			const error = result.error || 'Failed to restore checkpoint';
			// A failure after the safety checkpoint was taken may have changed the
			// tree already. The safety checkpoint is then the way back, so it is
			// reported with the error, not dropped.
			if (result.safetyCheckpoint) {
				const safetyId = result.safetyCheckpoint.id;
				if (json) {
					console.log(
						JSON.stringify({ success: false, error, safetyCheckpoint: result.safetyCheckpoint })
					);
				} else {
					console.error(`Error: ${error}`);
					console.error(
						`  The working tree may be partly restored. Its previous state is ${safetyId}`
					);
					console.error(`  Put it back with: ${undoCommand(safetyId, sessionId)}`);
				}
				process.exit(1);
			}
			return failPlain(error, json);
		}

		if (json) {
			console.log(
				JSON.stringify({
					success: true,
					safetyCheckpoint: result.safetyCheckpoint ?? null,
					keptNestedRepositories: result.keptNestedRepositories ?? [],
				})
			);
		} else {
			console.log(`Restored checkpoint ${checkpointId.trim()}`);
			// Always printed when present: the whole reason a restore is safe to
			// run is that the previous state is recoverable, and the user can only
			// act on that if they are told the id.
			if (result.safetyCheckpoint) {
				console.log(`  Previous state saved as ${result.safetyCheckpoint.id}`);
				console.log(`  Undo with: ${undoCommand(result.safetyCheckpoint.id, sessionId)}`);
			}
			const kept = result.keptNestedRepositories ?? [];
			if (kept.length > 0) {
				console.log(
					`  Left in place (nested git repositories and submodules added after the checkpoint): ${kept.join(', ')}`
				);
			}
		}
	} catch (error) {
		return failWrite(error, sessionId, json);
	}
}

export async function worktreeCheckpointDelete(
	checkpointId: string,
	options: CheckpointOptions
): Promise<void> {
	const json = !!options.json;
	if (!checkpointId || checkpointId.trim() === '') {
		return failPlain('A checkpoint id is required (see "worktree checkpoint list")', json);
	}
	const sessionId = resolveCheckpointAgent(options);

	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<DeleteCheckpointResult>(
				{
					type: 'worktree_checkpoint_delete',
					sessionId,
					checkpointId: checkpointId.trim(),
				},
				'worktree_checkpoint_delete_result',
				CHECKPOINT_READ_TIMEOUT_MS
			)
		);

		if (!result.success) {
			return failPlain(result.error || 'Failed to delete checkpoint', json);
		}

		if (json) {
			console.log(JSON.stringify({ success: true }));
		} else {
			console.log(`Deleted checkpoint ${checkpointId.trim()}`);
		}
	} catch (error) {
		return failFromError(error, json);
	}
}
