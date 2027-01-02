// Create agent command - create a new agent in the Maestro desktop app.
//
// Selects the new agent, as it always has. Pass --background to create it
// without moving the Left Bar selection; the agent is still created and listed.

import * as path from 'path';
import { formatSuccess } from '../output/formatter';
import { AGENT_IDS } from '../../shared/agentIds';
import { enabledProviderIds, providerDisabledReason } from '../../shared/providerEncoreGate';
import { AGENT_CREATION_CLI_TIMEOUT_MS } from '../../shared/agentConstants';
import {
	CODEX_TRANSPORTS,
	isCodexTransport,
	type CodexTransport,
} from '../../shared/codexTransport';
import { parseCliBool, parseCliEnvVars, resolveAgentCwdArg } from '../utils/parse';
import { acpPresetRefusal, parseAcpPreset, type AcpPresetFields } from '../utils/acpPreset';
import { NATIVE_OVER_SSH_NOTICE, controlModeRefusal, parseControlMode } from '../utils/controlMode';
import type { HarnessControlMode } from '../../shared/maestro-lib/providers/native-control';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import {
	diskFallbackPeer,
	exitIfMaestroNotRunning,
	failCommand,
	sendSimpleCommand,
} from '../services/session-command';
import {
	FEDERATION_COMMAND,
	FEDERATION_COMMAND_RESULT,
	type FederationCommandResult,
} from '../../shared/federationCommands';
import type { AgentCreateInput } from '../../shared/maestro-lib/client/types';
import { resolveSshRemoteId } from '../services/storage';
import { readEncoreFlags } from '../utils/encore-gate';
import { errorText } from '../../shared/serializeError';
import { parseCodexCyberAccessInput } from '../../shared/codexCyberAccess';
import { isAcpPresetId } from '../../shared/acp/presets';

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
	kind?: string;
	group?: string;
	nudge?: string;
	newSessionMessage?: string;
	customPath?: string;
	customArgs?: string;
	acpPreset?: string;
	env?: string[];
	model?: string;
	effort?: string;
	cyberAccessProgram?: string;
	contextWindow?: string;
	providerPath?: string;
	codexTransport?: string;
	controlMode?: string;
	sshRemote?: string;
	sshCwd?: string;
	station?: string;
	syncHistoryToRemote?: string;
	autoRunFolder?: string;
	background?: boolean;
	focus?: boolean;
	json?: boolean;
}

const ACP_NEEDS_COMMAND_NOTICE =
	'This agent has no command yet, so it cannot run. Set one with `update-agent --acp-preset <id>` or `--custom-path`.';

const STATION_HEADLESS_MESSAGE =
	'The Federation peer mirror lives in the desktop app; the headless host (`maestro-cli host`) mirrors no peers. Run this while the desktop app is open.';

/**
 * Send a `create_session` message and wait for its reply. The one create path
 * `create-agent` and `duplicate-agent` share; throws when the app is absent.
 */
export async function sendCreateSession(
	payload: Record<string, unknown>
): Promise<{ success: boolean; sessionId?: string; error?: string }> {
	return sendSimpleCommand<{ type: string; success: boolean; sessionId?: string; error?: string }>(
		{ ...payload, type: 'create_session' },
		'create_session_result',
		AGENT_CREATION_CLI_TIMEOUT_MS
	);
}

