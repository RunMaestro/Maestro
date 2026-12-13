/**
 * Source B4 Ingestor: Supervised Targeted Workspace & Ledger WAL Watcher.
 *
 * Enforces EdgeLord Hard Floor #5 (board.md Post #11 & Post #18):
 * - 100% Electron-free (`chokidar` + Node `fs`).
 * - Capped strictly at `MAX_WATCHED_WORKSPACES = 4` active local workspaces.
 * - Watches ONLY targeted paths (depth <= 2, `followSymlinks: false`):
 *   - `<root>/.crew/flashmob`
 *   - `<root>/.local/wave-telemetry.sqlite` & `-wal`
 *   - Root persona sidecars (`.crew.json`, `.rainmaker.json`, `.propellerhead.json`,
 *     `.neckbeard.json`, `.hipster.json`, `.edgelord.json`, `.rainmaker-inbox.jsonl`)
 * - Plus lightweight non-recursive watch/stat on `$CREW_CONFIG_DIR/ledger.db` and
 *   `ledger.db-wal` with `500ms` debounce.
 * - `>= 250ms` (`WATCHER_DEBOUNCE_MS`) coalesced per-workspace debounce.
 * - `pause()` / `resume()` support when UI is hidden or window blurred.
 * - Synchronous `stopAll()` closing every watcher handle and timer cleanly (0 leaks).
 */

import * as chokidar from 'chokidar';
import * as fs from 'fs';
import * as path from 'path';
import {
	MAX_WATCHED_WORKSPACES,
	WATCHER_DEBOUNCE_MS,
	WATCHER_MAX_DEPTH,
} from '../../../shared/crew/constants';
import { ignoreUnderRoot, SHALLOW_WATCH_OPTIONS } from '../../utils/watcher-ignore';
import { resolveCrewConfigDir } from './crew-ledger-reader';
import { hashWorkspacePath } from './maestro-session-tap';
import { ROOT_PERSONA_SIDECAR_FILES } from './sidecar-reader';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const LEDGER_WAL_DEBOUNCE_MS = 500;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WatchedWorkspaceTarget {
	workspaceId: string;
	workspaceRoot: string;
	extraSidecarFiles?: readonly string[];
}

export interface CrewWatcherChangeEvent {
	kind: 'workspace' | 'ledger';
	workspaceId?: string;
	workspaceHash?: string;
	changedPaths: string[];
	timestampMs: number;
}

export interface CrewWorkspaceWatcherOptions {
	/** Debounce interval in ms for workspace events (enforced >= 250ms). */
	debounceMs?: number;
	/** Debounce interval in ms for `~/.config/crew/ledger.db-wal` (enforced >= 500ms). */
	ledgerDebounceMs?: number;
	/** Override `$CREW_CONFIG_DIR` for ledger WAL watching (or `null` to disable). */
	configDirOverride?: string | null;
	/** Watch `$CREW_CONFIG_DIR/ledger.db` & `-wal` mtime changes (default true). */
	watchLedgerWal?: boolean;
	/** Callback fired on coalesced change notifications. */
	onChange: (event: CrewWatcherChangeEvent) => void;
}

interface WorkspaceWatchSlot {
	workspaceId: string;
	workspaceRoot: string;
	workspaceHash: string;
	watchPathsKey: string;
	watcher: chokidar.FSWatcher;
	pendingPaths: Set<string>;
	debounceTimer: ReturnType<typeof setTimeout> | null;
}

// ---------------------------------------------------------------------------
// CrewWorkspaceWatcher
// ---------------------------------------------------------------------------

export class CrewWorkspaceWatcher {
	private readonly debounceMs: number;
	private readonly ledgerDebounceMs: number;
	private readonly configDir: string | null;
	private readonly watchLedgerWal: boolean;
	private readonly onChange: (event: CrewWatcherChangeEvent) => void;

	private readonly slots = new Map<string, WorkspaceWatchSlot>();
	private ledgerWatcher: chokidar.FSWatcher | null = null;
	private ledgerDebounceTimer: ReturnType<typeof setTimeout> | null = null;
	private ledgerPendingPaths = new Set<string>();

