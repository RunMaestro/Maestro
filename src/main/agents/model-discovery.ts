/**
 * Model discovery for an agent, local or on an SSH remote.
 *
 * Lifted out of the `agents:*` IPC handlers so the desktop picker (over IPC)
 * and `maestro-cli models` (over the WebSocket bridge) run the same code.
 * `discoverAgentModels()` is the one entry point; a FORCED discovery also
 * broadcasts the fresh list on `MODELS_REFRESHED_CHANNEL`, which is what keeps
 * every picker already on screen in step with the Refresh button that ran it.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AGENT_DEFINITIONS } from './definitions';
import {
	parseOpenCodeConfig,
	extractModelsFromConfig,
	withOpenCodeJsoncVariants,
} from './opencode-config';
import { parseGrokModelsCache, type AgentDetector, type GrokModelsCacheRead } from './detector';
import { shellEscapeRemotePath } from '../utils/shell-escape';
import {
	CLAUDE_CATALOG_SUBDIR,
	CLAUDE_MODEL_ALIASES,
	claudeCatalogModelIds,
} from './claude-model-catalog';
import { logger } from '../utils/logger';
import {
	buildSshCommand,
	execSshCommand,
	RemoteCommandOptions,
} from '../utils/ssh-command-builder';
import { stripAnsiCodes as stripAnsi } from '../../shared/stringUtils';
import type { SshRemoteConfig } from '../../shared/types';
import { parseJsonWithBom } from '../../shared/jsonUtils';
import { parseAntigravityModelList } from '../../shared/antigravityModels';
import { parseCodexModelsCache } from '../../shared/modelTiers';
import {
	COPILOT_CONFIG_FILE,
	copilotModelList,
	fetchCopilotModelsFromApi,
	parseCopilotConfiguredModel,
} from './copilot-model-catalog';
import {
	DROID_LIST_MODELS_ARGS,
	HERMES_CONFIG_FILE,
	HERMES_MODELS_CACHE_FILE,
	PI_LIST_MODELS_ARGS,
	QWEN_SETTINGS_FILE,
	hermesModelList,
	parseDroidModelList,
	parsePiModelList,
	qwenModelList,
} from './cli-model-catalogs';
import {
	MODELS_REFRESHED_CHANNEL,
	type ModelsRefreshedPayload,
} from '../../shared/agentModelsRefresh';

const LOG_CONTEXT = '[AgentDetector]';

// Remote model discovery cache
const remoteModelCache = new Map<string, { models: string[]; timestamp: number }>();
const REMOTE_MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
export const SSH_MODEL_TIMEOUT_MS = 10000;

const REMOTE_FILE_START = '___MAESTRO_REMOTE_FILE_START___';
const REMOTE_FILE_END = '___MAESTRO_REMOTE_FILE_END___';

/** One file read off an SSH remote: the path the remote shell expanded, and its text. */
interface RemoteTextFile {
	path: string;
	text: string;
}

/**
 * Read text files off an SSH remote in one round trip.
 *
 * Each pattern is a shell word the REMOTE shell expands (`~`, `$VAR`, a glob),
 * so one pattern may name several files and the remote's own home and
 * environment decide where they are. A pattern that matches nothing, or names a
 * file that does not exist, contributes nothing.
 *
 * Fails soft by design: a timeout, a non-zero exit or an ssh failure returns
 * what it has (usually nothing) and logs, because every caller treats remote
 * files as an optional source next to a list that is usable without them.
 */
