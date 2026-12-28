import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createStorageFs } from '../../../main/storage/storage-fs';

describe('createStorageFs (local)', () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-storage-fs-'));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it('resolves symlinked directories as isDirectory=true while preserving isSymlink=true', async () => {
		const targetDir = path.join(tmpDir, 'target-2026');
		const parentDir = path.join(tmpDir, 'sessions');
		await fs.mkdir(targetDir, { recursive: true });
		await fs.mkdir(parentDir, { recursive: true });

		const linkPath = path.join(parentDir, '2026');
		try {
			await fs.symlink(targetDir, linkPath, 'junction');
		} catch {
			// Skip if environment refuses symlink/junction creation
			return;
		}

		const storageFs = createStorageFs();
		const entries = await storageFs.listDir(parentDir);
		expect(entries).toEqual([{ name: '2026', isDirectory: true, isSymlink: true }]);
	});

	it('treats broken symlinks as non-directory without failing listDir', async () => {
		const parentDir = path.join(tmpDir, 'sessions-broken');
		await fs.mkdir(parentDir, { recursive: true });

		const linkPath = path.join(parentDir, 'dangling');
		try {
			await fs.symlink(path.join(tmpDir, 'does-not-exist'), linkPath, 'junction');
		} catch {
			return;
		}

		const storageFs = createStorageFs();
		const entries = await storageFs.listDir(parentDir);
		expect(entries).toEqual([{ name: 'dangling', isDirectory: false, isSymlink: true }]);
	});
});
