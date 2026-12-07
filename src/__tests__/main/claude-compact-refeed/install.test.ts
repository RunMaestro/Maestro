/**
 * Install tests for the compact re-feed hook: the shell command Claude runs,
 * the settings file that registers it, the files written under userData, and
 * the `--settings` argument a Claude launch gets.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as InstallModule from '../../../main/claude-compact-refeed/install';

const { resolveNodeCommand } = vi.hoisted(() => ({ resolveNodeCommand: vi.fn() }));

vi.mock('../../../main/coworking/coworking-server-paths', () => ({ resolveNodeCommand }));
vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** Fresh module so the once-per-run install cache resets between tests. */
async function importFresh(): Promise<typeof InstallModule> {
	vi.resetModules();
	return import('../../../main/claude-compact-refeed/install');
}

let userData: string;

beforeEach(() => {
	userData = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-refeed-install-'));
	resolveNodeCommand.mockReset();
});

afterEach(() => {
	fs.rmSync(userData, { recursive: true, force: true });
});

describe('compactRefeedHookCommand', () => {
	it('runs the script with a system node, paths quoted for a POSIX shell', async () => {
		const { compactRefeedHookCommand } = await importFresh();
		expect(
			compactRefeedHookCommand(
				{ command: '/usr/local/bin/node', runAsElectronNode: false },
				'/Users/me/Library/Application Support/maestro/claude-hooks/compact-refeed.js',
				false
			)
		).toBe(
			'"/usr/local/bin/node" "/Users/me/Library/Application Support/maestro/claude-hooks/compact-refeed.js"'
		);
	});

	it('escapes shell metacharacters on POSIX', async () => {
		const { compactRefeedHookCommand } = await importFresh();
		expect(
			compactRefeedHookCommand(
				{ command: '/opt/n$de', runAsElectronNode: false },
				'/a"b/`c`.js',
				false
			)
		).toBe('"/opt/n\\$de" "/a\\"b/\\`c\\`.js"');
	});

	it('runs this Electron binary as Node when no system node exists', async () => {
		const { compactRefeedHookCommand } = await importFresh();
		expect(
			compactRefeedHookCommand(
				{ command: '/Applications/Maestro.app/Contents/MacOS/Maestro', runAsElectronNode: true },
				'/data/compact-refeed.js',
				false
			)
		).toBe(
			'ELECTRON_RUN_AS_NODE=1 "/Applications/Maestro.app/Contents/MacOS/Maestro" "/data/compact-refeed.js"'
		);
	});

	it('keeps Windows backslashes, and gives up on Windows without a system node', async () => {
		const { compactRefeedHookCommand } = await importFresh();
		expect(
			compactRefeedHookCommand(
				{ command: 'C:\\Program Files\\nodejs\\node.exe', runAsElectronNode: false },
				'C:\\Users\\me\\AppData\\Roaming\\maestro\\claude-hooks\\compact-refeed.js',
				true
			)
		).toBe(
			'"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\AppData\\Roaming\\maestro\\claude-hooks\\compact-refeed.js"'
		);
		expect(
			compactRefeedHookCommand(
				{ command: 'C:\\Maestro\\Maestro.exe', runAsElectronNode: true },
				'C:\\x.js',
				true
			)
		).toBeNull();
	});
});

describe('buildCompactRefeedSettings', () => {
	it('registers one SessionStart hook for compactions only', async () => {
		const { buildCompactRefeedSettings } = await importFresh();
		expect(buildCompactRefeedSettings('"node" "/x.js"')).toEqual({
			hooks: {
				SessionStart: [
					{
						matcher: 'compact',
						hooks: [{ type: 'command', command: '"node" "/x.js"', timeout: 30 }],
					},
				],
			},
		});
	});
});

describe('withCompactRefeedSettings', () => {
	it('appends --settings with the file', async () => {
		const { withCompactRefeedSettings } = await importFresh();
		expect(withCompactRefeedSettings(['--print'], '/s.json')).toEqual([
			'--print',
			'--settings',
			'/s.json',
		]);
	});

	it.each([[['--settings', '/mine.json']], [['--settings=/mine.json']]])(
		'keeps settings the launch already names (%j)',
		async (own) => {
			const { withCompactRefeedSettings } = await importFresh();
			const args = ['--print', ...own];
			expect(withCompactRefeedSettings(args, '/s.json')).toBe(args);
		}
	);
});

describe('ensureCompactRefeedHook', () => {
	it('writes the script and its settings under userData/claude-hooks, once per run', async () => {
		resolveNodeCommand.mockResolvedValue({ command: '/usr/bin/node', runAsElectronNode: false });
		const { ensureCompactRefeedHook, getCompactRefeedPaths } = await importFresh();
		const paths = getCompactRefeedPaths(userData);

		expect(await ensureCompactRefeedHook(userData)).toBe(paths.settingsPath);
		expect(paths.dir).toBe(path.join(userData, 'claude-hooks'));
		expect(fs.readFileSync(paths.scriptPath, 'utf8')).toContain('re-feed the user');
		const settings = JSON.parse(fs.readFileSync(paths.settingsPath, 'utf8'));
		expect(settings.hooks.SessionStart[0].hooks[0].command).toBe(
			`"/usr/bin/node" "${paths.scriptPath}"`
		);

		expect(await ensureCompactRefeedHook(userData)).toBe(paths.settingsPath);
		expect(resolveNodeCommand).toHaveBeenCalledTimes(1);
	});

	it('rewrites a script an older Maestro left behind', async () => {
		resolveNodeCommand.mockResolvedValue({ command: '/usr/bin/node', runAsElectronNode: false });
		const { ensureCompactRefeedHook, getCompactRefeedPaths } = await importFresh();
		const paths = getCompactRefeedPaths(userData);
		fs.mkdirSync(paths.dir, { recursive: true });
		fs.writeFileSync(paths.scriptPath, 'old');

		await ensureCompactRefeedHook(userData);

		expect(fs.readFileSync(paths.scriptPath, 'utf8')).not.toBe('old');
	});

	it('resolves null, never rejects, when the folder cannot be written', async () => {
		resolveNodeCommand.mockResolvedValue({ command: '/usr/bin/node', runAsElectronNode: false });
		const blocked = path.join(userData, 'file');
		fs.writeFileSync(blocked, '');
		const { ensureCompactRefeedHook } = await importFresh();

		expect(await ensureCompactRefeedHook(blocked)).toBeNull();
	});

	it('resolves null when no runtime can start the hook', async () => {
		resolveNodeCommand.mockResolvedValue({ command: 'C:\\Maestro.exe', runAsElectronNode: true });
		vi.doMock('../../../shared/platformDetection', async (importOriginal) => ({
			...(await importOriginal<typeof import('../../../shared/platformDetection')>()),
			isWindows: () => true,
		}));
		try {
			const { ensureCompactRefeedHook } = await importFresh();
			expect(await ensureCompactRefeedHook(userData)).toBeNull();
			expect(fs.existsSync(path.join(userData, 'claude-hooks'))).toBe(false);
		} finally {
			vi.doUnmock('../../../shared/platformDetection');
		}
	});
});
