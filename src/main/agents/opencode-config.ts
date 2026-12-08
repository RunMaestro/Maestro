/**
 * OpenCode Configuration Utilities
 *
 * Shared helpers for resolving OpenCode config file paths, extracting models
 * from provider definitions, and reading slash commands. Used by both local
 * discovery (AgentDetector) and SSH remote discovery (agents IPC handlers).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isBlankEnvValue } from '../../shared/agentEnvironment';
import { isWindows } from '../../shared/platformDetection';
import { expandTilde } from '../../shared/pathUtils';
import { logger } from '../utils/logger';
import {
	OPENCODE_AUTO_APPROVE_CONFIG_CONTENT,
	collectOpencodeDenyRules,
	composeOpencodeAutoApproveConfig,
	type OpencodeDenyRule,
} from '../../shared/opencodePermissions';

const LOG_CONTEXT = 'OpenCodeConfig';

// ────────────────────────────────────────────────────
// Config path resolution
// ────────────────────────────────────────────────────

/**
 * Resolve the ordered list of opencode.json config file paths to probe.
 *
 * Follows OpenCode's own resolution logic:
 *   1. OPENCODE_CONFIG env var (explicit override)
 *   2. Project-local  <cwd>/opencode.json
 *   3. Platform-specific global paths
 *
 * @param cwd  Current working directory (for project-local config)
 * @param env  Optional environment overrides (defaults to process.env)
 */
export function getOpenCodeConfigPaths(
	cwd?: string,
	env?: Record<string, string | undefined>
): string[] {
	const effectiveEnv = env ?? process.env;
	const home = os.homedir();
	const opencodeHome = path.join(home, '.opencode');
	const xdgConfigHome = effectiveEnv.XDG_CONFIG_HOME;
	const globalConfigBase =
		xdgConfigHome && !isBlankEnvValue(xdgConfigHome) ? xdgConfigHome : path.join(home, '.config');
	const paths: string[] = [];

	if (effectiveEnv.OPENCODE_CONFIG) {
		// Spawned env values get `~/` expanded (buildExpandedEnv), so the path must too.
		paths.push(expandTilde(effectiveEnv.OPENCODE_CONFIG));
	}

	const projectLocal = cwd ? path.join(cwd, 'opencode.json') : null;

	if (isWindows()) {
		const localAppData = effectiveEnv.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
		if (projectLocal) paths.push(projectLocal);
		paths.push(
			path.join(localAppData, 'opencode', 'opencode.json'),
			path.join(home, '.opencode.json'),
			path.join(opencodeHome, 'opencode.json')
		);
	} else {
		if (projectLocal) paths.push(projectLocal);
		paths.push(
			path.join(opencodeHome, 'opencode.json'),
			path.join(home, '.opencode.json'),
			path.join(globalConfigBase, 'opencode', 'opencode.json')
		);
	}

	return paths;
}

/**
 * Resolve the ordered list of OpenCode slash-command directories to probe.
 *
 * @param cwd  Current working directory (for project-local commands)
 */
export function getOpenCodeCommandDirs(cwd?: string): string[] {
	const home = os.homedir();
	const opencodeHome = path.join(home, '.opencode');
	const globalConfigBase = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
	const dirs: string[] = [];

	if (cwd) dirs.push(path.join(cwd, '.opencode', 'commands'));
	dirs.push(path.join(opencodeHome, 'commands'));

	if (isWindows()) {
		const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
		dirs.push(path.join(localAppData, 'opencode', 'commands'));
	} else {
		dirs.push(path.join(globalConfigBase, 'opencode', 'commands'));
	}

	return dirs;
}

// ────────────────────────────────────────────────────
// Config file parsing
// ────────────────────────────────────────────────────

/**
 * Parse an opencode.json string and return its content as a typed object.
 * Returns `null` on invalid JSON.
 */
export function parseOpenCodeConfig(content: string): OpenCodeConfig | null {
	try {
		return JSON.parse(content) as OpenCodeConfig;
	} catch {
		return null;
	}
}

/**
 * Minimal typing for the subset of opencode.json we care about.
 *
 * Full spec: https://opencode.ai/docs/config/
 */
export interface OpenCodeConfig {
	/** Top-level model override (e.g. "ollama/qwen3:8b") */
	model?: string;
	/** Provider definitions, each with their own model catalogue */
	provider?: Record<string, OpenCodeProvider>;
	/** Slash command definitions */
	command?: Record<string, string | { prompt?: string }>;
}

export interface OpenCodeProvider {
	models?: Record<string, OpenCodeModelEntry>;
	[key: string]: unknown;
}

export interface OpenCodeModelEntry {
	name?: string;
	[key: string]: unknown;
}

// ────────────────────────────────────────────────────
// Model extraction
// ────────────────────────────────────────────────────

/**
 * Extract model IDs from a parsed OpenCode config.
 *
 * Models are derived from `provider.<provider_id>.models.<model_id>` entries
 * and returned in `provider/model` format (e.g. `ollama/gpt-oss:latest`).
 *
 * If a top-level `model` field is set, it's included as well.
 */
export function extractModelsFromConfig(config: OpenCodeConfig): string[] {
	const models: string[] = [];

	// Top-level model override
	if (typeof config.model === 'string' && config.model.trim()) {
		models.push(config.model.trim());
	}

	// Provider-defined models
	if (config.provider && typeof config.provider === 'object') {
		for (const [providerId, providerDef] of Object.entries(config.provider)) {
			if (!providerDef?.models || typeof providerDef.models !== 'object') continue;
			for (const modelId of Object.keys(providerDef.models)) {
				const fullId = `${providerId}/${modelId}`;
				if (!models.includes(fullId)) {
					models.push(fullId);
				}
			}
		}
	}

	return models;
}

