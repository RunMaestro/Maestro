/**
 * Every Maestro data path, resolved without Electron.
 *
 * Mirrors `initializeStores()` in `src/main/stores/instances.ts` and the
 * storage modules that hang off it:
 *   - sessions, groups, settings, group chats, and session images live under
 *     the SYNC directory: `customSyncPath` from `<userData>/maestro-bootstrap.json`
 *     when it is set and valid, otherwise userData;
 *   - history and `cli-server.json` stay under userData;
 *   - agent configs live under the PRODUCTION data directory, which a dev run
 *     keeps pointed at the non-dev directory so dev and prod share them.
 *
 * Read-only: nothing here creates a directory. The sync directory is chosen by
 * `resolveSyncDir` (`src/shared/syncPath.ts`), the same call the desktop's
 * rule is written against and every other `maestro-cli` command makes, so a
 * host and a one-shot command can never read different directories. That
 * includes a `customSyncPath` whose folder is missing: the desktop creates it at
 * startup, so its absence means the desktop is not using it, and the answer is
 * userData.
 */

import * as fs from 'fs';
import * as path from 'path';
import { parseJsonWithBom } from '../../jsonUtils';
import { BOOTSTRAP_STORE_FILE, isValidSyncPath, PARKED_TRANSCRIPTS_DIR } from '../../syncPath';
import {
	resolveProductionDataDir,
	resolveUserDataDir,
	type UserDataDirOptions,
} from './userDataDir';
import { syncPathRejection } from './syncPath';

/** The directory under the sync directory that holds one sub-directory per group chat. */
export const GROUP_CHATS_DIR_NAME = 'group-chats';

export interface ResolveMaestroPathsOptions extends UserDataDirOptions {
	/**
	 * The production data directory (agent configs). Defaults to the directory a
	 * dev run's redirect came from, see `resolveProductionDataDir`.
	 */
	productionDataPath?: string;
}

/** Which rule chose `syncDir`. */
export type SyncDirSource = 'userData' | 'customSyncPath';

export interface MaestroPaths {
	userDataDir: string;
	/** Where agent configs live; differs from `userDataDir` only in a dev run. */
	productionDataDir: string;
	bootstrapFile: string;
	syncDir: string;
	syncDirSource: SyncDirSource;
	/**
	 * Set when the bootstrap file names a `customSyncPath` that is not in use, so
	 * the stores are under userData: the path is one the desktop refuses, or its
	 * folder does not exist. The text says which.
	 */
	customSyncPathRejection?: string;
	sessionsFile: string;
	groupsFile: string;
	settingsFile: string;
	agentConfigsFile: string;
	historyDir: string;
	/** The desktop's usage database (`app.getPath('userData')/stats.db`). Local to this machine, never synced. */
	statsFile: string;
	groupChatsDir: string;
	sessionImagesDir: string;
	/** Files of the transcripts idle hidden tabs parked (`store/parked-transcripts.ts`). */
	parkedTranscriptsDir: string;
	cliServerFile: string;
}

/**
 * Read `maestro-bootstrap.json` once and extract its `customSyncPath` (if any).
 * Missing bootstrap file (`ENOENT`) or a `userDataDir` that traverses a regular
 * file (`ENOTDIR`) means no custom path; other I/O errors are rethrown to match
 * `resolveSyncDir`. Unparseable JSON is ignored (treated as no custom path).
 */
function readBootstrapCustomSyncPath(bootstrapFile: string): string | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(bootstrapFile, 'utf-8');
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') {
			return undefined;
		}
		throw error;
	}

	try {
		const bootstrap: unknown = parseJsonWithBom(raw);
		const customSyncPath = (bootstrap as { customSyncPath?: unknown } | null)?.customSyncPath;
		return typeof customSyncPath === 'string' && customSyncPath.length > 0
			? customSyncPath
			: undefined;
	} catch {
		return undefined;
	}
}

/** Why a named `customSyncPath` is not the sync directory. A complete sentence, ready to print. */
function customSyncPathFallbackReason(customSyncPath: string): string {
	const rejection = syncPathRejection(customSyncPath);
	if (rejection) return rejection;
	if (!fs.existsSync(customSyncPath)) return `Custom sync path does not exist: ${customSyncPath}`;
	return `Custom sync path was rejected: ${customSyncPath}`;
}

/**
 * Resolve every Maestro data path, honoring `customSyncPath` exactly as `resolveSyncDir` does,
 * while reading `maestro-bootstrap.json` only once.
 */
export function resolveMaestroPaths(options: ResolveMaestroPathsOptions = {}): MaestroPaths {
	const userDataDir = resolveUserDataDir(options);
	const productionDataDir = options.productionDataPath ?? resolveProductionDataDir(userDataDir);
	const bootstrapFile = path.join(userDataDir, BOOTSTRAP_STORE_FILE);

	const customSyncPath = readBootstrapCustomSyncPath(bootstrapFile);
	let syncDir = userDataDir;
	let syncDirSource: SyncDirSource = 'userData';
	let customSyncPathRejection: string | undefined;

	if (customSyncPath !== undefined) {
		if (isValidSyncPath(customSyncPath) && fs.existsSync(customSyncPath)) {
			syncDir = customSyncPath;
			syncDirSource = syncDir !== userDataDir ? 'customSyncPath' : 'userData';
		} else {
			customSyncPathRejection = customSyncPathFallbackReason(customSyncPath);
		}
	}

	return {
		userDataDir,
		productionDataDir,
		bootstrapFile,
		syncDir,
		syncDirSource,
		...(customSyncPathRejection ? { customSyncPathRejection } : {}),
		sessionsFile: path.join(syncDir, 'maestro-sessions.json'),
		groupsFile: path.join(syncDir, 'maestro-groups.json'),
		settingsFile: path.join(syncDir, 'maestro-settings.json'),
		agentConfigsFile: path.join(productionDataDir, 'maestro-agent-configs.json'),
		historyDir: path.join(userDataDir, 'history'),
		statsFile: path.join(userDataDir, 'stats.db'),
		groupChatsDir: path.join(syncDir, GROUP_CHATS_DIR_NAME),
		sessionImagesDir: path.join(syncDir, 'session-images'),
		parkedTranscriptsDir: path.join(syncDir, PARKED_TRANSCRIPTS_DIR),
		cliServerFile: path.join(userDataDir, 'cli-server.json'),
	};
}
