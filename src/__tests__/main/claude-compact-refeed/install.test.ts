/**
 * Install tests for the compact re-feed hook: the shell command Claude runs,
 * the settings file that registers it, the files written under userData, and
 * the `--settings` argument a Claude launch gets.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { getCompactRefeedHookScript } from '../../../main/claude-compact-refeed/hook-script';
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

	it('starts node from PATH on Windows, the one form Git Bash and PowerShell both read', async () => {
		const { compactRefeedHookCommand } = await importFresh();
		expect(
			compactRefeedHookCommand(
				{ command: 'C:\\Program Files\\nodejs\\node.exe', runAsElectronNode: false },
				"C:\\Users\\Jo O'Brien\\AppData\\Roaming\\maestro\\claude-hooks\\compact-refeed.js",
				true
			)
		).toBe(`node "C:/Users/Jo O'Brien/AppData/Roaming/maestro/claude-hooks/compact-refeed.js"`);
	});

	it.each([
		[
			'without a system node',
			{ command: 'C:\\Maestro\\Maestro.exe', runAsElectronNode: true },
			'C:\\x.js',
		],
		[
			'for a path the two shells quote apart',
			{ command: 'node.exe', runAsElectronNode: false },
			'C:\\a$b\\x.js',
		],
	])('gives up on Windows %s', async (_label, runtime, scriptPath) => {
		const { compactRefeedHookCommand } = await importFresh();
		expect(compactRefeedHookCommand(runtime, scriptPath, true)).toBeNull();
	});
});

describe('the hook command, run by a shell', () => {
	const transcriptLine = JSON.stringify({
		type: 'user',
		message: { role: 'user', content: 'shell ask' },
	});

	function hookFixture(): { scriptPath: string; input: string } {
		const dir = path.join(userData, 'with space');
		fs.mkdirSync(dir, { recursive: true });
		const scriptPath = path.join(dir, 'compact-refeed.js');
		fs.writeFileSync(scriptPath, getCompactRefeedHookScript());
		const transcriptPath = path.join(dir, 't.jsonl');
		fs.writeFileSync(transcriptPath, transcriptLine + '\n');
		return {
			scriptPath,
			input: JSON.stringify({ source: 'compact', transcript_path: transcriptPath }),
		};
	}

	function expectRefed(result: { status: number | null; stdout: string }) {
		expect(result.status).toBe(0);
		expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain(
			'1. shell ask'
		);
	}

	it.skipIf(process.platform === 'win32').each([false, true])(
		'runs under sh (Electron-as-Node form: %s)',
		async (runAsElectronNode) => {
			const { compactRefeedHookCommand } = await importFresh();
			const { scriptPath, input } = hookFixture();
			const command = compactRefeedHookCommand(
				{ command: process.execPath, runAsElectronNode },
				scriptPath,
				false
			);
			expectRefed(spawnSync('/bin/sh', ['-c', command!], { input, encoding: 'utf8' }));
		}
	);

	it.skipIf(process.platform === 'win32')(
		'runs the Windows form under sh, as Git Bash reads it',
		async () => {
			const { compactRefeedHookCommand } = await importFresh();
			const { scriptPath, input } = hookFixture();
			const command = compactRefeedHookCommand(
				{ command: process.execPath, runAsElectronNode: false },
				scriptPath,
				true
			);
			const env = {
				...process.env,
				PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
			};
			expectRefed(spawnSync('/bin/sh', ['-c', command!], { input, encoding: 'utf8', env }));
		}
	);

	it.runIf(process.platform === 'win32')('runs the Windows form under PowerShell', async () => {
		const { compactRefeedHookCommand } = await importFresh();
		const { scriptPath, input } = hookFixture();
		const command = compactRefeedHookCommand(
			{ command: process.execPath, runAsElectronNode: false },
			scriptPath,
			true
		);
		const env = {
			...process.env,
			PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
		};
		expectRefed(
			spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command!], {
				input,
				encoding: 'utf8',
				env,
			})
		);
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

/** Runs `body` with the install module believing it is (or is not) on Windows. */
async function onPlatform<T>(windows: boolean, body: () => Promise<T>): Promise<T> {
	vi.doMock('../../../shared/platformDetection', async (importOriginal) => ({
		...(await importOriginal<typeof import('../../../shared/platformDetection')>()),
		isWindows: () => windows,
	}));
	try {
		return await body();
	} finally {
		vi.doUnmock('../../../shared/platformDetection');
	}
}

describe('ensureCompactRefeedHook', () => {
	// The platform is pinned, so both commands are checked on every OS the CI
	// matrix runs, Windows included. On a Windows host the temp path has
	// backslashes, which the POSIX form escapes.
	const posixQuoted = (value: string) => `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
	it.each([
		['POSIX', false, (script: string) => `"/usr/bin/node" ${posixQuoted(script)}`],
		['Windows', true, (script: string) => `node "${script.replace(/\\/g, '/')}"`],
	])(
		'writes the script and its settings under userData/claude-hooks, once per run (%s)',
		async (_label, windows, expectedCommand) => {
			resolveNodeCommand.mockResolvedValue({ command: '/usr/bin/node', runAsElectronNode: false });
			await onPlatform(windows, async () => {
				const { ensureCompactRefeedHook, getCompactRefeedPaths } = await importFresh();
				const paths = getCompactRefeedPaths(userData);

				expect(await ensureCompactRefeedHook(userData)).toBe(paths.settingsPath);
				expect(paths.dir).toBe(path.join(userData, 'claude-hooks'));
				expect(fs.readFileSync(paths.scriptPath, 'utf8')).toContain('re-feed the user');
				const settings = JSON.parse(fs.readFileSync(paths.settingsPath, 'utf8'));
				expect(settings.hooks.SessionStart[0].hooks[0].command).toBe(
					expectedCommand(paths.scriptPath)
				);

				expect(await ensureCompactRefeedHook(userData)).toBe(paths.settingsPath);
				expect(resolveNodeCommand).toHaveBeenCalledTimes(1);
			});
		}
	);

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
		await onPlatform(true, async () => {
			const { ensureCompactRefeedHook } = await importFresh();
			expect(await ensureCompactRefeedHook(userData)).toBeNull();
			expect(fs.existsSync(path.join(userData, 'claude-hooks'))).toBe(false);
		});
	});
});
