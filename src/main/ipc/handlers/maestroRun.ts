/**
 * MaestroRun IPC (`maestroRun:*`).
 *
 * Thin pass-throughs to the one MaestroRunService (the CLI's WS verbs reach
 * the same instance). `maestroRun:status` is also what the renderer asks before
 * each agent spawn, to decide whether the MaestroRun system-prompt section
 * applies, so it stays reachable over the web bridge.
 */

import os from 'os';
import { ipcMain } from 'electron';
import { createHandlerOpts, requireDependency, withIpcErrorLogging } from '../../utils/ipcHandler';
import { getMaestroRunService } from '../../maestro-run';
import type { MaestroRunService } from '../../maestro-run';
import { getSettingsStore } from '../../stores';
import { resolveEncoreFeatures } from '../../../shared/encoreFeatureDefaults';
import {
	maestroRunAppCandidates,
	maestroRunBinaryPath,
} from '../../../shared/maestro-run/contract';
import type { MaestroRunStatus } from '../../../shared/maestro-run/status';

const LOG_CONTEXT = '[MaestroRun]';

let serviceFactory: (() => MaestroRunService | null) | null = null;

/**
 * Register a lazy service factory so status and refresh on macOS can construct
 * MaestroRunService on demand even when the Encore flag is off (without
 * starting any access-grant watcher).
 */
export function setMaestroRunServiceFactory(
	factory: (() => MaestroRunService | null) | null
): void {
	serviceFactory = factory;
}

const resolveService = (): MaestroRunService | null =>
	getMaestroRunService() ?? serviceFactory?.() ?? null;

const requireService = (): MaestroRunService =>
	requireDependency(resolveService, 'MaestroRun', 'MaestroRun is not available in this session');

/**
 * Build the existing `unsupported` MaestroRunStatus shape on non-macOS hosts
 * without loading the launcher service or bootstrap module.
 */
function buildUnsupportedStatus(checkedAt = 0): MaestroRunStatus {
	const appPath = maestroRunAppCandidates(os.homedir())[0];
	let enabled = false;
	try {
		enabled = resolveEncoreFeatures(getSettingsStore().get('encoreFeatures')).maestroRun;
	} catch {
		// Stores may not be initialized in isolated unit tests.
	}
	return {
		supported: false,
		enabled,
		phase: 'unsupported',
		appPath,
		binaryPath: maestroRunBinaryPath(appPath),
		installedVersion: null,
		fullDiskAccess: 'unknown',
		latestVersion: null,
		updateAvailable: false,
		installing: false,
		watchingForAccess: false,
		detail: null,
		checkedAt,
	};
}

/**
 * Installing and granting act for the user who turned the feature on, so both
 * refuse while MaestroRun is off - the same check the CLI's WS verbs make.
 */
function requireEnabledService(): MaestroRunService {
	const service = requireService();
	if (!service.status().enabled) throw new Error('MaestroRunDisabled');
	return service;
}

const opts = createHandlerOpts(LOG_CONTEXT);

export function registerMaestroRunHandlers(): void {
	ipcMain.handle(
		'maestroRun:status',
		withIpcErrorLogging(opts('status'), async () => {
			const service = resolveService();
			if (!service && process.platform !== 'darwin') {
				return buildUnsupportedStatus();
			}
			return (service ?? requireService()).status();
		})
	);
	ipcMain.handle(
		'maestroRun:refresh',
		withIpcErrorLogging(opts('refresh'), async (options?: { checkLatest?: boolean }) => {
			const service = resolveService();
			if (!service && process.platform !== 'darwin') {
				return buildUnsupportedStatus(Date.now());
			}
			return (service ?? requireService()).refresh({ checkLatest: options?.checkLatest === true });
		})
	);
	ipcMain.handle(
		'maestroRun:install',
		withIpcErrorLogging(opts('install'), async () => requireEnabledService().install())
	);
	ipcMain.handle(
		'maestroRun:requestAccess',
		withIpcErrorLogging(opts('requestAccess'), async (options?: { reveal?: boolean }) =>
			requireEnabledService().requestAccess({ reveal: options?.reveal === true })
		)
	);
	// The launcher path while it is ready, else null. Re-inspects a stale
	// status first, so this (not `status`) is what gates a system prompt.
	ipcMain.handle(
		'maestroRun:readyPath',
		withIpcErrorLogging(
			opts('readyPath'),
			async () => (await getMaestroRunService()?.readyBinaryPath()) ?? null
		)
	);
}
