/**
 * Cue config repository - single owner of `.maestro/cue.yaml` and the
 * `.maestro/prompts/` directory on disk. All filesystem reads, writes, deletes,
 * and watches for Cue config files flow through this module so that path
 * resolution, directory creation, and the canonical-vs-legacy fallback are
 * encoded in exactly one place.
 *
 * Callers should NOT touch fs/path directly for `.maestro/cue.yaml` files.
 */

import * as fs from 'fs';
import fsp from 'fs/promises';
import * as path from 'path';
import * as chokidar from 'chokidar';
import {
	CUE_CONFIG_PATH,
	CUE_PROMPTS_DIR,
	LEGACY_CUE_CONFIG_PATH,
	MAESTRO_DIR,
} from '../../../shared/maestro-paths';
import { captureException } from '../../utils/sentry';
import { logger } from '../../utils/logger';
import { writeCueYamlAtomicSync } from '../cue-yaml-atomic-write';

/**
 * Resolve the cue config file path, preferring `.maestro/cue.yaml`
 * with fallback to legacy `maestro-cue.yaml`. Returns `null` if neither exists.
 */
export function resolveCueConfigPath(projectRoot: string): string | null {
	const canonical = path.join(projectRoot, CUE_CONFIG_PATH);
	if (fs.existsSync(canonical)) return canonical;
	const legacy = path.join(projectRoot, LEGACY_CUE_CONFIG_PATH);
	if (fs.existsSync(legacy)) return legacy;
	return null;
}

/**
 * How many times to retry a config read interrupted by a signal. EINTR is
 * transient by definition - the retry succeeds on the next attempt in practice,
 * so a small bound is enough to absorb it without risking a spin.
 */
const EINTR_MAX_ATTEMPTS = 3;

/**
 * Read a file, retrying when the syscall is interrupted by a signal.
 *
 * `fs.readFileSync` surfaces EINTR to the caller instead of restarting the read
 * itself. Electron's main process takes signals during startup, so a config read
 * on the boot path can fail for a reason that has nothing to do with the file.
 * That aborted `CueEngine.start('system-boot')` outright and left Cue disabled
 * for the whole session until the user retried from Settings (MAESTRO-X9).
 */
function readFileRetryingOnEintr(filePath: string): string {
	for (let attempt = 1; ; attempt++) {
		try {
			return fs.readFileSync(filePath, 'utf-8');
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			if (code !== 'EINTR' || attempt >= EINTR_MAX_ATTEMPTS) {
				throw error;
			}
			logger.warn(
				`[Cue] Config read interrupted (EINTR) for ${filePath}, retrying (${attempt}/${EINTR_MAX_ATTEMPTS})`,
				'CueConfig'
			);
		}
	}
}

/**
 * Read the raw YAML for a project's Cue config. Returns `null` if no config
 * file exists. Throws on filesystem read errors (other than missing file).
 */
export function readCueConfigFile(projectRoot: string): { filePath: string; raw: string } | null {
	const filePath = resolveCueConfigPath(projectRoot);
	if (!filePath) {
		return null;
	}

	return {
		filePath,
		raw: readFileRetryingOnEintr(filePath),
	};
}

/**
 * Write the raw YAML for a project's Cue config to the canonical path.
 * Creates `.maestro/` if it does not exist. Returns the absolute path written.
 *
 * Note: this always writes to the canonical `.maestro/cue.yaml`, never the
 * legacy `maestro-cue.yaml` location, so saves implicitly migrate the file.
 */
export function writeCueConfigFile(projectRoot: string, content: string): string {
	const maestroDir = path.join(projectRoot, MAESTRO_DIR);
	if (!fs.existsSync(maestroDir)) {
		fs.mkdirSync(maestroDir, { recursive: true });
	}
	const filePath = path.join(projectRoot, CUE_CONFIG_PATH);
	writeCueYamlAtomicSync(filePath, content);
	return filePath;
}

/**
 * Delete a project's Cue config file (canonical or legacy, whichever exists).
 * Returns `true` if a file was deleted, `false` if there was nothing to delete.
 */
export function deleteCueConfigFile(projectRoot: string): boolean {
	const filePath = resolveCueConfigPath(projectRoot);
	if (!filePath) {
		return false;
	}
	fs.unlinkSync(filePath);
	return true;
}

