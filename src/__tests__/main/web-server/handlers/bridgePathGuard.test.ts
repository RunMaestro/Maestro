import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import fsp from 'node:fs/promises';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import {
	bridgeGuardViolation,
	bridgeGuardViolationAsync,
	findProtectedPathArg,
	findProtectedPathArgAsync,
	setBridgeGuardContextProvider,
	settingsWriteChangesComputerHistory,
	type BridgeGuardContext,
} from '../../../../main/web-server/handlers/bridgePathGuard';
import { canCreateFileSymlink } from '../../../helpers/symlink';

let userData: string;
let ctx: BridgeGuardContext;

beforeEach(() => {
	userData = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-guard-')));
	fs.mkdirSync(path.join(userData, 'computer-history', 'segments'), { recursive: true });
	ctx = {
		userDataDir: userData,
		encoreFeatures: { computerHistory: true },
		platform: process.platform,
	};
	setBridgeGuardContextProvider(() => ctx);
});
afterEach(() => {
	setBridgeGuardContextProvider(null);
	fs.rmSync(userData, { recursive: true, force: true });
});

describe('findProtectedPathArg', () => {
	const store = () => path.join(userData, 'computer-history');

	it('refuses the store, anything inside it, and the CLI discovery file', () => {
		expect(findProtectedPathArg('fs:readDir', [store()], ctx)).not.toBeNull();
		expect(
			findProtectedPathArg('fs:readFile', [path.join(store(), 'index.jsonl')], ctx)
		).not.toBeNull();
		expect(
			findProtectedPathArg('fs:writeFile', [path.join(store(), 'segments', 'new.jsonl'), 'x'], ctx)
		).not.toBeNull();
		expect(
			findProtectedPathArg('fs:readFile', [path.join(userData, 'cli-server.json')], ctx)
		).not.toBeNull();
	});

	it('refuses a parked transcript file', () => {
		const file = path.join(userData, 'parked-transcripts', 'agent', 'tab.0.json');
		expect(findProtectedPathArg('fs:writeFile', [file, '{}'], ctx)).not.toBeNull();
	});

	it('sees through nesting, relative segments, file:// URLs, and symlinked parents', () => {
		const inside = path.join(store(), 'config.json');
		expect(findProtectedPathArg('x:y', [{ opts: { paths: ['a', inside] } }], ctx)).not.toBeNull();
		expect(
			findProtectedPathArg(
				'fs:readFile',
				[path.join(userData, 'other', '..', 'computer-history', 'SCHEMA.md')],
				ctx
			)
		).not.toBeNull();
		expect(findProtectedPathArg('fs:readFile', [pathToFileURL(inside).href], ctx)).not.toBeNull();
		const link = path.join(userData, 'innocent-link');
		fs.symlinkSync(store(), link, process.platform === 'win32' ? 'junction' : 'dir');
		expect(
			findProtectedPathArg('fs:writeFile', [path.join(link, 'not-yet.jsonl')], ctx)
		).not.toBeNull();
	});

	it('is case-insensitive on macOS and Windows', () => {
		const upper = path.join(userData, 'COMPUTER-HISTORY', 'index.jsonl');
		expect(
			findProtectedPathArg('fs:readFile', [upper], { ...ctx, platform: 'darwin' })
		).not.toBeNull();
	});

	it('refuses an ANCESTOR only on channels that destroy, move, or duplicate a tree', () => {
		expect(findProtectedPathArg('fs:delete', [userData], ctx)).not.toBeNull();
		expect(findProtectedPathArg('fs:rename', [userData, '/tmp/x'], ctx)).not.toBeNull();
		expect(findProtectedPathArg('fs:readDir', [userData], ctx)).toBeNull();
	});

	it('refuses copying or archiving a parent of the store: the copy would carry it out', () => {
		const elsewhere = path.join(os.tmpdir(), 'bridge-guard-copy-target');
		expect(findProtectedPathArg('fs:copyPath', [userData, elsewhere], ctx)).not.toBeNull();
		expect(findProtectedPathArg('fs:compressFolder', [userData], ctx)).not.toBeNull();
		// A sibling that merely lives beside the store is still fine to copy.
		fs.mkdirSync(path.join(userData, 'history'));
		expect(
			findProtectedPathArg('fs:copyPath', [path.join(userData, 'history'), elsewhere], ctx)
		).toBeNull();
	});

	it('still resolves a path longer than a typical OS limit', () => {
		// Windows collapses `.\\` padding back onto the real file, so a length
		// cap at a POSIX-sized limit let a padded path through unchecked.
		// Built by hand: path.join would normalize the padding away.
		const padded = [userData, ...Array(2500).fill('.'), 'computer-history', 'index.jsonl'].join(
			path.sep
		);
		expect(padded.length).toBeGreaterThan(4096);
		expect(findProtectedPathArg('fs:readFile', [padded], ctx)).not.toBeNull();
	});

	it('refuses an fs: call whose arguments are too large to scan', () => {
		const padding = Array.from({ length: 2500 }, (_, i) => `junk-${i}`);
		const inside = path.join(store(), 'index.jsonl');
		// The protected path sits past the scan limit: it must not ride through.
		expect(findProtectedPathArg('fs:readFile', [{ padding, path: inside }], ctx)).not.toBeNull();
		// Namespaces that send big trees by design keep working.
		expect(findProtectedPathArg('sessions:setMany', [padding], ctx)).toBeNull();
	});

	it('leaves unrelated paths and plain strings alone', () => {
		expect(
			findProtectedPathArg('fs:readFile', [path.join(userData, 'stats-notes.json')], ctx)
		).toBeNull();
		expect(
			findProtectedPathArg('settings:get', ['theme', 42, null, { a: 'dracula' }], ctx)
		).toBeNull();
		expect(
			findProtectedPathArg('fs:readFile', [path.join(userData, 'computer-history-old', 'x')], ctx)
		).toBeNull();
	});

	it('skips non-path prose/UUIDs on non-fs channels while still catching protected paths and symlinks', () => {
		const link = path.join(userData, 'alias-link');
		fs.symlinkSync(store(), link, process.platform === 'win32' ? 'junction' : 'dir');
		expect(
			findProtectedPathArg(
				'sessions:setMany',
				[
					{
						id: '550e8400-e29b-41d4-a716-446655440000',
						name: 'Just a regular chat title without path separators',
						status: 'idle',
					},
				],
				ctx
			)
		).toBeNull();
		expect(
			findProtectedPathArg('sessions:setMany', [{ cwd: path.join(link, 'index.jsonl') }], ctx)
		).not.toBeNull();
		expect(
			findProtectedPathArg(
				'sessions:setMany',
				[{ cwd: path.join(userData, 'cli-server.json') }],
				ctx
			)
		).not.toBeNull();
	});

	it('keeps realpath syscalls bounded per invocation and sees symlink swaps immediately with zero cross-call cache', () => {
		const sessionsPayload = Array.from({ length: 100 }, (_, i) => ({
			id: `550e8400-e29b-41d4-a716-44665544${String(i).padStart(4, '0')}`,
			name: `Agent session ${i}`,
			state: 'idle',
			inputMode: 'ai',
			timestamp: '2026-12-13T18:16:01.000Z',
		}));

		const realpathSpy = vi.spyOn(fs.realpathSync, 'native');
		try {
			expect(findProtectedPathArg('sessions:setMany', [sessionsPayload], ctx)).toBeNull();
			// Only the live per-call protected roots/files + cwd are resolved (~6-8 syscalls),
			// NOT O(strings) syscalls across the 100-session payload.
			expect(realpathSpy.mock.calls.length).toBeGreaterThan(0);
			expect(realpathSpy.mock.calls.length).toBeLessThanOrEqual(12);
		} finally {
			realpathSpy.mockRestore();
		}

		// Retargeting a symlink from a safe dir to the protected store must be caught immediately
		// on the very next call (zero cross-call stale-cache window).
		const safeDir = path.join(userData, 'safe-dir');
		fs.mkdirSync(safeDir);
		const swapLink = path.join(userData, 'swap-link');
		const linkType = process.platform === 'win32' ? 'junction' : 'dir';
		fs.symlinkSync(safeDir, swapLink, linkType);
		expect(
			findProtectedPathArg('fs:readFile', [path.join(swapLink, 'index.jsonl')], ctx)
		).toBeNull();

		fs.rmSync(swapLink, { recursive: true, force: true });
		fs.symlinkSync(store(), swapLink, linkType);
		expect(
			findProtectedPathArg('fs:readFile', [path.join(swapLink, 'index.jsonl')], ctx)
		).not.toBeNull();
	});
});

