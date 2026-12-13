/**
 * Argument-level guards for `bridge.invoke` from web (non-CLI) clients.
 *
 * The bridge dispatches ANY registered ipcMain handler for an authenticated
 * browser, including the generic filesystem verbs (`fs:readFile`,
 * `fs:readDir`, `fs:writeFile`, `fs:delete`, ...). Denying the
 * `computerHistory:` namespace (bridgeDenyList.ts) therefore did not, by
 * itself, keep a browser out of the store: it could read, rewrite, or delete
 * `<userData>/computer-history/` through `fs:*`, or read `cli-server.json`
 * for this boot's CLI secret and reconnect as `maestro-cli`.
 *
 * Two guards close that, for web clients only (`client.cli` is exempt: the
 * CLI runs as the local user and already has the files):
 *
 * 1. Protected paths. Every string argument, at any depth in arrays and plain
 *    objects, is resolved like a path (`~` and `file://` expanded,
 *    `path.resolve`, symlinks resolved through the nearest existing ancestor,
 *    case-insensitive on macOS and Windows) and refused when it is inside
 *    `<userData>/computer-history` or is the CLI discovery file. Channels that
 *    destroy, move, or duplicate a whole tree also refuse an ANCESTOR of those
 *    paths, so `fs:delete <userData>` cannot take the store with it and
 *    `fs:copyPath <userData> <elsewhere>` cannot carry it out. On the generic
 *    `fs:` verbs a call whose arguments are too large or too deep to scan is
 *    refused rather than waved through.
 * 2. The Computer History flag. `settings:set` writes that would change
 *    `encoreFeatures.computerHistory`, and the marketplace toggle for that
 *    flag, are refused; a browser may not turn recording on or off. The WS
 *    `set_setting` message applies the same check (see settings.ts).
 *
 * What this does NOT do: the bridge still exposes every other handler to a
 * signed-in browser, which is broad access to the machine by design
 * (web-desktop is the whole app). That includes `process:runCommand` and
 * terminal tabs, so a signed-in browser can read these files with a shell
 * command. This guard keeps the web UI's own file surfaces off the store; it
 * is not a boundary against a signed-in client that sets out to get around it.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { resolveEncoreFeatures } from '../../../shared/encoreFeatureDefaults';
import { COMPUTER_HISTORY_DIR_NAME } from '../../../shared/computer-history/paths';
import { cliServerInfoPath } from '../../../shared/cli-server-discovery';
import {
	foldPathCase,
	isPathWithin,
	realpathThroughAncestor,
} from '../../utils/real-path-containment';

export interface BridgeGuardContext {
	/** Electron userData, or null when it cannot be resolved (tests, headless). */
	userDataDir: string | null;
	/** Current `encoreFeatures` value from the settings store. */
	encoreFeatures: unknown;
	platform: NodeJS.Platform;
}

function defaultContext(): BridgeGuardContext {
	let userDataDir: string | null = null;
	let encoreFeatures: unknown = undefined;
	try {
		// Lazy so this module loads in tests that mock electron without `app`.
		const { app } = require('electron') as typeof import('electron');
		userDataDir = app?.getPath?.('userData') ?? null;
	} catch {
		userDataDir = null;
	}
	try {
		const { getSettingsStore } =
			require('../../stores/getters') as typeof import('../../stores/getters');
		encoreFeatures = getSettingsStore().get('encoreFeatures');
	} catch {
		encoreFeatures = undefined;
	}
	return { userDataDir, encoreFeatures, platform: process.platform };
}

let contextProvider: () => BridgeGuardContext = defaultContext;

/** Test seam. Pass null to restore the Electron-backed default. */
export function setBridgeGuardContextProvider(provider: (() => BridgeGuardContext) | null): void {
	contextProvider = provider ?? defaultContext;
	protectedPathsSnapshot = null;
	realpathLru.clear();
}

const PROTECTED_PATHS_TTL_MS = 2_000;
const REALPATH_LRU_TTL_MS = 2_000;
const REALPATH_LRU_MAX = 256;

interface ProtectedPathsSnapshot {
	key: string;
	cachedAt: number;
	protectedRoots: Array<{ raw: string; folded: string }>;
	protectedFiles: Array<{ raw: string; folded: string }>;
	protectedBasenames: Set<string>;
	protectedSegments: Set<string>;
	cwdReal: string;
	cwdFolded: string;
	cwdMtimeMs: number | null;
	cwdIsInsideProtected: boolean;
	cwdIsAncestorOfProtected: boolean;
	cwdSymlinkNames: Set<string> | null;
}