// ────────────────────────────────────────────────────
// Local filesystem helpers
// ────────────────────────────────────────────────────

/**
 * Read and extract models from all local opencode.json config files.
 *
 * Probes each path from {@link getOpenCodeConfigPaths} in order, collecting
 * unique model IDs across all configs. Duplicate model IDs are skipped.
 *
 * @param cwd  Current working directory (for project-local config)
 */
export async function discoverModelsFromLocalConfigs(cwd?: string): Promise<string[]> {
	const configPaths = getOpenCodeConfigPaths(cwd);
	const seen = new Set<string>();
	const models: string[] = [];

	for (const configPath of configPaths) {
		let content: string;
		try {
			content = await fs.promises.readFile(configPath, 'utf-8');
		} catch (error: any) {
			if (error?.code === 'ENOENT') {
				logger.debug(`OpenCode config not found: ${configPath}`, LOG_CONTEXT);
				continue;
			}
			throw error;
		}

		const config = parseOpenCodeConfig(content);
		if (!config) {
			logger.warn(`OpenCode config has invalid JSON, skipping: ${configPath}`, LOG_CONTEXT);
			continue;
		}

		const extracted = extractModelsFromConfig(config);
		for (const modelId of extracted) {
			if (!seen.has(modelId)) {
				seen.add(modelId);
				models.push(modelId);
			}
		}

		if (extracted.length > 0) {
			logger.debug(`Extracted ${extracted.length} models from ${configPath}`, LOG_CONTEXT, {
				models: extracted,
			});
		}
	}

	return models;
}

/**
 * The config files whose deny rules a local spawn in `cwd` inherits: the ones
 * {@link getOpenCodeConfigPaths} probes, plus the opencode.json of every
 * ancestor directory. OpenCode walks up to the filesystem root, so a deny rule
 * in a parent directory applies to a project below it.
 */
function getDenyRuleConfigPaths(cwd?: string, env?: Record<string, string | undefined>): string[] {
	// Resolve every candidate to one absolute form so the Set dedupes the same
	// file. A relative OPENCODE_CONFIG resolves against the spawn cwd, where
	// OpenCode reads it; with no cwd (shared server) it stays process-relative.
	const paths = new Set(
		getOpenCodeConfigPaths(cwd, env).map((p) => (cwd ? path.resolve(cwd, p) : path.resolve(p)))
	);
	if (cwd) {
		for (let dir = path.resolve(cwd); ; ) {
			paths.add(path.join(dir, 'opencode.json'));
			const parent = path.dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}
	return [...paths];
}

/**
 * Read every deny rule from the local OpenCode config files a spawn in `cwd`
 * would load (see {@link getOpenCodeConfigPaths}). A missing file is skipped;
 * an unreadable or invalid one is logged and skipped, which leaves its rules
 * unenforced exactly as before this check existed.
 */
export async function readOpenCodeDenyRules(
	cwd?: string,
	env?: Record<string, string | undefined>
): Promise<OpencodeDenyRule[]> {
	const rules: OpencodeDenyRule[] = [];
	for (const configPath of getDenyRuleConfigPaths(cwd, env)) {
		let content: string;
		try {
			content = await fs.promises.readFile(configPath, 'utf-8');
		} catch (error: any) {
			if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
				logger.warn(
					`Cannot read OpenCode config ${configPath}; its deny rules are not applied: ${error?.code ?? error}`,
					LOG_CONTEXT
				);
			}
			continue;
		}
		const config = parseOpenCodeConfig(content);
		if (!config) {
			logger.warn(
				`OpenCode config has invalid JSON; its deny rules are not applied: ${configPath}`,
				LOG_CONTEXT
			);
			continue;
		}
		rules.push(...collectOpencodeDenyRules(config));
	}
	return rules;
}

/**
 * Keep the user's own OpenCode deny rules in force on a LOCAL spawn (#2265).
 *
 * When `envVars.OPENCODE_CONFIG_CONTENT` is still Maestro's blanket
 * auto-approve, it would override every deny rule in the user's opencode.json,
 * because OpenCode loads the inline config last and the last matching rule
 * wins. This returns a copy whose inline config ends with those deny rules.
 * Any other value (the user set their own inline config) is returned as is.
 *
 * Local only: an SSH spawn's OpenCode reads the remote host's config files.
 *
 * `shellEnv` is the global Settings env the child also receives. It sits
 * between the process env and `envVars`, the same precedence the spawn uses,
 * so an `OPENCODE_CONFIG` set there picks the file the child really reads.
 */
export async function withOpenCodeUserDenyRules<T extends Record<string, string | undefined>>(
	envVars: T,
	cwd?: string,
	shellEnv?: Record<string, string | undefined>
): Promise<T> {
	if (envVars.OPENCODE_CONFIG_CONTENT !== OPENCODE_AUTO_APPROVE_CONFIG_CONTENT) return envVars;
	const denyRules = await readOpenCodeDenyRules(cwd, {
		...process.env,
		...shellEnv,
		...envVars,
	});
	if (denyRules.length === 0) return envVars;
	logger.info(
		`Keeping ${denyRules.length} OpenCode deny rule(s) from the user's config in force`,
		LOG_CONTEXT
	);
	return {
		...envVars,
		OPENCODE_CONFIG_CONTENT: composeOpencodeAutoApproveConfig(denyRules),
	} as T;
}
