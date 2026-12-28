/** Which files Maestro hands to the Obsidian app, and what it says about the rest. */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
	getApplicationNameForProtocol: vi.fn(),
	openExternalUrl: vi.fn(),
}));
vi.mock('electron', () => ({
	app: { getApplicationNameForProtocol: h.getApplicationNameForProtocol },
}));
vi.mock('../../../main/utils/open-local-path', () => ({ openExternalUrl: h.openExternalUrl }));
vi.mock('../../../main/utils/remote-fs', () => ({ findAncestorWithDirRemote: vi.fn() }));
vi.mock('../../../main/stores/getters', () => ({ getSshRemoteById: vi.fn() }));

import { openInObsidian } from '../../../main/dataview/open-in-obsidian';
import { __resetVaultRootCacheForTest } from '../../../main/dataview/vault-root';

describe('openInObsidian', () => {
	let dir: string;
	const write = (relPath: string) => {
		const file = path.join(dir, relPath);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, 'note');
		return file;
	};

	beforeEach(() => {
		__resetVaultRootCacheForTest();
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-in-obsidian-'));
		fs.mkdirSync(path.join(dir, 'vault', '.obsidian'), { recursive: true });
		h.openExternalUrl.mockReset().mockResolvedValue(undefined);
		h.getApplicationNameForProtocol.mockReset().mockReturnValue('Obsidian');
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('opens the note by its absolute path, encoded whole', async () => {
		const file = write('vault/People/A & B #1.md');
		await expect(openInObsidian(file)).resolves.toEqual({
			root: path.join(dir, 'vault'),
			path: 'People/A & B #1.md',
		});
		expect(h.openExternalUrl).toHaveBeenCalledWith(
			`obsidian://open?path=${encodeURIComponent(file)}`
		);
	});

	it('refuses a missing file, a folder, and a file in no vault', async () => {
		await expect(openInObsidian(path.join(dir, 'vault', 'Gone.md'))).rejects.toThrow('No file at');
		await expect(openInObsidian(path.join(dir, 'vault'))).rejects.toThrow('No file at');
		await expect(openInObsidian(write('Loose.md'))).rejects.toThrow('not in an Obsidian vault');
		expect(h.openExternalUrl).not.toHaveBeenCalled();
	});

	it('says so when no app opens obsidian:// links', async () => {
		h.getApplicationNameForProtocol.mockReturnValue('');
		await expect(openInObsidian(write('vault/A.md'))).rejects.toThrow('Obsidian is not installed');
		expect(h.openExternalUrl).not.toHaveBeenCalled();
	});
});
