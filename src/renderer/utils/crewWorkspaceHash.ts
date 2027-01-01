/**
 * Renderer helper & hook for resolving the canonical 16-hex-char Crew `workspaceHash`
 * (`sha256(canonicalPath).slice(0, 16)`).
 *
 * Delegates resolution to the host `crew:resolve-workspace-hash` IPC handler (which
 * resolves local symlinks via `realpathThroughAncestor` and keeps SSH remote paths
 * strictly lexical without touching the desktop filesystem). Maintains separate
 * bounded local vs. remote caches and never caches transient bridge failures.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useCrewStore } from '../stores/crewStore';
import { useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { isSessionRemote } from './sessionHelpers';
import type { Session } from '../types';

interface InFlightEntry {
	generation: number;
	promise: Promise<string | undefined>;
}

const MAX_CACHE_ENTRIES = 128;
const localCache = new Map<string, string>();
const remoteCache = new Map<string, string>();
const localInFlight = new Map<string, InFlightEntry>();
const remoteInFlight = new Map<string, InFlightEntry>();
const localPathGeneration = new Map<string, number>();

function getLocalGeneration(normalized: string): number {
	return localPathGeneration.get(normalized) ?? 0;
}

function retireLocalPath(normalized: string): void {
	localCache.delete(normalized);
	const nextGen = getLocalGeneration(normalized) + 1;
	localPathGeneration.set(normalized, nextGen);
	const existing = localInFlight.get(normalized);
	if (existing && existing.generation < nextGen) {
		localInFlight.delete(normalized);
	}
}

function setBoundedCache(map: Map<string, string>, key: string, value: string): void {
	if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
		const oldestKey = map.keys().next().value;
		if (oldestKey !== undefined) map.delete(oldestKey);
	}
	map.set(key, value);
}

function normalizeHostWorkspaceHash(hash: string | null | undefined): string | undefined {
	const trimmed = (hash ?? '').trim();
	if (!trimmed || trimmed === 'unknown-workspace') return undefined;
	return trimmed;
}

/** The personal Crew selection belongs to one agent in one working directory. */
export function crewComposerDraftScopeKey(session: Pick<Session, 'id' | 'cwd' | 'projectRoot'>) {
	return `${session.id}::${session.cwd || session.projectRoot || ''}`;
}

export function crewWorkspaceHashCacheKey(normalizedPath: string, isRemote: boolean): string {
	return `${isRemote ? 'remote' : 'local'}::${normalizedPath}`;
}

/**
 * Normalize an absolute POSIX or Windows path lexically.
 * Folds Windows drive letters to lowercase to match `hashWorkspacePath()`.
 * Returns `''` for empty inputs.
 */
export function normalizeWorkspacePathForHash(rawPath: string | null | undefined): string {
	const trimmed = (rawPath ?? '').trim();
	if (!trimmed) return '';

	const winDriveMatch = /^([A-Za-z]:)([\\/].*)?$/.exec(trimmed);
	if (winDriveMatch) {
		const drive = winDriveMatch[1].toLowerCase();
		const resolvedParts: string[] = [];
		for (const part of (winDriveMatch[2] ?? '\\').split(/[\\/]+/)) {
			if (!part || part === '.') continue;
			if (part === '..') resolvedParts.pop();
			else resolvedParts.push(part);
		}
		return resolvedParts.length === 0 ? `${drive}\\` : `${drive}\\${resolvedParts.join('\\')}`;
	}

	const isAbsolute = trimmed.startsWith('/');
	const resolvedParts: string[] = [];
	for (const part of trimmed.split(/\/+/)) {
		if (!part || part === '.') continue;
		if (part === '..') {
			if (resolvedParts.length > 0 && resolvedParts[resolvedParts.length - 1] !== '..') {
				resolvedParts.pop();
			} else if (!isAbsolute) {
				resolvedParts.push('..');
			}
		} else {
			resolvedParts.push(part);
		}
	}
	if (isAbsolute) return resolvedParts.length === 0 ? '/' : `/${resolvedParts.join('/')}`;
	return resolvedParts.join('/');
}

function isRemoteOption(options?: { isRemote?: boolean; resolveOnHost?: boolean }): boolean {
	if (options?.isRemote !== undefined) return options.isRemote;
	if (options?.resolveOnHost === false) return true;
	return false;
}

