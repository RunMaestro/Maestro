/**
 * Provider CLI detection, on this machine or on an SSH remote.
 *
 * Lifted out of the `agents:*` IPC handlers so the desktop and
 * `maestro-cli list providers` (over the WebSocket bridge) run the same code.
 * `detectProviders()` is `agents:detect`, the provider list the New Agent
 * dialog and the Wizard show. `refreshProviders()` is `agents:refresh`, the
 * refresh beside a provider in New Agent and Edit Agent: it clears the
 * detector's cache first, so a CLI installed after Maestro started is found,
 * and for a provider that is still missing it returns the debug facts the
 * dialog shows (the binary, the lookup command, PATH, the error).
 */

import { AGENT_DEFINITIONS, hasOwnBinary } from './definitions';
import { getAgentCapabilities } from './capabilities';
import { capabilitySnapshots } from './capability-snapshot';
import type { AgentDetector } from './detector';
import { SSH_MODEL_TIMEOUT_MS } from './model-discovery';
import { probeRemoteMaestroP } from './probeRemoteMaestroP';
import { probeRemoteGrokContextWindows } from './probeRemoteGrokContextWindows';
import { requireDependency } from '../utils/ipcHandler';
import { logger } from '../utils/logger';
import { createSingleFlight } from '../utils/concurrency';
import type { ExecResult } from '../utils/execFile';
import {
	buildSshCommand,
	execSshProbe,
	type RemoteCommandOptions,
} from '../utils/ssh-command-builder';
import { getWhichCommand } from '../../shared/platformDetection';
import { stripAnsiCodes as stripAnsi } from '../../shared/stringUtils';
import type { ProviderRefreshDebugInfo } from '../../shared/detectedProviders';
import type { SshRemoteConfig } from '../../shared/types';
import { describeSshUnreachable, isSshConnectionFailure } from '../../shared/sshConnection';
import { enabledProviders } from '../../shared/providerEncoreGate';
import { findAgentOwnCommand } from '../../shared/maestro-lib/launch/agent-binary';
import { shellEscapeRemotePath } from '../utils/shell-escape';

const LOG_CONTEXT = '[AgentDetector]';

const shareProbe = createSingleFlight<ExecResult>();
const shareRemoteScan = createSingleFlight<any[]>();

/**
 * Run one lookup command on a remote host. Throws when it takes too long.
 *
 * Callers that ask the same thing of the same remote while a probe is running
 * share its answer. Restoring a workspace asks once per agent, so a host with 30
 * agents used to get 30 identical probes at once. The key is the whole remote
 * config, so an edited remote is never answered by a probe that ran with its old
 * settings.
 */
function sharedRemoteProbe(
	sshRemote: SshRemoteConfig,
	lookup: { command: string; args: string[]; binaryName: string },
	timeoutMs: number,
	timeoutMessage: string
): Promise<ExecResult> {
	return shareProbe(JSON.stringify([lookup, sshRemote]), async () => {
		const { command, args, binaryName } = lookup;
		const sshCommand = await buildSshCommand(sshRemote, { command, args: [...args, binaryName] });
		// The last argument is the whole remote command line, and `buildSshCommand` merges the
		// remote's `remoteEnv` into it as `NAME='value'`. Log the connection arguments and the
		// bare invocation instead (`remoteCommandLine` carries no env).
		logger.info(`Executing SSH detection command for '${binaryName}'`, LOG_CONTEXT, {
			command: sshCommand.command,
			args: sshCommand.args.slice(0, -1),
			remoteCommandLine: sshCommand.remoteCommandLine,
		});
		return execSshProbe(sshRemote, sshCommand, timeoutMs, timeoutMessage);
	});
}

/** What detection needs from the main process. */
export interface ProviderDetectionDeps {
	getAgentDetector: () => AgentDetector | null | undefined;
	/** The SSH remote with this id, or undefined when none is configured. */
	getSshRemote: (sshRemoteId: string) => SshRemoteConfig | null | undefined;
	/** The stored `encoreFeatures`, read on every call: a provider whose feature is off is not listed. */
	getEncoreFeatures: () => unknown;
}

export interface ProviderRefreshResult {
	agents: any[];
	debugInfo: ProviderRefreshDebugInfo | null;
}

/** Drop every function-valued property so the object survives structured clone. */
function withoutFunctionProps(obj: any) {
	return Object.fromEntries(Object.entries(obj).filter(([, value]) => typeof value !== 'function'));
}

