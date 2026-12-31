/**
 * The sessions store as the app builds it: a real `Conf` file wrapped by the real
 * `deferStoreWrites()`. For tests of code that listens to it, where a fake with a working
 * `onDidChange` would hide that the real one never calls back.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import Conf from 'conf';
import type Store from 'electron-store';

import { deferStoreWrites } from '../../main/stores/deferred-writes';

export function makeDeferredSessionsStore(sessions: readonly unknown[]) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-deferred-sessions-'));
	const conf = new Conf<Record<string, unknown>>({
		cwd: dir,
		configName: 'maestro-sessions',
		defaults: { sessions: [...sessions] },
	});
	const writer = deferStoreWrites(
		conf as unknown as Store<Record<string, unknown>>,
		'sessions',
		undefined,
		{ nestedMemoKey: 'aiTabs' }
	);
	return {
		store: writer.store,
		dir,
		/**
		 * Await it. `flushSync()` lands the newest document but does not wait for an async write
		 * already in flight, which would still create and remove its temp file in `dir`.
		 * It goes first because it also cancels a timer that fake timers may never fire.
		 */
		cleanup: async () => {
			writer.flushSync();
			await writer.flushAsync();
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}