/** Read a previously resolved workspace hash synchronously from the local or remote cache. */
export function getCachedCrewWorkspaceHash(
	projectPath: string | null | undefined,
	options?: { isRemote?: boolean; resolveOnHost?: boolean }
): string | undefined {
	const normalized = normalizeWorkspacePathForHash(projectPath);
	if (!normalized) return undefined;
	return (isRemoteOption(options) ? remoteCache : localCache).get(normalized);
}

/**
 * Resolve the canonical 16-hex-char SHA-256 Crew workspace hash via the host
 * `crew:resolve-workspace-hash` IPC bridge (with WebCrypto fallback when the
 * IPC bridge is absent, e.g. isolated unit tests).
 *
 * Local and remote (SSH) paths are cached in strictly separate maps so local
 * symlink canonicalization never pollutes SSH remote lookups, and transient
 * bridge failures are never cached.
 */
export async function resolveCrewWorkspaceHash(
	workspacePath: string | null | undefined,
	options?: {
		isRemote?: boolean;
		hostWorkspaceHash?: string | null;
		resolveOnHost?: boolean;
		revalidate?: boolean;
	}
): Promise<string | undefined> {
	const preferred = normalizeHostWorkspaceHash(options?.hostWorkspaceHash);
	if (preferred) return preferred;

	const normalized = normalizeWorkspacePathForHash(workspacePath);
	if (!normalized) return undefined;

	const isRemote = isRemoteOption(options);
	const shouldRevalidate = options?.revalidate === true && !isRemote;
	const cache = isRemote ? remoteCache : localCache;
	const inFlight = isRemote ? remoteInFlight : localInFlight;
	const generation = isRemote ? 0 : getLocalGeneration(normalized);

	if (!shouldRevalidate) {
		const cached = cache.get(normalized);
		if (cached) return cached;
	}

	const pending = inFlight.get(normalized);
	if (pending && (isRemote || pending.generation === generation)) {
		return pending.promise;
	}

	if (shouldRevalidate) {
		cache.delete(normalized);
	}

	const isCurrentGeneration = (): boolean =>
		isRemote || getLocalGeneration(normalized) === generation;

	const resolver = (async (): Promise<string | undefined> => {
		const ipcFn =
			typeof window !== 'undefined' && useSettingsStore.getState().encoreFeatures?.crew === true
				? window.maestro?.crew?.resolveWorkspaceHash
				: undefined;

		if (typeof ipcFn === 'function') {
			const res = await ipcFn({ workspacePath: normalized, isRemote });
			const hash = normalizeHostWorkspaceHash(res?.workspaceHash);
			if (!hash) {
				throw new Error('Host returned an empty workspace hash');
			}
			if (isCurrentGeneration()) {
				setBoundedCache(cache, normalized, hash);
			}
			return hash;
		}

		const subtle = globalThis.crypto?.subtle;
		if (subtle && typeof subtle.digest === 'function') {
			const bytes = new TextEncoder().encode(normalized);
			const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
			let hex = '';
			for (let i = 0; i < 8; i++) {
				hex += digest[i].toString(16).padStart(2, '0');
			}
			if (isCurrentGeneration()) {
				setBoundedCache(cache, normalized, hex);
			}
			return hex;
		}

		throw new Error('Workspace hash resolution is unavailable');
	})().finally(() => {
		if (inFlight.get(normalized)?.promise === resolver) {
			inFlight.delete(normalized);
		}
	});

	inFlight.set(normalized, { generation, promise: resolver });
	return resolver;
}

/** Backwards-compatible alias for `resolveCrewWorkspaceHash`. */
export async function computeCrewWorkspaceHash(
	projectPath: string | null | undefined,
	hostWorkspaceHash?: string | null,
	options?: { isRemote?: boolean; resolveOnHost?: boolean }
): Promise<string | undefined> {
	return resolveCrewWorkspaceHash(projectPath, {
		...options,
		hostWorkspaceHash,
	});
}

/**
 * Deprecated synchronous test-compatibility helper. Production callers MUST use
 * `resolveCrewWorkspaceHash` or `useCrewWorkspaceHash` instead.
 */