describe('Computer History flag writes', () => {
	it('settingsWriteChangesComputerHistory compares against the current flag', () => {
		expect(
			settingsWriteChangesComputerHistory('encoreFeatures', { computerHistory: false }, true)
		).toBe(true);
		expect(
			settingsWriteChangesComputerHistory(
				'encoreFeatures',
				{ computerHistory: true, usageStats: false },
				true
			)
		).toBe(false);
		// Omitting the key resolves to the default (off): that is a change when it is on.
		expect(settingsWriteChangesComputerHistory('encoreFeatures', { usageStats: true }, true)).toBe(
			true
		);
		expect(settingsWriteChangesComputerHistory('encoreFeatures.computerHistory', true, false)).toBe(
			true
		);
		expect(settingsWriteChangesComputerHistory('activeThemeId', 'x', true)).toBe(false);
	});

	it('bridgeGuardViolation refuses flag flips and the marketplace toggle, allows other writes', () => {
		expect(
			bridgeGuardViolation('settings:set', ['encoreFeatures', { computerHistory: false }])
		).toMatch(/desktop app/);
		expect(
			bridgeGuardViolation('plugins:first-party-set-enabled', ['computerHistory', true])
		).toMatch(/desktop app/);
		expect(
			bridgeGuardViolation('plugins:first-party-set-enabled', ['maestroCue', true])
		).toBeNull();
		expect(
			bridgeGuardViolation('settings:set', ['encoreFeatures', { computerHistory: true }])
		).toBeNull();
		expect(
			bridgeGuardViolation('fs:readFile', [path.join(userData, 'computer-history', 'index.jsonl')])
		).toMatch(/may not touch computer-history/);
	});

	it("refuses a browser changing whether Director's Notes reads Computer History", async () => {
		const write = (key: string, value: unknown) =>
			bridgeGuardViolation('settings:set', [key, value]);
		expect(write('directorNotesSettings', { includeComputerHistory: true })).toMatch(/desktop app/);
		expect(write('directorNotesSettings.includeComputerHistory', true)).toMatch(/desktop app/);
		expect(
			await bridgeGuardViolationAsync('settings:set', [
				'directorNotesSettings',
				{ includeComputerHistory: true },
			])
		).toMatch(/desktop app/);
		// Every other Director's Notes setting is still the browser's to save.
		expect(write('directorNotesSettings', { defaultLookbackDays: 3 })).toBeNull();
		ctx = { ...ctx, directorNotesSettings: { includeComputerHistory: true } };
		expect(
			write('directorNotesSettings', { defaultLookbackDays: 3, includeComputerHistory: true })
		).toBeNull();
		expect(write('directorNotesSettings', { defaultLookbackDays: 3 })).toMatch(/desktop app/);
	});
});