/**
 * Helper to strip non-serializable functions from agent configs.
 * Agent definitions carry arg builders (resumeArgs, modelArgs, additionalDirArgs,
 * argBuilder in configOptions, ...) that cannot be sent over IPC - a single one left
 * behind makes the whole detect response fail to clone, so this drops them by type
 * rather than by name.
 *
 * Also attaches the current capability snapshot (if any) for the requested
 * environment so renderer code can render status pills directly from the
 * detect result.
 */
export function stripAgentFunctions(agent: any, sshRemoteId?: string) {
	if (!agent) return null;

	const snapshot = agent.id ? capabilitySnapshots.get(agent.id, sshRemoteId) : undefined;

	return {
		...withoutFunctionProps(agent),
		configOptions: agent.configOptions?.map(withoutFunctionProps),
		...(snapshot ? { snapshot } : {}),
	};
}

/**
 * Every installation of `binaryName` on an SSH remote, for the Edit Agent
 * "Detected installations" chooser a local agent gets from
 * `findAllBinaryPaths()`. Runs bash's `type -a -p` (every match in the remote's
 * PATH) over SSH. `activePath` (what `command -v` resolved) comes first and is
 * never listed twice. Returns undefined when there is only one installation or
 * the probe fails: the chooser is a nice-to-have, the single path still works.
 */
async function detectAllBinaryPathsRemote(
	sshRemote: SshRemoteConfig,
	binaryName: string,
	activePath: string | undefined
): Promise<string[] | undefined> {
	if (binaryName === 'bash') return undefined;
	const TIMEOUT_MS = 10000;
	try {
		const result = await sharedRemoteProbe(
			sshRemote,
			{ command: 'type', args: ['-a', '-p'], binaryName },
			TIMEOUT_MS,
			'timed out'
		);
		if (result.exitCode !== 0) return undefined;
		const found = stripAnsi(result.stdout)
			.split('\n')
			.map((line) => line.trim())
			.filter((line) => line.startsWith('/'));
		const merged = Array.from(new Set(activePath ? [activePath, ...found] : found));
		return merged.length > 1 ? merged : undefined;
	} catch (err) {
		logger.debug(`Remote installation list failed for ${binaryName}`, LOG_CONTEXT, { err });
		return undefined;
	}
}

const SSH_CONNECTION_ERROR_PATTERNS = [
	'Connection refused',
	'Connection timed out',
	'No route to host',
	'Could not resolve hostname',
	'Permission denied',
] as const;

/**
 * Classify one remote `command -v` probe. Only exit 0 (found) or 1 (not found)
 * means the probe ran to completion; any other exit (255 from ssh itself, 127
 * when the remote shell is missing, a spawn error code) means the binary was
 * never checked, so the caller must report a probe error instead of
 * `not_installed`.
 *
 * The error never carries the SSH argv or remote env values: when the command
 * exits non-zero with empty stderr, `execFileNoThrow` falls back to Node's
 * `Command failed: ssh ...` message, which echoes the full argv including
 * `remoteEnv` as `NAME='value'`. Remote stderr from a non-ssh failure is also
 * left out, because the remote shell may echo the command line it was given.
 */
function classifyRemoteBinaryProbe(
	sshRemote: Pick<SshRemoteConfig, 'name' | 'host'>,
	result: { exitCode: number | string; stderr: string }
): { completed: true } | { completed: false; error: string } {
	const safeStderr = /^Command failed:/i.test(result.stderr.trim()) ? '' : result.stderr;
	if (safeStderr && SSH_CONNECTION_ERROR_PATTERNS.some((p) => safeStderr.includes(p))) {
		return { completed: false, error: safeStderr.trim().split('\n')[0] };
	}
	if (result.exitCode === 0 || result.exitCode === 1) {
		return { completed: true };
	}
	if (isSshConnectionFailure(result.exitCode)) {
		return { completed: false, error: describeSshUnreachable(sshRemote, safeStderr) };
	}
	const label = sshRemote.name?.trim() || sshRemote.host;
	return {
		completed: false,
		error: `Provider probe on "${label}" failed (exit code ${result.exitCode}).`,
	};
}

/**
 * Whether the command an agent names itself (`acp`) can be found where the agent runs: this
 * machine, or its SSH remote. Null means nobody knows: no command, or a remote that did not
 * answer. A caller must not report null as missing.
 */
