/**
 * Lightweight, zero-heavy-dependency lazy bootstrap, lifecycle bridge, and workspace
 * containment guard for Maestro Crew (`com.maestro.crew`).
 *
 * Uses ONLY `import type` references for Crew modules so importing this file during
 * Electron startup loads ZERO Crew implementation modules and ZERO `better-sqlite3`
 * native bindings while `encoreFeatures.crew` is `false`.
 */

import * as path from 'path';
import type { FirstPartySupervisorHooks } from '../plugins/first-party-bridge';
import type { CrewService } from './crew-service';
import { isPathAtOrUnderRoot } from '../../shared/worktreePaths';
import {
	foldPathCase,
	isPathWithin,
	realpathThroughAncestor,
} from '../utils/real-path-containment';
import { getSessionsStore } from '../stores/getters';

export type CrewModule = typeof import('./index');
export type CrewBootstrapFactory = (mod: CrewModule) => CrewService;

export interface CrewLifecycleOptions {
	/** Optional module loader override (defaults to synchronous `require('./index')`). */
	loadModule?: () => CrewModule;
}

export interface RegisteredCrewWorkspace {
	root: string;
	sshRemoteId?: string | null;
}

let loadedCrewModule: CrewModule | null = null;
let bootstrapFactory: CrewBootstrapFactory | null = null;
let customModuleLoader: (() => CrewModule) | null = null;
let supervisorHooks: FirstPartySupervisorHooks | null = null;
let moduleServiceUnsub: (() => void) | null = null;
const lifecycleListeners = new Set<(service: CrewService | null) => void>();

function notifyLifecycleListeners(service: CrewService | null): void {
	for (const listener of lifecycleListeners) {
		try {
			listener(service);
		} catch {
			// Isolate listener faults
		}
	}
}

/**
 * Inspect Node's `require.cache` for an already-loaded `./crew-service` module without
 * triggering a load. Returns `null` whenever Crew has not been loaded in this process.
 */
function getCachedCrewServiceModule(): typeof import('./crew-service') | null {
	if (loadedCrewModule) return loadedCrewModule;
	if (typeof require !== 'undefined' && require.cache) {
		try {
			const resolved = require.resolve('./crew-service');
			const cached = require.cache[resolved];
			if (cached?.exports) {
				return cached.exports as typeof import('./crew-service');
			}
		} catch {
			// Not yet loaded
		}
	}
	return null;
}

/** True only if Crew implementation modules have actually been loaded in this process. */
export function isCrewModuleLoaded(): boolean {
	return getCachedCrewServiceModule() !== null;
}

/**
 * Return the active `CrewService` singleton ONLY if Crew has already been loaded.
 * Never loads `./crew` or `better-sqlite3`.
 */
export function getLoadedCrewService(): CrewService | null {
	return getCachedCrewServiceModule()?.getCrewService() ?? null;
}

/**
 * Register the lazy factory invoked by `ensureCrewLoaded()` the first time Crew is enabled.
 * Calling this performs ZERO I/O and loads ZERO Crew modules.
 */
export function configureCrewBootstrap(
	factory: CrewBootstrapFactory | null,
	options?: CrewLifecycleOptions
): void {
	bootstrapFactory = factory;
	customModuleLoader = options?.loadModule ?? null;
}

/**
 * Synchronously load `./crew` (if not already loaded) and run the registered bootstrap
 * factory (if no `CrewService` singleton exists yet).
 */
export function ensureCrewLoaded(): CrewService | null {
	if (!loadedCrewModule) {
		loadedCrewModule = customModuleLoader
			? customModuleLoader()
			: (require('./index') as CrewModule);
	}
	if (!moduleServiceUnsub) {
		moduleServiceUnsub = loadedCrewModule.onCrewServiceChanged((svc) => {
			notifyLifecycleListeners(svc);
		});
	}
	let service = loadedCrewModule.getCrewService();
	if (!service && bootstrapFactory) {
		service = bootstrapFactory(loadedCrewModule);
	}
	if (service) {
		notifyLifecycleListeners(service);
	}
	return service;
}

/**
 * Resolve the active `CrewService`, lazily loading `./crew` when Crew is enabled.
 * Safe in both Electron CJS (synchronous `ensureCrewLoaded()`) and Vitest ESM (`import()`).
 */
export async function ensureCrewServiceAsync(): Promise<CrewService | null> {
	if (bootstrapFactory || customModuleLoader) {
		return ensureCrewLoaded();
	}
	const cached = getCachedCrewServiceModule();
	if (cached) {
		return cached.getCrewService();
	}
	const mod = await import('./crew-service');
	if (!moduleServiceUnsub) {
		moduleServiceUnsub = mod.onCrewServiceChanged((svc) => {
			notifyLifecycleListeners(svc);
		});
	}
	return mod.getCrewService();
}

/**
 * Subscribe to lazy Crew load / singleton change transitions without loading `./crew`.
 */
export function onCrewServiceLifecycleChange(
	listener: (service: CrewService | null) => void
): () => void {
	lifecycleListeners.add(listener);
	const cached = getCachedCrewServiceModule();
	if (cached && !moduleServiceUnsub) {
		moduleServiceUnsub = cached.onCrewServiceChanged((svc) => {
			notifyLifecycleListeners(svc);
		});
	}
	return () => {
		lifecycleListeners.delete(listener);
	};
}

/**
 * Create lazy `FirstPartySupervisorHooks` for `createEncoreFeatureLifecycle('crew', ...)`.
 * While Crew stays disabled, `reconcile()` is never called and `stopAll()` is a zero-load no-op.
 */
