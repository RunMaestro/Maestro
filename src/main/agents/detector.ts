/**
 * Agent Detection and Configuration Manager
 *
 * Responsibilities:
 * - Detects installed agents via file system probing and PATH resolution
 * - Manages agent configuration and capability metadata
 * - Caches detection results for performance
 * - Discovers available models for agents that support model selection
 *
 * Model Discovery:
 * - Model lists are cached for 5 minutes (configurable) to balance freshness and performance
 * - Each agent implements its own model discovery command
 * - Cache can be manually cleared or bypassed with forceRefresh flag
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { execFileNoThrow } from '../utils/execFile';
import { logger } from '../utils/logger';
import {
	copilotModelList,
	fetchCopilotModelsFromApi,
	readCopilotConfiguredModel,
} from './copilot-model-catalog';
import {
	CLI_MODEL_LIST_TIMEOUT_MS,
	DROID_LIST_MODELS_ARGS,
	PI_LIST_MODELS_ARGS,
	parseDroidModelList,
	parsePiModelList,
	readHermesModelList,
	readQwenModelList,
} from './cli-model-catalogs';
import { captureException } from '../utils/sentry';
import { getAgentCapabilities } from './capabilities';
import {
	checkBinaryExists,
	checkCustomPath,
	findAllBinaryPaths,
	getExpandedEnv,
	type BinaryDetectionResult,
	type BinaryLookupAttempt,
} from './path-prober';
import { AGENT_DEFINITIONS, type AgentConfig } from './definitions';
import { resolveConfigDirKeyFromEnv } from './claudeSpawnCore';
import { discoverModelsFromLocalConfigs } from './opencode-config';
import {
	CLAUDE_CATALOG_SUBDIR,
	CLAUDE_MODEL_ALIASES,
	claudeCatalogModelIds,
	isClaudeModelId,
	isClaudeCatalogFileName,
	type ClaudeCatalogFileText,
} from './claude-model-catalog';
import { clearOpenCodeEffortCache, getOpenCodeEffortSupport } from './opencode-effort';
import { hasPerModelEffort } from '../../shared/opencodeModelVariant';
import { isWindows } from '../../shared/platformDetection';
import { parseJsonWithBom } from '../../shared/jsonUtils';
import {
	parseCodexModelsCache,
	staleTierModels,
	type HarnessCatalogModel,
} from '../../shared/modelTiers';
import { parseOmpModelsJson, readCodexModelsCacheFile } from './model-discovery';
import { capabilitySnapshots } from './capability-snapshot';
import {
	setOmpModelCatalog,
	computeOmpCatalogKey,
	primeOmpModelCatalog,
	buildOmpPrimeEnv,
} from './omp-model-catalog';
import { isBlankEnvValue } from '../../shared/agentEnvironment';
import { getAgentInstallCommand } from '../../shared/agentInstall';
import { detectCompanionApp } from './companion-apps';
import { resolveAgentAccountDir } from '../../shared/agentAccountDir';
import { resolveAgentAccountKey } from '../../shared/providerProfiles';
import { canonicalJson } from '../../shared/canonicalJson';
import type { AgentDiscoveryResult } from '../../shared/types';
import type { GrokAcpConfigurationObservation } from '../../shared/maestro-lib/grok/acp-turn';
import type { TurnProcessSpec } from '../../shared/maestro-lib/run/start-turn';
import {
	buildAgentEnvironment,
	type BuildAgentEnvironmentOptions,
} from '../../shared/maestro-lib/launch/env';
import type { SshLaunchTarget } from '../../shared/maestro-lib/launch/ssh-remote-resolver';
import {
	antigravityEffortUnion,
	parseAntigravityModelList,
	type AntigravityModelCatalog,
} from '../../shared/antigravityModels';

const LOG_CONTEXT = 'AgentDetector';

/** A record's own entry, never one inherited from `Object.prototype`. */
function ownEntry<T>(record: Record<string, T>, key: string): T | undefined {
	return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/**
 * The menu a Grok `models_cache.json` read gives when nothing better is known:
 * its models, or the efforts it lists for `model`. Undefined when the cache
 * says nothing for the question (no cache, or no model named for an effort).
 * Local discovery without a live observation and SSH remote discovery both
 * answer from this.
 */
export function grokCacheOptions(
	cache: GrokModelsCacheRead | null,
	isModel: boolean,
	model: string | undefined
): string[] | undefined {
	if (!cache) return undefined;
	if (isModel) return cache.models;
	return model ? ownEntry(cache.efforts, model) : undefined;
}

/** What Maestro takes from Grok's own `$GROK_HOME/models_cache.json`. */
export interface GrokModelsCacheRead {
	/** Visible model ids, in the order the cache lists them. */
	models: string[];
	/** Context window in tokens by model id, for models that report one. */
	contextWindows: Record<string, number>;
	/** Reasoning-effort values by model id, for models that support effort. */
	efforts: Record<string, string[]>;
}

/**
 * Read the model catalog the Grok binary maintains in its account directory.
 * Only model ids, `info.context_window` and `info.reasoning_efforts[].value`
 * are taken: the file also carries `identity`, `auth_method`, `origin`, and a
 * per-model `api_key`, `env_key` and `api_base_url`, none of which may leave it.
 * Returns null when the file is absent, malformed, or lists no visible model.
 */
export function readGrokModelsCache(accountDir: string): GrokModelsCacheRead | null {
	let text: string;
	try {
		text = fs.readFileSync(path.join(accountDir, 'models_cache.json'), 'utf8');
	} catch {
		logger.debug('Grok models_cache.json unavailable or malformed', LOG_CONTEXT);
		return null;
	}
	return parseGrokModelsCache(text);
}

/**
 * Parse the text of a Grok `models_cache.json`, wherever it was read (this
 * machine's disk, or an SSH remote's through {@link probeRemoteGrokContextWindows}).
 * Takes the same fields as {@link readGrokModelsCache}; null when malformed.
 */
export function parseGrokModelsCache(text: string): GrokModelsCacheRead | null {
	try {
		const cache = parseJsonWithBom<{ models?: unknown }>(text);
		const entries = cache?.models;
		if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
			throw new Error('models_cache.json has no models map');
		}
		const models: string[] = [];
		const windows: Array<[string, number]> = [];
		const efforts: Array<[string, string[]]> = [];
		for (const [id, entry] of Object.entries(entries as Record<string, unknown>)) {
			const info = (entry as { info?: Record<string, unknown> } | null)?.info;
			if (!id.trim() || !info || typeof info !== 'object' || info.hidden === true) continue;
			models.push(id);
			const window = info.context_window;
			if (typeof window === 'number' && Number.isSafeInteger(window) && window > 0) {
				windows.push([id, window]);
			}
			if (info.supports_reasoning_effort !== false && Array.isArray(info.reasoning_efforts)) {
				const values = info.reasoning_efforts
					.map((effort) => (effort as { value?: unknown } | null)?.value)
					.filter((value): value is string => typeof value === 'string' && value.trim() !== '');
				if (values.length > 0) efforts.push([id, [...new Set(values)]]);
			}
		}
		if (models.length === 0) throw new Error('models_cache.json lists no visible model');
		return {
			models,
			contextWindows: Object.fromEntries(windows),
			efforts: Object.fromEntries(efforts),
		};
	} catch {
		logger.debug('Grok models_cache.json unavailable or malformed', LOG_CONTEXT);
		return null;
	}
}