describe('findProtectedPathArgAsync & bridgeGuardViolationAsync', () => {
	const store = () => path.join(userData, 'computer-history');

	it('refuses protected roots, files, .tmp files, and symlinked directories asynchronously', async () => {
		expect(await findProtectedPathArgAsync('fs:readDir', [store()], ctx)).not.toBeNull();
		expect(
			await findProtectedPathArgAsync('fs:readFile', [path.join(store(), 'index.jsonl')], ctx)
		).not.toBeNull();
		expect(
			await findProtectedPathArgAsync('fs:readFile', [path.join(userData, 'cli-server.json')], ctx)
		).not.toBeNull();
		expect(
			await findProtectedPathArgAsync(
				'fs:readFile',
				[path.join(userData, 'cli-server.json.tmp')],
				ctx
			)
		).not.toBeNull();

		const link = path.join(userData, 'async-symlink-dir');
		fs.symlinkSync(store(), link, process.platform === 'win32' ? 'junction' : 'dir');
		expect(
			await findProtectedPathArgAsync('fs:readFile', [path.join(link, 'segments', 'a.jsonl')], ctx)
		).not.toBeNull();
	});

	it('catches a single-segment symlink in cwd via targeted lstat without calling readdirSync', async () => {
		const origCwd = process.cwd();
		const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-guard-cwd-')));
		const linkName = 'innocent-cwd-link';
		fs.symlinkSync(
			store(),
			path.join(workDir, linkName),
			process.platform === 'win32' ? 'junction' : 'dir'
		);

		const readdirSyncSpy = vi.spyOn(fs, 'readdirSync');
		const realpathSyncSpy = vi.spyOn(fs.realpathSync, 'native');
		try {
			process.chdir(workDir);
			// Single-segment symlink in cwd pointing to computer-history MUST be caught.
			expect(await findProtectedPathArgAsync('fs:readDir', [linkName], ctx)).not.toBeNull();
			// Unrelated single-segment names are allowed without scanning cwd.
			expect(await findProtectedPathArgAsync('fs:readFile', ['unrelated-name'], ctx)).toBeNull();
			expect(readdirSyncSpy).not.toHaveBeenCalled();
			expect(realpathSyncSpy).not.toHaveBeenCalled();
		} finally {
			process.chdir(origCwd);
			readdirSyncSpy.mockRestore();
			realpathSyncSpy.mockRestore();
			fs.rmSync(workDir, { recursive: true, force: true });
		}
	});

	it('enforces ancestor refusal on destructive channels, strict fs:* size bounds, and allows normal files', async () => {
		expect(await findProtectedPathArgAsync('fs:delete', [userData], ctx)).not.toBeNull();
		expect(
			await findProtectedPathArgAsync('fs:copyPath', [userData, '/tmp/dest'], ctx)
		).not.toBeNull();
		expect(await findProtectedPathArgAsync('fs:compressFolder', [userData], ctx)).not.toBeNull();
		expect(await findProtectedPathArgAsync('fs:readDir', [userData], ctx)).toBeNull();

		const padding = Array.from({ length: 2500 }, (_, i) => `item-${i}`);
		expect(
			await findProtectedPathArgAsync(
				'fs:readFile',
				[{ padding, path: path.join(store(), 'index.jsonl') }],
				ctx
			)
		).not.toBeNull();
		expect(await findProtectedPathArgAsync('sessions:setMany', [padding], ctx)).toBeNull();

		expect(
			await findProtectedPathArgAsync(
				'fs:readFile',
				[path.join(userData, 'normal-settings.json')],
				ctx
			)
		).toBeNull();
	});

	it('catches symlink swaps immediately across async calls (zero cross-call cache) and bounds realpath calls', async () => {
		const sessionsPayload = Array.from({ length: 100 }, (_, i) => ({
			id: `550e8400-e29b-41d4-a716-44665544${String(i).padStart(4, '0')}`,
			name: `Agent session ${i}`,
			state: 'idle',
			inputMode: 'ai',
			timestamp: '2026-12-13T18:16:01.000Z',
		}));

		const realpathAsyncSpy = vi.spyOn(fsp, 'realpath');
		const readdirSyncSpy = vi.spyOn(fs, 'readdirSync');
		try {
			expect(
				await findProtectedPathArgAsync('sessions:setMany', [sessionsPayload], ctx)
			).toBeNull();
			expect(realpathAsyncSpy.mock.calls.length).toBeGreaterThan(0);
			expect(realpathAsyncSpy.mock.calls.length).toBeLessThanOrEqual(12);
			expect(readdirSyncSpy).not.toHaveBeenCalled();
		} finally {
			realpathAsyncSpy.mockRestore();
			readdirSyncSpy.mockRestore();
		}

		// Retargeting a symlink from a safe dir to the protected store must be caught on the next call.
		const safeDir = path.join(userData, 'async-safe-dir');
		fs.mkdirSync(safeDir);
		const swapLink = path.join(userData, 'async-swap-link');
		const linkType = process.platform === 'win32' ? 'junction' : 'dir';
		fs.symlinkSync(safeDir, swapLink, linkType);

		expect(
			await findProtectedPathArgAsync('fs:readFile', [path.join(swapLink, 'index.jsonl')], ctx)
		).toBeNull();

		fs.rmSync(swapLink, { recursive: true, force: true });
		fs.symlinkSync(store(), swapLink, linkType);
		expect(
			await findProtectedPathArgAsync('fs:readFile', [path.join(swapLink, 'index.jsonl')], ctx)
		).not.toBeNull();
	});

	it('bridgeGuardViolationAsync matches sync policy for flags and protected paths', async () => {
		expect(
			await bridgeGuardViolationAsync('settings:set', [
				'encoreFeatures',
				{ computerHistory: false },
			])
		).toMatch(/desktop app/);
		expect(
			await bridgeGuardViolationAsync('plugins:first-party-set-enabled', ['computerHistory', true])
		).toMatch(/desktop app/);
		expect(
			await bridgeGuardViolationAsync('plugins:first-party-set-enabled', ['maestroCue', true])
		).toBeNull();
		expect(
			await bridgeGuardViolationAsync('fs:readFile', [path.join(store(), 'index.jsonl')])
		).toMatch(/may not touch computer-history/);
		expect(
			await bridgeGuardViolationAsync('fs:readFile', [path.join(userData, 'stats-notes.json')])
		).toBeNull();
	});
});