export function computeCrewWorkspaceHashSync(
	projectPath: string | null | undefined
): string | undefined {
	const normalized = normalizeWorkspacePathForHash(projectPath);
	if (!normalized) return undefined;
	const cached = localCache.get(normalized) ?? remoteCache.get(normalized);
	if (cached) return cached;
	// Lightweight deterministic 64-bit FNV-1a hex tag (never cached as a SHA-256 hash).
	let h1 = 0x811c9dc5;
	let h2 = 0x050c5d1f;
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ (ch + i), 0x01000193) >>> 0;
	}
	return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/** Clear all in-memory local and remote workspace hash caches. */
export function clearCrewWorkspaceHashCache(): void {
	localCache.clear();
	remoteCache.clear();
	localInFlight.clear();
	remoteInFlight.clear();
	localPathGeneration.clear();
}

export interface UseCrewWorkspaceHashOptions {
	path?: string | null;
	hostWorkspaceHash?: string | null;
	isRemote?: boolean;
	/** @deprecated Use `isRemote` instead. */
	resolveOnHost?: boolean;
	enabled?: boolean;
	/** When true, mirrors the resolved hash into `useCrewStore.workspaceHash`. */
	syncToStore?: boolean;
}

export interface UseCrewWorkspaceHashResult {
	hash: string | undefined;
	pending: boolean;
	error: string | null;
	/** Convenience boolean equivalent to `error !== null`. */
	failed: boolean;
	normalizedPath: string;
	retry: () => void;
}

/**
 * Single React hook for resolving (and optionally store-syncing) the canonical Crew
 * `workspaceHash` for an explicit directory path or the active Maestro session.
 */
