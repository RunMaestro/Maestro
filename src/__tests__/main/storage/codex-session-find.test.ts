/**
 * Codex `findSessionFile` on real rollouts: a header past the read bound is
 * reported as unread, so a caller never takes it as proof the session is gone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));
vi.mock('../../../main/utils/app-user-data', () => ({ getAppUserDataDir: () => os.tmpdir() }));

import { CodexSessionStorage } from '../../../main/storage/codex-session-storage';

describe('CodexSessionStorage.findSessionFile unread headers', () => {
	let root: string;
	let dayDir: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-find-'));
		dayDir = path.join(root, 'sessions', '2026', '01', '02');
		await fs.mkdir(dayDir, { recursive: true });
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	const rollout = (id: string) => path.join(dayDir, `rollout-2026-01-02T00-00-00-${id}.jsonl`);

	it('counts a rollout whose header runs past the bound as unread (#2406)', async () => {
		// A legacy rollout whose filename ID is not the session ID, with a header longer than 64 KB.
		await fs.writeFile(
			rollout('00000000-0000-4000-8000-000000000001'),
			JSON.stringify({ type: 'session_meta', payload: { pad: 'x'.repeat(70 * 1024) } }) + '\n'
		);
		const unreadable = { dirs: 0, files: 0 };
		const found = await new CodexSessionStorage().findSessionFile(
			'11111111-1111-4111-8111-111111111111',
			root,
			undefined,
			unreadable
		);
		expect(found).toBeNull();
		expect(unreadable).toEqual({ dirs: 0, files: 1 });
	});

	it('does not count an empty rollout, which proves the session is not there (#2406)', async () => {
		await fs.writeFile(rollout('00000000-0000-4000-8000-000000000002'), '');
		const unreadable = { dirs: 0, files: 0 };
		const found = await new CodexSessionStorage().findSessionFile(
			'22222222-2222-4222-8222-222222222222',
			root,
			undefined,
			unreadable
		);
		expect(found).toBeNull();
		expect(unreadable).toEqual({ dirs: 0, files: 0 });
	});
});