	private paused = false;
	private stopped = false;
	private queuedWhilePaused = new Map<string, CrewWatcherChangeEvent>();
	private omittedWorkspaceCount = 0;

	constructor(options: CrewWorkspaceWatcherOptions) {
		this.debounceMs = Math.max(WATCHER_DEBOUNCE_MS, options.debounceMs ?? WATCHER_DEBOUNCE_MS);
		this.ledgerDebounceMs = Math.max(
			LEDGER_WAL_DEBOUNCE_MS,
			options.ledgerDebounceMs ?? LEDGER_WAL_DEBOUNCE_MS
		);
		this.watchLedgerWal = options.watchLedgerWal ?? true;
		this.configDir =
			this.watchLedgerWal && options.configDirOverride !== null
				? resolveCrewConfigDir(options.configDirOverride)
				: null;
		this.onChange = options.onChange;
	}

	isPaused(): boolean {
		return this.paused;
	}

	getWatchedWorkspaceIds(): string[] {
		return Array.from(this.slots.keys());
	}

	getOmittedWorkspaceCount(): number {
		return this.omittedWorkspaceCount;
	}

	/** Total currently open `chokidar` FSWatcher handles (must be 0 after `stopAll()`). */
	getActiveHandleCount(): number {
		return this.slots.size + (this.ledgerWatcher ? 1 : 0);
	}

	/**
	 * Reconcile the watched workspace set to at most `MAX_WATCHED_WORKSPACES` (4) active local roots.
	 * Workspaces removed from the active list have their watchers and timers closed immediately.
	 */
	setWorkspaces(targets: readonly WatchedWorkspaceTarget[]): {
		watchedIds: string[];
		omittedCount: number;
	} {
		this.stopped = false;
		// Filter to valid existing local non-symlink directories, deduplicated by resolved root
		const seenRoots = new Set<string>();
		const eligible: WatchedWorkspaceTarget[] = [];
		for (const target of targets) {
			if (!target.workspaceId || !target.workspaceRoot) continue;
			const resolved = path.resolve(target.workspaceRoot);
			if (seenRoots.has(resolved)) continue;
			try {
				const st = fs.lstatSync(resolved);
				if (!st.isDirectory() || st.isSymbolicLink()) continue;
			} catch {
				continue;
			}
			seenRoots.add(resolved);
			eligible.push({ ...target, workspaceRoot: resolved });
		}

		const capped = eligible.slice(0, MAX_WATCHED_WORKSPACES);
		this.omittedWorkspaceCount = Math.max(0, eligible.length - capped.length);
		const nextIds = new Set(capped.map((t) => t.workspaceId));

		// Close any removed, root-changed, or sidecar-path-changed slots
		for (const [id, slot] of Array.from(this.slots.entries())) {
			const nextTarget = capped.find((t) => t.workspaceId === id);
			const nextWatchPathsKey = nextTarget
				? this.buildTargetedWatchPaths(nextTarget).join('\0')
				: '';
			if (
				!nextIds.has(id) ||
				(nextTarget &&
					(nextTarget.workspaceRoot !== slot.workspaceRoot ||
						nextWatchPathsKey !== slot.watchPathsKey))
			) {
				this.closeSlot(id);
			}
		}

		// Attach watchers for newly added slots
		for (const target of capped) {
			if (!this.slots.has(target.workspaceId)) {
				this.attachWorkspaceSlot(target);
			}
		}

		// Ensure ledger WAL watcher is running if configured
		if (this.watchLedgerWal && this.configDir && !this.ledgerWatcher) {
			this.attachLedgerWatcher(this.configDir);
		}

		return {
			watchedIds: this.getWatchedWorkspaceIds(),
			omittedCount: this.omittedWorkspaceCount,
		};
	}

	/**
	 * Pause live change emission (e.g. when Crew HQ modal is hidden or window blurred).
	 * Changes are coalesced while paused and delivered once on `resume()`.
	 */
	pause(): void {
		this.paused = true;
	}