/**
 * Keep a Grok snapshot's per-account windows in step with the account's
 * models_cache.json: replace that account's entry, or drop it when the cache
 * is absent, malformed or reports no window, so the gauge goes unknown rather
 * than keeping a stale size. Only a snapshot already marked ok is patched;
 * detection owns the readiness status. `remoteId` names the SSH remote whose
 * snapshot holds the account (absent for this machine), so a remote or hosted
 * agent's gauge reads the windows its own machine's account reported.
 */
export function recordGrokAccountContextWindows(
	accountKey: string | null,
	read: GrokModelsCacheRead | null,
	options: { selectedModel?: string; observedDefaultModel?: string; remoteId?: string } = {}
): void {
	const { selectedModel, observedDefaultModel, remoteId } = options;
	const previous = capabilitySnapshots.get('grok', remoteId);
	if (!accountKey || previous?.status !== 'ok') return;
	const all = { ...previous.accountModelContextWindows };
	const before = ownEntry(all, accountKey);
	const defaultModel =
		observedDefaultModel?.trim() || (selectedModel?.trim() ? before?.defaultModel : undefined);
	if (read && Object.keys(read.contextWindows).length > 0) {
		all[accountKey] = { windows: read.contextWindows, ...(defaultModel ? { defaultModel } : {}) };
	} else {
		delete all[accountKey];
	}
	if (canonicalJson(before ?? null) === canonicalJson(ownEntry(all, accountKey) ?? null)) return;
	capabilitySnapshots.markOk(
		'grok',
		{ accountModelContextWindows: Object.keys(all).length > 0 ? all : undefined },
		remoteId
	);
}

// ============ Codex model discovery ============

/**
 * The listed models of `~/.codex/models_cache.json` (the file the Codex CLI
 * maintains), with the description and priority it states for each. `null`
 * when the file is missing or unreadable: a fresh install has not written it.
 */
function readCodexModelCatalog(): HarnessCatalogModel[] | null {
	let cacheContent: string;
	try {
		const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
		cacheContent = fs.readFileSync(path.join(codexHome, 'models_cache.json'), 'utf8');
	} catch {
		logger.debug('Could not read Codex models_cache.json for model discovery', LOG_CONTEXT);
		return null;
	}
	const catalog = parseCodexModelsCache(cacheContent);
	if (!catalog) logger.debug('Codex models_cache.json lists no models array', LOG_CONTEXT);
	return catalog;
}

// ============ Claude Code model discovery ============

interface ClaudeConfigFile {
	projects?: Record<string, { lastModelUsage?: Record<string, unknown> }>;
}

interface ClaudeStatsCacheFile {
	modelUsage?: Record<string, unknown>;
}

/**
 * The Claude Code state directory this machine's CLI actually writes to:
 * `$CLAUDE_CONFIG_DIR` when set, `~/.claude` otherwise.
 *
 * Maestro supports several Claude accounts at once by pointing agents at
 * different config dirs, so discovery that hardcoded `~/.claude` would offer
 * one account's models while the agent runs as another.
 *
 * `resolveConfigDirKeyFromEnv` is the canonical resolver - the spawner, the
 * usage sampler and the CLI all key off it - but a blank `CLAUDE_CONFIG_DIR`
 * survives its `??` and resolves to the process cwd, which is nobody's account.
 * `isBlankEnvValue` is the codebase's existing answer to set-but-empty, so a
 * blank value is folded back to unset before the resolver sees it.
 */
function resolveClaudeConfigDir(): string {
	return resolveConfigDirKeyFromEnv(hasExplicitClaudeConfigDir() ? process.env : {});
}

/** Whether `CLAUDE_CONFIG_DIR` is set to something that actually names a directory. */
function hasExplicitClaudeConfigDir(): boolean {
	const value = process.env.CLAUDE_CONFIG_DIR;
	return typeof value === 'string' && !isBlankEnvValue(value);
}

/**
 * Where the CLI keeps `.claude.json`.
 *
 * By default it sits *beside* `~/.claude`, not inside it. With
 * `CLAUDE_CONFIG_DIR` set, the CLI writes it inside that directory instead.
 */
function resolveClaudeConfigJsonPath(): string {
	return hasExplicitClaudeConfigDir()
		? path.join(resolveClaudeConfigDir(), '.claude.json')
		: path.join(os.homedir(), '.claude.json');
}

/**
 * Model IDs from the CLI's cached model catalog.
 *
 * This is the list Claude Code's own `/model` picker renders. Anthropic
 * publishes the catalog and the CLI refreshes it on its own schedule, so new
 * models reach the dropdown without a Maestro release.
 *
 * Every `.json` in the directory is a candidate: the file naming has already
 * changed once (`published-<hash>.json` -> `<uuid>-<hash>-cc.json`) between two
 * patch releases, so the name is not a contract. Only `published-floor.json` is
 * reliably an index rather than a catalog. Files belonging to another surface
 * are discarded by the surface check, not by their name.
 *
 * Returns an empty list when the cache is missing or unreadable - it is written
 * lazily, so a fresh install legitimately has none.
 */
function readClaudeCatalogModelIds(): string[] {
	const dir = path.join(resolveClaudeConfigDir(), ...CLAUDE_CATALOG_SUBDIR);
	let entries: string[];
	try {
		entries = fs.readdirSync(dir).filter(isClaudeCatalogFileName);
	} catch {
		logger.debug('No Claude model catalog cache for model discovery', LOG_CONTEXT);
		return [];
	}

	const files: ClaudeCatalogFileText[] = [];
	for (const name of entries) {
		try {
			files.push({ name, text: fs.readFileSync(path.join(dir, name), 'utf8') });
		} catch {
			logger.debug(`Could not read Claude model catalog ${name}`, LOG_CONTEXT);
		}
	}
	return claudeCatalogModelIds(files);
}

/**
 * Model IDs this user has actually run, across every project.
 *
 * Read from `.claude.json`, where the CLI records per-project usage as
 * `projects.<cwd>.lastModelUsage`. This is what surfaces a model the published
 * catalog does not list - preview and limited-access models - once it has been
 * used at least once. Models that ran from a model source are left out
 * (`isClaudeModelId`).
 */
function readClaudeUsedModelIds(): string[] {
	const ids: string[] = [];
	try {
		const config = parseJsonWithBom<ClaudeConfigFile>(
			fs.readFileSync(resolveClaudeConfigJsonPath(), 'utf8')
		);
		for (const project of Object.values(config.projects ?? {})) {
			for (const modelId of Object.keys(project?.lastModelUsage ?? {})) {
				if (isClaudeModelId(modelId) && !ids.includes(modelId)) {
					ids.push(modelId);
				}
			}
		}
	} catch {
		// Absent on a fresh install, and unreadable is not worth failing over.
		logger.debug('Could not read .claude.json for model discovery', LOG_CONTEXT);
	}
	return ids;
}

/**
 * Model IDs from the legacy `stats-cache.json`.
 *
 * Current Claude Code does not write this file here any more - the path moved
 * under the CLI's XDG state directory - which is why it had stopped
 * contributing anything. Machines that ran an older build still have it, and on
 * those it is the only record of what they used, so it stays as a third
 * fail-soft source. Absent is the ordinary case and costs one failed read.
 */
function readClaudeStatsCacheModelIds(): string[] {
	const ids: string[] = [];
	try {
		const stats = parseJsonWithBom<ClaudeStatsCacheFile>(
			fs.readFileSync(path.join(resolveClaudeConfigDir(), 'stats-cache.json'), 'utf8')
		);
		for (const modelId of Object.keys(stats.modelUsage ?? {})) {
			if (isClaudeModelId(modelId) && !ids.includes(modelId)) {
				ids.push(modelId);
			}
		}
	} catch {
		// Expected on any machine that never ran a CLI build that wrote it here.
		logger.debug('Could not read Claude stats-cache.json for model discovery', LOG_CONTEXT);
	}
	return ids;
}
// ============ Agent Detector Class ============

