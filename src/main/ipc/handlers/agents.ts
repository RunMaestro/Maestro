import { ipcMain } from 'electron';
import { spawn } from 'child_process';
import Store from 'electron-store';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AgentConfigsData, SessionsData } from '../../stores/types';
import {
	AgentDetector,
	AGENT_DEFINITIONS,
	getAgentCapabilities,
	parseOpenCodeConfig,
	getOpenCodeConfigPaths,
	getOpenCodeCommandDirs,
	withOpenCodeJsoncVariants,
	getCodexSkillDirs,
	getCodexPromptDirs,
	parseCodexMarkdownDoc,
} from '../../agents';
import { capabilitySnapshots } from '../../agents/capability-snapshot';
import { resolveLiveAgentAccountDir } from '../../agents/provider-account-dirs';
import { readCodexAccountAccess } from '../../agents/codex-model-access';
import type { CodexAccountAccess } from '../../../shared/codexCyberAccess';
import type { AgentCapabilitiesSnapshotMap } from '../../../shared/agentCapabilities';
import { probeRemoteMaestroP, ensureRemoteMaestroPProbed } from '../../agents/probeRemoteMaestroP';
import { probeClaudeSlashCommands } from '../../agents/claude-slash-command-probe';
import { logger } from '../../utils/logger';
import { getWhichCommand } from '../../../shared/platformDetection';
import { getAgentInstallCommand } from '../../../shared/agentInstall';
import { getExpandedEnv } from '../../agents/path-prober';
import {
	withIpcErrorLogging,
	requireDependency,
	CreateHandlerOptions,
} from '../../utils/ipcHandler';
import {
	buildSshCommand,
	execSshCommand,
	RemoteCommandOptions,
} from '../../utils/ssh-command-builder';
import { stripAnsi } from '../../utils/stripAnsi';
import { describeSshUnreachable, isSshConnectionFailure } from '../../../shared/sshConnection';
import { shellEscapeRemotePath } from '../../utils/shell-escape';
import { discoverAgentModels, SSH_MODEL_TIMEOUT_MS } from '../../agents/model-discovery';
import { SshRemoteConfig } from '../../../shared/types';
import type { AgentCapabilities } from '../../../shared/types';
import { MaestroSettings } from './persistence';
import { getSshRemoteById as getSshRemoteByIdFromStore } from '../../stores';
import { captureException } from '../../utils/sentry';
import {
	forgetSnapshots as forgetClaudeUsageSnapshots,
	getAllSnapshots as getAllClaudeUsageSnapshots,
	getRetainedSnapshots as getRetainedClaudeUsageSnapshots,
	getStoredExplicitConfigDir,
	resolveConfigDirKey,
} from '../../stores/claudeUsageStore';
import { getLimitResetAt } from '../../agents/limitResetEstimator';
import {
	forgetCodexUsageSnapshots,
	getAllCodexUsageSnapshots,
	getRetainedCodexUsageSnapshots,
	resolveCodexHomeKey,
} from '../../stores/codexUsageStore';
import {
	carryProviderSession,
	hasDefaultClaudeLogin,
	readProviderAccountIdentities,
} from '../../agents/provider-account-switch';
import { getAccountKeyHelpers } from '../../../shared/providerProfiles';
import type {
	CarryProviderSessionRequest,
	CarryProviderSessionResult,
	ProviderAccountIdentity,
} from '../../../shared/providerAccountSwitch';
import {
	dropSnapshotsForMissingAccounts,
	pruneMissingQuotaAccounts,
} from '../../stores/quotaAccountsStore';
import type { UsageSnapshot } from '../../agents/claude-mode-selector';
import type { CodexUsageSnapshot } from '../../stores/codexUsageStore';
import {
	runStartupUsageSampling,
	getMaestroPBinPath,
	discoverClaudeConfigDirs,
} from '../../agents/claude-usage-startup';
import { runCodexUsageSampling, discoverCodexHomes } from '../../agents/codex-usage-startup';
import { sampleCodexUsage } from '../../agents/codex-usage-sampler';
import {
	consumeCodexResetCredit,
	fetchCodexResetCredits,
	type CodexResetCreditsReadResult,
} from '../../agents/codex-reset-credits';
import type { CodexResetCreditConsumeResult } from '../../../shared/codexResetCredits';
import {
	consumeClaudeResetGrant,
	fetchClaudeResetGrants,
	type ClaudeResetGrantsReadResult,
} from '../../agents/claude-reset-grants';
import type { ClaudeResetGrantConsumeResult } from '../../../shared/claudeResetGrants';
import type { KnownAuthDirs } from '../../../shared/authPaths';
import { rememberableEnvVarKeys, type KnownEnvVarKeys } from '../../../shared/envVarCatalog';

const LOG_CONTEXT = '[AgentDetector]';
const CONFIG_LOG_CONTEXT = '[AgentConfig]';

// Helper to create handler options with consistent context
const handlerOpts = (
	operation: string,
	context = LOG_CONTEXT
): Pick<CreateHandlerOptions, 'context' | 'operation'> => ({
	context,
	operation,
});

type AuthPathResolver = (env: NodeJS.ProcessEnv) => string;

function getCustomEnvVars(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || !('customEnvVars' in value)) {
		return {};
	}
	const customEnvVars = value.customEnvVars;
	return customEnvVars && typeof customEnvVars === 'object'
		? (customEnvVars as Record<string, unknown>)
		: {};
}

function isSshEnabled(value: unknown): boolean {
	if (value === true || value === 1) return true;
	return typeof value === 'string' && (value === '1' || value.toLowerCase() === 'true');
}

function isLocalSession(session: Record<string, unknown>): boolean {
	if (typeof session.sshRemoteId === 'string' && session.sshRemoteId.length > 0) {
		return false;
	}
	const sshRemoteConfig = session.sessionSshRemoteConfig;
	if (
		sshRemoteConfig &&
		typeof sshRemoteConfig === 'object' &&
		'enabled' in sshRemoteConfig &&
		isSshEnabled(sshRemoteConfig.enabled)
	) {
		return false;
	}
	return typeof session.cwd !== 'string' || !session.cwd.includes('://');
}

function collectKnownAuthPaths(
	agentEnvVars: Record<string, unknown>,
	sessions: Array<Record<string, unknown>>,
	toolType: string,
	envVarName: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
	resolveKey: AuthPathResolver
): string[] {
	const pathsByKey = new Map<string, string>();
	const addPath = (envVars: Record<string, unknown>) => {
		const value = envVars[envVarName];
		if (typeof value !== 'string' || value.length === 0) return;
		const canonicalPath = resolveKey({ [envVarName]: value });
		if (!pathsByKey.has(canonicalPath)) {
			pathsByKey.set(canonicalPath, canonicalPath);
		}
	};

	addPath(agentEnvVars);
	for (const session of sessions) {
		if (session.toolType !== toolType || !isLocalSession(session)) continue;
		addPath({ ...agentEnvVars, ...getCustomEnvVars(session) });
	}

	return Array.from(pathsByKey.values()).sort((a, b) => a.localeCompare(b));
}

/**
 * Every Claude account this machine has: the `~/.claude-*` dirs on disk plus
 * the ones Maestro has actually sampled (`quotaAccountsStore`). The second
 * source is what keeps an account the discovery sweep cannot see - symlinked,
 * outside $HOME, or named like a backup - listed once its agents move away.
 * Remembered accounts whose dir is gone are forgotten here.
 */
async function listClaudeAccountKeys(): Promise<string[]> {
	const configDirs = await discoverClaudeConfigDirs();
	const keys = new Set(
		configDirs.map((configDir) => resolveConfigDirKey({ CLAUDE_CONFIG_DIR: configDir }))
	);
	// The implicit default account needs no usage sample before it can be switched
	// to, so it is listed as soon as its login file exists.
	if (await hasDefaultClaudeLogin(os.homedir())) {
		keys.add(resolveConfigDirKey({ CLAUDE_CONFIG_DIR: path.join(os.homedir(), '.claude') }));
	}
	for (const key of await pruneMissingQuotaAccounts('claude-code')) {
		keys.add(key);
	}
	return Array.from(keys);
}

/** Discovered `~/.codex-*` homes plus the ones Maestro has sampled before. */
async function listCodexAccountKeys(): Promise<string[]> {
	const codexHomes = await discoverCodexHomes();
	const keys = new Set(
		codexHomes.map((codexHome) => resolveCodexHomeKey({ CODEX_HOME: codexHome }))
	);
	for (const key of await pruneMissingQuotaAccounts('codex')) {
		keys.add(key);
	}
	return Array.from(keys);
}

/** One env-var record off a config or session, active or parked. */
function envVarRecord(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== 'object' || !(field in value)) return {};
	const record = (value as Record<string, unknown>)[field];
	return record && typeof record === 'object' ? (record as Record<string, unknown>) : {};
}

// Copilot CLI built-in slash commands (always available in interactive mode)
const COPILOT_BUILTIN_COMMANDS = [
	'help',
	'clear',
	'compact',
	'context',
	'model',
	'usage',
	'session',
	'share',
	'mcp',
	'fleet',
	'tasks',
	'delegate',
	'review',
];

/**
 * Discover GitHub Copilot CLI slash commands.
 *
 * Unlike Claude Code (which emits commands via its init JSON event), Copilot
 * commands are interactive-only and cannot be discovered by spawning the CLI
 * in batch mode.  We return a static list of well-documented built-in commands.
 */
function discoverCopilotSlashCommands(): { name: string; description: string }[] {
	logger.info(`Discovered ${COPILOT_BUILTIN_COMMANDS.length} Copilot slash commands`, LOG_CONTEXT);
	return COPILOT_BUILTIN_COMMANDS.map((cmd) => ({ name: cmd, description: '' }));
}

