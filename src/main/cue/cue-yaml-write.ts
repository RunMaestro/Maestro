/**
 * Write-side helpers for Maestro Cue configuration files (sibling to the
 * read-side `cue-yaml-loader`). These are shared by every surface that rewrites
 * `cue.yaml` - the engine's self-destruct path (`cue-self-destruct.ts`) and the
 * CLI scheduler (`cli/commands/cue-schedule.ts`) - so the comment-preservation
 * and atomic-write logic lives in exactly one place.
 *
 * It also owns the coordination every read-modify-write of `cue.yaml` shares,
 * so two writers can never silently discard each other's change:
 *
 * - {@link guardedCueYamlWriteSync}: every synchronous writer re-reads the file
 *   and refuses with {@link CueYamlConflictError} when the text is no longer what
 *   it read. The check and the write run under a cross-process lock file, so a
 *   `maestro-cli` process (desktop app open) cannot slip between them either.
 *   The check detects changes completed before it runs. An unchecked
 *   `cue:writeYaml` save (no `baseContent`) skips the check but takes the same
 *   lock, so it cannot land between a check and its rename. Only an edit made
 *   outside Maestro skips the lock and can still do that.
 * - {@link updateCueYaml}: an async read-modify-write runs under one per-root
 *   lock ({@link withCueYamlLock}) and is re-run on fresh text when the check
 *   refuses, so a synchronous writer that lands between its read and its write
 *   is merged rather than overwritten.
 *
 * No Electron imports: the CLI bundles this module.
 */

import * as fs from 'fs';
import * as path from 'path';
import { FileLockTimeoutError, withFileLockSync } from '../../shared/crossProcessLock';
import { createKeyedWriteQueue } from '../../shared/keyedWriteQueue';
import { readCueConfigFile } from './config/cue-config-repository';

/**
 * Extract the leading comment block from a raw YAML file - every line at the
 * top of the file that is either blank or starts with `#`. Returns the block
 * including its trailing newline, or an empty string if none.
 *
 * Most `cue.yaml` files carry a `# Pipeline: …` header that lives only in YAML
 * comments; preserving it keeps pipeline metadata intact across a rewrite.
 */
export function extractLeadingCommentBlock(raw: string): string {
	const lines = raw.split('\n');
	const headerLines: string[] = [];
	for (const line of lines) {
		const trimmed = line.trimStart();
		if (trimmed.length === 0 || trimmed.startsWith('#')) {
			headerLines.push(line);
			continue;
		}
		break;
	}
	if (headerLines.length === 0) return '';
	return headerLines.join('\n') + '\n';
}

/**
 * Write `content` to `filePath` atomically (synchronous): write to a sibling
 * `.tmp` file, then rename over the target. A crash mid-write leaves the
 * original file intact rather than a truncated, unparseable `cue.yaml`. On
 * failure the temp file is cleaned up on a best-effort basis and the error is
 * rethrown so the caller can surface it.
 */
export function writeCueYamlAtomicSync(filePath: string, content: string): void {
	const tmpPath = filePath + '.tmp';
	try {
		fs.writeFileSync(tmpPath, content, 'utf-8');
		fs.renameSync(tmpPath, filePath);
	} catch (err) {
		try {
			fs.unlinkSync(tmpPath);
		} catch {
			// ignore - original file is still intact
		}
		throw err;
	}
}

/**
 * A `cue.yaml` changed between a writer's read and its write. The write was
 * not made: re-read the file and apply the change again (see
 * {@link updateCueYaml}), or tell the user their copy is out of date.
 */
export class CueYamlConflictError extends Error {
	readonly code = 'CUE_YAML_CONFLICT';
	constructor(readonly projectRoot: string) {
		super(`cue.yaml in ${projectRoot} changed on disk after it was read; reload it and try again`);
		this.name = 'CueYamlConflictError';
	}
}

/**
 * The text of the Cue config Cue reads for `projectRoot` (canonical
 * `.maestro/cue.yaml` first, then legacy `maestro-cue.yaml`), or `null` when
 * neither exists. The same file and text `readCueConfigFile` returns.
 */
export function readCurrentCueYaml(projectRoot: string): string | null {
	try {
		return readCueConfigFile(projectRoot)?.raw ?? null;
	} catch (err) {
		// Deleted between resolving the path and reading it: there is no file.
		if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
		throw err;
	}
}

/**
 * Refuse a write whose read is stale: throws {@link CueYamlConflictError} when
 * the project's Cue config no longer holds `expectedRaw` (`null`: no config
 * file existed). Call it immediately before the write, with no `await` between
 * the two, so nothing in this process can change the file in between.
 */