/** Default cache TTL: 5 minutes (model lists don't change frequently) */
const DEFAULT_MODEL_CACHE_TTL_MS = 5 * 60 * 1000;

/** Host-selected context, never inferred from another account's native cache. */
export interface ModelDiscoveryContext {
	environment: BuildAgentEnvironmentOptions;
	cwd: string;
	customPath?: string;
	/** Remote discovery belongs to the remote host; this detector is local. */
	target: SshLaunchTarget;
	/** Keep an explicit selection even when discovery is unavailable. */
	model?: string;
	effort?: string;
	/**
	 * Host-owned revision covering file-based auth, endpoint and project config.
	 * An owned ACP observation port must supply one when the caller cannot.
	 */
	configGeneration?: string;
	/** Host-owned cancellation; never serialize an AbortSignal over IPC. */
	signal?: AbortSignal;
}

export interface AgentDetectorDeps {
	/** Provider-settings context when no individual agent was selected. */
	modelDiscoveryContext?: (agentId: string) => ModelDiscoveryContext | undefined;
	/**
	 * Read only, no spawn/RPC: the host returns a current owned-process observation
	 * for this exact selection, or undefined. It owns auth/config-file invalidation,
	 * actual executable/version and local account/host identity. Never persist/log
	 * the launch environment; return the actual launch receipt, not echoed input.
	 * Production wiring belongs to the route owner, not the renderer or detector.
	 */
	grokAcpObservation?: (
		selection: Pick<TurnProcessSpec, 'command' | 'env' | 'cwd'> & { model?: string }
	) =>
		| {
				launch: Pick<TurnProcessSpec, 'command' | 'env' | 'cwd'>;
				agentVersion: string;
				configGeneration: string;
				observation: GrokAcpConfigurationObservation;
		  }
		| undefined;
}

export class AgentDetector {
	private cachedAgents: AgentConfig[] | null = null;
	private detectionInProgress: Promise<AgentConfig[]> | null = null;
	private singleAgentCache: Map<string, AgentConfig> = new Map();
	private singleAgentInProgress: Map<string, Promise<AgentConfig>> = new Map();
	/** Bumped whenever customPaths or caches are invalidated so stale in-flight probes cannot publish. */
	private detectionGeneration = 0;
	private customPaths: Record<string, string> = {};
	// The which/where lookup each agent's last detection ran, keyed by agent id.
	// Lets a refresh diagnostic report what detection searched instead of
	// re-running a second lookup against a different PATH.
	private lookupAttempts: Map<string, BinaryLookupAttempt> = new Map();
	// Model discovery: provider ID, or Grok's ephemeral selected-context key.
	private modelCache: Map<string, { models: string[]; timestamp: number }> = new Map();
	// Cache for config option discovery: "agentId:optionKey" -> { options, timestamp }
	private configOptionCache: Map<string, { options: string[]; timestamp: number }> = new Map();
	/** The last `agy models` read, so effort discovery reuses it instead of a second probe. */
	private antigravityCatalog: { catalog: AntigravityModelCatalog; timestamp: number } | null = null;
	/** Bumped by every Antigravity cache clear; a read started before it may not write after. */
	private antigravityGeneration = 0;
	/** The one `agy models` read in flight, shared by the model and effort menus. */
	private antigravityRead: Promise<AntigravityModelCatalog | null> | null = null;
	// Configurable cache TTL (useful for testing or different environments)
	private readonly modelCacheTtlMs: number;
	private readonly deps: AgentDetectorDeps;

	/**
	 * Create an AgentDetector instance
	 * @param modelCacheTtlMs - Model cache TTL in milliseconds (default: 5 minutes)
	 * @param deps - Grok selected-context discovery: the provider-settings context and the owned ACP observation
	 */
	constructor(modelCacheTtlMs: number = DEFAULT_MODEL_CACHE_TTL_MS, deps: AgentDetectorDeps = {}) {
		this.modelCacheTtlMs = modelCacheTtlMs;
		this.deps = deps;
	}

	/**
	 * Set custom paths for agents (from user configuration)
	 */
	setCustomPaths(paths: Record<string, string>): void {
		this.customPaths = paths;
		// Invalidate both completed caches and in-flight probes so a probe started
		// before the edit cannot overwrite caches or be joined by post-edit callers.
		this.detectionGeneration++;
		this.cachedAgents = null;
		this.detectionInProgress = null;
		this.singleAgentCache.clear();
		this.singleAgentInProgress.clear();
		this.clearModelCache('grok');
	}

	/**
	 * Get the current custom paths
	 */
	getCustomPaths(): Record<string, string> {
		return { ...this.customPaths };
	}

	/**
	 * Detect which agents are available on the system
	 * Uses promise deduplication to prevent parallel detection when multiple calls arrive simultaneously
	 */
	async detectAgents(): Promise<AgentConfig[]> {
		if (this.cachedAgents) {
			return this.cachedAgents;
		}

		// If detection is already in progress, return the same promise to avoid parallel runs
		if (this.detectionInProgress) {
			return this.detectionInProgress;
		}

		// Start detection and track the promise for the current generation
		const generation = this.detectionGeneration;
		const run = this.doDetectAgents(generation);
		this.detectionInProgress = run;
		try {
			return await run;
		} finally {
			if (this.detectionInProgress === run) {
				this.detectionInProgress = null;
			}
		}
	}

