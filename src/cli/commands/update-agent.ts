import type { TranslationReport } from '../../shared/maestro-lib/translation/types';
// Update agent command - mutate fields on an existing agent in the Maestro
// desktop app (group assignment, working directory, and SSH execution config).
//
// `--group <id>` reuses the existing `move_session_to_group` WS message; pass
// `--group none` (or `--group ""`) to ungroup. `--cwd <path>` resolves to an
// absolute path and routes through the `update_session_cwd` WS message.
//
// `--ssh-remote`, `--ssh-cwd`, and `--sync-history-to-remote` build a partial
// patch sent via the `update_session_ssh` WS message, which merges the patch
// onto the agent's existing `sessionSshRemoteConfig` and flushes it to disk.
// Use `--ssh-remote none` to revert the agent to local execution. All of these
// (like `--cwd`) are refused by the renderer while the agent process is alive.
//
// A `peer:agent` target (Federation) edits the agent on the peer's host instead,
// through the shared `runPeerAgentAction()` (`update-agent`, one `agents.update`
// call) the desktop's peer mirror also uses. The settings flags map onto the
// host's `AgentPatch`; the flags that name this machine's state (`--group`, the
// SSH flags, `--maestro-p-path`) or a local conversion are refused before the
// peer is dialed.

import { withMaestroClient } from '../services/maestro-client';
import {
	resolveAgentId,
	resolveGroupId,
	getSessionById,
	resolveSshRemoteId,
} from '../services/storage';
import { formatError, formatSuccess } from '../output/formatter';
import { toClaudeTokenModeSource, type ClaudeTokenMode } from '../../shared/claudeTokenMode';
import { AGENT_IDS } from '../../shared/agentIds';
import { enabledProviderIds, providerDisabledReason } from '../../shared/providerEncoreGate';
import { readEncoreFlags } from '../utils/encore-gate';
import { CODEX_TRANSPORTS, isCodexTransport } from '../../shared/codexTransport';
import { parseCliBool, parseCliEnvVars, resolveAgentCwdArg, resolveCliPath } from '../utils/parse';
import { acpPresetRefusal, parseAcpPreset } from '../utils/acpPreset';
import { NATIVE_OVER_SSH_NOTICE, controlModeRefusal, parseControlMode } from '../utils/controlMode';
import { resolveHarnessControlMode } from '../../shared/maestro-lib/providers/native-control';
import { sshRecordOf } from '../../shared/maestro-lib/agents/rules';
import {
	errorFrameMessage,
	exitIfMaestroNotRunning,
	failCommand,
} from '../services/session-command';
import { errorText } from '../../shared/serializeError';
import {
	PeerResolveError,
	hostCallError,
	peerAgentRef,
	peerErrorCode,
	routeAgentTarget,
	withPeerAgent,
	type PeerTarget,
} from '../services/peer-resolver';
import {
	runPeerAgentAction,
	type PeerAgentActionResult,
} from '../../shared/maestro-lib/client/peer-actions';
import type { AgentPatch, AgentPatchField } from '../../shared/maestro-lib/client/types';
import { isAbsolutePath } from '../../shared/formatters';
import { ExitCode, exitWith } from '../exit-codes';
import { codexCyberAccessLabel, parseCodexCyberAccessInput } from '../../shared/codexCyberAccess';

// Provider types a user can switch an agent to. Mirrors create-agent's set
// (the internal `terminal` type is not user-selectable).
const VALID_PROVIDER_TYPES: Set<string> = new Set(AGENT_IDS.filter((id) => id !== 'terminal'));

interface UpdateAgentOptions {
	group?: string;
	cwd?: string;
	sshRemote?: string;
	sshCwd?: string;
	syncHistoryToRemote?: string;
	provider?: string;
	convert?: boolean;
	force?: boolean;
	dryRun?: boolean;
	acceptTranslationLimitations?: boolean;
	migration?: 'plan' | 'apply' | 'status' | 'recover' | 'rollback';
	migrationPlan?: string;
	translationResource?: string[];
	// Editable per-session config (the Edit Agent modal fields, plus the Left Bar
	// bookmark). Empty-string values clear the field; see buildConfigPatch.
	nudge?: string;
	newSessionMessage?: string;
	customPath?: string;
	customArgs?: string;
	acpPreset?: string;
	env?: string[];
	clearEnv?: boolean;
	model?: string;
	effort?: string;
	cyberAccessProgram?: string;
	contextWindow?: string;
	tokenSource?: string;
	maestroPPath?: string;
	codexTransport?: string;
	controlMode?: string;
	bookmark?: string;
	browserTunnel?: string;
	kind?: string;
	archive?: boolean;
	unarchive?: boolean;
	json?: boolean;
}

