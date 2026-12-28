import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const flush = vi.fn();
const store = { path: '' };
vi.mock('../../../main/stores/instances', () => ({
	flushPendingSessionWrites: () => flush(),
}));
vi.mock('../../../main/stores/getters', () => ({ getSessionsStore: () => store }));

import { readSavedSessions } from '../../../main/stores/saved-sessions';

describe('readSavedSessions', () => {
	beforeEach(() => {
		store.path = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'saved-')), 'sessions.json');
		fs.writeFileSync(store.path, JSON.stringify({ sessions: [{ id: 'old' }] }));
		flush.mockReset();
	});
	afterEach(() => {
		vi.useRealTimers();
		fs.rmSync(path.dirname(store.path), { recursive: true, force: true });
	});

	it('reads the file after what is pending is written', async () => {
		flush.mockImplementation(async () => {
			fs.writeFileSync(store.path, JSON.stringify({ sessions: [{ id: 'new' }] }));
		});
		expect(await readSavedSessions(1000)).toEqual([{ id: 'new' }]);
	});

	it('proves nothing when the write failed, or has not ended in time', async () => {
		flush.mockRejectedValueOnce(new Error('ENOSPC'));
		await expect(readSavedSessions(1000)).rejects.toThrow('ENOSPC');

		vi.useFakeTimers();
		flush.mockReturnValueOnce(new Promise(() => {}));
		const read = expect(readSavedSessions(10_000)).rejects.toThrow('did not answer in 10 seconds');
		await vi.advanceTimersByTimeAsync(10_000);
		await read;
	});
});