async function readRemoteTextFiles(
	sshRemote: SshRemoteConfig,
	patterns: readonly string[],
	what: string
): Promise<RemoteTextFile[]> {
	const script = `for f in ${patterns.join(' ')}; do [ -f "$f" ] || continue; echo "${REMOTE_FILE_START} $f"; cat "$f"; echo; echo "${REMOTE_FILE_END}"; done`;
	const remoteOptions: RemoteCommandOptions = {
		command: 'sh',
		args: ['-c', script],
		env: sshRemote.remoteEnv,
	};

	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const sshCommand = await buildSshCommand(sshRemote, remoteOptions);
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${what} read timed out`)), SSH_MODEL_TIMEOUT_MS);
		});
		const result = await Promise.race([execSshCommand(sshRemote, sshCommand), timeout]);
		if (result.exitCode !== 0) {
			logger.warn(
				`Reading ${what} on ${sshRemote.host} exited with ${result.exitCode}`,
				LOG_CONTEXT,
				{
					stderr: result.stderr,
				}
			);
			return [];
		}

		const files: RemoteTextFile[] = [];
		for (const block of result.stdout.split(REMOTE_FILE_START).slice(1)) {
			const newline = block.indexOf('\n');
			if (newline < 0) continue;
			const endIdx = block.indexOf(REMOTE_FILE_END, newline);
			files.push({
				path: block.slice(0, newline).trim(),
				text: (endIdx >= 0 ? block.slice(newline + 1, endIdx) : block.slice(newline + 1)).trim(),
			});
		}
		return files;
	} catch (error) {
		logger.warn(`Failed to read ${what} on ${sshRemote.host}`, LOG_CONTEXT, { error });
		return [];
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export interface OmpModelEntry {
	id?: string;
	selector?: string;
	contextWindow?: number;
}

export interface CodexCachedModel {
	slug?: string;
	visibility?: string;
	supported_reasoning_levels?: Array<{ effort?: string }>;
}

/**
 * Execute an SSH command with a bounded timeout, cleaning up the timer on settlement.
 */
export async function execSshWithTimeout(
	sshRemote: SshRemoteConfig,
	sshCommand: Awaited<ReturnType<typeof buildSshCommand>>,
	timeoutMs: number,
	timeoutMessage: string,
	execOptions?: Parameters<typeof execSshCommand>[2]
): ReturnType<typeof execSshCommand> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeoutPromise = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
	});
	try {
		return await Promise.race([execSshCommand(sshRemote, sshCommand, execOptions), timeoutPromise]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Parse `omp models --json` output into its raw entries and deduplicated model selectors.
 */
export function parseOmpModelsJson(rawStdout: string): {
	entries: OmpModelEntry[];
	models: string[];
} {
	const parsed = parseJsonWithBom<{ models?: OmpModelEntry[] }>(rawStdout);
	const entries = parsed.models ?? [];
	const seen = new Set<string>();
	const models: string[] = [];
	for (const entry of entries) {
		const modelId = entry.selector || entry.id;
		if (modelId && !seen.has(modelId)) {
			seen.add(modelId);
			models.push(modelId);
		}
	}
	return { entries, models };
}

/**
 * Read and parse Codex's `models_cache.json`, returning only visible model entries.
 * Returns null if the cache is absent, unreadable, or lacks a `models` array.
 */
export function readCodexModelsCacheFile(codexHome?: string): CodexCachedModel[] | null {
	const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
	const cachePath = path.join(home, 'models_cache.json');
	const cacheContent = fs.readFileSync(cachePath, 'utf8');
	const cache = parseJsonWithBom<{ models?: CodexCachedModel[] }>(cacheContent);
	if (!Array.isArray(cache.models)) return null;
	return cache.models.filter((m) => m.visibility !== 'hide');
}

/**
 * Read OpenCode config files from a remote SSH host and extract model IDs.
 *
 * Probes the same config paths OpenCode uses on POSIX systems, each as
 * opencode.json and opencode.jsonc:
 *   ~/.opencode/opencode.json(c), ~/.opencode.json, ~/.config/opencode/opencode.json(c)
 *
 * Returns unique model IDs in provider/model format.
 */
async function discoverModelsFromRemoteConfigs(sshRemote: SshRemoteConfig): Promise<string[]> {
	const files = await readRemoteTextFiles(
		sshRemote,
		withOpenCodeJsoncVariants([
			'~/.opencode/opencode.json',
			'~/.opencode.json',
			'${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json',
		]),
		'remote OpenCode configs'
	);

	const seen = new Set<string>();
	const models: string[] = [];
	for (const { text } of files) {
		if (!text) continue;
		const config = parseOpenCodeConfig(text);
		if (!config) continue;
		for (const modelId of extractModelsFromConfig(config)) {
			if (!seen.has(modelId)) {
				seen.add(modelId);
				models.push(modelId);
			}
		}
	}

	if (models.length > 0) {
		logger.info(
			`Extracted ${models.length} models from remote OpenCode configs on ${sshRemote.host}`,
			LOG_CONTEXT,
			{ models }
		);
	}
	return models;
}

/**
 * Claude Code's models on an SSH remote.
 *
 * Claude Code has no `models` subcommand, so the generic `<binary> models`
 * probe can only fail (or worse, read `models` as a prompt). Local discovery
 * assembles the list from the aliases plus the catalog the CLI caches; this is
 * the same list for the remote, with the catalog read from the REMOTE's config
 * dir (`$CLAUDE_CONFIG_DIR`, else `~/.claude`) and parsed by the same rules.
 * The aliases alone are always a usable list, so an unreachable remote or a
 * missing cache still offers them.
 */
async function discoverClaudeModelsRemote(sshRemote: SshRemoteConfig): Promise<string[]> {
	const catalogDir = `"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/${CLAUDE_CATALOG_SUBDIR.join('/')}`;
	const files = await readRemoteTextFiles(
		sshRemote,
		[`${catalogDir}/*.json`],
		'remote Claude model catalog'
	);
	const models = [...CLAUDE_MODEL_ALIASES];
	for (const id of claudeCatalogModelIds(
		files.map(({ path, text }) => ({ name: path.slice(path.lastIndexOf('/') + 1), text }))
	)) {
		if (!models.includes(id)) models.push(id);
	}
	return models;
}

