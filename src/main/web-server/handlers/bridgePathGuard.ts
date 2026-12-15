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

import fs from 'fs';
import fsp from 'node:fs/promises';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { resolveEncoreFeatures } from '../../../shared/encoreFeatureDefaults';
import { COMPUTER_HISTORY_DIR_NAME } from '../../../shared/computer-history/paths';
import { cliServerInfoPath } from '../../../shared/cli-server-discovery';
import { foldPathCase, isPathWithin } from '../../utils/real-path-containment';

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
}

interface ProtectedPathEntry {
	raw: string;
	folded: string;
}

interface LiveProtectedPathsSnapshotBase {
	protectedRoots: ProtectedPathEntry[];
	protectedFiles: ProtectedPathEntry[];
	getProtectedBasenames: () => Set<string>;
	getProtectedSegments: () => Set<string>;
	cwd: string;
	cwdReal: string;
	cwdFolded: string;
	cwdIsInsideProtected: boolean;
	cwdIsAncestorOfProtected: boolean;
}

interface LiveProtectedPathsSnapshot extends LiveProtectedPathsSnapshotBase {
	/** Call-local memo for targeted `lstatSync` checks in `cwd` (never retained across calls). */
	cwdSymlinkMemo: Map<string, boolean>;
	/** Per-call positive realpath memo (never retained across calls). */
	resolveReal: (resolved: string) => string;
}

interface LiveProtectedPathsSnapshotAsync extends LiveProtectedPathsSnapshotBase {
	/** Call-local memo for targeted `fsp.lstat` checks in `cwd` (never retained across calls). */
	cwdSymlinkMemo: Map<string, Promise<boolean>>;
	/** Per-call realpath memo (never retained across calls). */
	resolveReal: (resolved: string) => Promise<string>;
}

const NON_EXISTENT_LSTAT_CODES = new Set(['ENOENT', 'ENOTDIR', 'EINVAL', 'ENAMETOOLONG']);

function isCwdEntrySymlinkSync(cwd: string, name: string, memo: Map<string, boolean>): boolean {
	const cached = memo.get(name);
	if (cached !== undefined) return cached;
	try {
		const isLink = fs.lstatSync(path.join(cwd, name)).isSymbolicLink();
		memo.set(name, isLink);
		return isLink;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code && NON_EXISTENT_LSTAT_CODES.has(code)) {
			memo.set(name, false);
			return false;
		}
		// Fail closed on unexpected errors (e.g. EACCES, EPERM, ELOOP).
		memo.set(name, true);
		return true;
	}
}

function isCwdEntrySymlinkAsync(
	cwd: string,
	name: string,
	memo: Map<string, Promise<boolean>>
): Promise<boolean> {
	let pending = memo.get(name);
	if (!pending) {
		pending = fsp.lstat(path.join(cwd, name)).then(
			(st) => st.isSymbolicLink(),
			(err: unknown) => {
				const code = (err as NodeJS.ErrnoException | undefined)?.code;
				if (code && NON_EXISTENT_LSTAT_CODES.has(code)) {
					return false;
				}
				// Fail closed on unexpected errors (e.g. EACCES, EPERM, ELOOP).
				return true;
			}
		);
		memo.set(name, pending);
	}
	return pending;
}

function addPathSegments(target: Set<string>, p: string, platform: NodeJS.Platform): void {
	const folded = foldPathCase(p, platform);
	for (const part of folded.split(/[/\\]+/)) {
		if (part) target.add(part);
	}
}

function collectProtectedPaths(ctx: BridgeGuardContext): { roots: string[]; files: string[] } {
	const cliInfo = cliServerInfoPath();
	const roots: string[] = [];
	const files: string[] = [cliInfo];
	if (ctx.userDataDir) {
		roots.push(path.join(ctx.userDataDir, COMPUTER_HISTORY_DIR_NAME));
		files.push(path.join(ctx.userDataDir, 'cli-server.json'));
	}
	for (const f of [...files]) files.push(`${f}.tmp`);
	return { roots, files };
}