// Build the per-session config patch from the editable flags. Only keys the
// caller touched are included. A `null` value clears the field on the renderer
// side; for string fields an empty value (e.g. `--nudge ""`) maps to null.
// `--bookmark` rides along here because it goes through the same allowlisted
// `update_session_config` message, even though it is UI state rather than a
// spawn-time setting.
function buildConfigPatch(options: UpdateAgentOptions): Record<string, unknown> | undefined {
	const patch: Record<string, unknown> = {};
	const strField = (value: string | undefined, key: string) => {
		if (value === undefined) return;
		patch[key] = value.trim() === '' ? null : value;
	};

	strField(options.nudge, 'nudgeMessage');
	strField(options.newSessionMessage, 'newSessionMessage');
	// First, so that a path or arguments given here win over the preset's. The arguments of the
	// command before it go even when the preset has none.
	if (options.acpPreset !== undefined) {
		const preset = parseAcpPreset(options.acpPreset);
		patch.acpPresetId = preset.acpPresetId;
		strField(preset.customPath, 'customPath');
		strField(preset.customArgs, 'customArgs');
	}
	strField(options.customPath, 'customPath');
	strField(options.customArgs, 'customArgs');
	strField(options.model, 'customModel');
	strField(options.effort, 'customEffort');
	strField(options.maestroPPath, 'maestroPPath');

	if (options.bookmark !== undefined) {
		patch.bookmarked = parseCliBool(options.bookmark, '--bookmark');
	}

	if (options.browserTunnel !== undefined) {
		// On is the default and is stored as unset.
		patch.remoteBrowserTunnel = parseCliBool(options.browserTunnel, '--browser-tunnel')
			? null
			: false;
	}

	if (options.kind !== undefined) {
		const kind = options.kind.trim().toLowerCase();
		if (kind !== 'agent' && kind !== 'conversation') {
			throw new Error(`--kind expects agent or conversation, got "${options.kind}"`);
		}
		patch.sessionKind = kind === 'conversation' ? 'conversation' : null;
	}

	if (options.archive && options.unarchive) {
		throw new Error('Cannot pass both --archive and --unarchive');
	}
	if (options.archive) {
		patch.archived = true;
	} else if (options.unarchive) {
		patch.archived = false;
	}

	if (options.clearEnv) {
		patch.customEnvVars = {};
	} else if (options.env && options.env.length > 0) {
		patch.customEnvVars = parseCliEnvVars(options.env);
	}

	if (options.contextWindow !== undefined) {
		const raw = options.contextWindow.trim().toLowerCase();
		if (raw === '' || raw === 'none' || raw === '0') {
			patch.customContextWindow = null;
			// Clearing the value clears its provenance with it.
			patch.contextWindowSource = null;
		} else {
			const n = Number(raw);
			if (!Number.isFinite(n) || n < 0) {
				throw new Error(
					`--context-window expects a positive number, got "${options.contextWindow}"`
				);
			}
			patch.customContextWindow = Math.floor(n);
			// Typing `--context-window` is unambiguously a deliberate choice, so it
			// outranks a provider-reported window (finding AD1). No seed to compare
			// against here, unlike the edit modal.
			patch.contextWindowSource = 'user-edited';
		}
	}

	if (options.cyberAccessProgram !== undefined) {
		const program = parseCodexCyberAccessInput(options.cyberAccessProgram);
		if (program === undefined) {
			throw new Error(
				`--cyber-access-program expects default, standard, daybreak_blue, or daybreak_red, got "${options.cyberAccessProgram}"`
			);
		}
		// `null` clears the field: Codex follows the agent's config.toml.
		patch.cyberAccessProgram = program;
	}

	if (options.tokenSource !== undefined) {
		const mode = options.tokenSource.trim().toLowerCase();
		if (mode !== 'api' && mode !== 'tui' && mode !== 'dynamic') {
			throw new Error(`--token-source expects api, tui, or dynamic, got "${options.tokenSource}"`);
		}
		// Map the friendly tri-state to the stored (enableMaestroP, maestroPMode)
		// pair so every spawn surface reads it consistently. tui -> interactive.
		const canonical: ClaudeTokenMode = mode === 'tui' ? 'interactive' : mode;
		const encoded = toClaudeTokenModeSource(canonical);
		patch.enableMaestroP = encoded.enableMaestroP;
		patch.maestroPMode = encoded.maestroPMode;
	}

	if (options.codexTransport !== undefined) {
		const transport = options.codexTransport.trim().toLowerCase();
		if (!isCodexTransport(transport)) {
			throw new Error(
				`--codex-transport expects ${CODEX_TRANSPORTS.join(' or ')}, got "${options.codexTransport}"`
			);
		}
		// Stored as given: an unset field now means the default (app-server).
		patch.codexTransport = transport;
	}

	// Sent as given; the app and a host both store `current` as an unset field,
	// as Edit Agent does.
	if (options.controlMode !== undefined) {
		patch.harnessControlMode = parseControlMode(options.controlMode);
	}

	return Object.keys(patch).length > 0 ? patch : undefined;
}