/**
 * Remove `.maestro/prompts/` if it exists and contains no files. Called
 * after pruning with an empty keep-set (e.g. from `cue:deleteYaml`) so
 * the project's `.maestro` footprint collapses cleanly. Non-empty
 * directories are left alone - a non-`.md` file the user placed here
 * manually is none of Cue's business.
 *
 * Returns `true` if the directory was removed, `false` otherwise. Swallows
 * errors (reports to Sentry) so callers can run this as best-effort
 * cleanup without failing the surrounding operation.
 */
export function removeEmptyPromptsDir(projectRoot: string): boolean {
	const promptsDir = path.resolve(path.join(projectRoot, CUE_PROMPTS_DIR));
	if (!fs.existsSync(promptsDir)) return false;
	try {
		const entries = fs.readdirSync(promptsDir);
		if (entries.length > 0) return false;
		fs.rmdirSync(promptsDir);
		return true;
	} catch (err) {
		captureException(err, {
			operation: 'removeEmptyPromptsDir',
			dir: promptsDir,
		});
		return false;
	}
}

/**
 * Remove `.maestro/` if it exists and is completely empty. Called after
 * deleting `cue.yaml` (and after pruning prompts) so the project's footprint
 * collapses fully when there is nothing left to own. Non-empty directories
 * are left untouched - user-placed files (memories, other configs) are none
 * of Cue's business.
 *
 * Returns `true` if the directory was removed, `false` otherwise. Swallows
 * errors (reports to Sentry) so callers can use this as best-effort cleanup.
 */
export function removeEmptyMaestroDir(projectRoot: string): boolean {
	const maestroDir = path.resolve(path.join(projectRoot, MAESTRO_DIR));
	if (!fs.existsSync(maestroDir)) return false;
	try {
		const entries = fs.readdirSync(maestroDir);
		if (entries.length > 0) return false;
		fs.rmdirSync(maestroDir);
		return true;
	} catch (err) {
		captureException(err, {
			operation: 'removeEmptyMaestroDir',
			dir: maestroDir,
		});
		return false;
	}
}

/**
 * Write a Cue prompt file (a .md file referenced by `prompt_file:` in YAML).
 *
 * `relativePath` is interpreted relative to `projectRoot`. Parent directories
 * are created as needed. Callers typically pass paths under `.maestro/prompts/`
 * (see {@link CUE_PROMPTS_DIR}).
 */
export function writeCuePromptFile(
	projectRoot: string,
	relativePath: string,
	content: string
): string {
	if (path.isAbsolute(relativePath)) {
		throw new Error(`writeCuePromptFile: relativePath must be relative, got "${relativePath}"`);
	}
	const promptsDir = path.resolve(path.join(projectRoot, CUE_PROMPTS_DIR));
	const absPath = path.resolve(path.join(projectRoot, relativePath));
	// Must be strictly inside .maestro/prompts/ - equality with promptsDir would
	// mean the caller asked to write to the directory path itself.
	if (!absPath.startsWith(promptsDir + path.sep)) {
		throw new Error(
			`writeCuePromptFile: path "${relativePath}" resolves outside the prompts directory`
		);
	}
	// Must be a .md file - pruneOrphanedPromptFiles only removes .md files,
	// so any other extension would create a permanently orphaned file. Enforce
	// the same trust boundary here as in the IPC layer (defense in depth).
	if (path.extname(absPath).toLowerCase() !== '.md') {
		throw new Error(`writeCuePromptFile: path "${relativePath}" must end with .md`);
	}
	const dir = path.dirname(absPath);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	fs.writeFileSync(absPath, content, 'utf-8');
	return absPath;
}

/**
 * Read a Cue prompt file's content. Returns `null` if the file does not exist
 * (or the path resolves outside `.maestro/prompts/`).
 *
 * Used by the `cue:writeYaml` handler to detect whether a save actually
 * changes prompt-file content. A pipeline-editor save that only moved nodes
 * around emits byte-identical prompt files; comparing against this lets the
 * handler skip the rewrite (no mtime bump → no watcher-driven reload) and
 * report `changed: false` so the caller can skip the engine refresh that would
 * otherwise re-arm triggers and re-execute the pipeline.
 */
