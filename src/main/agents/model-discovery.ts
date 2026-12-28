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
import type { AgentDetector } from './detector';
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
import { observedSessionOf, type CapabilityAgent } from '../../shared/acp/capabilities';
import {
	ACP_MODELS_REFRESH_MESSAGE,
	MODELS_REFRESHED_CHANNEL,
	type ModelsRefreshedPayload,
} from '../../shared/agentModelsRefresh';

const LOG_CONTEXT = '[AgentDetector]';

// Remote model discovery cache
const remoteModelCache = new Map<string, { models: string[]; timestamp: number }>();
const REMOTE_MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
export const SSH_MODEL_TIMEOUT_MS = 10000;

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
export function parseCodexModelsCache(codexHome?: string): CodexCachedModel[] | null {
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
 * Uses a single SSH command with a shell script that cats each file, avoiding
 * multiple round-trips. Returns unique model IDs in provider/model format.
 */
async function discoverModelsFromRemoteConfigs(sshRemote: SshRemoteConfig): Promise<string[]> {
	// Shell script that probes each config path and prints its content with delimiters.
	// We use a delimiter so we can split multiple config files from a single stdout.
	const configPaths = withOpenCodeJsoncVariants([
		'~/.opencode/opencode.json',
		'~/.opencode.json',
		'${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json',
	]);

	// Build a script that cats each config file if it exists
	const catScript = configPaths
		.map(
			(p) =>
				`if [ -f ${p} ]; then echo "___OPENCODE_CONFIG_START___"; cat ${p}; echo "___OPENCODE_CONFIG_END___"; fi`
		)
		.join('; ');

	const remoteOptions: RemoteCommandOptions = {
		command: 'sh',
		args: ['-c', catScript],
		env: sshRemote.remoteEnv,
	};

	try {
		const sshCommand = await buildSshCommand(sshRemote, remoteOptions);
		const result = await execSshWithTimeout(
			sshRemote,
			sshCommand,
			SSH_MODEL_TIMEOUT_MS,
			'SSH config read timed out'
		);

		if (result.exitCode !== 0 || !result.stdout.includes('___OPENCODE_CONFIG_START___')) {
			return [];
		}

		// Parse delimited config blocks from stdout
		const seen = new Set<string>();
		const models: string[] = [];
		const blocks = result.stdout.split('___OPENCODE_CONFIG_START___').slice(1);

		for (const block of blocks) {
			const endIdx = block.indexOf('___OPENCODE_CONFIG_END___');
			const jsonStr = endIdx >= 0 ? block.slice(0, endIdx).trim() : block.trim();
			if (!jsonStr) continue;

			const config = parseOpenCodeConfig(jsonStr);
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
	} catch (error) {
		if (error instanceof Error && error.message.includes('timed out')) {
			logger.warn(`Timed out reading remote OpenCode configs on ${sshRemote.host}`, LOG_CONTEXT);
			return [];
		}
		// Non-fatal: config reading failure shouldn't block CLI-based discovery
		logger.warn(`Failed to read remote OpenCode configs on ${sshRemote.host}`, LOG_CONTEXT, {
			error,
		});
		return [];
	}
}

/**
 * Discover available models for an agent on a remote SSH host.
 * Uses the agent's `models` subcommand over SSH, supplemented by models
 * from remote opencode.json config files for OpenCode agents.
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

	// Look up the agent's binary name
	const agentDef = AGENT_DEFINITIONS.find((a) => a.id === agentId);
	if (!agentDef) {
		logger.warn(`Unknown agent for remote model discovery: ${agentId}`, LOG_CONTEXT);
		return [];
	}

	const remoteOptions: RemoteCommandOptions = {
		command: agentDef.binaryName,
		args: agentId === 'omp' ? ['models', '--json'] : ['models'],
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
	/** The agent itself. `acp` needs it: each ACP agent runs a program with its own models. */
	agent?: CapabilityAgent;
}

/**
 * The models an ACP agent offered in its last session, kept per launch identity. Only an
 * open session shows them, so there is nothing to run here and nothing to refresh.
 */
function acpAgentModels(agent: CapabilityAgent | undefined, forceRefresh: boolean): string[] {
	if (agent?.toolType !== 'acp') {
		throw new Error('Each ACP agent has its own models. Name the agent whose models you want.');
	}
	if (forceRefresh) throw new Error(ACP_MODELS_REFRESH_MESSAGE);
	return [...(observedSessionOf(agent)?.models ?? [])];
}

/**
 * Discover the models an agent offers. Throws when the SSH remote does not
 * exist or the agent detector is not ready, since an empty list there would
 * read as "this agent has no models" rather than as the failure it is.
 */
export async function discoverAgentModels(
	deps: DiscoverAgentModelsDeps,
	{ agentId, forceRefresh = false, sshRemoteId, agent }: DiscoverAgentModelsOptions
): Promise<string[]> {
	if (agentId === 'acp') return acpAgentModels(agent, forceRefresh);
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
