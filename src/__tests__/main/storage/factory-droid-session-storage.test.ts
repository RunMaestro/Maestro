import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
	app: { getPath: () => '/tmp' },
}));

vi.mock('../../../main/utils/app-user-data', () => ({ getAppUserDataDir: () => '/tmp' }));

vi.mock('../../../main/utils/remote-fs', () => ({
	listDirWithStatsRemote: vi.fn(),
	readFileRemote: vi.fn(),
	readDirRemote: vi.fn(),
	statRemote: vi.fn(),
	existsRemote: vi.fn(),
}));

vi.mock('fs/promises', async () => (await import('../../helpers/mockFs')).createMockFsPromises());

import fs from 'fs/promises';
import { FactoryDroidSessionStorage } from '../../../main/storage/factory-droid-session-storage';
import { listDirWithStatsRemote, readFileRemote } from '../../../main/utils/remote-fs';
import { setSessionInfoCacheForTest } from '../../../main/storage/session-info-cache';
import { LOCAL_SESSION_PARSE_CONCURRENCY } from '../../../main/utils/concurrency';
import type { SshRemoteConfig } from '../../../shared/types';

const sshConfig: SshRemoteConfig = {
	id: 'ssh-factory',
	name: 'dev',
	host: 'dev.example.com',
	port: 22,
	username: 'alice',
	enabled: true,
};

function makeJsonlLine(text: string): string {
	return JSON.stringify({
		type: 'message',
		id: 'msg-1',
		timestamp: '2026-04-01T00:00:00Z',
		message: {
			role: 'user',
			content: [{ type: 'text', text }],
		},
	});
}

describe('FactoryDroidSessionStorage', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		setSessionInfoCacheForTest('factory-droid', null);
	});

	it('skips non-file entries named *.jsonl in remote bulk enumeration', async () => {
		vi.mocked(listDirWithStatsRemote).mockResolvedValue({
			success: true,
			data: [
				{ name: 'real-session.jsonl', size: 120, mtime: 1_776_000_000_000, isFile: true },
				{ name: 'phantom-dir.jsonl', size: 4096, mtime: 1_776_000_001_000, isFile: false },
			],
		});
		vi.mocked(readFileRemote).mockResolvedValue({
			success: true,
			data: makeJsonlLine('hello from factory'),
		});

		const storage = new FactoryDroidSessionStorage();
		const sessions = await storage.listSessions('/remote/project', sshConfig);

		expect(sessions.map((s) => s.sessionId)).toEqual(['real-session']);
		expect(readFileRemote).toHaveBeenCalledTimes(1);
		expect(vi.mocked(readFileRemote).mock.calls[0][0]).toContain('real-session.jsonl');
	});

	it('caps local cold-scan parse concurrency to LOCAL_SESSION_PARSE_CONCURRENCY', async () => {
		const count = 12;
		const dirents = Array.from({ length: count }, (_, i) => ({
			name: `sess-${i}.jsonl`,
			isDirectory: () => false,
			isFile: () => true,
			isSymbolicLink: () => false,
		}));
		vi.mocked(fs.readdir).mockResolvedValue(dirents as never);
		vi.mocked(fs.stat).mockImplementation(async (p) => {
			if (String(p).endsWith('.settings.json')) {
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			}
			return { size: 100, mtimeMs: 1_776_000_000_000, isDirectory: () => false } as never;
		});

		let activeReads = 0;
		let peakReads = 0;
		vi.mocked(fs.readFile).mockImplementation(async (p) => {
			if (String(p).endsWith('.jsonl')) {
				activeReads += 1;
				peakReads = Math.max(peakReads, activeReads);
				await new Promise((r) => setTimeout(r, 15));
				activeReads -= 1;
				return makeJsonlLine('hello');
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		const storage = new FactoryDroidSessionStorage();
		const sessions = await storage.listSessions('/local/project');

		expect(sessions).toHaveLength(count);
		expect(peakReads).toBeLessThanOrEqual(LOCAL_SESSION_PARSE_CONCURRENCY);
		expect(peakReads).toBeGreaterThan(0);
	});
});