export function readCuePromptFile(projectRoot: string, relativePath: string): string | null {
	if (path.isAbsolute(relativePath)) return null;
	const promptsDir = path.resolve(path.join(projectRoot, CUE_PROMPTS_DIR));
	const absPath = path.resolve(path.join(projectRoot, relativePath));
	if (!absPath.startsWith(promptsDir + path.sep)) return null;
	try {
		return fs.readFileSync(absPath, 'utf-8');
	} catch {
		// Missing/unreadable file → treat as "no existing content" so the caller
		// writes (and counts it as a change). Best-effort; never fails a save.
		return null;
	}
}

/**
 * Remove `.md` files under `.maestro/prompts/` that are not referenced by the
 * current YAML. Called after a successful `cue:writeYaml` so that renames and
 * deletions do not leave orphan prompt files behind.
 *
 * `referencedRelativePaths` is the set of project-root-relative paths the YAML
 * references (via `prompt_file` / `output_prompt_file`). Any `.md` file inside
 * `.maestro/prompts/` whose relative path is not in this set is deleted.
 *
 * Silently skips when the prompts directory does not exist. Errors on
 * individual files are swallowed to keep the save path non-fatal.
 */
export function pruneOrphanedPromptFiles(
	projectRoot: string,
	referencedRelativePaths: Iterable<string>
): string[] {
	const promptsDir = path.resolve(path.join(projectRoot, CUE_PROMPTS_DIR));
	if (!fs.existsSync(promptsDir)) return [];

	const keep = new Set<string>();
	for (const rel of referencedRelativePaths) {
		if (path.isAbsolute(rel)) continue;
		keep.add(path.resolve(path.join(projectRoot, rel)));
	}

	const removed: string[] = [];
	const walk = (dir: string) => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch (err) {
			// Don't re-throw: pruning runs AFTER a successful YAML write, and
			// re-throwing here would surface a failed-save toast to the user
			// even though the YAML did persist. Report to Sentry so we can see
			// readdir failures in production, then continue (skip this dir).
			captureException(err, { operation: 'pruneOrphanedPromptFiles.readdir', dir });
			return;
		}
		for (const entry of entries) {
			const abs = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(abs);
				continue;
			}
			if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
			// Defense-in-depth: only touch files strictly inside the prompts dir.
			if (!abs.startsWith(promptsDir + path.sep)) continue;
			if (keep.has(abs)) continue;
			try {
				fs.unlinkSync(abs);
				removed.push(abs);
			} catch (err) {
				// Same rationale as readdir: never let a per-file delete
				// failure poison a successful save. Report and move on.
				captureException(err, { operation: 'pruneOrphanedPromptFiles.unlink', file: abs });
			}
		}
	};
	walk(promptsDir);
	return removed;
}

/**
 * Watches both canonical and legacy Cue config paths, plus every `.md` file
 * under `.maestro/prompts/`. Debounces onChange by 1 second.
 *
 * Prompt files are watched so that a "YAML written first, prompt files
 * written later" sequence - common when an agent uses a generic file-write
 * tool instead of `cue:writeYaml` - still triggers a reload once the
 * referenced prompt files appear on disk. Without this, the YAML watcher
 * fires a reload while the prompt files are missing, the normalizer caches
 * empty prompts, and the editor renders blank textareas indefinitely
 * because no subsequent YAML change ever re-triggers the reload.
 *
 * Uses a `torn` flag and instance check so any event that slips past
 * `watcher.close()` (chokidar emits an `unlink` for in-flight events on some
 * platforms) is rejected - preventing a stale watcher from triggering a
 * refresh on a session that has been torn down or re-registered.
 *
 * `opts.onReady` fires once chokidar finishes its initial scan - use it in
 * tests so they don't have to sleep on a timer while chokidar registers
 * watched paths (that sleep was a flakiness source on slow CI runners).
 * Reconcile YAML contents at `ready` and every 30 seconds as well: an atomic
 * CLI rewrite during the initial scan can be swallowed by `ignoreInitial`,
 * and filesystem notifications can be lost on synced/network directories.
 * This only requests the normal reload; it never replays missed executions.
 */
