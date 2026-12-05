/**
 * File watcher provider for Maestro Cue file.changed subscriptions.
 *
 * Wraps chokidar to watch glob patterns with per-file debouncing
 * and produces CueEvent instances for the engine.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as chokidar from 'chokidar';
import picomatch from 'picomatch';
import { isMacOS, isWindows } from '../../shared/platformDetection';
import { createCueEvent, type CueEvent } from './cue-types';
import { LOCAL_IGNORE_DEFAULTS } from '../../shared/globUtils';
import { SHALLOW_WATCH_OPTIONS, ignoreUnderRoot } from '../utils/watcher-ignore';
import { foldPathCase, isPathWithin } from '../utils/real-path-containment';

export const MIN_FILE_DEBOUNCE_MS = 250;
export const MAX_FILE_DEBOUNCE_MS = 60_000;

export function resolveFileWatcherDebounceMs(
	configured: number | undefined,
	fallback: number = 5000
): number {
	if (typeof configured === 'number' && Number.isFinite(configured)) {
		return Math.max(MIN_FILE_DEBOUNCE_MS, Math.min(MAX_FILE_DEBOUNCE_MS, Math.floor(configured)));
	}
	return fallback;
}

export interface CueFileWatcherConfig {
	watchGlob: string;
	projectRoot: string;
	debounceMs: number;
	onEvent: (event: CueEvent) => void;
	triggerName: string;
	onLog?: (level: string, message: string) => void;
	/**
	 * Optional gate: when this returns `false`, debounced events are dropped
	 * instead of dispatched. The chokidar watcher itself stays subscribed
	 * (OS file-watch is nearly free) - only the downstream emit + filter +
	 * dispatch is skipped. Used by the visibility-aware pause; see
	 * CLAUDE-PERFORMANCE.md§"Visibility-Aware Operations". Defaults to
	 * always-active when omitted.
	 */
	isActive?: () => boolean;
	/** Additional ignore globs merged with default ignores (.git/**, node_modules/**, .maestro/**). */
	watchIgnore?: string[];
	/**
	 * Self-edit suppression predicate: when true (active Cue run in projectRoot
	 * or within post-run cooldown) and `allowSelfRetrigger` is not true, file
	 * events are dropped to prevent infinite edit-trigger loops (`F-05`).
	 */
	isSelfEditSuppressed?: () => boolean;
	/** Explicit opt-in waiver permitting self-retriggering edits during/right after runs. */
	allowSelfRetrigger?: boolean;
}

/**
 * The static folder a watch glob is rooted at, relative to the project root
 * and in POSIX form (`inbox/*.txt` -> `inbox`, `a/b/*.md` -> `a/b`). Empty
 * when the glob starts with a magic segment (`**\/*.md`, `{a,b}/*.md`): the
 * glob is then rooted at the project root, which always exists. A literal
 * path (`docs/readme.md`) is rooted at its parent folder. Negated patterns
 * start at the project root because their matches lie outside the pattern.
 */
export function staticWatchBase(watchGlob: string): string {
	const scan = picomatch.scan(watchGlob);
	if (scan.negated && picomatch.parse(watchGlob).negated) return '';
	const base = scan.isGlob ? scan.base : path.posix.dirname(scan.base);
	const trimmed = base.replace(/^\.\/+/, '').replace(/\/+$/, '');
	return trimmed === '.' ? '' : trimmed;
}

/**
 * Folder names a `file.changed` glob watcher never walks into unless the glob
 * names them: the Files panel's dependency and cache trees, `.next` build
 * output, and `.git`, which every commit, fetch and status rewrites.
 */
export const CUE_WATCH_SKIPPED_DIR_NAMES: readonly string[] = [
	...LOCAL_IGNORE_DEFAULTS,
	'.git',
	'.maestro',
	'.next',
];