	/**
	 * Probe a single agent definition and cache its result.
	 */
	private async detectSingleAgentDef(
		agentDef: (typeof AGENT_DEFINITIONS)[number],
		expandedEnv: NodeJS.ProcessEnv,
		generation: number = this.detectionGeneration
	): Promise<AgentConfig> {
		if (this.detectionGeneration === generation) {
			const cached = this.singleAgentCache.get(agentDef.id);
			if (cached) return cached;

			const inFlight = this.singleAgentInProgress.get(agentDef.id);
			if (inFlight) return inFlight;
		}

		const work = (async (): Promise<AgentConfig> => {
			const customPath = this.customPaths[agentDef.id];
			let detection: BinaryDetectionResult;
			let resolvedCustomPath: string | undefined;

			// If user has specified a custom path, check that first
			if (customPath) {
				detection = await checkCustomPath(customPath);
				if (detection.exists) {
					resolvedCustomPath = detection.path || customPath;
					logger.info(
						`Agent "${agentDef.name}" found at custom path: ${detection.path}`,
						LOG_CONTEXT
					);
				} else {
					logger.warn(`Agent "${agentDef.name}" custom path not valid: ${customPath}`, LOG_CONTEXT);
					// Fall back to PATH detection
					detection = await checkBinaryExists(agentDef.binaryName);
					if (detection.exists) {
						logger.info(
							`Agent "${agentDef.name}" found in PATH at: ${detection.path}`,
							LOG_CONTEXT
						);
					}
				}
			} else {
				detection = await checkBinaryExists(agentDef.binaryName);

				if (detection.exists) {
					logger.info(`Agent "${agentDef.name}" found at: ${detection.path}`, LOG_CONTEXT);
				} else if (agentDef.binaryName !== 'bash') {
					// Don't log bash as missing since it's always present, log others as warnings
					logger.warn(
						`Agent "${agentDef.name}" (binary: ${agentDef.binaryName}) not found. ` +
							`Searched in PATH: ${detection.lookup?.searchedPath ?? expandedEnv.PATH}`,
						LOG_CONTEXT
					);
				}
			}

			// Enumerate every detected installation so the renderer can offer a
			// chooser when multiple valid binaries exist (e.g. nvm-managed codex
			// alongside a wrapper like codex-multi-auth-codex). Bash is on every
			// system and not user-selectable, so we skip the extra probe for it.
			let allPaths: string[] | undefined;
			if (detection.exists && agentDef.binaryName !== 'bash') {
				try {
					const found = await findAllBinaryPaths(agentDef.binaryName);
					const active = detection.path;
					let isActiveAlreadyFound = false;
					if (active) {
						const normalize = async (p: string): Promise<string> => {
							const resolved = await fs.promises.realpath(p).catch(() => p);
							return isWindows() ? resolved.toLowerCase() : resolved;
						};
						const activeKey = await normalize(active);
						const foundKeys = await Promise.all(found.map(normalize));
						isActiveAlreadyFound = foundKeys.includes(activeKey);
					}
					const merged = active && !isActiveAlreadyFound ? [active, ...found] : found;
					if (merged.length > 1) {
						allPaths = merged;
					}
				} catch (err) {
					// Non-fatal: chooser is just a nice-to-have, single-path mode still works.
					logger.debug(`findAllBinaryPaths failed for ${agentDef.binaryName}`, LOG_CONTEXT, {
						err,
					});
				}
			}

			const detectedApp =
				!detection.exists && !agentDef.hidden ? detectCompanionApp(agentDef.id) : undefined;
			const installCommand =
				!detection.exists && !agentDef.hidden
					? (getAgentInstallCommand(agentDef.id, process.platform) ?? undefined)
					: undefined;

			const result: AgentConfig = {
				...agentDef,
				available: detection.exists,
				path: detection.path,
				customPath: resolvedCustomPath,
				allPaths,
				detectedApp,
				installCommand,
				capabilities: getAgentCapabilities(agentDef.id),
			};

			// Discard stale-generation side effects (capability snapshots, OMP catalog
			// warming, and single-agent cache) if custom paths or caches changed in flight.
			if (this.detectionGeneration !== generation) {
				return result;
			}

			// Mirror detection into the capability snapshot store so the
			// renderer has a persisted readiness pill for every agent. Skip
			// the internal `terminal` agent - it isn't user-facing.
			if (agentDef.id !== 'terminal') {
				const existing = capabilitySnapshots.get(agentDef.id);
				if (detection.exists) {
					if (existing?.status === 'auth_required') {
						// no-op: leave reactive state intact
					} else if (existing?.status !== 'ok' || existing.path !== detection.path) {
						capabilitySnapshots.markOk(agentDef.id, { path: detection.path });
					}
				} else if (existing?.status !== 'not_installed') {
					capabilitySnapshots.markNotInstalled(agentDef.id);
				}
			}

			// Warm the default-identity omp context-window catalog the moment omp
			// is detected, so a user's first prompt already has the real per-turn
			// window resolved instead of losing a cold-start race against the
			// spawn-time prime cap.
			if (agentDef.id === 'omp' && detection.exists && detection.path) {
				primeOmpModelCatalog(
					detection.path,
					buildOmpPrimeEnv(detection.path),
					computeOmpCatalogKey(detection.path, undefined)
				);
			}

			// Kept per agent like the single-agent cache: a re-probe of one agent
			// replaces only its own lookup.
			if (detection.lookup) {
				this.lookupAttempts.set(agentDef.id, detection.lookup);
			} else {
				this.lookupAttempts.delete(agentDef.id);
			}

			this.singleAgentCache.set(agentDef.id, result);
			return result;
		})();

		if (this.detectionGeneration === generation) {
			this.singleAgentInProgress.set(agentDef.id, work);
		}
		try {
			return await work;
		} finally {
			if (this.singleAgentInProgress.get(agentDef.id) === work) {
				this.singleAgentInProgress.delete(agentDef.id);
			}
		}
	}

	/**
	 * Internal method that performs the actual agent detection
	 */
	private async doDetectAgents(generation: number): Promise<AgentConfig[]> {
		const expandedEnv = getExpandedEnv();

		logger.info(`Agent detection starting. PATH: ${expandedEnv.PATH}`, LOG_CONTEXT);

		// Probe all agent definitions in parallel so Windows PATH/where lookups
		// overlap instead of serializing 14 sequential process spawns (~2.5s -> ~0.2s).
		const agents = await Promise.all(
			AGENT_DEFINITIONS.map((agentDef) =>
				this.detectSingleAgentDef(agentDef, expandedEnv, generation)
			)
		);

		const availableAgents = agents.filter((a) => a.available);

		// On Windows, log detailed path info to help debug shell execution issues
		if (isWindows()) {
			logger.info(`Agent detection complete (Windows)`, LOG_CONTEXT, {
				platform: process.platform,
				agents: availableAgents.map((a) => ({
					id: a.id,
					name: a.name,
					path: a.path,
					pathExtension: a.path ? path.extname(a.path) : 'none',
					// .exe = direct execution, .cmd = requires shell
					willUseShell: a.path
						? a.path.toLowerCase().endsWith('.cmd') ||
							a.path.toLowerCase().endsWith('.bat') ||
							!path.extname(a.path)
						: true,
				})),
			});
		} else {
			logger.info(
				`Agent detection complete. Available: ${availableAgents.map((a) => a.name).join(', ') || 'none'}`,
				LOG_CONTEXT
			);
		}

		if (this.detectionGeneration === generation) {
			this.cachedAgents = agents;
		}
		return agents;
	}

	/**
	 * The `which` / `where` lookup the last detection ran for an agent, or
	 * undefined when detection did not need one (found by direct probe or at a
	 * valid custom path). Its `searchedPath` includes login-shell additions.
	 */
	getLookupAttempt(agentId: string): BinaryLookupAttempt | undefined {
		return this.lookupAttempts.get(agentId);
	}

	/**
	 * Get a specific agent by ID.
	 * Probes only the requested agent when the full catalog is not cached yet so
	 * startup validation of one provider does not spawn probes for unrelated CLIs.
	 */
	async getAgent(agentId: string): Promise<AgentConfig | null> {
		if (this.cachedAgents) {
			return this.cachedAgents.find((a) => a.id === agentId) || null;
		}
		const singleCached = this.singleAgentCache.get(agentId);
		if (singleCached) {
			return singleCached;
		}
		const agentDef = AGENT_DEFINITIONS.find((a) => a.id === agentId);
		if (!agentDef) {
			return null;
		}
		return this.detectSingleAgentDef(agentDef, getExpandedEnv());
	}

	/**
	 * Return IDs of agents already detected as available without spawning any probes.
	 */
	getCachedAvailableAgentIds(): string[] {
		if (!this.cachedAgents) return [];
		return this.cachedAgents.filter((a) => a.available).map((a) => a.id);
	}

	/**
	 * Clear the cache (useful if PATH changes)
	 */
	clearCache(): void {
		this.detectionGeneration++;
		this.cachedAgents = null;
		this.detectionInProgress = null;
		this.singleAgentCache.clear();
		this.singleAgentInProgress.clear();
		this.lookupAttempts = new Map();
	}

	/**
	 * Clear the model cache for a specific agent or all agents
	 */
	clearModelCache(agentId?: string): void {
		if (!agentId || agentId === 'antigravity') {
			this.antigravityCatalog = null;
			this.antigravityGeneration++;
			this.antigravityRead = null;
		}
		if (!agentId || hasPerModelEffort(agentId)) clearOpenCodeEffortCache();
		if (agentId) {
			for (const key of this.modelCache.keys()) {
				if (key === agentId || key.startsWith(`${agentId}:`)) this.modelCache.delete(key);
			}
			// Also clear config option caches for this agent
			for (const key of this.configOptionCache.keys()) {
				if (key.startsWith(`${agentId}:`)) {
					this.configOptionCache.delete(key);
				}
			}
		} else {
			this.modelCache.clear();
			this.configOptionCache.clear();
		}
	}