function buildProtectedBasenames(
	protectedRoots: readonly ProtectedPathEntry[],
	protectedFiles: readonly ProtectedPathEntry[],
	platform: NodeJS.Platform
): Set<string> {
	const basenames = new Set<string>();
	for (const root of protectedRoots) {
		basenames.add(foldPathCase(path.basename(root.raw), platform));
		basenames.add(foldPathCase(path.basename(root.folded), platform));
	}
	for (const file of protectedFiles) {
		basenames.add(foldPathCase(path.basename(file.raw), platform));
		basenames.add(foldPathCase(path.basename(file.folded), platform));
	}
	return basenames;
}

function buildProtectedSegments(
	protectedRoots: readonly ProtectedPathEntry[],
	protectedFiles: readonly ProtectedPathEntry[],
	platform: NodeJS.Platform
): Set<string> {
	const segments = new Set<string>();
	for (const root of protectedRoots) {
		addPathSegments(segments, root.raw, platform);
		addPathSegments(segments, root.folded, platform);
	}
	for (const file of protectedFiles) {
		addPathSegments(segments, file.raw, platform);
		addPathSegments(segments, file.folded, platform);
	}
	return segments;
}

function computeCwdFlags(
	cwdFolded: string,
	protectedRoots: readonly ProtectedPathEntry[],
	protectedFiles: readonly ProtectedPathEntry[]
): { cwdIsInsideProtected: boolean; cwdIsAncestorOfProtected: boolean } {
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
	return { cwdIsInsideProtected, cwdIsAncestorOfProtected };
}

function createLazyProtectedSets(
	protectedRoots: readonly ProtectedPathEntry[],
	protectedFiles: readonly ProtectedPathEntry[],
	platform: NodeJS.Platform
): { getProtectedBasenames: () => Set<string>; getProtectedSegments: () => Set<string> } {
	let basenamesCache: Set<string> | null = null;
	let segmentsCache: Set<string> | null = null;
	return {
		getProtectedBasenames: () => {
			if (!basenamesCache) {
				basenamesCache = buildProtectedBasenames(protectedRoots, protectedFiles, platform);
			}
			return basenamesCache;
		},
		getProtectedSegments: () => {
			if (!segmentsCache) {
				segmentsCache = buildProtectedSegments(protectedRoots, protectedFiles, platform);
			}
			return segmentsCache;
		},
	};
}

/**
 * Resolve protected roots, protected files, and `process.cwd()` live for a single
 * `findProtectedPathArg` invocation. Uses a call-local positive realpath memo so
 * sibling paths (e.g. `cli-server.json` and `cli-server.json.tmp`) share parent
 * resolutions within the same synchronous call while keeping zero cross-call cache.
 */
function buildLiveProtectedPathsSnapshot(ctx: BridgeGuardContext): LiveProtectedPathsSnapshot {
	const localRealpath = new Map<string, string>();
	const resolveReal = (resolved: string): string => {
		const direct = localRealpath.get(resolved);
		if (direct !== undefined) return direct;
		let current = resolved;
		const rest: string[] = [];
		while (true) {
			const cached = localRealpath.get(current);
			if (cached !== undefined) {
				return rest.length > 0 ? path.join(cached, ...rest.reverse()) : cached;
			}
			try {
				const real = fs.realpathSync.native(current);
				localRealpath.set(current, real);
				return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
			} catch {
				const parent = path.dirname(current);
				if (parent === current) return resolved;
				rest.push(path.basename(current));
				current = parent;
			}
		}
	};

	const cwd = process.cwd();
	const { roots, files } = collectProtectedPaths(ctx);
	const fold = (p: string) => foldPathCase(resolveReal(path.resolve(p)), ctx.platform);
	const protectedRoots = roots.map((r) => ({ raw: r, folded: fold(r) }));
	const protectedFiles = files.map((f) => ({ raw: f, folded: fold(f) }));

	const cwdReal = resolveReal(cwd);
	const cwdFolded = foldPathCase(cwdReal, ctx.platform);
	const { cwdIsInsideProtected, cwdIsAncestorOfProtected } = computeCwdFlags(
		cwdFolded,
		protectedRoots,
		protectedFiles
	);
	const { getProtectedBasenames, getProtectedSegments } = createLazyProtectedSets(
		protectedRoots,
		protectedFiles,
		ctx.platform
	);

	return {
		protectedRoots,
		protectedFiles,
		getProtectedBasenames,
		getProtectedSegments,
		cwd,
		cwdReal,
		cwdFolded,
		cwdIsInsideProtected,
		cwdIsAncestorOfProtected,
		cwdSymlinkMemo: new Map<string, boolean>(),
		resolveReal,
	};
}