/**
 * chokidar `ignored` matcher for a `file.changed` glob watcher.
 *
 * chokidar walks, stats and watches every folder a glob could match before it
 * filters a single event, so `**\/*.py` over a Rust and Python project also
 * walked its `target/` (907k files) and `node_modules`, and every rebuild
 * there fired a debounce timer per file. A storm of those timers, each ending
 * in a queue overflow log and a telemetry write, held the main thread until
 * the process ran out of memory. Skipped:
 * - folders named in {@link CUE_WATCH_SKIPPED_DIR_NAMES}, at any depth;
 * - tagged cache folders (`CACHEDIR.TAG`: Cargo's `target/` and registry, pip,
 *   pytest), see `isTaggedCacheDir`.
 *
 * A glob that names a folder keeps it, tagged or not, at any depth
 * (`node_modules/foo/*.js`, `.git/HEAD`, `**\/target/**\/*.py`), and the static folder and its ancestors are never skipped
 * (`target/doc/**\/*.html` still watches). Dotfiles are left to the glob itself.
 */
export function cueGlobIgnored(
	watchGlob: string,
	projectRoot: string,
	watchIgnore?: readonly string[]
): (testPath: string, stats?: { isFile(): boolean }) => boolean {
	const rootAbs = path.resolve(projectRoot);
	const named = new Set(
		watchGlob
			.split(/[/\\{},]/)
			.filter(Boolean)
			.map((token) => token.toLowerCase())
	);
	const options = {
		skipDirNames: CUE_WATCH_SKIPPED_DIR_NAMES.filter((name) => !named.has(name.toLowerCase())),
		skipDotfiles: false,
		skipCacheTaggedDirs: true,
		// `**/target/**/*.py` names `target`, so a tagged `target` is kept.
		keepTaggedDirNames: [...named],
	};
	const extraMatchers = (watchIgnore ?? [])
		.map((pattern) => pattern.trim())
		.filter(Boolean)
		.map((pattern) => picomatch(pattern, { dot: true }));
	const baseAbs = path.resolve(rootAbs, ...staticWatchBase(watchGlob).split('/').filter(Boolean));
	// Below the static folder only what lies under it decides, so a glob rooted
	// inside a tagged folder still watches. Anything else answers from the root.
	const ignoredUnderBase = ignoreUnderRoot(baseAbs, options);
	const ignoredUnderRoot =
		baseAbs === rootAbs ? ignoredUnderBase : ignoreUnderRoot(rootAbs, options);
	const isUnder = (from: string, to: string): boolean => {
		const rel = path.relative(from, to);
		return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
	};
	return (testPath, stats) => {
		const absPath = path.resolve(rootAbs, testPath);
		if (extraMatchers.length > 0) {
			const relPosix = path.relative(rootAbs, absPath).split(path.sep).join('/');
			if (relPosix && !relPosix.startsWith('..') && extraMatchers.some((m) => m(relPosix))) {
				return true;
			}
		}
		// The static folder itself or one of its ancestors: never skipped.
		if (isUnder(absPath, baseAbs)) return false;
		return isUnder(baseAbs, absPath)
			? ignoredUnderBase(absPath, stats)
			: ignoredUnderRoot(absPath, stats);
	};
}

/**
 * `watchGlob` with its static folder `base` spelled the way the folder is
 * spelled on disk, for a case-insensitive volume where the two can differ
 * (`Inbox/*.txt` over a folder created as `inbox` -> `inbox/*.txt`). Each
 * segment keeps its own spelling when an exact match exists. Returns
 * `watchGlob` unchanged when the folder cannot be read.
 */
export function globOnDisk(rootAbs: string, base: string, watchGlob: string): string {
	const glob = watchGlob.replace(/^\.\/+/, '');
	if (!glob.startsWith(base)) return watchGlob;
	const names: string[] = [];
	let dir = rootAbs;
	try {
		for (const segment of base.split('/').filter(Boolean)) {
			const entries = fs.readdirSync(dir);
			const match =
				entries.find((entry) => entry === segment) ??
				entries.find((entry) => entry.toLowerCase() === segment.toLowerCase());
			if (!match) return watchGlob;
			names.push(match);
			dir = path.join(dir, match);
		}
	} catch {
		return watchGlob; // the folder vanished again; the chain watcher will retry
	}
	return names.join('/') + glob.slice(base.length);
}

/**
 * Error codes that mean the OS refused to hand out another native file watch:
 * `EMFILE` when the user's inotify INSTANCE limit (`fs.inotify.max_user_instances`,
 * often 128, shared by every process of that uid, across containers too) is
 * spent, `ENOSPC` when the WATCH limit (`max_user_watches`) is. A native
 * watcher in that state reports the error once and then never fires, so a
 * `file.changed` subscription looked healthy while dropping every event.
 */