	/**
	 * Resume live change emission and flush any coalesced events accumulated while paused.
	 */
	resume(): void {
		if (!this.paused) return;
		this.paused = false;
		if (this.queuedWhilePaused.size === 0) return;
		const buffered = Array.from(this.queuedWhilePaused.values());
		this.queuedWhilePaused.clear();
		for (const event of buffered) {
			this.onChange(event);
		}
	}

	/**
	 * Close EVERY watcher handle, clear EVERY debounce timer, and release state.
	 * Releases tracked handle slots synchronously so `getActiveHandleCount() === 0`
	 * immediately, and awaits every underlying `chokidar` watcher `close()`.
	 */
	async stopAll(): Promise<void> {
		this.stopped = true;
		this.paused = false;
		const closePromises: Array<Promise<void>> = [];
		for (const id of Array.from(this.slots.keys())) {
			closePromises.push(this.closeSlot(id));
		}
		if (this.ledgerDebounceTimer !== null) {
			clearTimeout(this.ledgerDebounceTimer);
			this.ledgerDebounceTimer = null;
		}
		this.ledgerPendingPaths.clear();
		if (this.ledgerWatcher) {
			const watcher = this.ledgerWatcher;
			this.ledgerWatcher = null;
			try {
				closePromises.push(Promise.resolve(watcher.close()));
			} catch {
				// Best-effort cleanup
			}
		}
		this.queuedWhilePaused.clear();
		this.omittedWorkspaceCount = 0;
		if (closePromises.length > 0) {
			await Promise.allSettled(closePromises);
		}
	}

	private buildTargetedWatchPaths(target: WatchedWorkspaceTarget): string[] {
		const root = target.workspaceRoot;
		const watchPaths: string[] = [
			path.join(root, '.crew', 'flashmob'),
			path.join(root, '.local', 'wave-telemetry.sqlite'),
			path.join(root, '.local', 'wave-telemetry.sqlite-wal'),
		];
		for (const sidecar of ROOT_PERSONA_SIDECAR_FILES) {
			watchPaths.push(path.join(root, sidecar));
		}
		if (target.extraSidecarFiles) {
			for (const file of target.extraSidecarFiles) {
				// Strictly root-level basename only
				if (file && !file.includes('/') && !file.includes('\\') && !file.includes('..')) {
					watchPaths.push(path.join(root, file));
				}
			}
		}
		return watchPaths;
	}

	private attachWorkspaceSlot(target: WatchedWorkspaceTarget): void {
		const watchPaths = this.buildTargetedWatchPaths(target);
		const watchPathsKey = watchPaths.join('\0');
		const watcher = chokidar.watch(watchPaths, {
			...SHALLOW_WATCH_OPTIONS,
			ignoreInitial: true,
			depth: WATCHER_MAX_DEPTH,
			followSymlinks: false,
			persistent: false,
			awaitWriteFinish: false,
			ignorePermissionErrors: true,
			ignored: ignoreUnderRoot(target.workspaceRoot, {
				skipDotfiles: false,
				skipDirNames: ['node_modules', '.git', 'dist', 'build', 'target'],
				skipCacheTaggedDirs: true,
			}),
		});

		const slot: WorkspaceWatchSlot = {
			workspaceId: target.workspaceId,
			workspaceRoot: target.workspaceRoot,
			workspaceHash: hashWorkspacePath(target.workspaceRoot),
			watchPathsKey,
			watcher,
			pendingPaths: new Set(),
			debounceTimer: null,
		};

		const onFsEvent = (changedPath: string): void => {
			if (this.stopped || this.slots.get(target.workspaceId) !== slot) return;
			slot.pendingPaths.add(path.basename(changedPath));
			if (slot.debounceTimer !== null) {
				clearTimeout(slot.debounceTimer);
			}
			slot.debounceTimer = setTimeout(() => {
				slot.debounceTimer = null;
				if (this.stopped || this.slots.get(target.workspaceId) !== slot) return;
				const changed = Array.from(slot.pendingPaths);
				slot.pendingPaths.clear();
				if (changed.length === 0) return;
				this.emitOrQueue({
					kind: 'workspace',
					workspaceId: slot.workspaceId,
					workspaceHash: slot.workspaceHash,
					changedPaths: changed,
					timestampMs: Date.now(),
				});
			}, this.debounceMs);
			if (typeof slot.debounceTimer.unref === 'function') {
				slot.debounceTimer.unref();
			}
		};

		watcher.on('add', onFsEvent);
		watcher.on('change', onFsEvent);
		watcher.on('unlink', onFsEvent);
		watcher.on('error', () => {
			// Swallow transient ENOENT / EACCES watcher errors cleanly
		});

		this.slots.set(target.workspaceId, slot);
	}

