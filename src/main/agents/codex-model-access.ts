/**
 * Read one Codex account's model access data (`$CODEX_HOME/models_cache.json`).
 *
 * The Codex CLI writes this cache per account, so it must be read from the
 * agent's OWN `CODEX_HOME` (agents set it in their env vars), never assumed to
 * be `~/.codex`. Electron-free, so the CLI uses it too.
 */

import * as fs from 'fs';
import * as path from 'path';
import { parseJsonWithBom } from '../../shared/jsonUtils';
import { parseCodexModelAccess, type CodexModelAccess } from '../../shared/codexCyberAccess';

/**
 * The account's model access list, or `null` when the cache is absent or not
 * readable (a fresh install has none until Codex runs once). `null` means
 * "unknown", never "no models".
 */
export function readCodexModelAccess(codexHome: string): CodexModelAccess[] | null {
	let content: string;
	try {
		content = fs.readFileSync(path.join(codexHome, 'models_cache.json'), 'utf8');
	} catch {
		return null;
	}
	try {
		return parseCodexModelAccess(parseJsonWithBom(content));
	} catch {
		// Codex rewrites the file in place; a torn read is "unknown", not an error.
		return null;
	}
}
