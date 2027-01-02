// Create-worktree command - create a new agent in a git worktree branched off
// an existing parent agent, without requiring an Auto Run playbook.
//
// Mirrors the desktop "create worktree" flow: the parent agent must already
// exist in the running Maestro app; the desktop creates the worktree on disk,
// builds a child session linked to the parent, and returns the new agent ID.
//
// An optional --message is then delivered to the new agent as a plain prompt
// (not an Auto Run loop) over the SAME live connection, addressing the agent by
// the id the desktop just returned. We deliberately do NOT route this through
// the `dispatch` command: dispatch re-resolves the agent against the CLI's
// persisted sessions file, but a freshly created worktree agent only exists in
// the desktop's in-memory store until its debounced persistence flushes - so
// disk resolution would race and intermittently fail with "Agent not found".
// The desktop resolves send_command against live state, so it always sees it.

import { withMaestroClient, resolveTargetSessionId } from '../services/maestro-client';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import { ExitCode, exitWith } from '../exit-codes';
import { AGENT_CREATION_CLI_TIMEOUT_MS } from '../../shared/agentConstants';
import { exitIfMaestroNotRunning } from '../services/session-command';

interface CreateWorktreeOptions {
	agent?: string;
	branch?: string;
	baseBranch?: string;
	message?: string;
	background?: boolean;
	focus?: boolean;
	json?: boolean;
}

/** The desktop's `command_result` reply to the initial message. */
interface MessageResult {
	success: boolean;
	tabId?: string;
	error?: string;
}

export async function createWorktree(options: CreateWorktreeOptions): Promise<void> {
	const json = !!options.json;
	const fail = (msg: string): never => {
		if (json) {
			console.log(JSON.stringify({ success: false, error: msg }));
		} else {
			console.error(`Error: ${msg}`);
		}
		exitWith(ExitCode.GeneralError);
	};

	if (!options.branch || options.branch.trim() === '') {
		return fail('--branch <name> is required');
	}

	// Resolve the parent agent (supports partial IDs); exits with a friendly
	// message if the agent is ambiguous or not found.
	const parentSessionId = resolveTargetSessionId(options.agent);
	const branchName = options.branch.trim();
	const message = options.message?.trim();
	const background = resolveBackgroundFlag(options, 'create-worktree');

	try {
		const { created, dispatched } = await withMaestroClient(async (client) => {
			const createdResult = await client.sendCommand<{
				type: string;
				success: boolean;
				sessionId?: string;
				error?: string;
			}>(
				{
					type: 'create_worktree_session',
					parentSessionId,
					branchName,
					baseBranch: options.baseBranch?.trim() || undefined,
					background,
				},
				'create_worktree_session_result',
				AGENT_CREATION_CLI_TIMEOUT_MS
			);

			// Deliver the optional initial prompt on the same connection, using the
			// authoritative id the desktop just handed back.
			let dispatchedResult: MessageResult | undefined;
			if (createdResult.success && createdResult.sessionId && message) {
				dispatchedResult = await client.sendCommand<MessageResult>(
					{
						type: 'send_command',
						sessionId: createdResult.sessionId,
						command: message,
						inputMode: 'ai',
						// Carry the placement the CALLER asked for, rather than letting
						// send_command re-resolve it as `dispatch`. `--background` created
						// the agent quietly and this message then selected it anyway, so
						// the flag looked broken whenever a message was passed.
						background,
					},
					'command_result'
				);
			}

			return { created: createdResult, dispatched: dispatchedResult };
		});

		if (!created.success || !created.sessionId) {
			return fail(created.error || 'Failed to create worktree agent');
		}

		const newAgentId = created.sessionId;

		// The worktree and its agent exist by now, so name the agent in the failure:
		// a retry of the whole command would only trip over the branch it just made.
		if (message && !dispatched?.success) {
			const error = `Created worktree agent ${newAgentId} on branch "${branchName}", but the initial message was not delivered: ${dispatched?.error || 'the desktop refused it'}`;
			if (!json) return fail(error);
			console.log(
				JSON.stringify({
					success: false,
					error,
					agentId: newAgentId,
					branch: branchName,
					background,
					messageDispatched: false,
				})
			);
			process.exit(1);
			return;
		}

		if (json) {
			console.log(
				JSON.stringify({
					success: true,
					agentId: newAgentId,
					branch: branchName,
					background,
					...(message ? { messageDispatched: true, tabId: dispatched?.tabId ?? null } : {}),
				})
			);
		} else {
			console.log(
				`Created worktree agent on branch "${branchName}"${background ? ' in the background' : ''}`
			);
			console.log(`  ID: ${newAgentId}`);
			if (message) {
				console.log(
					`  Dispatched initial message${dispatched?.tabId ? ` (tab: ${dispatched.tabId})` : ''}`
				);
			}
		}
	} catch (error) {
		exitIfMaestroNotRunning(error, { json });
		fail(error instanceof Error ? error.message : String(error));
	}
}
