/**
 * The running app's version, build commit, OS and architecture. One read for
 * About Maestro's version plate (`app:getDiagnostics`) and `maestro-cli version`
 * (`get_app_info`).
 */

import os from 'os';
import { app } from 'electron';
import type { AppDiagnostics } from '../../shared/appDiagnostics';
import { getCommitHash } from './build-info';

export function getAppDiagnostics(): AppDiagnostics {
	return {
		version: app.getVersion(),
		commitHash: getCommitHash(),
		platform: process.platform,
		arch: process.arch,
		// Electron's reading is the marketing version on macOS ("15.2"), where the
		// kernel release ("24.2.0") tells a reader of a bug report little.
		osVersion:
			typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : os.release(),
		electron: process.versions.electron ?? '',
	};
}