/**
 * Async non-blocking equivalent of {@link buildLiveProtectedPathsSnapshot}.
 * Resolves protected roots, protected files, and `process.cwd()` in parallel
 * using `node:fs/promises`, with strictly call-local memoization (zero cross-call
 * cache so symlink swaps between calls are always caught immediately).
 */
async function buildLiveProtectedPathsSnapshotAsync(
	ctx: BridgeGuardContext
): Promise<LiveProtectedPathsSnapshotAsync> {
	const localRealpath = new Map<string, Promise<string | null>>();
	const tryRealpath = (p: string): Promise<string | null> => {
		let pending = localRealpath.get(p);
		if (!pending) {
			pending = fsp.realpath(p).catch(() => null);
			localRealpath.set(p, pending);
		}
		return pending;
	};
	const resolveReal = async (resolved: string): Promise<string> => {
		let current = resolved;
		const rest: string[] = [];
		while (true) {
			const real = await tryRealpath(current);
			if (real !== null) {
				return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
			}
			const parent = path.dirname(current);
			if (parent === current) return resolved;
			rest.push(path.basename(current));
			current = parent;
		}
	};

	const cwd = process.cwd();
	const { roots, files } = collectProtectedPaths(ctx);
	const foldAsync = async (p: string) =>
		foldPathCase(await resolveReal(path.resolve(p)), ctx.platform);

	const [protectedRoots, protectedFiles, cwdReal] = await Promise.all([
		Promise.all(roots.map(async (raw) => ({ raw, folded: await foldAsync(raw) }))),
		Promise.all(files.map(async (raw) => ({ raw, folded: await foldAsync(raw) }))),
		resolveReal(cwd),
	]);

	const cwdFolded = foldPathCase(cwdReal, ctx.platform);
	const { cwdIsInsideProtected, cwdIsAncestorOfProtected } = computeCwdFlags(
		cwdFolded,
		protectedRoots,
		protectedFiles
	);
	const { getProtectedBasenames, getProtectedSegments } = createLazyProtectedSets(
		protectedRoots,
		protectedFiles,
		ctx.platform
	);

	return {
		protectedRoots,
		protectedFiles,
		getProtectedBasenames,
		getProtectedSegments,
		cwd,
		cwdReal,
		cwdFolded,
		cwdIsInsideProtected,
		cwdIsAncestorOfProtected,
		cwdSymlinkMemo: new Map<string, Promise<boolean>>(),
		resolveReal,
	};
}

/**
 * Pure static pre-check for single-segment fast rejection. Returns the exact
 * entry name(s) in `cwd` to `lstat`, or `null` when the candidate must go
 * through full `toPath` + `resolveReal`.
 */
function getSingleSegmentLstatTargets(
	v: string,
	snapshot: LiveProtectedPathsSnapshotBase,
	platform: NodeJS.Platform,
	destructive: boolean
): string[] | null {
	if (snapshot.cwdIsInsideProtected) return null;
	if (v === '.' || v === '..' || v.startsWith('~') || v.startsWith('file://')) return null;
	if (v.includes('/') || v.includes('\\')) return null;
	if (platform === 'win32' && (v.endsWith('.') || v.includes('~'))) return null;
	const colonIdx = v.indexOf(':');
	if (colonIdx === 1) return null;

	const protectedBasenames = snapshot.getProtectedBasenames();
	const folded = foldPathCase(v, platform);
	if (protectedBasenames.has(folded)) return null;
	if (
		destructive &&
		snapshot.cwdIsAncestorOfProtected &&
		snapshot.getProtectedSegments().has(folded)
	) {
		return null;
	}

	if (colonIdx >= 0 && platform === 'win32') {
		const rawBase = v.slice(0, colonIdx);
		if (!rawBase || rawBase.endsWith('.') || rawBase.includes('~')) return null;
		const baseBeforeColon = foldPathCase(rawBase, platform);
		if (
			protectedBasenames.has(baseBeforeColon) ||
			(destructive &&
				snapshot.cwdIsAncestorOfProtected &&
				snapshot.getProtectedSegments().has(baseBeforeColon))
		) {
			return null;
		}
		return [v, rawBase];
	}

	return [v];
}

