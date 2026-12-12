/**
 * Renderer helper for computing & syncing the active Maestro session's
 * non-reversible Crew `workspaceHash` (`sha256(resolvedPath).slice(0, 16)`).
 *
 * Prefers host-resolved canonical workspace hashes when available so symlinked
 * checkouts match `hashWorkspacePath()` in `src/main/crew/path-safety.ts` byte-for-byte.
 * Falls back to platform-native WebCrypto (`globalThis.crypto.subtle.digest('SHA-256', ...)`)
 * in secure contexts, and to a zero-dependency FIPS 180-4 SHA-256 implementation when
 * `crypto.subtle` is unavailable (for example, plain-HTTP LAN connections).
 */

import { useEffect, useRef, useState } from 'react';
import { useCrewStore } from '../stores/crewStore';
import { useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { isSessionRemote } from './sessionHelpers';

const MAX_CACHE_ENTRIES = 128;
const hashCache = new Map<string, string>();

type HostDiffAttributionFn = (req?: {
	cwd?: string;
	files?: string[];
}) => Promise<{ workspaceHash?: string } | null | undefined>;

let hostHashCaches = new WeakMap<HostDiffAttributionFn, Map<string, string | null>>();
let hostHashInFlight = new WeakMap<
	HostDiffAttributionFn,
	Map<string, Promise<string | undefined>>
>();

// Standard FIPS 180-4 SHA-256 round constants (first 32 bits of cube roots of first 64 primes).
const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8Bytes(input: string): Uint8Array<ArrayBuffer> {
	if (typeof TextEncoder !== 'undefined') {
		return new TextEncoder().encode(input);
	}
	const out: number[] = [];
	for (let i = 0; i < input.length; i++) {
		let code = input.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
			const next = input.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
				i++;
			}
		}
		if (code < 0x80) {
			out.push(code);
		} else if (code < 0x800) {
			out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
		} else if (code < 0x10000) {
			out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
		} else {
			out.push(
				0xf0 | (code >> 18),
				0x80 | ((code >> 12) & 0x3f),
				0x80 | ((code >> 6) & 0x3f),
				0x80 | (code & 0x3f)
			);
		}
	}
	return new Uint8Array(out);
}

/**
 * Pure-JS FIPS 180-4 SHA-256 fallback used when `globalThis.crypto.subtle` is unavailable
 * (e.g. plain-HTTP LAN connections where WebCrypto secure-context APIs are absent).
 */
function sha256HexBytes(bytes: Uint8Array): string {
	const byteLen = bytes.length;
	const paddedLen = (((byteLen + 9 + 63) >> 6) << 6) >>> 0;
	const padded = new Uint8Array(paddedLen);
	padded.set(bytes);
	padded[byteLen] = 0x80;
	const bitLenHi = Math.floor(byteLen / 0x20000000);
	const bitLenLo = (byteLen << 3) >>> 0;
	const view = new DataView(padded.buffer);
	view.setUint32(paddedLen - 8, bitLenHi, false);
	view.setUint32(paddedLen - 4, bitLenLo, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;

	const w = new Uint32Array(64);
	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i++) {
			w[i] = view.getUint32(offset + i * 4, false);
		}
		for (let i = 16; i < 64; i++) {
			const w15 = w[i - 15];
			const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
			const w2 = w[i - 2];
			const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;
		for (let i = 0; i < 64; i++) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}
		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}

	return [h0, h1, h2, h3, h4, h5, h6, h7]
		.map((word) => word.toString(16).padStart(8, '0'))
		.join('');
}

function setBoundedCache<T>(map: Map<string, T>, key: string, value: T): void {
	if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
		const oldestKey = map.keys().next().value;
		if (oldestKey !== undefined) map.delete(oldestKey);
	}
	map.set(key, value);
}

function getHostCanonicalHashBridge(): HostDiffAttributionFn | null {
	if (useSettingsStore.getState().encoreFeatures?.crew !== true) return null;
	if (typeof window === 'undefined') return null;
	const fn = window.maestro?.crew?.getDiffAttribution;
	return typeof fn === 'function' ? (fn as HostDiffAttributionFn) : null;
}

function getHostCacheMap(bridge: HostDiffAttributionFn): Map<string, string | null> {
	let map = hostHashCaches.get(bridge);
	if (!map) {
		map = new Map<string, string | null>();
		hostHashCaches.set(bridge, map);
	}
	return map;
}

function getHostInFlightMap(
	bridge: HostDiffAttributionFn
): Map<string, Promise<string | undefined>> {
	let map = hostHashInFlight.get(bridge);
	if (!map) {
		map = new Map<string, Promise<string | undefined>>();
		hostHashInFlight.set(bridge, map);
	}
	return map;
}