let protectedPathsSnapshot: ProtectedPathsSnapshot | null = null;
const realpathLru = new Map<string, { real: string; at: number }>();

function getCachedRealpath(p: string, now: number): string | undefined {
	const entry = realpathLru.get(p);
	if (!entry) return undefined;
	if (now - entry.at >= REALPATH_LRU_TTL_MS) {
		realpathLru.delete(p);
		return undefined;
	}
	// Refresh LRU order.
	realpathLru.delete(p);
	realpathLru.set(p, entry);
	return entry.real;
}

function setCachedRealpath(p: string, real: string, now: number): void {
	if (realpathLru.has(p)) {
		realpathLru.delete(p);
	} else if (realpathLru.size >= REALPATH_LRU_MAX) {
		const oldestKey = realpathLru.keys().next().value;
		if (oldestKey !== undefined) realpathLru.delete(oldestKey);
	}
	realpathLru.set(p, { real, at: now });
}

/**
 * Resolve symlinks through the nearest existing ancestor, consulting a short-TTL
 * positive-only LRU cache so repeated directory/cwd lookups do not repeat syscalls.
 * Negative (ENOENT) results are never cached so newly created symlinks are seen immediately.
 */
function cachedRealpathThroughAncestor(resolved: string, now: number): string {
	const directHit = getCachedRealpath(resolved, now);
	if (directHit !== undefined) return directHit;

	let current = resolved;
	const rest: string[] = [];
	while (true) {
		const cached = getCachedRealpath(current, now);
		if (cached !== undefined) {
			return rest.length > 0 ? path.join(cached, ...rest.reverse()) : cached;
		}
		try {
			const real = fs.realpathSync.native(current);
			setCachedRealpath(current, real, now);
			return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return resolved;
			rest.push(path.basename(current));
			current = parent;
		}
	}
}

function statCwdMtime(cwd: string): number | null {
	try {
		return fs.statSync(cwd).mtimeMs;
	} catch {
		return null;
	}
}

function readCwdSymlinkNames(cwd: string, platform: NodeJS.Platform): Set<string> | null {
	try {
		const entries = fs.readdirSync(cwd, { withFileTypes: true });
		const symlinks = new Set<string>();
		for (const entry of entries) {
			if (entry.isSymbolicLink()) {
				symlinks.add(foldPathCase(entry.name, platform));
			}
		}
		return symlinks;
	} catch {
		return null;
	}
}

function addPathSegments(target: Set<string>, p: string, platform: NodeJS.Platform): void {
	const folded = foldPathCase(p, platform);
	for (const part of folded.split(/[/\\]+/)) {
		if (part) target.add(part);
	}
}

function getProtectedPathsSnapshot(ctx: BridgeGuardContext, now: number): ProtectedPathsSnapshot {
	const cliInfo = cliServerInfoPath();
	const cwd = process.cwd();
	const key = `${ctx.userDataDir ?? ''}\0${cliInfo}\0${ctx.platform}\0${cwd}`;
	if (
		protectedPathsSnapshot &&
		protectedPathsSnapshot.key === key &&
		now - protectedPathsSnapshot.cachedAt < PROTECTED_PATHS_TTL_MS
	) {
		const mtimeMs = statCwdMtime(cwd);
		if (mtimeMs !== null && mtimeMs === protectedPathsSnapshot.cwdMtimeMs) {
			return protectedPathsSnapshot;
		}
	}

	const roots: string[] = [];
	const files: string[] = [cliInfo];
	if (ctx.userDataDir) {
		roots.push(path.join(ctx.userDataDir, COMPUTER_HISTORY_DIR_NAME));
		files.push(path.join(ctx.userDataDir, 'cli-server.json'));
	}
	for (const f of [...files]) files.push(`${f}.tmp`);
	const fold = (p: string) => foldPathCase(realpathThroughAncestor(path.resolve(p)), ctx.platform);
	const protectedRoots = roots.map((r) => ({ raw: r, folded: fold(r) }));
	const protectedFiles = files.map((f) => ({ raw: f, folded: fold(f) }));

	const protectedBasenames = new Set<string>();
	const protectedSegments = new Set<string>();
	for (const root of protectedRoots) {
		protectedBasenames.add(foldPathCase(path.basename(root.raw), ctx.platform));
		protectedBasenames.add(foldPathCase(path.basename(root.folded), ctx.platform));
		addPathSegments(protectedSegments, root.raw, ctx.platform);
		addPathSegments(protectedSegments, root.folded, ctx.platform);
	}
	for (const file of protectedFiles) {
		protectedBasenames.add(foldPathCase(path.basename(file.raw), ctx.platform));
		protectedBasenames.add(foldPathCase(path.basename(file.folded), ctx.platform));
		addPathSegments(protectedSegments, file.raw, ctx.platform);
		addPathSegments(protectedSegments, file.folded, ctx.platform);
	}

	const cwdReal = realpathThroughAncestor(cwd);
	const cwdFolded = foldPathCase(cwdReal, ctx.platform);
	setCachedRealpath(cwd, cwdReal, now);

	let cwdIsInsideProtected = false;
	let cwdIsAncestorOfProtected = false;
	for (const root of protectedRoots) {
		if (isPathWithin(cwdFolded, root.folded)) cwdIsInsideProtected = true;
		if (isPathWithin(root.folded, cwdFolded)) cwdIsAncestorOfProtected = true;
	}
	for (const file of protectedFiles) {
		if (cwdFolded === file.folded) cwdIsInsideProtected = true;
		if (isPathWithin(file.folded, cwdFolded)) cwdIsAncestorOfProtected = true;
	}

	const snapshot: ProtectedPathsSnapshot = {
		key,
		cachedAt: now,
		protectedRoots,
		protectedFiles,
		protectedBasenames,
		protectedSegments,
		cwdReal,
		cwdFolded,
		cwdMtimeMs: statCwdMtime(cwd),
		cwdIsInsideProtected,
		cwdIsAncestorOfProtected,
		cwdSymlinkNames: readCwdSymlinkNames(cwd, ctx.platform),
	};
	protectedPathsSnapshot = snapshot;
	return snapshot;
}