export async function checkAgentCommand(
	command: string,
	sshRemote?: SshRemoteConfig
): Promise<boolean | null> {
	const wanted = command.trim();
	if (!wanted) return null;
	if (!sshRemote) return (await findAgentOwnCommand(wanted)) !== undefined;

	const TIMEOUT_MS = 10000;
	try {
		// `command` reaches the remote shell as written, so the name is escaped here. `args`
		// would quote a leading `~`, which the turn's own launch expands.
		const sshCommand = await buildSshCommand(sshRemote, {
			command: `command -v ${shellEscapeRemotePath(wanted)}`,
			args: [],
		});
		const result = await execSshProbe(sshRemote, sshCommand, TIMEOUT_MS, 'timed out');
		if (!classifyRemoteBinaryProbe(sshRemote, result).completed) return null;
		return result.exitCode === 0;
	} catch (error) {
		// The timeout above, which says nothing about the command.
		const message = error instanceof Error ? error.message : String(error);
		logger.warn(`Command check on "${sshRemote.host}" failed: ${message}`, LOG_CONTEXT);
		return null;
	}
}

interface SingleAgentRemoteDetectionResult {
	agent: Record<string, unknown>;
	connectionSucceeded: boolean;
	connectionError?: string;
}

/**
 * Detect a single agent binary on a remote SSH host using POSIX `command -v`.
 * Shared by `detectAgentsRemote` (full scan) and `agents:get` (single lookup).
 */
