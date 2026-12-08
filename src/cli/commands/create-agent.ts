// Create agent command - create a new agent in the Maestro desktop app.
//
// Selects the new agent, as it always has. Pass --background to create it
// without moving the Left Bar selection; the agent is still created and listed.

import * as path from 'path';
import { withMaestroClient } from '../services/maestro-client';
import { formatError, formatSuccess } from '../output/formatter';
import { AGENT_IDS } from '../../shared/agentIds';
import { AGENT_CREATION_CLI_TIMEOUT_MS } from '../../shared/agentConstants';
import {
	CODEX_TRANSPORTS,
	isCodexTransport,
	type CodexTransport,
} from '../../shared/codexTransport';
import { parseCliBool, resolveAgentCwdArg } from '../utils/parse';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import { exitIfMaestroNotRunning } from '../services/session-command';
import { resolveSshRemoteId } from '../services/storage';
import { MEMORY_AGENT_HEADLESS_REFUSAL, MEMORY_AGENT_SSH_REFUSAL } from '../../shared/memoryKit';

/**
 * Every provider ID `create-agent --type` accepts, in registry order. The
 * `--type` help text in `src/cli/index.ts` is built from this same list, so a
 * provider added to AGENT_IDS (e.g. `grok`) is both accepted and advertised;
 * a hand-written help list once omitted providers the validator accepted.
 */
export const CREATE_AGENT_TYPES: readonly string[] = AGENT_IDS.filter((id) => id !== 'terminal');

const VALID_TYPES: Set<string> = new Set(CREATE_AGENT_TYPES);

interface CreateAgentOptions {
	cwd: string;
	type: string;
	group?: string;
	nudge?: string;
	newSessionMessage?: string;
	customPath?: string;
	customArgs?: string;
	env?: string[];
	model?: string;
	effort?: string;
	contextWindow?: string;
	providerPath?: string;
	codexTransport?: string;
	sshRemote?: string;
	sshCwd?: string;
	syncHistoryToRemote?: string;
	autoRunFolder?: string;
	background?: boolean;
	focus?: boolean;
	/** Create a Memory Agent (agent-memory-kit installed before creation, bound to the new id after). */
	memory?: boolean;
	json?: boolean;
}

/** The desktop's `create_session_result`; `memory` is present when `memoryAgent` was requested. */
export interface CreateSessionReply {
	success: boolean;
	sessionId?: string;
	error?: string;
	memory?: { success: boolean; memoryName?: string; error?: string };
}

/**
 * Send a `create_session` message and wait for its reply. The one create path
 * `create-agent` and `duplicate-agent` share; throws when the app is absent.
 */
export async function sendCreateSession(
	payload: Record<string, unknown>,
	timeoutMs?: number
): Promise<CreateSessionReply> {
	return withMaestroClient((client) => {
		// A headless host has no memory kit; an older one would create a plain agent and
		// drop the flag, so a Memory Agent request never reaches it.
		if (payload.memoryAgent === true && client.connectedHostKind === 'headless') {
			throw new Error(MEMORY_AGENT_HEADLESS_REFUSAL);
		}
		return client.sendCommand<CreateSessionReply & { type: string }>(
			{ ...payload, type: 'create_session' },
			'create_session_result',
			timeoutMs ?? AGENT_CREATION_CLI_TIMEOUT_MS
		);
	});
}

/**
 * A Memory Agent's reply waits for the kit install (up to 60s), the desktop's own wait for
 * the new agent, and the memory finish step.
 */
const MEMORY_CREATE_TIMEOUT_MS = AGENT_CREATION_CLI_TIMEOUT_MS + 75_000;

