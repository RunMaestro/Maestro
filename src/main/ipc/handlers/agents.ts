import { ProviderTranslationService } from '../../provider-translation-service';
import type { ProcessLivenessProbe } from '../../utils/agent-busy';
import { ipcMain } from 'electron';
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
import type { AgentCapabilitiesSnapshotMap } from '../../../shared/agentCapabilities';
import { probeRemoteMaestroP, ensureRemoteMaestroPProbed } from '../../agents/probeRemoteMaestroP';
import { probeRemoteGrokContextWindows } from '../../agents/probeRemoteGrokContextWindows';
import { execFileNoThrow } from '../../utils/execFile';
import { discoverCodexSkills, type CodexSkillsRemote } from '../../agents/codex-skills';
import {
	discoverGrokSlashCommands,
	type GrokCommandDiscoveryResult,
	type GrokCommandObservationReader,
} from '../../agents/grok-skills';
import type { AITabRecord } from '../../../shared/maestro-lib/store/records';
import { checkCustomPath } from '../../agents/path-prober';
import { CodexRpcRequestError, CodexRpcTransportError } from '../../codex-app-server/rpc-client';
import { buildChildProcessEnv } from '../../process-manager/utils/envBuilder';
import {
	effectiveAgentCustomEnvVars,
	resolveAgentAccountKey,
} from '../../../shared/providerProfiles';
import {
	probeClaudeSlashCommandsCached,
	probeClaudeSlashCommandsRemoteCached,
} from '../../agents/claude-slash-command-probe';
import {
	probeAntigravitySkillsCached,
	probeAntigravitySkillsRemoteCached,
} from '../../agents/antigravity-skills';
import { logger } from '../../utils/logger';
import { getWhichCommand } from '../../../shared/platformDetection';
import { withIpcErrorLogging, requireDependency, createHandlerOpts } from '../../utils/ipcHandler';
import {
	agentEnvOverRemote,
	buildSshCommand,
	RemoteCommandOptions,
} from '../../utils/ssh-command-builder';
import { stripAnsiCodes as stripAnsi } from '../../../shared/stringUtils';
import { createTtlPromiseCache } from '../../utils/ttl-promise-cache';
import { shellEscapeRemotePath } from '../../utils/shell-escape';
import {
	discoverAgentModels,
	discoverModelsRemote,
	execSshWithTimeout,
	SSH_MODEL_TIMEOUT_MS,
} from '../../agents/model-discovery';
import { SshRemoteConfig } from '../../../shared/types';
import type {
	AgentCapabilities,
	AgentDiscoveryRequest,
	AgentDiscoveryResult,
	AgentDiscoverySelection,
} from '../../../shared/types';
import type { ModelDiscoveryContext } from '../../agents/detector';
import {
	createSshRemoteStoreAdapter,
	resolveSshLaunchTarget,
} from '../../../shared/maestro-lib/launch/ssh-remote-resolver';
import { MaestroSettings } from './persistence';
import { getSshRemoteById as getSshRemoteByIdFromStore } from '../../stores';
import { captureException } from '../../utils/sentry';
import { canonicalJson } from '../../../shared/canonicalJson';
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
import { filterLiveAgents } from '../../../shared/agentVisibility';
import type { UsageSnapshot } from '../../agents/claude-mode-selector';
import type { CodexUsageSnapshot } from '../../stores/codexUsageStore';
import {
	runStartupUsageSampling,
	getMaestroPBinPath,
	discoverClaudeConfigDirs,
} from '../../agents/claude-usage-startup';
import { runCodexUsageSampling, discoverCodexHomes } from '../../agents/codex-usage-startup';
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
import { maskEnvRecords } from '../../../shared/agentEnvironment';
import { customPathsFromAgentConfigs } from '../../agents/agent-config-lookup';

const LOG_CONTEXT = '[AgentDetector]';
const CONFIG_LOG_CONTEXT = '[AgentConfig]';

const handlerOpts = createHandlerOpts(LOG_CONTEXT);
const configHandlerOpts = createHandlerOpts(CONFIG_LOG_CONTEXT);

/** Canonical key for a configured auth path, or `null` when the value names no path. */
type AuthPathResolver = (env: NodeJS.ProcessEnv) => string | null;

/**
 * Grok's account key through the canonical provider-profile rule (the one the
 * profile picker and `getProviderAccountDirs` use). No home dir is passed, so a
 * blank `GROK_HOME` names nothing rather than the implicit `~/.grok` default.
 */