/**
 * Codex's models on an SSH remote.
 *
 * Codex has no `models` subcommand: `codex models` reads `models` as a prompt
 * and, with no terminal on stdin, exits with an error, so the generic probe
 * always came back empty and the composer offered no models for a remote
 * Codex agent. Local discovery reads the catalogue the CLI keeps in
 * `$CODEX_HOME/models_cache.json`; this reads the REMOTE's copy and parses it
 * by the same rules. Empty when the file is missing or unreadable.
 */
async function discoverCodexModelsRemote(sshRemote: SshRemoteConfig): Promise<string[]> {
	const files = await readRemoteTextFiles(
		sshRemote,
		['"${CODEX_HOME:-$HOME/.codex}"/models_cache.json'],
		'remote Codex model catalog'
	);
	for (const { text } of files) {
		const catalog = parseCodexModelsCache(text);
		if (catalog) return catalog.map((model) => model.id);
	}
	return [];
}

/**
 * The command each CLI lists its models with, the same one local discovery
 * runs. Only these are asked over ssh: any other CLI would read a bare word
 * like `models` as a prompt and run a turn on the remote.
 */
const REMOTE_MODEL_LIST_ARGS: Readonly<Record<string, readonly string[]>> = {
	opencode: ['models'],
	kilo: ['models'],
	omp: ['models', '--json'],
	antigravity: ['models'],
	pi: PI_LIST_MODELS_ARGS,
	'factory-droid': DROID_LIST_MODELS_ARGS,
};

/**
 * Qwen Code's or Hermes' models on an SSH remote: the same files local
 * discovery reads, from the remote's own `$QWEN_HOME` / `$HERMES_HOME`, parsed
 * by the same rules. Neither CLI has a listing command.
 */
async function discoverFileModelsRemote(
	agentId: 'qwen3-coder' | 'hermes',
	sshRemote: SshRemoteConfig
): Promise<string[]> {
	if (agentId === 'qwen3-coder') {
		const files = await readRemoteTextFiles(
			sshRemote,
			[`"\${QWEN_HOME:-$HOME/.qwen}"/${QWEN_SETTINGS_FILE}`],
			'remote Qwen Code settings'
		);
		return qwenModelList(files[0]?.text ?? null);
	}
	const files = await readRemoteTextFiles(
		sshRemote,
		[
			`"\${HERMES_HOME:-$HOME/.hermes}"/${HERMES_CONFIG_FILE}`,
			`"\${HERMES_HOME:-$HOME/.hermes}"/${HERMES_MODELS_CACHE_FILE}`,
		],
		'remote Hermes config'
	);
	const textOf = (name: string): string | null =>
		files.find(({ path }) => path.endsWith(`/${name}`))?.text ?? null;
	return hermesModelList(textOf(HERMES_CONFIG_FILE), textOf(HERMES_MODELS_CACHE_FILE));
}