/**
 * The flags a host agent cannot take, with why, in the order they are reported. Groups belong
 * to each machine's own Left Bar, an agent on a host runs there (so it has no SSH remote of its
 * own), the maestro-p path is a path on this machine, and converting memory and history is a
 * local operation the host does not offer over Federation.
 */
function peerRefusals(options: UpdateAgentOptions): string[] {
	const refused: string[] = [];
	if (options.group !== undefined) refused.push('--group (groups belong to each machine)');
	if (options.sshRemote !== undefined) refused.push('--ssh-remote (the agent runs on its host)');
	if (options.sshCwd !== undefined) refused.push('--ssh-cwd (the agent runs on its host)');
	if (options.syncHistoryToRemote !== undefined) {
		refused.push('--sync-history-to-remote (the agent runs on its host)');
	}
	if (options.maestroPPath !== undefined) {
		refused.push('--maestro-p-path (a path on this machine)');
	}
	if (options.kind !== undefined) {
		refused.push('--kind (Studio Left Bar presentation belongs to each machine)');
	}
	if (options.browserTunnel !== undefined) {
		refused.push('--browser-tunnel (it decides how browser tabs load on this machine)');
	}
	if (options.archive || options.unarchive) {
		refused.push('--archive / --unarchive (Studio thread archiving belongs to each machine)');
	}
	const conversion: Array<[boolean, string]> = [
		[options.convert === true, '--convert'],
		[options.force === true, '--force'],
		[options.dryRun === true, '--dry-run'],
		[options.acceptTranslationLimitations === true, '--accept-translation-limitations'],
		[options.migration !== undefined, '--migration'],
		[options.migrationPlan !== undefined, '--migration-plan'],
		[(options.translationResource?.length ?? 0) > 0, '--translation-resource'],
	];
	for (const [present, flag] of conversion) {
		if (present) {
			refused.push(
				`${flag} (conversion is not offered for a peer agent; switch with --provider alone)`
			);
		}
	}
	return refused;
}

/** The host's `AgentPatch` field for each key `buildConfigPatch()` writes. */
const CONFIG_TO_AGENT_PATCH: Record<string, AgentPatchField> = {
	nudgeMessage: 'nudgeMessage',
	newSessionMessage: 'newSessionMessage',
	customPath: 'customPath',
	customArgs: 'customArgs',
	customModel: 'model',
	customEffort: 'effort',
	customEnvVars: 'env',
	customContextWindow: 'contextWindow',
	enableMaestroP: 'enableMaestroP',
	maestroPMode: 'maestroPMode',
	codexTransport: 'codexTransport',
	harnessControlMode: 'harnessControlMode',
	acpPresetId: 'acpPresetId',
	bookmarked: 'bookmarked',
	cyberAccessProgram: 'cyberAccessProgram',
};

/**
 * The local config patch as the host's `AgentPatch`. `contextWindowSource` is left out: the host
 * marks a window it is given as user-edited, and clears the mark with the window.
 */
function toAgentPatch(
	config: Record<string, unknown> | undefined,
	cwd: string | undefined,
	provider: string | undefined
): AgentPatch {
	const patch: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(config ?? {})) {
		const field = CONFIG_TO_AGENT_PATCH[key];
		if (field) patch[field] = value;
	}
	if (cwd !== undefined) patch.cwd = cwd;
	if (provider !== undefined) patch.provider = provider;
	return patch as AgentPatch;
}