/**
 * Discover OpenCode slash commands by reading from disk.
 *
 * OpenCode commands come from these sources (checked in priority order):
 * 1. Project-local custom commands: .opencode/commands/*.md
 * 2. User-global custom commands: ~/.opencode/commands/*.md
 * 3. XDG custom commands: $XDG_CONFIG_HOME/opencode/commands/*.md
 * 4. Config-based commands from the opencode.json / opencode.jsonc "command"
 *    property, resolved platform-aware: OPENCODE_CONFIG env var (if set), then
 *    project-local (<cwd>/.opencode/, then <cwd>/),
 *    then platform-specific locations (POSIX: ~/.opencode/, ~/.config/opencode/;
 *    Windows: %LOCALAPPDATA%/opencode/)
 *
 * Built-in commands (init, review, undo, redo, share, help, models) are excluded
 * because they only work in OpenCode's interactive TUI mode - they have no prompt
 * .md file and cannot be executed via batch mode (`opencode run`).
 *
 * Unlike Claude Code (which emits commands via init event), OpenCode commands
 * are statically defined on disk and can be discovered without spawning the agent.
 */
interface DiscoveredCommand {
	name: string;
	prompt?: string; // .md file content for custom commands; absent for built-ins
	description?: string; // frontmatter description for Claude Code skills; absent otherwise
}

/**
 * Read descriptions for Claude Code skills from disk.
 *
 * Claude Code emits skill names via its init message but without descriptions,
 * so we read the frontmatter from each skill's SKILL.md (with skill.md fallback
 * for legacy layouts). Project-local skills take precedence over user-level skills.
 *
 * Returns a map of skill directory name → description. Names with no description
 * frontmatter are omitted rather than returned as empty strings, so the renderer
 * can fall back to its built-in description table.
 */