const RECONCILE_INTERVAL_MS = 30_000;
const RECONCILE_STAGGER_WINDOW_MS = 3_000;

interface ConfigFileStamp {
	filePath: string;
	mtimeMs: number;
	ctimeMs: number;
	size: number;
	ino: number;
}

function sameConfigStat(a: ConfigFileStamp, b: ConfigFileStamp): boolean {
	return (
		a.filePath === b.filePath &&
		a.mtimeMs === b.mtimeMs &&
		a.ctimeMs === b.ctimeMs &&
		a.size === b.size &&
		a.ino === b.ino
	);
}

function statConfigFileSync(filePath: string): ConfigFileStamp | null {
	try {
		const stat = fs.statSync(filePath);
		return {
			filePath,
			mtimeMs: stat.mtimeMs,
			ctimeMs: stat.ctimeMs,
			size: stat.size,
			ino: stat.ino,
		};
	} catch {
		return null;
	}
}

async function statIfExistsAsync(filePath: string): Promise<fs.Stats | null> {
	try {
		return await fsp.stat(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
		throw error;
	}
}

async function readFileRetryingOnEintrAsync(filePath: string): Promise<string> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await fsp.readFile(filePath, 'utf-8');
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			if (code !== 'EINTR' || attempt >= EINTR_MAX_ATTEMPTS) {
				throw error;
			}
			logger.warn(
				`[Cue] Config read interrupted (EINTR) for ${filePath}, retrying (${attempt}/${EINTR_MAX_ATTEMPTS})`,
				'CueConfig'
			);
		}
	}
}

async function resolveCueConfigStatAsync(
	canonicalPath: string,
	legacyPath: string
): Promise<ConfigFileStamp | null> {
	const canonicalStat = await statIfExistsAsync(canonicalPath);
	if (canonicalStat) {
		return {
			filePath: canonicalPath,
			mtimeMs: canonicalStat.mtimeMs,
			ctimeMs: canonicalStat.ctimeMs,
			size: canonicalStat.size,
			ino: canonicalStat.ino,
		};
	}
	const legacyStat = await statIfExistsAsync(legacyPath);
	if (legacyStat) {
		return {
			filePath: legacyPath,
			mtimeMs: legacyStat.mtimeMs,
			ctimeMs: legacyStat.ctimeMs,
			size: legacyStat.size,
			ino: legacyStat.ino,
		};
	}
	return null;
}

/** Deterministic stagger offset in `[0, RECONCILE_STAGGER_WINDOW_MS)` so many roots do not tick together. */
function staggerOffsetForRoot(projectRoot: string): number {
	let hash = 2166136261;
	for (let i = 0; i < projectRoot.length; i++) {
		hash ^= projectRoot.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0) % RECONCILE_STAGGER_WINDOW_MS;
}