/**
 * Read the Grok `models_cache.json` of an account on an SSH remote, parsed by
 * the same rules as this machine's (`parseGrokModelsCache`, which keeps only
 * ids, windows and efforts; the file's credentials never leave memory).
 *
 * `grokHome` is the agent's own `GROK_HOME` when its settings name one, so an
 * agent on a second account lists that account's models. Without one the
 * remote's own `GROK_HOME`, else `~/.grok`, is read. Null when the file is
 * missing, malformed or unreachable.
 */
export async function readRemoteGrokModelsCache(
	sshRemote: SshRemoteConfig,
	grokHome: string | undefined
): Promise<GrokModelsCacheRead | null> {
	const dir = grokHome?.trim()
		? shellEscapeRemotePath(grokHome.trim())
		: '"${GROK_HOME:-$HOME/.grok}"';
	const files = await readRemoteTextFiles(
		sshRemote,
		[`${dir}/models_cache.json`],
		'remote Grok model catalog'
	);
	return files.length > 0 ? parseGrokModelsCache(files[0].text) : null;
}

/**
 * Copilot CLI's models for an agent on an SSH remote.
 *
 * Copilot has no `models` subcommand either, so the generic probe came back
 * empty. The catalogue is the same models.dev list local discovery uses (a
 * network read, not a host fact); only the configured model is the remote's,
 * read from its `config.json`.
 */
async function discoverCopilotModelsRemote(sshRemote: SshRemoteConfig): Promise<string[]> {
	const [apiModels, files] = await Promise.all([
		fetchCopilotModelsFromApi(),
		readRemoteTextFiles(
			sshRemote,
			[`"\${COPILOT_CONFIG_DIR:-$HOME/.copilot}"/${COPILOT_CONFIG_FILE}`],
			'remote Copilot CLI config'
		),
	]);
	const userModel = files.map(({ text }) => parseCopilotConfiguredModel(text)).find(Boolean);
	return copilotModelList(apiModels, userModel ?? null);
}

/**
 * Discover available models for an agent on a remote SSH host, by the same
 * route local discovery takes: the CLI's own listing command over SSH
 * (`REMOTE_MODEL_LIST_ARGS`), or the files the CLI keeps on the remote.
 * Returns an empty array on timeout, non-zero exit, or unknown agent.
 * Throws on unexpected errors (e.g., SSH config issues, parsing bugs).
 */