const WATCH_LIMIT_ERROR_CODES = new Set(['EMFILE', 'ENOSPC']);

/** Poll interval once the native watch is refused. Cue globs are narrow. */
export const CUE_POLLING_FALLBACK_INTERVAL_MS = 1000;

function errorCode(error: unknown): string | undefined {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === 'string' ? code : undefined;
}

/**
 * The `WATCH_LIMIT_ERROR_CODES` code `error` carries, if any: the OS file-watch
 * limit is used up, which is the host's state and not a Maestro fault.
 */
export function watchLimitErrorCode(error: unknown): string | undefined {
	const code = errorCode(error);
	return code && WATCH_LIMIT_ERROR_CODES.has(code) ? code : undefined;
}

const MISSING_COMPONENT_CODES = new Set(['ENOENT', 'ENOTDIR']);

/**
 * Resolve `targetPath` via `fs.realpathSync.native` through the nearest existing
 * ancestor ONLY when each unresolved component fails with `ENOENT` or `ENOTDIR`.
 * Inconclusive filesystem errors (`EACCES`, `EIO`, `ELOOP`, etc.) fail closed
 * by returning `null`.
 */
function resolveRealPathAllowMissing(targetPath: string): string | null {
	let current = path.resolve(targetPath);
	const rest: string[] = [];
	for (let i = 0; i < 64; i++) {
		try {
			const real = fs.realpathSync.native(current);
			return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
		} catch (err) {
			const code = errorCode(err);
			if (!code || !MISSING_COMPONENT_CODES.has(code)) {
				return null;
			}
			const parent = path.dirname(current);
			if (parent === current) return null;
			rest.push(path.basename(current));
			current = parent;
		}
	}
	return null;
}

/**
 * Creates a chokidar file watcher for a Cue file.changed subscription.
 * Returns a cleanup function to stop watching.
 *
 * When the OS refuses a native watch (see `WATCH_LIMIT_ERROR_CODES`), the
 * watcher restarts itself in polling mode and logs a warning naming the limit,
 * so the subscription keeps firing instead of going silent.
 */
