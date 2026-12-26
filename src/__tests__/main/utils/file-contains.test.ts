import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileContainsAny } from '../../../main/utils/file-contains';

const CHUNK = 1024 * 1024;

describe('fileContainsAny', () => {
	let dir: string;
	let file: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-contains-'));
		file = path.join(dir, 'a.jsonl');
	});
	afterEach(() => fs.rm(dir, { recursive: true, force: true }));

	it.each([
		['at the start', 0],
		['across two chunks', CHUNK - 3],
		['at the end of the last chunk', 2 * CHUNK],
	])('finds a text %s', async (_where, offset) => {
		await fs.writeFile(file, `${'x'.repeat(offset)}needle`);
		expect(await fileContainsAny(file, ['absent', 'needle'])).toBe(true);
		expect(await fileContainsAny(file, ['absent'])).toBe(false);
	});

	it('finds nothing in an empty file, and rejects for a missing one', async () => {
		await fs.writeFile(file, '');
		expect(await fileContainsAny(file, ['needle'])).toBe(false);
		await expect(fileContainsAny(path.join(dir, 'gone'), ['x'])).rejects.toMatchObject({
			code: 'ENOENT',
		});
	});
});
