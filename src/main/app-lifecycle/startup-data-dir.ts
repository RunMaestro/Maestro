/**
 * Which data directory this launch uses, and the claim on it. Asked once, by `bootstrap.ts`, before
 * the backend is imported: a directory a headless host holds opens the hand-over window instead of
 * the app. `index.ts` reads the same answer.
 *
 * Nothing here may write a store or wait: `index.ts` registers its schemes and switches after it,
 * and those must come before Electron is ready.
 */

import * as path from 'path';
import { app } from 'electron';

import { DEMO_DATA_PATH, DEMO_MODE, resolveSharedDataPath } from '../constants';
import { logger } from '../utils/logger';
import { ATTACH_HOST_FLAG } from '../../shared/hostAttach';
import { prepareAttachedProfile } from './attached-profile';
import { claimDataDirForDesktop, type DataDirClaim } from './data-dir-guard';

export interface StartupDataDir {
	userDataDir: string;
	/**
	 * The production data path, captured before a demo or development launch moves `userData`.
	 * Used for stores that should be shared between dev and prod (e.g., agent configs).
	 * A demo profile shares nothing: see resolveSharedDataPath.
	 */
	productionDataPath: string;
	claim: DataDirClaim;
	/**
	 * The directory of the headless host this launch runs beside, when the person asked for that
	 * (`src/shared/hostAttach.ts`). `userDataDir` is then the attached profile, not the host's.
	 */
	attachedHostDir?: string;
}

let current: StartupDataDir | undefined;

export function claimStartupDataDir(): StartupDataDir {
	if (current) return current;
	const isDevelopment = process.env.NODE_ENV === 'development';
	const productionDataPath = resolveSharedDataPath(app.getPath('userData'));

	// Demo mode: use a separate data directory for fresh demos
	if (DEMO_MODE) {
		app.setPath('userData', DEMO_DATA_PATH);
		console.log(`[DEMO MODE] Using data directory: ${DEMO_DATA_PATH}`);
	}

	// Development mode: use a separate data directory to allow running alongside production
	// This prevents database lock conflicts (e.g., Service Worker storage)
	// Set USE_PROD_DATA=1 to use the production data directory instead (requires closing production app)
	if (isDevelopment && !DEMO_MODE && !process.env.USE_PROD_DATA) {
		const devDataPath = path.join(app.getPath('userData'), '..', 'maestro-dev');
		app.setPath('userData', devDataPath);
		console.log(`[DEV MODE] Using data directory: ${devDataPath}`);
	} else if (isDevelopment && process.env.USE_PROD_DATA) {
		console.log(`[DEV MODE] Using production data directory: ${app.getPath('userData')}`);
	}

	let userDataDir = app.getPath('userData');
	// Publish the resolved userData path so shared/cli-server-discovery.ts (used by
	// both this main process and the maestro-cli) writes/reads the discovery file
	// in the same data directory the app actually uses. Without this, dev and prod
	// would clobber each other's cli-server.json at the hardcoded platform default.
	process.env.MAESTRO_USER_DATA = userDataDir;

	// Take the data directory before any store is written. A headless runtime (a TUI
	// hosting in process, or a detached host) is the only writer while it runs; the
	// desktop loading its stores on top of one would overwrite its changes (CO-5).
	const claimDir = (dir: string): DataDirClaim =>
		claimDataDirForDesktop(dir, {
			onLost: (reason) => logger.warn(`Data directory lock lost: ${reason}`, 'DataDirGuard'),
		});
	let claim = claimDir(userDataDir);
	let attachedHostDir: string | undefined;
	// Asked again at every launch: with the host gone by now, the flag means nothing.
	if (
		claim.outcome === 'blocked' &&
		claim.holder.kind === 'host' &&
		process.argv.includes(ATTACH_HOST_FLAG)
	) {
		attachedHostDir = userDataDir;
		userDataDir = prepareAttachedProfile(attachedHostDir);
		app.setPath('userData', userDataDir);
		process.env.MAESTRO_USER_DATA = userDataDir;
		claim = claimDir(userDataDir);
		logger.info(`Running beside the headless host on ${attachedHostDir}`, 'DataDirGuard');
	}
	current = {
		userDataDir,
		productionDataPath,
		claim,
		...(attachedHostDir ? { attachedHostDir } : {}),
	};
	return current;
}
