/**
 * Terminal Scrollback Store - one file per terminal tab holding the serialized
 * xterm buffer, so a terminal's history survives an app restart.
 *
 *   <userData>/terminal-scrollback/<agentId>-terminal-<tabId>.ansi
 *
 * The renderer serializes (it owns the xterm instance) and decides WHEN to
 * write (debounced on output); this module only validates, caps, and writes
 * atomically. Files are never deleted on tab close - a closed tab can be
 * reopened - so `prune()` runs once after startup restore and drops every file
 * whose tab no longer exists.
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import { atomicWriteFile, createKeyedWriteQueue } from './utils/atomic-json-store';
import {
	TERMINAL_SCROLLBACK_MAX_BYTES,
	isValidTerminalScrollbackKey,
} from '../shared/terminalScrollback';

const FILE_EXTENSION = '.ansi';

/** `<key>.ansi` or its in-flight temp `<key>.ansi.<pid>.<seq>.tmp`. */
const SCROLLBACK_FILE_PATTERN = /^(.+)\.ansi(?:\.\d+\.\d+\.tmp)?$/;

/** The tab key a file in the scrollback directory belongs to, or null for a stray file. */
function scrollbackKeyOfFile(name: string): string | null {
	return SCROLLBACK_FILE_PATTERN.exec(name)?.[1] ?? null;
}

const writeQueue = createKeyedWriteQueue();

function scrollbackDir(): string {
	return path.join(app.getPath('userData'), 'terminal-scrollback');
}

function scrollbackPath(key: string): string {
	return path.join(scrollbackDir(), `${key}${FILE_EXTENSION}`);
}

function isMissing(err: unknown): boolean {
	return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/**
 * Write (or, for an empty snapshot, remove) a terminal's scrollback. Returns
 * false when the key or payload is refused.
 */
export async function saveTerminalScrollback(key: string, data: string): Promise<boolean> {
	if (!isValidTerminalScrollbackKey(key) || typeof data !== 'string') return false;
	if (Buffer.byteLength(data, 'utf-8') > TERMINAL_SCROLLBACK_MAX_BYTES) return false;
	return writeQueue.enqueue(key, async () => {
		if (data.length === 0) {
			await fsp.rm(scrollbackPath(key), { force: true });
			return true;
		}
		// Owner-only: scrollback can hold tokens and passwords echoed to the shell.
		await fsp.mkdir(scrollbackDir(), { recursive: true, mode: 0o700 });
		await atomicWriteFile(scrollbackPath(key), data, { mode: 0o600 });
		return true;
	});
}

/** Read a terminal's saved scrollback, or null when there is none. */
export async function loadTerminalScrollback(key: string): Promise<string | null> {
	if (!isValidTerminalScrollbackKey(key)) return null;
	return writeQueue.enqueue(key, async () => {
		try {
			return await fsp.readFile(scrollbackPath(key), 'utf-8');
		} catch (err) {
			if (isMissing(err)) return null;
			throw err;
		}
	});
}

/**
 * Delete every snapshot whose key is not in `keepKeys` (tabs that were closed
 * or belonged to a deleted agent), plus any temp file a crash left behind.
 * Returns how many files were removed.
 */
export async function pruneTerminalScrollback(keepKeys: readonly string[]): Promise<number> {
	const keep = new Set(keepKeys.filter(isValidTerminalScrollbackKey));
	let names: string[];
	try {
		names = await fsp.readdir(scrollbackDir());
	} catch (err) {
		if (isMissing(err)) return 0;
		throw err;
	}
	let removed = 0;
	for (const name of names) {
		// `<key>.ansi.<pid>.<seq>.tmp` is atomicWriteFile's temp file; one for a
		// kept key may be a write in flight, so it is left alone with the snapshot.
		const key = scrollbackKeyOfFile(name);
		if (key !== null && keep.has(key)) continue;
		await writeQueue.enqueue(key ?? name, () =>
			fsp.rm(path.join(scrollbackDir(), name), { force: true })
		);
		removed++;
	}
	return removed;
}