export function createLazyCrewSupervisorHooks(options?: {
	onError?: (operation: 'reconcile' | 'stopAll', err: unknown) => void;
}): FirstPartySupervisorHooks {
	return {
		reconcile: () => {
			ensureCrewLoaded();
			if (!supervisorHooks && loadedCrewModule) {
				supervisorHooks = loadedCrewModule.createCrewSupervisorHooks(
					() => loadedCrewModule?.getCrewService() ?? null,
					options
				);
			}
			supervisorHooks?.reconcile();
		},
		stopAll: () => {
			if (supervisorHooks) {
				supervisorHooks.stopAll();
				return;
			}
			getLoadedCrewService()?.stopAll();
		},
	};
}

/**
 * Synchronously tear down Crew on app quit ONLY if Crew was actually loaded in this session.
 * Never loads `./crew` or `better-sqlite3` when Crew remained disabled.
 */
export function shutdownCrewIfLoaded(): void {
	const mod = getCachedCrewServiceModule();
	if (mod) {
		mod.getCrewService()?.stopAll();
	}
}

/** Reset lazy loader state (for unit tests). */
export function resetCrewLifecycleForTests(): void {
	moduleServiceUnsub?.();
	moduleServiceUnsub = null;
	supervisorHooks = null;
	bootstrapFactory = null;
	customModuleLoader = null;
	loadedCrewModule = null;
	lifecycleListeners.clear();
}

/**
 * Enumerate registered local and direct-SSH workspace roots from Maestro's session store.
 * Returns an empty array if the session store is unavailable (fail-closed).
 */
export function getRegisteredMaestroWorkspaces(): RegisteredCrewWorkspace[] {
	let sessions: Array<Record<string, unknown>> = [];
	try {
		const raw = getSessionsStore().get('sessions', []);
		if (Array.isArray(raw)) {
			sessions = raw as Array<Record<string, unknown>>;
		}
	} catch {
		return [];
	}

	const results: RegisteredCrewWorkspace[] = [];
	const seen = new Set<string>();
	const pushRoot = (root: unknown, sshRemoteId: string | null): void => {
		if (typeof root !== 'string') return;
		const trimmed = root.trim();
		if (!trimmed || trimmed.includes('\0')) return;
		const key = `${sshRemoteId ?? 'local'}::${trimmed}`;
		if (seen.has(key)) return;
		seen.add(key);
		results.push({ root: trimmed, sshRemoteId });
	};

	for (const session of sessions) {
		if (!session || typeof session !== 'object') continue;
		if (session.liftedTo) continue;
		const sessionSsh = session.sessionSshRemoteConfig as
			| { enabled?: boolean; remoteId?: string }
			| undefined;
		const legacySsh = session.sshRemoteConfig as
			| { enabled?: boolean; remoteId?: string }
			| undefined;
		const sshRemoteId =
			sessionSsh?.enabled && typeof sessionSsh.remoteId === 'string' && sessionSsh.remoteId.trim()
				? sessionSsh.remoteId.trim()
				: legacySsh?.enabled && typeof legacySsh.remoteId === 'string' && legacySsh.remoteId.trim()
					? legacySsh.remoteId.trim()
					: null;

		if (sshRemoteId) {
			pushRoot(session.remoteCwd, sshRemoteId);
			pushRoot(session.cwd, sshRemoteId);
			pushRoot(session.projectRoot, sshRemoteId);
			pushRoot(session.fullPath, sshRemoteId);
		} else {
			pushRoot(session.cwd, null);
			pushRoot(session.projectRoot, null);
			pushRoot(session.fullPath, null);
		}
	}

	return results;
}

/**
 * Verify that `repoRoot` is at or inside a registered Maestro workspace so
 * `crew:validate-repo-file-path` cannot be abused as an arbitrary host-path oracle.
 */
export function isRegisteredMaestroWorkspaceRoot(
	repoRoot: string,
	options: {
		sshRemoteId?: string | null;
		workspaces?: readonly RegisteredCrewWorkspace[];
	} = {}
): boolean {
	if (typeof repoRoot !== 'string') return false;
	const trimmed = repoRoot.trim();
	if (!trimmed || trimmed.includes('\0')) return false;

	const workspaces = options.workspaces ?? getRegisteredMaestroWorkspaces();
	if (workspaces.length === 0) return false;

	const sshRemoteId =
		typeof options.sshRemoteId === 'string' && options.sshRemoteId.trim().length > 0
			? options.sshRemoteId.trim()
			: null;

	if (sshRemoteId) {
		if (!trimmed.startsWith('/')) return false;
		const normalizedCandidate = path.posix.normalize(trimmed);
		for (const ws of workspaces) {
			if (ws.sshRemoteId !== sshRemoteId) continue;
			if (typeof ws.root !== 'string' || !ws.root.startsWith('/')) continue;
			const normalizedRoot = path.posix.normalize(ws.root);
			if (isPathAtOrUnderRoot(normalizedCandidate, normalizedRoot)) {
				return true;
			}
		}
		return false;
	}

	const candidateReal = foldPathCase(realpathThroughAncestor(path.resolve(trimmed)));
	for (const ws of workspaces) {
		if (ws.sshRemoteId) continue;
		if (typeof ws.root !== 'string' || !ws.root.trim()) continue;
		const wsReal = foldPathCase(realpathThroughAncestor(path.resolve(ws.root)));
		if (isPathWithin(candidateReal, wsReal)) {
			return true;
		}
	}
	return false;
}
