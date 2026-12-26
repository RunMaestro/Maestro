import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { App } from 'electron';
import { canCreateFileSymlink } from '../../../helpers/symlink';

const handlers = vi.hoisted(
	() =>
		new Map<
			string,
			(...args: unknown[]) => Promise<{ success: boolean; path?: string; error?: string }>
		>()
);
vi.mock('electron', () => ({
	ipcMain: {
		handle: (
			channel: string,
			handler: (...args: unknown[]) => Promise<{ success: boolean; path?: string; error?: string }>
		) => handlers.set(channel, handler),
	},
}));
const sshStore = vi.hoisted(() => ({
	remotes: new Map<string, { id: string; host: string; port: number; username: string }>(),
}));
vi.mock('../../../../main/stores', () => ({
	getSshRemoteById: (id: string) => sshStore.remotes.get(id),
}));
vi.mock('../../../../main/utils/remote-fs', () => ({
	statRemote: vi.fn(),
	readBinaryFileBlockRemoteAsBase64: vi.fn(),
}));

import { FileRoutes } from '../../../../main/web-server/routes/fileRoutes';
import { setBridgeGuardContextProvider } from '../../../../main/web-server/handlers/bridgePathGuard';
import { registerAttachmentsHandlers } from '../../../../main/ipc/handlers/attachments';
import { getHostDirectoryInfo } from '../../../../main/utils/host-directory';
import { readBinaryFileBlockRemoteAsBase64, statRemote } from '../../../../main/utils/remote-fs';

let directory: string;
let server: FastifyInstance;
let address: string;
beforeEach(async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-transfer-'));
	server = Fastify({ forceCloseConnections: true });
	new FileRoutes('owner-token').registerRoutes(server);
	address = await server.listen({ host: '127.0.0.1', port: 0 });
	registerAttachmentsHandlers({ app: { getPath: () => directory } as unknown as App });
});
afterEach(async () => {
	await server.close();
	await fs.rm(directory, { recursive: true, force: true });
	handlers.clear();
});

async function download(filePath: string, extra = ''): Promise<Response> {
	return fetch(
		`${address}/owner-token/api/files/download?path=${encodeURIComponent(filePath)}${extra}`
	);
}

describe('explicit host file transfer', () => {
	it('uploads exact binary bytes into host storage then downloads them through the live HTTP server', async () => {
		const bytes = Buffer.from([0, 255, 128, 10, 13, 0, 42]);
		const saved = await handlers.get('attachments:save')!(
			{},
			'host-session',
			bytes.toString('base64'),
			'binary file.bin'
		);
		expect(saved.success).toBe(true);
		expect(saved.path).toBe(path.join(directory, 'attachments', 'host-session', 'binary file.bin'));
		expect(await fs.readFile(saved.path!)).toEqual(bytes);
		const response = await download(saved.path!);
		expect(response.status).toBe(200);
		expect(response.headers.get('content-disposition')).toContain(
			"filename*=UTF-8''binary%20file.bin"
		);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
	});

	it.each(['../escape.bin', '..\\escape.bin', 'x/../../escape.bin', 'data:stream', '', '.', '..'])(
		'rejects uploaded filename %j rather than rewriting its destination',
		async (filename) => {
			const saved = await handlers.get('attachments:save')!(
				{},
				'host-session',
				Buffer.from('private').toString('base64'),
				filename
			);
			expect(saved.success).toBe(false);
			expect(saved.error).toContain('single file name');
			expect(await fs.readdir(directory)).toEqual([]);
		}
	);

	it.each(['../outside', 'folder\\outside', 'C:stream', '\0'])(
		'rejects session path %j',
		async (sessionId) => {
			const saved = await handlers.get('attachments:save')!({}, sessionId, 'AA==', 'file.bin');
			expect(saved.success).toBe(false);
			expect(await fs.readdir(directory)).toEqual([]);
		}
	);

	it('rejects a session attachment junction that escapes the store without overwriting outside data', async () => {
		const root = path.join(directory, 'attachments');
		const outside = path.join(directory, 'outside');
		await fs.mkdir(root);
		await fs.mkdir(outside);
		await fs.writeFile(path.join(outside, 'file.bin'), 'original');
		await fs.symlink(outside, path.join(root, 'linked-session'), 'junction');
		const saved = await handlers.get('attachments:save')!({}, 'linked-session', 'AA==', 'file.bin');
		expect(saved.success).toBe(false);
		expect(saved.error).toContain('escapes');
		expect(await fs.readFile(path.join(outside, 'file.bin'), 'utf8')).toBe('original');
	});

	it.skipIf(!canCreateFileSymlink)(
		'does not overwrite a preexisting attachment file symlink',
		async () => {
			const session = path.join(directory, 'attachments', 'host-session');
			await fs.mkdir(session, { recursive: true });
			const outside = path.join(directory, 'private.bin');
			await fs.writeFile(outside, 'original');
			await fs.symlink(outside, path.join(session, 'file.bin'), 'file');
			const saved = await handlers.get('attachments:save')!({}, 'host-session', 'AA==', 'file.bin');
			expect(saved.success).toBe(false);
			expect(saved.error).toContain('symlink');
			expect(await fs.readFile(outside, 'utf8')).toBe('original');
		}
	);

	it.each(['../secret', 'http://127.0.0.1:9999/private', 'file:///private', '\0'])(
		'does not interpret %j as a download target',
		async (target) => {
			const response = await download(target);
			expect(response.status).toBe(400);
		}
	);

	it('rejects directories, missing files, unknown remotes, and a wrong route token', async () => {
		expect((await download(directory)).status).toBe(400);
		expect((await download(path.join(directory, 'missing'))).status).toBe(404);
		expect((await download('/file.bin', '&sshRemoteId=not-configured')).status).toBe(404);
		expect(
			(
				await fetch(
					`${address}/wrong-token/api/files/download?path=${encodeURIComponent(directory)}`
				)
			).status
		).toBe(404);
	});

	it('streams SSH remote downloads through the bounded block reader', async () => {
		const payload = Buffer.from('remote-ssh-file-bytes');
		sshStore.remotes.set('remote-1', {
			id: 'remote-1',
			host: 'example.internal',
			port: 22,
			username: 'dev',
		});
		vi.mocked(statRemote).mockResolvedValueOnce({
			success: true,
			data: { size: payload.length, isDirectory: false, isFile: true, modifiedAt: Date.now() },
		});
		vi.mocked(readBinaryFileBlockRemoteAsBase64).mockResolvedValueOnce({
			success: true,
			data: payload.toString('base64'),
		});
		try {
			const response = await download('/srv/data/export.bin', '&sshRemoteId=remote-1');
			expect(response.status).toBe(200);
			expect(Buffer.from(await response.arrayBuffer())).toEqual(payload);
			expect(readBinaryFileBlockRemoteAsBase64).toHaveBeenCalledWith(
				'/srv/data/export.bin',
				expect.objectContaining({ id: 'remote-1' }),
				0,
				1024 * 1024
			);
		} finally {
			sshStore.remotes.delete('remote-1');
		}
	});
});