export async function detectSingleAgentRemote(
	sshRemote: SshRemoteConfig,
	agentDef: (typeof AGENT_DEFINITIONS)[number],
	options: {
		detailed?: boolean;
		priorConnectionError?: string;
	} = {}
): Promise<SingleAgentRemoteDetectionResult> {
	// A provider with no program of its own runs the command the user typed, so
	// there is no name to look up and no install state to record.
	if (!hasOwnBinary(agentDef)) {
		return {
			agent: {
				...agentDef,
				available: false,
				path: undefined,
				capabilities: getAgentCapabilities(agentDef.id),
				error: options.priorConnectionError,
			},
			connectionSucceeded: false,
			connectionError: options.priorConnectionError,
		};
	}
	const SSH_TIMEOUT_MS = 10000;
	// Build SSH command to check for the binary using POSIX 'command -v'.
	// Preferred over 'which' because it's a shell builtin (no PATH lookup needed),
	// avoids /usr/bin/which on hosts without it, and behaves consistently across
	// bash/dash/zsh. The command runs inside /bin/bash via buildSshCommand().
	const lookup = { command: 'command', args: ['-v'], binaryName: agentDef.binaryName };

	let connectionError = options.priorConnectionError;
	let connectionSucceeded = false;

	try {
		const result = await sharedRemoteProbe(
			sshRemote,
			lookup,
			SSH_TIMEOUT_MS,
			`SSH connection timed out after ${SSH_TIMEOUT_MS / 1000}s`
		);

		// When `command -v` exits non-zero with empty stderr, Node's `execFile`
		// fallback message echoes the full SSH argv (including `remoteEnv`).
		// Never log or surface that argv echo.
		const safeStderr = /^Command failed:/i.test(result.stderr)
			? `SSH detection exited with code ${result.exitCode}`
			: result.stderr;
		if (options.detailed) {
			logger.info(`SSH command result for '${agentDef.binaryName}'`, LOG_CONTEXT, {
				exitCode: result.exitCode,
				stdout: result.stdout,
				stderr: safeStderr,
			});
		}

		// Exit code 0 = found, 1 = not found (both mean the probe ran). Anything
		// else, or a connection error in stderr, means the binary was never checked.
		const probe = classifyRemoteBinaryProbe(sshRemote, result);
		if (!probe.completed) {
			connectionError = probe.error;
			logger.warn(`SSH provider probe failed for ${sshRemote.host}: ${probe.error}`, LOG_CONTEXT);
		} else {
			connectionSucceeded = true;
		}

		// Strip ANSI/OSC escape sequences from output (shell integration sequences from interactive shells)
		const cleanedOutput = stripAnsi(result.stdout);
		const available = result.exitCode === 0 && cleanedOutput.trim().length > 0;
		const resolvedPath = available ? cleanedOutput.trim().split('\n')[0] : undefined;

		if (available) {
			logger.info(`Agent "${agentDef.name}" found on remote at: ${resolvedPath}`, LOG_CONTEXT);
		} else {
			logger.debug(`Agent "${agentDef.name}" not found on remote`, LOG_CONTEXT);
		}

		// Mirror remote detection into the snapshot store, keyed by the
		// stable SSH remote UUID so each host has its own readiness pill.
		if (agentDef.id !== 'terminal') {
			const existing = capabilitySnapshots.get(agentDef.id, sshRemote.id);
			if (available) {
				if (existing?.status === 'auth_required') {
					// no-op: reactive auth_required state stays intact
				} else if (
					options.detailed ||
					existing?.status !== 'ok' ||
					existing.path !== resolvedPath
				) {
					capabilitySnapshots.markOk(agentDef.id, { path: resolvedPath }, sshRemote.id);
				}
				if (options.detailed && agentDef.id === 'grok') {
					await probeRemoteGrokContextWindows(sshRemote);
				}
			} else if (!connectionError) {
				if (options.detailed || existing?.status !== 'not_installed') {
					capabilitySnapshots.markNotInstalled(agentDef.id, sshRemote.id);
				}
			} else if (
				options.detailed ||
				existing?.status !== 'failed' ||
				existing.lastError !== connectionError
			) {
				// In-band probe failure (a connection error in stderr, or an exit
				// other than 0/1) without throwing, so the catch below never runs.
				// Resolve a pending `probing` snapshot to `failed` instead of
				// leaving the status pill spinning forever.
				capabilitySnapshots.markFailed(agentDef.id, connectionError, sshRemote.id);
			}
		}

		// Every installation on the remote, so the Edit Agent chooser shows
		// for a remote agent exactly when it shows for a local one. Looked up
		// after the snapshot write, so that write follows its own observation.
		const allPaths =
			options.detailed && available
				? await detectAllBinaryPathsRemote(sshRemote, agentDef.binaryName, resolvedPath)
				: undefined;

		return {
			agent: {
				...agentDef,
				available,
				path: resolvedPath,
				...(options.detailed ? { allPaths } : {}),
				capabilities: getAgentCapabilities(agentDef.id),
				error: connectionError,
			},
			connectionSucceeded,
			connectionError,
		};
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		logger.warn(`Failed to check agent "${agentDef.name}" on remote: ${errorMessage}`, LOG_CONTEXT);
		if (agentDef.id !== 'terminal') {
			capabilitySnapshots.markFailed(agentDef.id, errorMessage, sshRemote.id);
		}
		return {
			agent: {
				...agentDef,
				available: false,
				capabilities: getAgentCapabilities(agentDef.id),
				error: `Failed to connect: ${errorMessage}`,
			},
			connectionSucceeded: false,
			connectionError: errorMessage,
		};
	}
}

/**
 * Detect all agents on a remote SSH host in a single POSIX `sh` invocation.
 * Uses POSIX `command -v` for every binary in `AGENT_DEFINITIONS` so full
 * detection costs 1 SSH round-trip instead of N sequential dials.
 * Includes a timeout to handle unreachable hosts gracefully.
 */
