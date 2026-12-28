/**
 * Read what one Codex home will do with an agent's Cyber Access setting: the
 * account's model access list (`$CODEX_HOME/models_cache.json`) and the
 * config.toml defaults that decide an unset agent's request (`daybreak`,
 * `model`, `model_reasoning_effort`).
 *
 * The Codex CLI writes the cache per account, so it must be read from the
 * agent's OWN `CODEX_HOME` (agents set it in their env vars), never assumed to
 * be `~/.codex`. Electron-free, so the CLI uses it too.
 */

import * as fs from 'fs';
import * as path from 'path';
import { parseJsonWithBom } from '../../shared/jsonUtils';
import {
	parseCodexConfigDefaults,
	parseCodexModelAccess,
	type CodexAccountAccess,
	type CodexModelAccess,
} from '../../shared/codexCyberAccess';

function readText(file: string): string | null {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch {
		return null;
	}
}

/**
 * The account's model access list, or `null` when the cache is absent or not
 * readable (a fresh install has none until Codex runs once). `null` means
 * "unknown", never "no models".
 */
export function readCodexModelAccess(codexHome: string): CodexModelAccess[] | null {
	const content = readText(path.join(codexHome, 'models_cache.json'));
	if (content === null) return null;
	try {
		return parseCodexModelAccess(parseJsonWithBom(content));
	} catch {
		// Codex rewrites the file in place; a torn read is "unknown", not an error.
		return null;
	}
}

/** The model list plus the config.toml defaults, for one Codex home. */
export function readCodexAccountAccess(codexHome: string): CodexAccountAccess {
	const config = readText(path.join(codexHome, 'config.toml'));
	return {
		models: readCodexModelAccess(codexHome),
		...(config === null
			? { daybreakDefault: false, defaultModel: null, defaultEffort: null }
			: parseCodexConfigDefaults(config)),
	};
}