/**
 * True when a trimmed single-segment string is provably unable to resolve to a
 * protected path (or an ancestor of one on destructive channels), avoiding
 * `path.resolve` + `realpathSync.native` syscalls on plain object keys, UUIDs,
 * status labels, and prose.
 */
function canFastRejectSingleSegment(
	v: string,
	snapshot: ProtectedPathsSnapshot,
	platform: NodeJS.Platform,
	destructive: boolean
): boolean {
	if (snapshot.cwdIsInsideProtected || snapshot.cwdSymlinkNames === null) return false;
	if (v === '.' || v === '..' || v.startsWith('~') || v.startsWith('file://')) return false;
	if (v.includes('/') || v.includes('\\')) return false;
	const colonIdx = v.indexOf(':');
	if (colonIdx >= 0) {
		if (colonIdx === 1) return false;
		if (platform === 'win32') {
			const baseBeforeColon = foldPathCase(v.slice(0, colonIdx), platform);
			if (
				snapshot.protectedBasenames.has(baseBeforeColon) ||
				snapshot.cwdSymlinkNames.has(baseBeforeColon) ||
				(destructive &&
					snapshot.cwdIsAncestorOfProtected &&
					snapshot.protectedSegments.has(baseBeforeColon))
			) {
				return false;
			}
		}
	}
	const folded = foldPathCase(v, platform);
	if (snapshot.protectedBasenames.has(folded)) return false;
	if (snapshot.cwdSymlinkNames.has(folded)) return false;
	if (destructive && snapshot.cwdIsAncestorOfProtected && snapshot.protectedSegments.has(folded)) {
		return false;
	}
	return true;
}

/**
 * Channels where an ancestor of a protected path is as dangerous as the path:
 * the ones that destroy or move a tree, and the ones that duplicate one
 * (`fs:copyPath`, `fs:compressFolder`), since a copy of `<userData>` lands the
 * store somewhere the guard does not protect.
 */
const TREE_CHANNEL_RE =
	/(delete|remove|rename|move|trash|unlink|rmdir|wipe|clear|copy|compress|archive|zip|backup|upload)/i;

const MAX_SCAN_DEPTH = 8;
const MAX_SCAN_STRINGS = 2000;
/** Longest path any OS accepts (Windows extended-length paths). */
const MAX_PATH_CHARS = 32767;

/**
 * Namespaces whose calls carry a path and a small payload, so arguments too
 * large or too deep to scan are refused. Other namespaces send big trees by
 * design (`sessions:setMany` carries every transcript), where refusing would
 * break ordinary saves.
 */
const STRICT_SCAN_CHANNEL_RE = /^fs:/;

/** Turn an argument string into an absolute path the way a handler would. */
function toPath(value: string): string | null {
	let v = value.trim();
	// The cap is the longest path an OS accepts, not a typical one: Windows
	// collapses `.\` padding in a long path back onto the real file.
	if (!v || v.length > MAX_PATH_CHARS || v.includes('\0')) return null;
	if (v.startsWith('file://')) {
		try {
			v = fileURLToPath(v);
		} catch {
			return null;
		}
	}
	if (v === '~' || v.startsWith('~/') || v.startsWith('~\\'))
		v = path.join(os.homedir(), v.slice(1));
	return path.resolve(v);
}