describe('host directory navigation', () => {
	it('returns host-canonical directory and parent, including legitimate parent traversal', async () => {
		const child = path.join(directory, 'child');
		await fs.mkdir(child);
		const info = await getHostDirectoryInfo(path.join(child, '..'));
		expect(info.path).toBe(await fs.realpath(directory));
		expect(info.parent).toBe(path.dirname(info.path));
		expect(info.roots).toContain(path.parse(info.path).root);
	});
	it('rejects relative, invalid, and file paths instead of resolving client paths', async () => {
		await expect(getHostDirectoryInfo('client-relative')).rejects.toThrow('absolute');
		await expect(getHostDirectoryInfo('\0')).rejects.toThrow('absolute');
		const file = path.join(directory, 'file');
		await fs.writeFile(file, 'not a directory');
		await expect(getHostDirectoryInfo(file)).rejects.toThrow('not a directory');
	});

	describe('files the web interface may not reach', () => {
		beforeEach(() => {
			setBridgeGuardContextProvider(() => ({
				userDataDir: directory,
				encoreFeatures: {},
				platform: process.platform,
				sshRemoteIds: ['box'],
			}));
		});
		afterEach(() => {
			setBridgeGuardContextProvider(null);
			sshStore.remotes.clear();
			vi.mocked(statRemote).mockReset();
		});

		it.each(['cli-server.json', 'web-users.json'])('refuses %s on this computer', async (name) => {
			await fs.writeFile(path.join(directory, name), 'private');
			const response = await download(path.join(directory, name));
			expect(response.status).toBe(403);
			expect(await response.text()).not.toContain('private');
		});

		it.skipIf(!canCreateFileSymlink)('refuses a link to one', async () => {
			await fs.writeFile(path.join(directory, 'cli-server.json'), 'private');
			await fs.symlink(path.join(directory, 'cli-server.json'), path.join(directory, 'link.txt'));
			expect((await download(path.join(directory, 'link.txt'))).status).toBe(403);
		});

		it('still serves an ordinary file beside one', async () => {
			await fs.writeFile(path.join(directory, 'cli-server.json'), 'private');
			await fs.writeFile(path.join(directory, 'notes.txt'), 'notes');
			const ordinary = await download(path.join(directory, 'notes.txt'));
			expect(ordinary.status).toBe(200);
			expect(await ordinary.text()).toBe('notes');
		});

		it('refuses the same store on an SSH remote before asking the remote', async () => {
			sshStore.remotes.set('box', { id: 'box', host: 'box', port: 22, username: 'u' });
			const response = await download(
				'/home/u/.config/maestro/cli-server.json',
				'&sshRemoteId=box'
			);
			expect(response.status).toBe(403);
			expect(statRemote).not.toHaveBeenCalled();
		});
	});

	it('closes the file when its stat fails', async () => {
		await fs.writeFile(path.join(directory, 'notes.txt'), 'notes');
		const close = vi.fn(async () => undefined);
		const open = vi.spyOn(fs, 'open').mockResolvedValue({
			stat: async () => {
				throw Object.assign(new Error('stat failed'), { code: 'EIO' });
			},
			close,
		} as unknown as Awaited<ReturnType<typeof fs.open>>);
		try {
			expect((await download(path.join(directory, 'notes.txt'))).status).toBe(500);
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			open.mockRestore();
		}
	});
});