export function createCueFileWatcher(config: CueFileWatcherConfig): () => void {
	const { watchGlob, projectRoot, debounceMs, onEvent, triggerName } = config;
	const isActive = config.isActive ?? (() => true);
	const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

	const normalizedRoot = path.resolve(projectRoot) + path.sep;
	const resolveRealRoot = (): string | null => {
		try {
			return fs.realpathSync.native(projectRoot);
		} catch (err) {
			const code = errorCode(err);
			if (code && MISSING_COMPONENT_CODES.has(code)) {
				return resolveRealPathAllowMissing(projectRoot);
			}
			return null;
		}
	};
	const isRealPathContained = (
		absolutePath: string,
		changeType: 'change' | 'add' | 'unlink'
	): boolean => {
		const resolvedRoot = resolveRealRoot();
		if (!resolvedRoot) return false;
		const realRoot = foldPathCase(resolvedRoot);
		if (changeType === 'unlink') {
			try {
				const realParent = fs.realpathSync.native(path.dirname(absolutePath));
				const candidate = foldPathCase(path.join(realParent, path.basename(absolutePath)));
				return isPathWithin(candidate, realRoot);
			} catch (err) {
				const code = errorCode(err);
				if (code && MISSING_COMPONENT_CODES.has(code)) {
					const resolved = resolveRealPathAllowMissing(absolutePath);
					return resolved !== null && isPathWithin(foldPathCase(resolved), realRoot);
				}
				return false;
			}
		}
		try {
			const realTarget = foldPathCase(fs.realpathSync.native(absolutePath));
			return isPathWithin(realTarget, realRoot);
		} catch (err) {
			// ENOENT/ENOTDIR occurs in virtual/mocked tests or raced deletes; resolve through nearest existing ancestor.
			const code = errorCode(err);
			if (code && MISSING_COMPONENT_CODES.has(code)) {
				const resolved = resolveRealPathAllowMissing(absolutePath);
				return resolved !== null && isPathWithin(foldPathCase(resolved), realRoot);
			}
			return false;
		}
	};

	const handleEvent = (changeType: 'change' | 'add' | 'unlink') => (filePath: string) => {
		// Self-edit loop guard (F-05): check immediately when the watcher observes
		// the change (before entering the debounce queue), because a fast Cue run +
		// cooldown (default 2s) can expire before the 5s debounce fires.
		if (!config.allowSelfRetrigger && config.isSelfEditSuppressed?.()) {
			config.onLog?.(
				'cue',
				`[CUE] Suppressed self-retriggering file event (${changeType}: ${filePath}) during active run/cooldown (trigger: ${triggerName})`
			);
			return;
		}

		const existingTimer = debounceTimers.get(filePath);
		if (existingTimer) {
			clearTimeout(existingTimer);
		}

		debounceTimers.set(
			filePath,
			setTimeout(() => {
				debounceTimers.delete(filePath);

				// Visibility-aware pause: drop the event when inactive. We don't
				// queue it for later - file changes that happened while hidden
				// can be re-discovered on resume via re-scan paths.
				if (!isActive()) return;

				// Self-edit loop guard (F-05): suppress file events triggered during
				// an active Cue run in this projectRoot (plus post-run cooldown)
				// unless `allow_self_retrigger: true` was explicitly configured.
				if (!config.allowSelfRetrigger && config.isSelfEditSuppressed?.()) {
					config.onLog?.(
						'cue',
						`[CUE] Suppressed self-retriggering file event (${changeType}: ${filePath}) during active run/cooldown (trigger: ${triggerName})`
					);
					return;
				}

				const absolutePath = path.resolve(projectRoot, filePath);

				// Defense-in-depth lexical + realpath symlink containment (F-16).
				if (
					!absolutePath.startsWith(normalizedRoot) ||
					!isRealPathContained(absolutePath, changeType)
				) {
					if (config.onLog) {
						config.onLog(
							'warn',
							`[CUE] Dropped file event outside projectRoot: ${absolutePath} (trigger: ${triggerName})`
						);
					}
					return;
				}

				const event = createCueEvent('file.changed', triggerName, {
					path: absolutePath,
					filename: path.basename(filePath),
					directory: path.dirname(absolutePath),
					extension: path.extname(filePath),
					changeType,
				});

				onEvent(event);
			}, debounceMs)
		);
	};

	const log = (level: string, message: string) => {
		if (config.onLog) {
			config.onLog(level, message);
		} else if (level === 'error') {
			console.error(message);
		} else {
			console.warn(message);
		}
	};

	// Set once the OS refuses a native watch: every watcher started after that
	// polls instead, and the fallback never runs twice.
	let polling = false;
	let closed = false;
	const pollingOptions = () =>
		polling
			? {
					usePolling: true,
					interval: CUE_POLLING_FALLBACK_INTERVAL_MS,
					binaryInterval: CUE_POLLING_FALLBACK_INTERVAL_MS,
				}
			: {};

	const handleError = (error: unknown) => {
		const code = errorCode(error);
		if (!polling && !closed && code && WATCH_LIMIT_ERROR_CODES.has(code)) {
			polling = true;
			log(
				'warn',
				`[CUE] "${triggerName}" could not get a native file watch (${code}: the OS file-watch limit is used up); polling "${watchGlob}" every ${CUE_POLLING_FALLBACK_INTERVAL_MS / 1000}s instead. On Linux, raise fs.inotify.max_user_instances (EMFILE) or fs.inotify.max_user_watches (ENOSPC) on the host.`
			);
			// Restart both watchers in polling mode, the same way they start.
			void watcher?.close();
			void baseWatcher?.close();
			watcher = attachGlobWatcher(true, currentGlob);
			baseWatcher = watchStaticBase();
			return;
		}
		log('error', `[CUE] File watcher error for "${triggerName}": ${error}`);
	};

	// The glob the live glob watcher was attached with (the on-disk spelling
	// once the base folder reappears), so a polling restart keeps it.
	let currentGlob = watchGlob;
	const attachGlobWatcher = (ignoreInitial: boolean, glob = watchGlob): chokidar.FSWatcher => {
		currentGlob = glob;
		const globWatcher = chokidar.watch(glob, {
			cwd: projectRoot,
			ignored: cueGlobIgnored(glob, projectRoot, config.watchIgnore),
			ignoreInitial,
			persistent: true,
			...pollingOptions(),
		});
		globWatcher.on('change', handleEvent('change'));
		globWatcher.on('add', handleEvent('add'));
		globWatcher.on('unlink', handleEvent('unlink'));
		globWatcher.on('error', handleError);
		return globWatcher;
	};

	let watcher: chokidar.FSWatcher | null = attachGlobWatcher(true);
	let baseWatcher = watchStaticBase();

	/**
	 * chokidar 3 watches a glob from its static folder (`inbox` for
	 * `inbox/*.txt`). When that folder is missing it falls back to watching the
	 * parent for an entry literally named `*.txt`, so a folder created later is
	 * never picked up, and nothing above the folder notices it being deleted
	 * and created again. This watches only the chain of folders from the
	 * project root down to the static folder, one level each (never the tree
	 * below), and re-attaches the glob watcher whenever the folder appears.
	 */
	function watchStaticBase(): chokidar.FSWatcher | null {
		const base = staticWatchBase(watchGlob);
		if (!base) return null;

		// Windows and default macOS volumes are case-insensitive, so a glob
		// written `Inbox/*.txt` names a folder created as `inbox`, while
		// chokidar reports the folder in its on-disk case. Compare chain paths
		// case-folded there; every match is confirmed with fs.existsSync on the
		// glob's own spelling before the glob watcher is re-attached, and the
		// re-attached glob is rewritten to the on-disk spelling: on macOS
		// FSEvents reports `inbox/a.txt`, which the glob's case-sensitive
		// matcher would never accept as `Inbox/*.txt`.
		const foldCase = isWindows() || isMacOS();
		const chainKey = (p: string) => {
			const resolved = path.resolve(p);
			return foldCase ? resolved.toLowerCase() : resolved;
		};

		const rootAbs = path.resolve(projectRoot);
		const segments = base.split('/').filter(Boolean);
		const chain = new Set<string>([chainKey(rootAbs)]);
		for (let i = 1; i <= segments.length; i++) {
			chain.add(chainKey(path.resolve(rootAbs, ...segments.slice(0, i))));
		}
		const baseAbs = path.resolve(rootAbs, ...segments);
		const baseKey = chainKey(baseAbs);

		// Whether the glob watcher currently sits on an existing base folder.
		// Recorded synchronously, so a folder created before this watcher's
		// initial scan finishes is caught by the re-check on `ready`.
		let basePresent = fs.existsSync(baseAbs);
		let ready = false;

		const onBaseAppeared = () => {
			if (basePresent) return;
			basePresent = true;
			// Everything in a folder that appeared after start is new, so files
			// already written into it (`mkdir -p inbox && echo > inbox/a.txt`)
			// report `add` rather than being skipped as initial.
			watcher?.close();
			watcher = attachGlobWatcher(
				false,
				foldCase ? globOnDisk(rootAbs, base, watchGlob) : watchGlob
			);
		};

		// SHALLOW_WATCH_OPTIONS keeps "never the tree below" true on macOS too:
		// FSEvents would stream every event under the project root into JS.
		const chainWatcher = chokidar.watch(rootAbs, {
			ignoreInitial: true,
			persistent: true,
			depth: segments.length - 1,
			ignored: (candidate: string) => !chain.has(chainKey(candidate)),
			...SHALLOW_WATCH_OPTIONS,
			...pollingOptions(),
		});
		chainWatcher.on('addDir', (dirPath: string) => {
			if (ready && chainKey(dirPath) === baseKey && fs.existsSync(baseAbs)) onBaseAppeared();
		});
		chainWatcher.on('unlinkDir', (dirPath: string) => {
			if (chainKey(dirPath) !== baseKey || !basePresent) return;
			basePresent = false;
			// Release the handle on the deleted folder (Windows keeps a watched
			// folder pending-delete) and wait for it to come back.
			watcher?.close();
			watcher = null;
		});
		chainWatcher.on('ready', () => {
			ready = true;
			if (!basePresent && fs.existsSync(baseAbs)) onBaseAppeared();
		});
		chainWatcher.on('error', handleError);
		return chainWatcher;
	}

	return () => {
		closed = true;
		for (const timer of debounceTimers.values()) {
			clearTimeout(timer);
		}
		debounceTimers.clear();
		watcher?.close();
		watcher = null;
		baseWatcher?.close();
	};
}