async function readClaudeSkillDescriptions(cwd: string): Promise<Map<string, string>> {
	const descriptions = new Map<string, string>();
	const homeDir = os.homedir();
	const skillDirs = [
		path.join(cwd, '.claude', 'skills'), // project-local (wins)
		path.join(homeDir, '.claude', 'skills'), // user-level
	];

	// Extract the YAML frontmatter block from a file so we don't pick up a
	// body line that happens to start with "description:". Matches the
	// bounded parser used by scanSkillsDir in claude.ts.
	const extractFrontmatter = (content: string): string | null => {
		const trimmed = content.trimStart();
		if (!trimmed.startsWith('---')) return null;
		const endIndex = trimmed.indexOf('\n---', 3);
		if (endIndex === -1) return null;
		return trimmed.slice(3, endIndex);
	};

	for (const dir of skillDirs) {
		let entries: fs.Dirent[];
		try {
			entries = await fs.promises.readdir(dir, { withFileTypes: true });
		} catch (error) {
			// Missing skills directory is the norm - skip. Anything else
			// (permission errors, IO errors) should surface to Sentry.
			if (isMissingEntryError(error)) continue;
			throw error;
		}
		if (!Array.isArray(entries)) continue;
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (descriptions.has(entry.name)) continue; // project-local already set
			for (const candidate of ['SKILL.md', 'skill.md']) {
				let content: string;
				try {
					content = await fs.promises.readFile(path.join(dir, entry.name, candidate), 'utf-8');
				} catch (error) {
					if (isMissingEntryError(error)) continue;
					throw error;
				}
				const frontmatter = extractFrontmatter(content);
				if (frontmatter) {
					const match = frontmatter.match(/^description:\s*(.+)$/m);
					if (match) {
						descriptions.set(entry.name, match[1].trim().replace(/^["']|["']$/g, ''));
					}
				}
				break;
			}
		}
	}

	return descriptions;
}

function isMissingEntryError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

async function discoverOpenCodeSlashCommands(cwd: string): Promise<DiscoveredCommand[]> {
	const commands = new Map<string, DiscoveredCommand>();

	// Strip YAML frontmatter (---\n...\n---) from command file content,
	// returning only the body text that serves as the prompt.
	const stripFrontmatter = (content: string): string => {
		const trimmed = content.trimStart();
		if (!trimmed.startsWith('---')) return content;
		const endIndex = trimmed.indexOf('\n---', 3);
		if (endIndex === -1) return content;
		return trimmed.slice(endIndex + 4).trim();
	};

	// Helper: read .md files from a commands directory (name + content)
	const addCommandsFromDir = async (dir: string) => {
		let files: string[];
		try {
			files = await fs.promises.readdir(dir);
		} catch (error: any) {
			if (error?.code === 'ENOENT') {
				logger.debug(`OpenCode commands directory not found: ${dir}`, LOG_CONTEXT);
				return;
			}
			throw error;
		}
		for (const file of files) {
			if (!file.endsWith('.md')) continue;
			const name = file.replace(/\.md$/, '');
			if (commands.has(name)) continue; // project-local wins over global
			try {
				const raw = await fs.promises.readFile(path.join(dir, file), 'utf-8');
				const prompt = stripFrontmatter(raw);
				commands.set(name, { name, prompt: prompt || undefined });
			} catch (error: any) {
				if (error?.code !== 'ENOENT') throw error;
			}
		}
	};

	// Helper: read command definitions from an opencode.json(c) config file
	const addCommandsFromConfig = async (configPath: string) => {
		let content: string;
		try {
			content = await fs.promises.readFile(configPath, 'utf-8');
		} catch (error: any) {
			if (error?.code === 'ENOENT') {
				logger.debug(`OpenCode config not found: ${configPath}`, LOG_CONTEXT);
				return;
			}
			throw error;
		}
		const config = parseOpenCodeConfig(content);
		if (!config) {
			logger.warn(
				`OpenCode config is not valid JSON or JSONC, skipping: ${configPath}`,
				LOG_CONTEXT
			);
			return;
		}
		if (config.command && typeof config.command === 'object' && !Array.isArray(config.command)) {
			for (const [name, value] of Object.entries(config.command)) {
				if (commands.has(name)) continue;
				const prompt =
					typeof value === 'string'
						? value
						: typeof (value as any)?.prompt === 'string'
							? (value as any).prompt
							: undefined;
				commands.set(name, { name, prompt });
			}
		}
	};

	// Probe command directories and config files using shared path resolution
	for (const dir of getOpenCodeCommandDirs(cwd)) {
		await addCommandsFromDir(dir);
	}

	for (const configPath of getOpenCodeConfigPaths(cwd)) {
		await addCommandsFromConfig(configPath);
	}

	const commandList = Array.from(commands.values());
	logger.info(`Discovered ${commandList.length} OpenCode slash commands`, LOG_CONTEXT);
	return commandList;
}

/**
 * Discover Codex slash commands by reading from disk.
 *
 * Codex commands come from these sources (checked in priority order):
 * 1. Project-local skills:  <cwd>/.codex/skills/<name>/SKILL.md
 * 2. User-global skills:    <CODEX_HOME>/skills/<name>/SKILL.md
 * 3. Project-local prompts: <cwd>/.codex/prompts/<name>.md
 * 4. User-global prompts:   <CODEX_HOME>/prompts/<name>.md
 *
 * Every discovered command carries the file body as its `prompt`, because
 * Maestro drives Codex through headless `codex exec`, where the CLI does not
 * expand `/name` itself - the renderer substitutes the body before sending
 * (see `useInputProcessing`), exactly as it already does for OpenCode.
 *
 * Codex's own built-in commands (/init, /compact, /review, ...) are excluded:
 * they are implemented inside the TUI and have no on-disk prompt to inline, so
 * offering them would send a literal "/compact" to the model.
 */
async function discoverCodexSlashCommands(cwd: string): Promise<DiscoveredCommand[]> {
	const commands = new Map<string, DiscoveredCommand>();

	const addCommand = (name: string, content: string) => {
		if (commands.has(name)) return; // project-local wins over global
		const doc = parseCodexMarkdownDoc(content);
		// `user-invocable: false` marks a background/reference skill that Codex
		// itself never offers as a `/name`, so Maestro must not either.
		if (!doc.userInvocable) return;
		if (!doc.body) return;
		commands.set(name, { name, prompt: doc.body, description: doc.description });
	};

	// Skills: one directory per command, holding a SKILL.md.
	const addSkillsFromDir = async (dir: string) => {
		let entries: fs.Dirent[];
		try {
			entries = await fs.promises.readdir(dir, { withFileTypes: true });
		} catch (error) {
			if (isMissingEntryError(error)) {
				logger.debug(`Codex skills directory not found: ${dir}`, LOG_CONTEXT);
				return;
			}
			throw error;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			// `.system/` holds Codex's own internal skills, and dotted names are
			// hidden from its picker.
			if (entry.name.startsWith('.')) continue;
			if (commands.has(entry.name)) continue;
			try {
				const raw = await fs.promises.readFile(path.join(dir, entry.name, 'SKILL.md'), 'utf-8');
				addCommand(entry.name, raw);
			} catch (error) {
				// A directory without a SKILL.md is not a skill.
				if (!isMissingEntryError(error)) throw error;
			}
		}
	};

	// Prompts: one .md file per command.
	const addPromptsFromDir = async (dir: string) => {
		let files: string[];
		try {
			files = await fs.promises.readdir(dir);
		} catch (error) {
			if (isMissingEntryError(error)) {
				logger.debug(`Codex prompts directory not found: ${dir}`, LOG_CONTEXT);
				return;
			}
			throw error;
		}
		for (const file of files) {
			if (!file.endsWith('.md')) continue;
			const name = file.replace(/\.md$/, '');
			if (commands.has(name)) continue;
			try {
				addCommand(name, await fs.promises.readFile(path.join(dir, file), 'utf-8'));
			} catch (error) {
				if (!isMissingEntryError(error)) throw error;
			}
		}
	};

	for (const dir of getCodexSkillDirs(cwd)) {
		await addSkillsFromDir(dir);
	}
	for (const dir of getCodexPromptDirs(cwd)) {
		await addPromptsFromDir(dir);
	}

	const commandList = Array.from(commands.values());
	logger.info(`Discovered ${commandList.length} Codex slash commands`, LOG_CONTEXT);
	return commandList;
}

/**
 * Dependencies required for agents handler registration
 */
export interface AgentsHandlerDependencies {
	getAgentDetector: () => AgentDetector | null;
	agentConfigsStore: Store<AgentConfigsData>;
	/** The settings store (MaestroSettings) - required for SSH remote lookup */
	settingsStore?: Store<MaestroSettings>;
	/**
	 * Sessions store - required for handlers that need to read or persist
	 * per-session state (e.g. resolving the Batch Mode usage snapshot for a
	 * specific tab). Optional so registration doesn't break for legacy boot
	 * paths that wire only the read-only handlers.
	 */
	sessionsStore?: Store<SessionsData>;
}

/**
 * Get SSH remote configuration by ID from the settings store.
 * Returns undefined if not found.
 * Note: Does not check the 'enabled' flag - if user explicitly selects a remote, we should try to use it.
 */
function getSshRemoteById(sshRemoteId: string): SshRemoteConfig | undefined {
	const config = getSshRemoteByIdFromStore(sshRemoteId);

	if (!config) {
		logger.warn(`${LOG_CONTEXT} SSH remote not found: ${sshRemoteId}`, LOG_CONTEXT);
		return undefined;
	}

	return config;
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
function stripAgentFunctions(agent: any, sshRemoteId?: string) {
	if (!agent) return null;

	const snapshot = agent.id ? capabilitySnapshots.get(agent.id, sshRemoteId) : undefined;

	return {
		...withoutFunctionProps(agent),
		configOptions: agent.configOptions?.map(withoutFunctionProps),
		...(snapshot ? { snapshot } : {}),
	};
}

/** stderr text that means the SSH connection itself failed, whatever the exit code. */
const SSH_CONNECTION_ERROR_PATTERNS = [
	'Connection refused',
	'Connection timed out',
	'No route to host',
	'Could not resolve hostname',
	'Permission denied',
];

/**
 * Classify one remote `command -v <binary>` probe. Only exit 0 (found) or 1 (not
 * found) means the probe ran to completion; any other exit (255 from ssh itself,
 * 127 when the remote shell is missing, a spawn error code) means the binary was
 * never checked, so the caller must report a probe error instead of `not_installed`.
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
 * Detect agents on a remote SSH host.
 * Uses POSIX 'command -v' over SSH to check for agent binaries.
 * Includes a timeout to handle unreachable hosts gracefully.
 */
async function detectAgentsRemote(sshRemote: SshRemoteConfig): Promise<any[]> {
	const agents = [];
	const SSH_TIMEOUT_MS = 10000; // 10 second timeout per agent check

	// Track if we've had any successful connection to detect unreachable hosts
	let connectionSucceeded = false;
	let connectionError: string | undefined;

	for (const agentDef of AGENT_DEFINITIONS) {
		// Build SSH command to check for the binary using POSIX 'command -v'.
		// Preferred over 'which' because it's a shell builtin (no PATH lookup needed),
		// avoids /usr/bin/which on hosts without it, and behaves consistently across
		// bash/dash/zsh. The command runs inside /bin/bash via buildSshCommand().
		const remoteOptions: RemoteCommandOptions = {
			command: 'command',
			args: ['-v', agentDef.binaryName],
		};

		try {
			const sshCommand = await buildSshCommand(sshRemote, remoteOptions);

			// Execute with timeout
			const resultPromise = execSshCommand(sshRemote, sshCommand);
			const timeoutPromise = new Promise<{ exitCode: number; stdout: string; stderr: string }>(
				(_, reject) => {
					setTimeout(
						() => reject(new Error(`SSH connection timed out after ${SSH_TIMEOUT_MS / 1000}s`)),
						SSH_TIMEOUT_MS
					);
				}
			);

			const result = await Promise.race([resultPromise, timeoutPromise]);

			// Exit code 0 = found, 1 = not found (both mean the probe ran). Anything
			// else, or a connection error in stderr, means the binary was never checked.
			const probe = classifyRemoteBinaryProbe(sshRemote, result);
			const probeError = probe.completed ? undefined : probe.error;
			if (probeError) {
				connectionError = probeError;
				logger.warn(`SSH provider probe failed for ${sshRemote.host}: ${probeError}`, LOG_CONTEXT);
			} else {
				connectionSucceeded = true;
			}

			// Strip ANSI/OSC escape sequences from output (shell integration sequences from interactive shells)
			const cleanedOutput = stripAnsi(result.stdout);
			const available = result.exitCode === 0 && cleanedOutput.trim().length > 0;
			const path = available ? cleanedOutput.trim().split('\n')[0] : undefined;

			if (available) {
				logger.info(`Agent "${agentDef.name}" found on remote at: ${path}`, LOG_CONTEXT);
			} else {
				logger.debug(`Agent "${agentDef.name}" not found on remote`, LOG_CONTEXT);
			}

			agents.push({
				...agentDef,
				available,
				path,
				capabilities: getAgentCapabilities(agentDef.id),
				error: probeError,
			});

			// Mirror remote detection into the snapshot store, keyed by the
			// stable SSH remote UUID so each host has its own readiness pill.
			// Skip when the observed state matches the existing snapshot -
			// otherwise an `agents:reprobe` for a single agent would emit
			// snapshot-updated broadcasts for every other agent on the host.
			if (agentDef.id !== 'terminal') {
				const existing = capabilitySnapshots.get(agentDef.id, sshRemote.id);
				if (available) {
					if (existing?.status === 'auth_required') {
						// no-op: reactive auth_required state stays intact
					} else if (existing?.status !== 'ok' || existing.path !== path) {
						capabilitySnapshots.markOk(agentDef.id, { path }, sshRemote.id);
					}
				} else if (!probeError && existing?.status !== 'not_installed') {
					capabilitySnapshots.markNotInstalled(agentDef.id, sshRemote.id);
				} else if (
					probeError &&
					(existing?.status !== 'failed' || existing.lastError !== probeError)
				) {
					// In-band probe failure (a connection error in stderr, or an exit
					// other than 0/1) without throwing, so the catch below never runs.
					// Resolve a pending `probing` snapshot (from an `agents:reprobe`) to
					// `failed` instead of leaving the status pill spinning forever.
					capabilitySnapshots.markFailed(agentDef.id, probeError, sshRemote.id);
				}
			}
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			connectionError = errorMessage;
			logger.warn(
				`Failed to check agent "${agentDef.name}" on remote: ${errorMessage}`,
				LOG_CONTEXT
			);
			agents.push({
				...agentDef,
				available: false,
				capabilities: getAgentCapabilities(agentDef.id),
				error: `Failed to connect: ${errorMessage}`,
			});
			if (agentDef.id !== 'terminal') {
				capabilitySnapshots.markFailed(agentDef.id, errorMessage, sshRemote.id);
			}
		}
	}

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
	}

	return agents;
}

/**
 * Register all Agent-related IPC handlers.
 *
 * These handlers provide agent detection and configuration management:
 * - Agent detection: detect, refresh, get
 * - Configuration: getConfig, setConfig, getConfigValue, setConfigValue
 * - Custom paths: setCustomPath, getCustomPath, getAllCustomPaths
 */
/**
 * Discover OpenCode slash commands from a remote SSH host.
 *
 * Reads .opencode/commands/*.md files and opencode.json(c) command definitions
 * from the remote host using a single SSH invocation with execFileNoThrow.
 */
async function discoverOpenCodeSlashCommandsRemote(
	sshRemote: SshRemoteConfig,
	cwd: string
): Promise<DiscoveredCommand[]> {
	// Shell script probes command directories and config files on the remote host.
	// The project paths embed the user's cwd, so every path becomes one quoted
	// shell token: shellEscapeRemotePath() keeps a `~/` cwd expanding on the
	// remote and makes spaces or shell syntax in it literal. The XDG location is
	// double-quoted so its parameter expansion still runs.
	const xdgConfig = '${XDG_CONFIG_HOME:-$HOME/.config}/opencode';
	const toShellToken = (p: string) =>
		p.startsWith(xdgConfig) ? `"${p}"` : shellEscapeRemotePath(p);
	const commandDirs = [
		`${cwd}/.opencode/commands`,
		'~/.opencode/commands',
		`${xdgConfig}/commands`,
	].map(toShellToken);
	const configPaths = withOpenCodeJsoncVariants([
		`${cwd}/.opencode/opencode.json`,
		`${cwd}/opencode.json`,
		'~/.opencode/opencode.json',
		'~/.opencode.json',
		`${xdgConfig}/opencode.json`,
	]).map(toShellToken);

	const dirScript = commandDirs
		.map(
			(dir) =>
				`if [ -d ${dir} ]; then for f in ${dir}/*.md; do [ -f "$f" ] && echo "___CMD_FILE_START___ $(basename "$f")" && cat "$f" && echo "___CMD_FILE_END___"; done; fi`
		)
		.join('; ');

	const configScript = configPaths
		.map(
			(p) =>
				`if [ -f ${p} ]; then echo "___OPENCODE_CONFIG_START___"; cat ${p}; echo "___OPENCODE_CONFIG_END___"; fi`
		)
		.join('; ');

	const fullScript = `${dirScript}; ${configScript}`;

	const remoteOptions: RemoteCommandOptions = {
		command: 'sh',
		args: ['-c', fullScript],
		env: sshRemote.remoteEnv,
	};

	try {
		const sshCommand = await buildSshCommand(sshRemote, remoteOptions);
		const resultPromise = execSshCommand(sshRemote, sshCommand);
		const timeoutPromise = new Promise<{ exitCode: number; stdout: string; stderr: string }>(
			(_, reject) => {
				setTimeout(
					() => reject(new Error('SSH slash command discovery timed out')),
					SSH_MODEL_TIMEOUT_MS
				);
			}
		);

		const result = await Promise.race([resultPromise, timeoutPromise]);
		if (result.exitCode !== 0 && !result.stdout) {
			logger.warn(`Remote slash command discovery failed on ${sshRemote.host}`, LOG_CONTEXT, {
				exitCode: result.exitCode,
				stderr: result.stderr?.substring(0, 500),
			});
			return [];
		}

		const commands = new Map<string, DiscoveredCommand>();
		const output = result.stdout;

		// Parse .md command files
		const cmdFileRegex = /___CMD_FILE_START___ (.+?)\n([\s\S]*?)___CMD_FILE_END___/g;
		let match: RegExpExecArray | null;
		while ((match = cmdFileRegex.exec(output)) !== null) {
			const filename = match[1].trim();
			const content = match[2].trim();
			const name = filename.replace(/\.md$/, '');
			if (!commands.has(name)) {
				// Strip YAML frontmatter
				let prompt = content;
				const trimmed = prompt.trimStart();
				if (trimmed.startsWith('---')) {
					const endIndex = trimmed.indexOf('\n---', 3);
					if (endIndex !== -1) {
						prompt = trimmed.slice(endIndex + 4).trim();
					}
				}
				commands.set(name, { name, prompt: prompt || undefined });
			}
		}

		// Parse config file command definitions
		const configBlocks = output.split('___OPENCODE_CONFIG_START___').slice(1);
		for (const block of configBlocks) {
			const endIdx = block.indexOf('___OPENCODE_CONFIG_END___');
			const jsonStr = endIdx >= 0 ? block.slice(0, endIdx).trim() : block.trim();
			if (!jsonStr) continue;

			const config = parseOpenCodeConfig(jsonStr);
			if (!config?.command || typeof config.command !== 'object') continue;

			for (const [name, value] of Object.entries(config.command)) {
				if (commands.has(name)) continue;
				const prompt =
					typeof value === 'string'
						? value
						: typeof (value as any)?.prompt === 'string'
							? (value as any).prompt
							: undefined;
				commands.set(name, { name, prompt });
			}
		}

		const commandList = Array.from(commands.values());
		logger.info(
			`Discovered ${commandList.length} OpenCode slash commands on remote ${sshRemote.host}`,
			LOG_CONTEXT
		);
		return commandList;
	} catch (error) {
		if (error instanceof Error && error.message.includes('timed out')) {
			logger.warn(`Timed out discovering slash commands on ${sshRemote.host}`, LOG_CONTEXT);
			return [];
		}
		logger.warn(`Failed to discover slash commands on ${sshRemote.host}`, LOG_CONTEXT, { error });
		return [];
	}
}

export function registerAgentsHandlers(deps: AgentsHandlerDependencies): void {
	const { getAgentDetector, agentConfigsStore, settingsStore, sessionsStore } = deps;

	// Detect all available agents (supports SSH remote detection via optional sshRemoteId)
	ipcMain.handle(
		'agents:detect',
		withIpcErrorLogging(handlerOpts('detect'), async (sshRemoteId?: string) => {
			// If SSH remote ID provided, detect agents on remote host
			if (sshRemoteId) {
				const sshConfig = getSshRemoteById(sshRemoteId);
				if (!sshConfig) {
					// Return all agents as unavailable with error info instead of throwing
					logger.warn(
						`SSH remote not found or disabled: ${sshRemoteId}, returning unavailable agents`,
						LOG_CONTEXT
					);
					return AGENT_DEFINITIONS.map((agentDef) =>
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
					);
				}
				logger.info(`Detecting agents on remote host: ${sshConfig.host}`, LOG_CONTEXT);
				const agents = await detectAgentsRemote(sshConfig);
				logger.info(
					`Detected ${agents.filter((a: any) => a.available).length} agents on remote`,
					LOG_CONTEXT,
					{
						agents: agents.map((a: any) => a.id),
					}
				);
				return agents.map((a) => stripAgentFunctions(a, sshConfig.id));
			}

			// Local detection
			const agentDetector = requireDependency(getAgentDetector, 'Agent detector');
			logger.info('Detecting available agents', LOG_CONTEXT);
			const agents = await agentDetector.detectAgents();
			logger.info(`Detected ${agents.length} agents`, LOG_CONTEXT, {
				agents: agents.map((a) => a.id),
			});
			// Strip argBuilder functions before sending over IPC
			return agents.map((a) => stripAgentFunctions(a));
		})
	);

	// Refresh agent detection with debug info (clears cache and returns detailed error info)
	ipcMain.handle(
		'agents:refresh',
		withIpcErrorLogging(handlerOpts('refresh'), async (agentId?: string) => {
			const agentDetector = requireDependency(getAgentDetector, 'Agent detector');

			// Clear the cache to force re-detection
			agentDetector.clearCache();

			// Get environment info for debugging
			const homeDir = process.env.HOME || '';

			// Detect all agents fresh
			const agents = await agentDetector.detectAgents();

			// If a specific agent was requested, return detailed debug info
			if (agentId) {
				const agent = agents.find((a) => a.id === agentId);
				const binaryName = agent?.binaryName || agentId;
				// Report the lookup this detection ran, not a second one: detection
				// searches the expanded PATH plus login-shell additions, which
				// process.env.PATH in a packaged app does not hold.
				const lookup = agentDetector.getLookupAttempt(agentId);

				const debugInfo = {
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
		})
	);

	const inFlightInstalls = new Map<string, Promise<unknown>>();

	// Install a missing provider CLI using the verified platform command from
	// shared/agentInstall.ts, then refresh local agent detection.
	ipcMain.handle(
		'agents:installCli',
		withIpcErrorLogging(handlerOpts('installCli'), async (agentId: string) => {
			const existingInstall = inFlightInstalls.get(agentId);
			if (existingInstall) {
				return existingInstall;
			}

			const runInstall = (async () => {
				const agentDetector = requireDependency(getAgentDetector, 'Agent detector');
				const command = getAgentInstallCommand(agentId, process.platform);
				if (!command) {
					const agents = await agentDetector.detectAgents();
					return {
						success: false,
						agentId,
						agents: agents.map((a) => stripAgentFunctions(a)),
						error: `No verified automatic installer is available for "${agentId}" on ${process.platform}.`,
					};
				}

				logger.info(`Installing CLI for agent "${agentId}"`, LOG_CONTEXT, { command });

				const env = getExpandedEnv();
				const INSTALL_TIMEOUT_MS = 180_000;
				const MAX_OUTPUT_CHARS = 16_000;

				const runResult = await new Promise<{
					exitCode: number | null;
					output: string;
					error?: string;
				}>((resolve) => {
					const isWin = process.platform === 'win32';
					const shellCmd = isWin ? 'cmd.exe' : '/bin/sh';
					const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-c', command];
					const child = spawn(shellCmd, shellArgs, {
						env,
						detached: !isWin,
						windowsHide: true,
					});

					let output = '';
					let settled = false;
					const append = (chunk: Buffer | string) => {
						output += chunk.toString();
						if (output.length > MAX_OUTPUT_CHARS) {
							output = output.slice(-MAX_OUTPUT_CHARS);
						}
					};

					const timer = setTimeout(() => {
						if (settled) return;
						settled = true;
						try {
							if (!isWin && child.pid) {
								process.kill(-child.pid, 'SIGKILL');
							} else {
								child.kill('SIGTERM');
							}
						} catch {
							// Ignore if already exited.
						}
						resolve({
							exitCode: null,
							output: stripAnsi(output).trim(),
							error: `Installation timed out after ${Math.round(INSTALL_TIMEOUT_MS / 1000)}s.`,
						});
					}, INSTALL_TIMEOUT_MS);

					child.stdout?.on('data', append);
					child.stderr?.on('data', append);

					child.once('error', (err) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						resolve({
							exitCode: null,
							output: stripAnsi(output).trim(),
							error: err.message,
						});
					});

					// Wait for 'close' (not 'exit') so stdout/stderr streams finish draining.
					child.once('close', (code) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						resolve({
							exitCode: code,
							output: stripAnsi(output).trim(),
							error: code === 0 ? undefined : `Installer exited with code ${code ?? 'unknown'}.`,
						});
					});
				});

				agentDetector.clearCache();
				const agents = await agentDetector.detectAgents();
				const installed = agents.find((a) => a.id === agentId);
				const success = runResult.exitCode === 0 && Boolean(installed?.available);

				return {
					success,
					agentId,
					agents: agents.map((a) => stripAgentFunctions(a)),
					path: installed?.path ?? null,
					output: runResult.output,
					error: success
						? undefined
						: runResult.error ||
							`Installer finished, but the "${agentId}" CLI was still not detected on PATH.`,
				};
			})().finally(() => {
				inFlightInstalls.delete(agentId);
			});

			inFlightInstalls.set(agentId, runInstall);
			return runInstall;
		})
	);

	// Get a specific agent by ID (supports SSH remote detection via optional sshRemoteId)
	ipcMain.handle(
		'agents:get',
		withIpcErrorLogging(handlerOpts('get'), async (agentId: string, sshRemoteId?: string) => {
			logger.debug(`Getting agent: ${agentId}`, LOG_CONTEXT, { sshRemoteId });

			// If SSH remote ID provided, detect agent on remote host
			if (sshRemoteId) {
				const sshConfig = getSshRemoteById(sshRemoteId);
				if (!sshConfig) {
					logger.warn(`SSH remote not found or disabled: ${sshRemoteId}`, LOG_CONTEXT);
					// Return the agent definition with unavailable status
					const agentDef = AGENT_DEFINITIONS.find((a) => a.id === agentId);
					if (!agentDef) {
						throw new Error(`Unknown agent: ${agentId}`);
					}
					return stripAgentFunctions(
						{
							...agentDef,
							available: false,
							path: undefined,
							capabilities: getAgentCapabilities(agentDef.id),
							error: `SSH remote configuration not found: ${sshRemoteId}`,
						},
						sshRemoteId
					);
				}

				logger.info(`Getting agent ${agentId} on remote host: ${sshConfig.host}`, LOG_CONTEXT);

				// Find the agent definition
				const agentDef = AGENT_DEFINITIONS.find((a) => a.id === agentId);
				if (!agentDef) {
					throw new Error(`Unknown agent: ${agentId}`);
				}

				// Build SSH command to check for the binary using POSIX 'command -v'.
				// See detectAgentsRemote() for rationale.
				const remoteOptions: RemoteCommandOptions = {
					command: 'command',
					args: ['-v', agentDef.binaryName],
				};

				try {
					const sshCommand = await buildSshCommand(sshConfig, remoteOptions);
					logger.info(`Executing SSH detection command for '${agentDef.binaryName}'`, LOG_CONTEXT, {
						command: sshCommand.command,
						args: sshCommand.args,
					});

					// Execute with timeout
					const SSH_TIMEOUT_MS = 10000;
					const resultPromise = execSshCommand(sshConfig, sshCommand);
					const timeoutPromise = new Promise<{ exitCode: number; stdout: string; stderr: string }>(
						(_, reject) => {
							setTimeout(
								() => reject(new Error(`SSH connection timed out after ${SSH_TIMEOUT_MS / 1000}s`)),
								SSH_TIMEOUT_MS
							);
						}
					);

					const result = await Promise.race([resultPromise, timeoutPromise]);

					logger.info(`SSH command result for '${agentDef.binaryName}'`, LOG_CONTEXT, {
						exitCode: result.exitCode,
						stdout: result.stdout,
						stderr: result.stderr,
					});

					// A connection error, or an exit other than 0/1, means the binary was
					// never checked: report the probe error, not `not_installed`.
					const probe = classifyRemoteBinaryProbe(sshConfig, result);
					const connectionError = probe.completed ? undefined : probe.error;
					if (connectionError) {
						logger.warn(
							`SSH provider probe failed for ${sshConfig.host}: ${connectionError}`,
							LOG_CONTEXT
						);
					}

					// Strip ANSI/OSC escape sequences from output
					const cleanedOutput = stripAnsi(result.stdout);
					const available = result.exitCode === 0 && cleanedOutput.trim().length > 0;
					const path = available ? cleanedOutput.trim().split('\n')[0] : undefined;

					if (available) {
						logger.info(`Agent "${agentDef.name}" found on remote at: ${path}`, LOG_CONTEXT);
					} else {
						logger.debug(`Agent "${agentDef.name}" not found on remote`, LOG_CONTEXT);
					}

					if (agentDef.id !== 'terminal') {
						if (available) {
							const existing = capabilitySnapshots.get(agentDef.id, sshConfig.id);
							if (existing?.status !== 'auth_required') {
								capabilitySnapshots.markOk(agentDef.id, { path }, sshConfig.id);
							}
						} else if (!connectionError) {
							capabilitySnapshots.markNotInstalled(agentDef.id, sshConfig.id);
						} else {
							capabilitySnapshots.markFailed(agentDef.id, connectionError, sshConfig.id);
						}
					}

					return stripAgentFunctions(
						{
							...agentDef,
							available,
							path,
							capabilities: getAgentCapabilities(agentDef.id),
							error: connectionError,
						},
						sshConfig.id
					);
				} catch (error) {
					const errorMessage = error instanceof Error ? error.message : String(error);
					logger.warn(
						`Failed to check agent "${agentDef.name}" on remote: ${errorMessage}`,
						LOG_CONTEXT
					);
					if (agentDef.id !== 'terminal') {
						capabilitySnapshots.markFailed(agentDef.id, errorMessage, sshConfig.id);
					}
					return stripAgentFunctions(
						{
							...agentDef,
							available: false,
							capabilities: getAgentCapabilities(agentDef.id),
							error: `Failed to connect: ${errorMessage}`,
						},
						sshConfig.id
					);
				}
			}

			// Local detection
			const agentDetector = requireDependency(getAgentDetector, 'Agent detector');
			const agent = await agentDetector.getAgent(agentId);

			// Debug logging for agent availability
			logger.debug(`Agent retrieved: ${agentId}`, LOG_CONTEXT, {
				available: agent?.available,
				hasPath: !!agent?.path,
				path: agent?.path,
				command: agent?.command,
				hasCustomPath: !!agent?.customPath,
				customPath: agent?.customPath,
			});

			// Strip argBuilder functions before sending over IPC
			return stripAgentFunctions(agent);
		})
	);

	// Get capabilities for a specific agent
	ipcMain.handle(
		'agents:getCapabilities',
		withIpcErrorLogging(handlerOpts('getCapabilities'), async (agentId: string) => {
			logger.debug(`Getting capabilities for agent: ${agentId}`, LOG_CONTEXT);
			return getAgentCapabilities(agentId);
		})
	);

	// Get capabilities for EVERY known agent type in one round trip.
	// The renderer capability cache is otherwise only populated for the agent
	// types the user has actually opened, which makes "never looked it up"
	// indistinguishable from "unsupported" for background work such as CLI
	// dispatch. The lookup is a synchronous static map, so this is cheap.
	ipcMain.handle(
		'agents:getAllCapabilities',
		withIpcErrorLogging(
			handlerOpts('getAllCapabilities'),
			async (): Promise<Record<string, AgentCapabilities>> => {
				const all: Record<string, AgentCapabilities> = {};
				for (const agentDef of AGENT_DEFINITIONS) {
					all[agentDef.id] = getAgentCapabilities(agentDef.id);
				}
				logger.debug(`Getting capabilities for all ${Object.keys(all).length} agents`, LOG_CONTEXT);
				return all;
			}
		)
	);

	// Get all configuration for an agent
	// Merges stored config with defaults from agent's configOptions
	ipcMain.handle(
		'agents:getConfig',
		withIpcErrorLogging(handlerOpts('getConfig', CONFIG_LOG_CONTEXT), async (agentId: string) => {
			const allConfigs = agentConfigsStore.get('configs', {});
			const storedConfig = allConfigs[agentId] || {};

			// Get defaults from agent definition's configOptions
			const agentDef = AGENT_DEFINITIONS.find((a) => a.id === agentId);
			const defaults: Record<string, unknown> = {};
			if (agentDef?.configOptions) {
				for (const option of agentDef.configOptions) {
					if (option.default !== undefined) {
						defaults[option.key] = option.default;
					}
				}
			}

			// Merge: stored config takes precedence over defaults
			return { ...defaults, ...storedConfig };
		})
	);

	// Set all configuration for an agent
	ipcMain.handle(
		'agents:setConfig',
		withIpcErrorLogging(
			handlerOpts('setConfig', CONFIG_LOG_CONTEXT),
			async (agentId: string, config: Record<string, unknown>) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				allConfigs[agentId] = config;
				agentConfigsStore.set('configs', allConfigs);
				logger.info(`Updated config for agent: ${agentId}`, CONFIG_LOG_CONTEXT, config);
				return true;
			}
		)
	);

	// Get a specific configuration value for an agent
	// Falls back to default from agent's configOptions if not stored
	ipcMain.handle(
		'agents:getConfigValue',
		withIpcErrorLogging(
			handlerOpts('getConfigValue', CONFIG_LOG_CONTEXT),
			async (agentId: string, key: string) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				const agentConfig = allConfigs[agentId] || {};

				// Return stored value if present
				if (agentConfig[key] !== undefined) {
					return agentConfig[key];
				}

				// Fall back to default from agent definition
				const agentDef = AGENT_DEFINITIONS.find((a) => a.id === agentId);
				const option = agentDef?.configOptions?.find((o) => o.key === key);
				return option?.default;
			}
		)
	);

	// Set a specific configuration value for an agent
	ipcMain.handle(
		'agents:setConfigValue',
		withIpcErrorLogging(
			handlerOpts('setConfigValue', CONFIG_LOG_CONTEXT),
			async (agentId: string, key: string, value: unknown) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				if (!allConfigs[agentId]) {
					allConfigs[agentId] = {};
				}
				allConfigs[agentId][key] = value;
				agentConfigsStore.set('configs', allConfigs);
				logger.debug(`Updated config ${key} for agent ${agentId}`, CONFIG_LOG_CONTEXT, { value });
				return true;
			}
		)
	);

	// Set custom path for an agent - used when agent is not in standard PATH locations
	ipcMain.handle(
		'agents:setCustomPath',
		withIpcErrorLogging(
			handlerOpts('setCustomPath', CONFIG_LOG_CONTEXT),
			async (agentId: string, customPath: string | null) => {
				const agentDetector = requireDependency(getAgentDetector, 'Agent detector');

				const allConfigs = agentConfigsStore.get('configs', {});
				if (!allConfigs[agentId]) {
					allConfigs[agentId] = {};
				}

				if (customPath) {
					allConfigs[agentId].customPath = customPath;
					logger.info(`Set custom path for agent ${agentId}: ${customPath}`, CONFIG_LOG_CONTEXT);
				} else {
					delete allConfigs[agentId].customPath;
					logger.info(`Cleared custom path for agent ${agentId}`, CONFIG_LOG_CONTEXT);
				}

				agentConfigsStore.set('configs', allConfigs);

				// Update agent detector with all custom paths
				const allCustomPaths: Record<string, string> = {};
				for (const [id, config] of Object.entries(allConfigs)) {
					if (config && typeof config === 'object' && 'customPath' in config && config.customPath) {
						allCustomPaths[id] = config.customPath as string;
					}
				}
				agentDetector.setCustomPaths(allCustomPaths);

				return true;
			}
		)
	);

	// Get custom path for an agent
	ipcMain.handle(
		'agents:getCustomPath',
		withIpcErrorLogging(
			handlerOpts('getCustomPath', CONFIG_LOG_CONTEXT),
			async (agentId: string) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				return allConfigs[agentId]?.customPath || null;
			}
		)
	);

	// Get all custom paths for agents
	ipcMain.handle(
		'agents:getAllCustomPaths',
		withIpcErrorLogging(handlerOpts('getAllCustomPaths', CONFIG_LOG_CONTEXT), async () => {
			const allConfigs = agentConfigsStore.get('configs', {});
			const customPaths: Record<string, string> = {};
			for (const [agentId, config] of Object.entries(allConfigs)) {
				if (config && typeof config === 'object' && 'customPath' in config && config.customPath) {
					customPaths[agentId] = config.customPath as string;
				}
			}
			return customPaths;
		})
	);

	// Set custom CLI arguments for an agent - arbitrary args appended to all agent invocations
	ipcMain.handle(
		'agents:setCustomArgs',
		withIpcErrorLogging(
			handlerOpts('setCustomArgs', CONFIG_LOG_CONTEXT),
			async (agentId: string, customArgs: string | null) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				if (!allConfigs[agentId]) {
					allConfigs[agentId] = {};
				}

				if (customArgs && customArgs.trim()) {
					allConfigs[agentId].customArgs = customArgs.trim();
					logger.info(`Set custom args for agent ${agentId}: ${customArgs}`, CONFIG_LOG_CONTEXT);
				} else {
					delete allConfigs[agentId].customArgs;
					logger.info(`Cleared custom args for agent ${agentId}`, CONFIG_LOG_CONTEXT);
				}

				agentConfigsStore.set('configs', allConfigs);
				return true;
			}
		)
	);

	// Get custom CLI arguments for an agent
	ipcMain.handle(
		'agents:getCustomArgs',
		withIpcErrorLogging(
			handlerOpts('getCustomArgs', CONFIG_LOG_CONTEXT),
			async (agentId: string) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				return allConfigs[agentId]?.customArgs || null;
			}
		)
	);

	// Get all custom CLI arguments for agents
	ipcMain.handle(
		'agents:getAllCustomArgs',
		withIpcErrorLogging(handlerOpts('getAllCustomArgs', CONFIG_LOG_CONTEXT), async () => {
			const allConfigs = agentConfigsStore.get('configs', {});
			const customArgs: Record<string, string> = {};
			for (const [agentId, config] of Object.entries(allConfigs)) {
				if (config && typeof config === 'object' && 'customArgs' in config && config.customArgs) {
					customArgs[agentId] = config.customArgs as string;
				}
			}
			return customArgs;
		})
	);

	// Set custom environment variables for an agent - passed to all agent invocations
	ipcMain.handle(
		'agents:setCustomEnvVars',
		withIpcErrorLogging(
			handlerOpts('setCustomEnvVars', CONFIG_LOG_CONTEXT),
			async (agentId: string, customEnvVars: Record<string, string> | null) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				if (!allConfigs[agentId]) {
					allConfigs[agentId] = {};
				}

				if (customEnvVars && Object.keys(customEnvVars).length > 0) {
					allConfigs[agentId].customEnvVars = customEnvVars;
					logger.info(`Set custom env vars for agent ${agentId}`, CONFIG_LOG_CONTEXT, {
						keys: Object.keys(customEnvVars),
					});
				} else {
					delete allConfigs[agentId].customEnvVars;
					logger.info(`Cleared custom env vars for agent ${agentId}`, CONFIG_LOG_CONTEXT);
				}

				agentConfigsStore.set('configs', allConfigs);
				return true;
			}
		)
	);

	// Get custom environment variables for an agent
	ipcMain.handle(
		'agents:getCustomEnvVars',
		withIpcErrorLogging(
			handlerOpts('getCustomEnvVars', CONFIG_LOG_CONTEXT),
			async (agentId: string) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				return allConfigs[agentId]?.customEnvVars || null;
			}
		)
	);

	// Get all custom environment variables for agents
	ipcMain.handle(
		'agents:getAllCustomEnvVars',
		withIpcErrorLogging(handlerOpts('getAllCustomEnvVars', CONFIG_LOG_CONTEXT), async () => {
			const allConfigs = agentConfigsStore.get('configs', {});
			const customEnvVars: Record<string, Record<string, string>> = {};
			for (const [agentId, config] of Object.entries(allConfigs)) {
				if (
					config &&
					typeof config === 'object' &&
					'customEnvVars' in config &&
					config.customEnvVars
				) {
					customEnvVars[agentId] = config.customEnvVars as Record<string, string>;
				}
			}
			return customEnvVars;
		})
	);

	// Return only account paths explicitly configured on local sessions or
	// agent settings. This deliberately does not inspect the filesystem: stale
	// config directories can trigger provider OAuth flows when sampled.
	ipcMain.handle(
		'agents:getKnownAuthDirs',
		withIpcErrorLogging(
			handlerOpts('getKnownAuthDirs', CONFIG_LOG_CONTEXT),
			async (): Promise<KnownAuthDirs> => {
				const allConfigs = agentConfigsStore.get('configs', {});
				const sessions = sessionsStore?.get('sessions', []) ?? [];
				return {
					claudeConfigDirs: collectKnownAuthPaths(
						getCustomEnvVars(allConfigs['claude-code']),
						sessions,
						'claude-code',
						'CLAUDE_CONFIG_DIR',
						resolveConfigDirKey
					),
					codexHomes: collectKnownAuthPaths(
						getCustomEnvVars(allConfigs.codex),
						sessions,
						'codex',
						'CODEX_HOME',
						resolveCodexHomeKey
					),
				};
			}
		)
	);

	// Names the user has already set, so the env-var editors can offer them back
	// instead of asking everyone to retype a variable they configured once. Only
	// names travel; values stay where they were set, because a remembered value
	// is often a credential and nothing here needs one.
	ipcMain.handle(
		'agents:getKnownEnvVarKeys',
		withIpcErrorLogging(
			handlerOpts('getKnownEnvVarKeys', CONFIG_LOG_CONTEXT),
			async (): Promise<KnownEnvVarKeys> => {
				const allConfigs = agentConfigsStore.get('configs', {});
				const sessions = sessionsStore?.get('sessions', []) ?? [];

				const byProvider = new Map<string, Set<string>>();
				const remember = (toolType: unknown, source: Record<string, unknown>) => {
					if (typeof toolType !== 'string' || toolType.length === 0) return;
					const keys = [
						...rememberableEnvVarKeys(envVarRecord(source, 'customEnvVars')),
						...rememberableEnvVarKeys(envVarRecord(source, 'customEnvVarsDisabled')),
					];
					if (keys.length === 0) return;
					let bucket = byProvider.get(toolType);
					if (!bucket) {
						bucket = new Set<string>();
						byProvider.set(toolType, bucket);
					}
					for (const key of keys) bucket.add(key);
				};

				for (const [toolType, config] of Object.entries(allConfigs)) {
					if (config && typeof config === 'object') {
						remember(toolType, config as Record<string, unknown>);
					}
				}
				for (const session of sessions) {
					if (session && typeof session === 'object') {
						remember(session.toolType, session);
					}
				}

				const globalKeys = new Set<string>([
					...rememberableEnvVarKeys(settingsStore?.get('shellEnvVars', {})),
					...rememberableEnvVarKeys(settingsStore?.get('shellEnvVarsDisabled', {})),
				]);

				return {
					byProvider: Object.fromEntries(
						Array.from(byProvider.entries())
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([toolType, keys]) => [
								toolType,
								Array.from(keys).sort((a, b) => a.localeCompare(b)),
							])
					),
					global: Array.from(globalKeys).sort((a, b) => a.localeCompare(b)),
				};
			}
		)
	);

	// Discover available models for an agent that supports model selection
	// Supports SSH remote discovery via optional sshRemoteId parameter
	ipcMain.handle(
		'agents:getModels',
		withIpcErrorLogging(
			handlerOpts('getModels'),
			async (agentId: string, forceRefresh?: boolean, sshRemoteId?: string) => {
				// A forced discovery also broadcasts the list to every open picker.
				return discoverAgentModels(
					{
						getAgentDetector: () => requireDependency(getAgentDetector, 'Agent detector'),
						getSshRemote: (id) => getSshRemoteById(id),
					},
					{ agentId, forceRefresh: forceRefresh ?? false, sshRemoteId }
				);
			}
		)
	);

	// One Codex account's per-model access data (Daybreak availability), read
	// from the agent's OWN CODEX_HOME. `null` = unknown: no cache yet, or an SSH
	// agent (its cache lives on the remote host).
	ipcMain.handle(
		'agents:getCodexModelAccess',
		withIpcErrorLogging(
			handlerOpts('getCodexModelAccess'),
			async (options?: {
				customEnvVars?: Record<string, string>;
				sshRemote?: boolean;
			}): Promise<CodexAccountAccess | null> => {
				if (options?.sshRemote) return null;
				const codexHome = resolveLiveAgentAccountDir({
					toolType: 'codex',
					customEnvVars: options?.customEnvVars,
				});
				return codexHome ? readCodexAccountAccess(codexHome) : null;
			}
		)
	);

	// Whether one Codex account is signed in RIGHT NOW, asked of the server with
	// the token on disk. The re-auth dialog checks this before it starts a login,
	// because `codex login` deletes the account's auth.json the moment it starts:
	// a failure reported by a run that began before the user's last sign-in would
	// otherwise wipe the sign-in that already fixed it. `null` = cannot tell (an
	// SSH agent, whose CODEX_HOME lives on the remote host).
	ipcMain.handle(
		'agents:checkCodexSignIn',
		withIpcErrorLogging(
			handlerOpts('checkCodexSignIn'),
			async (options?: {
				customEnvVars?: Record<string, string>;
				sshRemote?: boolean;
			}): Promise<Pick<CodexUsageSnapshot, 'authState' | 'email' | 'codexHomeKey'> | null> => {
				if (options?.sshRemote) return null;
				const codexHome = resolveLiveAgentAccountDir({
					toolType: 'codex',
					customEnvVars: options?.customEnvVars,
				});
				if (!codexHome) return null;
				const { authState, email, codexHomeKey } = await sampleCodexUsage({ codexHome });
				return { authState, email, codexHomeKey };
			}
		)
	);

	// Discover available values for a dynamic select config option
	ipcMain.handle(
		'agents:getConfigOptions',
		withIpcErrorLogging(
			handlerOpts('getConfigOptions'),
			async (agentId: string, optionKey: string, forceRefresh?: boolean) => {
				const agentDetector = requireDependency(getAgentDetector, 'Agent detector');
				return agentDetector.discoverConfigOptions(agentId, optionKey, forceRefresh ?? false);
			}
		)
	);

	// Discover available slash commands for an agent by spawning it briefly
	// This allows the UI to show available commands before the user sends their first message
	ipcMain.handle(
		'agents:discoverSlashCommands',
		withIpcErrorLogging(
			handlerOpts('discoverSlashCommands'),
			async (agentId: string, cwd: string, customPath?: string, sshRemoteId?: string) => {
				const agentDetector = requireDependency(getAgentDetector, 'Agent detector');
				logger.info(`Discovering slash commands for agent: ${agentId} in ${cwd}`, LOG_CONTEXT);

				// SSH remote: discover OpenCode commands from remote host
				if (agentId === 'opencode' && sshRemoteId) {
					const sshRemote = getSshRemoteById(sshRemoteId);
					if (!sshRemote) {
						logger.warn(
							`SSH remote ${sshRemoteId} not found for slash command discovery`,
							LOG_CONTEXT
						);
						return null;
					}
					return discoverOpenCodeSlashCommandsRemote(sshRemote, cwd);
				}

				const agent = await agentDetector.getAgent(agentId);
				if (!agent?.available) {
					logger.warn(`Agent ${agentId} not available for slash command discovery`, LOG_CONTEXT);
					return null;
				}

				// Agent-specific discovery paths
				if (agentId === 'opencode') {
					return discoverOpenCodeSlashCommands(cwd);
				}

				if (agentId === 'codex') {
					// Codex skills/prompts live on the machine that runs the CLI.
					// For an SSH-remote agent that is the remote host, so return
					// nothing rather than offering this machine's commands - a
					// command the remote Codex has never heard of is worse than none.
					if (sshRemoteId) {
						logger.debug(
							'Skipping Codex slash command discovery for SSH remote agent',
							LOG_CONTEXT
						);
						return null;
					}
					return discoverCodexSlashCommands(cwd);
				}

				if (agentId === 'copilot-cli') {
					return discoverCopilotSlashCommands();
				}

				// Only Claude Code supports slash command discovery via init message
				if (agentId !== 'claude-code') {
					logger.debug(`Agent ${agentId} does not support slash command discovery`, LOG_CONTEXT);
					return null;
				}

				try {
					// Use custom path if provided, otherwise use detected path
					const commandPath = customPath || agent.path || agent.command;

					// Check if the command path exists before attempting to spawn
					if (!fs.existsSync(commandPath)) {
						logger.warn(
							`Command path does not exist for slash command discovery: ${commandPath}`,
							LOG_CONTEXT
						);
						return null;
					}

					// The init message of a `/help` probe names every command; see
					// claude-slash-command-probe.ts.
					const names = await probeClaudeSlashCommands(commandPath, cwd);
					if (!names) return null;
					logger.info(`Discovered ${names.length} slash commands for ${agentId}`, LOG_CONTEXT);
					// Description enrichment is best-effort: a permission/IO
					// error on the skills dir shouldn't lose the user's
					// entire slash-command list. Capture the exception for
					// Sentry and fall back to names-only.
					let skillDescriptions = new Map<string, string>();
					try {
						skillDescriptions = await readClaudeSkillDescriptions(cwd);
					} catch (err) {
						void captureException(err);
						logger.warn(
							`Skill description enrichment failed; returning slash commands without descriptions`,
							LOG_CONTEXT,
							{ error: String(err) }
						);
					}
					return names.map((name: string) => {
						const lookupKey = name.startsWith('/') ? name.slice(1) : name;
						const description = skillDescriptions.get(lookupKey);
						return description ? { name, description } : { name };
					});
				} catch (error) {
					void captureException(error);
					logger.error(`Error discovering slash commands for ${agentId}`, LOG_CONTEXT, {
						error: String(error),
					});
					return null;
				}
			}
		)
	);

	// Get the persisted capability snapshot for a single agent in a given
	// environment (local or per-SSH-remote). Returns null when no snapshot
	// has been written yet - callers should fall back to detection.
	ipcMain.handle(
		'agents:getSnapshot',
		withIpcErrorLogging(
			handlerOpts('getSnapshot'),
			async (agentId: string, sshRemoteId?: string) => {
				return capabilitySnapshots.get(agentId, sshRemoteId) ?? null;
			}
		)
	);

	// Auto-detected maestro-p binary path (bundled with the app). The renderer's
	// AgentConfigPanel shows this as helper text for the Batch Mode path override.
	// Returns null when no bundled script can be located - usually means the user
	// is running a dev build without `npm run build` having produced
	// `dist/cli/maestro-p.js`.
	ipcMain.handle(
		'agents:getMaestroPDetectedPath',
		withIpcErrorLogging(
			handlerOpts('getMaestroPDetectedPath'),
			async (): Promise<string | null> => {
				return getMaestroPBinPath();
			}
		)
	);

	// Whether `maestro-p` is on the PATH of an SSH remote. The AgentConfigPanel
	// uses this to disable the TUI token-source option (and default an
	// unconfigured remote agent to API) when the remote can't run it. Returns a
	// fresh cached result, otherwise probes the remote on demand. `null` means
	// the availability could not be determined (no such remote / unreachable).
	//
	// `force` bypasses the TTL cache and re-probes the remote immediately - wired
	// to the Refresh button next to the Claude Token Source selector, so a user
	// who just installed maestro-p on the remote can re-check without waiting out
	// the 5-minute cache window.
	ipcMain.handle(
		'agents:getRemoteMaestroPAvailable',
		withIpcErrorLogging(
			handlerOpts('getRemoteMaestroPAvailable'),
			async (sshRemoteId?: string, force?: boolean): Promise<boolean | null> => {
				if (!sshRemoteId) {
					return null;
				}
				const sshConfig = getSshRemoteById(sshRemoteId);
				if (!sshConfig) {
					return null;
				}
				if (force) {
					return (await probeRemoteMaestroP(sshConfig)) ?? null;
				}
				return (await ensureRemoteMaestroPProbed(sshConfig)) ?? null;
			}
		)
	);

	// Get every persisted snapshot - used by the renderer at startup to
	// hydrate the agents store before the first live detection completes.
	ipcMain.handle(
		'agents:getAllSnapshots',
		withIpcErrorLogging(
			handlerOpts('getAllSnapshots'),
			async (): Promise<AgentCapabilitiesSnapshotMap> => capabilitySnapshots.getAll()
		)
	);

	// Re-probe a single agent: clear its snapshot, then run detection so a
	// fresh status emits via the snapshot-updated event channel. The
	// returned snapshot reflects the post-detection state.
	ipcMain.handle(
		'agents:reprobe',
		withIpcErrorLogging(handlerOpts('reprobe'), async (agentId: string, sshRemoteId?: string) => {
			// `terminal` is internal - detection paths intentionally skip it,
			// so a probe call would leave the snapshot stuck at `probing` forever.
			if (agentId === 'terminal') {
				return null;
			}

			capabilitySnapshots.clear(agentId, sshRemoteId);

			if (sshRemoteId) {
				const sshConfig = getSshRemoteById(sshRemoteId);
				if (!sshConfig) {
					capabilitySnapshots.markFailed(
						agentId,
						`SSH remote not found: ${sshRemoteId}`,
						sshRemoteId
					);
					return capabilitySnapshots.get(agentId, sshRemoteId) ?? null;
				}
				capabilitySnapshots.markProbing(agentId, sshRemoteId);
				// `detectAgentsRemote` enumerates every agent on the remote in
				// one SSH round-trip per binary. Other agents' snapshots only
				// flip when their detected state actually changes (see
				// `markOk` + detector's change-suppression logic) so the
				// requested agent is the dominant signal.
				await detectAgentsRemote(sshConfig);
				return capabilitySnapshots.get(agentId, sshRemoteId) ?? null;
			}

			const agentDetector = requireDependency(getAgentDetector, 'Agent detector');
			capabilitySnapshots.markProbing(agentId);
			agentDetector.clearCache();
			agentDetector.clearModelCache(agentId);
			await agentDetector.detectAgents();
			return capabilitySnapshots.get(agentId) ?? null;
		})
	);

	// Snapshot mirror for the renderer: returns every RETAINED Claude plan usage
	// snapshot keyed by canonical CLAUDE_CONFIG_DIR - expired ones included, so a
	// panel row keeps its last known bars (the UI badges them stale) rather than
	// vanishing 24h after the account's last agent moved away. Decision paths
	// (mode selector, spawner) read the live map instead. The renderer's
	// claudeUsageStore lazily fetches via this handler on first read and re-fetches
	// whenever `process:claude-mode-resolved` arrives (the only signal that
	// `sampleUsage()` may have refreshed the on-disk map). A snapshot whose
	// config dir was deleted is forgotten here, or its row would outlive the
	// account by the whole retention period.
	ipcMain.handle(
		'agents:getClaudeUsageSnapshots',
		withIpcErrorLogging(
			handlerOpts('getClaudeUsageSnapshots'),
			async (): Promise<Record<string, UsageSnapshot>> => {
				return dropSnapshotsForMissingAccounts(
					getRetainedClaudeUsageSnapshots(),
					forgetClaudeUsageSnapshots
				);
			}
		)
	);

	// Every Claude account this machine has (see listClaudeAccountKeys).
	ipcMain.handle(
		'agents:getClaudeUsageAccountKeys',
		withIpcErrorLogging(handlerOpts('getClaudeUsageAccountKeys'), listClaudeAccountKeys)
	);

	// Best-effort estimate of when a paused agent's provider limit window reopens,
	// used by auto-resume (Phase 3) to schedule its next probe. Claude reads its
	// cached usage snapshot; other providers return undefined (fixed-interval
	// fallback). Never throws - the renderer treats the result as advisory.
	ipcMain.handle(
		'agents:getLimitResetAt',
		withIpcErrorLogging(
			handlerOpts('getLimitResetAt'),
			async (agentId: string, claudeConfigDir?: string): Promise<number | undefined> => {
				return getLimitResetAt(agentId, claudeConfigDir);
			}
		)
	);

	// On-demand re-sampler. Delegates to the same `runStartupUsageSampling()`
	// the boot path calls, so the dashboard / settings refresh button takes the
	// exact same code path that populated the store on launch. Returns a count
	// of how many account snapshots are now in the store after sampling - the
	// renderer surfaces this in the optimistic spinner state.
	//
	// Reports `{ refreshed: 0 }` (rather than throwing) when a required dep is
	// missing on this boot path - keeps the renderer's optimistic refresh flow
	// from blowing up in dev/test contexts where the agents handler was wired
	// without the full main dependency set.
	ipcMain.handle(
		'claude:usage:refresh-all',
		withIpcErrorLogging(
			handlerOpts('refreshClaudeUsage'),
			async (): Promise<{ refreshed: number }> => {
				const agentDetector = getAgentDetector();
				if (!agentDetector || !sessionsStore || !settingsStore) {
					logger.warn(
						'Skipping claude:usage:refresh-all - agents handler missing required deps',
						LOG_CONTEXT,
						{
							hasDetector: !!agentDetector,
							hasSessionsStore: !!sessionsStore,
							hasSettingsStore: !!settingsStore,
						}
					);
					return { refreshed: 0 };
				}

				await runStartupUsageSampling({
					sessionsStore,
					agentConfigsStore,
					settingsStore: settingsStore as unknown as Store<MaestroSettings>,
					agentDetector,
					mode: 'manual',
				});

				const refreshed = Object.keys(getAllClaudeUsageSnapshots()).length;
				logger.info(`Refreshed Claude usage snapshots`, LOG_CONTEXT, { refreshed });
				return { refreshed };
			}
		)
	);

	// Snapshot mirror for the renderer: returns every RETAINED Codex quota usage
	// snapshot keyed by canonical CODEX_HOME (expired included, same reasoning as
	// the Claude mirror above, deleted homes forgotten the same way). The auth-sensitive auth.json read and ChatGPT
	// metadata request stay in the main process.
	ipcMain.handle(
		'agents:getCodexUsageSnapshots',
		withIpcErrorLogging(
			handlerOpts('getCodexUsageSnapshots'),
			async (): Promise<Record<string, CodexUsageSnapshot>> => {
				return dropSnapshotsForMissingAccounts(
					getRetainedCodexUsageSnapshots(),
					forgetCodexUsageSnapshots
				);
			}
		)
	);

	// READ primitive for Codex reset credits: the full per-credit list (ids,
	// titles, expiry) for one account. The count alone rides the usage snapshot,
	// so this is only called when a surface actually renders the list.
	ipcMain.handle(
		'agents:getCodexResetCredits',
		withIpcErrorLogging(
			handlerOpts('getCodexResetCredits'),
			async (codexHome: string): Promise<CodexResetCreditsReadResult> => {
				return fetchCodexResetCredits({ codexHome });
			}
		)
	);

	// WRITE primitive: redeem one credit. Irreversible and finite, so it is only
	// ever reached from an explicit user click or an explicitly enabled
	// per-agent automation - never from a refresh, sweep, or retry default.
	// Re-samples afterwards so the bars the user is looking at reflect the reset
	// they just paid for rather than the pre-reset numbers.
	ipcMain.handle(
		'agents:consumeCodexResetCredit',
		withIpcErrorLogging(
			handlerOpts('consumeCodexResetCredit'),
			async (
				codexHome: string,
				creditId: string,
				idempotencyKey?: string
			): Promise<CodexResetCreditConsumeResult> => {
				const result = await consumeCodexResetCredit({ codexHome, creditId, idempotencyKey });
				if (result.ok) {
					const agentDetector = getAgentDetector();
					if (agentDetector && sessionsStore) {
						// Best-effort: a stale bar after a successful reset is confusing but
						// not a failed redemption, so never let this turn a good spend into
						// a reported error.
						await runCodexUsageSampling({
							sessionsStore,
							agentConfigsStore,
							agentDetector,
						}).catch((error) => {
							logger.warn('Post-reset Codex usage re-sample failed', LOG_CONTEXT, { error });
						});
					}
				}
				return result;
			}
		)
	);

	// READ primitive for Claude reset grants: every grant one account holds
	// (ids, labels, lapse dates). The count alone rides the usage snapshot when
	// the sample came from the OAuth endpoint.
	ipcMain.handle(
		'agents:getClaudeResetGrants',
		withIpcErrorLogging(
			handlerOpts('getClaudeResetGrants'),
			async (configDir: string): Promise<ClaudeResetGrantsReadResult> => {
				const configDirKey = resolveConfigDirKey({ CLAUDE_CONFIG_DIR: configDir });
				return fetchClaudeResetGrants(configDirKey, getStoredExplicitConfigDir(configDirKey));
			}
		)
	);

	// WRITE primitive: claim one Claude reset grant. Irreversible and finite,
	// so only ever reached from an explicit user click. Re-samples afterwards so
	// the bars reflect the reset (the renderer keeps re-sampling on a backoff
	// while the endpoint catches up).
	ipcMain.handle(
		'agents:consumeClaudeResetGrant',
		withIpcErrorLogging(
			handlerOpts('consumeClaudeResetGrant'),
			async (
				configDir: string,
				grantId: string,
				idempotencyKey?: string
			): Promise<ClaudeResetGrantConsumeResult> => {
				const configDirKey = resolveConfigDirKey({ CLAUDE_CONFIG_DIR: configDir });
				const result = await consumeClaudeResetGrant({
					configDirKey,
					grantId,
					idempotencyKey,
					explicitConfigDir: getStoredExplicitConfigDir(configDirKey),
				});
				const agentDetector = getAgentDetector();
				if (result.ok && agentDetector && sessionsStore && settingsStore) {
					// Best-effort: a stale bar is not a failed reset.
					await runStartupUsageSampling({
						sessionsStore,
						agentConfigsStore,
						settingsStore: settingsStore as unknown as Store<MaestroSettings>,
						agentDetector,
						mode: 'manual',
					}).catch((error) => {
						logger.warn('Post-reset Claude usage re-sample failed', LOG_CONTEXT, { error });
					});
				}
				return result;
			}
		)
	);

	// Discovered `~/.codex-*` homes plus the ones Maestro has sampled before, so
	// an account keeps its dashboard row after its last agent moves off it.
	ipcMain.handle(
		'agents:getCodexUsageAccountKeys',
		withIpcErrorLogging(handlerOpts('getCodexUsageAccountKeys'), listCodexAccountKeys)
	);

	// Account switcher: every account dir for a provider (the same list the Usage
	// Dashboard samples), with who is signed into each one. Identity is read
	// here rather than taken from the usage snapshots, because a dir that has
	// never been sampled still has to show an email, not just its name.
	ipcMain.handle(
		'agents:getProviderAccounts',
		withIpcErrorLogging(
			handlerOpts('getProviderAccounts'),
			async (toolType: string): Promise<ProviderAccountIdentity[]> => {
				const keys =
					toolType === 'claude-code'
						? await listClaudeAccountKeys()
						: toolType === 'codex'
							? await listCodexAccountKeys()
							: [];
				return readProviderAccountIdentities(toolType, keys, os.homedir());
			}
		)
	);

	// The account a live agent's spawn runs under. Read here, not in the renderer:
	// an inherited CLAUDE_CONFIG_DIR / CODEX_HOME lives in Maestro's process env,
	// which only this side can see.
	ipcMain.handle(
		'agents:resolveAccountDir',
		withIpcErrorLogging(
			handlerOpts('resolveAccountDir'),
			async (input: {
				toolType: string;
				customEnvVars?: Record<string, string>;
				sshRemote?: boolean;
			}): Promise<string | null> => resolveLiveAgentAccountDir(input) ?? null
		)
	);

	// Make a tab's provider session resumable from the account it is switching to.
	ipcMain.handle(
		'agents:carryProviderSession',
		withIpcErrorLogging(
			handlerOpts('carryProviderSession'),
			async (req: CarryProviderSessionRequest): Promise<CarryProviderSessionResult> => {
				// Copies are only ever written into an account Maestro lists, so the
				// renderer cannot aim a copy at an arbitrary directory.
				const known = new Set(
					req.toolType === 'codex' ? await listCodexAccountKeys() : await listClaudeAccountKeys()
				);
				const target = getAccountKeyHelpers(req.toolType)?.normalizeKey(req.toAccountKey);
				if (!target || !known.has(target)) {
					throw new Error(`${req.toAccountKey} is not a known account`);
				}
				return carryProviderSession(req);
			}
		)
	);

	ipcMain.handle(
		'codex:usage:refresh-all',
		withIpcErrorLogging(
			handlerOpts('refreshCodexUsage'),
			async (): Promise<{ refreshed: number }> => {
				const agentDetector = getAgentDetector();
				if (!agentDetector || !sessionsStore) {
					logger.warn(
						'Skipping codex:usage:refresh-all - agents handler missing required deps',
						LOG_CONTEXT,
						{
							hasDetector: !!agentDetector,
							hasSessionsStore: !!sessionsStore,
						}
					);
					return { refreshed: 0 };
				}

				await runCodexUsageSampling({
					sessionsStore,
					agentConfigsStore,
					agentDetector,
				});

				const refreshed = Object.keys(getAllCodexUsageSnapshots()).length;
				logger.info(`Refreshed Codex usage snapshots`, LOG_CONTEXT, { refreshed });
				return { refreshed };
			}
		)
	);
}