describe('credential stores in the data folder', () => {
	const inData = (...parts: string[]) => path.join(userData, ...parts);
	/** Both guards, which must agree. */
	async function refused(channel: string, args: unknown[], context = ctx): Promise<boolean> {
		const sync = findProtectedPathArg(channel, args, context) !== null;
		expect((await findProtectedPathArgAsync(channel, args, context)) !== null).toBe(sync);
		return sync;
	}

	it.each([
		'web-users.json',
		'prompt-links.json',
		'lite-paired-devices.json',
		'lite-device-credentials.json',
		'lite-profiles.json',
		'maestro-settings.json',
		'maestro-agent-configs.json',
		'maestro-sessions.json',
		'system-one.json',
		'Cookies',
		path.join('plugin-tool-run-proofs', 'run-1'),
		path.join('Partitions', 'browser', 'Cookies'),
	])('refuses to read or write %s', async (name) => {
		expect(await refused('fs:readFile', [inData(name)])).toBe(true);
		expect(await refused('fs:writeFile', [inData(name), '{}'])).toBe(true);
	});

	it.skipIf(process.platform === 'win32')(
		'follows a link before the `..` after it, as the file system does',
		async () => {
			fs.mkdirSync(inData('project'));
			fs.writeFileSync(inData('web-users.json'), 'users');
			const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-guard-link-'));
			try {
				fs.symlinkSync(inData('project'), path.join(elsewhere, 'link'));
				const through = `${elsewhere}/link/../web-users.json`;
				expect(fs.readFileSync(through, 'utf8')).toBe('users');
				expect(await refused('fs:readFile', [through])).toBe(true);
				// One that is not there yet, and the whole folder.
				expect(await refused('fs:writeFile', [`${elsewhere}/link/../system-one.json`, ''])).toBe(
					true
				);
				expect(await refused('fs:delete', [`${elsewhere}/link/..`])).toBe(true);
				expect(await refused('fs:readFile', [`${elsewhere}/link/../notes.md`])).toBe(false);
			} finally {
				fs.rmSync(elsewhere, { recursive: true, force: true });
			}
		}
	);

	it('refuses a store named apart from its folder, or inside an option', async () => {
		expect(await refused('git:showFile', [userData, 'HEAD', 'web-users.json'])).toBe(true);
		expect(await refused('git:stage', [userData, ['notes.md', 'web-users.json']])).toBe(true);
		expect(await refused('git:stage', [inData('project'), ['../web-users.json']])).toBe(true);
		const relative = path.relative(process.cwd(), userData);
		expect(await refused('any:read', [relative, 'web-users.json'])).toBe(true);
		expect(await refused('any:read', [`${relative}/Partitions/..`, 'web-users.json'])).toBe(true);
		expect(await refused('any:read', ['/repo', `--output=${inData('web-users.json')}`])).toBe(true);
		expect(await refused('git:stage', [inData('project'), ['web-users.json']])).toBe(false);
		expect(await refused('any:read', ['/repo', '--stat=80'])).toBe(false);
	});

	it('refuses any call whose arguments are too large or too deep to scan', async () => {
		const many = Array.from({ length: 20001 }, (_, i) => `f${i}`);
		expect(await refused('any:read', [{ padding: many, path: inData('web-users.json') }])).toBe(
			true
		);
		expect(
			await refused('any:read', [{ padding: many.slice(0, 3000), path: inData('web-users.json') }])
		).toBe(true);
		let deep: unknown = inData('web-users.json');
		for (let i = 0; i < 10; i++) deep = [deep];
		expect(await refused('any:read', [deep])).toBe(true);
		for (let i = 0; i < 30; i++) deep = [deep];
		expect(await refused('any:read', [deep])).toBe(true);
		expect(await refused('fs:deleteMany', [many.slice(0, 3000)])).toBe(false);
	});

	it('refuses the temporary and backup copies a store leaves beside it', async () => {
		for (const name of [
			'cli-server.json.tmp-81af',
			'web-users.json.1234.tmp',
			'maestro-settings.json.bak-20261221',
			'maestro-settings.json-backup-2025-01-02',
		]) {
			expect(await refused('fs:readFile', [inData(name)])).toBe(true);
		}
		expect(await refused('fs:readFile', [inData('web-users.jsonl')])).toBe(false);
	});

	it.skipIf(!canCreateFileSymlink)('refuses the file a store is linked to', async () => {
		const target = inData('elsewhere.json');
		fs.writeFileSync(target, '{}');
		fs.symlinkSync(target, inData('web-users.json'));
		expect(await refused('fs:readFile', [target])).toBe(true);
	});

	it('covers a custom Storage Location too', async () => {
		const sync = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-guard-sync-')));
		try {
			const context = { ...ctx, storeDirs: [sync] };
			const settings = path.join(sync, 'maestro-settings.json');
			expect(await refused('fs:readFile', [settings], context)).toBe(true);
			expect(await refused('fs:delete', [sync], context)).toBe(true);
			expect(await refused('fs:readDir', [sync], context)).toBe(false);
		} finally {
			fs.rmSync(sync, { recursive: true, force: true });
		}
	});

	it('refuses a store by name on an SSH remote, and leaves other remote files alone', async () => {
		const context = { ...ctx, sshRemoteIds: ['box'] };
		const remote = '/home/u/.config/maestro';
		for (const file of ['cli-server.json', 'web-users.json.tmp', 'computer-history/index.jsonl']) {
			expect(await refused('fs:readFile', [`${remote}/${file}`, 'box'], context)).toBe(true);
			expect(await refused('fs:readFile', [`${remote}/${file}`], context)).toBe(false);
		}
		expect(
			await refused('fs:readFile', ['/srv/app/src/computer-history/paths.ts', 'box'], context)
		).toBe(false);
	});

	it('refuses to delete, archive or fetch a remote folder that holds the stores', async () => {
		const context = { ...ctx, sshRemoteIds: ['box'] };
		for (const folder of [
			'/home/u/.config/maestro',
			'/home/u/.config/',
			'/Users/u/Library/Application Support/maestro-dev',
			'~/Library/Application Support',
			'/',
			'~',
			'/home/u/',
			'/home/u/Projects/..',
			'/root',
			'/Users',
			'C:\\Users\\u',
			'C:\\Users\\u\\AppData\\Roaming\\maestro',
		]) {
			for (const channel of ['fs:delete', 'fs:compressFolder', 'fs:downloadRemoteFolder']) {
				expect(await refused(channel, [folder, 'box'], context)).toBe(true);
			}
			expect(await refused('fs:readDir', [folder, 'box'], context)).toBe(false);
		}
		for (const folder of ['/home/u/Projects/Maestro', '/srv/home', '/data/users/u', 'C:\\work']) {
			expect(await refused('fs:delete', [folder, 'box'], context)).toBe(false);
		}
	});

	it('still saves an agent whose transcript names a settings file', async () => {
		const log = { toolState: { input: { file_path: inData('maestro-settings.json') } } };
		expect(await refused('sessions:setMany', [[{ id: 'a', logs: [log] }]])).toBe(false);
	});
});