async function resolveHostCanonicalHash(
	normalizedPath: string,
	bridge: HostDiffAttributionFn
): Promise<string | undefined> {
	const cache = getHostCacheMap(bridge);
	if (cache.has(normalizedPath)) {
		return cache.get(normalizedPath) ?? undefined;
	}
	const inFlight = getHostInFlightMap(bridge);
	const existing = inFlight.get(normalizedPath);
	if (existing) return existing;

	let callPromise: Promise<{ workspaceHash?: string } | null | undefined>;
	try {
		callPromise = Promise.resolve(bridge({ cwd: normalizedPath, files: [] }));
	} catch (err) {
		callPromise = Promise.reject(err);
	}

	const probe = callPromise
		.then((res) => {
			const hostHash = normalizeHostWorkspaceHash(res?.workspaceHash);
			setBoundedCache(cache, normalizedPath, hostHash ?? null);
			if (hostHash) {
				setBoundedCache(hashCache, normalizedPath, hostHash);
			}
			return hostHash;
		})
		.catch(() => {
			setBoundedCache(cache, normalizedPath, null);
			return undefined;
		})
		.finally(() => {
			inFlight.delete(normalizedPath);
		});

	inFlight.set(normalizedPath, probe);
	return probe;
}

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
	projectPath: string | null | undefined,
	options?: { resolveOnHost?: boolean }
): string | undefined {
	const normalized = normalizeWorkspacePathForHash(projectPath);
	if (!normalized) return undefined;
	const hostBridge = options?.resolveOnHost === false ? null : getHostCanonicalHashBridge();
	if (hostBridge) {
		const hostEntry = getHostCacheMap(hostBridge).get(normalized);
		if (typeof hostEntry === 'string') return hostEntry;
		if (hostEntry === undefined) return undefined;
	}
	return hashCache.get(normalized);
}

/**
 * Synchronously compute the lexical 16-hex-char SHA-256 workspace hash for a path using
 * the pure-JS FIPS 180-4 SHA-256 implementation (matches Node `crypto.createHash('sha256')`).
 */
export function computeCrewWorkspaceHashSync(
	projectPath: string | null | undefined
): string | undefined {
	const normalized = normalizeWorkspacePathForHash(projectPath);
	if (!normalized) return undefined;
	const cached = hashCache.get(normalized);
	if (cached) return cached;
	const hash = sha256HexBytes(encodeUtf8Bytes(normalized)).slice(0, 16);
	setBoundedCache(hashCache, normalized, hash);
	return hash;
}

/** Return a trimmed host-computed workspace hash if valid, otherwise `undefined`. */
function normalizeHostWorkspaceHash(hash: string | null | undefined): string | undefined {
	const trimmed = (hash ?? '').trim();
	if (!trimmed || trimmed === 'unknown-workspace') return undefined;
	return trimmed;
}

/**
 * Compute the 16-hex-char SHA-256 workspace hash matching `hashWorkspacePath()`.
 * - Prefers an explicit `hostWorkspaceHash` when supplied.
 * - Resolves the canonical hash on the host via `window.maestro.crew.getDiffAttribution`
 *   when available for local paths (so symlinked checkouts match `fs.realpathSync`).
 * - Uses platform-native WebCrypto (`crypto.subtle`) in secure contexts and falls back
 *   to pure-JS FIPS 180-4 SHA-256 when `crypto.subtle` is unavailable (plain-HTTP LAN).
 */
export async function computeCrewWorkspaceHash(
	projectPath: string | null | undefined,
	hostWorkspaceHash?: string | null,
	options?: { resolveOnHost?: boolean }
): Promise<string | undefined> {
	const preferredHostHash = normalizeHostWorkspaceHash(hostWorkspaceHash);
	if (preferredHostHash) return preferredHostHash;

	const normalized = normalizeWorkspacePathForHash(projectPath);
	if (!normalized) return undefined;

	const hostBridge = options?.resolveOnHost === false ? null : getHostCanonicalHashBridge();
	if (hostBridge) {
		const canonicalHostHash = await resolveHostCanonicalHash(normalized, hostBridge);
		if (canonicalHostHash) return canonicalHostHash;
	}

	const cached = hashCache.get(normalized);
	if (cached) return cached;

	const bytes = encodeUtf8Bytes(normalized);
	let hash: string | undefined;
	const subtle = globalThis.crypto?.subtle;
	if (subtle && typeof subtle.digest === 'function') {
		try {
			const digestBuffer = await subtle.digest('SHA-256', bytes);
			const digestBytes = new Uint8Array(digestBuffer);
			let hex = '';
			for (let i = 0; i < digestBytes.length; i++) {
				hex += digestBytes[i].toString(16).padStart(2, '0');
			}
			hash = hex.slice(0, 16);
		} catch {
			hash = undefined;
		}
	}

	if (!hash) {
		hash = sha256HexBytes(bytes).slice(0, 16);
	}

	setBoundedCache(hashCache, normalized, hash);
	return hash;
}