	private attachLedgerWatcher(configDir: string): void {
		try {
			const st = fs.lstatSync(configDir);
			if (!st.isDirectory() || st.isSymbolicLink()) return;
		} catch {
			return;
		}

		const targets = [path.join(configDir, 'ledger.db'), path.join(configDir, 'ledger.db-wal')];
		const watcher = chokidar.watch(targets, {
			...SHALLOW_WATCH_OPTIONS,
			ignoreInitial: true,
			depth: 0,
			followSymlinks: false,
			persistent: false,
			ignorePermissionErrors: true,
			ignored: ignoreUnderRoot(configDir, {
				skipDotfiles: false,
				skipDirNames: ['node_modules', '.git'],
			}),
		});

		const onLedgerEvent = (changedPath: string): void => {
			if (this.stopped || this.ledgerWatcher !== watcher) return;
			this.ledgerPendingPaths.add(path.basename(changedPath));
			if (this.ledgerDebounceTimer !== null) {
				clearTimeout(this.ledgerDebounceTimer);
			}
			this.ledgerDebounceTimer = setTimeout(() => {
				this.ledgerDebounceTimer = null;
				if (this.stopped || this.ledgerWatcher !== watcher) return;
				const changed = Array.from(this.ledgerPendingPaths);
				this.ledgerPendingPaths.clear();
				if (changed.length === 0) return;
				this.emitOrQueue({
					kind: 'ledger',
					changedPaths: changed,
					timestampMs: Date.now(),
				});
			}, this.ledgerDebounceMs);
			if (typeof this.ledgerDebounceTimer.unref === 'function') {
				this.ledgerDebounceTimer.unref();
			}
		};

		watcher.on('add', onLedgerEvent);
		watcher.on('change', onLedgerEvent);
		watcher.on('unlink', onLedgerEvent);
		watcher.on('error', () => {
			// Swallow transient errors cleanly
		});

		this.ledgerWatcher = watcher;
	}

	private emitOrQueue(event: CrewWatcherChangeEvent): void {
		if (this.stopped) return;
		if (this.paused) {
			const key = event.kind === 'ledger' ? 'ledger' : `ws:${event.workspaceId ?? 'unknown'}`;
			const existing = this.queuedWhilePaused.get(key);
			if (existing) {
				const merged = Array.from(new Set([...existing.changedPaths, ...event.changedPaths]));
				this.queuedWhilePaused.set(key, {
					...event,
					changedPaths: merged,
				});
			} else {
				this.queuedWhilePaused.set(key, event);
			}
			return;
		}
		this.onChange(event);
	}

	private closeSlot(workspaceId: string): Promise<void> {
		const slot = this.slots.get(workspaceId);
		if (!slot) return Promise.resolve();
		this.slots.delete(workspaceId);
		this.queuedWhilePaused.delete(`ws:${workspaceId}`);
		if (slot.debounceTimer !== null) {
			clearTimeout(slot.debounceTimer);
			slot.debounceTimer = null;
		}
		slot.pendingPaths.clear();
		try {
			return Promise.resolve(slot.watcher.close()).catch(() => {
				// Best-effort cleanup
			});
		} catch {
			// Best-effort cleanup
			return Promise.resolve();
		}
	}
}