export async function detectAgentsRemote(sshRemote: SshRemoteConfig): Promise<any[]> {
	const SSH_TIMEOUT_MS = 10000;
	const shellQuoteIfNeeded = (token: string): string =>
		/^[A-Za-z0-9._/+:-]+$/.test(token) ? token : `'${token.replace(/'/g, "'\\''")}'`;

	// A provider with no program of its own has no name to look up on the remote.
	const probeScript = AGENT_DEFINITIONS.filter(hasOwnBinary)
		.map((agentDef) => {
			const quotedId = shellQuoteIfNeeded(agentDef.id);
			const quotedBin = shellQuoteIfNeeded(agentDef.binaryName);
			return `p=$(command -v ${quotedBin} 2>/dev/null) && printf '%s\\t%s\\n' ${quotedId} "$p" || printf '%s\\t\\n' ${quotedId}`;
		})
		.join('; ');

	let connectionSucceeded = false;
	let connectionError: string | undefined;
	const resolvedById = new Map<string, string>();
	let thrownError: string | undefined;

	try {
		const sshCommand = await buildSshCommand(sshRemote, {
			command: 'sh',
			args: ['-c', probeScript],
		});
		const result = await execSshProbe(
			sshRemote,
			sshCommand,
			SSH_TIMEOUT_MS,
			`SSH connection timed out after ${SSH_TIMEOUT_MS / 1000}s`
		);

		// Exit code 0 or 1 means the probe script ran. Anything else, or a
		// connection error in stderr, means no binary was checked: report a probe
		// error for every provider instead of marking them not_installed.
		const probe = classifyRemoteBinaryProbe(sshRemote, result);
		if (!probe.completed) {
			connectionError = probe.error;
			logger.warn(`SSH provider probe failed for ${sshRemote.host}: ${probe.error}`, LOG_CONTEXT);
		} else {
			connectionSucceeded = true;
		}

		if (result.exitCode === 0) {
			const cleanedOutput = stripAnsi(result.stdout);
			for (const line of cleanedOutput.split('\n')) {
				const tabIdx = line.indexOf('\t');
				if (tabIdx <= 0) continue;
				const id = line.slice(0, tabIdx).trim();
				const resolved = line.slice(tabIdx + 1).trim();
				if (id && resolved) {
					resolvedById.set(id, resolved);
				}
			}
		}
	} catch (error) {
		thrownError = error instanceof Error ? error.message : String(error);
		connectionError = thrownError;
		logger.warn(`Failed to detect agents on remote ${sshRemote.host}: ${thrownError}`, LOG_CONTEXT);
	}

	const agents = AGENT_DEFINITIONS.map((agentDef) => {
		const keepsSnapshot = agentDef.id !== 'terminal' && hasOwnBinary(agentDef);
		if (thrownError) {
			if (keepsSnapshot) {
				capabilitySnapshots.markFailed(agentDef.id, thrownError, sshRemote.id);
			}
			return {
				...agentDef,
				available: false,
				capabilities: getAgentCapabilities(agentDef.id),
				error: `Failed to connect: ${thrownError}`,
			};
		}

		const resolvedPath = resolvedById.get(agentDef.id);
		const available = Boolean(resolvedPath);

		if (available) {
			logger.info(`Agent "${agentDef.name}" found on remote at: ${resolvedPath}`, LOG_CONTEXT);
		} else {
			logger.debug(`Agent "${agentDef.name}" not found on remote`, LOG_CONTEXT);
		}

		// Mirror remote detection into the snapshot store, keyed by the
		// stable SSH remote UUID so each host has its own readiness pill.
		if (keepsSnapshot) {
			const existing = capabilitySnapshots.get(agentDef.id, sshRemote.id);
			if (available) {
				if (existing?.status === 'auth_required') {
					// no-op: reactive auth_required state stays intact
				} else if (existing?.status !== 'ok' || existing.path !== resolvedPath) {
					capabilitySnapshots.markOk(agentDef.id, { path: resolvedPath }, sshRemote.id);
				}
			} else if (!connectionError) {
				if (existing?.status !== 'not_installed') {
					capabilitySnapshots.markNotInstalled(agentDef.id, sshRemote.id);
				}
			} else if (existing?.status !== 'failed' || existing.lastError !== connectionError) {
				capabilitySnapshots.markFailed(agentDef.id, connectionError, sshRemote.id);
			}
		}

		return {
			...agentDef,
			available,
			path: resolvedPath,
			capabilities: getAgentCapabilities(agentDef.id),
			error: connectionError,
		};
	});

	// If no connection succeeded and we have an error, log a summary
	if (!connectionSucceeded && connectionError) {
		logger.error(
			`Failed to connect to SSH remote ${sshRemote.host}: ${connectionError}`,
			LOG_CONTEXT
		);
	}

	// Piggyback a maestro-p availability probe on the same connection. The
	// Token Source selector disables the TUI option, and resolveClaudeSpawnMode
	// falls a remote TUI spawn back to API, when the remote can't run it. Only
	// when the connection actually worked - an unreachable host leaves the
	// availability unknown rather than caching a false.
	if (connectionSucceeded) {
		await probeRemoteMaestroP(sshRemote);
		// A remote Grok agent's context window comes from the remote account's
		// catalog, as a local one's comes from this machine's.
		if (agents.some((agent) => agent.id === 'grok' && agent.available)) {
			await probeRemoteGrokContextWindows(sshRemote);
		}
	}

	return agents;
}