export async function discoverModelsRemote(
	agentId: string,
	sshRemote: SshRemoteConfig,
	forceRefresh: boolean
): Promise<string[]> {
	const cacheKey = `${agentId}:${sshRemote.id}`;

	// Check cache unless force refresh
	if (!forceRefresh) {
		const cached = remoteModelCache.get(cacheKey);
		if (cached && Date.now() - cached.timestamp < REMOTE_MODEL_CACHE_TTL_MS) {
			logger.info(`Using cached remote models for ${agentId} on ${sshRemote.host}`, LOG_CONTEXT);
			return cached.models;
		}
	}

	if (agentId === 'claude-code') {
		const models = await discoverClaudeModelsRemote(sshRemote);
		logger.info(
			`Discovered ${models.length} models for Claude Code on remote ${sshRemote.host}`,
			LOG_CONTEXT
		);
		remoteModelCache.set(cacheKey, { models, timestamp: Date.now() });
		return models;
	}

	if (
		agentId === 'codex' ||
		agentId === 'copilot-cli' ||
		agentId === 'qwen3-coder' ||
		agentId === 'hermes'
	) {
		const models =
			agentId === 'codex'
				? await discoverCodexModelsRemote(sshRemote)
				: agentId === 'copilot-cli'
					? await discoverCopilotModelsRemote(sshRemote)
					: await discoverFileModelsRemote(agentId, sshRemote);
		logger.info(
			`Discovered ${models.length} models for ${agentId} on remote ${sshRemote.host}`,
			LOG_CONTEXT
		);
		// An empty read is usually a transient ssh failure or a catalogue Codex
		// has not written yet; caching it would hide the list for the whole TTL.
		if (models.length > 0) remoteModelCache.set(cacheKey, { models, timestamp: Date.now() });
		return models;
	}

	// Only CLIs with a real listing command are asked, the same command local
	// discovery runs. Any other CLI would read the word as a prompt and run a
	// turn over ssh, so it lists nothing here, as it does locally.
	const listArgs = REMOTE_MODEL_LIST_ARGS[agentId];
	if (!listArgs) {
		logger.debug(`No remote model discovery for ${agentId}`, LOG_CONTEXT);
		return [];
	}

	// Look up the agent's binary name
	const agentDef = AGENT_DEFINITIONS.find((a) => a.id === agentId);
	if (!agentDef) {
		logger.warn(`Unknown agent for remote model discovery: ${agentId}`, LOG_CONTEXT);
		return [];
	}

	const remoteOptions: RemoteCommandOptions = {
		command: agentDef.binaryName,
		args: [...listArgs],
		env: sshRemote.remoteEnv,
	};

	try {
		const sshCommand = await buildSshCommand(sshRemote, remoteOptions);
		logger.info(
			`Discovering models for "${agentDef.name}" on remote ${sshRemote.host}`,
			LOG_CONTEXT
		);

		// Execute with timeout matching detectAgentsRemote pattern
		const result = await execSshWithTimeout(
			sshRemote,
			sshCommand,
			SSH_MODEL_TIMEOUT_MS,
			`SSH model discovery timed out after ${SSH_MODEL_TIMEOUT_MS / 1000}s`
		);

		// Pi prints its table to stderr and Droid its help to both streams, so
		// both are parsed, and a listing counts even when the CLI exits non-zero.
		if (agentId === 'pi' || agentId === 'factory-droid') {
			const output = stripAnsi(`${result.stdout}\n${result.stderr}`);
			const models = agentId === 'pi' ? parsePiModelList(output) : parseDroidModelList(output);
			if (models.length === 0 && result.exitCode !== 0) {
				logger.warn(
					`Remote model discovery for "${agentDef.name}" exited with code ${result.exitCode}`,
					LOG_CONTEXT,
					{ stderr: result.stderr }
				);
				return [];
			}
			logger.info(
				`Discovered ${models.length} models for "${agentDef.name}" on remote ${sshRemote.host}`,
				LOG_CONTEXT
			);
			if (models.length > 0) remoteModelCache.set(cacheKey, { models, timestamp: Date.now() });
			return models;
		}

		if (result.exitCode !== 0) {
			logger.warn(
				`Remote model discovery for "${agentDef.name}" exited with code ${result.exitCode}`,
				LOG_CONTEXT,
				{ stderr: result.stderr }
			);
			return [];
		}

		const seen = new Set<string>();
		const models: string[] = [];
		const sanitizedStdout = stripAnsi(result.stdout);

		if (agentId === 'omp') {
			// `omp models` prints a human table; the machine-readable form is
			// `omp models --json` -> { models: [{ selector, id, ... }] }. Use the
			// provider-qualified selector, mirroring the local discovery path so the
			// remote picker is not filled with table headings/box rows.
			try {
				for (const modelId of parseOmpModelsJson(sanitizedStdout).models) {
					if (!seen.has(modelId)) {
						seen.add(modelId);
						models.push(modelId);
					}
				}
			} catch (parseError) {
				logger.warn('Failed to parse remote omp models --json output', LOG_CONTEXT, {
					error: parseError,
				});
			}
		} else if (agentId === 'antigravity') {
			// `agy models` prints `<id>\t<label>` under a heading; take the base ids,
			// the same list the local picker shows (effort is its own axis).
			for (const modelId of parseAntigravityModelList(sanitizedStdout).models) {
				if (!seen.has(modelId)) {
					seen.add(modelId);
					models.push(modelId);
				}
			}
		} else {
			// Source 1: CLI-discovered models (one per line)
			const cliModels = sanitizedStdout
				.split('\n')
				.map((l) => l.trim())
				.filter((l) => l.length > 0);
			for (const m of cliModels) {
				if (!seen.has(m)) {
					seen.add(m);
					models.push(m);
				}
			}
		}

		// Source 2: Remote opencode.json config files (OpenCode only)
		if (agentId === 'opencode') {
			const configModels = await discoverModelsFromRemoteConfigs(sshRemote);
			for (const m of configModels) {
				if (!seen.has(m)) {
					seen.add(m);
					models.push(m);
				}
			}
		}

		logger.info(
			`Discovered ${models.length} models for "${agentDef.name}" on remote ${sshRemote.host}`,
			LOG_CONTEXT
		);

		// Cache the result
		remoteModelCache.set(cacheKey, { models, timestamp: Date.now() });

		return models;
	} catch (error) {
		// Timeout is an expected SSH failure - return empty gracefully
		if (error instanceof Error && error.message.includes('SSH model discovery timed out')) {
			logger.warn(
				`Timed out discovering models for "${agentDef.name}" on ${sshRemote.host}`,
				LOG_CONTEXT
			);
			return [];
		}
		// Unexpected errors should propagate to withIpcErrorLogging / Sentry
		throw error;
	}
}