/** Clear the in-memory hash caches (useful in unit tests). */
export function clearCrewWorkspaceHashCache(): void {
	hashCache.clear();
	hostHashCaches = new WeakMap();
	hostHashInFlight = new WeakMap();
}

/**
 * Local React hook that resolves the 16-hex-char Crew `workspaceHash` for either an
 * explicit directory path (`path`) or the active Maestro session, WITHOUT writing to
 * `crewStore.workspaceHash`.
 *
 * The returned `hash` is strictly bound to the current normalized path so switching
 * sessions or changing working directories can never leak a previous path's hash on
 * the first render. `pending` is true only while an uncached path is actively resolving;
 * terminal resolution failures set `failed: true` and `pending: false`.
 */
export function useResolvedCrewWorkspaceHash(
	options: {
		path?: string | null;
		hostWorkspaceHash?: string | null;
		isRemote?: boolean;
		resolveOnHost?: boolean;
		enabled?: boolean;
	} = {}
): {
	hash: string | undefined;
	pending: boolean;
	failed: boolean;
	normalizedPath: string;
} {
	const { path, hostWorkspaceHash, isRemote, resolveOnHost = true, enabled = true } = options;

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

	const targetPath = path !== undefined ? path : activeSessionPath;
	const effectiveIsRemote = isRemote ?? activeSessionIsRemote;
	const shouldResolveOnHost = resolveOnHost && !effectiveIsRemote;
	const normalizedPath = normalizeWorkspacePathForHash(targetPath);
	const preferredHostHash = normalizeHostWorkspaceHash(hostWorkspaceHash);

	const [resolvedState, setResolvedState] = useState<{
		path: string;
		resolveOnHost: boolean;
		hash: string | undefined;
		failed: boolean;
	} | null>(() => {
		if (!enabled || !normalizedPath) return null;
		const cached = getCachedCrewWorkspaceHash(normalizedPath, {
			resolveOnHost: shouldResolveOnHost,
		});
		return cached
			? { path: normalizedPath, resolveOnHost: shouldResolveOnHost, hash: cached, failed: false }
			: null;
	});

	useEffect(() => {
		if (!enabled || preferredHostHash || !normalizedPath) {
			return;
		}
		const cached = getCachedCrewWorkspaceHash(normalizedPath, {
			resolveOnHost: shouldResolveOnHost,
		});
		if (cached) {
			setResolvedState((prev) =>
				prev?.path === normalizedPath &&
				prev.resolveOnHost === shouldResolveOnHost &&
				prev.hash === cached &&
				!prev.failed
					? prev
					: {
							path: normalizedPath,
							resolveOnHost: shouldResolveOnHost,
							hash: cached,
							failed: false,
						}
			);
			return;
		}
		let cancelled = false;
		void computeCrewWorkspaceHash(normalizedPath, undefined, {
			resolveOnHost: shouldResolveOnHost,
		})
			.then((computed) => {
				if (cancelled) return;
				setResolvedState({
					path: normalizedPath,
					resolveOnHost: shouldResolveOnHost,
					hash: computed,
					failed: !computed,
				});
			})
			.catch(() => {
				if (cancelled) return;
				setResolvedState({
					path: normalizedPath,
					resolveOnHost: shouldResolveOnHost,
					hash: undefined,
					failed: true,
				});
			});
		return () => {
			cancelled = true;
		};
	}, [enabled, preferredHostHash, normalizedPath, shouldResolveOnHost]);

	if (!enabled) {
		return { hash: undefined, pending: false, failed: false, normalizedPath };
	}

	if (preferredHostHash) {
		return { hash: preferredHostHash, pending: false, failed: false, normalizedPath };
	}

	if (!normalizedPath) {
		return { hash: undefined, pending: false, failed: false, normalizedPath };
	}

	const cached = getCachedCrewWorkspaceHash(normalizedPath, {
		resolveOnHost: shouldResolveOnHost,
	});
	const stateMatches =
		resolvedState?.path === normalizedPath && resolvedState.resolveOnHost === shouldResolveOnHost;
	const hash = cached ?? (stateMatches ? resolvedState.hash : undefined);
	const failed = !hash && stateMatches && resolvedState.failed;
	return {
		hash,
		pending: !hash && !failed,
		failed,
		normalizedPath,
	};
}