	/**
	 * Discover available models for an agent that supports model selection.
	 * Returns cached results if available and not expired.
	 *
	 * @param agentId - The agent identifier (e.g., 'opencode')
	 * @param forceRefresh - If true, bypass cache and fetch fresh model list
	 * @returns Array of model names, or empty array if agent doesn't support model discovery
	 */
	async discoverModels(
		agentId: string,
		forceRefresh = false,
		context?: ModelDiscoveryContext
	): Promise<string[]> {
		if (agentId === 'grok') {
			return (
				await this.discoverGrokOptions(
					context ?? this.deps.modelDiscoveryContext?.(agentId),
					'model',
					forceRefresh
				)
			).options;
		}
		const agent = await this.getAgent(agentId);

		if (!agent || !agent.available) {
			logger.warn(`Cannot discover models: agent ${agentId} not available`, LOG_CONTEXT);
			return [];
		}

		// Check if agent supports model selection
		if (!agent.capabilities.supportsModelSelection) {
			logger.debug(`Agent ${agentId} does not support model selection`, LOG_CONTEXT);
			return [];
		}

		// A forced model list with the old effort levels would disagree with itself.
		if (forceRefresh && hasPerModelEffort(agentId)) clearOpenCodeEffortCache();

		// Check cache unless force refresh
		if (!forceRefresh) {
			const cached = this.modelCache.get(agentId);
			if (cached && Date.now() - cached.timestamp < this.modelCacheTtlMs) {
				logger.debug(`Returning cached models for ${agentId}`, LOG_CONTEXT);
				return cached.models;
			}
		}

		// Run agent-specific model discovery command. The model and effort menus
		// share one `agy models` read, so a forced refresh of either drops both.
		if (forceRefresh && agentId === 'antigravity') this.clearModelCache('antigravity');
		const antigravityGeneration = this.antigravityGeneration;
		const models = await this.runModelDiscovery(agentId, agent);

		// A transient `omp models --json` / `kilo models` failure returns an empty
		// list. Don't cache that, or the picker stays empty for the whole TTL even
		// after the CLI recovers; let the next call retry. (Both always have a
		// non-empty catalog on a working install, so empty means failure. So does
		// `droid exec --help`, which lists the built-in models signed in or not.)
		if (
			(agentId === 'omp' || agentId === 'kilo' || agentId === 'factory-droid') &&
			models.length === 0
		) {
			return models;
		}
		// Same for a failed `agy models` (signed out, CLI updating), and for a read
		// a refresh overtook: retry next time rather than cache a stale menu.
		if (agentId === 'antigravity' && !this.antigravityCatalogCurrent(antigravityGeneration)) {
			return models;
		}

		// Cache the results
		this.modelCache.set(agentId, { models, timestamp: this.menuCacheTimestamp(agentId) });

		return models;
	}

	/** Typed selected-context discovery keeps empty catalogs distinct from unavailable metadata. */
	async discoverGrokOptions(
		context: ModelDiscoveryContext | undefined,
		optionKey = 'model',
		forceRefresh = false
	): Promise<AgentDiscoveryResult> {
		const isModel = optionKey === 'model';
		const isEffort = optionKey === 'effort' || optionKey === 'reasoningEffort';
		const configuredValue = (
			isModel ? context?.model : isEffort ? context?.effort : undefined
		)?.trim();
		const fallback = (reason: AgentDiscoveryResult['reason']): AgentDiscoveryResult => ({
			status: configuredValue ? 'configured-fallback' : 'unavailable',
			options: configuredValue ? [configuredValue] : [],
			configuredValue: configuredValue || undefined,
			reason,
		});
		if (!context) return fallback('missing-context');
		if (context.target.kind !== 'local') return fallback('remote-unqualified');
		if (!path.isAbsolute(context.cwd)) return fallback('missing-context');
		if (!isModel && !isEffort) return fallback('metadata-unavailable');
		if (context.signal?.aborted) return fallback('discovery-unavailable');
		try {
			const readObservation = this.deps.grokAcpObservation;
			// Pre-turn discovery has no contained probe route. Even --version remains
			// refused by runProviderProbe (grok-probe.ts); do not create a second spawn path.
			// Without an owned observation the account's models_cache.json, which the
			// binary itself maintains, is the only menu and window source.
			context = { ...context, environment: structuredClone(context.environment) };
			const customPath = context.customPath?.trim() || this.customPaths.grok?.trim();
			const binary = customPath
				? await checkCustomPath(customPath)
				: await checkBinaryExists('grok');
			if (context.signal?.aborted) return fallback('discovery-unavailable');
			if (!binary.exists || !binary.path) return fallback('executable-context-unavailable');
			const command = binary.path;
			const env = buildAgentEnvironment({
				...context.environment,
				extraPathDirs: [path.dirname(command), ...(context.environment.extraPathDirs ?? [])],
			});
			const accountDir = resolveAgentAccountDir(
				{ toolType: 'grok' },
				{ env, homeDir: os.homedir() }
			) as string;
			env.GROK_HOME = accountDir;
			const accountKey = resolveAgentAccountKey('grok', { GROK_HOME: accountDir }, os.homedir());
			const cacheRead = readGrokModelsCache(accountDir);
			recordGrokAccountContextWindows(accountKey, cacheRead, { selectedModel: context.model });
			const discovered = (values: string[]): AgentDiscoveryResult => {
				const stale = configuredValue && !values.includes(configuredValue);
				return {
					status: stale ? 'configured-fallback' : 'discovered',
					options: [...new Set([...values, ...(configuredValue ? [configuredValue] : [])])],
					configuredValue: configuredValue || undefined,
					...(stale ? { reason: 'metadata-unavailable' as const } : {}),
				};
			};
			const fromCache = (
				reason: AgentDiscoveryResult['reason'] = 'discovery-unavailable'
			): AgentDiscoveryResult => {
				const values = grokCacheOptions(cacheRead, isModel, context?.model);
				return values ? discovered(values) : fallback(reason);
			};
			const launch = { command, env, cwd: context.cwd };
			const owned = readObservation?.(structuredClone({ ...launch, model: context.model }));
			if (context.signal?.aborted) return fallback('discovery-unavailable');
			if (!owned) return fromCache();
			const {
				observation,
				agentVersion,
				configGeneration,
				launch: actualLaunch,
			} = structuredClone(owned);
			const { configuration, observedAt } = observation;
			if (
				canonicalJson(actualLaunch) !== canonicalJson(launch) ||
				observation.cwd !== context.cwd ||
				!agentVersion?.trim() ||
				configuration.agentVersion !== agentVersion ||
				!configGeneration?.trim() ||
				(context.configGeneration !== undefined && context.configGeneration !== configGeneration) ||
				!observation.account?.trim() ||
				!observation.host?.trim() ||
				!observation.processGeneration?.trim() ||
				!observation.sessionId?.trim() ||
				!Number.isFinite(observedAt) ||
				observedAt > Date.now() ||
				Date.now() - observedAt >= this.modelCacheTtlMs
			)
				return fromCache();
			// The observation names the account's current model; with none configured
			// it is the default whose cached window the gauge may use.
			if (!context.model?.trim() && configuration.model?.trim())
				recordGrokAccountContextWindows(accountKey, cacheRead, {
					observedDefaultModel: configuration.model,
				});
			// Only hashes/menus enter the existing ephemeral caches. Each read still
			// requires a current host receipt, even when a matching cache entry exists.
			const key = `grok:${createHash('sha256')
				.update(
					canonicalJson({
						launch,
						agentVersion,
						configGeneration,
						observation,
						selectedModel: context.model,
					})
				)
				.digest('hex')}`;
			const modelSelector = configuration.configOptions.find(({ id }) => id === 'model');
			const effortSelector = configuration.configOptions.find(
				({ id }) => id === 'reasoning_effort'
			);
			const models =
				observation.models?.availableModels.map(({ modelId }) => modelId) ??
				modelSelector?.options.map(({ value }) => value);
			const efforts =
				configuration.model && (!context.model || context.model === configuration.model)
					? effortSelector?.options.map(({ value }) => value)
					: undefined;
			const cached = isModel
				? this.modelCache.get(key)?.models
				: this.configOptionCache.get(key)?.options;
			// Replace both menus together, including absence after a model change.
			this.clearModelCache('grok');
			if (models !== undefined) this.modelCache.set(key, { models, timestamp: observedAt });
			if (efforts !== undefined)
				this.configOptionCache.set(key, { options: efforts, timestamp: observedAt });
			const values = !forceRefresh && cached !== undefined ? cached : isModel ? models : efforts;
			if (values === undefined) return fromCache('metadata-unavailable');
			return discovered(values);
		} catch {
			// Never expose native diagnostics, receipt keys or credential-bearing contexts.
			logger.debug('Grok discovery unavailable: owned observation unavailable', LOG_CONTEXT);
			return fallback('discovery-unavailable');
		}
	}