/** How a remote looks up a binary (`detectAgentsRemote()`), named in a refresh's debug info. */
export const REMOTE_WHICH_COMMAND = 'command -v';

/** The host facts a refresh's debug info names, read from the machine the agent runs on. */
export interface RemoteDebugFacts {
	platform: string;
	homeDir: string;
	envPath: string;
}

const REMOTE_FACTS_UNKNOWN: RemoteDebugFacts = { platform: 'unknown', homeDir: '', envPath: '' };

/**
 * The remote's platform (`uname -s`, lowercased to match `process.platform`), home, and PATH, for
 * the debug panel a failed refresh shows. A static script with no caller text in it. Any failure
 * (unreachable host, timeout) leaves the facts unknown: the detection error is already the reason.
 */
export async function readRemoteDebugFacts(sshRemote: SshRemoteConfig): Promise<RemoteDebugFacts> {
	const remoteOptions: RemoteCommandOptions = {
		command: 'sh',
		args: ['-c', 'uname -s; printf "%s\\n" "$HOME"; printf "%s\\n" "$PATH"'],
		env: sshRemote.remoteEnv,
	};
	try {
		const sshCommand = await buildSshCommand(sshRemote, remoteOptions);
		const result = await execSshProbe(
			sshRemote,
			sshCommand,
			SSH_MODEL_TIMEOUT_MS,
			'SSH debug facts timed out'
		);
		if (result.exitCode !== 0) return REMOTE_FACTS_UNKNOWN;
		const [platform = '', homeDir = '', envPath = ''] = stripAnsi(result.stdout)
			.split('\n')
			.map((line) => line.trim());
		return { platform: platform.toLowerCase() || 'unknown', homeDir, envPath };
	} catch (error) {
		logger.warn(`Could not read debug facts from ${sshRemote.host}`, LOG_CONTEXT, {
			error: error instanceof Error ? error.message : String(error),
		});
		return REMOTE_FACTS_UNKNOWN;
	}
}

// Agents detected on an SSH remote. A remote that is not configured (or is switched off)
// returns every agent as unavailable with the reason, never this machine's agents: the
// caller asked about the remote, and this machine's answer would be the wrong one.
async function detectProvidersOnRemote(deps: ProviderDetectionDeps, sshRemoteId: string) {
	const sshConfig = deps.getSshRemote(sshRemoteId);
	if (!sshConfig) {
		// Return all agents as unavailable with error info instead of throwing
		logger.warn(
			`SSH remote not found or disabled: ${sshRemoteId}, returning unavailable agents`,
			LOG_CONTEXT
		);
		return {
			sshConfig: null,
			agents: enabledProviders(AGENT_DEFINITIONS, deps.getEncoreFeatures()).map((agentDef) =>
				stripAgentFunctions(
					{
						...agentDef,
						available: false,
						path: undefined,
						capabilities: getAgentCapabilities(agentDef.id),
						error: `SSH remote configuration not found: ${sshRemoteId}`,
					},
					sshRemoteId
				)
			),
		};
	}
	logger.info(`Detecting agents on remote host: ${sshConfig.host}`, LOG_CONTEXT);
	const agents = enabledProviders<any>(
		await shareRemoteScan(JSON.stringify(sshConfig), () => detectAgentsRemote(sshConfig)),
		deps.getEncoreFeatures()
	);
	logger.info(
		`Detected ${agents.filter((a: any) => a.available).length} agents on remote`,
		LOG_CONTEXT,
		{
			agents: agents.map((a: any) => a.id),
		}
	);
	return { sshConfig, agents: agents.map((a) => stripAgentFunctions(a, sshConfig.id)) };
}

