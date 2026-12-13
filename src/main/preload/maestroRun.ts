/**
 * Preload API for MaestroRun (`window.maestro.maestroRun`).
 *
 * Mirrors the `maestroRun:*` channels in `src/main/ipc/handlers/maestroRun.ts`.
 */

import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type { MaestroRunStatus } from '../../shared/maestro-run/status';

const invoke = bindInvoke('maestroRun');

export function createMaestroRunApi() {
	return {
		/** The last known status. Never touches the machine. */
		status: invoke<[], MaestroRunStatus>('status'),
		/** Re-inspect the launcher; `checkLatest` also asks GitHub for the newest release. */
		refresh: invoke<[options?: { checkLatest?: boolean }], MaestroRunStatus>('refresh'),
		/** Install the newest supported release, or update the installed copy. */
		install: invoke<[], MaestroRunStatus>('install'),
		/** Open the Full Disk Access list and watch for the grant. */
		requestAccess: invoke<[options?: { reveal?: boolean }], MaestroRunStatus>('requestAccess'),
		/** The launcher path while MaestroRun is ready, else null. Gates the system prompt. */
		readyPath: invoke<[], string | null>('readyPath'),
		/** Fires on every status change (install progress, the grant landing). */
		onStatusChanged: (handler: (status: MaestroRunStatus) => void): (() => void) =>
			subscribeIpc('maestroRun:statusChanged', handler),
	};
}

export type MaestroRunApi = ReturnType<typeof createMaestroRunApi>;