/**
 * React hook that keeps `crewStore.workspaceHash` synchronized with either an
 * explicit session path (`explicitPath`) or the active Maestro session in `useSessionStore`.
 *
 * Pass `syncToStore: false` for drill-in or view-local scopes so they never overwrite
 * Crew HQ's shared global `workspaceHash`.
 */
export function useSyncCrewWorkspaceHash(
	options: {
		explicitPath?: string | null;
		hostWorkspaceHash?: string | null;
		isRemote?: boolean;
		enabled?: boolean;
		syncToStore?: boolean;
	} = {}
): string | undefined {
	const { explicitPath, hostWorkspaceHash, isRemote, enabled = true, syncToStore = true } = options;

	const activeSessionId = useSessionStore((s) =>
		explicitPath !== undefined ? null : s.activeSessionId
	);
	const activeSessionPath = useSessionStore((s) => {
		if (explicitPath !== undefined) return null;
		const active = s.sessions.find((sess) => sess.id === s.activeSessionId);
		return active?.cwd || active?.projectRoot || null;
	});
	const activeSessionIsRemote = useSessionStore((s) => {
		if (explicitPath !== undefined || isRemote !== undefined) return false;
		const active = s.sessions.find((sess) => sess.id === s.activeSessionId);
		return isSessionRemote(active);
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
	const effectiveIsRemote = isRemote ?? activeSessionIsRemote;
	const shouldResolveOnHost = !effectiveIsRemote;
	const normalizedTargetPath = normalizeWorkspacePathForHash(targetPath);
	const preferredHostHash =
		normalizeHostWorkspaceHash(hostWorkspaceHash) ??
		(explicitPath === undefined && !normalizedTargetPath ? hostTaskWorkspaceHash : undefined);
	const [localResolved, setLocalResolved] = useState<{
		path: string;
		resolveOnHost: boolean;
		hash: string;
	} | null>(() => {
		if (!enabled || !normalizedTargetPath) return null;
		const cached = getCachedCrewWorkspaceHash(normalizedTargetPath, {
			resolveOnHost: shouldResolveOnHost,
		});
		return cached
			? { path: normalizedTargetPath, resolveOnHost: shouldResolveOnHost, hash: cached }
			: null;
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

		if (!normalizedTargetPath) {
			if (syncToStore && (hadSyncedPathRef.current || hasAnySession)) {
				// Only clear workspaceHash if we previously synced one from a session or
				// sessions exist and the active session has no workspace path.
				hadSyncedPathRef.current = false;
				if (useCrewStore.getState().workspaceHash !== undefined) {
					useCrewStore.getState().setWorkspaceHash(undefined);
				}
			}
			return;
		}

		if (syncToStore) {
			hadSyncedPathRef.current = true;
		}
		const cached = getCachedCrewWorkspaceHash(normalizedTargetPath, {
			resolveOnHost: shouldResolveOnHost,
		});
		if (cached) {
			if (syncToStore) {
				if (useCrewStore.getState().workspaceHash !== cached) {
					useCrewStore.getState().setWorkspaceHash(cached);
				}
			} else {
				setLocalResolved((prev) =>
					prev?.path === normalizedTargetPath &&
					prev.resolveOnHost === shouldResolveOnHost &&
					prev.hash === cached
						? prev
						: { path: normalizedTargetPath, resolveOnHost: shouldResolveOnHost, hash: cached }
				);
			}
			return;
		}

		let cancelled = false;
		void computeCrewWorkspaceHash(normalizedTargetPath, undefined, {
			resolveOnHost: shouldResolveOnHost,
		}).then((hash) => {
			if (cancelled || !hash) return;
			if (syncToStore) {
				if (useCrewStore.getState().workspaceHash !== hash) {
					useCrewStore.getState().setWorkspaceHash(hash);
				}
			} else {
				setLocalResolved({
					path: normalizedTargetPath,
					resolveOnHost: shouldResolveOnHost,
					hash,
				});
			}
		});

		return () => {
			cancelled = true;
		};
	}, [
		enabled,
		preferredHostHash,
		normalizedTargetPath,
		shouldResolveOnHost,
		hasAnySession,
		syncToStore,
	]);

	if (!syncToStore) {
		if (!enabled) return undefined;
		if (preferredHostHash) return preferredHostHash;
		if (!normalizedTargetPath) return undefined;
		return (
			getCachedCrewWorkspaceHash(normalizedTargetPath, {
				resolveOnHost: shouldResolveOnHost,
			}) ??
			(localResolved?.path === normalizedTargetPath &&
			localResolved.resolveOnHost === shouldResolveOnHost
				? localResolved.hash
				: undefined)
		);
	}

	return storeWorkspaceHash;
}