export function assertCueYamlUnchanged(projectRoot: string, expectedRaw: string | null): void {
	if (readCurrentCueYaml(projectRoot) !== expectedRaw) {
		throw new CueYamlConflictError(projectRoot);
	}
}

/**
 * A writer could not take the cross-process lock within its wait budget. The
 * write was not made; the caller reports it like any failed save.
 */
export class CueYamlLockBusyError extends Error {
	readonly code = 'CUE_YAML_LOCKED';
	constructor(readonly projectRoot: string) {
		super(`cue.yaml in ${projectRoot} is locked by another writer; try again`);
		this.name = 'CueYamlLockBusyError';
	}
}

/** Path of the cross-process lock file guarding a project's `cue.yaml`. */
export function cueYamlLockPath(projectRoot: string): string {
	return path.join(projectRoot, '.maestro', 'cue.yaml.lock');
}

/**
 * Run one synchronous `cue.yaml` write under the cross-process file lock
 * (`.maestro/cue.yaml.lock`, taken with {@link withFileLockSync}) with no
 * conflict check. For a save that has no base text to compare (the pipeline
 * editor); every checked writer goes through {@link guardedCueYamlWriteSync}.
 * Throws {@link CueYamlLockBusyError} when the lock cannot be taken in time.
 */
export function lockedCueYamlWriteSync(projectRoot: string, write: () => void): void {
	const lockPath = cueYamlLockPath(projectRoot);
	try {
		withFileLockSync(lockPath, write);
	} catch (err) {
		if (err instanceof FileLockTimeoutError && err.lockPath === lockPath) {
			throw new CueYamlLockBusyError(projectRoot);
		}
		throw err;
	}
}

/**
 * Run one synchronous `cue.yaml` write under the cross-process file lock
 * (`.maestro/cue.yaml.lock`, taken with {@link withFileLockSync}): refuse with
 * {@link CueYamlConflictError} when the file no longer holds `expectedRaw`,
 * otherwise call `write`. Every writer that rewrites `cue.yaml` must use this
 * rather than pairing {@link assertCueYamlUnchanged} with a write, because a
 * `maestro-cli` process can change the file between those two calls.
 *
 * The lock is always taken, so the `.maestro` folder is created first when it
 * does not exist yet: two first saves (both `expectedRaw === null`) then run
 * one after the other, and the second is refused. A lock held by a dead
 * process, or for longer than the stale window, is reclaimed by owner id, and
 * release only removes the lock this call created. Throws
 * {@link CueYamlLockBusyError} when the lock cannot be taken in time.
 */
export function guardedCueYamlWriteSync(
	projectRoot: string,
	expectedRaw: string | null,
	write: () => void
): void {
	lockedCueYamlWriteSync(projectRoot, () => {
		assertCueYamlUnchanged(projectRoot, expectedRaw);
		write();
	});
}

const cueYamlWriteQueue = createKeyedWriteQueue();

/**
 * Run `work` after every earlier `cue.yaml` write for the same project root
 * has settled. Not re-entrant: never call it (or {@link updateCueYaml}) from
 * inside `work` for the same root, or the inner call waits on the outer one.
 */
export function withCueYamlLock<T>(projectRoot: string, work: () => T | Promise<T>): Promise<T> {
	return cueYamlWriteQueue.enqueue(path.resolve(projectRoot), async () => work());
}

/** How many times {@link updateCueYaml} runs an attempt before it gives up on a conflict. */
export const CUE_YAML_UPDATE_MAX_ATTEMPTS = 3;

/**
 * Run one read-modify-write of a project's `cue.yaml` under
 * {@link withCueYamlLock}. `attempt` reads the file, changes it, and writes
 * through {@link guardedCueYamlWriteSync}; when that refuses,
 * `attempt` runs again on the fresh text, up to
 * {@link CUE_YAML_UPDATE_MAX_ATTEMPTS} times, and the last conflict is thrown.
 */
export function updateCueYaml<T>(projectRoot: string, attempt: () => T | Promise<T>): Promise<T> {
	return withCueYamlLock(projectRoot, async () => {
		for (let tries = 1; ; tries++) {
			try {
				return await attempt();
			} catch (err) {
				if (!(err instanceof CueYamlConflictError) || tries >= CUE_YAML_UPDATE_MAX_ATTEMPTS) {
					throw err;
				}
			}
		}
	});
}