	/**
	 * The models a harness can run, each with what its catalogue states about it.
	 *
	 * The ids are `discoverModels()` (same cache, same gates), so this lists
	 * exactly what the model picker offers. A harness with no discovery falls
	 * back to the static `model` options of its definition (Factory Droid), so
	 * a tier picker is not empty for it. Only Codex's catalogue states more than
	 * an id: its description and its order, which Suggest ranks by.
	 */
	async discoverModelCatalog(
		agentId: string,
		forceRefresh = false
	): Promise<HarnessCatalogModel[]> {
		let ids = await this.discoverModels(agentId, forceRefresh);
		if (ids.length === 0) {
			const agent = await this.getAgent(agentId);
			if (agent?.available && agent.capabilities.supportsModelSelection) {
				const option = AGENT_DEFINITIONS.find((d) => d.id === agentId)?.configOptions?.find(
					(o) => o.key === 'model'
				);
				if (option?.type === 'select') ids = (option.options ?? []).filter((id) => id !== '');
			}
		}
		const stated = new Map(
			(agentId === 'codex' ? (readCodexModelCatalog() ?? []) : []).map((model) => [model.id, model])
		);
		return ids.map((id) => stated.get(id) ?? { id });
	}

	/**
	 * Run the agent-specific model discovery command.
	 * Each agent may have a different way to list available models.
	 *
	 * This method catches all exceptions to ensure graceful degradation
	 * when model discovery fails for any reason.
	 */
	private async runModelDiscovery(agentId: string, agent: AgentConfig): Promise<string[]> {
		const env = getExpandedEnv();
		const command = agent.path || agent.command;

		try {
			// Agent-specific model discovery commands
			switch (agentId) {
				case 'claude-code': {
					// Claude Code: no CLI listing command, so the list is assembled from
					// whatever the CLI itself leaves on disk. Every source is optional and
					// fails soft; the aliases alone are always a usable list.
					//
					// All three on-disk sources are read from the config dir this machine's
					// CLI actually writes to (`$CLAUDE_CONFIG_DIR`, else `~/.claude`), so a
					// multi-account setup is offered its own account's models.
					//
					// Ordering is deliberate: aliases first (short and the common case),
					// then full IDs, so the top of the dropdown stays stable.
					const models: string[] = [...CLAUDE_MODEL_ALIASES];
					const add = (modelId: unknown): void => {
						if (typeof modelId === 'string' && modelId && !models.includes(modelId)) {
							models.push(modelId);
						}
					};

					// 1. The CLI's own model catalog - the same list its `/model` picker
					//    renders. Anthropic publishes it, the CLI caches it, so new models
					//    appear here without a Maestro release.
					for (const modelId of readClaudeCatalogModelIds()) {
						add(modelId);
					}

					// 2. Models this user has actually run. Covers anything the published
					//    catalog does not carry (limited-access and preview models), which
					//    the catalog alone would never surface.
					for (const modelId of readClaudeUsedModelIds()) {
						add(modelId);
					}

					// 3. The legacy stats cache. Current CLI builds no longer write it
					//    here, so it contributes nothing on an up-to-date machine - but
					//    one that ran an older build keeps its history this way.
					for (const modelId of readClaudeStatsCacheModelIds()) {
						add(modelId);
					}

					logger.info(`Discovered ${models.length} models for ${agentId}`, LOG_CONTEXT, { models });
					return models;
				}

				case 'codex': {
					// Codex: read ~/.codex/models_cache.json maintained by the Codex CLI.
					// Contains the full list of available models with metadata.
					const catalog = readCodexModelCatalog();
					if (catalog) {
						// The Codex tier table names one slug per family, and the
						// slugs move every generation. Say so here, where the
						// user's own catalogue is read, rather than at the 400
						// Codex answers a stale slug with.
						for (const stale of staleTierModels('codex', catalog)) {
							logger.warn(
								`Codex tier "${stale.tier}" maps to ${stale.model}, which this Codex account does not list`,
								LOG_CONTEXT,
								{ tier: stale.tier, slug: stale.model, replacement: stale.replacement }
							);
						}
						const models = catalog.map((model) => model.id);
						logger.info(
							`Discovered ${models.length} models for ${agentId} from models_cache.json`,
							LOG_CONTEXT,
							{ models }
						);
						return models;
					}
					return [];
				}

				case 'opencode': {
					// OpenCode: merge models from two sources:
					// 1. `opencode models` CLI command (runtime-available models)
					// 2. opencode.json config files (provider-defined models that may
					//    not appear in `opencode models` output, e.g. cloud providers)
					const seen = new Set<string>();
					const models: string[] = [];

					// Source 1: CLI discovery
					const result = await execFileNoThrow(command, ['models'], undefined, env);
					if (result.exitCode === 0) {
						const cliModels = result.stdout
							.split('\n')
							.map((line) => line.trim())
							.filter((line) => line.length > 0);
						for (const m of cliModels) {
							if (!seen.has(m)) {
								seen.add(m);
								models.push(m);
							}
						}
					} else {
						logger.warn(
							`CLI model discovery failed for ${agentId}: exit code ${result.exitCode}`,
							LOG_CONTEXT,
							{ stderr: result.stderr }
						);
					}

					// Source 2: opencode.json config files
					const configModels = await discoverModelsFromLocalConfigs();
					for (const m of configModels) {
						if (!seen.has(m)) {
							seen.add(m);
							models.push(m);
						}
					}

					logger.info(`Discovered ${models.length} models for ${agentId}`, LOG_CONTEXT, {
						models,
					});
					return models;
				}

				case 'kilo': {
					// Kilo: `kilo models` prints one model per line, same as OpenCode.
					// Unlike OpenCode this does not also read kilo.json - config-file
					// discovery is OpenCode-only for now, so a provider defined purely in
					// config still has to be typed into the Model field by hand.
					const result = await execFileNoThrow(command, ['models'], undefined, env);

					if (result.exitCode !== 0) {
						logger.warn(
							`Model discovery failed for ${agentId}: exit code ${result.exitCode}`,
							LOG_CONTEXT,
							{ stderr: result.stderr }
						);
						return [];
					}

					const models = result.stdout
						.split('\n')
						.map((line) => line.trim())
						.filter((line) => line.length > 0);

					logger.info(`Discovered ${models.length} models for ${agentId}`, LOG_CONTEXT, {
						models,
					});
					return models;
				}

				case 'antigravity': {
					const catalog = await this.readAntigravityCatalog(command, env);
					logger.info(
						`Discovered ${catalog?.models.length ?? 0} models for ${agentId} from \`agy models\``,
						LOG_CONTEXT
					);
					return catalog?.models ?? [];
				}

				case 'copilot-cli': {
					// Copilot CLI: fetch available models from models.dev API (github-copilot
					// provider) and merge with the user's configured model from
					// ~/.copilot/config.json. Falls back to just the configured model if the
					// API is unavailable.
					const apiModels = await fetchCopilotModelsFromApi();
					const models = copilotModelList(apiModels, readCopilotConfiguredModel());
					if (apiModels !== null) {
						logger.info(
							`Discovered ${models.length} models for ${agentId} from models.dev`,
							LOG_CONTEXT
						);
					}
					return models;
				}

				case 'omp': {
					// Oh My Pi: `omp models --json` returns { models: [{ id, selector, ... }] }
					// across every configured provider. Prefer the provider-qualified `selector`
					// (e.g. anthropic/claude-opus-4-8), which is unambiguous for --model.
					// Use the same env as the two prime sites (detection warm-up and spawn):
					// `buildOmpPrimeEnv` expands the PATH with `~/.bun/bin` and prepends the
					// binary's own directory so a co-located runtime resolves. Running this
					// discovery with the shared `getExpandedEnv()` result instead would let
					// it fail (or resolve differently) where the primes succeed, and it feeds
					// `setOmpModelCatalog` below, so the catalogs must stay in lockstep.
					const result = await execFileNoThrow(
						command,
						['models', '--json'],
						undefined,
						buildOmpPrimeEnv(command)
					);
					if (result.exitCode !== 0) {
						logger.warn(
							`CLI model discovery failed for ${agentId}: exit code ${result.exitCode}`,
							LOG_CONTEXT,
							{ stderr: result.stderr }
						);
						return [];
					}
					let ompParsed: ReturnType<typeof parseOmpModelsJson>;
					try {
						ompParsed = parseOmpModelsJson(result.stdout);
					} catch (parseError) {
						captureException(parseError, {
							operation: 'agent:modelDiscovery',
							agentId,
						});
						logger.warn('Failed to parse omp models --json output', LOG_CONTEXT, {
							error: parseError,
						});
						return [];
					}
					// Feed the context-window catalog off the same call, so the usage path
					// can resolve a model's real window without a second fetch. Key it to
					// the default identity (this binary, no env overrides) so it warms
					// only same-config sessions; custom-path/env sessions prime their own.
					setOmpModelCatalog(ompParsed.entries, computeOmpCatalogKey(command, undefined));
					logger.info(`Discovered ${ompParsed.models.length} models for ${agentId}`, LOG_CONTEXT);
					return ompParsed.models;
				}

				case 'pi':
				case 'factory-droid': {
					// Neither has a `models` subcommand (both would run `models` as a
					// prompt); each prints its list from a flag that never starts a turn.
					// Pi writes its table to stderr, so both streams are parsed.
					const isPi = agentId === 'pi';
					const result = await execFileNoThrow(
						command,
						[...(isPi ? PI_LIST_MODELS_ARGS : DROID_LIST_MODELS_ARGS)],
						undefined,
						{ env, input: '', timeout: CLI_MODEL_LIST_TIMEOUT_MS }
					);
					const output = `${result.stdout}\n${result.stderr}`;
					const models = isPi ? parsePiModelList(output) : parseDroidModelList(output);
					if (result.exitCode !== 0 && models.length === 0) {
						logger.warn(
							`CLI model discovery failed for ${agentId}: exit code ${result.exitCode}`,
							LOG_CONTEXT,
							{ stderr: result.stderr }
						);
					}
					logger.info(`Discovered ${models.length} models for ${agentId}`, LOG_CONTEXT);
					return models;
				}

				case 'qwen3-coder':
				case 'hermes': {
					// No listing command either; both keep their list on disk.
					const models = agentId === 'hermes' ? readHermesModelList(env) : readQwenModelList(env);
					logger.info(`Discovered ${models.length} models for ${agentId}`, LOG_CONTEXT);
					return models;
				}

				default:
					// For agents without model discovery implemented, return empty array
					logger.debug(`No model discovery implemented for ${agentId}`, LOG_CONTEXT);
					return [];
			}
		} catch (error) {
			logger.error(`Model discovery threw exception for ${agentId}`, LOG_CONTEXT, { error });
			captureException(error, { operation: 'agent:modelDiscovery', agentId });
			return [];
		}
	}