/**
 * True when a trimmed single-segment string is provably unable to resolve to a
 * protected path (or an ancestor of one on destructive channels) against the
 * live per-call snapshot, avoiding `path.resolve` + `realpathSync.native`
 * syscalls on plain object keys, UUIDs, status labels, and prose.
 */
function canFastRejectSingleSegment(
	v: string,
	snapshot: LiveProtectedPathsSnapshot,
	platform: NodeJS.Platform,
	destructive: boolean
): boolean {
	const targets = getSingleSegmentLstatTargets(v, snapshot, platform, destructive);
	if (!targets) return false;
	for (const name of targets) {
		if (isCwdEntrySymlinkSync(snapshot.cwd, name, snapshot.cwdSymlinkMemo)) return false;
	}
	return true;
}

async function canFastRejectSingleSegmentAsync(
	v: string,
	snapshot: LiveProtectedPathsSnapshotAsync,
	platform: NodeJS.Platform,
	destructive: boolean
): Promise<boolean> {
	const targets = getSingleSegmentLstatTargets(v, snapshot, platform, destructive);
	if (!targets) return false;
	for (const name of targets) {
		if (await isCwdEntrySymlinkAsync(snapshot.cwd, name, snapshot.cwdSymlinkMemo)) return false;
	}
	return true;
}

function matchCandidateAgainstProtected(
	rawArg: string,
	candidateFolded: string,
	protectedRoots: readonly ProtectedPathEntry[],
	protectedFiles: readonly ProtectedPathEntry[],
	destructive: boolean
): ProtectedPathHit | null {
	for (const root of protectedRoots) {
		if (isPathWithin(candidateFolded, root.folded)) {
			return { argument: rawArg, protectedPath: root.raw };
		}
		if (destructive && isPathWithin(root.folded, candidateFolded)) {
			return { argument: rawArg, protectedPath: root.raw };
		}
	}
	for (const file of protectedFiles) {
		if (candidateFolded === file.folded) {
			return { argument: rawArg, protectedPath: file.raw };
		}
		if (destructive && isPathWithin(file.folded, candidateFolded)) {
			return { argument: rawArg, protectedPath: file.raw };
		}
	}
	return null;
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
const ASYNC_CANDIDATE_CHUNK_SIZE = 32;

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
	const strings: string[] = [];
	const complete = collectStrings(args, strings, 0);
	if (complete && strings.length === 0) return null;

	const snapshot = buildLiveProtectedPathsSnapshot(ctx);
	const { protectedRoots, protectedFiles } = snapshot;
	const destructive = TREE_CHANNEL_RE.test(channel);

	if (!complete && STRICT_SCAN_CHANNEL_RE.test(channel) && protectedRoots.length > 0) {
		return { argument: '(arguments too large to check)', protectedPath: protectedRoots[0].raw };
	}
	const checked = new Set<string>();
	for (const s of strings) {
		const trimmed = s.trim();
		if (!trimmed || trimmed.length > MAX_PATH_CHARS || trimmed.includes('\0')) continue;
		if (checked.has(trimmed)) continue;
		checked.add(trimmed);
		if (canFastRejectSingleSegment(trimmed, snapshot, ctx.platform, destructive)) continue;
		const resolved = toPath(trimmed);
		if (!resolved) continue;
		const candidate = foldPathCase(snapshot.resolveReal(resolved), ctx.platform);
		const hit = matchCandidateAgainstProtected(
			s,
			candidate,
			protectedRoots,
			protectedFiles,
			destructive
		);
		if (hit) return hit;
	}
	return null;
}

/**
 * Non-blocking async equivalent of {@link findProtectedPathArg}. Uses
 * `node:fs/promises` (`fsp.realpath` and targeted per-candidate `fsp.lstat`)
 * so bridge path validation never blocks the Electron main event loop.
 */
