/**
 * Codex `findSessionFile` on real rollouts: a header past the read bound is
 * reported as unread, so a caller never takes it as proof the session is gone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));
vi.mock('../../../main/utils/app-user-data', () => ({ getAppUserDataDir: () => os.tmpdir() }));

import { CodexSessionStorage } from '../../../main/storage/codex-session-storage';
import { supportsZstdTranscripts } from '../../../main/utils/jsonl-stream';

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

	/** Runs a lookup for a session no rollout names and returns the unread count. */
	async function unreadFiles(): Promise<number> {
		const unreadable = { dirs: 0, files: 0 };
		const found = await new CodexSessionStorage().findSessionFile(
			'33333333-3333-4333-8333-333333333333',
			root,
			undefined,
			unreadable
		);
		expect(found).toBeNull();
		return unreadable.files;
	}

	it('counts a short header that is not JSON as unread, but not a JSON header naming no session (#2406)', async () => {
		await fs.writeFile(
			rollout('00000000-0000-4000-8000-000000000003'),
			'{"type":"session_meta",\n'
		);
		expect(await unreadFiles()).toBe(1);
		await fs.writeFile(
			rollout('00000000-0000-4000-8000-000000000003'),
			JSON.stringify({ type: 'session_meta', payload: {} }) + '\n'
		);
		expect(await unreadFiles()).toBe(0);
	});

	it.skipIf(!supportsZstdTranscripts())(
		'does not count an empty compressed rollout, but counts a compressed header past the bound (#2406)',
		async () => {
			const packed = `${rollout('00000000-0000-4000-8000-000000000004')}.zst`;
			await fs.writeFile(packed, zlib.zstdCompressSync(Buffer.alloc(0)));
			expect(await unreadFiles()).toBe(0);
			await fs.writeFile(
				packed,
				zlib.zstdCompressSync(
					Buffer.from(
						JSON.stringify({ type: 'session_meta', payload: { pad: 'x'.repeat(70 * 1024) } }) + '\n'
					)
				)
			);
			expect(await unreadFiles()).toBe(1);
		}
	);
});