export function watchCueConfigFile(
	projectRoot: string,
	onChange: () => void,
	opts?: {
		onReady?: () => void;
		onWarning?: (message: string) => void;
		/** Bytes actually consumed by the runtime, not a fresh disk read. */
		getLoadedConfigFile?: () => ReturnType<typeof readCueConfigFile> | undefined;
	}
): () => void {
	const canonicalPath = path.join(projectRoot, CUE_CONFIG_PATH);
	const legacyPath = path.join(projectRoot, LEGACY_CUE_CONFIG_PATH);
	// Glob pattern (chokidar v3 supports globs in absolute paths). Matches
	// every `.md` file directly inside `.maestro/prompts/` - recursive
	// subdirectories aren't part of the prompt layout, so a single-level
	// glob keeps the watch set focused. The directory itself can be missing;
	// chokidar starts watching once it appears.
	const promptsGlob = path.join(projectRoot, CUE_PROMPTS_DIR, '*.md');
	let debounceTimer: ReturnType<typeof setTimeout> | null = null;
	let torn = false;
	let reconciling = false;
	let lastReadError: string | null = null;
	let reloadPending = false;
	let promptChangePending = false;
	const warn = (message: string) => {
		logger.warn(message, 'CueConfig');
		opts?.onWarning?.(message);
	};
	// Compare bytes when stat changes: atomic replacement changes ino/ctimeMs even
	// if mtimeMs and size are preserved. Caching the full stat stamp lets periodic
	// reconciliation skip readFile when the file is untouched on disk.
	let observed: ReturnType<typeof readCueConfigFile> | undefined;
	let lastStat: ConfigFileStamp | null | undefined;
	try {
		observed = readCueConfigFile(projectRoot);
		lastStat = observed ? statConfigFileSync(observed.filePath) : null;
	} catch (error) {
		lastReadError = String(error);
		warn(`[CUE] Config health check failed for ${projectRoot}: ${lastReadError}`);
	}

	// fs.watch does not work on network roots (UNC shares, WSL's 9P mount: EISDIR on
	// watch); chokidar's documented answer for those is polling.
	const networkRoot = /^\\\\|^\/\//.test(projectRoot);
	const maestroDir = path.join(projectRoot, MAESTRO_DIR);
	let watcher: chokidar.FSWatcher | null = null;

	const debouncedOnChange = (changedPath?: string) => {
		if (torn) return;
		// Chokidar emits forward slashes on Windows; compare native-normalized paths.
		const normalizedPath = changedPath ? path.normalize(changedPath) : undefined;
		if (normalizedPath && normalizedPath !== canonicalPath && normalizedPath !== legacyPath) {
			promptChangePending = true;
		}
		if (debounceTimer) {
			clearTimeout(debounceTimer);
		}
		debounceTimer = setTimeout(() => {
			debounceTimer = null;
			if (torn) return;
			try {
				const current = readCueConfigFile(projectRoot);
				const loaded = opts?.getLoadedConfigFile?.();
				// A CLI write before the runtime read may already have been loaded.
				// Suppress its late native notification as well as ready reconciliation.
				if (
					loaded !== undefined &&
					!promptChangePending &&
					!reloadPending &&
					current?.filePath === loaded?.filePath &&
					current?.raw === loaded?.raw
				)
					return;
				onChange();
				observed = current;
				lastStat = current ? statConfigFileSync(current.filePath) : null;
				reloadPending = false;
				promptChangePending = false;
			} catch (error) {
				reloadPending = true;
				warn(`[CUE] Config reload failed for ${projectRoot}: ${String(error)}`);
			}
		}, 1000);
	};

	let readyFired = false;
	const notifyReady = () => {
		if (readyFired || torn) return;
		readyFired = true;
		opts?.onReady?.();
	};
	const attachChokidarWatcher = () => {
		if (torn || watcher) return;
		const instance = chokidar.watch([canonicalPath, legacyPath, promptsGlob], {
			persistent: true,
			ignoreInitial: true,
			...(networkRoot ? { usePolling: true, interval: 2000 } : {}),
		});
		// Swallow chokidar errors (EISDIR on WSL network paths, ENOENT races, permission
		// changes). Without a listener, these bubble as unhandled promise rejections and
		// crash the main process. The watcher recovers on its own for transient issues.
		instance.on('error', (error) => {
			warn(
				`[CUE] Config watcher unhealthy for ${projectRoot}: ${String(error)}; YAML reconciliation remains active`
			);
		});
		instance.on('add', debouncedOnChange);
		instance.on('change', debouncedOnChange);
		instance.on('unlink', debouncedOnChange);
		instance.on('ready', () => {
			void reconcile();
			notifyReady();
		});
		watcher = instance;
	};

	/**
	 * Asynchronously checks stat stamps (skipping file reads when unchanged) and
	 * compares disk YAML with loaded bytes to schedule missed reloads.
	 * Leaves unchanged content quiet and reports read failures for retry.
	 */
	const reconcile = async (): Promise<void> => {
		if (torn || reconciling) return;
		reconciling = true;
		try {
			// Promote to a live chokidar watcher once .maestro/ (or legacy config) appears.
			// Force one prompt-aware reload on promotion so prompt files edited while the
			// watcher was dormant (with unchanged YAML) are picked up immediately.
			let promoted = false;
			if (!watcher) {
				const maestroStat = await statIfExistsAsync(maestroDir).catch(() => null);
				if (torn) return;
				const legacyExists = maestroStat
					? true
					: (await statIfExistsAsync(legacyPath).catch(() => null)) !== null;
				if (torn) return;
				if (maestroStat || legacyExists) {
					attachChokidarWatcher();
					promoted = true;
					promptChangePending = true;
				}
			}

			const currentStat = await resolveCueConfigStatAsync(canonicalPath, legacyPath);
			if (torn) return;

			const loaded = opts?.getLoadedConfigFile?.();
			// An installed runtime getter returning undefined means its load failed,
			// not that the watcher snapshot was successfully consumed.
			const baseline = opts?.getLoadedConfigFile ? loaded : observed;

			// Fast path: skip reading YAML bytes when the file stat (mtimeMs, ctimeMs,
			// size, ino) matches our last verified read and no retry/prompt reload is pending.
			if (
				!promoted &&
				!reloadPending &&
				!promptChangePending &&
				baseline !== undefined &&
				lastStat !== undefined
			) {
				if (currentStat === null && lastStat === null && baseline === null) {
					lastReadError = null;
					return;
				}
				if (
					currentStat !== null &&
					lastStat !== null &&
					baseline !== null &&
					currentStat.filePath === baseline.filePath &&
					sameConfigStat(currentStat, lastStat)
				) {
					lastReadError = null;
					return;
				}
			}

			const current = currentStat
				? {
						filePath: currentStat.filePath,
						raw: await readFileRetryingOnEintrAsync(currentStat.filePath),
					}
				: null;
			if (torn) return;

			lastReadError = null;
			if (
				!promoted &&
				!reloadPending &&
				!promptChangePending &&
				baseline !== undefined &&
				current?.filePath === baseline?.filePath &&
				current?.raw === baseline?.raw
			) {
				lastStat = currentStat;
				return;
			}
			if (debounceTimer) return; // Native notification already queued the reload.
			// Reconciliation is the normal fallback on synced/network directories.
			// A pending reload is not a failure: reserve sticky health warnings for
			// read, watcher, and reload errors (including the retry path below).
			logger.info(
				`[CUE] Missed config change for ${projectRoot}; reconciling YAML and timer registrations`,
				'CueConfig'
			);
			debouncedOnChange();
		} catch (error) {
			if (torn) return;
			const message = String(error);
			if (message !== lastReadError) {
				warn(`[CUE] Config health check failed for ${projectRoot}: ${message}`);
				lastReadError = message;
			}
		} finally {
			reconciling = false;
		}
	};

	// Avoid opening a chokidar watcher on projectRoot when .maestro/ and legacy
	// config do not exist yet: on Windows, watching missing paths under 40+ agent
	// roots opens 40+ persistent ReadDirectoryChangesW handles on every project
	// root. The staggered 30s reconcile loop below promotes to chokidar if .maestro/ appears.
	if (observed !== null || fs.existsSync(maestroDir)) {
		attachChokidarWatcher();
	} else {
		queueMicrotask(() => {
			notifyReady();
		});
	}

	// Stagger actual reconciliation disk I/O across a 3-second window on each 30s
	// tick so dozens of watched project roots do not spike I/O simultaneously.
	const staggerMs = staggerOffsetForRoot(projectRoot);
	let staggerTimeout: ReturnType<typeof setTimeout> | null = null;
	const triggerReconcile = () => {
		if (torn) return;
		if (staggerMs === 0) {
			void reconcile();
			return;
		}
		if (staggerTimeout) return;
		staggerTimeout = setTimeout(() => {
			staggerTimeout = null;
			if (torn) return;
			void reconcile();
		}, staggerMs);
		if (typeof staggerTimeout.unref === 'function') {
			staggerTimeout.unref();
		}
	};
	const reconciliationTimer = setInterval(triggerReconcile, RECONCILE_INTERVAL_MS);
	if (typeof reconciliationTimer.unref === 'function') {
		reconciliationTimer.unref();
	}

	return () => {
		torn = true;
		clearInterval(reconciliationTimer);
		if (staggerTimeout) {
			clearTimeout(staggerTimeout);
			staggerTimeout = null;
		}
		if (debounceTimer) {
			clearTimeout(debounceTimer);
			debounceTimer = null;
		}
		void watcher?.close();
		watcher = null;
	};
}