	/**
	 * Read `agy models` once per cache window, shared by the model and effort
	 * menus. A failed or empty read is not cached, so a CLI that was mid-update or
	 * signed out is asked again next time; an expired catalogue is dropped before
	 * the refresh so it cannot stand in for a failed one. A read that a cache
	 * clear overtook does not write its result.
	 */
	private readAntigravityCatalog(
		command: string,
		env: NodeJS.ProcessEnv
	): Promise<AntigravityModelCatalog | null> {
		const cached = this.antigravityCatalog;
		if (cached && Date.now() - cached.timestamp < this.modelCacheTtlMs) {
			return Promise.resolve(cached.catalog);
		}
		this.antigravityCatalog = null;
		if (this.antigravityRead) return this.antigravityRead;
		const generation = this.antigravityGeneration;
		const read = (async () => {
			const result = await execFileNoThrow(command, ['models'], undefined, env);
			if (result.exitCode !== 0) {
				logger.warn(
					`CLI model discovery failed for antigravity: exit code ${result.exitCode}`,
					LOG_CONTEXT,
					{ stderr: result.stderr }
				);
				return null;
			}
			const catalog = parseAntigravityModelList(result.stdout);
			if (catalog.models.length === 0) return null;
			if (generation === this.antigravityGeneration) {
				this.antigravityCatalog = { catalog, timestamp: Date.now() };
			}
			return catalog;
		})().finally(() => {
			if (this.antigravityRead === read) this.antigravityRead = null;
		});
		this.antigravityRead = read;
		return read;
	}

	/**
	 * When a menu cache entry starts aging. Antigravity's model and effort menus
	 * are derived from one `agy models` read, so they carry that read's time and
	 * expire with it; a menu derived late in the catalogue's window must not
	 * outlive it while a sibling menu has already moved to a newer read.
	 */
	private menuCacheTimestamp(agentId: string): number {
		return agentId === 'antigravity' && this.antigravityCatalog
			? this.antigravityCatalog.timestamp
			: Date.now();
	}

	/** True when menus read under `generation` came from the current catalogue. */
	private antigravityCatalogCurrent(generation: number): boolean {
		return this.antigravityCatalog !== null && generation === this.antigravityGeneration;
	}

