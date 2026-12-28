/**
 * Shared filesystem module mock factories for `fs/promises` and `fs` (`node:fs`).
 *
 * Use inside a hoisting-safe `vi.mock('fs/promises', async () => ...)` or
 * `vi.mock('fs', async () => ...)` factory instead of duplicating large inline
 * mock method tables across test files.
 */

import { vi } from 'vitest';

export function createMockFsPromises(overrides: Record<string, any> = {}) {
	const api: Record<string, any> = {
		readFile: vi.fn(),
		writeFile: vi.fn(),
		appendFile: vi.fn(),
		readdir: vi.fn(),
		mkdir: vi.fn(),
		rm: vi.fn(),
		rmdir: vi.fn(),
		unlink: vi.fn(),
		rename: vi.fn(),
		copyFile: vi.fn(),
		cp: vi.fn(),
		stat: vi.fn(),
		lstat: vi.fn(),
		access: vi.fn(),
		realpath: vi.fn(async (p: string) => p),
		chmod: vi.fn(),
		mkdtemp: vi.fn(),
		open: vi.fn(),
		...overrides,
	};
	return {
		...api,
		default: api,
	};
}

export function createMockFsSync(overrides: Record<string, any> = {}) {
	const { promises: promisesOverride, ...restOverrides } = overrides;
	const promises =
		promisesOverride !== undefined
			? promisesOverride
			: (() => {
					const { default: _def, ...methods } = createMockFsPromises();
					return methods;
				})();
	const api: Record<string, any> = {
		existsSync: vi.fn(() => false),
		readFileSync: vi.fn(() => ''),
		writeFileSync: vi.fn(),
		appendFileSync: vi.fn(),
		mkdirSync: vi.fn(),
		readdirSync: vi.fn(() => []),
		statSync: vi.fn(),
		lstatSync: vi.fn(),
		unlinkSync: vi.fn(),
		rmSync: vi.fn(),
		rmdirSync: vi.fn(),
		renameSync: vi.fn(),
		copyFileSync: vi.fn(),
		accessSync: vi.fn(),
		realpathSync: vi.fn((p: string) => p),
		chmodSync: vi.fn(),
		openSync: vi.fn(),
		closeSync: vi.fn(),
		readSync: vi.fn(),
		writeSync: vi.fn(),
		watch: vi.fn(() => ({ close: vi.fn(), on: vi.fn() })),
		createReadStream: vi.fn(),
		createWriteStream: vi.fn(),
		constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
		promises,
		...restOverrides,
	};
	return {
		...api,
		default: api,
	};
}

/**
 * Merge fs / fs/promises overrides onto the real module from `importOriginal`,
 * mirroring the overrides onto both named exports and `default`.
 */
export async function createPartialFsMock(
	importOriginal: () => Promise<Record<string, any>>,
	overrides: Record<string, any>
) {
	const actual = await importOriginal();
	const merged = { ...actual, ...overrides };
	return { ...merged, default: merged };
}

/**
 * Create a mock `fs` module whose `openSync`/`fstatSync`/`readSync`/`closeSync`
 * and `promises.open` operate against `readFileSync`/`statSync`/`readdirSync`.
 * Useful for scanners that stream file prefixes via fd reads.
 */
export function createFdBackedFsMock(
	options: {
		readFileSync?: (...args: unknown[]) => unknown;
		readdirSync?: (...args: unknown[]) => unknown;
		statSync?: (targetPath: unknown) => unknown;
		promisesReadFile?: (...args: unknown[]) => Promise<unknown>;
		promisesReaddir?: (...args: unknown[]) => Promise<unknown>;
		promisesStat?: (targetPath: unknown) => Promise<unknown>;
	} = {}
) {
	const readFileSync = options.readFileSync ?? vi.fn();
	const readdirSync = options.readdirSync ?? vi.fn();
	const statSync =
		options.statSync ??
		vi.fn((targetPath: unknown) => {
			if (String(targetPath).includes('CACHEDIR.TAG')) {
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			}
			return { size: 64 };
		});
	const promisesReaddir =
		options.promisesReaddir ?? vi.fn((...args: unknown[]) => Promise.resolve(readdirSync(...args)));
	const promisesReadFile =
		options.promisesReadFile ??
		vi.fn((...args: unknown[]) => Promise.resolve(readFileSync(...args)));
	const promisesStat =
		options.promisesStat ?? vi.fn((targetPath: unknown) => Promise.resolve(statSync(targetPath)));

	let nextFd = 100;
	const fds = new Map<number, { targetPath: unknown; data: Buffer | null; offset: number }>();

	return createMockFsSync({
		readFileSync,
		readdirSync,
		statSync,
		openSync: (targetPath: unknown) => {
			const fd = nextFd++;
			fds.set(fd, { targetPath, data: null, offset: 0 });
			return fd;
		},
		fstatSync: (fd: number) => {
			const entry = fds.get(fd);
			if (!entry) throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
			return statSync(entry.targetPath);
		},
		readSync: (fd: number, buffer: Buffer, offset: number, length: number) => {
			const entry = fds.get(fd);
			if (!entry) throw Object.assign(new Error('EBADF'), { code: 'EBADF' });
			if (entry.data === null) {
				const raw = readFileSync(entry.targetPath, 'utf-8');
				entry.data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf-8');
			}
			const remaining = entry.data.length - entry.offset;
			if (remaining <= 0) return 0;
			const toCopy = Math.min(length, remaining);
			entry.data.copy(buffer, offset, entry.offset, entry.offset + toCopy);
			entry.offset += toCopy;
			return toCopy;
		},
		closeSync: (fd: number) => {
			fds.delete(fd);
		},
		promises: {
			readdir: promisesReaddir,
			readFile: promisesReadFile,
			stat: promisesStat,
			open: async (targetPath: unknown) => {
				let data: Buffer | null = null;
				let offset = 0;
				return {
					stat: () => promisesStat(targetPath),
					read: async (buffer: Buffer, bufOffset: number, length: number) => {
						if (data === null) {
							const raw = await promisesReadFile(targetPath, 'utf-8');
							data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf-8');
						}
						const remaining = data.length - offset;
						if (remaining <= 0) return { bytesRead: 0, buffer };
						const toCopy = Math.min(length, remaining);
						data.copy(buffer, bufOffset, offset, offset + toCopy);
						offset += toCopy;
						return { bytesRead: toCopy, buffer };
					},
					close: async () => {},
				};
			},
		},
	});
}