// `agents:refresh` for a remote: detect there and, for one requested agent, the same debug
// facts the local refresh gives (binary, platform, home, PATH, the failed lookup), read from
// the remote. Remote detection has no cache to clear: every call probes the host.
async function refreshProvidersOnRemote(
	deps: ProviderDetectionDeps,
	sshRemoteId: string,
	agentId?: string
): Promise<ProviderRefreshResult> {
	const { sshConfig, agents } = await detectProvidersOnRemote(deps, sshRemoteId);
	if (!agentId) return { agents, debugInfo: null };
	const agent = agents.find((a: any) => a?.id === agentId) as
		| { binaryName?: string; available?: boolean; path?: string; error?: string }
		| undefined;
	const binaryName = agent?.binaryName || agentId;
	const facts =
		sshConfig && !agent?.available ? await readRemoteDebugFacts(sshConfig) : REMOTE_FACTS_UNKNOWN;
	const debugInfo = {
		agentId,
		available: agent?.available || false,
		path: agent?.path || null,
		binaryName,
		envPath: facts.envPath,
		homeDir: facts.homeDir,
		platform: facts.platform,
		whichCommand: REMOTE_WHICH_COMMAND,
		error: agent?.available
			? null
			: agent?.error ||
				`${REMOTE_WHICH_COMMAND} ${binaryName} found nothing on ${sshConfig?.host ?? sshRemoteId}`,
	};
	logger.info(`Agent refresh debug info for ${agentId} on remote`, LOG_CONTEXT, debugInfo);
	return { agents, debugInfo };
}

/**
 * Every provider as detection sees it now (`agents:detect`). Local detection is
 * cached after its first run; a remote is probed on every call.
 */
export async function detectProviders(
	deps: ProviderDetectionDeps,
	options: { sshRemoteId?: string } = {}
): Promise<any[]> {
	// If SSH remote ID provided, detect agents on remote host
	if (options.sshRemoteId) {
		return (await detectProvidersOnRemote(deps, options.sshRemoteId)).agents;
	}

	// Local detection
	const agentDetector = requireDependency(deps.getAgentDetector, 'Agent detector');
	logger.info('Detecting available agents', LOG_CONTEXT);
	const agents = enabledProviders(await agentDetector.detectAgents(), deps.getEncoreFeatures());
	logger.info(`Detected ${agents.length} agents`, LOG_CONTEXT, {
		agents: agents.map((a) => a.id),
	});
	// Strip argBuilder functions before sending over IPC
	return agents.map((a) => stripAgentFunctions(a));
}

/**
 * Detect again past the cache (`agents:refresh`). With an `agentId` that is
 * still not found, `debugInfo` says why.
 */
export async function refreshProviders(
	deps: ProviderDetectionDeps,
	options: { agentId?: string; sshRemoteId?: string } = {}
): Promise<ProviderRefreshResult> {
	const { agentId, sshRemoteId } = options;
	// An agent that runs on an SSH remote is re-detected THERE (the same check the
	// config panel's `useRemoteAgentDetection()` runs), never on this machine.
	if (sshRemoteId) return refreshProvidersOnRemote(deps, sshRemoteId, agentId);

	const agentDetector = requireDependency(deps.getAgentDetector, 'Agent detector');

	// Clear the cache to force re-detection
	agentDetector.clearCache();

	// Get environment info for debugging
	const homeDir = process.env.HOME || '';

	// Detect all agents fresh
	const agents = enabledProviders(await agentDetector.detectAgents(), deps.getEncoreFeatures());

	// If a specific agent was requested, return detailed debug info
	if (agentId) {
		const agent = agents.find((a) => a.id === agentId);
		const binaryName = agent?.binaryName || agentId;
		// Report the lookup this detection ran, not a second one: detection
		// searches the expanded PATH plus login-shell additions, which
		// process.env.PATH in a packaged app does not hold.
		const lookup = agentDetector.getLookupAttempt(agentId);

		const debugInfo: ProviderRefreshDebugInfo = {
			agentId,
			available: agent?.available || false,
			path: agent?.path || null,
			binaryName,
			envPath: lookup?.searchedPath ?? (process.env.PATH || ''),
			homeDir,
			platform: process.platform,
			whichCommand: lookup?.command ?? getWhichCommand(),
			error: null as string | null,
		};

		if (!agent?.available) {
			debugInfo.error = lookup
				? `${lookup.command} ${binaryName} failed (exit code ${lookup.exitCode}): ${lookup.stderr || 'Binary not found in PATH'}`
				: `Detection did not reach a ${debugInfo.whichCommand} lookup for ${binaryName}`;
		}

		logger.info(`Agent refresh debug info for ${agentId}`, LOG_CONTEXT, debugInfo);
		return { agents: agents.map((a) => stripAgentFunctions(a)), debugInfo };
	}

	logger.info(`Refreshed agent detection`, LOG_CONTEXT, {
		agents: agents.map((a) => ({ id: a.id, available: a.available, path: a.path })),
	});
	return { agents: agents.map((a) => stripAgentFunctions(a)), debugInfo: null };
}