/**
 * `update-agent peer:agent`: change the agent's settings on the peer's host. Everything that can
 * be checked here is checked before the peer is dialed; the provider-specific flags are checked
 * against the host's record of the agent.
 */
async function updatePeerAgent(target: PeerTarget, options: UpdateAgentOptions): Promise<void> {
	const ref = `${target.peer}:${target.agent}`;
	const refused = peerRefusals(options);
	if (refused.length > 0) {
		return failCommand(
			`Cannot use ${refused.join(', ')} with the peer agent ${ref}.`,
			options.json
		);
	}

	let configPatch: Record<string, unknown> | undefined;
	try {
		configPatch = buildConfigPatch(options);
	} catch (error) {
		return failCommand(errorText(error), options.json);
	}

	let cwd: string | undefined;
	if (options.cwd !== undefined) {
		cwd = options.cwd.trim();
		// The path is on the host, so nothing on this machine can resolve a relative one or `~`.
		if (!isAbsolutePath(cwd)) {
			return failCommand(
				`--cwd for the peer agent ${ref} is a directory on the host: pass an absolute path, not "${options.cwd}".`,
				options.json
			);
		}
	}

	let provider: string | undefined;
	if (options.provider !== undefined) {
		const requested = options.provider.trim().toLowerCase();
		if (!VALID_PROVIDER_TYPES.has(requested))
			return failCommand(
				`Invalid provider "${options.provider}". Must be one of: ${enabledProviderIds([...VALID_PROVIDER_TYPES], readEncoreFlags).join(', ')}`,
				options.json
			);
		const providerOff = providerDisabledReason(requested, readEncoreFlags);
		if (providerOff) return failCommand(providerOff, options.json);
		provider = requested;
	}

	if (configPatch === undefined && cwd === undefined && provider === undefined) {
		return failCommand(
			'Specify at least one field to update (e.g. --cwd, --nudge, --model, --effort, --token-source, --codex-transport, --control-mode, --browser-tunnel, --bookmark, --provider, --env). Run "maestro-cli update-agent --help" for the full list.',
			options.json
		);
	}
	if (provider !== undefined && (configPatch !== undefined || cwd !== undefined)) {
		return failCommand(
			'A provider switch must be a separate operation from settings or directory edits.',
			options.json
		);
	}

	const patch = toAgentPatch(configPatch, cwd, provider);
	let done: { peer: string; agentId: string; applied: AgentPatchField[]; notices: string[] };
	try {
		done = await withPeerAgent(target, async ({ agent, client, peer }) => {
			const wrongProvider = (flag: string, label: string) =>
				new PeerResolveError(
					'host-failed',
					`${flag} only applies to ${label} agents; ${peerAgentRef(peer, agent.id)} is a ${agent.toolType} agent.`,
					ExitCode.GeneralError,
					peer
				);
			if (options.tokenSource !== undefined && agent.toolType !== 'claude-code') {
				throw wrongProvider('--token-source', 'Claude Code');
			}
			if (options.codexTransport !== undefined && agent.toolType !== 'codex') {
				throw wrongProvider('--codex-transport', 'Codex');
			}
			const controlModeRefused =
				options.controlMode !== undefined
					? controlModeRefusal(agent.toolType, peerAgentRef(peer, agent.id), options.controlMode)
					: undefined;
			if (controlModeRefused) {
				throw new PeerResolveError('host-failed', controlModeRefused, ExitCode.GeneralError, peer);
			}
			const presetRefused = acpPresetRefusal(configPatch ?? {}, agent.toolType);
			if (presetRefused) {
				throw new PeerResolveError('host-failed', presetRefused, ExitCode.GeneralError, peer);
			}
			const ran = await runPeerAgentAction(client, agent, { kind: 'update-agent', patch });
			if (!ran.ok) throw hostCallError(peer, ran.error);
			const result = ran.value as Extract<PeerAgentActionResult, { kind: 'update-agent' }>;
			// The host saves native over SSH without a notice, so it is worked out here from the
			// host's record of the agent. SSH cannot change on this path (refused above).
			const notices = result.notices ?? [];
			const nativeOverSsh =
				configPatch?.harnessControlMode === 'native' &&
				sshRecordOf(agent.sessionSshRemoteConfig)?.enabled === true &&
				!notices.includes(NATIVE_OVER_SSH_NOTICE);
			return {
				peer,
				agentId: agent.id,
				applied: result.applied,
				notices: nativeOverSsh ? [...notices, NATIVE_OVER_SSH_NOTICE] : notices,
			};
		});
	} catch (error) {
		const message = errorText(error);
		const peerError = error instanceof PeerResolveError ? error : undefined;
		if (options.json) {
			console.log(
				JSON.stringify({
					success: false,
					error: message,
					...(peerError ? { code: peerErrorCode(peerError.code), peer: peerError.peer } : {}),
				})
			);
		} else {
			console.error(formatError(message));
		}
		return exitWith(peerError?.exitCode ?? ExitCode.GeneralError);
	}

	const { contextWindowSource: _derived, ...config } = configPatch ?? {};
	const hasConfig = Object.keys(config).length > 0;
	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				agentId: done.agentId,
				peer: done.peer,
				...(cwd !== undefined ? { cwd } : {}),
				...(provider !== undefined ? { provider } : {}),
				...(hasConfig ? { config } : {}),
				applied: done.applied,
				notices: done.notices,
			})
		);
		return;
	}
	console.log(formatSuccess(`Updated agent ${peerAgentRef(done.peer, done.agentId)}`));
	if (provider !== undefined) console.log(`  Provider: ${provider}`);
	if (cwd !== undefined) console.log(`  CWD: ${cwd}`);
	if (hasConfig) printConfigLines(config);
	for (const notice of done.notices) console.log(`  ${notice}`);
}