export async function createAgent(name: string, options: CreateAgentOptions): Promise<void> {
	if (!VALID_TYPES.has(options.type)) {
		const msg = `Invalid agent type "${options.type}". Must be one of: ${[...VALID_TYPES].join(', ')}`;
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: msg }));
		} else {
			console.error(formatError(msg));
		}
		process.exit(1);
	}

	// Memory Agents are local-only: refuse the combination before anything is sent, so the
	// command never leaves an SSH agent behind.
	if (options.memory && options.sshRemote) {
		const msg = `--memory cannot be combined with --ssh-remote. ${MEMORY_AGENT_SSH_REFUSAL}`;
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: msg }));
		} else {
			console.error(formatError(msg));
		}
		process.exit(1);
	}

	// Over SSH the working directory is a path on the REMOTE, and the New Agent
	// dialog stores it as both the agent's cwd and its workingDirOverride: AI
	// turns spawn in cwd, terminals and git read the override. Storing --cwd and
	// --ssh-cwd separately left every AI turn cd-ing into a local path on the
	// remote. --ssh-cwd names the remote directory; without it, --cwd does.
	const remoteCwd = options.sshRemote ? options.sshCwd?.trim() || undefined : undefined;
	const cwd = remoteCwd ?? resolveAgentCwdArg(options.cwd);

	// Parse --env KEY=VALUE pairs into a Record
	let customEnvVars: Record<string, string> | undefined;
	if (options.env && options.env.length > 0) {
		customEnvVars = {};
		for (const entry of options.env) {
			const eqIndex = entry.indexOf('=');
			if (eqIndex === -1) {
				const msg = `Invalid --env format "${entry}". Expected KEY=VALUE`;
				if (options.json) {
					console.log(JSON.stringify({ success: false, error: msg }));
				} else {
					console.error(formatError(msg));
				}
				process.exit(1);
			}
			customEnvVars[entry.slice(0, eqIndex)] = entry.slice(eqIndex + 1);
		}
	}

	// Parse context window
	let customContextWindow: number | undefined;
	if (options.contextWindow !== undefined) {
		customContextWindow = parseInt(options.contextWindow, 10);
		if (isNaN(customContextWindow) || customContextWindow < 1) {
			const msg = '--context-window must be a positive integer';
			if (options.json) {
				console.log(JSON.stringify({ success: false, error: msg }));
			} else {
				console.error(formatError(msg));
			}
			process.exit(1);
		}
	}

	// Validate --codex-transport (Codex only; normalized to 'app-server' | 'exec')
	let codexTransport: CodexTransport | undefined;
	if (options.codexTransport !== undefined) {
		if (options.type !== 'codex') {
			const msg = `--codex-transport only applies to Codex agents; "${name}" is a ${options.type} agent.`;
			if (options.json) {
				console.log(JSON.stringify({ success: false, error: msg }));
			} else {
				console.error(formatError(msg));
			}
			process.exit(1);
			return;
		}
		const normalized = options.codexTransport.trim().toLowerCase();
		if (!isCodexTransport(normalized)) {
			const msg = `--codex-transport expects ${CODEX_TRANSPORTS.join(' or ')}, got "${options.codexTransport}"`;
			if (options.json) {
				console.log(JSON.stringify({ success: false, error: msg }));
			} else {
				console.error(formatError(msg));
			}
			process.exit(1);
			return;
		}
		codexTransport = normalized;
	}

	// Parse --sync-history-to-remote (maps to sessionSshRemoteConfig.syncHistory,
	// the field behind the "Sync history to remote" checkbox in the UI).
	let syncHistory: boolean | undefined;
	if (options.syncHistoryToRemote !== undefined) {
		try {
			syncHistory = parseCliBool(options.syncHistoryToRemote, '--sync-history-to-remote');
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (options.json) {
				console.log(JSON.stringify({ success: false, error: msg }));
			} else {
				console.error(formatError(msg));
			}
			process.exit(1);
		}
	}

	// Build SSH config if provided. `--sync-history-to-remote` only takes effect
	// alongside an SSH remote (it syncs history to the remote host), so it is
	// folded into the config block rather than standing on its own.
	let sessionSshRemoteConfig:
		| {
				enabled: boolean;
				remoteId: string | null;
				workingDirOverride?: string;
				syncHistory?: boolean;
		  }
		| undefined;
	if (options.sshRemote) {
		// Resolve a name or an ID prefix to the remote's real ID. Storing the raw
		// argument made `--ssh-remote <name>` an agent whose every spawn was
		// refused ("SSH remote could not be resolved"), with no word at create.
		let remoteId: string;
		try {
			remoteId = resolveSshRemoteId(options.sshRemote);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (options.json) {
				console.log(JSON.stringify({ success: false, error: msg }));
			} else {
				console.error(formatError(msg));
			}
			process.exit(1);
		}
		sessionSshRemoteConfig = {
			enabled: true,
			remoteId,
			workingDirOverride: cwd,
			syncHistory,
		};
	} else if (syncHistory !== undefined) {
		const msg = '--sync-history-to-remote requires --ssh-remote';
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: msg }));
		} else {
			console.error(formatError(msg));
		}
		process.exit(1);
	}

	// Build the WebSocket message payload
	const background = resolveBackgroundFlag(options, 'create-agent');
	const payload: Record<string, unknown> = {
		type: 'create_session',
		name,
		toolType: options.type,
		cwd,
		groupId: options.group,
		background,
	};

	// Add optional config fields
	if (options.nudge) payload.nudgeMessage = options.nudge;
	if (options.newSessionMessage) payload.newSessionMessage = options.newSessionMessage;
	if (options.customPath) payload.customPath = options.customPath;
	if (options.customArgs) payload.customArgs = options.customArgs;
	if (customEnvVars) payload.customEnvVars = customEnvVars;
	if (options.model) payload.customModel = options.model;
	if (options.effort) payload.customEffort = options.effort;
	if (customContextWindow !== undefined) {
		payload.customContextWindow = customContextWindow;
		// Typing `--context-window` is unambiguously a deliberate choice, exactly as
		// it is on `update-agent` (finding AD1, review of PR #1362). Without this the
		// same flag on the same CLI produced two different outcomes: a scripted
		// create with a lowered budget was silently overridden by the provider's
		// report and had to be re-applied with `update-agent` to stick.
		payload.contextWindowSource = 'user-edited';
	}
	if (options.providerPath) payload.customProviderPath = options.providerPath;
	if (codexTransport) payload.codexTransport = codexTransport;
	if (sessionSshRemoteConfig) payload.sessionSshRemoteConfig = sessionSshRemoteConfig;
	if (options.autoRunFolder) payload.autoRunFolderPath = path.resolve(options.autoRunFolder);
	if (options.memory) payload.memoryAgent = true;

	try {
		const result = await sendCreateSession(
			payload,
			options.memory ? MEMORY_CREATE_TIMEOUT_MS : undefined
		);

		if (result.success) {
			if (options.json) {
				console.log(
					JSON.stringify({
						// With --memory, success means the agent AND its memory; agentId is set either way.
						success: !options.memory || result.memory?.success === true,
						agentId: result.sessionId,
						name,
						type: options.type,
						background,
						...(result.memory ? { memory: result.memory } : {}),
					})
				);
			} else {
				console.log(
					formatSuccess(
						`Created agent "${name}" (${options.type})${background ? ' in the background' : ''}`
					)
				);
				console.log(`  ID: ${result.sessionId}`);
				console.log(`  CWD: ${cwd}`);
				if (result.memory?.success) {
					console.log(`  Memory: .maestro/memory/agents/${result.memory.memoryName}/`);
				}
			}
			if (options.memory && !result.memory?.success) {
				// The agent exists; only its memory is missing. Report it and fail the command.
				if (!options.json) {
					console.error(
						formatError(
							`Agent created, but memory was not added: ${result.memory?.error ?? 'the desktop did not report a memory result'}`
						)
					);
				}
				process.exit(1);
			}
		} else {
			const msg = result.error || 'Failed to create agent';
			if (options.json) {
				console.log(JSON.stringify({ success: false, error: msg }));
			} else {
				console.error(formatError(msg));
			}
			process.exit(1);
		}
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		const msg = error instanceof Error ? error.message : String(error);
		if (options.json) {
			console.log(JSON.stringify({ success: false, error: msg }));
		} else {
			console.error(formatError(msg));
		}
		process.exit(1);
	}
}
