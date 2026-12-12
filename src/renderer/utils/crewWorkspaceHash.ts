/**
 * Renderer helper for computing & syncing the active Maestro session's
 * non-reversible Crew `workspaceHash` (`sha256(resolvedPath).slice(0, 16)`).
 *
 * Uses platform-native WebCrypto (`globalThis.crypto.subtle.digest('SHA-256', ...)`)
 * with path normalization matching Node's `path.resolve()` so renderer workspace
 * hashes match `hashWorkspacePath()` in `src/main/crew/ingestors/maestro-session-tap.ts`
 * byte-for-byte.
 */

import { useEffect, useRef } from 'react';
import { useCrewStore } from '../stores/crewStore';
import { useSessionStore } from '../stores/sessionStore';

const MAX_CACHE_ENTRIES = 128;
const hashCache = new Map<string, string>();

/**
 * Normalize an absolute POSIX or Windows path to match Node's `path.resolve(input)`.
 * Returns `''` for empty inputs.
 */
export function normalizeWorkspacePathForHash(rawPath: string | null | undefined): string {
	const trimmed = (rawPath ?? '').trim();
	if (!trimmed) return '';

	// Windows drive path (e.g. C:\Users\foo or C:/Users/foo).
	// Fold the drive letter to lowercase to match `hashWorkspacePath()` in `src/main/crew/path-safety.ts`.
	const winDriveMatch = /^([A-Za-z]:)([\\/].*)?$/.exec(trimmed);
	if (winDriveMatch) {
		const drive = winDriveMatch[1].toLowerCase();
		const rest = winDriveMatch[2] ?? '\\';
		const rawParts = rest.split(/[\\/]+/);
		const resolvedParts: string[] = [];
		for (const part of rawParts) {
			if (!part || part === '.') continue;
			if (part === '..') {
				resolvedParts.pop();
			} else {
				resolvedParts.push(part);
			}
		}
		return resolvedParts.length === 0 ? `${drive}\\` : `${drive}\\${resolvedParts.join('\\')}`;
	}

	// POSIX absolute path (or fallback normalized path)
	const isAbsolute = trimmed.startsWith('/');
	const rawParts = trimmed.split(/\/+/);
	const resolvedParts: string[] = [];
	for (const part of rawParts) {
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
	if (isAbsolute) {
		return resolvedParts.length === 0 ? '/' : `/${resolvedParts.join('/')}`;
	}
	return resolvedParts.join('/');
}

/** Read a previously computed workspace hash synchronously from the bounded cache. */
export function getCachedCrewWorkspaceHash(
	projectPath: string | null | undefined
): string | undefined {
	const normalized = normalizeWorkspacePathForHash(projectPath);
	if (!normalized) return undefined;
	return hashCache.get(normalized);
}

/** Return a trimmed host-computed workspace hash if valid, otherwise `undefined`. */
function normalizeHostWorkspaceHash(hash: string | null | undefined): string | undefined {
	const trimmed = (hash ?? '').trim();
	if (!trimmed || trimmed === 'unknown-workspace') return undefined;
	return trimmed;
}

/**
 * Compute the 16-hex-char SHA-256 workspace hash matching `hashWorkspacePath()`
 * using platform-native WebCrypto (`crypto.subtle`).
 * Prefers a host-computed `hostWorkspaceHash` when supplied (e.g. for symlinked paths).
 */
export async function computeCrewWorkspaceHash(
	projectPath: string | null | undefined,
	hostWorkspaceHash?: string | null
): Promise<string | undefined> {
	const preferredHostHash = normalizeHostWorkspaceHash(hostWorkspaceHash);
	if (preferredHostHash) return preferredHostHash;

	const normalized = normalizeWorkspacePathForHash(projectPath);
	if (!normalized) return undefined;

	const cached = hashCache.get(normalized);
	if (cached) return cached;

	const subtle = globalThis.crypto?.subtle;
	if (!subtle || typeof subtle.digest !== 'function') {
		return undefined;
	}

	const bytes = new TextEncoder().encode(normalized);
	const digestBuffer = await subtle.digest('SHA-256', bytes);
	const digestBytes = new Uint8Array(digestBuffer);
	let hex = '';
	for (let i = 0; i < digestBytes.length; i++) {
		hex += digestBytes[i].toString(16).padStart(2, '0');
	}
	const hash = hex.slice(0, 16);

	if (hashCache.size >= MAX_CACHE_ENTRIES) {
		const oldestKey = hashCache.keys().next().value;
		if (oldestKey !== undefined) hashCache.delete(oldestKey);
	}
	hashCache.set(normalized, hash);
	return hash;
}

/** Clear the in-memory hash cache (useful in unit tests). */
export function clearCrewWorkspaceHashCache(): void {
	hashCache.clear();
}

/**
 * React hook that keeps `crewStore.workspaceHash` synchronized with either an
 * explicit session path (`explicitPath`) or the active Maestro session in `useSessionStore`.
 */
export function useSyncCrewWorkspaceHash(
	options: {
		explicitPath?: string | null;
		hostWorkspaceHash?: string | null;
		enabled?: boolean;
	} = {}
): string | undefined {
	const { explicitPath, hostWorkspaceHash, enabled = true } = options;

	const activeSessionId = useSessionStore((s) =>
		explicitPath !== undefined ? null : s.activeSessionId
	);
	const activeSessionPath = useSessionStore((s) => {
		if (explicitPath !== undefined) return null;
		const active = s.sessions.find((sess) => sess.id === s.activeSessionId);
		return active?.cwd || active?.projectRoot || null;
	});
	const hostTaskWorkspaceHash = useCrewStore((s) => {
		if (!activeSessionId) return undefined;
		const matchingTask = s.tasks.find(
			(task) =>
				task.maestroSessionId === activeSessionId &&
				normalizeHostWorkspaceHash(task.workspaceHash) !== undefined
		);
		return matchingTask ? normalizeHostWorkspaceHash(matchingTask.workspaceHash) : undefined;
	});
	const hasAnySession = useSessionStore((s) => s.sessions.length > 0);
	const storeWorkspaceHash = useCrewStore((s) => s.workspaceHash);
	const hadSyncedPathRef = useRef(false);

	const targetPath = explicitPath !== undefined ? explicitPath : activeSessionPath;
	const preferredHostHash =
		normalizeHostWorkspaceHash(hostWorkspaceHash) ??
		(explicitPath === undefined ? hostTaskWorkspaceHash : undefined);

	useEffect(() => {
		if (!enabled) return;

		if (preferredHostHash) {
			hadSyncedPathRef.current = true;
			if (useCrewStore.getState().workspaceHash !== preferredHostHash) {
				useCrewStore.getState().setWorkspaceHash(preferredHostHash);
			}
			return;
		}

		const normalized = normalizeWorkspacePathForHash(targetPath);
		if (!normalized) {
			// Only clear workspaceHash if we previously synced one from a session or
			// sessions exist and the active session has no workspace path.
			if (hadSyncedPathRef.current || hasAnySession) {
				hadSyncedPathRef.current = false;
				if (useCrewStore.getState().workspaceHash !== undefined) {
					useCrewStore.getState().setWorkspaceHash(undefined);
				}
			}
			return;
		}

		hadSyncedPathRef.current = true;
		const cached = hashCache.get(normalized);
		if (cached) {
			if (useCrewStore.getState().workspaceHash !== cached) {
				useCrewStore.getState().setWorkspaceHash(cached);
			}
			return;
		}

		let cancelled = false;
		void computeCrewWorkspaceHash(normalized).then((hash) => {
			if (cancelled || !hash) return;
			if (useCrewStore.getState().workspaceHash !== hash) {
				useCrewStore.getState().setWorkspaceHash(hash);
			}
		});

		return () => {
			cancelled = true;
		};
	}, [enabled, preferredHostHash, targetPath, hasAnySession]);

	return storeWorkspaceHash;
}