type ModelsRefreshedBroadcaster = (channel: string, payload: ModelsRefreshedPayload) => void;
let broadcaster: ModelsRefreshedBroadcaster | undefined;

/**
 * Install the transport for the refreshed-models broadcast, normally the app's
 * `safeSend` (every window plus web-desktop clients). Before it is set, a
 * forced discovery still returns its list; nothing else hears about it.
 */
export function setModelsRefreshedBroadcaster(next: ModelsRefreshedBroadcaster | undefined): void {
	broadcaster = next;
}

export interface DiscoverAgentModelsDeps {
	getAgentDetector: () => AgentDetector | null;
	/** Resolve an SSH remote by id; undefined when it does not exist. */
	getSshRemote: (sshRemoteId: string) => SshRemoteConfig | undefined;
}

export interface DiscoverAgentModelsOptions {
	agentId: string;
	/** Bypass the cache and re-run discovery, then broadcast the result. */
	forceRefresh?: boolean;
	/** Discover on this SSH remote instead of this machine. */
	sshRemoteId?: string;
}

/**
 * Discover the models an agent offers. Throws when the SSH remote does not
 * exist or the agent detector is not ready, since an empty list there would
 * read as "this agent has no models" rather than as the failure it is.
 */
export async function discoverAgentModels(
	deps: DiscoverAgentModelsDeps,
	{ agentId, forceRefresh = false, sshRemoteId }: DiscoverAgentModelsOptions
): Promise<string[]> {
	logger.info(`Discovering models for agent: ${agentId}`, LOG_CONTEXT, {
		forceRefresh,
		sshRemoteId,
	});

	let models: string[];
	if (sshRemoteId) {
		const sshConfig = deps.getSshRemote(sshRemoteId);
		if (!sshConfig) {
			throw new Error(`SSH remote not found: ${sshRemoteId}`);
		}
		models = await discoverModelsRemote(agentId, sshConfig, forceRefresh);
	} else {
		const agentDetector = deps.getAgentDetector();
		if (!agentDetector) {
			throw new Error('Agent detector not available');
		}
		models = await agentDetector.discoverModels(agentId, forceRefresh);
	}

	if (forceRefresh && broadcaster) {
		try {
			broadcaster(MODELS_REFRESHED_CHANNEL, {
				agentId,
				sshRemoteId: sshRemoteId ?? null,
				models,
			});
		} catch (error) {
			// A window tearing down must not turn a good discovery into a failure.
			logger.debug('Failed to broadcast refreshed models', LOG_CONTEXT, { error: String(error) });
		}
	}
	return models;
}
