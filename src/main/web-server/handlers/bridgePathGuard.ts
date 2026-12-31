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
 *    `<userData>/computer-history`, is the CLI discovery file, or is one of
 *    the stores that hold credentials (`PROTECTED_STORE_FILES` and
 *    `PROTECTED_STORE_DIRS`, in every folder Maestro keeps stores in), with the
 *    temporary and backup copies beside them. On an SSH remote the same stores
 *    are refused by name, since links there cannot be resolved from here.
 *    Channels that
 *    destroy, move, or duplicate a whole tree also refuse an ANCESTOR of those
 *    paths, so `fs:delete <userData>` cannot take the store with it and
 *    `fs:copyPath <userData> <elsewhere>` cannot carry it out. A call
 *    whose arguments are too large or too deep to scan is refused rather than
 *    waved through, except a save of agent records (`RECORD_CHANNELS`).
 * 2. The Computer History flag. `settings:set` writes that would change
 *    `encoreFeatures.computerHistory`, and the marketplace toggle for that
 *    flag, are refused; a browser may not turn recording on or off. The WS
 *    `set_setting` message applies the same check (see settings.ts).
 *
 * The guard also covers the surfaces beside the bridge that take a host path:
 * the file download route (routes/fileRoutes.ts) and the WS messages listed in
 * `HOST_PATH_MESSAGE_TYPES`.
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
import { HANDOFF_ROWS_DIR } from '../../../shared/handoffRows';
import { PARKED_TRANSCRIPTS_DIR } from '../../../shared/syncPath';
import { foldPathCase, isPathWithin } from '../../utils/real-path-containment';

export interface BridgeGuardContext {
	/** Electron userData, or null when it cannot be resolved (tests, headless). */
	userDataDir: string | null;
	/** Current `encoreFeatures` value from the settings store. */
	encoreFeatures: unknown;
	/** Current `directorNotesSettings` value from the settings store. */
	directorNotesSettings?: unknown;
	platform: NodeJS.Platform;
	/** Other folders that hold stores: a custom Storage Location, the shared agent configs folder. */
	storeDirs?: readonly string[];
	/** Configured SSH remotes. An argument naming one makes the other arguments paths on it. */
	sshRemoteIds?: readonly string[];
}

/**
 * Files that hold credentials, or that decide who may sign in. A browser reads
 * and writes these through handlers that leave the secrets out, never as files.
 */
const PROTECTED_STORE_FILES = [
	'cli-server.json',
	// Web Login: password hashes and signed-in sessions.
	'web-users.json',
	// Prompt Links: every stored prompt, and what lets a link run one.
	'prompt-links.json',
	// Paired devices, the access granted to them, and saved hosts with their URL token.
	'lite-paired-devices.json',
	'lite-device-credentials.json',
	'lite-lan-access.json',
	'lite-tailnet-access.json',
	'lite-profiles.json',
	'lite-last-connection.json',
	// Settings, provider configs and agents carry API keys and environment variables.
	'maestro-settings.json',
	'maestro-agent-configs.json',
	'maestro-sessions.json',
	// Names the folder the stores above are read from.
	'maestro-bootstrap.json',
	// Provider keys, sealed.
	'system-one.json',
	'model-server.json',
	'plugin-authorization.bin',
	// Sign-ins of the built-in browser.
	'Cookies',
] as const;

/** Folders of the same kind. */
const PROTECTED_STORE_DIRS = [
	COMPUTER_HISTORY_DIR_NAME,
	// Whole conversations. A tab whose file changed or went away cannot be opened.
	PARKED_TRANSCRIPTS_DIR,
	HANDOFF_ROWS_DIR,
	'plugin-tool-run-proofs',
	'policy-receipts',
	'Partitions',
] as const;

/** What follows a store's name in a copy left beside it: `.tmp`, `.bak-1`, `-journal`, `~`. */
const STORE_COPY_SUFFIX_RE = /^[-.:~ ]/;

