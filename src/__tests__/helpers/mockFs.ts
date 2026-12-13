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