export async function createAgent(name: string, options: CreateAgentOptions): Promise<void> {
	if (!VALID_TYPES.has(options.type)) {
		return failCommand(
			`Invalid agent type "${options.type}". Must be one of: ${enabledProviderIds(CREATE_AGENT_TYPES, readEncoreFlags).join(', ')}`,
			options.json
		);
	}
	const providerOff = providerDisabledReason(options.type, readEncoreFlags);
	if (providerOff) return failCommand(providerOff, options.json);

	let sessionKind: 'agent' | 'conversation' | undefined;
	if (options.kind !== undefined) {
		const normalizedKind = options.kind.trim().toLowerCase();
		if (normalizedKind !== 'agent' && normalizedKind !== 'conversation') {
			return failCommand(
				`Invalid --kind "${options.kind}". Must be one of: agent, conversation`,
				options.json
			);
		}
		sessionKind = normalizedKind;
	}

	// Over SSH the working directory is a path on the REMOTE, and the New Agent
	// dialog stores it as both the agent's cwd and its workingDirOverride: AI
	// turns spawn in cwd, terminals and git read the override. Storing --cwd and
	// --ssh-cwd separately left every AI turn cd-ing into a local path on the
	// remote. --ssh-cwd names the remote directory; without it, --cwd does.
	const remoteCwd = options.sshRemote ? options.sshCwd?.trim() || undefined : undefined;
	const cwd = remoteCwd ?? resolveAgentCwdArg(options.cwd);

	// Validate --acp-preset. It fills in the path and the arguments, as the preset picker of
	// the New Agent dialog does; a path or arguments given here win.
	let preset: AcpPresetFields | undefined;
	if (options.acpPreset !== undefined) {
		try {
			preset = parseAcpPreset(options.acpPreset);
		} catch (error) {
			return failCommand(errorText(error), options.json);
		}
		const refused = acpPresetRefusal(preset, options.type);
		if (refused) return failCommand(`${refused} Pass --type acp.`, options.json);
	}
	const acpPresetId = isAcpPresetId(preset?.acpPresetId) ? preset.acpPresetId : undefined;
	const customPath = options.customPath ?? preset?.customPath;
	const customArgs = options.customArgs ?? preset?.customArgs;

	// Parse --env KEY=VALUE pairs into a Record
	let customEnvVars: Record<string, string> | undefined;
	if (options.env && options.env.length > 0) {
		try {
			customEnvVars = parseCliEnvVars(options.env);
		} catch (error) {
			return failCommand(errorText(error), options.json);
		}
	}

	// Parse --cyber-access-program (Codex Daybreak). Unset (follow config.toml)
	// is the default, so it only reaches the payload when a program was named.
	let cyberAccessProgram: string | undefined;
	if (options.cyberAccessProgram !== undefined) {
		const parsed = parseCodexCyberAccessInput(options.cyberAccessProgram);
		const msg =
			parsed === undefined
				? `--cyber-access-program expects default, standard, daybreak_blue, or daybreak_red, got "${options.cyberAccessProgram}"`
				: parsed !== null && options.type !== 'codex'
					? '--cyber-access-program only applies to Codex agents (--type codex)'
					: null;
		if (msg) return failCommand(msg, options.json);
		cyberAccessProgram = parsed ?? undefined;
	}

	// Parse context window
	let customContextWindow: number | undefined;
	if (options.contextWindow !== undefined) {
		customContextWindow = parseInt(options.contextWindow, 10);
		if (isNaN(customContextWindow) || customContextWindow < 1) {
			return failCommand('--context-window must be a positive integer', options.json);
		}
	}

	// Validate --codex-transport (Codex only; normalized to 'app-server' | 'exec')
	let codexTransport: CodexTransport | undefined;
	if (options.codexTransport !== undefined) {
		if (options.type !== 'codex') {
			return failCommand(
				`--codex-transport only applies to Codex agents; "${name}" is a ${options.type} agent.`,
				options.json
			);
		}
		const normalized = options.codexTransport.trim().toLowerCase();
		if (!isCodexTransport(normalized)) {
			return failCommand(
				`--codex-transport expects ${CODEX_TRANSPORTS.join(' or ')}, got "${options.codexTransport}"`,
				options.json
			);
		}
		codexTransport = normalized;
	}

	// Validate --control-mode (the New Agent dialog's Drive with; only for a
	// provider with native control). `current` is the default and is not sent.
	let controlMode: HarnessControlMode | undefined;
	if (options.controlMode !== undefined) {
		let msg = controlModeRefusal(options.type, `"${name}"`, options.controlMode);
		if (!msg) {
			try {
				controlMode = parseControlMode(options.controlMode);
			} catch (error) {
				msg = error instanceof Error ? error.message : String(error);
			}
		}
		if (msg) return failCommand(msg, options.json);
	}

	// Parse --sync-history-to-remote (maps to sessionSshRemoteConfig.syncHistory,
	// the field behind the "Sync history to remote" checkbox in the UI).
	let syncHistory: boolean | undefined;
	if (options.syncHistoryToRemote !== undefined) {
		try {
			syncHistory = parseCliBool(options.syncHistoryToRemote, '--sync-history-to-remote');
		} catch (error) {
			return failCommand(errorText(error), options.json);
		}
	}

	// Federated station creation: routes through the desktop PeerMirrorService
	// (`federation_command` `create-agent`), never creating a local SSH agent.
	if (options.station !== undefined) {
		const station = options.station.trim();
		if (!station) {
			return failCommand('--station requires a peer or station ID', options.json);
		}
		if (options.sshRemote || options.sshCwd || syncHistory !== undefined) {
			return failCommand(
				'--station cannot be combined with --ssh-remote, --ssh-cwd, or --sync-history-to-remote',
				options.json
			);
		}
		if (options.cyberAccessProgram || options.codexTransport || options.providerPath) {
			return failCommand(
				'--station does not support --cyber-access-program, --codex-transport, or --provider-path',
				options.json
			);
		}
		if (options.focus) {
			return failCommand(
				'--station does not support --focus (station agents are created in the background)',
				options.json
			);
		}
		const stationCwd = options.cwd.trim();
		if (!stationCwd) {
			return failCommand('--cwd is required', options.json);
		}
		const isStationAbsolutePath =
			path.posix.isAbsolute(stationCwd) ||
			path.win32.isAbsolute(stationCwd) ||
			stationCwd === '~' ||
			stationCwd.startsWith('~/') ||
			stationCwd.startsWith('~\\');
		if (!isStationAbsolutePath) {
			return failCommand(
				'--cwd must be an absolute path on the station (for example /path/to/repo or ~/repo)',
				options.json
			);
		}
		const createInput: AgentCreateInput = {
			name,
			provider: options.type,
			cwd: stationCwd,
			...(options.group ? { groupId: options.group } : {}),
			...(options.model ? { model: options.model } : {}),
			...(options.effort ? { effort: options.effort } : {}),
			...(customContextWindow !== undefined ? { contextWindow: customContextWindow } : {}),
			...(customPath ? { customPath } : {}),
			...(customArgs ? { customArgs } : {}),
			...(acpPresetId ? { acpPresetId } : {}),
			...(customEnvVars ? { env: customEnvVars } : {}),
			...(options.autoRunFolder ? { autoRunFolderPath: options.autoRunFolder.trim() } : {}),
			...(options.nudge ? { nudgeMessage: options.nudge } : {}),
			...(options.newSessionMessage ? { newSessionMessage: options.newSessionMessage } : {}),
			...(sessionKind ? { sessionKind } : {}),
			...(controlMode === 'native' ? { harnessControlMode: controlMode } : {}),
		};
		let result: FederationCommandResult & { type: string };
		try {
			result = await sendSimpleCommand<FederationCommandResult & { type: string }>(
				{
					type: FEDERATION_COMMAND,
					action: 'create-agent',
					peer: station,
					createInput,
				},
				FEDERATION_COMMAND_RESULT,
				// Cover up to 10s station readiness wait + 60s remote create + 2.5s roster hydration.
				AGENT_CREATION_CLI_TIMEOUT_MS + 15_000
			);
		} catch (error) {
			exitIfMaestroNotRunning(error, { json: options.json });
			if (diskFallbackPeer(error) === 'headless-host') {
				return failCommand(STATION_HEADLESS_MESSAGE, options.json);
			}
			return failCommand(errorText(error), options.json);
		}
		if (result.success && result.createdAgent) {
			const agent = result.createdAgent;
			if (options.json) {
				console.log(
					JSON.stringify({
						success: true,
						station,
						agentId: agent.id,
						name: agent.name,
						type: agent.toolType,
						cwd: agent.cwd,
						...(sessionKind ? { sessionKind } : {}),
						agent,
					})
				);
			} else {
				console.log(
					formatSuccess(`Created agent "${agent.name}" (${agent.toolType}) on station "${station}"`)
				);
				console.log(`  ID: ${agent.id}`);
				console.log(`  Station: ${station}`);
				console.log(`  CWD: ${agent.cwd}`);
			}
			return;
		}
		return failCommand(
			result.error || `Failed to create agent on station "${station}"`,
			options.json
		);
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
			return failCommand(errorText(error), options.json);
		}
		sessionSshRemoteConfig = {
			enabled: true,
			remoteId,
			workingDirOverride: cwd,
			syncHistory,
		};
	} else if (syncHistory !== undefined) {
		return failCommand('--sync-history-to-remote requires --ssh-remote', options.json);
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
	if (customPath) payload.customPath = customPath;
	if (customArgs) payload.customArgs = customArgs;
	if (acpPresetId) payload.acpPresetId = acpPresetId;
	if (customEnvVars) payload.customEnvVars = customEnvVars;
	if (options.model) payload.customModel = options.model;
	if (options.effort) payload.customEffort = options.effort;
	if (cyberAccessProgram) payload.cyberAccessProgram = cyberAccessProgram;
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
	if (sessionKind) payload.sessionKind = sessionKind;
	if (controlMode === 'native') payload.harnessControlMode = controlMode;
	if (sessionSshRemoteConfig) payload.sessionSshRemoteConfig = sessionSshRemoteConfig;
	if (options.autoRunFolder) payload.autoRunFolderPath = path.resolve(options.autoRunFolder);

	// Native control over SSH is created, as the New Agent dialog creates it, and
	// said: every turn over SSH would be refused at spawn.
	const notices =
		controlMode === 'native' && sessionSshRemoteConfig ? [NATIVE_OVER_SSH_NOTICE] : [];
	if (options.type === 'acp' && !customPath?.trim()) notices.push(ACP_NEEDS_COMMAND_NOTICE);

	try {
		const result = await sendCreateSession(payload);

		if (result.success) {
			if (options.json) {
				console.log(
					JSON.stringify({
						success: true,
						agentId: result.sessionId,
						name,
						type: options.type,
						...(sessionKind ? { sessionKind } : {}),
						background,
						...(controlMode !== undefined ? { controlMode } : {}),
						...(notices.length > 0 ? { notices } : {}),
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
				if (controlMode !== undefined) console.log(`  Control mode: ${controlMode}`);
				for (const notice of notices) console.log(`  ${notice}`);
			}
		} else {
			return failCommand(result.error || 'Failed to create agent', options.json);
		}
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failCommand(errorText(error), options.json);
	}
}