export function useCrewWorkspaceHash(
	options: UseCrewWorkspaceHashOptions = {}
): UseCrewWorkspaceHashResult {
	const {
		path,
		hostWorkspaceHash,
		isRemote,
		resolveOnHost,
		enabled = true,
		syncToStore = false,
	} = options;

	const activeSessionId = useSessionStore((s) => (path !== undefined ? null : s.activeSessionId));
	const activeSessionPath = useSessionStore((s) => {
		if (path !== undefined) return null;
		const active = s.sessions.find((sess) => sess.id === s.activeSessionId);
		return active?.cwd || active?.projectRoot || null;
	});
	const activeSessionIsRemote = useSessionStore((s) => {
		if (path !== undefined || isRemote !== undefined) return false;
		const active = s.sessions.find((sess) => sess.id === s.activeSessionId);
		return isSessionRemote(active);
	});
	const hasAnySession = useSessionStore((s) => (syncToStore ? s.sessions.length > 0 : false));
	const hadSyncedPathRef = useRef(false);

	const targetPath = path !== undefined ? path : activeSessionPath;
	const effectiveIsRemote =
		isRemote !== undefined ? isRemote : resolveOnHost === false ? true : activeSessionIsRemote;
	const normalizedPath = normalizeWorkspacePathForHash(targetPath);
	const preferredHostHash = normalizeHostWorkspaceHash(hostWorkspaceHash);

	const [activationEpoch, setActivationEpoch] = useState(0);
	const [prevEnabled, setPrevEnabled] = useState(enabled);
	if (enabled !== prevEnabled) {
		setPrevEnabled(enabled);
		if (enabled) {
			setActivationEpoch((e) => e + 1);
		}
	}

	const [retryNonce, setRetryNonce] = useState(0);
	const retry = useCallback(() => {
		setRetryNonce((n) => n + 1);
	}, []);

	const activationKey = `${effectiveIsRemote ? 'remote' : 'local'}::${normalizedPath}::${activeSessionId ?? ''}::${activationEpoch}::${retryNonce}`;

	const [resolved, setResolved] = useState<{
		activationKey: string;
		hash: string | undefined;
		error: string | null;
	} | null>(() => {
		if (!enabled || !normalizedPath || !effectiveIsRemote) return null;
		const cached = getCachedCrewWorkspaceHash(normalizedPath, { isRemote: true });
		return cached ? { activationKey, hash: cached, error: null } : null;
	});

	useEffect(() => {
		if (!enabled) return;

		if (preferredHostHash) {
			if (syncToStore) {
				hadSyncedPathRef.current = true;
				if (useCrewStore.getState().workspaceHash !== preferredHostHash) {
					useCrewStore.getState().setWorkspaceHash(preferredHostHash);
				}
			}
			return;
		}

		if (!normalizedPath) {
			if (syncToStore && (hadSyncedPathRef.current || hasAnySession)) {
				hadSyncedPathRef.current = false;
				if (useCrewStore.getState().workspaceHash !== undefined) {
					useCrewStore.getState().setWorkspaceHash(undefined);
				}
			}
			return;
		}

		if (syncToStore) hadSyncedPathRef.current = true;

		if (effectiveIsRemote) {
			const cached = getCachedCrewWorkspaceHash(normalizedPath, { isRemote: true });
			if (cached) {
				setResolved((prev) =>
					prev?.activationKey === activationKey && prev.hash === cached && prev.error === null
						? prev
						: { activationKey, hash: cached, error: null }
				);
				if (syncToStore && useCrewStore.getState().workspaceHash !== cached) {
					useCrewStore.getState().setWorkspaceHash(cached);
				}
				return;
			}
		}

		let cancelled = false;
		void resolveCrewWorkspaceHash(normalizedPath, {
			isRemote: effectiveIsRemote,
			revalidate: !effectiveIsRemote,
		})
			.then((computed) => {
				if (cancelled) return;
				const err = computed ? null : 'Unable to resolve workspace hash';
				setResolved({
					activationKey,
					hash: computed,
					error: err,
				});
				if (syncToStore) {
					const nextStoreHash = computed ?? undefined;
					if (useCrewStore.getState().workspaceHash !== nextStoreHash) {
						useCrewStore.getState().setWorkspaceHash(nextStoreHash);
					}
				}
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setResolved({
					activationKey,
					hash: undefined,
					error: err instanceof Error ? err.message : String(err),
				});
				if (syncToStore && useCrewStore.getState().workspaceHash !== undefined) {
					useCrewStore.getState().setWorkspaceHash(undefined);
				}
			});

		return () => {
			cancelled = true;
			// Evict local alias cache on deactivation (workspace switch, close, or unmount)
			// so re-activating a retargeted local symlink never hydrates a stale prior hash.
			if (!effectiveIsRemote) {
				retireLocalPath(normalizedPath);
			}
		};
	}, [
		enabled,
		preferredHostHash,
		normalizedPath,
		effectiveIsRemote,
		syncToStore,
		hasAnySession,
		activationKey,
	]);

	if (!enabled) {
		return { hash: undefined, pending: false, error: null, failed: false, normalizedPath, retry };
	}
	if (preferredHostHash) {
		return {
			hash: preferredHostHash,
			pending: false,
			error: null,
			failed: false,
			normalizedPath,
			retry,
		};
	}
	if (!normalizedPath) {
		return { hash: undefined, pending: false, error: null, failed: false, normalizedPath, retry };
	}

	const cached = effectiveIsRemote
		? getCachedCrewWorkspaceHash(normalizedPath, { isRemote: true })
		: undefined;
	const stateMatches = resolved?.activationKey === activationKey;
	const hash = stateMatches ? resolved.hash : cached;
	const error = !hash && stateMatches ? resolved.error : null;

	return {
		hash,
		pending: !hash && error === null,
		error,
		failed: error !== null,
		normalizedPath,
		retry,
	};
}

/** Alias preserving existing callers of `useResolvedCrewWorkspaceHash`. */
export const useResolvedCrewWorkspaceHash = useCrewWorkspaceHash;

/** Thin wrapper preserving `useSyncCrewWorkspaceHash` callers. */
export function useSyncCrewWorkspaceHash(
	options: {
		explicitPath?: string | null;
		hostWorkspaceHash?: string | null;
		isRemote?: boolean;
		enabled?: boolean;
		syncToStore?: boolean;
	} = {}
): string | undefined {
	const syncToStore = options.syncToStore ?? true;
	const storeWorkspaceHash = useCrewStore((s) => (syncToStore ? s.workspaceHash : undefined));
	const { hash, normalizedPath } = useCrewWorkspaceHash({
		path: options.explicitPath,
		hostWorkspaceHash: options.hostWorkspaceHash,
		isRemote: options.isRemote,
		enabled: options.enabled,
		syncToStore,
	});
	if (normalizedPath) return hash;
	return syncToStore ? storeWorkspaceHash : hash;
}