const resolveGrokHomeKey: AuthPathResolver = (env) =>
	resolveAgentAccountKey('grok', { GROK_HOME: env.GROK_HOME ?? '' }, undefined);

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
	envVarName: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME' | 'GROK_HOME',
	resolveKey: AuthPathResolver
): string[] {
	const pathsByKey = new Map<string, string>();
	const addPath = (envVars: Record<string, unknown>) => {
		const value = envVars[envVarName];
		if (typeof value !== 'string' || value.length === 0) return;
		const canonicalPath = resolveKey({ [envVarName]: value });
		if (canonicalPath === null) return;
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
 * Discover Codex skills through skills/list so plugin, system, and repository
 * skills follow Codex's own configuration. Native skills carry a $name invocation
 * and their resource path; the renderer expands the slash entry before sending.
 * Older CLIs fall back to the legacy .codex/skills directory scan. Custom prompt
 * files are read from disk in either case and carry their body as the prompt.
 *
 * Codex's own built-in commands (/init, /compact, /review, ...) are excluded:
 * they are implemented inside the TUI and have no on-disk prompt to inline, so
 * offering them would send a literal "/compact" to the model.
 */
/**
 * The files Codex's disk fallback reads, on the machine Codex runs on: this
 * one through `fs`, an SSH remote through the remote fs helpers. `null` means
 * the entry is not there; any other local error is thrown.
 */
interface CodexCommandFiles {
	skillDirs: string[];
	promptDirs: string[];
	join: (...parts: string[]) => string;
	/** Names of the folders in `dir`. */
	listDirs: (dir: string) => Promise<string[] | null>;
	/** Names of every entry in `dir`. */
	listNames: (dir: string) => Promise<string[] | null>;
	readFile: (file: string) => Promise<string | null>;
	/**
	 * Whether a read failed for a reason other than a missing entry (a remote
	 * that dropped mid-scan). The list is then incomplete and is not cached.
	 */
	readFailed?: () => boolean;
}

function localCodexCommandFiles(cwd: string, env: NodeJS.ProcessEnv): CodexCommandFiles {
	const missingAsNull = async <T>(read: () => Promise<T>): Promise<T | null> => {
		try {
			return await read();
		} catch (error) {
			if (isMissingEntryError(error)) return null;
			throw error;
		}
	};
	return {
		skillDirs: getCodexSkillDirs(cwd, env),
		promptDirs: getCodexPromptDirs(cwd, env),
		join: path.join,
		listDirs: (dir) =>
			missingAsNull(async () =>
				(await fs.promises.readdir(dir, { withFileTypes: true }))
					.filter((entry) => entry.isDirectory())
					.map((entry) => entry.name)
			),
		listNames: (dir) => missingAsNull(() => fs.promises.readdir(dir)),
		readFile: (file) => missingAsNull(() => fs.promises.readFile(file, 'utf-8')),
	};
}

interface RemoteCodexDiskResult {
	entries: Array<{ name: string; content: string }>;
	failed: boolean;
}

/**
 * Scan Codex skill and prompt markdown files on a remote host in a single SSH
 * invocation (mirroring `discoverOpenCodeSlashCommandsRemote`).
 *
 * Missing directories are normal and leave `failed = false`; unreadable files,
 * unreadable directories, or SSH transport failures set `failed = true` so
 * partial lists are not cached.
 */
async function discoverCodexDiskRemote(
	cwd: string,
	remote: CodexSkillsRemote,
	includeSkills: boolean
): Promise<RemoteCodexDiskResult> {
	// The agent's CODEX_HOME over the remote's (a blank one cancels it), else the
	// remote's `~/.codex` (expanded by the remote shell).
	const { config: effectiveRemote, env } = agentEnvOverRemote(remote.config, remote.env);
	const home = env.CODEX_HOME || '~/.codex';
	const join = path.posix.join;
	const skillDirs = [join(cwd, '.codex', 'skills'), `${home}/skills`];
	const promptDirs = [join(cwd, '.codex', 'prompts'), `${home}/prompts`];

	// Encode both command name and Markdown body with base64 on the remote so
	// literal marker text inside filenames or Markdown docs can never truncate
	// or corrupt a discovered prompt.
	const scriptParts: string[] = [
		`__emit() { __n=$(printf '%s' "$1" | base64) || { printf '___CODEX_ERR___\\n'; return; }; __c=$(base64 < "$2") || { printf '___CODEX_ERR___\\n'; return; }; printf '___CODEX_B64_START___\\n%s\\n___CODEX_B64_BODY___\\n%s\\n___CODEX_B64_END___\\n' "$__n" "$__c"; }`,
	];
	if (includeSkills) {
		for (const dir of skillDirs) {
			const escapedDir = shellEscapeRemotePath(dir);
			scriptParts.push(
				`d=${escapedDir}; if [ -d "$d" ]; then if [ ! -r "$d" ]; then printf '___CODEX_ERR___\\n'; else for s in "$d"/*; do [ -d "$s" ] || continue; n=\${s##*/}; case "$n" in .*) continue ;; esac; f="$s/SKILL.md"; if [ -f "$f" ]; then if [ -r "$f" ]; then __emit "$n" "$f"; else printf '___CODEX_ERR___\\n'; fi; fi; done; fi; fi`
			);
		}
	}
	for (const dir of promptDirs) {
		const escapedDir = shellEscapeRemotePath(dir);
		scriptParts.push(
			`d=${escapedDir}; if [ -d "$d" ]; then if [ ! -r "$d" ]; then printf '___CODEX_ERR___\\n'; else for f in "$d"/*.md; do [ -f "$f" ] || continue; n=\${f##*/}; n=\${n%.md}; if [ -r "$f" ]; then __emit "$n" "$f"; else printf '___CODEX_ERR___\\n'; fi; done; fi; fi`
		);
	}
	scriptParts.push(`printf '___CODEX_DONE___\\n'`);

	const remoteOptions: RemoteCommandOptions = {
		command: 'sh',
		args: ['-c', scriptParts.join('; ')],
		env,
		includeNodeVersionManagers: false,
	};

	try {
		const sshCommand = await buildSshCommand(effectiveRemote, remoteOptions);
		const result = await execSshWithTimeout(
			effectiveRemote,
			sshCommand,
			SSH_MODEL_TIMEOUT_MS,
			'SSH Codex slash command discovery timed out'
		);
		const output = result.stdout ?? '';
		const done = /^___CODEX_DONE___\r?$/m.test(output);
		const failed = result.exitCode !== 0 || !done || /^___CODEX_ERR___\r?$/m.test(output);
		const entries: Array<{ name: string; content: string }> = [];
		const b64Regex =
			/^___CODEX_B64_START___\r?\n([A-Za-z0-9+/=\r\n]*?)\r?\n___CODEX_B64_BODY___\r?\n([A-Za-z0-9+/=\r\n]*?)\r?\n___CODEX_B64_END___\r?$/gm;
		let match: RegExpExecArray | null;
		while ((match = b64Regex.exec(output)) !== null) {
			const name = Buffer.from(match[1].replace(/[\r\n]/g, ''), 'base64').toString('utf-8');
			const content = Buffer.from(match[2].replace(/[\r\n]/g, ''), 'base64').toString('utf-8');
			if (name) {
				entries.push({ name, content });
			}
		}
		return { entries, failed };
	} catch (error) {
		logger.warn(
			`Failed to discover Codex commands on remote ${effectiveRemote.host}`,
			LOG_CONTEXT,
			{ error: error instanceof Error ? error.message : String(error) }
		);
		return { entries: [], failed: true };
	}
}

/** What Codex discovery found, and whether Codex itself answered (its skills/list). */
interface CodexDiscovery {
	commands: DiscoveredCommand[];
	authoritative: boolean;
	/** False when a folder or file could not be read (not missing): the list may be short. */
	complete: boolean;
}

/**
 * Remote Codex command lists, kept as long as a Claude probe's (30 minutes).
 * An empty list is kept only when Codex itself said so: an unreachable remote
 * also reads as empty, and must be asked again next time. A list from a scan
 * that could not read a folder or file is never kept.
 */
const remoteCodexCommandCache = createTtlPromiseCache<CodexDiscovery>(
	30 * 60 * 1000,
	(found) => found.complete && (found.authoritative || found.commands.length > 0)
);

/** For tests: forget every cached remote Codex command list. */
export function clearRemoteCodexCommandCache(): void {
	remoteCodexCommandCache.clear();
}

async function discoverCodexSlashCommands(
	cwd: string,
	command: string,
	env: NodeJS.ProcessEnv,
	remote?: CodexSkillsRemote
): Promise<DiscoveredCommand[]> {
	return (await discoverCodexCommands(cwd, command, env, remote)).commands;
}

async function discoverCodexCommands(
	cwd: string,
	command: string,
	env: NodeJS.ProcessEnv,
	remote?: CodexSkillsRemote
): Promise<CodexDiscovery> {
	const commands = new Map<string, DiscoveredCommand>();
	let nativeSkillsAvailable = false;
	try {
		for (const skill of await discoverCodexSkills(command, cwd, env, remote)) {
			commands.set(skill.name, skill);
		}
		nativeSkillsAvailable = true;
	} catch (error) {
		const unsupportedRequest =
			error instanceof CodexRpcRequestError && (error.code === -32601 || error.code === -32602);
		if (!unsupportedRequest && !(error instanceof CodexRpcTransportError)) {
			void captureException(error, { operation: 'discoverCodexSlashCommands' });
		}
		logger.debug('Codex skills/list unavailable; using disk discovery', LOG_CONTEXT);
	}

	const addCommand = (name: string, content: string) => {
		if (commands.has(name)) return; // project-local wins over global
		const doc = parseCodexMarkdownDoc(content);
		// `user-invocable: false` marks a background/reference skill that Codex
		// must not be offered by the legacy disk fallback.
		if (!doc.userInvocable) return;
		if (!doc.body) return;
		commands.set(name, { name, prompt: doc.body, description: doc.description });
	};

	let complete = true;
	if (remote) {
		const remoteDisk = await discoverCodexDiskRemote(cwd, remote, !nativeSkillsAvailable);
		for (const entry of remoteDisk.entries) {
			addCommand(entry.name, entry.content);
		}
		complete = !remoteDisk.failed;
	} else {
		const files = localCodexCommandFiles(cwd, env);

		// Skills: one directory per command, holding a SKILL.md.
		const addSkillsFromDir = async (dir: string) => {
			const names = await files.listDirs(dir);
			if (!names) {
				logger.debug(`Codex skills directory not found: ${dir}`, LOG_CONTEXT);
				return;
			}
			for (const name of names) {
				// `.system/` holds Codex's own internal skills, and dotted names are
				// hidden from its picker.
				if (name.startsWith('.')) continue;
				if (commands.has(name)) continue;
				// A directory without a SKILL.md is not a skill.
				const raw = await files.readFile(files.join(dir, name, 'SKILL.md'));
				if (raw !== null) addCommand(name, raw);
			}
		};

		// Prompts: one .md file per command.
		const addPromptsFromDir = async (dir: string) => {
			const fileNames = await files.listNames(dir);
			if (!fileNames) {
				logger.debug(`Codex prompts directory not found: ${dir}`, LOG_CONTEXT);
				return;
			}
			for (const file of fileNames) {
				if (!file.endsWith('.md')) continue;
				const name = file.replace(/\.md$/, '');
				if (commands.has(name)) continue;
				const content = await files.readFile(files.join(dir, file));
				if (content !== null) addCommand(name, content);
			}
		};

		// An authoritative empty result must stay empty (e.g. all skills disabled).
		if (!nativeSkillsAvailable) {
			for (const dir of files.skillDirs) {
				await addSkillsFromDir(dir);
			}
		}
		for (const dir of files.promptDirs) {
			await addPromptsFromDir(dir);
		}
		complete = !files.readFailed?.();
	}

	const commandList = Array.from(commands.values());
	logger.info(`Discovered ${commandList.length} Codex slash commands`, LOG_CONTEXT);
	return {
		commands: commandList,
		authoritative: nativeSkillsAvailable,
		complete,
	};
}

/**
 * Dependencies required for agents handler registration
 */
export interface AgentsHandlerDependencies {
	getProcessManager?: () => ProcessManagerForAgents | null;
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

/** The slice of the process manager these handlers read: liveness and the Grok ACP command observation. */
export type ProcessManagerForAgents = ProcessLivenessProbe & {
	/** Current local ACP advertisements, validated by the admitted process owner. */
	grokCommandObservation?: GrokCommandObservationReader;
};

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
		const sshCommand = await buildSshCommand(sshRemote, {
			command: 'type',
			args: ['-a', '-p', binaryName],
		});
		// The exec timeout ends ssh itself; the race only bounds the wait.
		const result = await execSshWithTimeout(sshRemote, sshCommand, TIMEOUT_MS, 'timed out', {
			timeout: TIMEOUT_MS,
		});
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

interface SingleAgentRemoteDetectionResult {
	agent: Record<string, unknown>;
	connectionSucceeded: boolean;
	connectionError?: string;
}

/**
 * Detect a single agent binary on a remote SSH host using POSIX `command -v`.
 * Shared by `detectAgentsRemote` (full scan) and `agents:get` (single lookup).
 */
async function detectSingleAgentRemote(
	sshRemote: SshRemoteConfig,
	agentDef: (typeof AGENT_DEFINITIONS)[number],
	options: {
		detailed?: boolean;
		priorConnectionError?: string;
	} = {}
): Promise<SingleAgentRemoteDetectionResult> {
	const SSH_TIMEOUT_MS = 10000;
	// Build SSH command to check for the binary using POSIX 'command -v'.
	// Preferred over 'which' because it's a shell builtin (no PATH lookup needed),
	// avoids /usr/bin/which on hosts without it, and behaves consistently across
	// bash/dash/zsh. The command runs inside /bin/bash via buildSshCommand().
	const remoteOptions: RemoteCommandOptions = {
		command: 'command',
		args: ['-v', agentDef.binaryName],
	};

	let connectionError = options.priorConnectionError;
	let connectionSucceeded = false;

	try {
		const sshCommand = await buildSshCommand(sshRemote, remoteOptions);
		if (options.detailed) {
			// The last argument is the remote command line, and `buildSshCommand()` merges this
			// remote's `remoteEnv` into it as `NAME='value'`. Log the connection arguments and the
			// bare invocation instead (`remoteCommandLine` carries no env).
			logger.info(`Executing SSH detection command for '${agentDef.binaryName}'`, LOG_CONTEXT, {
				command: sshCommand.command,
				args: sshCommand.args.slice(0, -1),
				remoteCommandLine: sshCommand.remoteCommandLine,
			});
		}

		const result = await execSshWithTimeout(
			sshRemote,
			sshCommand,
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

		if (
			safeStderr &&
			SSH_CONNECTION_ERROR_PATTERNS.some((pattern) => safeStderr.includes(pattern))
		) {
			connectionError = safeStderr.trim().split('\n')[0];
			logger.warn(`SSH connection error for ${sshRemote.host}: ${connectionError}`, LOG_CONTEXT);
		} else if (result.exitCode === 0 || result.exitCode === 1) {
			// Exit code 0 = found, 1 = not found (both indicate successful connection)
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
			} else if (!options.detailed && existing?.status !== 'failed') {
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
async function detectAgentsRemote(sshRemote: SshRemoteConfig): Promise<any[]> {
	const SSH_TIMEOUT_MS = 10000;
	const shellQuoteIfNeeded = (token: string): string =>
		/^[A-Za-z0-9._/+:-]+$/.test(token) ? token : `'${token.replace(/'/g, "'\\''")}'`;

	const probeScript = AGENT_DEFINITIONS.map((agentDef) => {
		const quotedId = shellQuoteIfNeeded(agentDef.id);
		const quotedBin = shellQuoteIfNeeded(agentDef.binaryName);
		return `p=$(command -v ${quotedBin} 2>/dev/null) && printf '%s\\t%s\\n' ${quotedId} "$p" || printf '%s\\t\\n' ${quotedId}`;
	}).join('; ');

	let connectionSucceeded = false;
	let connectionError: string | undefined;
	const resolvedById = new Map<string, string>();
	let thrownError: string | undefined;

	try {
		const sshCommand = await buildSshCommand(sshRemote, {
			command: 'sh',
			args: ['-c', probeScript],
		});
		const result = await execSshWithTimeout(
			sshRemote,
			sshCommand,
			SSH_TIMEOUT_MS,
			`SSH connection timed out after ${SSH_TIMEOUT_MS / 1000}s`
		);

		// When a probe exits non-zero with empty stderr, Node's `execFile`
		// fallback message echoes the full SSH argv (including `remoteEnv`).
		// Never log or surface that argv echo.
		const safeStderr = /^Command failed:/i.test(result.stderr)
			? `SSH detection exited with code ${result.exitCode}`
			: result.stderr;

		if (
			safeStderr &&
			SSH_CONNECTION_ERROR_PATTERNS.some((pattern) => safeStderr.includes(pattern))
		) {
			connectionError = safeStderr.trim().split('\n')[0];
			logger.warn(`SSH connection error for ${sshRemote.host}: ${connectionError}`, LOG_CONTEXT);
		} else if (result.exitCode === 0 || result.exitCode === 1) {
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
		if (thrownError) {
			if (agentDef.id !== 'terminal') {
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
		if (agentDef.id !== 'terminal') {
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
			} else if (existing?.status !== 'failed') {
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
		includeNodeVersionManagers: false,
	};

	try {
		const sshCommand = await buildSshCommand(sshRemote, remoteOptions);
		const result = await execSshWithTimeout(
			sshRemote,
			sshCommand,
			SSH_MODEL_TIMEOUT_MS,
			'SSH slash command discovery timed out'
		);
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
		// The subprocess has the same bound as the race, so a hung probe never outlives it.
		const result = await execSshWithTimeout(
			sshRemote,
			sshCommand,
			SSH_MODEL_TIMEOUT_MS,
			'SSH debug facts timed out',
			{ timeout: SSH_MODEL_TIMEOUT_MS }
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

export function registerAgentsHandlers(deps: AgentsHandlerDependencies): void {
	const { getAgentDetector, agentConfigsStore, settingsStore, sessionsStore } = deps;
	const translation =
		sessionsStore && settingsStore && deps.getProcessManager
			? new ProviderTranslationService({
					sessionsStore,
					settingsStore,
					agentConfigsStore,
					getAgentDetector,
					getProcessManager: deps.getProcessManager,
				})
			: null;
	ipcMain.handle(
		'agents:translateProvider',
		(_event, request) =>
			translation?.run(request) ?? {
				success: false,
				error: 'Provider translation host unavailable',
			}
	);

	// Agents detected on an SSH remote. A remote that is not configured (or is switched off)
	// returns every agent as unavailable with the reason, never this machine's agents: the
	// caller asked about the remote, and this machine's answer would be the wrong one.
	const detectAgentsOnRemote = async (sshRemoteId: string) => {
		const sshConfig = getSshRemoteById(sshRemoteId);
		if (!sshConfig) {
			// Return all agents as unavailable with error info instead of throwing
			logger.warn(
				`SSH remote not found or disabled: ${sshRemoteId}, returning unavailable agents`,
				LOG_CONTEXT
			);
			return {
				sshConfig: null,
				agents: AGENT_DEFINITIONS.map((agentDef) =>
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
		const agents = await detectAgentsRemote(sshConfig);
		logger.info(
			`Detected ${agents.filter((a: any) => a.available).length} agents on remote`,
			LOG_CONTEXT,
			{
				agents: agents.map((a: any) => a.id),
			}
		);
		return { sshConfig, agents: agents.map((a) => stripAgentFunctions(a, sshConfig.id)) };
	};

	// Detect all available agents (supports SSH remote detection via optional sshRemoteId)
	ipcMain.handle(
		'agents:detect',
		withIpcErrorLogging(handlerOpts('detect'), async (sshRemoteId?: string) => {
			// If SSH remote ID provided, detect agents on remote host
			if (sshRemoteId) return (await detectAgentsOnRemote(sshRemoteId)).agents;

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

	// `agents:refresh` for a remote: detect there and, for one requested agent, the same debug
	// facts the local refresh gives (binary, platform, home, PATH, the failed lookup), read from
	// the remote. Remote detection has no cache to clear: every call probes the host.
	const refreshAgentsOnRemote = async (sshRemoteId: string, agentId?: string) => {
		const { sshConfig, agents } = await detectAgentsOnRemote(sshRemoteId);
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
	};

	// Refresh agent detection with debug info (clears cache and returns detailed error info)
	ipcMain.handle(
		'agents:refresh',
		withIpcErrorLogging(handlerOpts('refresh'), async (agentId?: string, sshRemoteId?: string) => {
			// An agent that runs on an SSH remote is re-detected THERE (the same check the
			// config panel's `useRemoteAgentDetection()` runs), never on this machine.
			if (sshRemoteId) return refreshAgentsOnRemote(sshRemoteId, agentId);

			const agentDetector = requireDependency(getAgentDetector, 'Agent detector');

			// Clear the cache to force re-detection
			agentDetector.clearCache();

			// Get environment info for debugging
			const envPath = process.env.PATH || '';
			const homeDir = process.env.HOME || '';

			// Detect all agents fresh
			const agents = await agentDetector.detectAgents();

			// If a specific agent was requested, return detailed debug info
			if (agentId) {
				const agent = agents.find((a) => a.id === agentId);
				const command = getWhichCommand();

				// Try to find the binary manually to get error info
				const debugInfo = {
					agentId,
					available: agent?.available || false,
					path: agent?.path || null,
					binaryName: agent?.binaryName || agentId,
					envPath,
					homeDir,
					platform: process.platform,
					whichCommand: command,
					error: null as string | null,
				};

				if (!agent?.available) {
					// Try running which/where to get error output
					const result = await execFileNoThrow(command, [agent?.binaryName || agentId]);
					debugInfo.error =
						result.exitCode !== 0
							? `${command} ${agent?.binaryName || agentId} failed (exit code ${result.exitCode}): ${result.stderr || 'Binary not found in PATH'}`
							: null;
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

				const { agent } = await detectSingleAgentRemote(sshConfig, agentDef, { detailed: true });
				return stripAgentFunctions(agent, sshConfig.id);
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
		withIpcErrorLogging(configHandlerOpts('getConfig'), async (agentId: string) => {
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
			configHandlerOpts('setConfig'),
			async (agentId: string, config: Record<string, unknown>) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				allConfigs[agentId] = config;
				agentConfigsStore.set('configs', allConfigs);
				// The log shows in the System Log Viewer and goes to disk with file logging on, so
				// log a masked copy: `config` itself is what the store holds.
				logger.info(
					`Updated config for agent: ${agentId}`,
					CONFIG_LOG_CONTEXT,
					maskEnvRecords(config)
				);
				return true;
			}
		)
	);

	// Get a specific configuration value for an agent
	// Falls back to default from agent's configOptions if not stored
	ipcMain.handle(
		'agents:getConfigValue',
		withIpcErrorLogging(
			configHandlerOpts('getConfigValue'),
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
			configHandlerOpts('setConfigValue'),
			async (agentId: string, key: string, value: unknown) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				if (!allConfigs[agentId]) {
					allConfigs[agentId] = {};
				}
				allConfigs[agentId][key] = value;
				agentConfigsStore.set('configs', allConfigs);
				// `key` may be `customEnvVars`: mask by the key the value was stored under.
				logger.debug(`Updated config ${key} for agent ${agentId}`, CONFIG_LOG_CONTEXT, {
					value: maskEnvRecords(value, key),
				});
				return true;
			}
		)
	);

	const registerAgentConfigFieldHandlers = <T>(options: {
		field: string;
		suffix: string;
		pluralSuffix: string;
		label: string;
		normalize?: (value: T | null) => T | null;
		logSet?: (agentId: string, value: T) => void;
		afterSet?: (allConfigs: Record<string, Record<string, unknown>>) => void;
		beforeSet?: () => void;
		readAll?: (allConfigs: Record<string, Record<string, unknown>>) => Record<string, T>;
	}) => {
		const setName = `set${options.suffix}`;
		const getName = `get${options.suffix}`;
		const getAllName = `getAll${options.pluralSuffix}`;

		ipcMain.handle(
			`agents:${setName}`,
			withIpcErrorLogging(
				configHandlerOpts(setName),
				async (agentId: string, rawValue: T | null) => {
					options.beforeSet?.();
					const allConfigs = agentConfigsStore.get('configs', {});
					if (!allConfigs[agentId]) {
						allConfigs[agentId] = {};
					}
					const value = options.normalize ? options.normalize(rawValue) : rawValue;
					if (value !== null && value !== undefined && value !== '') {
						allConfigs[agentId][options.field] = value;
						if (options.logSet) {
							options.logSet(agentId, value);
						} else {
							logger.info(
								`Set ${options.label} for agent ${agentId}: ${String(value)}`,
								CONFIG_LOG_CONTEXT
							);
						}
					} else {
						delete allConfigs[agentId][options.field];
						logger.info(`Cleared ${options.label} for agent ${agentId}`, CONFIG_LOG_CONTEXT);
					}
					agentConfigsStore.set('configs', allConfigs);
					options.afterSet?.(allConfigs);
					return true;
				}
			)
		);

		ipcMain.handle(
			`agents:${getName}`,
			withIpcErrorLogging(configHandlerOpts(getName), async (agentId: string) => {
				const allConfigs = agentConfigsStore.get('configs', {});
				return (allConfigs[agentId]?.[options.field] as T | undefined) || null;
			})
		);

		ipcMain.handle(
			`agents:${getAllName}`,
			withIpcErrorLogging(configHandlerOpts(getAllName), async () => {
				const allConfigs = agentConfigsStore.get('configs', {});
				if (options.readAll) return options.readAll(allConfigs);
				const values: Record<string, T> = {};
				for (const [agentId, config] of Object.entries(allConfigs)) {
					if (
						config &&
						typeof config === 'object' &&
						options.field in config &&
						config[options.field]
					) {
						values[agentId] = config[options.field] as T;
					}
				}
				return values;
			})
		);
	};

	// Custom path, CLI args, and environment variables per agent
	registerAgentConfigFieldHandlers<string>({
		field: 'customPath',
		suffix: 'CustomPath',
		pluralSuffix: 'CustomPaths',
		label: 'custom path',
		beforeSet: () => {
			requireDependency(getAgentDetector, 'Agent detector');
		},
		afterSet: (allConfigs) => {
			const agentDetector = requireDependency(getAgentDetector, 'Agent detector');
			agentDetector.setCustomPaths(customPathsFromAgentConfigs(allConfigs));
		},
		readAll: customPathsFromAgentConfigs,
	});

	registerAgentConfigFieldHandlers<string>({
		field: 'customArgs',
		suffix: 'CustomArgs',
		pluralSuffix: 'CustomArgs',
		label: 'custom args',
		normalize: (value) => (value && value.trim() ? value.trim() : null),
	});

	registerAgentConfigFieldHandlers<Record<string, string>>({
		field: 'customEnvVars',
		suffix: 'CustomEnvVars',
		pluralSuffix: 'CustomEnvVars',
		label: 'custom env vars',
		normalize: (value) => (value && Object.keys(value).length > 0 ? value : null),
		logSet: (agentId, value) => {
			logger.info(`Set custom env vars for agent ${agentId}`, CONFIG_LOG_CONTEXT, {
				keys: Object.keys(value),
			});
		},
	});

	// Return only account paths explicitly configured on local sessions or
	// agent settings. This deliberately does not inspect the filesystem: stale
	// config directories can trigger provider OAuth flows when sampled.
	ipcMain.handle(
		'agents:getKnownAuthDirs',
		withIpcErrorLogging(configHandlerOpts('getKnownAuthDirs'), async (): Promise<KnownAuthDirs> => {
			const allConfigs = agentConfigsStore.get('configs', {});
			// Live agents only: a dormant Pianola (flag off) contributes nothing.
			const sessions = filterLiveAgents(
				sessionsStore?.get('sessions', []) ?? [],
				settingsStore?.get('encoreFeatures')
			);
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
				grokHomes: collectKnownAuthPaths(
					getCustomEnvVars(allConfigs.grok),
					sessions,
					'grok',
					'GROK_HOME',
					resolveGrokHomeKey
				),
			};
		})
	);

	// Names the user has already set, so the env-var editors can offer them back
	// instead of asking everyone to retype a variable they configured once. Only
	// names travel; values stay where they were set, because a remembered value
	// is often a credential and nothing here needs one.
	ipcMain.handle(
		'agents:getKnownEnvVarKeys',
		withIpcErrorLogging(
			configHandlerOpts('getKnownEnvVarKeys'),
			async (): Promise<KnownEnvVarKeys> => {
				const allConfigs = agentConfigsStore.get('configs', {});
				// Live agents only: a dormant Pianola (flag off) contributes nothing.
				const sessions = filterLiveAgents(
					sessionsStore?.get('sessions', []) ?? [],
					settingsStore?.get('encoreFeatures')
				);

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

	// Both APIs share one host-owned selection. Never accept renderer-supplied
	// process env, managed authority, cache generations or resolved SSH targets.
	const discoverSelectedOptions = async (
		request: AgentDiscoveryRequest,
		optionKey = 'model'
	): Promise<AgentDiscoveryResult> => {
		let configuredValue: string | undefined;
		const unavailable = (reason: AgentDiscoveryResult['reason']): AgentDiscoveryResult => ({
			status: configuredValue ? 'configured-fallback' : 'unavailable',
			options: configuredValue ? [configuredValue] : [],
			...(configuredValue ? { configuredValue } : {}),
			reason,
		});
		try {
			const source = request?.context;
			if (!source || !settingsStore) return unavailable('missing-context');
			const definition = AGENT_DEFINITIONS.find((agent) => agent.id === request.providerId);
			if (
				!definition ||
				typeof optionKey !== 'string' ||
				(request.forceRefresh !== undefined && typeof request.forceRefresh !== 'boolean') ||
				!['agent', 'draft', 'provider-settings'].includes(source.kind)
			) {
				return unavailable('invalid-context');
			}
			const provider = agentConfigsStore.get('configs', {})[request.providerId] ?? {};
			let selection: AgentDiscoverySelection;
			if (source.kind === 'agent') {
				const session = sessionsStore?.get('sessions', []).find((s) => s.id === source.sessionId);
				if (!session || session.toolType !== request.providerId) {
					return unavailable('missing-context');
				}
				selection = {
					cwd: session.cwd,
					customPath: session.customPath,
					customEnvVars: session.customEnvVars,
					model: source.model || session.customModel,
					effort: source.effort || session.customEffort,
					sessionSshRemoteConfig: session.sessionSshRemoteConfig,
					sshRemoteId: session.sshRemoteId,
				};
			} else {
				selection = source;
			}
			// Stored settings and IPC drafts both need validation before the canonical
			// environment builder sees them. Invalid records never select host defaults.
			if (
				['cwd', 'customPath', 'model', 'effort', 'sshRemoteId'].some((key) => {
					const value = selection[key as keyof AgentDiscoverySelection];
					return value !== undefined && typeof value !== 'string';
				}) ||
				[
					selection.customEnvVars,
					provider.customEnvVars,
					settingsStore.get('shellEnvVars', {}),
				].some(
					(env) =>
						env !== undefined &&
						(!env ||
							typeof env !== 'object' ||
							Array.isArray(env) ||
							![Object.prototype, null].includes(Object.getPrototypeOf(env)) ||
							Object.values(env).some((value) => typeof value !== 'string'))
				) ||
				['customPath', 'model', 'reasoningEffort', 'effort'].some(
					(key) => provider[key] !== undefined && typeof provider[key] !== 'string'
				)
			) {
				return unavailable('invalid-context');
			}
			const providerSettings = source.kind === 'provider-settings';
			const model = providerSettings
				? (selection.model ?? provider.model)
				: selection.model || provider.model;
			const providerEffort = provider.reasoningEffort ?? provider.effort;
			const effort = providerSettings
				? (selection.effort ?? providerEffort)
				: selection.effort || providerEffort;
			configuredValue =
				(optionKey === 'model'
					? model
					: ['effort', 'reasoningEffort'].includes(optionKey)
						? effort
						: undefined
				)?.trim() || undefined;
			const ssh = selection.sessionSshRemoteConfig;
			if (
				ssh !== undefined &&
				(!ssh ||
					typeof ssh !== 'object' ||
					Array.isArray(ssh) ||
					typeof ssh.enabled !== 'boolean' ||
					(ssh.remoteId !== null && typeof ssh.remoteId !== 'string'))
			) {
				return unavailable('invalid-context');
			}
			// An observed remote also fences a legacy session without pre-spawn config.
			// A conflicting old host must not become a local request during an edit.
			if (
				selection.sshRemoteId &&
				ssh &&
				(!ssh.enabled || ssh.remoteId !== selection.sshRemoteId)
			) {
				return unavailable('remote-unresolved');
			}
			const target = resolveSshLaunchTarget(
				createSshRemoteStoreAdapter(settingsStore),
				ssh ??
					(selection.sshRemoteId ? { enabled: true, remoteId: selection.sshRemoteId } : undefined)
			);
			if (target.kind === 'unresolved') return unavailable('remote-unresolved');
			if (target.kind === 'remote') {
				// The old remote command has no account/cwd/env scope. Never use it for
				// Grok, nor silently try the local detector when a remote is unavailable.
				if (request.providerId === 'grok' || optionKey !== 'model') {
					return unavailable('remote-unqualified');
				}
				const options = await discoverModelsRemote(
					request.providerId,
					target.remote,
					request.forceRefresh ?? false
				);
				return options.length
					? {
							status: 'discovered',
							options: [...new Set([...options, ...(configuredValue ? [configuredValue] : [])])],
							configuredValue,
						}
					: unavailable('discovery-unavailable');
			}
			if (!selection.cwd || !path.isAbsolute(selection.cwd)) return unavailable('missing-context');
			// A blank unsaved provider path cannot override the detector's stored
			// custom path. Refuse that preview until the edited setting is saved.
			if (
				providerSettings &&
				selection.customPath !== undefined &&
				!selection.customPath.trim() &&
				provider.customPath?.trim()
			) {
				return unavailable('executable-context-unavailable');
			}
			const context: ModelDiscoveryContext = {
				target,
				cwd: selection.cwd,
				customPath: selection.customPath?.trim() || provider.customPath,
				model,
				effort,
				environment: {
					surface: 'desktop',
					defaultEnvVars: definition.defaultEnvVars,
					globalShellEnvVars: settingsStore.get('shellEnvVars', {}),
					agentCustomEnvVars: provider.customEnvVars,
					sessionCustomEnvVars: selection.customEnvVars,
				},
			};
			// The detector's host port owns auth/config generations and observed native
			// state. IPC carries selections only, including the selected effort model.
			const detector = getAgentDetector();
			if (!detector) return unavailable('discovery-unavailable');
			if (request.providerId === 'grok') {
				return await detector.discoverGrokOptions(
					context,
					optionKey,
					request.forceRefresh ?? false
				);
			}
			const options =
				optionKey === 'model'
					? await detector.discoverModels(
							request.providerId,
							request.forceRefresh ?? false,
							context
						)
					: await detector.discoverConfigOptions(
							request.providerId,
							optionKey,
							request.forceRefresh ?? false,
							context
						);
			return options.some((value) => value !== '')
				? {
						status: 'discovered',
						options: [...new Set([...options, ...(configuredValue ? [configuredValue] : [])])],
						configuredValue,
					}
				: unavailable('discovery-unavailable');
		} catch {
			// Do not forward native diagnostics or serialize a selected environment.
			void captureException(new Error('Selected agent discovery failed'), {
				operation: 'agent:discovery',
			});
			return unavailable('discovery-unavailable');
		}
	};

	// Discover available models for an agent that supports model selection
	// Supports SSH remote discovery via optional sshRemoteId parameter
	ipcMain.handle(
		'agents:getModels',
		withIpcErrorLogging(
			handlerOpts('getModels'),
			async (
				agentId: string | AgentDiscoveryRequest,
				forceRefresh?: boolean,
				sshRemoteId?: string
			) => {
				if (typeof agentId !== 'string') return discoverSelectedOptions(agentId);
				if (agentId === 'grok') {
					throw new Error(
						'Grok discovery requires selected agent, draft or provider-settings context'
					);
				}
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

	// Discover available values for a dynamic select config option
	ipcMain.handle(
		'agents:getConfigOptions',
		withIpcErrorLogging(
			handlerOpts('getConfigOptions'),
			async (
				agentId: string | AgentDiscoveryRequest,
				optionKey: string,
				forceRefresh?: boolean
			) => {
				if (typeof agentId !== 'string') return discoverSelectedOptions(agentId, optionKey);
				if (agentId === 'grok') {
					throw new Error(
						'Grok discovery requires selected agent, draft or provider-settings context'
					);
				}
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
			async (
				request: string | AgentDiscoveryRequest,
				cwd: string,
				customPath?: string,
				sshRemoteId?: string,
				customEnvVars?: Record<string, string>
			) => {
				const agentId = typeof request === 'string' ? request : request?.providerId;
				if (agentId === 'grok') {
					// The legacy shape cannot identify a native session or carry route binding.
					// Never feed its consumers ACP-only commands as ordinary headless prompts.
					if (typeof request === 'string') return null;
					const unavailable = (): GrokCommandDiscoveryResult => ({
						status: 'unavailable',
						commands: [],
						reason: 'missing-context',
					});
					try {
						const source = request.context;
						if (source?.kind !== 'agent' || !settingsStore || !sessionsStore) return unavailable();
						// Read only selected fields, and re-read after the discovery promise settles.
						// A tab/account/settings edit must invalidate the in-flight answer.
						const selected = () => {
							const session = sessionsStore
								.get('sessions', [])
								.find((s) => s.id === source.sessionId);
							if (!session || session.toolType !== 'grok') return undefined;
							const tab: AITabRecord | undefined = session.aiTabs?.find(
								(t: AITabRecord) => t.id === session.activeTabId
							);
							const provider = agentConfigsStore.get('configs', {}).grok ?? {};
							const ssh = session.sessionSshRemoteConfig;
							if (
								session.sshRemoteId &&
								ssh &&
								(!ssh.enabled || ssh.remoteId !== session.sshRemoteId)
							)
								return undefined;
							const context: ModelDiscoveryContext = {
								target: resolveSshLaunchTarget(
									createSshRemoteStoreAdapter(settingsStore),
									ssh ??
										(session.sshRemoteId
											? { enabled: true, remoteId: session.sshRemoteId }
											: undefined)
								),
								cwd: session.cwd,
								customPath: session.customPath || provider.customPath,
								model: tab?.customModel || session.customModel || provider.model,
								effort:
									tab?.customEffort ||
									session.customEffort ||
									(provider.reasoningEffort ?? provider.effort),
								environment: {
									surface: 'desktop',
									defaultEnvVars: AGENT_DEFINITIONS.find((agent) => agent.id === 'grok')
										?.defaultEnvVars,
									globalShellEnvVars: settingsStore.get('shellEnvVars', {}),
									agentCustomEnvVars: provider.customEnvVars,
									sessionCustomEnvVars: session.customEnvVars,
								},
							};
							return { context, tabId: tab?.id, nativeSessionId: tab?.agentSessionId ?? undefined };
						};
						const selection = selected();
						if (!selection || !selection.nativeSessionId) return unavailable();
						const { context } = selection;
						if (
							[context.cwd, context.customPath, context.model, context.effort].some(
								(value) => value !== undefined && typeof value !== 'string'
							) ||
							(source.model !== undefined && source.model !== context.model) ||
							(source.effort !== undefined && source.effort !== context.effort) ||
							[
								context.environment.globalShellEnvVars,
								context.environment.agentCustomEnvVars,
								context.environment.sessionCustomEnvVars,
							].some(
								(env) =>
									env !== undefined &&
									(!env ||
										typeof env !== 'object' ||
										Array.isArray(env) ||
										![Object.prototype, null].includes(Object.getPrototypeOf(env)) ||
										Object.values(env).some((value) => typeof value !== 'string'))
							)
						)
							return unavailable();
						const before = canonicalJson(selection);
						const result = await discoverGrokSlashCommands(
							context,
							selection.nativeSessionId,
							(selection) => deps.getProcessManager?.()?.grokCommandObservation?.(selection)
						);
						const current = selected();
						return current && canonicalJson(current) === before ? result : unavailable();
					} catch {
						void captureException(new Error('Selected Grok command discovery failed'), {
							operation: 'agents:discoverSlashCommands',
						});
						return unavailable();
					}
				}
				if (typeof request !== 'string') return null;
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

				// SSH remote (an SSH agent, or a hosted one, which keeps its remote):
				// Claude, Codex and Antigravity commands live on the machine that runs the
				// CLI, so discovery runs there, over SSH. It never falls back to this
				// machine: a command the remote has never heard of is worse than none.
				if (
					sshRemoteId &&
					(agentId === 'claude-code' || agentId === 'codex' || agentId === 'antigravity')
				) {
					const sshRemote = getSshRemoteById(sshRemoteId);
					// A remote the user switched off is not asked: no SSH connection starts.
					if (sshRemote?.enabled === false) {
						logger.info(
							`SSH remote ${sshRemoteId} is disabled; no slash command discovery`,
							LOG_CONTEXT
						);
						return null;
					}
					if (!sshRemote) {
						logger.warn(
							`SSH remote ${sshRemoteId} not found for slash command discovery`,
							LOG_CONTEXT
						);
						return null;
					}
					const agentDef = AGENT_DEFINITIONS.find((a) => a.id === agentId);
					// The agent's custom path is a path on the remote; else the remote's PATH finds it.
					const binary = customPath || agentDef?.binaryName || agentId;
					// The agent's own vars (its account: CLAUDE_CONFIG_DIR, CODEX_HOME), as its turns get.
					// Kept raw: a blank value cancels the remote's own layer, and is
					// dropped only once the layers are merged (in the probe).
					const providerEnv = agentConfigsStore.get('configs', {})[agentId]?.customEnvVars;
					const remoteEnv = effectiveAgentCustomEnvVars(customEnvVars, providerEnv);
					if (agentId === 'antigravity') {
						// An agy turn on the remote also gets the global shell vars, beneath the
						// agent's own (wrap-spawn-for-ssh.ts), and they can point agy at another
						// account, so the probe runs with them too.
						const shellEnvVars = settingsStore?.get('shellEnvVars', {}) ?? {};
						const skills = await probeAntigravitySkillsRemoteCached(sshRemote, binary, cwd, {
							...shellEnvVars,
							...remoteEnv,
						});
						if (!skills) return null;
						logger.info(
							`Discovered ${skills.length} skills for ${agentId} on ${sshRemote.name}`,
							LOG_CONTEXT
						);
						return skills;
					}
					if (agentId === 'claude-code') {
						const names = await probeClaudeSlashCommandsRemoteCached(
							sshRemote,
							binary,
							cwd,
							remoteEnv
						);
						if (!names) return null;
						logger.info(
							`Discovered ${names.length} slash commands for ${agentId} on ${sshRemote.name}`,
							LOG_CONTEXT
						);
						return names.map((name: string) => ({ name }));
					}
					// Cached per remote, binary, folder, and env: an agent switch must not
					// start `codex app-server` over SSH again. A failure is not kept.
					const key = ['ssh', sshRemote.id, binary, cwd, canonicalJson(remoteEnv)].join('\0');
					const found = await remoteCodexCommandCache.get(key, () =>
						discoverCodexCommands(cwd, binary, process.env, {
							config: sshRemote,
							env: remoteEnv,
						})
					);
					return found.commands;
				}

				const agent = await agentDetector.getAgent(agentId);
				if (agentId === 'codex') {
					let commandPath = agent?.available ? agent.path || agent.command : undefined;
					if (customPath) {
						const detection = await checkCustomPath(customPath);
						if (detection.exists && detection.path) commandPath = detection.path;
					}
					if (!commandPath) {
						logger.warn(`Agent ${agentId} not available for slash command discovery`, LOG_CONTEXT);
						return null;
					}
					const providerEnv = agentConfigsStore.get('configs', {}).codex?.customEnvVars;
					const env = buildChildProcessEnv(
						effectiveAgentCustomEnvVars(customEnvVars, providerEnv),
						false,
						settingsStore?.get('shellEnvVars', {})
					);
					return discoverCodexSlashCommands(cwd, commandPath, env);
				}
				// Antigravity answers `/skills` itself, without a model turn; see antigravity-skills.ts.
				// Like Codex, an agy found only at the agent's custom path still counts.
				if (agentId === 'antigravity') {
					let commandPath = agent?.available ? agent.path || agent.command : undefined;
					if (customPath) {
						const detection = await checkCustomPath(customPath);
						if (detection.exists && detection.path) commandPath = detection.path;
					}
					if (!commandPath) {
						logger.warn(`Agent ${agentId} not available for slash command discovery`, LOG_CONTEXT);
						return null;
					}
					// The agent's own vars, as its turns get them (they can point agy elsewhere).
					const agentEnv = effectiveAgentCustomEnvVars(
						customEnvVars,
						agentConfigsStore.get('configs', {}).antigravity?.customEnvVars
					);
					const shellEnvVars = settingsStore?.get('shellEnvVars', {}) ?? {};
					const skills = await probeAntigravitySkillsCached(
						commandPath,
						cwd,
						buildChildProcessEnv(agentEnv, false, shellEnvVars),
						{ agentEnv, shellEnvVars }
					);
					if (!skills) return null;
					logger.info(`Discovered ${skills.length} skills for ${agentId}`, LOG_CONTEXT);
					return skills;
				}
				if (!agent?.available) {
					logger.warn(`Agent ${agentId} not available for slash command discovery`, LOG_CONTEXT);
					return null;
				}

				// Agent-specific discovery paths
				if (agentId === 'opencode') {
					return discoverOpenCodeSlashCommands(cwd);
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
					// claude-slash-command-probe.ts. An agent with its own vars (its
					// CLAUDE_CONFIG_DIR account) probes with them, as on a remote.
					// Raw, so a blank value still cancels the global layer underneath.
					const agentEnv = effectiveAgentCustomEnvVars(
						customEnvVars,
						agentConfigsStore.get('configs', {})['claude-code']?.customEnvVars
					);
					const names = Object.keys(agentEnv).length
						? await probeClaudeSlashCommandsCached(
								commandPath,
								cwd,
								buildChildProcessEnv(agentEnv, false, settingsStore?.get('shellEnvVars', {}))
							)
						: await probeClaudeSlashCommandsCached(commandPath, cwd);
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
				// `detectAgentsRemote` enumerates every agent on the remote in a
				// single batched SSH probe. Other agents' snapshots only flip when
				// their detected state actually changes (see `markOk` + detector's
				// change-suppression logic) so the requested agent is the dominant
				// signal.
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

	const registerUsageRefreshHandler = (options: {
		channel: string;
		operation: string;
		providerLabel: string;
		requireSettingsStore?: boolean;
		sample: (agentDetector: NonNullable<ReturnType<typeof getAgentDetector>>) => Promise<void>;
		countSnapshots: () => number;
	}) => {
		ipcMain.handle(
			options.channel,
			withIpcErrorLogging(
				handlerOpts(options.operation),
				async (): Promise<{ refreshed: number }> => {
					const agentDetector = getAgentDetector();
					if (
						!agentDetector ||
						!sessionsStore ||
						(options.requireSettingsStore && !settingsStore)
					) {
						logger.warn(
							`Skipping ${options.channel} - agents handler missing required deps`,
							LOG_CONTEXT,
							{
								hasDetector: !!agentDetector,
								hasSessionsStore: !!sessionsStore,
								...(options.requireSettingsStore ? { hasSettingsStore: !!settingsStore } : {}),
							}
						);
						return { refreshed: 0 };
					}

					await options.sample(agentDetector);
					const refreshed = options.countSnapshots();
					logger.info(`Refreshed ${options.providerLabel} usage snapshots`, LOG_CONTEXT, {
						refreshed,
					});
					return { refreshed };
				}
			)
		);
	};

	// On-demand re-sampler. Delegates to the same `runStartupUsageSampling()`
	// the boot path calls, so the dashboard / settings refresh button takes the
	// exact same code path that populated the store on launch.
	registerUsageRefreshHandler({
		channel: 'claude:usage:refresh-all',
		operation: 'refreshClaudeUsage',
		providerLabel: 'Claude',
		requireSettingsStore: true,
		sample: (agentDetector) =>
			runStartupUsageSampling({
				sessionsStore: sessionsStore!,
				agentConfigsStore,
				settingsStore: settingsStore as unknown as Store<MaestroSettings>,
				agentDetector,
				mode: 'manual',
			}),
		countSnapshots: () => Object.keys(getAllClaudeUsageSnapshots()).length,
	});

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
							settingsStore,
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

	registerUsageRefreshHandler({
		channel: 'codex:usage:refresh-all',
		operation: 'refreshCodexUsage',
		providerLabel: 'Codex',
		sample: (agentDetector) =>
			runCodexUsageSampling({
				sessionsStore: sessionsStore!,
				agentConfigsStore,
				agentDetector,
				settingsStore,
			}),
		countSnapshots: () => Object.keys(getAllCodexUsageSnapshots()).length,
	});
}