/** The editable config keys, one line each, with friendly labels; `null` means "cleared". */
function printConfigLines(config: Record<string, unknown>): void {
	const labels: Record<string, string> = {
		nudgeMessage: 'Nudge message',
		newSessionMessage: 'New session message',
		customPath: 'Binary path',
		customArgs: 'Custom args',
		customEnvVars: 'Env vars',
		customModel: 'Model',
		remoteBrowserTunnel: 'Browser tunnel',
		customEffort: 'Effort',
		cyberAccessProgram: 'Cyber access program',
		customContextWindow: 'Context window',
		enableMaestroP: 'Claude token source',
		maestroPMode: 'Token mode',
		maestroPPath: 'maestro-p path',
		codexTransport: 'Codex transport',
		archived: 'Archived',
		harnessControlMode: 'Control mode',
		acpPresetId: 'ACP preset',
	};
	for (const [key, value] of Object.entries(config)) {
		// Derived marker, not something the caller typed - it is implied by
		// `--context-window` and printing it just adds noise (finding AD1).
		if (key === 'contextWindowSource') continue;
		const label = labels[key] ?? key;
		if (key === 'remoteBrowserTunnel') {
			console.log(`  ${label}: ${value === false ? 'off' : 'on (default)'}`);
			// A cleared transport is not "unset", it is the default transport.
		} else if (key === 'codexTransport') {
			console.log(`  ${label}: ${value ?? 'exec'}`);
		} else if (key === 'cyberAccessProgram') {
			// A cleared program is not "unset", it is the Codex default.
			console.log(`  ${label}: ${codexCyberAccessLabel(value as string | null)}`);
		} else if (value === null) {
			console.log(`  ${label}: (cleared)`);
		} else if (key === 'customEnvVars' && value && typeof value === 'object') {
			const pairs = Object.keys(value as Record<string, string>);
			console.log(`  ${label}: ${pairs.length === 0 ? '(cleared)' : pairs.join(', ')}`);
		} else {
			console.log(`  ${label}: ${value}`);
		}
	}
}