function defaultContext(): BridgeGuardContext {
	let userDataDir: string | null = null;
	let encoreFeatures: unknown = undefined;
	let directorNotesSettings: unknown = undefined;
	let storeDirs: string[] = [];
	let sshRemoteIds: string[] = [];
	try {
		// Lazy so this module loads in tests that mock electron without `app`.
		const { app } = require('electron') as typeof import('electron');
		userDataDir = app?.getPath?.('userData') ?? null;
	} catch {
		userDataDir = null;
	}
	try {
		const { getSettingsStore, getSyncPath, getProductionDataPath } =
			require('../../stores/getters') as typeof import('../../stores/getters');
		encoreFeatures = getSettingsStore().get('encoreFeatures');
		directorNotesSettings = getSettingsStore().get('directorNotesSettings');
		sshRemoteIds = getSettingsStore()
			.get('sshRemotes', [])
			.map((remote) => remote.id);
		storeDirs = [getSyncPath(), getProductionDataPath()];
	} catch {
		// The stores are not open yet (tests, early startup): userData alone is guarded.
	}
	return {
		userDataDir,
		encoreFeatures,
		directorNotesSettings,
		platform: process.platform,
		storeDirs,
		sshRemoteIds,
	};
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

/**
 * A credential store by name. `folded` resolves its FOLDER only, so building one
 * costs no lookup per store; a store that is itself a link is resolved on demand.
 */
interface ProtectedStoreEntry extends ProtectedPathEntry {
	kind: 'file' | 'dir';
}

interface LiveProtectedPathsSnapshotBase {
	protectedRoots: ProtectedPathEntry[];
	protectedFiles: ProtectedPathEntry[];
	protectedStores: ProtectedStoreEntry[];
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
	/** Where the stores that are links point, looked up at most once per call. */
	getLinkedStores: () => ProtectedStoreEntry[];
}

interface LiveProtectedPathsSnapshotAsync extends LiveProtectedPathsSnapshotBase {
	/** Call-local memo for targeted `fsp.lstat` checks in `cwd` (never retained across calls). */
	cwdSymlinkMemo: Map<string, Promise<boolean>>;
	/** Per-call realpath memo (never retained across calls). */
	resolveReal: (resolved: string) => Promise<string>;
	/** Where the stores that are links point, looked up at most once per call. */
	getLinkedStores: () => Promise<ProtectedStoreEntry[]>;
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

/** The folders that hold stores, each once. */
function storeFolders(ctx: BridgeGuardContext): string[] {
	const dirs = [ctx.userDataDir, ...(ctx.storeDirs ?? [])].filter((dir): dir is string => !!dir);
	return [...new Set(dirs.map((dir) => path.resolve(dir)))];
}

function storesIn(
	dir: string,
	realDir: string,
	platform: NodeJS.Platform
): Array<ProtectedStoreEntry> {
	const entry = (name: string, kind: ProtectedStoreEntry['kind']): ProtectedStoreEntry => ({
		raw: path.join(dir, name),
		folded: foldPathCase(path.join(realDir, name), platform),
		kind,
	});
	return [
		...PROTECTED_STORE_FILES.map((name) => entry(name, 'file')),
		...PROTECTED_STORE_DIRS.map((name) => entry(name, 'dir')),
	];
}

/** The stores whose own path is a link, at the place it leads to. */
function linkedStore(
	store: ProtectedStoreEntry,
	real: string,
	platform: NodeJS.Platform
): ProtectedStoreEntry[] {
	const folded = foldPathCase(real, platform);
	return folded === store.folded ? [] : [{ ...store, folded }];
}

function matchStores(
	rawArg: string,
	candidateFolded: string,
	stores: readonly ProtectedStoreEntry[],
	destructive: boolean
): ProtectedPathHit | null {
	for (const store of stores) {
		const inside =
			store.kind === 'dir'
				? isPathWithin(candidateFolded, store.folded)
				: isStoreFileName(candidateFolded, store.folded);
		if (inside || (destructive && isPathWithin(store.folded, candidateFolded))) {
			return { argument: rawArg, protectedPath: store.raw };
		}
	}
	return null;
}

/**
 * Channels that save agent records. They store the strings they are handed and
 * open none of them, and a transcript often names a settings file, so matching
 * the stores here would refuse an ordinary save.
 */
const RECORD_CHANNELS: ReadonlySet<string> = new Set(['sessions:setAll', 'sessions:setMany']);

/** Channels whose path can be on an SSH remote named in another argument. */
const REMOTE_FILE_CHANNEL_RE = /^(?:(?:fs|files):|open_file_tab$)/;

/** Channels that take a whole remote folder, on top of those {@link TREE_CHANNEL_RE} names. */
const REMOTE_FOLDER_FETCH_RE = /download.*folder/i;

/** The root, a home folder, or the folder home folders are in, on another computer. */
const REMOTE_HOME_FOLDER_RE =
	/^(?:[a-z]:)?(?:$|\.$|~[^/]*$|(?:var\/)?root$|home(?:\/[^/]+)?$|\/?users(?:\/[^/]+)?$)/;

/** How a path starts, as against a folder name or a word in another argument. */
const PATH_START_RE = /^(?:[/~.\\]|[a-z]:)/i;

/**
 * A folder that holds, or is the usual parent of, a Maestro data folder on another computer. By
 * name, so a data folder moved elsewhere is not recognized.
 */
const REMOTE_DATA_FOLDER_RE =
	/(?:^|\/)(?:\.config|library(?:\/application support)?|appdata(?:\/roaming)?)(?:\/maestro[^/]*)?$/;

/**
 * A store named on an SSH remote, which may run Maestro too. By name only: a
 * folder counts inside a Maestro data folder, not in a source tree.
 */
function findRemoteStoreArg(
	channel: string,
	strings: readonly string[],
	ctx: BridgeGuardContext
): ProtectedPathHit | null {
	if (!REMOTE_FILE_CHANNEL_RE.test(channel) || !ctx.sshRemoteIds?.length) return null;
	const remotes = new Set(ctx.sshRemoteIds);
	if (!strings.some((s) => remotes.has(s))) return null;
	const takesFolder = TREE_CHANNEL_RE.test(channel) || REMOTE_FOLDER_FETCH_RE.test(channel);
	for (const s of strings) {
		if (s.length > MAX_PATH_CHARS || s.includes('\n')) continue;
		const segments = path.posix
			.normalize(s.trim().replace(/\\/g, '/'))
			.toLowerCase()
			.split('/')
			.filter(Boolean);
		const joined = segments.join('/');
		if (
			takesFolder &&
			PATH_START_RE.test(s.trim()) &&
			(REMOTE_HOME_FOLDER_RE.test(joined) || REMOTE_DATA_FOLDER_RE.test(joined))
		) {
			return { argument: s, protectedPath: joined || '/' };
		}
		const base = segments[segments.length - 1] ?? '';
		const file = PROTECTED_STORE_FILES.find(
			(name) => name.includes('.') && isStoreFileName(base, name.toLowerCase())
		);
		const dir = PROTECTED_STORE_DIRS.find((name) =>
			segments.some(
				(segment, i) => segment === name.toLowerCase() && segments[i - 1]?.startsWith('maestro')
			)
		);
		const name = file ?? dir;
		if (name) return { argument: s, protectedPath: name };
	}
	return null;
}

function buildProtectedBasenames(
	protectedRoots: readonly ProtectedPathEntry[],
	protectedFiles: readonly ProtectedPathEntry[],
	protectedStores: readonly ProtectedStoreEntry[],
	platform: NodeJS.Platform
): Set<string> {
	const basenames = new Set<string>();
	for (const store of protectedStores) basenames.add(path.basename(store.folded));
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
	protectedStores: readonly ProtectedStoreEntry[],
	platform: NodeJS.Platform
): Set<string> {
	const segments = new Set<string>();
	for (const store of protectedStores) {
		addPathSegments(segments, store.raw, platform);
		addPathSegments(segments, store.folded, platform);
	}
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
	protectedFiles: readonly ProtectedPathEntry[],
	protectedStores: readonly ProtectedStoreEntry[]
): { cwdIsInsideProtected: boolean; cwdIsAncestorOfProtected: boolean } {
	let cwdIsInsideProtected = false;
	let cwdIsAncestorOfProtected = false;
	for (const store of protectedStores) {
		// Beside the stores a bare name can be a copy of one, so none is waved through.
		if (path.dirname(store.folded) === cwdFolded || isPathWithin(cwdFolded, store.folded)) {
			cwdIsInsideProtected = true;
		}
		if (isPathWithin(store.folded, cwdFolded)) cwdIsAncestorOfProtected = true;
	}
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
	protectedStores: readonly ProtectedStoreEntry[],
	platform: NodeJS.Platform
): { getProtectedBasenames: () => Set<string>; getProtectedSegments: () => Set<string> } {
	let basenamesCache: Set<string> | null = null;
	let segmentsCache: Set<string> | null = null;
	return {
		getProtectedBasenames: () => {
			if (!basenamesCache) {
				basenamesCache = buildProtectedBasenames(
					protectedRoots,
					protectedFiles,
					protectedStores,
					platform
				);
			}
			return basenamesCache;
		},
		getProtectedSegments: () => {
			if (!segmentsCache) {
				segmentsCache = buildProtectedSegments(
					protectedRoots,
					protectedFiles,
					protectedStores,
					platform
				);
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
	const protectedStores = storeFolders(ctx).flatMap((dir) =>
		storesIn(dir, resolveReal(dir), ctx.platform)
	);
	let linkedStores: ProtectedStoreEntry[] | null = null;

	const cwdReal = resolveReal(cwd);
	const cwdFolded = foldPathCase(cwdReal, ctx.platform);
	const { cwdIsInsideProtected, cwdIsAncestorOfProtected } = computeCwdFlags(
		cwdFolded,
		protectedRoots,
		protectedFiles,
		protectedStores
	);
	const { getProtectedBasenames, getProtectedSegments } = createLazyProtectedSets(
		protectedRoots,
		protectedFiles,
		protectedStores,
		ctx.platform
	);

	return {
		protectedRoots,
		protectedFiles,
		protectedStores,
		getProtectedBasenames,
		getProtectedSegments,
		cwd,
		cwdReal,
		cwdFolded,
		cwdIsInsideProtected,
		cwdIsAncestorOfProtected,
		cwdSymlinkMemo: new Map<string, boolean>(),
		resolveReal,
		getLinkedStores: () =>
			(linkedStores ??= protectedStores.flatMap((store) =>
				linkedStore(store, resolveReal(store.raw), ctx.platform)
			)),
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
	const protectedStores = (
		await Promise.all(
			storeFolders(ctx).map(async (dir) => storesIn(dir, await resolveReal(dir), ctx.platform))
		)
	).flat();
	let linkedStores: Promise<ProtectedStoreEntry[]> | null = null;

	const cwdFolded = foldPathCase(cwdReal, ctx.platform);
	const { cwdIsInsideProtected, cwdIsAncestorOfProtected } = computeCwdFlags(
		cwdFolded,
		protectedRoots,
		protectedFiles,
		protectedStores
	);
	const { getProtectedBasenames, getProtectedSegments } = createLazyProtectedSets(
		protectedRoots,
		protectedFiles,
		protectedStores,
		ctx.platform
	);

	return {
		protectedRoots,
		protectedFiles,
		protectedStores,
		getProtectedBasenames,
		getProtectedSegments,
		cwd,
		cwdReal,
		cwdFolded,
		cwdIsInsideProtected,
		cwdIsAncestorOfProtected,
		cwdSymlinkMemo: new Map<string, Promise<boolean>>(),
		resolveReal,
		getLinkedStores: () =>
			(linkedStores ??= Promise.all(
				protectedStores.map(async (store) =>
					linkedStore(store, await resolveReal(store.raw), ctx.platform)
				)
			).then((found) => found.flat())),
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

interface ScanLimits {
	depth: number;
	strings: number;
}
/** Far above what any call but a {@link RECORD_CHANNELS} save sends. Past them a call is refused. */
const SCAN_LIMITS: ScanLimits = { depth: 32, strings: 20000 };
/**
 * A {@link RECORD_CHANNELS} save carries every transcript, so it is large by design: the scan
 * stops early and the save goes through, since these channels open none of the strings.
 */
const RECORD_SCAN_LIMITS: ScanLimits = { depth: 8, strings: 2000 };
/** Most folder and file name pairs a call may need checked. Past it the call is refused. */
const MAX_JOINS = 1000;
/** Longest path any OS accepts (Windows extended-length paths). */
const MAX_PATH_CHARS = 32767;
const ASYNC_CANDIDATE_CHUNK_SIZE = 32;

/**
 * The absolute paths an argument can lead to, or none when it cannot be a path.
 * Two when it has `..` in it: a handler that normalizes the text drops the
 * folder before the `..`, while the OS follows that folder first if it is a link.
 */
function toPaths(value: string): string[] {
	let v = value.trim();
	// The cap is the longest path an OS accepts, not a typical one: Windows
	// collapses `.\` padding in a long path back onto the real file.
	if (!v || v.length > MAX_PATH_CHARS || v.includes('\0')) return [];
	if (v.startsWith('file://')) {
		try {
			v = fileURLToPath(v);
		} catch {
			return [];
		}
	}
	if (v === '~' || v.startsWith('~/') || v.startsWith('~\\')) {
		v = `${os.homedir()}${v.slice(1)}`;
	}
	const normalized = path.resolve(v);
	if (!v.includes('..')) return [normalized];
	return [normalized, path.isAbsolute(v) ? v : `${process.cwd()}${path.sep}${v}`];
}

/**
 * Every string at any depth in `args` (bounded). Returns false when a bound
 * cut the scan short, so some strings were never looked at.
 */
function collectStrings(value: unknown, out: string[], limits: ScanLimits, depth = 0): boolean {
	if (out.length >= limits.strings || depth > limits.depth) return false;
	if (typeof value === 'string') {
		out.push(value);
		return true;
	}
	let complete = true;
	if (Array.isArray(value)) {
		for (const item of value) complete = collectStrings(item, out, limits, depth + 1) && complete;
		return complete;
	}
	if (value && typeof value === 'object') {
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			complete = collectStrings(k, out, limits, depth + 1) && complete;
			complete = collectStrings(v, out, limits, depth + 1) && complete;
		}
	}
	return complete;
}

/** Whether `base` is the store file `name`, or a copy of it left beside it. */
function isStoreFileName(base: string, name: string): boolean {
	return (
		base === name || (base.startsWith(name) && STORE_COPY_SUFFIX_RE.test(base.slice(name.length)))
	);
}

/** Whether a relative path names a store by itself, whatever folder it is taken from. */
function namesStore(relative: string, platform: NodeJS.Platform): boolean {
	const segments = foldPathCase(relative, platform).split(/[/\\]/);
	const base = segments[segments.length - 1];
	return (
		PROTECTED_STORE_FILES.some((name) => isStoreFileName(base, foldPathCase(name, platform))) ||
		PROTECTED_STORE_DIRS.some((name) => segments.includes(foldPathCase(name, platform)))
	);
}

/**
 * The strings to check as paths: each one, the value of an option (`--name=<path>`),
 * and a store's file name joined to every other string in the same call, for handlers
 * that take a folder and a file apart. Null when there are too many to check.
 */
function pathCandidates(strings: readonly string[], platform: NodeJS.Platform): string[] | null {
	const found = new Set(strings);
	for (const s of strings) {
		const option = /^\s*-[^=]*=(.+)$/s.exec(s);
		if (option) found.add(option[1]);
	}
	const names = [...found].filter((s) => !path.isAbsolute(s) && namesStore(s, platform));
	if (names.length === 0) return [...found];
	const folders = [...found].filter((s) => s !== '');
	if (names.length * folders.length > MAX_JOINS) return null;
	for (const folder of folders) for (const name of names) found.add(`${folder}/${name}`);
	return [...found];
}

/** What one call asks for: the strings in it, and those to check as paths (null: too many). */
function scanArgs(
	channel: string,
	args: readonly unknown[],
	platform: NodeJS.Platform
): { strings: string[]; candidates: string[] | null } {
	const strings: string[] = [];
	if (RECORD_CHANNELS.has(channel)) {
		collectStrings(args, strings, RECORD_SCAN_LIMITS);
		return { strings, candidates: strings };
	}
	const complete = collectStrings(args, strings, SCAN_LIMITS);
	return { strings, candidates: complete ? pathCandidates(strings, platform) : null };
}

const TOO_LARGE_HIT: ProtectedPathHit = {
	argument: '(arguments too large to check)',
	protectedPath: 'a protected store',
};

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
	const { strings, candidates: toCheck } = scanArgs(channel, args, ctx.platform);
	if (!toCheck) return TOO_LARGE_HIT;
	if (toCheck.length === 0) return null;
	const remoteHit = findRemoteStoreArg(channel, strings, ctx);
	if (remoteHit) return remoteHit;
	const matchesStores = !RECORD_CHANNELS.has(channel);

	const snapshot = buildLiveProtectedPathsSnapshot(ctx);
	const { protectedRoots, protectedFiles } = snapshot;
	const destructive = TREE_CHANNEL_RE.test(channel);

	const checked = new Set<string>();
	for (const s of toCheck) {
		const trimmed = s.trim();
		if (!trimmed || trimmed.length > MAX_PATH_CHARS || trimmed.includes('\0')) continue;
		if (checked.has(trimmed)) continue;
		checked.add(trimmed);
		if (canFastRejectSingleSegment(trimmed, snapshot, ctx.platform, destructive)) continue;
		for (const resolved of toPaths(trimmed)) {
			const candidate = foldPathCase(snapshot.resolveReal(resolved), ctx.platform);
			const hit = matchCandidateAgainstProtected(
				s,
				candidate,
				protectedRoots,
				protectedFiles,
				destructive
			);
			if (hit) return hit;
			if (!matchesStores) continue;
			const storeHit =
				matchStores(s, candidate, snapshot.protectedStores, destructive) ??
				matchStores(s, candidate, snapshot.getLinkedStores(), destructive);
			if (storeHit) return storeHit;
		}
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
	const { strings, candidates: toCheck } = scanArgs(channel, args, ctx.platform);
	if (!toCheck) return TOO_LARGE_HIT;
	if (toCheck.length === 0) return null;
	const remoteHit = findRemoteStoreArg(channel, strings, ctx);
	if (remoteHit) return remoteHit;
	const matchesStores = !RECORD_CHANNELS.has(channel);

	const snapshot = await buildLiveProtectedPathsSnapshotAsync(ctx);
	const { protectedRoots, protectedFiles } = snapshot;
	const destructive = TREE_CHANNEL_RE.test(channel);

	const candidates: Array<{ raw: string; trimmed: string }> = [];
	const checked = new Set<string>();
	for (const s of toCheck) {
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
		for (const resolved of toPaths(candidate.trimmed)) {
			const resolvedFolded = foldPathCase(await snapshot.resolveReal(resolved), ctx.platform);
			const hit =
				matchCandidateAgainstProtected(
					candidate.raw,
					resolvedFolded,
					protectedRoots,
					protectedFiles,
					destructive
				) ??
				(matchesStores
					? (matchStores(candidate.raw, resolvedFolded, snapshot.protectedStores, destructive) ??
						matchStores(
							candidate.raw,
							resolvedFolded,
							await snapshot.getLinkedStores(),
							destructive
						))
					: null);
			if (hit) return hit;
		}
		return null;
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

/** Whether Director's Notes settings let the synopsis provider read Computer History. */
function sharesComputerHistory(directorNotesSettings: unknown): boolean {
	return (
		(directorNotesSettings as { includeComputerHistory?: unknown } | null | undefined)
			?.includeComputerHistory === true
	);
}

/**
 * Why a settings write must be refused, or null: Computer History, and the
 * Director's Notes switch that sends its digests to a synopsis provider, are the
 * desktop's to change.
 */
function settingsWriteViolation(args: readonly unknown[], ctx: BridgeGuardContext): string | null {
	const [key, value] = args;
	if (settingsWriteChangesComputerHistory(key, value, currentComputerHistoryFlag(ctx))) {
		return 'Computer History can only be turned on or off from the Maestro desktop app';
	}
	const current = sharesComputerHistory(ctx.directorNotesSettings);
	const next =
		key === 'directorNotesSettings'
			? sharesComputerHistory(value)
			: key === 'directorNotesSettings.includeComputerHistory'
				? value === true
				: current;
	return next === current
		? null
		: "Computer History in Director's Notes can only be turned on or off from the Maestro desktop app";
}

/**
 * Why a web client's bridge call must be refused, or null when it may run.
 * Callers skip this for CLI clients.
 */
export function bridgeGuardViolation(channel: string, args: readonly unknown[]): string | null {
	const ctx = contextProvider();
	const refusedWrite = channel === 'settings:set' ? settingsWriteViolation(args, ctx) : null;
	if (refusedWrite) return refusedWrite;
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
	// large container falls through to the full async guard, which refuses what it cannot scan.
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
	const refusedWrite = channel === 'settings:set' ? settingsWriteViolation(args, ctx) : null;
	if (refusedWrite) return refusedWrite;
	if (channel === 'plugins:first-party-set-enabled' && args[0] === 'computerHistory') {
		return 'Computer History can only be turned on or off from the Maestro desktop app';
	}
	const hit = await findProtectedPathArgAsync(channel, args, ctx);
	if (hit)
		return `"${channel}" may not touch ${path.basename(hit.protectedPath)} over the web interface`;
	return null;
}
