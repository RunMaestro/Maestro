/**
 * The agents as `maestro-sessions.json` holds them on disk, for a main-process caller that must not
 * go on until a change is saved.
 *
 * `getSessionsStore().get('sessions')` answers from memory (`deferred-writes.ts` writes it later),
 * so a record found there proves nothing about a restart. A Federation move gives up the other
 * copy of an agent on that proof, in both directions.
 */

import * as fs from 'fs/promises';
import { getSessionsStore } from './getters';
import { flushPendingSessionWrites } from './instances';
import type { StoredSession } from './types';

/**
 * Write what is pending, then read the file back. Rejects when the write fails, when the file
 * cannot be read, or when the disk has not answered within `timeoutMs`.
 */
export function readSavedSessions(timeoutMs: number): Promise<StoredSession[]> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`the disk did not answer in ${timeoutMs / 1000} seconds`)),
			timeoutMs
		);
		const read = async () => {
			await flushPendingSessionWrites();
			const saved: unknown = JSON.parse(await fs.readFile(getSessionsStore().path, 'utf-8'));
			const sessions = (saved as { sessions?: unknown } | null)?.sessions;
			return Array.isArray(sessions) ? (sessions as StoredSession[]) : [];
		};
		// After the timeout the late outcome is dropped: this promise has settled already.
		read()
			.then(resolve, reject)
			.finally(() => clearTimeout(timer));
	});
}