export async function updateAgent(agentId: string, options: UpdateAgentOptions): Promise<void> {
	// A `peer:agent` target is an agent on a Federation peer's host (a local agent whose name has
	// a colon stays local).
	const route = routeAgentTarget(agentId);
	if (route.kind === 'peer') return updatePeerAgent(route.target, options);

	const sshFlagsPresent =
		options.sshRemote !== undefined ||
		options.sshCwd !== undefined ||
		options.syncHistoryToRemote !== undefined;

	// Build the editable config patch up front so a malformed flag fails before
	// we touch the running app.
	let configPatch: Record<string, unknown> | undefined;
	try {
		configPatch = buildConfigPatch(options);
	} catch (error) {
		return failCommand(errorText(error), options.json);
	}

	if (
		options.group === undefined &&
		options.cwd === undefined &&
		!sshFlagsPresent &&
		configPatch === undefined &&
		options.provider === undefined &&
		options.migration === undefined
	) {
		return failCommand(
			'Specify at least one field to update (e.g. --group, --cwd, --ssh-remote, --nudge, --model, --cyber-access-program, --token-source, --codex-transport, --control-mode, --browser-tunnel, --bookmark, --provider, --env). Run "maestro-cli update-agent --help" for the full list.',
			options.json
		);
	}

	let sessionId: string;
	try {
		sessionId = resolveAgentId(agentId);
	} catch (error) {
		return failCommand(errorText(error), options.json);
	}

	// Read the resolved agent so provider- and token-source-specific rules can
	// see its current toolType.
	const session = getSessionById(sessionId);
	const currentToolType = session?.toolType;

	// Guard: --token-source only carries meaning for Claude Code. Writing the
	// maestro-p fields on another provider would be inert and misleading, so
	// reject loudly rather than silently no-op.
	if (
		options.tokenSource !== undefined &&
		currentToolType !== undefined &&
		currentToolType !== 'claude-code'
	) {
		return failCommand(
			`--token-source only applies to Claude Code agents; "${sessionId}" is a ${currentToolType} agent.`,
			options.json
		);
	}

	// Guard: --codex-transport only carries meaning for Codex, for the same reason.
	if (
		options.codexTransport !== undefined &&
		currentToolType !== undefined &&
		currentToolType !== 'codex'
	) {
		return failCommand(
			`--codex-transport only applies to Codex agents; "${sessionId}" is a ${currentToolType} agent.`,
			options.json
		);
	}

	// Guard: --control-mode only for a provider with native control, the ones
	// Edit Agent shows Drive with for.
	if (options.controlMode !== undefined && currentToolType !== undefined) {
		const refused = controlModeRefusal(currentToolType, `"${sessionId}"`, options.controlMode);
		if (refused) return failCommand(refused, options.json);
	}
	if (configPatch && currentToolType !== undefined) {
		const refused = acpPresetRefusal(configPatch, currentToolType);
		if (refused) return failCommand(refused, options.json);
	}
	// Guard: Daybreak is a Codex flag. Clearing it (default) is harmless anywhere.
	if (
		options.cyberAccessProgram !== undefined &&
		configPatch?.cyberAccessProgram !== null &&
		currentToolType !== undefined &&
		currentToolType !== 'codex'
	) {
		return failCommand(
			`--cyber-access-program only applies to Codex agents; "${sessionId}" is a ${currentToolType} agent.`,
			options.json
		);
	}

	let providerType: string | undefined;
	if (options.provider !== undefined) {
		const requested = options.provider.trim().toLowerCase();
		if (!VALID_PROVIDER_TYPES.has(requested))
			return failCommand(
				`Invalid provider "${options.provider}". Must be one of: ${enabledProviderIds([...VALID_PROVIDER_TYPES], readEncoreFlags).join(', ')}`,
				options.json
			);
		const providerOff = providerDisabledReason(requested, readEncoreFlags);
		if (providerOff) return failCommand(providerOff, options.json);
		providerType = requested;
	}
	if (
		(providerType !== undefined || options.migration !== undefined) &&
		(configPatch || options.group !== undefined || options.cwd !== undefined || sshFlagsPresent)
	) {
		failCommand(
			'Provider migration must be a separate operation from settings, directory, group or SSH edits.',
			options.json
		);
	}
	if (options.dryRun && providerType === undefined)
		return failCommand('--dry-run requires --provider.', options.json);
	// Converting memory and session history is opt-in, as in Edit Agent. Every
	// translation option only means something for a conversion, so it implies one.
	const converting =
		options.convert === true ||
		options.dryRun === true ||
		options.acceptTranslationLimitations === true ||
		options.force === true ||
		options.migration !== undefined ||
		options.migrationPlan !== undefined ||
		(options.translationResource?.length ?? 0) > 0;
	if (
		options.migration &&
		!['plan', 'apply', 'status', 'recover', 'rollback'].includes(options.migration)
	)
		return failCommand('Invalid migration action.', options.json);
	if (options.migrationPlan !== undefined && !options.migrationPlan.trim())
		return failCommand('--migration-plan must be a nonempty reviewed operation ID.', options.json);
	if (options.migrationPlan && providerType === undefined && options.migration === undefined)
		return failCommand('--migration-plan requires --provider or --migration.', options.json);

	// Build the SSH patch from the SSH-related flags. Only keys the caller
	// touched are included so the renderer merges rather than clobbers.
	let sshPatch: Record<string, unknown> | undefined;
	if (sshFlagsPresent) {
		sshPatch = {};
		if (options.sshRemote !== undefined) {
			const raw = options.sshRemote.trim();
			if (raw === '' || raw.toLowerCase() === 'none' || raw.toLowerCase() === 'null') {
				// Revert to local execution; preserve other fields via the merge.
				sshPatch.enabled = false;
				sshPatch.remoteId = null;
			} else {
				// A name or an ID prefix resolves to the real ID; the raw argument
				// stored as the ID left every later spawn refused.
				try {
					sshPatch.remoteId = resolveSshRemoteId(raw);
				} catch (error) {
					return failCommand(errorText(error), options.json);
				}
				sshPatch.enabled = true;
			}
		}
		if (options.sshCwd !== undefined) {
			sshPatch.workingDirOverride = options.sshCwd;
		}
		if (options.syncHistoryToRemote !== undefined) {
			try {
				sshPatch.syncHistory = parseCliBool(
					options.syncHistoryToRemote,
					'--sync-history-to-remote'
				);
			} catch (error) {
				return failCommand(errorText(error), options.json);
			}
		}
	}

	let resolvedGroupId: string | null | undefined;
	if (options.group !== undefined) {
		const raw = options.group.trim();
		if (raw === '' || raw.toLowerCase() === 'none' || raw.toLowerCase() === 'null') {
			resolvedGroupId = null;
		} else {
			try {
				resolvedGroupId = resolveGroupId(raw);
			} catch (error) {
				return failCommand(errorText(error), options.json);
			}
		}
	}

	const resolvedCwd = options.cwd !== undefined ? resolveAgentCwdArg(options.cwd) : undefined;

	// Native control over SSH is saved, as Edit Agent saves it, and said: every
	// turn over SSH would be refused at spawn. Both sides are read as they will
	// be after this update, so turning SSH on for an agent already saved as
	// native warns too. An update that changes neither stays quiet.
	const runsOverSsh =
		sshPatch !== undefined && 'enabled' in sshPatch
			? sshPatch.enabled === true
			: session?.sessionSshRemoteConfig?.enabled === true;
	const modeAfter = configPatch?.harnessControlMode ?? session?.harnessControlMode;
	const nativeAfter =
		currentToolType === undefined
			? modeAfter === 'native'
			: resolveHarnessControlMode({ toolType: currentToolType, harnessControlMode: modeAfter }) ===
				'native';
	const changesModeOrSsh = configPatch?.harnessControlMode !== undefined || sshPatch !== undefined;
	const notices = changesModeOrSsh && nativeAfter && runsOverSsh ? [NATIVE_OVER_SSH_NOTICE] : [];

	const applied: {
		group?: string | null;
		cwd?: string;
		ssh?: Record<string, unknown>;
		config?: Record<string, unknown>;
		provider?: string;
	} = {};

	try {
		await withMaestroClient(async (client) => {
			if (resolvedGroupId !== undefined) {
				const result = await client.sendCommand<{
					type: string;
					success: boolean;
					error?: string;
				}>(
					{
						type: 'move_session_to_group',
						sessionId,
						groupId: resolvedGroupId,
					},
					'move_session_to_group_result'
				);
				if (!result.success) {
					throw new Error(result.error || 'Failed to move agent to group');
				}
				applied.group = resolvedGroupId;
			}

			if (resolvedCwd !== undefined) {
				const result = await client.sendCommand<{
					type: string;
					success: boolean;
					error?: string;
				}>(
					{
						type: 'update_session_cwd',
						sessionId,
						newCwd: resolvedCwd,
					},
					'update_session_cwd_result'
				);
				if (!result.success) {
					throw new Error(result.error || 'Failed to update agent cwd');
				}
				applied.cwd = resolvedCwd;
			}

			if (sshPatch !== undefined) {
				const result = await client.sendCommand<{
					type: string;
					success: boolean;
					error?: string;
				}>(
					{
						type: 'update_session_ssh',
						sessionId,
						sshPatch,
					},
					'update_session_ssh_result'
				);
				if (!result.success) {
					throw new Error(result.error || 'Failed to update agent SSH config');
				}
				applied.ssh = sshPatch;
			}

			if (configPatch !== undefined) {
				const result = await client.sendCommand<{
					type: string;
					success: boolean;
					error?: string;
				}>(
					{
						type: 'update_session_config',
						sessionId,
						configPatch,
					},
					'update_session_config_result'
				);
				if (!result.success) {
					throw new Error(result.error || 'Failed to update agent config');
				}
				applied.config = configPatch;
			}

			if (providerType !== undefined && !converting) {
				const result = await client.sendCommand<{
					success: boolean;
					error?: string;
					notices?: string[];
				}>(
					{
						type: 'provider_translation',
						sessionId,
						configPatch: { toolType: providerType, migrationAction: 'switch' },
					},
					'provider_translation_result'
				);
				const bridgeError = errorFrameMessage(result);
				if (bridgeError)
					throw new Error(
						`${bridgeError}. Switching without conversion requires a matching desktop build.`
					);
				if (!result.success) throw new Error(result.error || 'Failed to switch provider');
				if (options.json)
					console.log(
						JSON.stringify({
							success: true,
							agentId: sessionId,
							provider: providerType,
							converted: false,
							notices: result.notices ?? [],
						})
					);
				else {
					console.log(formatSuccess(`Switched agent ${sessionId} to ${providerType}`));
					console.log(
						'  Memory and session history were not converted (pass --convert to opt in).'
					);
					for (const notice of result.notices ?? []) console.log(`  ${notice}`);
				}
				return;
			}

			if (providerType !== undefined || options.migration !== undefined) {
				const action = options.dryRun ? 'plan' : (options.migration ?? 'apply');
				const report = await client.sendCommand<TranslationReport>(
					{
						type: 'provider_translation',
						sessionId,
						configPatch: {
							...(providerType && { toolType: providerType }),
							migrationAction: action,
							acceptTranslationLimitations:
								options.acceptTranslationLimitations || options.force || false,
							...(options.migrationPlan && { migrationPlanId: options.migrationPlan.trim() }),
							...(options.translationResource && {
								selectedUserResources: options.translationResource.map(resolveCliPath),
							}),
						},
					},
					'provider_translation_result',
					120000
				);
				const bridgeError = errorFrameMessage(report);
				if (bridgeError)
					throw new Error(
						`${bridgeError}. Provider translation requires a matching desktop build; no legacy provider switch was attempted.`
					);
				if (options.json) console.log(JSON.stringify({ ...report, agentId: sessionId }));
				else {
					if (report.plan) {
						console.log(
							`Provider migration: ${report.plan.source.provider} -> ${report.plan.destination.provider}; ${report.result?.state ?? report.plan.status}; ${report.plan.verification}`
						);
						// A deferred plan never reads a transcript mid-turn: its counts are not known yet, not zero.
						const unread = report.plan.status === 'deferred';
						console.log(
							`  ${report.plan.tabs.length} conversations; ${unread ? 'records read once the source turn finishes' : `${report.plan.counts.records} records`}; ${report.plan.counts.artifacts} artifacts`
						);
						for (const limitation of report.plan.limitations)
							console.log(`  [${limitation.severity}] ${limitation.code}: ${limitation.message}`);
					}
					if (report.error) console.error(formatError(report.error));
				}
				if (!report.success) process.exit(1);
				return;
			}
		});
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failCommand(errorText(error), options.json);
	}

	if (providerType !== undefined || options.migration !== undefined) return;

	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				agentId: sessionId,
				...applied,
				...(notices.length > 0 ? { notices } : {}),
			})
		);
		return;
	}

	console.log(formatSuccess(`Updated agent ${sessionId}`));
	if (applied.provider !== undefined) {
		console.log(`  Provider: ${applied.provider}`);
	}
	if (applied.group !== undefined) {
		console.log(`  Group: ${applied.group ?? '(ungrouped)'}`);
	}
	if (applied.cwd !== undefined) {
		console.log(`  CWD: ${applied.cwd}`);
	}
	if (applied.ssh !== undefined) {
		if ('enabled' in applied.ssh) {
			console.log(
				`  SSH: ${applied.ssh.enabled ? `enabled (remote ${applied.ssh.remoteId})` : 'disabled (local)'}`
			);
		}
		if ('workingDirOverride' in applied.ssh) {
			console.log(`  SSH cwd: ${applied.ssh.workingDirOverride}`);
		}
		if ('syncHistory' in applied.ssh) {
			console.log(`  Sync history to remote: ${applied.ssh.syncHistory}`);
		}
	}
	if (applied.config !== undefined) printConfigLines(applied.config);
	for (const notice of notices) console.log(`  ${notice}`);
}
