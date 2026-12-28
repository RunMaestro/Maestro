/**
 * Lightweight `--data-dir <path>` option application and source description.
 *
 * Kept free of heavy runtime dependencies (no logger/Sentry) so the CLI entry
 * chunk (`maestro-cli.js`) and Encore gates can apply `--data-dir` without
 * pulling in the full command runtime.
 */

import { resolveCliPath } from '../utils/parse';
import { resolveUserDataDir } from '../../shared/userDataDir';

export type DataDirSource = 'flag' | 'env' | 'default';

export interface ResolvedDataDir {
	dir: string;
	source: DataDirSource;
}

/**
 * Apply `--data-dir` (when given) and report where the directory came from.
 * Call it first in a command's action, before anything touches disk.
 */
export function applyDataDirOption(
	dataDir: string | undefined,
	env: NodeJS.ProcessEnv = process.env
): ResolvedDataDir {
	if (dataDir !== undefined && dataDir.trim() !== '') {
		const dir = resolveCliPath(dataDir);
		env.MAESTRO_USER_DATA = dir;
		return { dir, source: 'flag' };
	}
	return {
		dir: resolveUserDataDir({ env }),
		source: env.MAESTRO_USER_DATA ? 'env' : 'default',
	};
}

/** How a source reads in the startup log line. */
export function describeDataDirSource(source: DataDirSource): string {
	if (source === 'flag') return '--data-dir';
	if (source === 'env') return 'MAESTRO_USER_DATA';
	return 'platform default';
}