export async function findProtectedPathArgAsync(
	channel: string,
	args: readonly unknown[],
	ctx: BridgeGuardContext
): Promise<ProtectedPathHit | null> {
	const strings: string[] = [];
	const complete = collectStrings(args, strings, 0);
	if (complete && strings.length === 0) return null;

	const snapshot = await buildLiveProtectedPathsSnapshotAsync(ctx);
	const { protectedRoots, protectedFiles } = snapshot;
	const destructive = TREE_CHANNEL_RE.test(channel);

	if (!complete && STRICT_SCAN_CHANNEL_RE.test(channel) && protectedRoots.length > 0) {
		return { argument: '(arguments too large to check)', protectedPath: protectedRoots[0].raw };
	}

	const candidates: Array<{ raw: string; trimmed: string }> = [];
	const checked = new Set<string>();
	for (const s of strings) {
		const trimmed = s.trim();
		if (!trimmed || trimmed.length > MAX_PATH_CHARS || trimmed.includes('\0')) continue;
		if (checked.has(trimmed)) continue;
		checked.add(trimmed);
		candidates.push({ raw: s, trimmed });
	}
	if (candidates.length === 0) return null;

	const checkCandidate = async (candidate: {
		raw: string;
		trimmed: string;
	}): Promise<ProtectedPathHit | null> => {
		if (
			await canFastRejectSingleSegmentAsync(candidate.trimmed, snapshot, ctx.platform, destructive)
		) {
			return null;
		}
		const resolved = toPath(candidate.trimmed);
		if (!resolved) return null;
		const resolvedFolded = foldPathCase(await snapshot.resolveReal(resolved), ctx.platform);
		return matchCandidateAgainstProtected(
			candidate.raw,
			resolvedFolded,
			protectedRoots,
			protectedFiles,
			destructive
		);
	};

	if (candidates.length === 1) {
		return checkCandidate(candidates[0]);
	}

	for (let i = 0; i < candidates.length; i += ASYNC_CANDIDATE_CHUNK_SIZE) {
		const chunk = candidates.slice(i, i + ASYNC_CANDIDATE_CHUNK_SIZE);
		const hits = await Promise.all(chunk.map(checkCandidate));
		for (const hit of hits) {
			if (hit) return hit;
		}
	}
	return null;
}

/**
 * The raw `encoreFeatures` setting, as the bridge reads it. For a handler that
 * has to know whether a feature is on before it asks the renderer for something
 * (`open_modal` refuses a surface whose feature is off).
 */
export function currentEncoreFeatures(ctx: BridgeGuardContext = contextProvider()): unknown {
	return ctx.encoreFeatures;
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

/**
 * Fast synchronous pre-check: returns false when `channel` + `args` provably
 * cannot trigger any Computer History toggle or protected-path rule (for
 * example zero-arg or primitive-only bridge invokes like `sessions:getBootstrap`
 * or `process:getActiveProcesses`), letting callers skip async suspension.
 */
export function bridgeGuardMayRequireCheck(channel: string, args: readonly unknown[]): boolean {
	if (channel === 'settings:set' || channel === 'plugins:first-party-set-enabled') {
		return true;
	}
	// Walk small argument trees synchronously so zero-string payloads like
	// `sessions:getBootstrap({ lightweight: true })` skip async suspension and
	// protected-path I/O completely. Any non-empty string, deep nesting, or
	// large container falls through to the full async guard (preserving strictScan).
	let visited = 0;
	const stack: Array<{ value: unknown; depth: number }> = [];
	for (let i = 0; i < args.length; i++) {
		stack.push({ value: args[i], depth: 0 });
	}
	while (stack.length > 0) {
		const { value, depth } = stack.pop()!;
		if (value === null || value === undefined) continue;
		const t = typeof value;
		if (t === 'string') {
			if ((value as string).length > 0) return true;
			continue;
		}
		if (t !== 'object') continue;
		if (depth >= 4 || ++visited > 32) return true;
		if (Array.isArray(value)) {
			if (value.length > 32) return true;
			for (let i = 0; i < value.length; i++) {
				stack.push({ value: value[i], depth: depth + 1 });
			}
			continue;
		}
		const keys = Object.keys(value as Record<string, unknown>);
		if (keys.length > 32) return true;
		for (let i = 0; i < keys.length; i++) {
			stack.push({ value: (value as Record<string, unknown>)[keys[i]], depth: depth + 1 });
		}
	}
	return false;
}

/**
 * Non-blocking async version of {@link bridgeGuardViolation} used by live
 * bridge invoke/send handlers so protected-path checks never block the event loop.
 */
export async function bridgeGuardViolationAsync(
	channel: string,
	args: readonly unknown[]
): Promise<string | null> {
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
	const hit = await findProtectedPathArgAsync(channel, args, ctx);
	if (hit)
		return `"${channel}" may not touch ${path.basename(hit.protectedPath)} over the web interface`;
	return null;
}