	/**
	 * Discover available values for a dynamic select config option.
	 * Returns an array of option values, or empty array if discovery is not supported.
	 *
	 * @param agentId - Agent identifier
	 * @param optionKey - The config option key (e.g., 'effort', 'reasoningEffort')
	 * @param forceRefresh - If true, bypass cache
	 * @param model - The model the options are for. Read only for a provider whose
	 *   effort levels differ per model (OpenCode).
	 */
	async discoverConfigOptions(
		agentId: string,
		optionKey: string,
		forceRefresh = false,
		context?: ModelDiscoveryContext,
		model = context?.model
	): Promise<string[]> {
		if (agentId === 'grok') {
			if (!['model', 'effort', 'reasoningEffort'].includes(optionKey)) return [];
			const result = await this.discoverGrokOptions(
				context ?? this.deps.modelDiscoveryContext?.(agentId),
				optionKey,
				forceRefresh
			);
			return ['', ...result.options];
		}
		const agent = await this.getAgent(agentId);

		if (!agent || !agent.available) {
			return [];
		}

		// One read answers for every model, so opencode-effort.ts caches that instead.
		if (hasPerModelEffort(agentId)) {
			return optionKey === 'reasoningEffort' && model
				? this.discoverOpenCodeEfforts(
						context?.customPath || agent.path || agent.command,
						model,
						forceRefresh
					)
				: [];
		}

		// Check cache
		const cacheKey = `${agentId}:${optionKey}`;
		if (!forceRefresh) {
			const cached = this.configOptionCache.get(cacheKey);
			if (cached && Date.now() - cached.timestamp < this.modelCacheTtlMs) {
				return cached.options;
			}
		}

		if (forceRefresh && agentId === 'antigravity') this.clearModelCache('antigravity');
		const antigravityGeneration = this.antigravityGeneration;
		const options = await this.runConfigOptionDiscovery(agentId, optionKey);
		// A failed `agy models` read falls back to the static menu, and a read a
		// refresh overtook is stale; keep both uncached so the next request asks
		// the current catalogue.
		if (agentId === 'antigravity' && !this.antigravityCatalogCurrent(antigravityGeneration)) {
			return options;
		}
		this.configOptionCache.set(cacheKey, { options, timestamp: this.menuCacheTimestamp(agentId) });
		return options;
	}

	/** The effort levels OpenCode offers for one model: the model's own variants. */
	private async discoverOpenCodeEfforts(
		command: string,
		model: string,
		forceRefresh: boolean
	): Promise<string[]> {
		const support = await getOpenCodeEffortSupport(command, model, {
			forceRefresh,
			ttlMs: this.modelCacheTtlMs,
		});
		const levels = support?.levelsFor(model);
		return levels?.length ? ['', ...levels] : []; // Empty string = use default
	}

	/**
	 * Run agent-specific discovery for a config option's available values.
	 */
	private async runConfigOptionDiscovery(agentId: string, optionKey: string): Promise<string[]> {
		try {
			switch (agentId) {
				case 'claude-code': {
					if (optionKey === 'effort') {
						const command =
							(await this.getAgent(agentId))?.path ||
							(await this.getAgent(agentId))?.command ||
							'claude';
						const env = getExpandedEnv();

						// Primary: parse --help output. Older CLI builds list the levels
						// inline, e.g. `--effort <level>  Effort level ... (low, medium, high, max)`.
						const help = await execFileNoThrow(command, ['--help'], undefined, env);
						if (help.exitCode === 0) {
							const match = help.stdout.match(/--effort\s+<\w+>\s+.*?\(([^)]+)\)/);
							if (match) {
								const levels = match[1]
									.split(',')
									.map((s) => s.trim())
									.filter((s) => s.length > 0);
								logger.info(
									`Discovered ${levels.length} effort levels for ${agentId} from --help`,
									LOG_CONTEXT,
									{ levels }
								);
								return ['', ...levels]; // Empty string = use default
							}
						}

						// Fallback: newer CLI builds dropped the parenthetical from --help but
						// still validate the flag. Probe with an invalid value and read back the
						// valid set the CLI names. Two known phrasings, depending on the build:
						//   - commander rejection (non-zero exit):
						//     `error: option '--effort <level>' argument 'x' is invalid. It must be one of: low, medium, high, xhigh, max`
						//   - soft warning (exit 0, still runs --version):
						//     `Warning: Unknown --effort value 'x' - ignoring it and using the default effort. Valid values: low, medium, high, xhigh, max.`
						const probe = await execFileNoThrow(
							command,
							['--effort', '__maestro_probe__', '--version'],
							undefined,
							env
						);
						const probeOutput = `${probe.stderr}\n${probe.stdout}`;
						const probeMatch = probeOutput.match(
							/--effort\b[^\n]*?(?:must be one of|valid values):\s*([^\n]+)/i
						);
						if (probeMatch) {
							const levels = probeMatch[1]
								.split(',')
								.map((s) => s.trim().replace(/[.\s]+$/, ''))
								.filter((s) => s.length > 0);
							if (levels.length > 0) {
								logger.info(
									`Discovered ${levels.length} effort levels for ${agentId} from validation probe`,
									LOG_CONTEXT,
									{ levels }
								);
								return ['', ...levels]; // Empty string = use default
							}
						}

						logger.debug(
							'Could not discover effort levels for Claude Code; using static fallback',
							LOG_CONTEXT
						);
						// Fall through to the static-options fallback below rather than
						// returning [] - that keeps the effort pill/dropdown populated even
						// when the CLI reworded its --help/validation output yet again.
						break;
					}
					break;
				}

				case 'codex': {
					if (optionKey === 'reasoningEffort') {
						// Codex: read reasoning levels from ~/.codex/models_cache.json
						try {
							const visibleModels = readCodexModelsCacheFile();
							if (visibleModels) {
								// Collect union of all reasoning levels across visible models
								const levelSet = new Set<string>();
								for (const model of visibleModels) {
									for (const rl of model.supported_reasoning_levels || []) {
										if (rl.effort) levelSet.add(rl.effort);
									}
								}
								const levels = Array.from(levelSet);
								// Sort by severity: minimal < low < medium < high < xhigh
								const order = ['minimal', 'low', 'medium', 'high', 'xhigh'];
								levels.sort(
									(a, b) =>
										(order.indexOf(a) === -1 ? 99 : order.indexOf(a)) -
										(order.indexOf(b) === -1 ? 99 : order.indexOf(b))
								);
								logger.info(
									`Discovered ${levels.length} reasoning levels for ${agentId} from models_cache.json`,
									LOG_CONTEXT,
									{ levels }
								);
								return ['', ...levels]; // Empty string = use default
							}
						} catch {
							// Fresh Codex installs may not have populated the cache yet.
							logger.debug(
								'Could not read Codex models_cache.json for config option discovery',
								LOG_CONTEXT
							);
						}
					}
					break;
				}

				case 'antigravity': {
					if (optionKey === 'effort') {
						// The efforts any model offers, read off the `agy models` suffixes.
						// A per-model subset is enforced at launch by the CLI itself, and a
						// refusal there is recognized by effortRejection.ts.
						const agent = await this.getAgent(agentId);
						const catalog = await this.readAntigravityCatalog(
							agent?.path || agent?.command || 'agy',
							getExpandedEnv()
						);
						const levels = catalog ? antigravityEffortUnion(catalog) : [];
						if (levels.length > 0) return ['', ...levels];
					}
					break;
				}
			}
		} catch (error) {
			void captureException(error);
			logger.debug(`Config option discovery failed for ${agentId}:${optionKey}`, LOG_CONTEXT, {
				error,
			});
		}

		// Fallback: return the static options declared on the agent's select config option.
		// This handles agents whose options are hardcoded in the definition (e.g. Copilot-CLI,
		// Factory Droid reasoning effort) rather than discovered at runtime.
		const definition = AGENT_DEFINITIONS.find((d) => d.id === agentId);
		const option = definition?.configOptions?.find((o) => o.key === optionKey);
		if (option && option.type === 'select' && option.options && option.options.length > 0) {
			return option.options;
		}

		return [];
	}
}
