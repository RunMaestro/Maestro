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

interface ProtectedTargets {
	cacheKey: string;
	cwd: string;
	cwdFolded: string;
	protectedRoots: Array<{ raw: string; folded: string }>;
	protectedFiles: Array<{ raw: string; folded: string }>;
	protectedBasenames: Set<string>;
	cwdNearProtected: boolean;
}

const PROTECTED_TARGETS_TTL_MS = 30_000;
let cachedProtectedTargets: (ProtectedTargets & { expiresAt: number }) | undefined;

function getProtectedTargets(ctx: BridgeGuardContext): ProtectedTargets {
	const cliPath = cliServerInfoPath();
	const cwd = process.cwd();
	const cacheKey = `${ctx.platform}|${ctx.userDataDir ?? ''}|${cliPath}|${cwd}`;
	const now = Date.now();
	if (
		cachedProtectedTargets &&
		cachedProtectedTargets.cacheKey === cacheKey &&
		now < cachedProtectedTargets.expiresAt
	) {
		return cachedProtectedTargets;
	}
	const roots: string[] = [];
	const files: string[] = [cliPath];
	if (ctx.userDataDir) {
		roots.push(path.join(ctx.userDataDir, COMPUTER_HISTORY_DIR_NAME));
		files.push(path.join(ctx.userDataDir, 'cli-server.json'));
	}
	for (const f of [...files]) files.push(`${f}.tmp`);
	const fold = (p: string) => foldPathCase(realpathThroughAncestor(path.resolve(p)), ctx.platform);
	const protectedRoots = roots.map((r) => ({ raw: r, folded: fold(r) }));
	const protectedFiles = files.map((f) => ({ raw: f, folded: fold(f) }));
	const cwdFolded = fold(cwd);
	const protectedBasenames = new Set<string>();
	for (const r of protectedRoots)
		protectedBasenames.add(foldPathCase(path.basename(r.folded), ctx.platform));
	for (const f of protectedFiles)
		protectedBasenames.add(foldPathCase(path.basename(f.folded), ctx.platform));
	const cwdNearProtected =
		protectedRoots.some(
			(r) => isPathWithin(cwdFolded, r.folded) || isPathWithin(r.folded, cwdFolded)
		) || protectedFiles.some((f) => isPathWithin(f.folded, cwdFolded));
	const targets: ProtectedTargets = {
		cacheKey,
		cwd,
		cwdFolded,
		protectedRoots,
		protectedFiles,
		protectedBasenames,
		cwdNearProtected,
	};
	cachedProtectedTargets = { ...targets, expiresAt: now + PROTECTED_TARGETS_TTL_MS };
	return targets;
}

/**
 * Fast pre-filter: a bare string without any path separator, drive letter, `~`, `file://`,
 * or `.` segment resolves to `<cwd>/<s_trimmed>`. Unless `cwd` itself is inside or an ancestor
 * of a protected path, or the bare name matches a protected basename (or could be a symlink in
 * `cwd`, which is checked on strict `fs:`/destructive channels), it cannot point to a protected path.
 */
function mayBePathLike(
	raw: string,
	targets: ProtectedTargets,
	platform: NodeJS.Platform,
	strictOrDestructive: boolean
): boolean {
	const v = raw.trim();
	if (!v || v.length > MAX_PATH_CHARS || v.includes('\0')) return false;
	if (targets.cwdNearProtected) return true;
	if (
		v.includes('/') ||
		v.includes('\\') ||
		v.startsWith('~') ||
		v.startsWith('file://') ||
		v === '.' ||
		v === '..' ||
		(platform === 'win32' && v.length >= 2 && v[1] === ':')
	) {
		return true;
	}
	if (targets.protectedBasenames.has(foldPathCase(v, platform))) return true;
	// On explicit filesystem or tree-mutating channels, still check bare filenames in case a
	// relative symlink in `cwd` points into a protected path.
	return strictOrDestructive;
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
	const targets = getProtectedTargets(ctx);
	const { protectedRoots, protectedFiles } = targets;
	const destructive = TREE_CHANNEL_RE.test(channel);
	const strict = STRICT_SCAN_CHANNEL_RE.test(channel);

	const strings: string[] = [];
	const complete = collectStrings(args, strings, 0);
	if (!complete && strict && protectedRoots.length > 0) {
		return { argument: '(arguments too large to check)', protectedPath: protectedRoots[0].raw };
	}
	const strictOrDestructive = strict || destructive;
	for (const s of strings) {
		if (!mayBePathLike(s, targets, ctx.platform, strictOrDestructive)) continue;
		const resolved = toPath(s);
		if (!resolved) continue;
		const candidate = foldPathCase(realpathThroughAncestor(resolved), ctx.platform);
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