/**
 * Every string at any depth in `args` (bounded). Returns false when a bound
 * cut the scan short, so some strings were never looked at.
 */
function collectStrings(value: unknown, out: string[], depth: number): boolean {
	if (out.length >= MAX_SCAN_STRINGS || depth > MAX_SCAN_DEPTH) return false;
	if (typeof value === 'string') {
		out.push(value);
		return true;
	}
	let complete = true;
	if (Array.isArray(value)) {
		for (const item of value) complete = collectStrings(item, out, depth + 1) && complete;
		return complete;
	}
	if (value && typeof value === 'object') {
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			complete = collectStrings(k, out, depth + 1) && complete;
			complete = collectStrings(v, out, depth + 1) && complete;
		}
	}
	return complete;
}

export interface ProtectedPathHit {
	argument: string;
	protectedPath: string;
}

/**
 * The first argument that touches a protected path, or null. Pure apart from
 * `realpath` lookups; exported for tests.
 */
export function findProtectedPathArg(
	channel: string,
	args: readonly unknown[],
	ctx: BridgeGuardContext
): ProtectedPathHit | null {
	const now = Date.now();
	const snapshot = getProtectedPathsSnapshot(ctx, now);
	const { protectedRoots, protectedFiles } = snapshot;
	const destructive = TREE_CHANNEL_RE.test(channel);

	const strings: string[] = [];
	const complete = collectStrings(args, strings, 0);
	if (!complete && STRICT_SCAN_CHANNEL_RE.test(channel) && protectedRoots.length > 0) {
		return { argument: '(arguments too large to check)', protectedPath: protectedRoots[0].raw };
	}
	const checked = new Set<string>();
	for (const s of strings) {
		if (checked.has(s)) continue;
		checked.add(s);
		const trimmed = s.trim();
		if (!trimmed || trimmed.length > MAX_PATH_CHARS || trimmed.includes('\0')) continue;
		if (canFastRejectSingleSegment(trimmed, snapshot, ctx.platform, destructive)) continue;
		const resolved = toPath(trimmed);
		if (!resolved) continue;
		const candidate = foldPathCase(cachedRealpathThroughAncestor(resolved, now), ctx.platform);
		for (const root of protectedRoots) {
			if (isPathWithin(candidate, root.folded)) return { argument: s, protectedPath: root.raw };
			if (destructive && isPathWithin(root.folded, candidate)) {
				return { argument: s, protectedPath: root.raw };
			}
		}
		for (const file of protectedFiles) {
			if (candidate === file.folded) return { argument: s, protectedPath: file.raw };
			if (destructive && isPathWithin(file.folded, candidate)) {
				return { argument: s, protectedPath: file.raw };
			}
		}
	}
	return null;
}

/** The current resolved Computer History flag. */
export function currentComputerHistoryFlag(ctx: BridgeGuardContext = contextProvider()): boolean {
	return resolveEncoreFeatures(ctx.encoreFeatures).computerHistory === true;
}

/**
 * Whether a settings write would change the Computer History flag. Handles the
 * whole-object key (`encoreFeatures`) and electron-store dot keys
 * (`encoreFeatures.computerHistory`).
 */
export function settingsWriteChangesComputerHistory(
	key: unknown,
	value: unknown,
	current: boolean
): boolean {
	if (key === 'encoreFeatures') {
		return resolveEncoreFeatures(value).computerHistory !== current;
	}
	if (key === 'encoreFeatures.computerHistory') {
		return (value === true) !== current;
	}
	return false;
}

/**
 * Why a web client's bridge call must be refused, or null when it may run.
 * Callers skip this for CLI clients.
 */
export function bridgeGuardViolation(channel: string, args: readonly unknown[]): string | null {
	const ctx = contextProvider();
	if (
		channel === 'settings:set' &&
		settingsWriteChangesComputerHistory(args[0], args[1], currentComputerHistoryFlag(ctx))
	) {
		return 'Computer History can only be turned on or off from the Maestro desktop app';
	}
	if (channel === 'plugins:first-party-set-enabled' && args[0] === 'computerHistory') {
		return 'Computer History can only be turned on or off from the Maestro desktop app';
	}
	const hit = findProtectedPathArg(channel, args, ctx);
	if (hit)
		return `"${channel}" may not touch ${path.basename(hit.protectedPath)} over the web interface`;
	return null;
}
