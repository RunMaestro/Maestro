import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough, Readable } from 'stream';
import { spawnSync, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	readDirRemote,
	readDirNamesRemote,
	readFileRemote,
	readFileFirstLineRemote,
	readFileInRootRemote,
	observePathRemote,
	type RemotePathIdentity,
	readBinaryFileRemoteAsBase64,
	readBinaryFileBlockRemoteAsBase64,
	readFileTailRemote,
	statRemote,
	lstatRemote,
	realpathRemote,
	readlinkRemote,
	symlinkRemote,
	findAncestorWithDirRemote,
	listFilesWithStatsRemote,
	directorySizeRemote,
	writeFileRemote,
	writeFileAtomicRemote,
	createExclusiveRemote,
	uploadChatAttachmentRemote,
	replaceFileRemoteIfUnchanged,
	sha256FileRemote,
	existsRemote,
	mkdirRemote,
	compressFolderRemote,
	compressFolderUniqueRemote,
	listDirWithStatsRemote,
	bulkStatFileInSubdirsRemote,
	listTreeRemote,
	listTreeBatchRemote,
	parseListTreeBatchOutput,
	extractTarStreamSafely,
	downloadDirTarRemote,
	uploadDirTarRemote,
	TarSecurityError,
	TarBudgetError,
	TarManifestMismatchError,
	TarHardLinkUnsupportedError,
	treeTotalsRemote,
	caseFoldedFindGlob,
	strictListingFailure,
	deleteManyRemote,
	readManyFilesRemote,
	__resetGitignoreCacheForTest,
	type RemoteFsDeps,
	type TarTransferDeps,
	type RemoteFsResult,
} from '../../../main/utils/remote-fs';
import { __resetSshHostLimitersForTest } from '../../../main/utils/ssh-host-limiter';
import type { SshRemoteConfig } from '../../../shared/types';
import { STATION_FILE_TRANSFER_TIMEOUT_MS } from '../../../shared/stationChatAttachments';
import { describeSshUnreachable, isSshConnectionFailure } from '../../../shared/sshConnection';
import type { ExecResult } from '../../../main/utils/execFile';
import { shellEscapeRemotePath } from '../../../main/utils/shell-escape';
import { execFileNoThrow } from '../../../main/utils/execFile';
import { resolveSshPath } from '../../../main/utils/cliDetection';
import { walkDirectorySize } from '../../../main/utils/directory-size-walk';
import * as termination from '../../../shared/maestro-lib/control/termination';
import { FAKE_CHILD_PID } from '../../helpers/mockChildProcess';

// All transports are injected; even SSH discovery must stay off the real host.
vi.mock('../../../main/utils/cliDetection', () => ({
	resolveSshPath: vi.fn().mockResolvedValue('ssh'),
}));
vi.mock('../../../main/utils/execFile', () => ({
	execFileNoThrow: vi.fn(() => {
		throw new Error('Unexpected real transport in remote-fs tests');
	}),
}));

describe('remote-fs', () => {
	// Base SSH config for testing
	const baseConfig: SshRemoteConfig = {
		id: 'test-remote-1',
		name: 'Test Remote',
		host: 'dev.example.com',
		port: 22,
		username: 'testuser',
		privateKeyPath: '~/.ssh/id_ed25519',
		enabled: true,
	};

	it.skipIf(process.platform === 'win32')(
		'publishes station chat uploads without clobbering and isolates temporary copies',
		async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-attachment-test-'));
			try {
				const project = fs.mkdirSync(path.join(root, 'project'), { recursive: true })!;
				const name = "report's bytes.pdf";
				const bytes = Buffer.from([0, 1, 200, 255]);
				const deps: RemoteFsDeps = {
					buildSshArgs: () => [],
					execSsh: async (_ssh, [command], input, timeoutMs) => {
						expect(timeoutMs).toBe(STATION_FILE_TRANSFER_TIMEOUT_MS);
						const result = spawnSync('sh', ['-c', command], {
							input,
							encoding: 'utf8',
							env: { ...process.env, TMPDIR: root },
						});
						return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
					},
				};

				const copied = await uploadChatAttachmentRemote(name, bytes, project, baseConfig, deps);
				expect(copied).toEqual({ success: true, data: path.join(fs.realpathSync(project), name) });
				expect(fs.readFileSync(copied.data!)).toEqual(bytes);

				const conflict = await uploadChatAttachmentRemote(
					name,
					Buffer.from('new'),
					project,
					baseConfig,
					deps
				);
				expect(conflict.success).toBe(false);
				expect(fs.readFileSync(copied.data!)).toEqual(bytes);
				expect(fs.readdirSync(project)).toEqual([name]);
				fs.mkdirSync(path.join(project, 'folder.pdf'));
				expect(
					(await uploadChatAttachmentRemote('folder.pdf', bytes, project, baseConfig, deps)).success
				).toBe(false);
				expect(fs.readdirSync(path.join(project, 'folder.pdf'))).toEqual([]);

				const attached = await uploadChatAttachmentRemote(name, bytes, undefined, baseConfig, deps);
				expect(attached.success).toBe(true);
				expect(path.dirname(path.dirname(attached.data!))).toBe(fs.realpathSync(root));
				expect(fs.readFileSync(attached.data!)).toEqual(bytes);
				expect(fs.statSync(attached.data!).mode & 0o777).toBe(0o600);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		}
	);

	/**
	 * The error remote-fs reports for a run that exited with `exitCode`. Exit 255
	 * is ssh's own failure, which every remote op rewrites into the
	 * "Unable to connect over SSH" message.
	 */
	function viaSsh(exitCode: number | string, stderr: string): string {
		return isSshConnectionFailure(exitCode) ? describeSshUnreachable(baseConfig, stderr) : stderr;
	}

	// Create mock dependencies
	function createMockDeps(execResult: ExecResult): RemoteFsDeps {
		return {
			execSsh: vi.fn().mockResolvedValue(execResult),
			buildSshArgs: vi
				.fn()
				.mockReturnValue([
					'-i',
					'/home/user/.ssh/id_ed25519',
					'-o',
					'BatchMode=yes',
					'-p',
					'22',
					'testuser@dev.example.com',
				]),
		};
	}

	const depsOk = (stdout = '', stderr = '') => createMockDeps({ stdout, stderr, exitCode: 0 });
	const depsFail = (stderr: string, exitCode = 1, stdout = '') =>
		createMockDeps({ stdout, stderr, exitCode });
	const lastRemoteCmd = (deps: RemoteFsDeps, callIndex = 0): string => {
		const args = (deps.execSsh as any).mock.calls[callIndex][1] as string[];
		return args[args.length - 1];
	};

	describe('readDirNamesRemote', () => {
		it('preserves hidden names, newlines, whitespace and quotes without following links', async () => {
			const deps = createMockDeps({
				stdout: "./.hidden\0./a\nb\0./ with space \0./quote'\0",
				stderr: '',
				exitCode: 0,
			});
			const file = "/remote/a user's folder";
			expect(await readDirNamesRemote(file, baseConfig, {}, deps)).toEqual({
				success: true,
				data: ['.hidden', 'a\nb', ' with space ', "quote'"],
			});
			const command = vi.mocked(deps.execSsh).mock.calls[0][1].at(-1)!;
			expect(command).toContain(shellEscapeRemotePath(file));
			expect(command).toContain('find . -mindepth 1 -maxdepth 1');
			expect(command).not.toContain('find -L');
			await readDirNamesRemote(file, baseConfig, { recursive: true }, deps);
			expect(vi.mocked(deps.execSsh).mock.calls[1][1].at(-1)).not.toContain('-maxdepth');
		});
		it('rejects truncated listings and propagates permissions instead of returning no files', async () => {
			const deps = createMockDeps({ stdout: './partial', stderr: '', exitCode: 0 });
			expect((await readDirNamesRemote('/remote', baseConfig, {}, deps)).success).toBe(false);
			vi.mocked(deps.execSsh).mockResolvedValue({
				stdout: '',
				stderr: 'Permission denied',
				exitCode: 1,
			});
			expect(await readDirNamesRemote('/remote', baseConfig, {}, deps)).toMatchObject({
				success: false,
				error: 'Permission denied',
			});
		});
	});

	describe('readDirRemote', () => {
		it.each<
			[string, string, string, Array<{ name: string; isDirectory: boolean; isSymlink: boolean }>]
		>([
			[
				'parses ls output correctly for regular files and directories',
				'/home/user/project',
				'file1.txt\nfile2.js\nsrc/\nnode_modules/\n',
				[
					{ name: 'file1.txt', isDirectory: false, isSymlink: false },
					{ name: 'file2.js', isDirectory: false, isSymlink: false },
					{ name: 'src', isDirectory: true, isSymlink: false },
					{ name: 'node_modules', isDirectory: true, isSymlink: false },
				],
			],
			[
				'identifies symbolic links from ls -F output',
				'/home/user',
				'link-to-dir@\nlink-to-file@\nregular.txt\n',
				[
					{ name: 'link-to-dir', isDirectory: false, isSymlink: true },
					{ name: 'link-to-file', isDirectory: false, isSymlink: true },
					{ name: 'regular.txt', isDirectory: false, isSymlink: false },
				],
			],
			[
				'strips executable indicator (*) from files',
				'/scripts',
				'run.sh*\nscript.py*\ndata.txt\n',
				[
					{ name: 'run.sh', isDirectory: false, isSymlink: false },
					{ name: 'script.py', isDirectory: false, isSymlink: false },
					{ name: 'data.txt', isDirectory: false, isSymlink: false },
				],
			],
			['handles empty directory', '/empty-dir', '', []],
		])('%s', async (_label, dir, stdout, expected) => {
			const result = await readDirRemote(dir, baseConfig, depsOk(stdout));
			expect(result.success).toBe(true);
			expect(result.data).toEqual(expected);
		});

		it('handles hidden files (from -A flag)', async () => {
			const result = await readDirRemote(
				'/project',
				baseConfig,
				depsOk('.gitignore\n.env\npackage.json\nsrc/\n')
			);
			expect(result.success).toBe(true);
			expect(result.data?.map((e) => e.name)).toContain('.gitignore');
			expect(result.data?.map((e) => e.name)).toContain('.env');
		});

		it.each<[string, string, RemoteFsDeps, string]>([
			[
				'returns error when directory does not exist',
				'/nonexistent',
				depsOk('__LS_ERROR__\n'),
				'not found or not accessible',
			],
			[
				'returns error on SSH failure',
				'/protected',
				depsFail('Permission denied'),
				'Permission denied',
			],
		])('%s', async (_label, dir, deps, expectedErr) => {
			const result = await readDirRemote(dir, baseConfig, deps);
			expect(result.success).toBe(false);
			expect(result.error).toContain(expectedErr);
		});

		it('builds correct SSH command with escaped path', async () => {
			const deps = depsOk('file.txt\n');
			await readDirRemote("/path/with spaces/and'quotes", baseConfig, deps);
			expect(deps.execSsh).toHaveBeenCalledWith(
				expect.stringMatching(/ssh(\.exe)?$/),
				expect.any(Array),
				undefined
			);
			expect(lastRemoteCmd(deps)).toContain("'/path/with spaces/and'\\''quotes'");
		});

		it('uses find rather than shell globs so zsh NOMATCH cannot fail the command', async () => {
			const deps = depsOk('file.txt\n');
			await readDirRemote('/some/dir', baseConfig, deps);
			const cmd = lastRemoteCmd(deps);
			expect(cmd).toMatch(/find .* -type l/);
			expect(cmd).not.toMatch(/\.\[!\.\]\*/);
			expect(cmd).not.toMatch(/\.\.\?\*/);
		});

		it('uses find -exec for the symlink scan so a pipeline does not leak [ -d ] exit status', async () => {
			const deps = depsOk('file.txt\n');
			await readDirRemote('/some/dir', baseConfig, deps);
			const cmd = lastRemoteCmd(deps);
			expect(cmd).toMatch(/-exec sh -c /);
			expect(cmd).toContain('if [ -d "$p" ]');
			expect(cmd).toContain('elif [ -f "$p" ]');
			expect(cmd).toContain('exit 0');
			expect(cmd).not.toMatch(/while IFS= read/);
		});

		it('classifies symlink targets (directory, file, broken) in a single round trip and leaves unmatched symlinks unclassified', async () => {
			const stdout =
				'dir-link@\nfile-link@\nbroken-link@\nunmatched-link@\nplain.txt\n__SYMDIR__\nD dir-link\nF file-link\nB broken-link\n';
			const result = await readDirRemote('/some/dir', baseConfig, depsOk(stdout));
			expect(result.success).toBe(true);
			expect(result.data).toEqual([
				{ name: 'dir-link', isDirectory: true, isSymlink: true, symlinkTarget: 'directory' },
				{ name: 'file-link', isDirectory: false, isSymlink: true, symlinkTarget: 'file' },
				{ name: 'broken-link', isDirectory: false, isSymlink: true, symlinkTarget: 'broken' },
				{ name: 'unmatched-link', isDirectory: false, isSymlink: true },
				{ name: 'plain.txt', isDirectory: false, isSymlink: false },
			]);
		});

		it('preserves trailing spaces in symlink names without trimming', async () => {
			const stdout = 'spaced dir @\nspaced file @\n__SYMDIR__\nD spaced dir \nF spaced file \n';
			const result = await readDirRemote('/some/dir', baseConfig, depsOk(stdout));
			expect(result.success).toBe(true);
			expect(result.data).toEqual([
				{ name: 'spaced dir ', isDirectory: true, isSymlink: true, symlinkTarget: 'directory' },
				{ name: 'spaced file ', isDirectory: false, isSymlink: true, symlinkTarget: 'file' },
			]);
		});

		it('caches .gitignore reads for 10s per (sshRemoteId, path) and invalidates on write', async () => {
			__resetGitignoreCacheForTest();
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: 'node_modules/\n',
				stderr: '',
				exitCode: 0,
			});
			try {
				const first = await readFileRemote('/srv/repo/.gitignore', baseConfig);
				const second = await readFileRemote('/srv/repo/.gitignore', baseConfig);
				expect(first).toEqual({ success: true, data: 'node_modules/\n' });
				expect(second).toEqual({ success: true, data: 'node_modules/\n' });
				expect(execFileNoThrow).toHaveBeenCalledTimes(1);

				await writeFileRemote('/srv/repo/.gitignore', 'dist/\n', baseConfig);
				vi.mocked(execFileNoThrow).mockResolvedValueOnce({
					stdout: 'dist/\n',
					stderr: '',
					exitCode: 0,
				});
				const third = await readFileRemote('/srv/repo/.gitignore', baseConfig);
				expect(third).toEqual({ success: true, data: 'dist/\n' });
			} finally {
				__resetGitignoreCacheForTest();
				vi.mocked(execFileNoThrow).mockImplementation(() => {
					throw new Error('Unexpected real transport in remote-fs tests');
				});
			}
		});

		it('expands remote home-relative paths before executing over SSH', async () => {
			const deps = depsOk('file.txt\n');
			await readDirRemote('~/.copilot/session-state', baseConfig, deps);
			expect(lastRemoteCmd(deps)).toContain('"$HOME/.copilot/session-state"');
		});
	});

	describe('listTreeRemote', () => {
		// Two find invocations are bundled into one SSH command; output is
		// `dirs\n__MAESTRO_FIND_SEP__\nfiles`.
		const SEP = '__MAESTRO_FIND_SEP__';

		it('parses combined dir/file find output and strips ./ prefixes', async () => {
			const stdout = `./src\n./src/components\n./docs\n${SEP}\n./README.md\n./src/index.ts\n./src/components/Button.tsx\n`;
			const deps = createMockDeps({ stdout, stderr: '', exitCode: 0 });

			const result = await listTreeRemote('/project', { maxDepth: 5 }, baseConfig, deps);

			expect(result.success).toBe(true);
			expect(result.data?.directories).toEqual(['src', 'src/components', 'docs']);
			expect(result.data?.files).toEqual([
				'README.md',
				'src/index.ts',
				'src/components/Button.tsx',
			]);
			expect(result.data?.truncated).toBe(false);
		});

		it('returns the files of a root with no subdirectories (separator on the first line)', async () => {
			// An empty dir section means stdout starts with the separator itself.
			const stdout = `${SEP}\n./Phase-01-Initial-Setup.md\n./Phase-02-Build.md\n`;
			const deps = createMockDeps({ stdout, stderr: '', exitCode: 0 });

			const result = await listTreeRemote('/playbooks/run', { maxDepth: 5 }, baseConfig, deps);

			expect(result.success).toBe(true);
			expect(result.data?.directories).toEqual([]);
			expect(result.data?.files).toEqual(['Phase-01-Initial-Setup.md', 'Phase-02-Build.md']);
		});

		// A copy of the folder needs every part of it: `strict` fails the listing on a
		// subfolder the walk cannot read, naming it, and still lists a symlink loop once.
		describe('strict', () => {
			const runStrict = (root: string) => {
				const deps = depsOk();
				return { deps, list: () => listTreeRemote(root, { strict: true }, baseConfig, deps) };
			};

			it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
				'under a real shell: an unreadable subfolder fails, naming it; a symlink loop does not',
				async () => {
					const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-strict-')));
					const locked = path.join(base, 'tree', 'locked');
					try {
						const root = path.join(base, 'tree');
						fs.mkdirSync(path.join(root, 'open'), { recursive: true });
						fs.writeFileSync(path.join(root, 'open', 'a.md'), 'a');
						fs.symlinkSync(root, path.join(root, 'open', 'loop'));
						// Captures the generated script, then runs it as the remote would.
						const run = async (dir: string) => {
							const { deps, list } = runStrict(dir);
							await list();
							const command = (deps.execSsh as ReturnType<typeof vi.fn>).mock.calls[0][1].at(
								-1
							) as string;
							const out = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
							const replay = depsOk(out.stdout, out.stderr);
							return listTreeRemote(dir, { strict: true }, baseConfig, replay);
						};

						const loopOnly = await run(root);
						expect(loopOnly.success).toBe(true);
						expect(loopOnly.data?.files).toContain('open/a.md');

						fs.mkdirSync(locked);
						fs.writeFileSync(path.join(locked, 'secret.md'), 's');
						fs.chmodSync(locked, 0o000);
						const blocked = await run(root);
						expect(blocked.success).toBe(false);
						expect(blocked.error).toContain('"locked"');
						expect(blocked.error).toContain('Permission denied');
						expect(blocked.error).toContain('cannot be copied whole');
					} finally {
						if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
						fs.rmSync(base, { recursive: true, force: true });
					}
				}
			);

			it.skipIf(process.platform === 'win32')(
				'under a real shell: withSizes reports each file size, names with spaces included',
				async () => {
					const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-sizes-')));
					try {
						fs.mkdirSync(path.join(base, 'sub'));
						fs.writeFileSync(path.join(base, 'a b.md'), 'hello');
						fs.writeFileSync(path.join(base, 'sub', 'c.bin'), Buffer.alloc(1234));
						const deps = depsOk();
						await listTreeRemote(base, { strict: true, withSizes: true }, baseConfig, deps);
						const command = (deps.execSsh as ReturnType<typeof vi.fn>).mock.calls[0][1].at(
							-1
						) as string;
						const out = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
						const result = await listTreeRemote(
							base,
							{ strict: true, withSizes: true },
							baseConfig,
							depsOk(out.stdout)
						);
						expect(result.success).toBe(true);
						const sizeOf = Object.fromEntries(
							result.data!.files.map((file, i) => [file, result.data!.fileSizes![i]])
						);
						expect(sizeOf).toEqual({ 'a b.md': 5, 'sub/c.bin': 1234 });
					} finally {
						fs.rmSync(base, { recursive: true, force: true });
					}
				}
			);

			it('withSizes keeps a file stat could not read, with an unknown size', async () => {
				const stdout = `${SEP}\n./a.md\n./b.md\n__MAESTRO_FIND_SIZES__\n7 ./a.md\n`;
				const result = await listTreeRemote(
					'/project',
					{ withSizes: true },
					baseConfig,
					createMockDeps({ stdout, stderr: '', exitCode: 0 })
				);
				expect(result.data?.files).toEqual(['a.md', 'b.md']);
				expect(result.data?.fileSizes).toEqual([7, null]);
			});

			it('without strict, an unreadable subfolder is still skipped quietly (the explorer view)', async () => {
				const { deps } = runStrict('/project');
				await listTreeRemote('/project', {}, baseConfig, deps);
				const command = (deps.execSsh as ReturnType<typeof vi.fn>).mock.calls[0][1].at(-1);
				expect(command).not.toContain('mktemp');
				expect(command).not.toContain('__MAESTRO_FIND_ERR__');
			});

			it('fails when the remote cannot make the temp file the errors go to', async () => {
				const result = await listTreeRemote(
					'/project',
					{ strict: true },
					baseConfig,
					depsOk('__TMP_ERROR__\n')
				);
				expect(result).toEqual({
					success: false,
					error: 'Could not check every folder under /project is readable',
				});
			});

			it('a hostile name in the listing cannot end the listing early', async () => {
				const stdout = `./__MAESTRO_FIND_ERR__\n${SEP}\n./a.md\n__MAESTRO_FIND_ERR__\n`;
				const result = await listTreeRemote(
					'/project',
					{ strict: true },
					baseConfig,
					createMockDeps({ stdout, stderr: '', exitCode: 0 })
				);
				expect(result.success).toBe(true);
				expect(result.data?.directories).toEqual(['__MAESTRO_FIND_ERR__']);
				expect(result.data?.files).toEqual(['a.md']);
			});
		});

		it('detects truncation when file count exceeds maxFiles', async () => {
			// head returned cap+1 entries - the helper should slice off the marker
			// entry and flag truncated=true.
			const files = ['a', 'b', 'c', 'd'].map((n) => `./${n}.txt`).join('\n');
			const stdout = `./src\n${SEP}\n${files}\n`;
			const deps = createMockDeps({ stdout, stderr: '', exitCode: 0 });

			const result = await listTreeRemote(
				'/project',
				{ maxDepth: 5, maxFiles: 3 },
				baseConfig,
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data?.truncated).toBe(true);
			expect(result.data?.files).toEqual(['a.txt', 'b.txt', 'c.txt']);
		});

		it('reports CD failure as a missing directory error', async () => {
			const deps = depsOk('__CD_ERROR__\n');

			const result = await listTreeRemote('/missing', { maxDepth: 5 }, baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('not found or not accessible');
		});

		it('builds a single SSH command with one single-pass find invocation and server-side file cap', async () => {
			const deps = depsOk('__MAESTRO_FIND_V2__\n');

			await listTreeRemote(
				'/project',
				{
					maxDepth: 4,
					ignorePatterns: ['node_modules', '.git'],
					excludePaths: ['.maestro'],
					maxFiles: 1000,
				},
				baseConfig,
				deps
			);

			const call = (deps.execSsh as any).mock.calls[0][1];
			const remoteCommand = call[call.length - 1] as string;
			// Single find -L traversal emitting tagged directory and file lines.
			expect(remoteCommand.match(/find -L /g)?.length).toBe(1);
			expect(remoteCommand).toContain("-type d -exec printf 'D\\t%s\\n' {} +");
			expect(remoteCommand).toContain("-type f -exec printf 'F\\t%s\\n' {} +");
			expect(remoteCommand).toContain('echo "__MAESTRO_FIND_V2__"');
			// Depth is plumbed through.
			expect(remoteCommand).toMatch(/-maxdepth 4/);
			// Ignore patterns turn into -name prunes.
			expect(remoteCommand).toContain("-name 'node_modules'");
			expect(remoteCommand).toContain("-name '.git'");
			// excludePaths turn into -path prunes (relative to the cd'd root).
			expect(remoteCommand).toContain("-path './.maestro'");
			// File cap is enforced server-side in awk (allowing cap+1 to detect overflow).
			expect(remoteCommand).toContain('if (fc <= 1000)');
		});

		it('applies maxFiles + 1 cap before running stat when both withSizes and maxFiles are set', async () => {
			const deps = depsOk('__MAESTRO_FIND_V2__\n');

			await listTreeRemote(
				'/project',
				{ maxDepth: 5, maxFiles: 200, withSizes: true },
				baseConfig,
				deps
			);

			const call = (deps.execSsh as any).mock.calls[0][1];
			const remoteCommand = call[call.length - 1] as string;
			// `find` itself must NOT invoke `-exec stat` when capped; awk caps before stat runs.
			expect(remoteCommand).not.toContain('-exec stat -L');
			const awkIdx = remoteCommand.indexOf('if (fc <= 200)');
			const statIdx = remoteCommand.indexOf('stat -L "$__o" "$__f"');
			expect(awkIdx).toBeGreaterThan(-1);
			expect(statIdx).toBeGreaterThan(awkIdx);
		});

		it('parses single-pass V2 output with directories, files, sizes, and truncation', async () => {
			const stdout = [
				'__MAESTRO_FIND_V2__',
				'D\t./src',
				'F\t./a.md',
				'S\t42\t./a.md',
				'F\t./src/b.md',
				'S\t128\t./src/b.md',
				'F\t./src/c.md',
				'S\t99\t./src/c.md',
			].join('\n');
			const result = await listTreeRemote(
				'/project',
				{ maxDepth: 5, maxFiles: 2, withSizes: true },
				baseConfig,
				depsOk(stdout)
			);
			expect(result.success).toBe(true);
			expect(result.data).toEqual({
				directories: ['src'],
				files: ['a.md', 'src/b.md'],
				truncated: true,
				fileSizes: [42, 128],
			});
		});

		it('skips ignore patterns containing slashes (find -name matches base names only)', async () => {
			const deps = depsOk(`${SEP}\n`);

			await listTreeRemote(
				'/project',
				{
					maxDepth: 5,
					ignorePatterns: ['node_modules', 'dist/cache', 'build/**'],
				},
				baseConfig,
				deps
			);

			const call = (deps.execSsh as any).mock.calls[0][1];
			const remoteCommand = call[call.length - 1] as string;
			expect(remoteCommand).toContain("-name 'node_modules'");
			// Path-bearing patterns are dropped - they cannot work with -name.
			expect(remoteCommand).not.toContain('dist/cache');
			expect(remoteCommand).not.toContain('build/**');
		});
	});

	// The Files panel footer's remote totals: counted and summed on the remote, so a
	// tree of any size answers with two lines and no path crosses the wire.
	describe('treeTotalsRemote', () => {
		const DIRS = '__MAESTRO_TREE_DIRS__';
		const FILES = '__MAESTRO_TREE_FILES__';

		it('reads the folder count, file count, and byte total the remote prints', async () => {
			const deps = depsOk(`${DIRS} 1234\n${FILES} 222345 7000000000123\n`);

			const result = await treeTotalsRemote('/project', { maxDepth: 10 }, baseConfig, deps);

			expect(result).toEqual({
				success: true,
				data: { folderCount: 1234, fileCount: 222345, totalSize: 7000000000123 },
			});
		});

		it('builds ONE ssh command that prunes case-insensitively and sends no paths', async () => {
			const deps = depsOk(`${DIRS} 0\n${FILES} 0 0\n`);

			await treeTotalsRemote(
				'/srv/my project',
				{ maxDepth: 4, ignorePatterns: ['node_modules', '*.log', 'dist/cache'] },
				baseConfig,
				deps
			);

			expect(deps.execSsh).toHaveBeenCalledTimes(1);
			const remoteCommand = (deps.execSsh as ReturnType<typeof vi.fn>).mock.calls[0][1].at(-1);
			expect(remoteCommand).toContain(`cd '/srv/my project'`);
			expect(remoteCommand).toMatch(/-maxdepth 4/);
			expect(remoteCommand).toContain(
				`\\( -name '[nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS]' -o -name '*.[lL][oO][gG]' \\) -prune -o`
			);
			// A path-bearing pattern cannot work with -name.
			expect(remoteCommand).not.toContain('dist/cache');
			// Single-pass find -L: counts directories without stat -L, and stats files only.
			expect(remoteCommand.match(/find -L /g)?.length).toBe(1);
			expect(remoteCommand).not.toContain('-type d -exec stat');
			expect(remoteCommand).toContain('-type d -exec sh -c');
			expect(remoteCommand).toContain('-type f -exec stat -L "$__o" "$__f" {} +');
			expect(remoteCommand).toContain("__o=-c; __f='F %s'");
			expect(remoteCommand).toContain("__o=-f; __f='F %z'");
			expect(remoteCommand).not.toContain('-print');
			expect(remoteCommand).toContain('%.0f');
		});

		it('reports a root that cannot be entered', async () => {
			const deps = depsOk('__CD_ERROR__\n');

			const result = await treeTotalsRemote('/missing', {}, baseConfig, deps);

			expect(result).toEqual({
				success: false,
				error: 'Directory not found or not accessible: /missing',
			});
		});

		it('fails, never answering zero, when the totals are missing', async () => {
			const deps = depsOk(`${DIRS} 3\n`);

			const result = await treeTotalsRemote('/project', {}, baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Could not read the totals of /project');
		});

		it('fails with the remote error when the command fails', async () => {
			const deps = depsFail('ssh: timed out');

			const result = await treeTotalsRemote('/project', {}, baseConfig, deps);

			expect(result).toEqual({ success: false, error: 'ssh: timed out' });
		});

		it.skipIf(process.platform === 'win32')(
			'under a real shell: gives the same totals as the local walk for the same tree and patterns',
			async () => {
				const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-totals-')));
				try {
					const write = (relative: string, bytes: number) => {
						fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
						fs.writeFileSync(path.join(root, relative), 'x'.repeat(bytes));
					};
					write('src/index.ts', 10);
					write('src/deep/notes.md', 7);
					// Pruned, whatever the case: the local walk matches case-insensitively.
					write('Node_Modules/pkg/index.js', 100);
					write('node_modules/other/index.js', 100);
					write('DEBUG.LOG', 50);
					// A newline in a name still counts once.
					write('keep/two\nlines.txt', 1);
					write('a[1].txt', 3);
					// Past the depth limit: its folders count, the file four levels down does not.
					write('l1/l2/l3/too-deep.txt', 9);
					const patterns = ['node_modules', '*.log', 'a[1].txt', 'dist/cache'];

					const deps: RemoteFsDeps = {
						execSsh: vi.fn(async (_command: string, args: string[]) => {
							const out = spawnSync('sh', ['-c', args.at(-1)!], { encoding: 'utf8' });
							return { stdout: out.stdout, stderr: out.stderr, exitCode: out.status ?? 1 };
						}),
						buildSshArgs: vi.fn().mockReturnValue(['testuser@dev.example.com']),
					};
					const remote = await treeTotalsRemote(
						root,
						{ maxDepth: 3, ignorePatterns: patterns },
						baseConfig,
						deps
					);

					expect(remote).toEqual({
						success: true,
						data: { folderCount: 6, fileCount: 3, totalSize: 18 },
					});
					expect(remote.data).toEqual(walkDirectorySize(root, patterns, { maxDepth: 3 }));
				} finally {
					fs.rmSync(root, { recursive: true, force: true });
				}
			}
		);
	});

	describe('caseFoldedFindGlob', () => {
		it.each([
			['node_modules', '[nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS]'],
			['*.log', '*.[lL][oO][gG]'],
			['?x', '?[xX]'],
			['.venv-2', '.[vV][eE][nN][vV]-2'],
			// `shouldIgnore()` reads these literally, so `find` must too.
			['a[1]', '[aA]\\[1\\]'],
			['back\\slash', '[bB][aA][cC][kK]\\\\[sS][lL][aA][sS][hH]'],
			// A non-ASCII letter keeps its case.
			['café', '[cC][aA][fF]é'],
		])('%s -> %s', (pattern, glob) => {
			expect(caseFoldedFindGlob(pattern)).toBe(glob);
		});
	});

	describe('remote physical source identity', () => {
		const identity: RemotePathIdentity = {
			canonicalPath: '/physical/account/sessions/chat_history.jsonl',
			device: '18446744073709551615',
			inode: '9007199254740993',
			kind: 'file',
		};
		const launchReceipt = {
			launchCwd: { ...identity, kind: 'directory' },
			processCwd: { ...identity, kind: 'directory' },
			cwd: { ...identity, kind: 'directory' },
			account: { ...identity, kind: 'directory' },
			inherited: { HOME: null, GROK_HOME: null },
			effective: { HOME: null, GROK_HOME: null },
		};
		afterEach(() => {
			vi.useRealTimers();
			vi.restoreAllMocks();
			vi.clearAllMocks();
		});

		it.each([
			{ expectedIdentity: null },
			{ expectedIdentity: { ...identity, kind: 'directory' } },
			{ expectedIdentity: { ...identity, inode: '0' } },
			{ expectedIdentity: { ...identity, canonicalPath: '/a/../b' } },
			{ maxBytes: undefined },
			{ expectedIdentity: undefined, expectedPaths: [] },
			{ expectedPaths: {} },
			{ expectedPaths: Array(17).fill({ path: '/guard', identity }) },
			{ expectedPaths: [null] },
			{ expectedPaths: [{ path: '/guard', identity: {} }] },
			...['', '/bad\npath', '/bad\0path', 'a'.repeat(16385)].map((guard) => ({
				expectedPaths: [{ path: guard, identity }],
			})),
		])('rejects invalid requested identity/guards %# before transport', async (patch) => {
			const deps = depsOk();
			const options = { maxBytes: 8, expectedIdentity: identity, ...patch };
			expect(
				await readFileRemote(
					'/alias',
					baseConfig,
					deps,
					options as Parameters<typeof readFileRemote>[3]
				)
			).toMatchObject({ success: false, errorCode: 'identity-unavailable' });
			expect(deps.execSsh).not.toHaveBeenCalled();
			expect(deps.buildSshArgs).not.toHaveBeenCalled();
		});

		it.each(['file', 'directory'] as const)(
			'observes a physical %s without inventing endpoint identity',
			async (kind) => {
				const data = { ...identity, kind };
				const deps = depsOk(JSON.stringify(data));
				expect(await observePathRemote('~/account-alias', baseConfig, deps)).toEqual({
					success: true,
					data,
				});
				expect(deps.execSsh).toHaveBeenCalledTimes(1);
				expect(execFileNoThrow).not.toHaveBeenCalled();
			}
		);

		it.each([
			'null',
			'[]',
			'{}',
			'{',
			' '.repeat(100001),
			...[
				{ canonicalPath: 'relative' },
				{ canonicalPath: '/a/../b' },
				{ canonicalPath: '/a\0b' },
				{ canonicalPath: '/' + 'a'.repeat(16384) },
				{ device: 1 },
				{ device: '-1' },
				{ inode: '0' },
				{ inode: '01' },
				{ inode: '1'.repeat(21) },
				{ kind: 'symlink' },
				{ endpoint: 'configured-host-is-not-proof' },
			].map((patch) => JSON.stringify({ ...identity, ...patch })),
		])('rejects malformed physical observation %#', async (stdout) => {
			const deps = createMockDeps({ stdout, stderr: '', exitCode: 0 });
			expect(await observePathRemote('/alias', baseConfig, deps)).toMatchObject({
				success: false,
				errorCode: 'identity-unavailable',
			});
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
		});

		it.each([
			{ account: { ...identity, kind: 'file' } },
			{ cwd: identity },
			{ effective: { HOME: null } },
			{ inherited: { HOME: null, GROK_HOME: 7 } },
			{ effective: { HOME: 'x'.repeat(16385), GROK_HOME: null } },
			{ inherited: { HOME: null, GROK_HOME: 'bad\nroot' } },
			{ extra: 'not-a-receipt' },
		])('rejects malformed launch ownership field %#', async (patch) => {
			const stdout = JSON.stringify({ ...launchReceipt, ...patch });
			const deps = createMockDeps({ stdout, stderr: '', exitCode: 0 });
			expect(await observePathRemote('/alias', baseConfig, deps, { env: {} })).toMatchObject({
				success: false,
				errorCode: 'identity-unavailable',
			});
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
		});

		it.each(['HOME', 'GROK_HOME', 'nativeCwd'])('rejects invalid %s before SSH', async (key) => {
			for (const value of ['bad\nroot', 'bad\0root', 'x'.repeat(16385)]) {
				const deps = depsOk();
				const options =
					key === 'nativeCwd' ? { env: {}, nativeCwd: value } : { env: { [key]: value } };
				expect(await observePathRemote('/alias', baseConfig, deps, options)).toMatchObject({
					success: false,
					errorCode: 'identity-unavailable',
				});
				expect(deps.execSsh).not.toHaveBeenCalled();
				expect(deps.buildSshArgs).not.toHaveBeenCalled();
			}
		});

		it.each([100000, 100001])('bounds the launch receipt at %i ASCII bytes', async (size) => {
			const stdout = JSON.stringify(launchReceipt).padEnd(size, ' ');
			expect(Buffer.byteLength(stdout)).toBe(size);
			const deps = createMockDeps({ stdout, stderr: '', exitCode: 0 });
			const result = await observePathRemote('/alias', baseConfig, deps, { env: {} });
			if (size === 100000) expect(result).toEqual({ success: true, data: launchReceipt });
			else {
				expect(result).toMatchObject({ success: false, errorCode: 'identity-unavailable' });
				expect(result.data).toBeUndefined();
			}
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
		});

		it.each([
			['launchCwd', 'canonicalPath'],
			['processCwd', 'canonicalPath'],
			['cwd', 'canonicalPath'],
			['account', 'canonicalPath'],
			['inherited', 'HOME'],
			['inherited', 'GROK_HOME'],
			['effective', 'HOME'],
			['effective', 'GROK_HOME'],
		] as const)('bounds launch receipt field %s.%s independently', async (section, key) => {
			for (const size of [16384, 16385]) {
				const receipt = {
					...launchReceipt,
					[section]: { ...launchReceipt[section], [key]: '/' + 'a'.repeat(size - 1) },
				};
				const deps = depsOk(JSON.stringify(receipt));
				const result = await observePathRemote('/alias', baseConfig, deps, { env: {} });
				if (size === 16384) expect(result).toEqual({ success: true, data: receipt });
				else {
					expect(result).toMatchObject({ success: false, errorCode: 'identity-unavailable' });
					expect(result.data).toBeUndefined();
				}
				expect(deps.execSsh).toHaveBeenCalledTimes(1);
			}
		});

		it.each([
			{ failures: 1, exitCode: 255, stderr: 'Connection reset by peer' },
			{ failures: 3, exitCode: 255, stderr: 'Broken pipe' },
			{ failures: 4, exitCode: 255, stderr: 'Connection reset by peer' },
			{ failures: 4, exitCode: 'ETIMEDOUT', stderr: '' },
		])(
			'bounds launch retries and ignores failed receipts %#',
			async ({ failures, exitCode, stderr }) => {
				vi.useFakeTimers();
				vi.spyOn(Math, 'random').mockReturnValue(0);
				const deps = createMockDeps({ stdout: JSON.stringify(launchReceipt), stderr, exitCode });
				vi.mocked(deps.buildSshArgs).mockImplementation(() => ['inert-fixture-host']);
				vi.mocked(deps.execSsh).mockImplementation(async () =>
					vi.mocked(deps.execSsh).mock.calls.length <= failures
						? { stdout: JSON.stringify(launchReceipt), stderr, exitCode }
						: { stdout: JSON.stringify(launchReceipt), stderr: '', exitCode: 0 }
				);
				const pending = observePathRemote('/alias', baseConfig, deps, { env: {} });
				await vi.advanceTimersByTimeAsync(0);
				expect(deps.execSsh).toHaveBeenCalledTimes(1);
				const attempts = Math.min(failures + 1, 4);
				for (let retry = 0; retry < attempts - 1; retry++) {
					await vi.advanceTimersByTimeAsync(500 * 2 ** retry - 1);
					expect(deps.execSsh).toHaveBeenCalledTimes(retry + 1);
					await vi.advanceTimersByTimeAsync(1);
					expect(deps.execSsh).toHaveBeenCalledTimes(retry + 2);
				}
				const result = await pending;
				if (failures < 4) expect(result).toEqual({ success: true, data: launchReceipt });
				else {
					expect(result).toEqual({
						success: false,
						errorCode: undefined,
						error: viaSsh(exitCode, stderr) || 'Remote path identity unavailable',
					});
					expect(result.data).toBeUndefined();
				}
				expect(vi.getTimerCount()).toBe(0);
				await vi.advanceTimersByTimeAsync(60000);
				expect(deps.execSsh).toHaveBeenCalledTimes(attempts);
				expect(deps.buildSshArgs).toHaveBeenCalledTimes(attempts);
				for (const call of vi.mocked(deps.execSsh).mock.calls)
					expect(call).toEqual(vi.mocked(deps.execSsh).mock.calls[0]);
				expect(execFileNoThrow).not.toHaveBeenCalled();
			}
		);

		it.each(['', '/bad\npath', '/bad\0path', 'a'.repeat(16385)])(
			'rejects invalid observer path %# before SSH',
			async (filePath) => {
				const deps = depsOk();
				expect(await observePathRemote(filePath, baseConfig, deps)).toMatchObject({
					success: false,
					errorCode: 'identity-unavailable',
				});
				expect(deps.execSsh).not.toHaveBeenCalled();
				expect(deps.buildSshArgs).not.toHaveBeenCalled();
			}
		);

		it.each([
			[70, 'absent, non-directory or inaccessible path', 'identity-unavailable'],
			[71, 'Remote source identity changed', 'identity-mismatch'],
			[127, 'python3 unavailable', 'identity-unavailable'],
			[73, 'unexpected filesystem failure', undefined],
			[255, 'Permission denied (publickey)', undefined],
		] as const)(
			'preserves observer/read refusal %s without a receipt or content',
			async (exitCode, stderr, errorCode) => {
				for (const operation of ['observe', 'launch', 'read']) {
					const deps = createMockDeps({ stdout: 'untrusted bytes', stderr, exitCode });
					const result =
						operation === 'observe'
							? await observePathRemote('/alias', baseConfig, deps)
							: operation === 'launch'
								? await observePathRemote('/alias', baseConfig, deps, { env: {} })
								: await readFileRemote('/alias', baseConfig, deps, {
										maxBytes: 8,
										expectedIdentity: identity,
									});
					expect(result).toEqual({ success: false, errorCode, error: viaSsh(exitCode, stderr) });
					expect(deps.execSsh).toHaveBeenCalledTimes(1);
				}
			}
		);

		it.each([
			{ body: Buffer.from('雪'), changed: false, exitCode: 0, errorCode: undefined },
			{ body: Buffer.from(''), changed: true, exitCode: 0, errorCode: undefined },
			{
				body: Buffer.from([0xf0, 0x90, 0x80]),
				changed: false,
				exitCode: 0,
				errorCode: 'invalid-encoding',
			},
			{ body: Buffer.from('four'), changed: true, exitCode: 0, errorCode: 'too-large' },
			{ body: Buffer.from(''), changed: false, exitCode: 72, errorCode: 'too-large' },
		])(
			'keeps descriptor ownership independent of content availability %#',
			async ({ body, changed, exitCode, errorCode }) => {
				const deps = createMockDeps({
					stdout:
						JSON.stringify({ identity, contentChanged: changed }) +
						'\n' +
						Buffer.concat([body, Buffer.from('\n0')]).toString('base64'),
					stderr: '',
					exitCode,
				});
				const result = await readFileRemote('/alias', baseConfig, deps, {
					maxBytes: 3,
					expectedIdentity: identity,
				});
				expect(result).toMatchObject({
					success: !errorCode,
					observedIdentity: identity,
					contentChanged: changed,
				});
				if (errorCode) {
					expect(result.errorCode).toBe(errorCode);
					expect(result.data).toBeUndefined();
				} else expect(result.data).toBe(body.toString('utf8'));
				expect(deps.execSsh).toHaveBeenCalledTimes(1);
			}
		);

		it.each([
			'{}',
			'{',
			JSON.stringify({ identity }),
			JSON.stringify({ identity, contentChanged: 'false' }),
			...[
				{ canonicalPath: '/replaced' },
				{ inode: '2' },
				{ device: '2' },
				{ kind: 'directory' },
			].map((patch) =>
				JSON.stringify({ identity: { ...identity, ...patch }, contentChanged: false })
			),
			' '.repeat(100001),
		])(
			'never exposes content from malformed or mismatched descriptor header %#',
			async (header) => {
				const deps = depsOk(header + '\neAow');
				expect(
					await readFileRemote('/alias', baseConfig, deps, {
						maxBytes: 8,
						expectedIdentity: identity,
					})
				).toEqual({
					success: false,
					errorCode: 'identity-unavailable',
					error: 'Remote descriptor identity unavailable',
				});
			}
		);

		it.each([
			['~/account 雪/file', '"$HOME/account 雪/file"'],
			["/account's/file", "'/account'\\''s/file'"],
			['-n', "'-n'"],
			['/a/$(whoami);`id`', "'/a/$(whoami);`id`'"],
		])('quotes observer/read path %s and every guarded alias', async (filePath, escaped) => {
			const deps = depsFail('', 70);
			vi.mocked(deps.buildSshArgs).mockImplementation(() => ['testuser@dev.example.com']);
			await observePathRemote(filePath, baseConfig, deps);
			await readFileRemote(filePath, baseConfig, deps, {
				maxBytes: 8,
				expectedIdentity: identity,
				expectedPaths: [{ path: "~/parent's 雪", identity: { ...identity, kind: 'directory' } }],
			});
			const commands = vi.mocked(deps.execSsh).mock.calls.map((call) => call[1].at(-1)!);
			expect(commands[0]).toMatch(/^python3 -I -S -B -c /);
			expect(commands[0].endsWith(' ' + escaped)).toBe(true);
			expect(commands[1]).toContain(` ${escaped} 8 '${JSON.stringify(identity)}'`);
			expect(commands[1]).toContain(' "$HOME/parent\'s 雪" ');
		});

		it.each(['observe', 'launch', 'read'])(
			'bounds the default %s SSH timeout',
			async (operation) => {
				vi.mocked(execFileNoThrow).mockResolvedValueOnce({
					stdout: '',
					stderr: 'unavailable',
					exitCode: 70,
				});
				if (operation === 'observe') await observePathRemote('/alias', baseConfig);
				else if (operation === 'launch')
					await observePathRemote('/alias', baseConfig, undefined, { env: {} });
				else
					await readFileRemote('/alias', baseConfig, undefined, {
						maxBytes: 1,
						expectedIdentity: identity,
					});
				expect(execFileNoThrow).toHaveBeenCalledExactlyOnceWith(
					'ssh',
					expect.any(Array),
					undefined,
					{
						timeout: 30000,
						input: undefined,
					}
				);
			}
		);
	});

	// This transport executes the emitted program; response-only mocks above do not.
	describe('emitted Python against disposable POSIX fixtures', () => {
		let root: string;
		let transcript: string;
		let alias: string;
		let account: string;
		let fault = '';
		let deps: RemoteFsDeps;
		let inherited: NodeJS.ProcessEnv;
		let passwdHome: string | null;
		const audits: Array<{
			reads: number;
			bytes: number;
			requests: number[];
			opened: number;
			closed: number;
			live: number;
			alarm: number;
			writes: string[];
			flags: number[];
			outputBytes: number;
			fileOpens: string[];
			passwdCalls: number;
			mutations: number;
		}> = [];
		// Instrument syscalls, not the program's branches. Faults model an external writer.
		const instrument = `import os, sys, json, shlex, signal, errno, stat, base64, pwd, types
v = json.load(sys.stdin)
args = shlex.split(v['command'])
root, fault = v['root'], v['fault']
launch = args[0] == '/bin/bash'
if launch:
 assert args[:4] == ['/bin/bash', '--norc', '--noprofile', '-c'] and len(args) == 5
 args = shlex.split(args[4])
 # Only the new absolute-cwd cases use this transport. Real Bash controls below
 # separately verify shell cd and literal export semantics.
 assert args[:6] == ['cd', root, '||', 'exit', '70;', 'exec']
 args = args[6:]
assert args[:5] == ['python3', '-I', '-S', '-B', '-c']
program, sys.argv = args[5], ['-c'] + args[6:]
assert all(os.path.commonpath([root, p]) == root for p in sys.argv[1:] if p.startswith('/'))
audit = dict(reads=0, bytes=0, requests=[], opened=0, closed=0, live=0, alarm=0,
 writes=[], flags=[], fileOpens=[], passwdCalls=0, mutations=0)
opened = set()
original_open, original_read, original_close = os.open, os.read, os.close
original_stat = os.stat
original_alarm = signal.alarm
injected = False
def passwd_home(uid):
 audit['passwdCalls'] += 1
 assert uid == os.getuid()
 if v['passwdHome'] is None: raise KeyError(uid)
 return types.SimpleNamespace(pw_dir=v['passwdHome'])
pwd.getpwuid = passwd_home
def mutation(which):
 global injected
 injected = True
 audit['mutations'] += 1
 try:
  if which == 'replace': os.replace(root + '/replacement', root + '/transcript')
  elif which == 'grow':
   fd = original_open(root + '/transcript', os.O_WRONLY | os.O_APPEND)
   try: os.write(fd, b'yz')
   finally: original_close(fd)
  elif which in ('home', 'cwd'):
   link = root + '/' + which + '-alias'
   os.unlink(link)
   os.symlink(root + '/account-b', link)
  else:
   link = root + ('/account-alias' if which == 'guard' else '/transcript-alias')
   os.unlink(link)
   os.symlink(root + ('/account-b' if which == 'guard' else '/replacement'), link)
 finally: injected = False
def audit_event(event, args):
 writing = event == 'open' and args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND)
 if not injected and (writing or event in ('os.remove', 'os.rename', 'os.symlink', 'os.mkdir')):
  audit['writes'].append(event)
  raise RuntimeError('Reader attempted a mutation')
 if not injected and event == 'open':
  audit['fileOpens'].append(str(args[0]))
  if launch: raise RuntimeError('Launch observer attempted a content read')
sys.addaudithook(audit_event)
def tracked_stat(p, *args, **kw):
 assert os.path.commonpath([root, os.path.abspath(p)]) == root
 result = original_stat(p, *args, **kw)
 trigger = root + ('/account-a/.grok' if fault == 'home' else '/.grok')
 if fault in ('home', 'cwd') and str(p) == trigger and audit['mutations'] == 0:
  mutation(fault)
 return result
os.stat = tracked_stat
def tracked_open(p, flags, *rest, **kw):
 if fault == 'replace-before-open': mutation('replace')
 fd = original_open(p, flags, *rest, **kw)
 opened.add(fd)
 audit['opened'] += 1
 audit['flags'].append(flags)
 if fault in ('alias-before', 'guard-before'): mutation(fault.split('-')[0])
 return fd
def tracked_read(fd, count):
 audit['reads'] += 1
 audit['requests'].append(count)
 if fault == 'read-error': raise OSError(errno.EIO, 'injected read failure')
 data = original_read(fd, count)
 audit['bytes'] += len(data)
 if audit['reads'] == 1 and fault in ('alias-during', 'guard-during', 'grow'):
  mutation(fault.split('-')[0])
 return data
def tracked_close(fd):
 original_close(fd)
 audit['closed'] += 1
 opened.remove(fd)
def tracked_alarm(seconds):
 audit['alarm'] = seconds
 return original_alarm(seconds)
os.open, os.read, os.close, signal.alarm = tracked_open, tracked_read, tracked_close, tracked_alarm
if fault == 'unsupported': del os.O_NOFOLLOW
try: exec(compile(program, '<emitted-remote-observer>', 'exec'))
finally:
 for fd in opened:
  try: os.fstat(fd); audit['live'] += 1
  except OSError as exc:
   if exc.errno != errno.EBADF: raise
 sys.stderr.write('\\nAUDIT:' + json.dumps(audit))
`;

		beforeEach((context) => {
			root = '';
			audits.length = 0;
			if (process.platform === 'win32') context.skip(true, 'POSIX Python observer requires POSIX');
			const probe = spawnSync(
				'python3',
				[
					'-I',
					'-S',
					'-B',
					'-c',
					'import os, signal; assert hasattr(os, "O_NOFOLLOW") and hasattr(signal, "alarm")',
				],
				{ timeout: 3000 }
			);
			if (probe.error || probe.status !== 0)
				context.skip(true, 'Python 3 descriptor APIs unavailable');
			const parent = path.resolve('tmp');
			fs.mkdirSync(parent, { recursive: true });
			root = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'remote-identity-')));
			transcript = path.join(root, 'transcript');
			alias = path.join(root, 'transcript-alias');
			account = path.join(root, 'account-alias');
			for (const dir of ['account-a', 'account-b', 'pool']) fs.mkdirSync(path.join(root, dir));
			fs.writeFileSync(transcript, 'x');
			fs.writeFileSync(path.join(root, 'replacement'), 'other');
			fs.symlinkSync(transcript, alias);
			fs.symlinkSync(path.join(root, 'account-a'), account);
			fs.symlinkSync(path.join(root, 'pool'), path.join(root, 'account-a/sessions'));
			fault = '';
			inherited = { PATH: process.env.PATH, HOME: root, GROK_HOME: account };
			passwdHome = null;
			deps = depsOk();
			vi.mocked(deps.buildSshArgs).mockImplementation(() => ['inert-fixture-host']);
			vi.mocked(deps.execSsh).mockImplementation(async (_ssh, args) => {
				const result = spawnSync('python3', ['-I', '-S', '-B', '-c', instrument], {
					input: JSON.stringify({ command: args.at(-1), root, fault, passwdHome }),
					env: inherited,
					encoding: 'utf8',
					cwd: root,
					timeout: 3000,
					maxBuffer: 1024 * 1024,
				});
				expect(result.error).toBeUndefined();
				expect(result.signal).toBeNull();
				const marker = result.stderr.lastIndexOf('\nAUDIT:');
				expect(marker).toBeGreaterThanOrEqual(0);
				audits.push({
					...JSON.parse(result.stderr.slice(marker + 7)),
					outputBytes: Buffer.byteLength(result.stdout),
				});
				return {
					stdout: result.stdout,
					stderr: result.stderr.slice(0, marker),
					exitCode: result.status!,
				};
			});
		});
		afterEach(() => {
			if (root) fs.rmSync(root, { recursive: true, force: true });
			for (const audit of audits) {
				expect(audit).toMatchObject({ live: 0, alarm: 25, writes: [] });
				expect(audit.closed).toBe(audit.opened);
			}
		});

		describe('audited Grok launch ownership', () => {
			beforeEach(() => {
				for (const dir of ['.grok', 'passwd-home/.grok', 'account-a/.grok', 'account-b/.grok']) {
					fs.mkdirSync(path.join(root, dir), { recursive: true });
					// Synthetic contents make unexpected access detectable without real account data.
					fs.writeFileSync(path.join(root, dir, 'auth.json'), '{"fixture":"not-a-credential"}');
					fs.writeFileSync(path.join(root, dir, 'chat_history.jsonl'), '{"fixture":"not-a-chat"}');
				}
			});
			afterEach(() => {
				if (!root) return; // The enclosing POSIX prerequisite may skip this case.
				expect(audits).toHaveLength(1);
				expect(audits[0]).toMatchObject({
					fileOpens: [],
					reads: 0,
					bytes: 0,
					opened: 0,
					closed: 0,
					live: 0,
					writes: [],
				});
				expect(deps.execSsh).toHaveBeenCalledTimes(1);
			});

			it.each(
				[undefined, ''].flatMap((home) =>
					[
						{
							label: 'fixture home',
							passwd: 'passwd-home',
							success: true,
							suffix: 'passwd-home/.grok',
						},
						{ label: 'empty passwd home', passwd: '', success: true, suffix: '.grok' },
						{ label: 'missing passwd entry', passwd: null, success: false, suffix: '' },
						{
							label: 'missing passwd directory',
							passwd: 'missing-home',
							success: false,
							suffix: '',
						},
					].map((scenario) => ({ home, ...scenario }))
				)
			)(
				'uses only the stubbed passwd fallback for HOME=$home, $label',
				async ({ home, passwd, success, suffix }) => {
					inherited.HOME = home;
					delete inherited.GROK_HOME;
					passwdHome = passwd ? path.join(root, passwd) : passwd;
					const result = await observePathRemote(root, baseConfig, deps, { env: {} });
					if (success) {
						expect(result).toMatchObject({
							success: true,
							data: {
								account: { canonicalPath: path.join(root, suffix), kind: 'directory' },
								inherited: { HOME: home ?? null, GROK_HOME: null },
								effective: { HOME: home ?? null, GROK_HOME: null },
							},
						});
					} else {
						expect(result).toMatchObject({ success: false, errorCode: 'identity-unavailable' });
						expect(result.data).toBeUndefined();
					}
					expect(audits[0]).toMatchObject({ passwdCalls: 1, mutations: 0 });
				}
			);

			it.each([undefined, ''])(
				'resolves empty passwd home from native process cwd with HOME=%j',
				async (home) => {
					inherited.HOME = home;
					delete inherited.GROK_HOME;
					passwdHome = '';
					const nativeCwd = path.join(root, 'account-a');
					expect(
						await observePathRemote(root, baseConfig, deps, { env: {}, nativeCwd })
					).toMatchObject({
						success: true,
						data: {
							launchCwd: { canonicalPath: root },
							processCwd: { canonicalPath: nativeCwd },
							cwd: { canonicalPath: nativeCwd },
							account: { canonicalPath: path.join(nativeCwd, '.grok') },
						},
					});
					expect(audits[0]).toMatchObject({ passwdCalls: 1, mutations: 0 });
				}
			);

			it.each([undefined, ''])(
				'keeps an explicit account independent of HOME=%j and missing passwd',
				async (home) => {
					inherited.HOME = home;
					const result = await observePathRemote(root, baseConfig, deps, { env: {} });
					expect(result).toMatchObject({
						success: true,
						data: { account: { canonicalPath: path.join(root, 'account-a') } },
					});
					expect(audits[0]).toMatchObject({ passwdCalls: 0, mutations: 0 });
				}
			);

			it.each(['home', 'cwd'] as const)(
				'rejects a %s alias retargeted after initial observation',
				async (scenario) => {
					const link = path.join(root, `${scenario}-alias`);
					fs.symlinkSync(path.join(root, 'account-a'), link);
					inherited.HOME = scenario === 'home' ? link : root;
					inherited.GROK_HOME = scenario === 'home' ? undefined : path.join(root, '.grok');
					fault = scenario;
					const result = await observePathRemote(root, baseConfig, deps, {
						env: {},
						nativeCwd: scenario === 'cwd' ? link : undefined,
					});
					expect(result).toMatchObject({ success: false, errorCode: 'identity-mismatch' });
					expect(result.data).toBeUndefined();
					expect(audits[0]).toMatchObject({ passwdCalls: 0, mutations: 1 });
					expect(fs.realpathSync(link)).toBe(path.join(root, 'account-b'));
				}
			);
		});

		describe('Grok launch environment through the emitted bash wrapper', () => {
			beforeEach(() => {
				inherited = { PATH: process.env.PATH, HOME: root, GROK_HOME: account };
				for (const dir of [
					'.grok',
					'  ',
					'~/literal',
					"account 雪's",
					'alternate/.grok',
					'workspace/step/step',
				])
					fs.mkdirSync(path.join(root, dir), { recursive: true });
				vi.mocked(deps.execSsh).mockImplementation(async (_ssh, args) => {
					const command = args.at(-1)!;
					expect(command).toMatch(/^\/bin\/bash --norc --noprofile -c /);
					expect(command).not.toContain('secret-must-not-travel');
					const result = spawnSync('/bin/bash', ['--norc', '--noprofile', '-c', command], {
						env: inherited,
						cwd: root,
						encoding: 'utf8',
						timeout: 3000,
						maxBuffer: 128 * 1024,
					});
					expect(result.error).toBeUndefined();
					expect(result.signal).toBeNull();
					return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status! };
				});
			});

			it.each([
				['inherited', undefined, 'account-a'],
				['empty', '', '.grok'],
				['whitespace', '  ', '  '],
				['relative', 'account-b', 'account-b'],
				['literal tilde', '~/literal', '~/literal'],
				['quoted Unicode', "account 雪's", "account 雪's"],
			])(
				'observes %s GROK_HOME without rewriting its native meaning',
				async (_label, value, suffix) => {
					const result = await observePathRemote(root, baseConfig, deps, {
						env: { GROK_HOME: value, GROK_AUTH: 'secret-must-not-travel' },
					});
					expect(result).toMatchObject({
						success: true,
						data: {
							account: { canonicalPath: path.join(root, suffix!), kind: 'directory' },
							inherited: { HOME: root, GROK_HOME: account },
							effective: { HOME: root, GROK_HOME: value ?? account },
						},
					});
					expect(deps.execSsh).toHaveBeenCalledTimes(1);
				}
			);

			it.each([undefined, ''])(
				'uses exported HOME after shell cd when GROK_HOME is %j',
				async (value) => {
					delete inherited.GROK_HOME;
					const result = await observePathRemote('~/workspace', baseConfig, deps, {
						env: { HOME: path.join(root, 'alternate'), GROK_HOME: value },
					});
					expect(result).toMatchObject({
						success: true,
						data: {
							launchCwd: { canonicalPath: path.join(root, 'workspace') },
							cwd: { canonicalPath: path.join(root, 'workspace') },
							account: { canonicalPath: path.join(root, 'alternate/.grok') },
							inherited: { HOME: root, GROK_HOME: null },
							effective: { HOME: path.join(root, 'alternate'), GROK_HOME: value ?? null },
						},
					});
				}
			);

			it('resolves relative account from native process cwd and repeats native cwd for the session', async () => {
				const result = await observePathRemote('~/workspace', baseConfig, deps, {
					env: { GROK_HOME: '../../account-b' },
					nativeCwd: 'step',
				});
				expect(result).toMatchObject({
					success: true,
					data: {
						launchCwd: { canonicalPath: path.join(root, 'workspace') },
						processCwd: { canonicalPath: path.join(root, 'workspace/step') },
						cwd: { canonicalPath: path.join(root, 'workspace/step/step') },
						account: { canonicalPath: path.join(root, 'account-b') },
					},
				});
			});

			it('honors explicit account even with unavailable HOME and an absolute native cwd', async () => {
				const result = await observePathRemote(root, baseConfig, deps, {
					env: { HOME: '/absent-fixture-home', GROK_HOME: account },
					nativeCwd: path.join(root, 'workspace'),
				});
				expect(result).toMatchObject({
					success: true,
					data: {
						account: { canonicalPath: path.join(root, 'account-a') },
						processCwd: { canonicalPath: path.join(root, 'workspace') },
						cwd: { canonicalPath: path.join(root, 'workspace') },
					},
				});
			});

			it.each([
				{ env: { GROK_HOME: 'missing-account' } },
				{ env: { GROK_HOME: 'transcript' } },
				{ env: { GROK_HOME: '', HOME: '~/missing-home' } },
				{ env: {}, nativeCwd: '~/workspace' },
				{ env: {}, nativeCwd: '' },
			])(
				'refuses absent/non-directory literal paths without creation or fallback %#',
				async (options) => {
					const before = fs.readdirSync(root, { recursive: true }).sort();
					expect(await observePathRemote(root, baseConfig, deps, options)).toMatchObject({
						success: false,
						errorCode: 'identity-unavailable',
					});
					expect(fs.readdirSync(root, { recursive: true }).sort()).toEqual(before);
					expect(deps.execSsh).toHaveBeenCalledTimes(1);
				}
			);
		});

		it('observes canonical account, sessions and transcript aliases without reading or writing', async () => {
			for (const [logical, physical, kind] of [
				[account, path.join(root, 'account-a'), 'directory'],
				[path.join(account, 'sessions'), path.join(root, 'pool'), 'directory'],
				[alias, transcript, 'file'],
			]) {
				const observed = await observePathRemote(logical, baseConfig, deps);
				const stat = fs.statSync(physical, { bigint: true });
				expect(observed).toEqual({
					success: true,
					data: {
						canonicalPath: physical,
						kind,
						device: String(stat.dev),
						inode: String(stat.ino),
					},
				});
				expect(audits.at(-1)).toMatchObject({ reads: 0, opened: 0 });
			}
		});

		it.each(['missing', 'transcript/child'])(
			'refuses absent/non-directory root %s',
			async (suffix) => {
				expect(await observePathRemote(path.join(root, suffix), baseConfig, deps)).toMatchObject({
					success: false,
					errorCode: 'identity-unavailable',
				});
				expect(audits.at(-1)).toMatchObject({ reads: 0, opened: 0 });
			}
		);

		it.each([
			['replace-before-open', 'identity-mismatch', 0, 1],
			['alias-before', 'identity-mismatch', 0, 1],
			['guard-before', 'identity-mismatch', 0, 1],
			['alias-during', 'identity-mismatch', 2, 1],
			['guard-during', 'identity-mismatch', 2, 1],
			['read-error', undefined, 1, 1],
			['unsupported', 'identity-unavailable', 0, 0],
		] as const)(
			'rejects %s and closes every descriptor',
			async (scenario, errorCode, reads, opened) => {
				const expected = (await observePathRemote(alias, baseConfig, deps)).data!;
				const guard = (await observePathRemote(account, baseConfig, deps)).data!;
				fault = scenario;
				const result = await readFileRemote(alias, baseConfig, deps, {
					maxBytes: 8,
					expectedIdentity: expected,
					expectedPaths: [{ path: account, identity: guard }],
				});
				expect(result).toMatchObject({ success: false, errorCode });
				expect(result.data).toBeUndefined();
				expect(result.observedIdentity).toBeUndefined();
				expect(audits.at(-1)).toMatchObject({ reads, opened, closed: opened, live: 0 });
			}
		);

		it.each([
			{ content: '雪', cap: 3, grow: false, bytes: 3, success: true, reads: 2 },
			{
				content: 'x'.repeat(65537),
				cap: 65537,
				grow: false,
				bytes: 65537,
				success: true,
				reads: 3,
			},
			{ content: '', cap: 1, grow: false, bytes: 0, success: true, reads: 1 },
			{ content: 'four', cap: 3, grow: false, bytes: 0, success: false, reads: 0 },
			{ content: 'x', cap: 8, grow: true, bytes: 3, success: true, reads: 3 },
			{ content: 'x', cap: 1, grow: true, bytes: 2, success: false, reads: 2 },
		])(
			'bounds actual content and sentinel reads %#',
			async ({ content, cap, grow, bytes, success, reads }) => {
				fs.writeFileSync(transcript, content);
				const names = fs.readdirSync(root, { recursive: true }).sort();
				const before = fs.statSync(transcript);
				const expected = (await observePathRemote(alias, baseConfig, deps)).data!;
				fault = grow ? 'grow' : '';
				const result = await readFileRemote(alias, baseConfig, deps, {
					maxBytes: cap,
					expectedIdentity: expected,
				});
				expect(result).toMatchObject({ success, observedIdentity: expected, contentChanged: grow });
				if (success) expect(result.data).toBe(content + (grow ? 'yz' : ''));
				else {
					expect(result.errorCode).toBe('too-large');
					expect(result.data).toBeUndefined();
				}
				const audit = audits.at(-1)!;
				expect(audit).toMatchObject({ bytes, reads, opened: 1, closed: 1 });
				expect(bytes).toBeLessThanOrEqual(cap + 1);
				expect(audit.outputBytes).toBeLessThanOrEqual(100001 + 4 * Math.ceil((cap + 3) / 3));
				expect(audit.requests.every((count) => count <= Math.min(65536, cap + 1))).toBe(true);
				expect(
					audit.flags[0] & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)
				).toBe(0);
				expect(fs.readdirSync(root, { recursive: true }).sort()).toEqual(names);
				expect(fs.readFileSync(transcript, 'utf8')).toBe(content + (grow ? 'yz' : ''));
				if (!grow) expect(fs.statSync(transcript).mtimeMs).toBe(before.mtimeMs);
			}
		);
	});

	describe('readFileRemote', () => {
		afterEach(() => {
			vi.useRealTimers();
			vi.restoreAllMocks();
			try {
				expect(execFileNoThrow).not.toHaveBeenCalled();
			} finally {
				vi.clearAllMocks();
			}
		});

		it.each([undefined, {}, { maxBytes: undefined }])(
			'keeps legacy commands and raw output when the budget is absent: %j',
			async (options) => {
				const stdout = 'not base64: \uFFFD\0\n0\n';
				const deps = createMockDeps({ stdout, stderr: '', exitCode: 0 });
				expect(await readFileRemote('~/project/file.txt', baseConfig, deps, options)).toEqual({
					success: true,
					data: stdout,
				});
				expect(vi.mocked(deps.execSsh).mock.calls[0][1].slice(-1)).toEqual([
					'cat "$HOME/project/file.txt"',
				]);
				expect(deps.execSsh).toHaveBeenCalledTimes(1);
			}
		);

		it.each([0, -1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER, 104857600, 104857601])(
			'rejects invalid byte budget %s before transport or argument construction',
			async (maxBytes) => {
				const deps = depsOk();
				await expect(readFileRemote('/file', baseConfig, deps, { maxBytes })).rejects.toThrow(
					RangeError
				);
				expect(deps.execSsh).not.toHaveBeenCalled();
				expect(deps.buildSshArgs).not.toHaveBeenCalled();
			}
		);

		it.each([
			['', 1],
			['a', 1],
			['abc', 3],
			['abc', 4],
			['é', 2],
			['雪', 3],
			['😀', 4],
			['\uFFFD', 3],
			['\uFEFF\0\r\n0\n255\n', 14],
			['a'.repeat(65535) + '😀', 65539],
			['small', 104857599],
		] as const)('round-trips bounded UTF-8 case %#', async (content, maxBytes) => {
			const deps = depsOk(Buffer.from(content + '\n0').toString('base64'));
			expect(await readFileRemote('/file', baseConfig, deps, { maxBytes })).toEqual({
				success: true,
				data: content,
			});
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
		});

		it.each(['\n', '\r\n'])(
			'accepts base64 line wrapping %j across Unicode bytes',
			async (newline) => {
				const content = 'x'.repeat(56) + '😀雪\uFFFD\n0\n';
				const encoded = Buffer.from(content + '\n0').toString('base64');
				const deps = depsOk(encoded.match(/.{1,76}/g)!.join(newline) + newline);
				expect(
					await readFileRemote('/file', baseConfig, deps, { maxBytes: Buffer.byteLength(content) })
				).toEqual({ success: true, data: content });
			}
		);

		it.each([
			[0xf0, 0x90, 0x80], // Same byte count after lossy decoding: must inspect original bytes.
			[0x80],
			[0xc0, 0xaf],
			[0xed, 0xa0, 0x80],
			[0xf4, 0x90, 0x80, 0x80],
			[0xe2, 0x82],
		])('rejects malformed UTF-8 case %# without returning replacement text', async (...bytes) => {
			const deps = depsOk(Buffer.from([...bytes, 0x0a, 0x30]).toString('base64'));
			expect(await readFileRemote('/file', baseConfig, deps, { maxBytes: bytes.length })).toEqual({
				success: false,
				error: 'File is not valid UTF-8: /file',
				errorCode: 'invalid-encoding',
			});
		});

		it.each([
			{ bytes: Buffer.from('abcd'), maxBytes: 3 },
			// The sentinel cuts through an emoji; overflow takes precedence over encoding.
			{ bytes: Buffer.from([0x61, 0xf0, 0x9f]), maxBytes: 2 },
			// An oversized peer response is rejected before decoding its allocation.
			{ bytes: Buffer.alloc(1024, 0x61), maxBytes: 3 },
		])('rejects sentinel or transport overflow case %#', async ({ bytes, maxBytes }) => {
			const deps = depsOk(Buffer.concat([bytes, Buffer.from('\n0')]).toString('base64'));
			expect(await readFileRemote('/file', baseConfig, deps, { maxBytes })).toEqual({
				success: false,
				error: `File exceeds the ${maxBytes} byte read limit: /file`,
				errorCode: 'too-large',
			});
		});

		it('keeps a growing remote file bounded to one sentinel without rereading', async () => {
			const deps = depsOk();
			const grownFile = Buffer.alloc(1024 * 1024, 0x61);
			vi.mocked(deps.execSsh).mockImplementation(async (_ssh, args) => {
				const command = args[args.length - 1];
				expect(command).toContain("head -c 5 < '/file'");
				const requested = Number(command.match(/head -c (\d+) </)![1]);
				return {
					stdout: Buffer.concat([grownFile.subarray(0, requested), Buffer.from('\n0')]).toString(
						'base64'
					),
					stderr: '',
					exitCode: 0,
				};
			});
			expect(await readFileRemote('/file', baseConfig, deps, { maxBytes: 4 })).toMatchObject({
				success: false,
				errorCode: 'too-large',
			});
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
		});

		it.each(['!', 'YQ=', 'YQ===', '=YQ=', 'Y Q=', 'YQ-_', 'YQ==\t'])(
			'rejects malformed base64 %j',
			async (stdout) => {
				const deps = createMockDeps({ stdout, stderr: '', exitCode: 0 });
				expect(await readFileRemote('/file', baseConfig, deps, { maxBytes: 16 })).toEqual({
					success: false,
					error: 'Invalid base64 file response: /file',
				});
			}
		);

		it.each([
			'',
			'body',
			'body\n',
			'body\n00',
			'body\n-1',
			'body\n256',
			'body\n1000',
			'body\nx',
			'body\n0\n',
			'body\n0\r',
		])('rejects missing or malformed head status %j', async (frame) => {
			const deps = depsOk(Buffer.from(frame).toString('base64'));
			expect(await readFileRemote('/file', baseConfig, deps, { maxBytes: 16 })).toEqual({
				success: false,
				error: 'Missing remote file read status: /file',
			});
		});

		it.each([
			['~', '"$HOME"'],
			['~/account 雪/file', '"$HOME/account 雪/file"'],
			['~/a "quote"/$value', '"$HOME/a \\"quote\\"/\\$value"'],
			['$HOME/account space/file', '"$HOME/account space/file"'],
			["/account's/file", "'/account'\\''s/file'"],
			['-n', "'-n'"],
			['/space dir/$value;$(whoami)`id`\nfile', "'/space dir/$value;$(whoami)`id`\nfile'"],
		])(
			'guards and escapes remote path %j before bounded redirection',
			async (filePath, escaped) => {
				const deps = depsOk('eAow');
				// Fixed wire fixture is x + newline + status 0, independent of command assembly.
				expect(await readFileRemote(filePath, baseConfig, deps, { maxBytes: 1 })).toEqual({
					success: true,
					data: 'x',
				});
				expect(vi.mocked(deps.execSsh).mock.calls[0]).toEqual([
					'ssh',
					[
						'-i',
						'/home/user/.ssh/id_ed25519',
						'-o',
						'BatchMode=yes',
						'-p',
						'22',
						'testuser@dev.example.com',
						`if test -f ${escaped}; then { head -c 2 < ${escaped}; printf '\\n%s' "$?"; } | base64; else echo 'File not found or not a regular file' >&2; exit 1; fi`,
					],
					undefined,
				]);
				expect(deps.buildSshArgs).toHaveBeenCalledWith(baseConfig);
			}
		);

		it.each(['directory', 'fifo', 'device', 'missing', 'dangling-symlink'])(
			'discloses a rejected %s path with no partial content',
			async (kind) => {
				const deps = depsFail('File not found or not a regular file\n');
				expect(
					await readFileRemote(`/fixture/${kind}`, baseConfig, deps, { maxBytes: 16 })
				).toEqual({
					success: false,
					error: 'File not found or not a regular file\n',
				});
				expect(deps.execSsh).toHaveBeenCalledTimes(1);
			}
		);

		it.each([
			['head: No such file or directory', 'File not found: /file'],
			['head: Permission denied', 'Permission denied: /file'],
			['head: Is a directory', 'Path is a directory: /file'],
			['head: Input/output error', 'head: Input/output error'],
			['', 'Failed to read file: /file'],
		])(
			'preserves read failure %j even after partial bytes and successful base64',
			async (stderr, error) => {
				for (const status of [1, 255]) {
					const deps = createMockDeps({
						stdout: Buffer.from(`partial\n${status}`).toString('base64'),
						stderr,
						exitCode: 0,
					});
					expect(await readFileRemote('/file', baseConfig, deps, { maxBytes: 16 })).toEqual({
						success: false,
						error,
					});
					expect(deps.execSsh).toHaveBeenCalledTimes(1);
				}
			}
		);

		it.each([
			[1, 'head: Permission denied', 'Permission denied: /file'],
			[1, 'head: No such file or directory', 'File not found: /file'],
			[127, 'base64: command not found', 'base64: command not found'],
			// Exit 255 is ssh's own failure, so it reads as an unreachable host.
			[255, 'Permission denied (publickey).', null],
		] as const)('does not decode stdout on outer exit %s: %s', async (exitCode, stderr, error) => {
			const deps = createMockDeps({ stdout: 'eAow', stderr, exitCode });
			expect(await readFileRemote('/file', baseConfig, deps, { maxBytes: 16 })).toEqual({
				success: false,
				error: error ?? viaSsh(exitCode, stderr),
			});
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
		});

		it.each([undefined, { maxBytes: 16 }])(
			'classifies max-buffer failure only for bounded reads: %j',
			async (options) => {
				const deps = createMockDeps({
					stdout: 'eAow',
					stderr: 'stdout maxBuffer length exceeded',
					exitCode: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
				});
				expect(await readFileRemote('/file', baseConfig, deps, options)).toEqual(
					options
						? {
								success: false,
								error: 'File exceeds the 16 byte read limit: /file',
								errorCode: 'too-large',
							}
						: { success: false, error: 'stdout maxBuffer length exceeded' }
				);
				expect(deps.execSsh).toHaveBeenCalledTimes(1);
			}
		);

		it.each([true, false])(
			'bounds disconnect retries and discards failed output (recovers: %s)',
			async (recovers) => {
				vi.useFakeTimers();
				const deps = depsFail('Connection reset by peer', 255, 'cGFydGlhbAow');
				vi.mocked(deps.buildSshArgs).mockImplementation(() => ['testuser@dev.example.com']);
				if (recovers)
					vi.mocked(deps.execSsh)
						.mockResolvedValueOnce({
							stdout: 'cGFydGlhbAow',
							stderr: 'Connection reset by peer',
							exitCode: 255,
						})
						.mockResolvedValue({ stdout: 'eAow', stderr: '', exitCode: 0 });
				const pending = readFileRemote('/file', baseConfig, deps, { maxBytes: 16 });
				await vi.runAllTimersAsync();
				expect(await pending).toEqual(
					recovers
						? { success: true, data: 'x' }
						: { success: false, error: viaSsh(255, 'Connection reset by peer') }
				);
				expect(deps.execSsh).toHaveBeenCalledTimes(recovers ? 2 : 4);
				const calls = vi.mocked(deps.execSsh).mock.calls;
				for (const call of calls) expect(call).toEqual(calls[0]);
				expect(vi.getTimerCount()).toBe(0);
			}
		);

		it('propagates unexpected transport exceptions without falling back to a real read', async () => {
			const fault = new Error('inert transport fault');
			const deps = depsOk();
			vi.mocked(deps.execSsh).mockRejectedValue(fault);
			await expect(readFileRemote('/file', baseConfig, deps, { maxBytes: 16 })).rejects.toBe(fault);
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
		});

		it('returns file contents successfully', async () => {
			const deps = depsOk('# README\n\nThis is my project.\n');

			const result = await readFileRemote('/project/README.md', baseConfig, deps);

			expect(result.success).toBe(true);
			expect(result.data).toBe('# README\n\nThis is my project.\n');
		});

		it('handles file not found error', async () => {
			const deps = depsFail('cat: /missing.txt: No such file or directory');

			const result = await readFileRemote('/missing.txt', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('File not found');
		});

		it('handles permission denied error', async () => {
			const deps = depsFail('cat: /etc/shadow: Permission denied');

			const result = await readFileRemote('/etc/shadow', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Permission denied');
		});

		it('handles reading directory error', async () => {
			const deps = depsFail('cat: /etc/: Is a directory');

			const result = await readFileRemote('/etc/', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('is a directory');
		});

		it('handles empty file', async () => {
			const deps = depsOk();

			const result = await readFileRemote('/empty.txt', baseConfig, deps);

			expect(result.success).toBe(true);
			expect(result.data).toBe('');
		});

		it('preserves binary-safe content (within UTF-8)', async () => {
			const deps = depsOk('Line 1\nLine 2\r\nLine 3\tTabbed');

			const result = await readFileRemote('/file.txt', baseConfig, deps);

			expect(result.success).toBe(true);
			expect(result.data).toBe('Line 1\nLine 2\r\nLine 3\tTabbed');
		});
	});

	describe('readBinaryFileRemoteAsBase64', () => {
		it('runs base64 on the remote and returns a whitespace-free payload', async () => {
			// GNU base64 wraps at 76 cols; the result must be stripped to one line.
			const deps = depsOk('iVBORw0KGgoAAAANSUhEUg\nAAAAEAAAABCAQAAAC1\nHAwCAAAAC0lEQVR42mNk\n');

			const result = await readBinaryFileRemoteAsBase64('/project/logo.png', baseConfig, deps);

			expect(result.success).toBe(true);
			expect(result.data).toBe('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk');
			// Must invoke `base64`, not `cat` (which would mangle binary bytes). The
			// remote command is the last element of the ssh args array. The file must
			// be fed via stdin redirect (`base64 < file`), not a positional path -
			// BSD/macOS `base64` rejects a positional argument.
			const sshArgs = (deps.execSsh as any).mock.calls[0][1] as string[];
			expect(sshArgs[sshArgs.length - 1]).toContain('base64 < ');
		});

		it('maps a missing remote image to a file-not-found error', async () => {
			const deps = depsFail('base64: /missing.png: No such file or directory');

			const result = await readBinaryFileRemoteAsBase64('/missing.png', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('File not found');
		});
	});

	describe('readBinaryFileBlockRemoteAsBase64', () => {
		it('seeks with dd by block index rather than reading and discarding', async () => {
			const deps = depsOk('YWJj\n');

			const result = await readBinaryFileBlockRemoteAsBase64(
				'/data/events.parquet',
				baseConfig,
				7,
				4194304,
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data).toBe('YWJj');

			const sshArgs = (deps.execSsh as any).mock.calls[0][1] as string[];
			const remoteCommand = sshArgs[sshArgs.length - 1];
			// `bs`/`skip` is what makes this a seek: dd jumps to block*size
			// instead of streaming past the earlier bytes. `count=1` keeps the
			// read to exactly one block.
			expect(remoteCommand).toContain('bs=4194304');
			expect(remoteCommand).toContain('skip=7');
			expect(remoteCommand).toContain('count=1');
			expect(remoteCommand).toContain('| base64');
			// dd writes its summary to stderr; without this it looks like failure.
			expect(remoteCommand).toContain('2>/dev/null');
		});

		it('strips the line wrapping GNU base64 adds', async () => {
			const deps = depsOk('aVBO\nRw0K\nGgoA\n');

			const result = await readBinaryFileBlockRemoteAsBase64(
				'/f.parquet',
				baseConfig,
				0,
				1024,
				deps
			);

			expect(result.data).toBe('aVBORw0KGgoA');
		});

		it('returns empty data past EOF instead of erroring', async () => {
			// dd past the end exits 0 with nothing on stdout. The caller uses
			// that to detect a file that shrank mid-transfer.
			const deps = depsOk();

			const result = await readBinaryFileBlockRemoteAsBase64(
				'/f.parquet',
				baseConfig,
				99,
				1024,
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data).toBe('');
		});

		it('maps a missing file to a file-not-found error', async () => {
			const deps = depsFail('dd: /missing.parquet: No such file or directory');

			const result = await readBinaryFileBlockRemoteAsBase64(
				'/missing.parquet',
				baseConfig,
				0,
				1024,
				deps
			);

			expect(result.success).toBe(false);
			expect(result.error).toContain('File not found');
		});

		it('rejects a nonsensical block index or size without touching the network', async () => {
			const deps = depsOk();

			expect(
				(await readBinaryFileBlockRemoteAsBase64('/f', baseConfig, -1, 1024, deps)).success
			).toBe(false);
			expect((await readBinaryFileBlockRemoteAsBase64('/f', baseConfig, 0, 0, deps)).success).toBe(
				false
			);
			expect(
				(await readBinaryFileBlockRemoteAsBase64('/f', baseConfig, 1.5, 1024, deps)).success
			).toBe(false);
			expect(deps.execSsh).not.toHaveBeenCalled();
		});
	});

	describe('readFileTailRemote', () => {
		it('reads the whole file from offset 0 (tail -c +1)', async () => {
			const deps = depsOk('a\nb\nc\n');

			const result = await readFileTailRemote('/log/events.jsonl', baseConfig, 0, deps);

			expect(result.success).toBe(true);
			expect(result.data).toBe('a\nb\nc\n');
			const cmd = (deps.execSsh as any).mock.calls[0][1].at(-1);
			// tail -c +N is 1-indexed, so skipping 0 bytes starts at byte 1.
			expect(cmd).toMatch(/tail -c \+1 /);
		});

		it('starts at offset+1 so already-consumed bytes are skipped', async () => {
			const deps = depsOk('new tail\n');

			const result = await readFileTailRemote('/log/events.jsonl', baseConfig, 42, deps);

			expect(result.success).toBe(true);
			expect(result.data).toBe('new tail\n');
			const cmd = (deps.execSsh as any).mock.calls[0][1].at(-1);
			expect(cmd).toMatch(/tail -c \+43 /);
		});

		it('floors and clamps a fractional or negative offset', async () => {
			const deps = depsOk();

			await readFileTailRemote('/log/events.jsonl', baseConfig, 10.9, deps);
			expect((deps.execSsh as any).mock.calls[0][1].at(-1)).toMatch(/tail -c \+11 /);

			const deps2 = depsOk();
			await readFileTailRemote('/log/events.jsonl', baseConfig, -5, deps2);
			expect((deps2.execSsh as any).mock.calls[0][1].at(-1)).toMatch(/tail -c \+1 /);
		});

		it('shell-escapes the remote path', async () => {
			const deps = depsOk();

			await readFileTailRemote("/log/with spaces/events'.jsonl", baseConfig, 0, deps);

			const cmd = (deps.execSsh as any).mock.calls[0][1].at(-1);
			expect(cmd).toContain("'/log/with spaces/events'\\''.jsonl'");
		});

		it('maps a missing file to a "File not found" error', async () => {
			const deps = depsFail('tail: cannot open /gone.jsonl: No such file or directory');

			const result = await readFileTailRemote('/gone.jsonl', baseConfig, 0, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('File not found');
		});

		it('returns an empty string when nothing new is past the offset', async () => {
			const deps = depsOk();

			const result = await readFileTailRemote('/log/events.jsonl', baseConfig, 100, deps);

			expect(result.success).toBe(true);
			expect(result.data).toBe('');
		});
	});

	describe('statRemote', () => {
		it.each<[string, string, string, { size: number; isDirectory: boolean; mtime: number }]>([
			[
				'parses GNU stat output for regular file',
				'/project/package.json',
				'1234\nregular file\n1703836800\n',
				{ size: 1234, isDirectory: false, mtime: 1703836800000 },
			],
			[
				'parses GNU stat output for directory',
				'/project/src',
				'4096\ndirectory\n1703836800\n',
				{ size: 4096, isDirectory: true, mtime: 1703836800000 },
			],
			[
				'parses BSD stat output format',
				'/project/file.txt',
				'5678\nRegular File\n1703836800\n',
				{ size: 5678, isDirectory: false, mtime: 1703836800000 },
			],
		])('%s', async (_label, p, stdout, expected) => {
			const result = await statRemote(p, baseConfig, depsOk(stdout));
			expect(result.success).toBe(true);
			expect(result.data).toEqual(expected);
		});

		it.each<[string, string, RemoteFsDeps, string]>([
			[
				'handles file not found',
				'/missing',
				depsFail("stat: cannot stat '/missing': No such file or directory"),
				'not found',
			],
			[
				'handles permission denied',
				'/protected',
				depsFail("stat: cannot stat '/protected': Permission denied"),
				'Permission denied',
			],
			['handles invalid output format', '/file', depsOk('invalid\n'), 'Invalid stat output'],
			[
				'handles non-numeric values in output',
				'/file',
				depsOk('notanumber\nregular file\nalsonotanumber\n'),
				'Failed to parse stat output',
			],
		])('%s', async (_label, p, deps, expectedErr) => {
			const result = await statRemote(p, baseConfig, deps);
			expect(result.success).toBe(false);
			expect(result.error).toContain(expectedErr);
		});
	});

	describe('lstatRemote', () => {
		it.each([
			['GNU file', 'G|42|81ed|1703836800\n', 'file', 0o100755, false],
			['BSD file', 'B|42|100644|1703836800\n', 'file', 0o100644, false],
			['GNU directory', 'G|42|41c0|1703836800\n', 'directory', 0o40700, true],
			['BSD directory', 'B|42|40755|1703836800\n', 'directory', 0o40755, true],
			['GNU symlink', 'G|42|a1ff|1703836800\n', 'symlink', 0o120777, false],
			['BSD symlink', 'B|42|120755|1703836800\n', 'symlink', 0o120755, false],
			['GNU FIFO', 'G|42|1180|1703836800\n', 'other', 0o10600, false],
		])('parses %s without following links', async (_label, stdout, type, mode, isDirectory) => {
			const deps = createMockDeps({ stdout: String(stdout), stderr: '', exitCode: 0 });
			const filePath = "/home/a user's folder/link";
			expect(await lstatRemote(filePath, baseConfig, deps)).toEqual({
				success: true,
				data: { size: 42, type, mode, isDirectory, mtime: 1703836800000 },
			});
			const command = vi.mocked(deps.execSsh).mock.calls[0][1].at(-1)!;
			expect(command).toContain(shellEscapeRemotePath(filePath));
			expect(command).toContain('G|%s|%f|%Y');
			expect(command).toContain('B|%z|%p|%m');
			expect(command).not.toContain('stat -L');
			expect(command).not.toContain("$'");
		});

		it.each(['', 'G|12|81ed', 'G|oops|81ed|1', 'B|12|100888|1', 'G|1|fffff|1', 'G|1|81ed|no'])(
			'rejects malformed metadata %j',
			async (stdout) => {
				const deps = createMockDeps({ stdout, stderr: '', exitCode: 0 });
				expect(await lstatRemote('/file', baseConfig, deps)).toEqual({
					success: false,
					error: 'Invalid lstat output for: /file',
				});
			}
		);

		it('preserves transport and filesystem errors', async () => {
			const deps = createMockDeps({ stdout: '', stderr: 'Permission denied', exitCode: 1 });
			expect(await lstatRemote('/private', baseConfig, deps)).toEqual({
				success: false,
				error: 'Permission denied',
			});
		});
	});

	describe('realpathRemote', () => {
		it('uses remote home expansion and preserves whitespace in the resolved path', async () => {
			const deps = createMockDeps({
				stdout: '/remote/a folder/ name \n\n',
				stderr: '',
				exitCode: 0,
			});
			expect(await realpathRemote("~/a user's folder/link", baseConfig, deps)).toEqual({
				success: true,
				data: '/remote/a folder/ name \n',
			});
			const command = vi.mocked(deps.execSsh).mock.calls[0][1].at(-1)!;
			expect(command).toContain(shellEscapeRemotePath("~/a user's folder/link"));
			expect(command).toContain('command -v realpath');
			expect(command).toContain('readlink -f / >/dev/null 2>&1');
			expect(command).toContain('readlink -f -- "$1"');
		});

		it('reports the missing realpath/readlink capability clearly', async () => {
			const error = 'Remote path resolution requires realpath or readlink with -f support';
			const deps = createMockDeps({ stdout: '', stderr: error, exitCode: 127 });
			expect(await realpathRemote('/project', baseConfig, deps)).toEqual({ success: false, error });
			expect(vi.mocked(deps.execSsh).mock.calls[0][1].at(-1)).toContain(error);
		});

		it('does not accept a path from a failed command', async () => {
			const deps = createMockDeps({ stdout: '/partial', stderr: 'No such file', exitCode: 1 });
			expect(await realpathRemote('/missing/link', baseConfig, deps)).toEqual({
				success: false,
				error: 'No such file',
			});
		});

		it.each(['', 'relative/path\n'])('rejects invalid resolved output %j', async (stdout) => {
			const deps = createMockDeps({ stdout, stderr: '', exitCode: 0 });
			expect((await realpathRemote('/file', baseConfig, deps)).success).toBe(false);
		});
	});

	describe('readlinkRemote', () => {
		it('preserves a dangling relative target and escapes the link path', async () => {
			const deps = createMockDeps({ stdout: '../missing/ target \n\n', stderr: '', exitCode: 0 });
			const filePath = "/home/a user's folder/link";
			expect(await readlinkRemote(filePath, baseConfig, deps)).toEqual({
				success: true,
				data: '../missing/ target \n',
			});
			expect(vi.mocked(deps.execSsh).mock.calls[0][1].at(-1)).toBe(
				`readlink -- ${shellEscapeRemotePath(filePath)}`
			);
		});

		it('reports failure for non-links even when readlink supplies no stderr', async () => {
			const deps = createMockDeps({ stdout: '', stderr: '', exitCode: 1 });
			expect(await readlinkRemote('/file', baseConfig, deps)).toEqual({
				success: false,
				error: 'Failed to read symbolic link: /file',
			});
		});
	});

	describe('symlinkRemote', () => {
		it('escapes both paths and refuses to follow an existing destination link', async () => {
			const deps = createMockDeps({ stdout: '', stderr: '', exitCode: 0 });
			const target = "../a user's folder/target";
			const link = '~/a "quoted" folder/link';
			expect(await symlinkRemote(target, link, baseConfig, deps)).toEqual({ success: true });
			const command = vi.mocked(deps.execSsh).mock.calls[0][1].at(-1)!;
			expect(command).toContain(shellEscapeRemotePath(target));
			expect(command).toContain(shellEscapeRemotePath(link));
			expect(command).toContain('[ -e "$2" ] || [ -L "$2" ]');
			expect(command).toContain('ln -sT');
			expect(command).toContain('ln -sh');
			expect(command).not.toContain('ln -sf');
		});

		it('reports an existing path separately from permission failures', async () => {
			const deps = createMockDeps({ stdout: '', stderr: '', exitCode: 73 });
			expect(await symlinkRemote('../target', '/link', baseConfig, deps)).toEqual({
				success: false,
				code: 'EEXIST',
				error: 'Path already exists: /link',
			});
			vi.mocked(deps.execSsh).mockResolvedValue({
				stdout: '',
				stderr: 'Permission denied',
				exitCode: 1,
			});
			expect(await symlinkRemote('../target', '/link', baseConfig, deps)).toEqual({
				success: false,
				error: 'Permission denied',
			});
		});
	});

	describe('listDirWithStatsRemote', () => {
		it('parses pipe-separated stat output into entries with ms-resolution mtime', async () => {
			const deps = depsOk(
				'56943|1776365005|0196d5fb.jsonl\n' +
					'524327|1776179531|019e42cb.jsonl\n' +
					'1024|1776000000|partial.jsonl\n'
			);

			const result = await listDirWithStatsRemote(
				'/remote/project/sessions',
				baseConfig,
				{ nameSuffix: '.jsonl' },
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data).toEqual([
				{ name: '0196d5fb.jsonl', size: 56943, mtime: 1776365005000 },
				{ name: '019e42cb.jsonl', size: 524327, mtime: 1776179531000 },
				{ name: 'partial.jsonl', size: 1024, mtime: 1776000000000 },
			]);
		});

		it('issues exactly one SSH call for a dir with many files', async () => {
			// Simulate 300 session files coming back in a single stat response - the
			// key property that separates this implementation from the previous
			// per-file stat fan-out that tripped OpenSSH MaxStartups.
			const lines: string[] = [];
			for (let i = 0; i < 300; i++) {
				lines.push(`${1000 + i}|${1_776_000_000 + i}|session-${i}.jsonl`);
			}
			const deps = depsOk(lines.join('\n') + '\n');

			const result = await listDirWithStatsRemote(
				'/remote/sessions',
				baseConfig,
				{ nameSuffix: '.jsonl' },
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data).toHaveLength(300);
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
		});

		it('applies the nameSuffix filter to the remote glob', async () => {
			const deps = depsOk();

			await listDirWithStatsRemote('/remote/sessions', baseConfig, { nameSuffix: '.jsonl' }, deps);

			const remoteCommand = lastRemoteCmd(deps);
			expect(remoteCommand).toContain('*.jsonl');
		});

		it('falls back to matching all files when nameSuffix is not provided', async () => {
			const deps = depsOk();

			await listDirWithStatsRemote('/remote/sessions', baseConfig, undefined, deps);

			const remoteCommand = lastRemoteCmd(deps);
			// Glob is just `*` (no suffix) and the command should not contain
			// a stray `*.` token that would restrict matches.
			expect(remoteCommand).toMatch(/\s\*\s/);
		});

		it('returns an empty array when the remote directory is missing', async () => {
			// The shell wrapper uses `cd ... || exit 0`, so the command exits cleanly
			// with no output when the directory doesn't exist.
			const deps = depsOk();

			const result = await listDirWithStatsRemote('/nonexistent', baseConfig, undefined, deps);

			expect(result.success).toBe(true);
			expect(result.data).toEqual([]);
		});

		it('skips malformed lines instead of failing the whole listing', async () => {
			const deps = createMockDeps({
				// Middle line is junk; the other two must still come through.
				stdout: '100|1000|good.jsonl\ngarbage-line\n200|2000|also-good.jsonl\n',
				stderr: '',
				exitCode: 0,
			});

			const result = await listDirWithStatsRemote(
				'/remote',
				baseConfig,
				{ nameSuffix: '.jsonl' },
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data).toEqual([
				{ name: 'good.jsonl', size: 100, mtime: 1000000 },
				{ name: 'also-good.jsonl', size: 200, mtime: 2000000 },
			]);
		});

		it('preserves pipe characters that appear inside a filename', async () => {
			// Names are split on only the first two `|` separators so a pipe in
			// the filename itself does not corrupt the entry.
			const deps = depsOk('42|1700|weird|name.jsonl\n');

			const result = await listDirWithStatsRemote(
				'/remote',
				baseConfig,
				{ nameSuffix: '.jsonl' },
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data).toEqual([{ name: 'weird|name.jsonl', size: 42, mtime: 1700000 }]);
		});

		it('returns an error result when the SSH command itself fails', async () => {
			const deps = depsFail('ssh: connection refused', 255);

			const result = await listDirWithStatsRemote(
				'/remote',
				baseConfig,
				{ nameSuffix: '.jsonl' },
				deps
			);

			expect(result.success).toBe(false);
			expect(result.error).toBe(
				'Unable to connect to "Test Remote" over SSH. Connection refused. Check host and port.'
			);
		});

		it('expands a home-relative path via $HOME so the cd lands in the right directory', async () => {
			// Regression: shellEscape() single-quotes the path, which prevents
			// tilde expansion and silently sends the stat loop to the wrong
			// cwd - the bug that broke Claude/Copilot remote session listing.
			const deps = depsOk();

			await listDirWithStatsRemote(
				'~/.claude/projects',
				baseConfig,
				{ nameSuffix: '.jsonl' },
				deps
			);

			const remoteCommand = lastRemoteCmd(deps);
			expect(remoteCommand).toContain('cd "$HOME/.claude/projects"');
			expect(remoteCommand).not.toContain("cd '~/");
		});

		it('filters to regular files after following symlinks so directories named *.jsonl are excluded', async () => {
			const deps = depsOk('128|1776000000|real.jsonl\n');

			const result = await listDirWithStatsRemote(
				'/remote/sessions',
				baseConfig,
				{ nameSuffix: '.jsonl' },
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data).toEqual([{ name: 'real.jsonl', size: 128, mtime: 1776000000000 }]);
			const remoteCommand = lastRemoteCmd(deps);
			expect(remoteCommand).toContain('[ -f "$__f" ]');
			expect(remoteCommand).toContain('stat -L');
		});
	});

	describe('compressFolderUniqueRemote', () => {
		it('resolves parent to absolute path before probing and guards cd/zip before printing marker', async () => {
			const deps = depsOk('__MAESTRO_ZIP_DEST__\n/home/user/sub/folder-1.zip\n');

			const result = await compressFolderUniqueRemote('sub/folder', baseConfig, deps);

			expect(result).toEqual({
				success: true,
				data: { path: '/home/user/sub/folder-1.zip', name: 'folder-1.zip' },
			});
			const cmd = lastRemoteCmd(deps);
			expect(cmd).toContain("parent_abs=$(cd -- 'sub' && pwd) || exit $?");
			expect(cmd).toContain(
				'{ cd -- "$parent_abs" && zip -r -q -y "$dest" "$name" >/dev/null; } || exit $?'
			);
			expect(cmd.indexOf('|| exit $?')).toBeLessThan(cmd.indexOf('__MAESTRO_ZIP_DEST__'));
		});

		it('reports failure when zip is missing (exit 127) instead of succeeding', async () => {
			const deps = depsFail('sh: zip: command not found', 127);

			const result = await compressFolderUniqueRemote('/remote/project/docs', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('zip');
		});
	});

	describe('readFileFirstLineRemote', () => {
		it('reads a bounded first line via dd | head so files >64 KiB succeed', async () => {
			const deps = depsOk('{"type":"session_meta","payload":{"id":"legacy-1"}}\n');

			const result = await readFileFirstLineRemote(
				'~/.codex/sessions/2026/01/01/legacy.jsonl',
				baseConfig,
				65536,
				deps
			);

			expect(result).toEqual({
				success: true,
				data: '{"type":"session_meta","payload":{"id":"legacy-1"}}',
			});
			const cmd = lastRemoteCmd(deps);
			expect(cmd).toContain('dd if=');
			expect(cmd).toContain('bs=65536 count=1');
			expect(cmd).toContain('head -n 1');
		});

		it('returns failure when remote file does not exist or is unreadable', async () => {
			const deps = depsFail('', 1);

			const result = await readFileFirstLineRemote(
				'/remote/missing.jsonl',
				baseConfig,
				65536,
				deps
			);

			expect(result.success).toBe(false);
		});
	});

	describe('bulkStatFileInSubdirsRemote', () => {
		it('returns one entry per matching subdirectory file with size + mtime', async () => {
			const deps = depsOk(
				'1024|1700000000|sess-a/events.jsonl\n' +
					'2048|1700000010|sess-b/events.jsonl\n' +
					'4096|1700000020|sess-c/events.jsonl\n'
			);

			const result = await bulkStatFileInSubdirsRemote(
				'/remote/sessions',
				'events.jsonl',
				baseConfig,
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data).toEqual([
				{ name: 'sess-a', size: 1024, mtime: 1700000000000 },
				{ name: 'sess-b', size: 2048, mtime: 1700000010000 },
				{ name: 'sess-c', size: 4096, mtime: 1700000020000 },
			]);
		});

		it('issues exactly one SSH call regardless of subdirectory count', async () => {
			const lines: string[] = [];
			for (let i = 0; i < 200; i++) {
				lines.push(`${1000 + i}|${1_700_000_000 + i}|sess-${i}/events.jsonl`);
			}
			const deps = depsOk(lines.join('\n') + '\n');

			const result = await bulkStatFileInSubdirsRemote(
				'/remote/sessions',
				'events.jsonl',
				baseConfig,
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data).toHaveLength(200);
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
		});

		it('expands a home-relative parentDir via $HOME so the cd lands in the right directory', async () => {
			// Regression: same single-quote tilde bug as listDirWithStatsRemote.
			// `~/.copilot/session-state` must turn into `cd "$HOME/.copilot/session-state"`.
			const deps = depsOk();

			await bulkStatFileInSubdirsRemote(
				'~/.copilot/session-state',
				'events.jsonl',
				baseConfig,
				deps
			);

			const remoteCommand = lastRemoteCmd(deps);
			expect(remoteCommand).toContain('cd "$HOME/.copilot/session-state"');
			expect(remoteCommand).not.toContain("cd '~/");
		});

		it('rejects fileNames containing shell metacharacters to prevent injection', async () => {
			const deps = depsOk();

			const result = await bulkStatFileInSubdirsRemote(
				'/remote/sessions',
				'events.jsonl; rm -rf /',
				baseConfig,
				deps
			);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Refusing unsafe fileName');
			// The command must never reach SSH.
			expect(deps.execSsh).not.toHaveBeenCalled();
		});

		it('drops rows that do not end with the requested fileName suffix', async () => {
			// Defensive: if stat ever returns an unexpected line shape, we skip
			// it instead of producing a session id that's actually a sibling path.
			const deps = depsOk(
				'100|1000|sess-good/events.jsonl\n' +
					'200|2000|something-else/other.txt\n' +
					'300|3000|sess-also-good/events.jsonl\n'
			);

			const result = await bulkStatFileInSubdirsRemote(
				'/remote/sessions',
				'events.jsonl',
				baseConfig,
				deps
			);

			expect(result.success).toBe(true);
			expect(result.data?.map((d: { name: string }) => d.name)).toEqual([
				'sess-good',
				'sess-also-good',
			]);
		});
	});

	describe('findAncestorWithDirRemote', () => {
		it('returns the ancestor the remote loop printed', async () => {
			const deps = depsOk('/home/u/vault');

			const result = await findAncestorWithDirRemote(
				'/home/u/vault/notes',
				'.obsidian',
				baseConfig,
				deps
			);

			expect(result).toEqual({ success: true, data: '/home/u/vault' });
		});

		it('walks every ancestor in ONE ssh command', async () => {
			const deps = depsOk();

			await findAncestorWithDirRemote('/home/u/vault/notes', '.obsidian', baseConfig, deps);

			expect(deps.execSsh).toHaveBeenCalledTimes(1);
			const remoteCommand = (deps.execSsh as ReturnType<typeof vi.fn>).mock.calls[0][1].at(-1);
			expect(remoteCommand).toContain(`d='/home/u/vault/notes'`);
			expect(remoteCommand).toContain(`m='.obsidian'`);
			expect(remoteCommand).toContain('[ -d "$d/$m" ]');
			expect(remoteCommand).toContain('dirname "$d"');
		});

		it('returns null when no ancestor has the marker', async () => {
			const deps = depsOk();

			const result = await findAncestorWithDirRemote('/srv/notes', '.obsidian', baseConfig, deps);

			expect(result).toEqual({ success: true, data: null });
		});

		it('keeps a trailing space in the printed path', async () => {
			const deps = depsOk('/srv/vault \n');

			const result = await findAncestorWithDirRemote(
				'/srv/vault /a',
				'.obsidian',
				baseConfig,
				deps
			);

			expect(result.data).toBe('/srv/vault ');
		});

		it('reports a failed command', async () => {
			const deps = depsFail('Permission denied');

			const result = await findAncestorWithDirRemote('/srv/notes', '.obsidian', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toBe('Permission denied');
		});
	});

	describe('listFilesWithStatsRemote', () => {
		it('parses size, mtime, birth time, and change time per file, keeping spaces in paths', async () => {
			const deps = depsOk(
				'120 1700000000 1690000000 1700000100 ./People/Pedram Amini.md\n' +
					'5 1700000001 0 1700000200 ./data/people.csv\r\n' +
					'9 1700000002 - 1700000300 ./No Birth.md\n' +
					'garbage line\n'
			);

			const result = await listFilesWithStatsRemote('/srv/vault', ['.*'], baseConfig, deps);

			expect(result).toEqual({
				success: true,
				data: [
					{
						path: 'People/Pedram Amini.md',
						size: 120,
						mtime: 1700000000000,
						birthtime: 1690000000000,
						ctime: 1700000100000,
					},
					{
						path: 'data/people.csv',
						size: 5,
						mtime: 1700000001000,
						birthtime: 0,
						ctime: 1700000200000,
					},
					{
						path: 'No Birth.md',
						size: 9,
						mtime: 1700000002000,
						birthtime: 0,
						ctime: 1700000300000,
					},
				],
			});
		});

		it('lists and stats the whole tree in ONE ssh command, GNU first then BSD', async () => {
			const deps = depsOk();

			await listFilesWithStatsRemote('/srv/my vault', ['.*', 'node_modules'], baseConfig, deps);

			expect(deps.execSsh).toHaveBeenCalledTimes(1);
			const remoteCommand = (deps.execSsh as ReturnType<typeof vi.fn>).mock.calls[0][1].at(-1);
			expect(remoteCommand).toContain(`cd '/srv/my vault'`);
			expect(remoteCommand).toContain(
				`\\( -name '.*' -o -name 'node_modules' \\) -prune -o -type f`
			);
			expect(remoteCommand).toContain(`f='%s %Y %W %Z %n'`);
			expect(remoteCommand).toContain(`f='%z %m %B %c %N'`);
			expect(remoteCommand).toContain('-exec stat -L "$o" "$f" {} +');
		});

		it('reports a root that cannot be entered', async () => {
			const deps = depsOk('__CD_ERROR__\n');

			const result = await listFilesWithStatsRemote('/missing', [], baseConfig, deps);

			expect(result).toEqual({
				success: false,
				error: 'Directory not found or not accessible: /missing',
			});
		});
	});

	describe('directorySizeRemote', () => {
		it('parses du -sb output (GNU)', async () => {
			const deps = depsOk('123456789\t/project\n');

			const result = await directorySizeRemote('/project', baseConfig, deps);

			expect(result.success).toBe(true);
			expect(result.data).toBe(123456789);
		});

		it('parses awk-processed du -sk output (BSD fallback)', async () => {
			const deps = createMockDeps({
				stdout: '1234567890\n', // Awk output (size * 1024)
				stderr: '',
				exitCode: 0,
			});

			const result = await directorySizeRemote('/project', baseConfig, deps);

			expect(result.success).toBe(true);
			expect(result.data).toBe(1234567890);
		});

		it('handles directory not found', async () => {
			const deps = depsFail("du: cannot access '/missing': No such file or directory");

			const result = await directorySizeRemote('/missing', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('not found');
		});

		it('handles permission denied', async () => {
			const deps = depsFail("du: cannot read directory '/protected': Permission denied");

			const result = await directorySizeRemote('/protected', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Permission denied');
		});

		it('handles invalid output format', async () => {
			const deps = depsOk('invalid output\n');

			const result = await directorySizeRemote('/dir', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Failed to parse du output');
		});
	});

	describe('sha256FileRemote', () => {
		const run = (command: string) => {
			const out = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
			return { stdout: out.stdout, stderr: out.stderr, exitCode: out.status ?? 1 };
		};
		const deps = (): RemoteFsDeps => ({
			buildSshArgs: vi.fn().mockReturnValue(['host']),
			execSsh: vi.fn(async (_ssh: string, args: string[]) => run(args.at(-1)!)),
		});

		it.skipIf(process.platform === 'win32')(
			'hashes the file on the remote, sending nothing back but the digest, and reads a missing file as null',
			async () => {
				const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-sha-'));
				try {
					const file = path.join(dir, "it's here.md");
					fs.writeFileSync(file, 'fetched');
					const remote = deps();
					const result = await sha256FileRemote(file, baseConfig, remote);
					expect(result).toEqual({
						success: true,
						data: createHash('sha256').update('fetched').digest('hex'),
					});
					// No payload on stdin, and none of the file's bytes on stdout.
					expect((remote.execSsh as any).mock.calls[0][2]).toBeUndefined();
					await expect(
						sha256FileRemote(path.join(dir, 'gone.md'), baseConfig, deps())
					).resolves.toEqual({ success: true, data: null });
				} finally {
					fs.rmSync(dir, { recursive: true, force: true });
				}
			}
		);

		it.skipIf(process.platform === 'win32')(
			'hashes a file whose name holds a backslash, and fails on a file it cannot read',
			async () => {
				const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-sha-'));
				try {
					const file = path.join(dir, 'back\\slash.md');
					fs.writeFileSync(file, 'fetched');
					await expect(sha256FileRemote(file, baseConfig, deps())).resolves.toEqual({
						success: true,
						data: createHash('sha256').update('fetched').digest('hex'),
					});
					// Root reads every file, so the unreadable case needs a normal user.
					if (process.getuid?.() === 0) return;
					fs.chmodSync(file, 0o000);
					const unreadable = await sha256FileRemote(file, baseConfig, deps());
					expect(unreadable.success).toBe(false);
					expect(unreadable.error).toContain('Permission denied');
				} finally {
					fs.rmSync(dir, { recursive: true, force: true });
				}
			}
		);

		it('says so when the remote has no hash tool', async () => {
			const result = await sha256FileRemote('/srv/a.md', baseConfig, depsFail('', 5));
			expect(result).toEqual({
				success: false,
				error: 'The remote host has no sha256sum or shasum to check /srv/a.md',
			});
		});
	});

	describe('replaceFileRemoteIfUnchanged', () => {
		const sha = (text: string) => createHash('sha256').update(Buffer.from(text)).digest('hex');

		/** Deps that run the generated command with this machine's sh, as the remote would. */
		function runLocally(
			env?: NodeJS.ProcessEnv,
			arrived: (input: string) => string = (input) => input
		): RemoteFsDeps {
			return {
				buildSshArgs: vi.fn().mockReturnValue(['host']),
				execSsh: vi.fn(async (_ssh: string, args: string[], input?: string) => {
					const out = spawnSync('sh', ['-c', args.at(-1)!], {
						input: input === undefined ? undefined : arrived(input),
						encoding: 'utf8',
						env,
					});
					return { stdout: out.stdout, stderr: out.stderr, exitCode: out.status ?? 1 };
				}),
			};
		}

		let dir: string;
		beforeEach(() => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-replace-'));
		});
		afterEach(() => {
			fs.rmSync(dir, { recursive: true, force: true });
		});

		it.skipIf(process.platform === 'win32')(
			'writes over the file only while it holds the expected bytes',
			async () => {
				const file = path.join(dir, 'notes.md');
				fs.writeFileSync(file, 'fetched');
				fs.chmodSync(file, 0o640);

				const result = await replaceFileRemoteIfUnchanged(
					file,
					Buffer.from('edited'),
					sha('fetched'),
					baseConfig,
					runLocally()
				);
				expect(result).toEqual({ success: true });
				expect(fs.readFileSync(file, 'utf8')).toBe('edited');
				// Written into the file, so its mode is the user's, not a temp file's.
				expect(fs.statSync(file).mode & 0o777).toBe(0o640);
			}
		);

		it.skipIf(process.platform === 'win32')(
			'leaves a file that changed alone and says so',
			async () => {
				const file = path.join(dir, 'notes.md');
				fs.writeFileSync(file, 'someone else');

				const result = await replaceFileRemoteIfUnchanged(
					file,
					Buffer.from('edited'),
					sha('fetched'),
					baseConfig,
					runLocally()
				);
				expect(result).toMatchObject({ success: false, changed: true });
				expect(fs.readFileSync(file, 'utf8')).toBe('someone else');
			}
		);

		it.skipIf(process.platform === 'win32')(
			'reads a file that was deleted as changed, and a retried write that landed as written',
			async () => {
				const gone = await replaceFileRemoteIfUnchanged(
					path.join(dir, 'gone.md'),
					Buffer.from('edited'),
					sha('fetched'),
					baseConfig,
					runLocally()
				);
				expect(gone).toMatchObject({ success: false, changed: true });
				expect(fs.existsSync(path.join(dir, 'gone.md'))).toBe(false);

				const file = path.join(dir, 'landed.md');
				fs.writeFileSync(file, 'edited');
				const again = await replaceFileRemoteIfUnchanged(
					file,
					Buffer.from('edited'),
					sha('fetched'),
					baseConfig,
					runLocally()
				);
				expect(again).toEqual({ success: true });
			}
		);

		it.skipIf(process.platform === 'win32')(
			'finishes the copy into the file when the connection hangs up during it',
			async () => {
				const file = path.join(dir, 'notes.md');
				fs.writeFileSync(file, 'fetched');
				// A `cat` that hangs up the script and itself, as a dropped SSH session
				// does, after the target was already opened (and truncated) for it.
				const bin = path.join(dir, 'bin');
				fs.mkdirSync(bin);
				const realCat = spawnSync('sh', ['-c', 'command -v cat'], {
					encoding: 'utf8',
				}).stdout.trim();
				fs.writeFileSync(
					path.join(bin, 'cat'),
					`#!/bin/sh\nkill -HUP $PPID\nkill -HUP $$\nexec ${realCat} "$@"\n`,
					{ mode: 0o755 }
				);

				const result = await replaceFileRemoteIfUnchanged(
					file,
					Buffer.from('edited after the hang-up'),
					sha('fetched'),
					baseConfig,
					runLocally({ ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` })
				);
				expect(fs.readFileSync(file, 'utf8')).toBe('edited after the hang-up');
				expect(result).toEqual({ success: true });
			}
		);

		it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
			'reads a target it cannot read as a failure, never as a change by someone else',
			async () => {
				const file = path.join(dir, 'notes.md');
				fs.writeFileSync(file, 'fetched');
				fs.chmodSync(file, 0o200);
				const result = await replaceFileRemoteIfUnchanged(
					file,
					Buffer.from('edited'),
					sha('fetched'),
					baseConfig,
					runLocally()
				);
				expect(result.success).toBe(false);
				expect(result.changed).toBeUndefined();
				expect(result.error).toContain('Permission denied');
			}
		);

		/** A PATH with `tool` replaced by `body` (a sh script; `$REAL` is the real one). */
		function pathWithShim(tool: string, body: string): NodeJS.ProcessEnv {
			const bin = path.join(dir, 'bin');
			fs.mkdirSync(bin, { recursive: true });
			const real = spawnSync('sh', ['-c', `command -v ${tool}`], {
				encoding: 'utf8',
			}).stdout.trim();
			fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\nREAL=${real}\n${body}\n`, {
				mode: 0o755,
			});
			return { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` };
		}

		it.skipIf(process.platform === 'win32')(
			'refuses an upload cut short, even at a base64 boundary, and leaves the file alone',
			async () => {
				const file = path.join(dir, 'notes.md');
				fs.writeFileSync(file, 'fetched');
				const result = await replaceFileRemoteIfUnchanged(
					file,
					Buffer.from('edited and longer'),
					sha('fetched'),
					baseConfig,
					runLocally(undefined, (input) => input.slice(0, 8))
				);
				expect(result).toMatchObject({ success: false });
				expect(result.changed).toBeUndefined();
				expect(result.error).toContain('The upload did not arrive whole');
				expect(fs.readFileSync(file, 'utf8')).toBe('fetched');
			}
		);

		it.skipIf(process.platform === 'win32')(
			'puts the file back as it was when the copy into it fails midway',
			async () => {
				const file = path.join(dir, 'notes.md');
				fs.writeFileSync(file, 'fetched');
				// The copy into the target writes a prefix and fails (a full disk); the
				// copy that puts the earlier bytes back works.
				const env = pathWithShim('cat', 'head -c 3 "$1"\nexit 1');
				const result = await replaceFileRemoteIfUnchanged(
					file,
					Buffer.from('edited'),
					sha('fetched'),
					baseConfig,
					runLocally(env)
				);
				expect(result.success).toBe(false);
				expect(result.changed).toBeUndefined();
				expect(result.error).toContain('it was left as it was');
				expect(fs.readFileSync(file, 'utf8')).toBe('fetched');
			}
		);

		it.skipIf(process.platform === 'win32')(
			"keeps its backup of the file private, whatever the file's own mode",
			async () => {
				const file = path.join(dir, 'notes.md');
				fs.writeFileSync(file, 'fetched');
				fs.chmodSync(file, 0o644);
				// Note the mode of each copy's destination before it is written.
				const log = path.join(dir, 'modes.log');
				const env = pathWithShim(
					'cp',
					`ls -l "$2" | cut -c1-10 >> ${JSON.stringify(log)}\nexec "$REAL" "$@"`
				);
				const result = await replaceFileRemoteIfUnchanged(
					file,
					Buffer.from('edited'),
					sha('fetched'),
					baseConfig,
					runLocally(env)
				);
				expect(result).toEqual({ success: true });
				expect(fs.readFileSync(log, 'utf8').split('\n')[0]).toBe('-rw-------');
			}
		);

		it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
			'reads a file in a folder it cannot search as a failure, never as deleted',
			async () => {
				const sub = path.join(dir, 'locked');
				fs.mkdirSync(sub);
				const file = path.join(sub, 'notes.md');
				fs.writeFileSync(file, 'fetched');
				fs.chmodSync(sub, 0o600);
				try {
					const hashed = await sha256FileRemote(file, baseConfig, runLocally());
					expect(hashed.success).toBe(false);
					expect(hashed.error).toContain('Permission denied');
					const written = await replaceFileRemoteIfUnchanged(
						file,
						Buffer.from('edited'),
						sha('fetched'),
						baseConfig,
						runLocally()
					);
					expect(written.success).toBe(false);
					expect(written.changed).toBeUndefined();
				} finally {
					fs.chmodSync(sub, 0o700);
				}
				expect(fs.readFileSync(file, 'utf8')).toBe('fetched');
			}
		);

		it('never runs the write twice after a dropped connection', async () => {
			const deps = depsFail('client_loop: send disconnect: Broken pipe', 255);
			const result = await replaceFileRemoteIfUnchanged(
				'/srv/a.md',
				Buffer.from('edited'),
				sha('fetched'),
				baseConfig,
				deps
			);
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(false);
			expect(result.changed).toBeUndefined();
		});

		it('streams the bytes on stdin and refuses a malformed digest', async () => {
			const deps = depsOk();
			await replaceFileRemoteIfUnchanged(
				'/srv/a.md',
				Buffer.from('edited'),
				sha('x'),
				baseConfig,
				deps
			);
			expect((deps.execSsh as any).mock.calls[0][2]).toBe(Buffer.from('edited').toString('base64'));
			await expect(
				replaceFileRemoteIfUnchanged('/srv/a.md', Buffer.from(''), 'nope', baseConfig, deps)
			).rejects.toThrow(RangeError);
		});
	});

	describe('writeFileRemote', () => {
		it('writes content successfully using base64 encoding', async () => {
			const deps = depsOk();
			const result = await writeFileRemote('/output.txt', 'Hello, World!', baseConfig, deps);
			expect(result.success).toBe(true);
			const call = (deps.execSsh as any).mock.calls[0];
			expect(lastRemoteCmd(deps)).toContain('base64 -d');
			expect(lastRemoteCmd(deps)).not.toContain('echo');
			expect(call[2]).toBe(Buffer.from('Hello, World!', 'utf-8').toString('base64'));
		});

		it('handles content with special characters', async () => {
			const deps = depsOk();
			const content = "Line 1\nLine 2 with 'quotes' and $variables";
			const result = await writeFileRemote('/output.txt', content, baseConfig, deps);
			expect(result.success).toBe(true);
			expect((deps.execSsh as any).mock.calls[0][2]).toBe(
				Buffer.from(content, 'utf-8').toString('base64')
			);
		});

		it.each<[string, string, string, string]>([
			[
				'handles permission denied on write',
				'/etc/test.txt',
				'/etc/test.txt: Permission denied',
				'Permission denied',
			],
			[
				'handles parent directory not found',
				'/nonexistent/file.txt',
				'/nonexistent/file.txt: No such file or directory',
				'Parent directory not found',
			],
		])('%s', async (_label, p, stderr, expectedErr) => {
			const result = await writeFileRemote(p, 'test', baseConfig, depsFail(stderr));
			expect(result.success).toBe(false);
			expect(result.error).toContain(expectedErr);
		});

		it('handles Buffer content for binary files', async () => {
			const deps = depsOk();
			const binaryContent = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
			const result = await writeFileRemote('/output.png', binaryContent, baseConfig, deps);
			expect(result.success).toBe(true);
			expect(lastRemoteCmd(deps)).toContain('base64 -d');
			expect((deps.execSsh as any).mock.calls[0][2]).toBe(binaryContent.toString('base64'));
		});

		it('correctly encodes Buffer vs string content differently', async () => {
			const deps = depsOk();
			await writeFileRemote('/string.txt', 'Hello', baseConfig, deps);
			await writeFileRemote(
				'/buffer.txt',
				Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f]),
				baseConfig,
				deps
			);
			const expectedBase64 = Buffer.from('Hello', 'utf-8').toString('base64');
			expect((deps.execSsh as any).mock.calls[0][2]).toBe(expectedBase64);
			expect((deps.execSsh as any).mock.calls[1][2]).toBe(expectedBase64);
		});
	});

	describe('writeFileAtomicRemote', () => {
		it('preserves explicitly requested permission bits before replacing the target', async () => {
			const deps = createMockDeps({ stdout: '', stderr: '', exitCode: 0 });
			await writeFileAtomicRemote('/file', 'data', baseConfig, { mode: 0o700 }, deps);
			const command = vi.mocked(deps.execSsh).mock.calls[0][1].at(-1)!;
			expect(command).toContain('chmod 700 "$tmp" || exit 1');
			expect(command.indexOf('chmod 700')).toBeLessThan(command.indexOf('mv -fT'));
		});
		it.each(['text with quotes: \' and "\n', 'caf\u00e9', Buffer.from([0, 255, 128, 10]), ''])(
			'stages payload %j over stdin and cleans up on failure',
			async (content) => {
				const deps = createMockDeps({ stdout: '', stderr: '', exitCode: 0 });
				const filePath = "/home/a user's folder/file";
				expect(await writeFileAtomicRemote(filePath, content, baseConfig, {}, deps)).toEqual({
					success: true,
				});
				const [, args, input] = vi.mocked(deps.execSsh).mock.calls[0];
				const command = args.at(-1)!;
				expect(input).toBe(Buffer.from(content).toString('base64'));
				if (input) expect(command).not.toContain(input);
				expect(command).toContain(shellEscapeRemotePath(filePath));
				expect(command).toMatch(new RegExp(` ${Buffer.byteLength(content)}$`));
				expect(command).toContain('mktemp -- "$target.maestro-XXXXXX"');
				expect(command).toContain('base64 -d > "$tmp" || exit 1');
				expect(command).toContain('byte_count=$(wc -c < "$tmp") || exit 1');
				expect(command.indexOf('Incomplete atomic write payload')).toBeLessThan(
					command.indexOf('mv -fT')
				);
				expect(command).toContain('rm -f -- "$tmp"');
				expect(command).toContain('HUP INT TERM');
				expect(command).toContain('mv -fT -- "$tmp" "$target"');
				expect(command).toContain('mv -fh -- "$tmp" "$target"');
				expect(command).not.toContain('> "$target"');
				expect(command).not.toContain('sync');
			}
		);

		it('flushes data before replacement and the rename afterwards when requested', async () => {
			const deps = createMockDeps({ stdout: '', stderr: '', exitCode: 0 });
			await writeFileAtomicRemote('~/file', 'data', baseConfig, { sync: true }, deps);
			const command = vi.mocked(deps.execSsh).mock.calls[0][1].at(-1)!;
			expect(command).toContain('"$HOME/file"');
			expect(command.indexOf('sync || exit 1')).toBeGreaterThan(command.indexOf('base64 -d'));
			expect(command.indexOf('sync || exit 1')).toBeLessThan(command.indexOf('mv -fT'));
			expect(command.lastIndexOf('sync || exit 1')).toBeGreaterThan(command.indexOf('mv -fh'));
		});

		it.each([
			'Permission denied',
			'base64: invalid input',
			'Incomplete atomic write payload',
			'sync: failed',
			'mv: failed',
		])('propagates write failures: %s', async (stderr) => {
			const deps = createMockDeps({ stdout: '', stderr, exitCode: 1 });
			expect(await writeFileAtomicRemote('/file', 'data', baseConfig, {}, deps)).toEqual({
				success: false,
				error: stderr,
			});
		});
	});

	describe('createExclusiveRemote', () => {
		it('honors durable writes and permissions without widening the default directory mode', async () => {
			const deps = createMockDeps({ stdout: '', stderr: '', exitCode: 0 });
			await createExclusiveRemote('/file', 'data', baseConfig, deps, { mode: 0o700, sync: true });
			const command = vi.mocked(deps.execSsh).mock.calls[0][1].at(-1)!;
			expect(command).toContain('chmod 700 "$target" || exit 1');
			expect(command.indexOf('sync || exit 1')).toBeGreaterThan(command.indexOf('chmod 700'));
			await mkdirRemote('/private', baseConfig, true, deps, { mode: 0o700 });
			expect(vi.mocked(deps.execSsh).mock.calls[1][1].at(-1)).toContain(
				'umask 077; mkdir -p -m 700'
			);
		});
		it('holds a noclobber descriptor while decoding stdin, without reopening for write', async () => {
			const deps = createMockDeps({ stdout: '', stderr: '', exitCode: 0 });
			const filePath = "/home/a user's folder/file";
			const content = Buffer.from([0, 128, 255]);
			expect(await createExclusiveRemote(filePath, content, baseConfig, deps)).toEqual({
				success: true,
			});
			const [, args, input] = vi.mocked(deps.execSsh).mock.calls[0];
			const command = args.at(-1)!;
			expect(input).toBe(content.toString('base64'));
			expect(command).not.toContain(input!);
			expect(command).toContain(shellEscapeRemotePath(filePath));
			expect(command).toContain('set -C');
			expect(command).toContain('base64 -d >&3 || exit 74');
			expect(command).toContain('byte_count=$(wc -c < "$target") || exit 1');
			expect(command).toContain('Incomplete exclusive create payload');
			expect(command).toMatch(/ 3$/);
			expect(command).toContain('3> "$target"');
			expect(command).toContain('[ -e "$target" ] || [ -L "$target" ]');
			expect(command).not.toContain('rm ');
		});

		it('returns EEXIST for a collision without replacing the existing path', async () => {
			const deps = createMockDeps({
				stdout: '',
				stderr: 'cannot overwrite existing file',
				exitCode: 73,
			});
			expect(await createExclusiveRemote('/file', 'new content', baseConfig, deps)).toEqual({
				success: false,
				code: 'EEXIST',
				error: 'Path already exists: /file',
			});
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
		});

		it.each([
			'Permission denied',
			'No such file or directory',
			'base64: invalid input',
			'Incomplete exclusive create payload',
		])('does not misclassify %s as a collision', async (stderr) => {
			const deps = createMockDeps({ stdout: '', stderr, exitCode: 1 });
			expect(await createExclusiveRemote('/file', 'data', baseConfig, deps)).toEqual({
				success: false,
				error: stderr,
			});
		});
	});

	describe('translation write transport failures', () => {
		it.each(['atomic', 'exclusive', 'symlink'] as const)(
			'does not replay an ambiguous %s operation',
			async (operation) => {
				const deps = createMockDeps({
					stdout: '',
					stderr: 'Connection reset by peer',
					exitCode: 255,
				});
				vi.mocked(deps.execSsh)
					.mockResolvedValueOnce({ stdout: '', stderr: 'Connection reset by peer', exitCode: 255 })
					.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
				const result =
					operation === 'atomic'
						? await writeFileAtomicRemote('/file', 'data', baseConfig, {}, deps)
						: operation === 'exclusive'
							? await createExclusiveRemote('/file', 'data', baseConfig, deps)
							: await symlinkRemote('../target', '/link', baseConfig, deps);
				// Exit 255 never reached the host, so the error names the remote.
				expect(result).toEqual({
					success: false,
					error: 'Unable to connect to "Test Remote" over SSH. Connection reset by peer',
				});
				expect(deps.execSsh).toHaveBeenCalledTimes(1);
			}
		);
	});

	describe('existsRemote', () => {
		it.each<[string, string, string, boolean]>([
			['returns true when path exists', '/home/user/file.txt', 'EXISTS\n', true],
			['returns false when path does not exist', '/nonexistent', 'NOT_EXISTS\n', false],
		])('%s', async (_label, p, stdout, expected) => {
			const result = await existsRemote(p, baseConfig, depsOk(stdout));
			expect(result.success).toBe(true);
			expect(result.data).toBe(expected);
		});

		it('handles SSH error', async () => {
			const result = await existsRemote('/path', baseConfig, depsFail('Connection refused'));
			expect(result.success).toBe(false);
			expect(result.error).toBeDefined();
		});
	});

	describe('mkdirRemote', () => {
		it('creates directory successfully', async () => {
			const result = await mkdirRemote('/home/user/newdir', baseConfig, true, depsOk());
			expect(result.success).toBe(true);
		});

		it('uses -p flag for recursive creation', async () => {
			const deps = depsOk();
			await mkdirRemote('/home/user/a/b/c', baseConfig, true, deps);
			expect(lastRemoteCmd(deps)).toContain('mkdir -p');
		});

		it('omits -p flag when recursive is false', async () => {
			const deps = depsOk();
			await mkdirRemote('/home/user/newdir', baseConfig, false, deps);
			expect(lastRemoteCmd(deps)).toContain('mkdir  ');
			expect(lastRemoteCmd(deps)).not.toContain('-p');
		});

		it.each<[string, string, boolean, string, string]>([
			[
				'handles permission denied',
				'/etc/test',
				true,
				"mkdir: cannot create directory '/etc/test': Permission denied",
				'Permission denied',
			],
			[
				'handles directory already exists',
				'/home',
				false,
				"mkdir: cannot create directory '/home': File exists",
				'already exists',
			],
		])('%s', async (_label, p, recursive, stderr, expectedErr) => {
			const result = await mkdirRemote(p, baseConfig, recursive, depsFail(stderr));
			expect(result.success).toBe(false);
			expect(result.error).toContain(expectedErr);
		});
	});

	describe('compressFolderRemote', () => {
		it('zips from the parent dir so the folder is the archive root', async () => {
			const deps = depsOk();
			const result = await compressFolderRemote(
				'/home/user/project/docs',
				'/home/user/project/docs.zip',
				baseConfig,
				deps
			);
			expect(result.success).toBe(true);
			expect(lastRemoteCmd(deps)).toContain("cd '/home/user/project'");
			expect(lastRemoteCmd(deps)).toContain("zip -r -q -y '/home/user/project/docs.zip' 'docs'");
		});

		it.each<[string, string, string, string, number, string[]]>([
			[
				'reports a missing zip binary in plain language',
				'/home/user/docs',
				'/home/user/docs.zip',
				'bash: zip: command not found',
				127,
				['zip', 'installed'],
			],
			[
				'handles permission denied on the destination',
				'/srv/docs',
				'/srv/docs.zip',
				'zip I/O error: Permission denied',
				1,
				['Permission denied'],
			],
		])('%s', async (_label, src, dst, stderr, exitCode, expectedErrs) => {
			const result = await compressFolderRemote(src, dst, baseConfig, depsFail(stderr, exitCode));
			expect(result.success).toBe(false);
			for (const token of expectedErrs) expect(result.error).toContain(token);
		});
	});

	describe('SSH context integration', () => {
		it('passes correct SSH remote config to buildSshArgs', async () => {
			const customConfig: SshRemoteConfig = {
				...baseConfig,
				host: 'custom.host.com',
				port: 2222,
				username: 'customuser',
			};

			const deps = depsOk('file.txt\n');

			await readDirRemote('/path', customConfig, deps);

			expect(deps.buildSshArgs).toHaveBeenCalledWith(customConfig);
		});

		it('handles useSshConfig mode correctly', async () => {
			const sshConfigMode: SshRemoteConfig = {
				...baseConfig,
				useSshConfig: true,
				privateKeyPath: '',
				username: '',
			};

			const deps = depsOk('EXISTS\n');

			await existsRemote('/test', sshConfigMode, deps);

			expect(deps.buildSshArgs).toHaveBeenCalledWith(sshConfigMode);
		});
	});

	describe('error handling edge cases', () => {
		it('handles network timeout', async () => {
			const deps = depsFail('Connection timed out', 255);

			const result = await readFileRemote('/file.txt', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toContain('timed out');
		});

		it('handles SSH authentication failure', async () => {
			const deps = depsFail('Permission denied (publickey)', 255);

			const result = await statRemote('/file', baseConfig, deps);

			expect(result.success).toBe(false);
			// ssh's own refusal, not the remote file's permissions.
			expect(result.error).toBe(
				'Unable to connect to "Test Remote" over SSH. Authentication failed. Check username and private key.'
			);
		});

		it('names the remote and keeps a tunnel error verbatim when the host is unreachable', async () => {
			// A tailcat ProxyCommand that cannot reach its relay. Not a pattern
			// describeSshConnectionError knows, so its words are the diagnostic.
			const deps = depsFail(
				'tailcat Ping: context deadline exceeded\nproxy exited with status 1\n',
				255
			);

			const result = await writeFileRemote('/Users/me/notes.txt', 'body', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toBe(
				'Unable to connect to "Test Remote" over SSH. tailcat Ping: context deadline exceeded; proxy exited with status 1'
			);
		});

		it('leaves a remote command failure (not exit 255) as the command reported it', async () => {
			const deps = depsFail('base64: /nope/x.txt: No such file or directory');

			const result = await writeFileRemote('/nope/x.txt', 'body', baseConfig, deps);

			expect(result.error).toBe('Parent directory not found: /nope/x.txt');
		});

		it('handles empty response with non-zero exit code', async () => {
			const deps = depsFail('');

			const result = await readFileRemote('/file', baseConfig, deps);

			expect(result.success).toBe(false);
			expect(result.error).toBeDefined();
		});
	});

	// Verifies that the per-host concurrency cap actually serializes excess
	// SSH calls. Without this, a recursive file scan can fan out hundreds of
	// concurrent SSH+cloudflared processes and starve unrelated callers
	// (agent spawn, terminal, git) until cloudflared rate-limits.
	describe('per-host SSH concurrency limit', () => {
		beforeEach(() => {
			__resetSshHostLimitersForTest();
		});

		/** execSsh stub whose resolution is deferred until release() is called. */
		function deferredDeps(): {
			deps: RemoteFsDeps;
			pending: () => number;
			release: () => void;
		} {
			let inFlight = 0;
			const releasers: Array<() => void> = [];
			const deps: RemoteFsDeps = {
				execSsh: vi.fn().mockImplementation(async () => {
					inFlight++;
					await new Promise<void>((resolve) => releasers.push(resolve));
					inFlight--;
					return { stdout: '', stderr: '', exitCode: 0 } satisfies ExecResult;
				}),
				buildSshArgs: vi.fn().mockReturnValue(['testuser@dev.example.com']),
			};
			return {
				deps,
				pending: () => inFlight,
				release: () => {
					const next = releasers.shift();
					if (next) next();
				},
			};
		}

		/** Poll until pending count stabilizes at the expected value (or fail on timeout). */
		async function waitForPending(
			pending: () => number,
			expected: number,
			timeoutMs = 500
		): Promise<void> {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pending() === expected) return;
				await new Promise((r) => setTimeout(r, 5));
			}
			throw new Error(`pending() never reached ${expected}, last value ${pending()}`);
		}

		it('caps concurrent SSH calls per host at 4', async () => {
			const { deps, pending, release } = deferredDeps();

			// Fire 8 calls - cap is 4, so only 4 should reach execSsh.
			const calls = Array.from({ length: 8 }, (_, i) =>
				readFileRemote(`/file-${i}`, baseConfig, deps)
			);

			await waitForPending(pending, 4);

			// pending should never exceed the cap while calls are queued.
			await new Promise((r) => setTimeout(r, 30));
			expect(pending()).toBe(4);

			// Drain everything - release one slot at a time, waiting between
			// each so the next queued call has time to start (and push its
			// releaser onto the deferred queue) before the next release fires.
			for (let i = 0; i < 8; i++) {
				release();
				await new Promise((r) => setTimeout(r, 5));
			}
			await Promise.all(calls);
			expect(pending()).toBe(0);
		});

		it('uses separate limiters per distinct host', async () => {
			const { deps, pending, release } = deferredDeps();
			const otherConfig: SshRemoteConfig = { ...baseConfig, host: 'other.example.com' };

			// 4 to each host - both should saturate independently (8 in flight).
			const calls = [
				...Array.from({ length: 4 }, (_, i) => readFileRemote(`/a-${i}`, baseConfig, deps)),
				...Array.from({ length: 4 }, (_, i) => readFileRemote(`/b-${i}`, otherConfig, deps)),
			];

			await waitForPending(pending, 8);

			for (let i = 0; i < 8; i++) release();
			await Promise.all(calls);
		});

		it('releases the slot even when the SSH call rejects', async () => {
			const failingDeps: RemoteFsDeps = {
				execSsh: vi.fn().mockRejectedValue(new Error('boom')),
				buildSshArgs: vi.fn().mockReturnValue(['testuser@dev.example.com']),
			};

			// Fire 5 calls - if the slot weren't released on rejection, the 5th
			// would hang forever waiting on an acquire() that never resolves.
			const results = await Promise.allSettled(
				Array.from({ length: 5 }, (_, i) => readFileRemote(`/x-${i}`, baseConfig, failingDeps))
			);

			expect(results.every((r) => r.status === 'rejected')).toBe(true);
		});
	});

	describe('readManyFilesRemote', () => {
		/** Read `paths` and collect what `onFile` reports, checking its order. */
		async function readAll(paths: string[], deps: RemoteFsDeps) {
			const results: RemoteFsResult<string>[] = [];
			await readManyFilesRemote(
				paths,
				baseConfig,
				(result, index) => {
					expect(index).toBe(results.length);
					results.push(result);
				},
				deps
			);
			return results;
		}

		/**
		 * Answer a batched read the way the remote loop does, from `files`. With
		 * `cutOff`, output past `limit` is lost and the command reports `result`.
		 */
		function remoteWith(
			files: Record<string, string>,
			cutOff?: { limit: number; result: Omit<ExecResult, 'stdout'> }
		): { deps: RemoteFsDeps; commands: string[] } {
			const commands: string[] = [];
			const deps: RemoteFsDeps = {
				execSsh: vi.fn().mockImplementation(async (_cmd: string, args: string[]) => {
					const command = args[args.length - 1];
					commands.push(command);
					const marker = /__MAESTRO_EOF_[0-9a-f-]+__/.exec(command)![0];
					const paths = [...command.split("' sh ")[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
					const stdout = paths
						.map((p) => `${files[p] ?? ''}\n${marker}${p in files ? 0 : 1}\n`)
						.join('');
					if (cutOff && stdout.length > cutOff.limit) {
						return { ...cutOff.result, stdout: stdout.slice(0, cutOff.limit) };
					}
					return { stdout, stderr: '', exitCode: 0 } satisfies ExecResult;
				}),
				buildSshArgs: vi.fn().mockReturnValue(['testuser@dev.example.com']),
			};
			return { deps, commands };
		}

		it('reads every file in one command and returns contents exactly as stored', async () => {
			const files = {
				'/docs/a.md': '# A\n\n- [ ] one\n',
				'/docs/b.md': 'no final newline',
				'/docs/empty.md': '',
			};
			const { deps, commands } = remoteWith(files);

			const results = await readAll(Object.keys(files), deps);

			expect(commands).toHaveLength(1);
			expect(results).toEqual(Object.values(files).map((data) => ({ success: true, data })));
		});

		it('fails only the file that cannot be read', async () => {
			const { deps } = remoteWith({ '/docs/a.md': 'a', '/docs/c.md': 'c' });

			const results = await readAll(['/docs/a.md', '/docs/gone.md', '/docs/c.md'], deps);

			expect(results).toEqual([
				{ success: true, data: 'a' },
				{ success: false, error: 'Failed to read file: /docs/gone.md' },
				{ success: true, data: 'c' },
			]);
		});

		it('splits a large set into chunks and keeps input order', async () => {
			const files = Object.fromEntries(
				Array.from({ length: 250 }, (_, i) => [`/docs/${i}.md`, `doc ${i}`])
			);
			const { deps, commands } = remoteWith(files);

			const results = await readAll(Object.keys(files), deps);

			expect(commands).toHaveLength(3);
			expect(results.map((r) => r.data)).toEqual(Object.values(files));
		});

		it('fails the whole chunk on a lost connection without retrying file by file', async () => {
			const deps = createMockDeps({ stdout: '', stderr: 'Host key failed', exitCode: 255 });

			const results = await readAll(['/a.md', '/b.md'], deps);

			expect(deps.execSsh).toHaveBeenCalledTimes(1);
			expect(results.map((r) => r.success)).toEqual([false, false]);
			expect(results[0].error).toContain('Host key failed');
		});

		it('sends no command for an empty list', async () => {
			const { deps, commands } = remoteWith({});
			expect(await readAll([], deps)).toEqual([]);
			expect(commands).toHaveLength(0);
		});

		const overflow = {
			stderr: 'stdout maxBuffer length exceeded',
			exitCode: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
		};
		// ssh traps the kill and exits 255, the same code as an unreachable host.
		const timeout = { stderr: 'Command failed', exitCode: 255, timedOut: true as const };

		it('reads every file of a batch whose combined output is over the limit', async () => {
			const files = Object.fromEntries(
				Array.from({ length: 10 }, (_, i) => [`/docs/${i}.md`, `${i}`.repeat(400)])
			);
			const { deps, commands } = remoteWith(files, { limit: 1500, result: overflow });

			const results = await readAll(Object.keys(files), deps);

			expect(results).toEqual(Object.values(files).map((data) => ({ success: true, data })));
			// Three files fit in one command, so finished files are not read again.
			expect(commands).toHaveLength(4);
		});

		it('fails a file that is over the limit by itself once, and reads the rest', async () => {
			// Text a retry pattern matches must not make the oversize read repeat.
			const files = { '/a.md': 'a', '/big.md': 'broken pipe '.repeat(500), '/c.md': 'c' };
			const { deps, commands } = remoteWith(files, { limit: 1500, result: overflow });

			const results = await readAll(Object.keys(files), deps);

			expect(results).toEqual([
				{ success: true, data: 'a' },
				{ success: false, error: 'File is too large to read: /big.md' },
				{ success: true, data: 'c' },
			]);
			expect(commands).toHaveLength(3);
		});

		it('resumes after the finished files when a batch times out', async () => {
			const files = Object.fromEntries(
				Array.from({ length: 10 }, (_, i) => [`/docs/${i}.md`, `${i}`.repeat(400)])
			);
			const { deps, commands } = remoteWith(files, { limit: 1500, result: timeout });

			const results = await readAll(Object.keys(files), deps);

			expect(results.map((r) => r.data)).toEqual(Object.values(files));
			expect(commands).toHaveLength(4);
		});

		it('gives up on a file that hangs without losing the files after it', async () => {
			const { deps } = remoteWith({ '/a.md': 'a', '/c.md': 'c' });
			const answer = vi.mocked(deps.execSsh).getMockImplementation()!;
			vi.mocked(deps.execSsh).mockImplementation(async (cmd, args) => {
				const [before, after] = args[args.length - 1].split("'/hangs.md'");
				if (after === undefined) return answer(cmd, args);
				// The remote loop gets as far as the file that hangs.
				const done = before.includes("'/a.md'") ? await answer(cmd, [before]) : { stdout: '' };
				return { ...timeout, stdout: done.stdout };
			});

			const results = await readAll(['/a.md', '/hangs.md', '/c.md'], deps);

			expect(results).toEqual([
				{ success: true, data: 'a' },
				{ success: false, error: 'Timed out reading file: /hangs.md' },
				{ success: true, data: 'c' },
			]);
		});

		it('stops after a few timeouts when the host never answers', async () => {
			const deps = createMockDeps({ ...timeout, stdout: '' });

			const results = await readAll(
				Array.from({ length: 250 }, (_, i) => `/docs/${i}.md`),
				deps
			);

			expect(deps.execSsh).toHaveBeenCalledTimes(3);
			expect(results).toHaveLength(250);
			expect(results.every((r) => !r.success)).toBe(true);
		});
	});

	describe('deleteManyRemote', () => {
		const ok: ExecResult = { stdout: '', stderr: '', exitCode: 0 };

		it('deletes a whole batch in a single SSH round trip', async () => {
			const deps = createMockDeps(ok);

			const results = await deleteManyRemote(
				['/remote/a.txt', '/remote/b.txt', '/remote/c.txt'],
				baseConfig,
				true,
				deps
			);

			// This is the whole point: one handshake for N paths, not N.
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
			const cmd = (deps.execSsh as any).mock.calls[0][1].at(-1);
			expect(cmd).toBe("rm -rf '/remote/a.txt' '/remote/b.txt' '/remote/c.txt'");
			expect(results).toEqual([{ success: true }, { success: true }, { success: true }]);
		});

		it('uses rm -f when recursive is off', async () => {
			const deps = createMockDeps(ok);

			await deleteManyRemote(['/remote/a.txt'], baseConfig, false, deps);

			expect((deps.execSsh as any).mock.calls[0][1].at(-1)).toBe("rm -f '/remote/a.txt'");
		});

		it('escapes paths so a hostile filename cannot break out of the command', async () => {
			const deps = createMockDeps(ok);

			await deleteManyRemote(["/remote/a'; rm -rf ~; echo '.txt"], baseConfig, true, deps);

			const cmd = (deps.execSsh as any).mock.calls[0][1].at(-1);
			// The whole filename stays one single-quoted argument - the embedded
			// quote is closed and re-opened as '\'' rather than ending it, so the
			// injected `rm -rf ~` is data the outer rm receives, not a command the
			// shell runs. Batching several paths into one command line makes this
			// the load-bearing property of the whole function.
			expect(cmd).toBe(`rm -rf '/remote/a'\\''; rm -rf ~; echo '\\''.txt'`);
		});

		it('chunks a batch too large for one command line', async () => {
			const deps = createMockDeps(ok);
			// Each path is ~1 KB escaped, so 64 of them blow past the 32 KB cap.
			const paths = Array.from({ length: 64 }, (_, i) => `/remote/${'x'.repeat(1000)}-${i}.txt`);

			const results = await deleteManyRemote(paths, baseConfig, true, deps);

			expect((deps.execSsh as any).mock.calls.length).toBeGreaterThan(1);
			for (const call of (deps.execSsh as any).mock.calls) {
				expect(Buffer.byteLength(call[1].at(-1), 'utf8')).toBeLessThanOrEqual(32 * 1024);
			}
			// Chunking must not drop or reorder anything.
			expect(results).toHaveLength(paths.length);
			expect(results.every((r) => r.success)).toBe(true);
		});

		it('retries a failed chunk per path to attribute the failure', async () => {
			// `rm` exits non-zero without naming the offending argument, so the
			// batch is replayed one path at a time to find out which one failed.
			const execSsh = vi
				.fn()
				// Batch attempt fails as a whole.
				.mockResolvedValueOnce({ stdout: '', stderr: 'rm: permission denied', exitCode: 1 })
				// Per-path replay: a.txt fine, b.txt is the culprit, c.txt fine.
				.mockResolvedValueOnce(ok)
				.mockResolvedValueOnce({
					stdout: '',
					stderr: 'rm: /remote/b.txt: Permission denied',
					exitCode: 1,
				})
				.mockResolvedValueOnce(ok);
			const deps: RemoteFsDeps = {
				execSsh,
				buildSshArgs: vi.fn().mockReturnValue(['testuser@dev.example.com']),
			};

			const results = await deleteManyRemote(
				['/remote/a.txt', '/remote/b.txt', '/remote/c.txt'],
				baseConfig,
				true,
				deps
			);

			expect(results[0]).toEqual({ success: true });
			expect(results[1].success).toBe(false);
			expect(results[1].error).toContain('Permission denied');
			expect(results[2]).toEqual({ success: true });
		});

		it('returns nothing and opens no connection for an empty batch', async () => {
			const deps = createMockDeps(ok);

			expect(await deleteManyRemote([], baseConfig, true, deps)).toEqual([]);
			expect(deps.execSsh).not.toHaveBeenCalled();
		});
	});

	describe('readFileInRootRemote', () => {
		const ROOT = '/home/u/vault';

		it('runs ONE remote script that resolves the root and the file with realpath before reading', async () => {
			const deps = depsOk('view();\n');

			const result = await readFileInRootRemote(ROOT, 'views/x/view.js', 1024, baseConfig, deps);

			expect(result).toEqual({ success: true, data: 'view();\n' });
			expect(deps.execSsh).toHaveBeenCalledTimes(1);
			const command = (deps.execSsh as ReturnType<typeof vi.fn>).mock.calls[0][1].at(-1) as string;
			expect(command).toContain(`realpath '${ROOT}'`);
			expect(command).toContain(`realpath '${ROOT}/views/x/view.js'`);
			// The containment check runs on the REAL paths, before the read, which reads the resolved file.
			expect(command).toContain('case "$f" in "$r"/*)');
			expect(command.indexOf('case "$f"')).toBeLessThan(command.indexOf('cat "$f"'));
			expect(command).toContain('[ "$s" -le 1024 ]');
		});

		it('quotes a path holding shell syntax so it can never run', async () => {
			const deps = depsOk();

			await readFileInRootRemote(ROOT, "a'$(touch pwned)`id`.md", 1024, baseConfig, deps);

			const command = (deps.execSsh as ReturnType<typeof vi.fn>).mock.calls[0][1].at(-1) as string;
			expect(command).toContain(`'${ROOT}/a'\\''$(touch pwned)\`id\`.md'`);
		});

		it('answers null for a path with no regular file behind it', async () => {
			const deps = depsFail('', 3);

			expect(await readFileInRootRemote(ROOT, 'gone.md', 1024, baseConfig, deps)).toEqual({
				success: true,
				data: null,
			});
		});

		it('refuses a path whose real path leaves the root, a file over the cap, and a remote without realpath', async () => {
			const outside = await readFileInRootRemote(
				ROOT,
				'escape.md',
				1024,
				baseConfig,
				depsFail('', 4)
			);
			expect(outside.success).toBe(false);
			expect(outside.error).toContain('outside');

			const tooLarge = await readFileInRootRemote(
				ROOT,
				'big.csv',
				1024,
				baseConfig,
				depsFail('', 5)
			);
			expect(tooLarge.success).toBe(false);
			expect(tooLarge.error).toContain('1024 bytes');

			const noRealpath = await readFileInRootRemote(
				ROOT,
				'a.md',
				1024,
				baseConfig,
				depsFail('', 6)
			);
			expect(noRealpath.success).toBe(false);
			expect(noRealpath.error).toContain('realpath');

			const excluded = await readFileInRootRemote(
				ROOT,
				'settings/app.json',
				1024,
				baseConfig,
				depsFail('', 7)
			);
			expect(excluded.success).toBe(false);
			expect(excluded.error).toContain('hidden folder or node_modules');
		});

		it.skipIf(process.platform === 'win32')(
			'refuses, under a real shell, a symlink out of the root or into a dot folder or node_modules',
			async () => {
				const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remote-in-root-')));
				try {
					const root = path.join(base, 'vault');
					fs.mkdirSync(path.join(root, '.obsidian'), { recursive: true });
					fs.mkdirSync(path.join(root, 'node_modules'));
					fs.writeFileSync(path.join(root, 'a.md'), 'inside');
					fs.writeFileSync(path.join(root, '.obsidian', 'app.json'), 'token');
					fs.writeFileSync(path.join(root, 'node_modules', 'x.js'), 'module');
					fs.writeFileSync(path.join(base, 'secret.md'), 'secret');
					fs.symlinkSync(path.join(root, 'a.md'), path.join(root, 'alias.md'));
					fs.symlinkSync(path.join(base, 'secret.md'), path.join(root, 'escape.md'));
					fs.symlinkSync(path.join(root, '.obsidian'), path.join(root, 'settings'));
					fs.symlinkSync(path.join(root, 'node_modules'), path.join(root, 'mods'));

					// The generated script, run by the local shell as the remote would run it.
					const run = async (relPath: string) => {
						const deps = depsOk();
						await readFileInRootRemote(root, relPath, 1024, baseConfig, deps);
						const command = (deps.execSsh as ReturnType<typeof vi.fn>).mock.calls[0][1].at(
							-1
						) as string;
						const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
						return { status: result.status, stdout: result.stdout };
					};

					expect(await run('a.md')).toEqual({ status: 0, stdout: 'inside' });
					expect(await run('alias.md')).toEqual({ status: 0, stdout: 'inside' });
					expect(await run('escape.md')).toEqual({ status: 4, stdout: '' });
					expect(await run('settings/app.json')).toEqual({ status: 7, stdout: '' });
					expect(await run('mods/x.js')).toEqual({ status: 7, stdout: '' });
				} finally {
					fs.rmSync(base, { recursive: true, force: true });
				}
			}
		);

		it('reports any other failure with the remote error text', async () => {
			const result = await readFileInRootRemote(
				ROOT,
				'a.md',
				1024,
				baseConfig,
				depsFail('cat: a.md: Permission denied')
			);
			expect(result).toEqual({ success: false, error: 'cat: a.md: Permission denied' });
		});
	});
});

describe('strictListingFailure', () => {
	it('names the path of a GNU or a BSD permission failure', () => {
		expect(strictListingFailure("find: './a/locked': Permission denied\n", '/srv/x')).toBe(
			'Cannot read "a/locked" in /srv/x (Permission denied), so the folder cannot be copied whole'
		);
		expect(
			strictListingFailure('find: \u2018./locked\u2019: Permission denied', '/srv/x')
		).toContain('"locked"');
		expect(strictListingFailure('find: ./locked: Permission denied', '/srv/x')).toContain(
			'"locked"'
		);
	});

	it('does not count a symlink loop (GNU or BSD) as a failure', () => {
		expect(
			strictListingFailure(
				"find: File system loop detected; './a/loop' is part of the same file system loop as '.'.\n" +
					'find: ./b/loop: directory causes a cycle\n' +
					"find: './c': Too many levels of symbolic links\n",
				'/srv/x'
			)
		).toBeNull();
	});

	it('a folder named like a loop report does not hide its own permission error', () => {
		for (const line of [
			"find: './causes a cycle': Permission denied",
			"find: './x: Too many levels of symbolic links': Permission denied",
			"find: './File system loop detected; y': Permission denied",
			'find: ./directory causes a cycle: Permission denied',
		]) {
			expect(strictListingFailure(line, '/srv/x'), line).toContain('Permission denied');
		}
	});

	it('cuts a long hostile name to a readable length', () => {
		const message = strictListingFailure(`find: './${'x'.repeat(5000)}': Permission denied`, '/r');
		expect(message!.length).toBeLessThan(400);
	});
});

/** Build a valid 512-byte POSIX USTAR header + optional payload + padding. */
function makeTarEntry(options: {
	name: string;
	typeFlag?: string;
	content?: Buffer;
	prefix?: string;
}): Buffer {
	const header = Buffer.alloc(512, 0);
	const content = options.content ?? Buffer.alloc(0);
	const typeFlag = options.typeFlag ?? '0';

	header.write(options.name, 0, Math.min(Buffer.byteLength(options.name), 100), 'utf8');
	header.write('0000644\0', 100, 8, 'ascii');
	header.write('0000000\0', 108, 8, 'ascii');
	header.write('0000000\0', 116, 8, 'ascii');
	header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
	header.write('00000000000\0', 136, 12, 'ascii');
	header.fill(0x20, 148, 156);
	header[156] = typeFlag.charCodeAt(0);
	header.write('ustar\0', 257, 6, 'ascii');
	header.write('00', 263, 2, 'ascii');
	if (options.prefix) {
		header.write(options.prefix, 345, Math.min(Buffer.byteLength(options.prefix), 155), 'utf8');
	}

	let sum = 0;
	for (let i = 0; i < 512; i++) sum += header[i];
	header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

	const padLen = (512 - (content.length % 512)) % 512;
	return Buffer.concat([header, content, Buffer.alloc(padLen, 0)]);
}

function makeTarArchive(entries: Buffer[]): Buffer {
	return Buffer.concat([...entries, Buffer.alloc(1024, 0)]);
}

function makePaxHeaderEntry(records: Record<string, string>): Buffer {
	const parts: Buffer[] = [];
	for (const [key, value] of Object.entries(records)) {
		const body = ` ${key}=${value}\n`;
		let len = Buffer.byteLength(body, 'utf8') + 1;
		while (String(len).length + Buffer.byteLength(body, 'utf8') !== len) {
			len = String(len).length + Buffer.byteLength(body, 'utf8');
		}
		parts.push(Buffer.from(`${len}${body}`, 'utf8'));
	}
	return makeTarEntry({
		name: 'PaxHeader/entry',
		typeFlag: 'x',
		content: Buffer.concat(parts),
	});
}

describe('listTreeBatchRemote', () => {
	const sshConfig: SshRemoteConfig = {
		id: 'batch-remote',
		name: 'Batch Remote',
		host: 'dev.example.com',
		port: 22,
		username: 'alice',
		privateKeyPath: '/home/alice/.ssh/id_ed25519',
		enabled: true,
	};

	it('lists multiple directories in one SSH invocation with spaces, quotes, tabs, newlines, and missing-dir isolation', async () => {
		let capturedCmd = '';
		const execSsh = vi.fn(async (_cmd: string, args: string[]): Promise<ExecResult> => {
			capturedCmd = args[args.length - 1];
			// Extract the per-call random sentinel from the generated remote script.
			const sentinelMatch = /(__MAESTRO_BATCH_[0-9a-f]+__)/.exec(capturedCmd);
			expect(sentinelMatch).not.toBeNull();
			const sentinel = sentinelMatch![1];

			const b64 = (p: string) => Buffer.from(p, 'utf8').toString('base64');
			const stdout = [
				sentinel,
				'H',
				'0',
				b64('/srv/proj/a'),
				'OK',
				'D\t./sub dir',
				'F\t./file with spaces.ts',
				'F\t./quote\'s "and"\ttab\nnewline.txt',
				sentinel,
				'H',
				'1',
				b64('/srv/proj/missing'),
				'ERR',
				sentinel,
				'H',
				'2',
				b64('/srv/proj/.maestro/playbooks'),
				'OK',
				'F\t./one.md',
				'F\t./two.md',
				'F\t./three.md',
				'',
			].join('\0');

			return { stdout, stderr: '', exitCode: 0 };
		});

		const deps: RemoteFsDeps = {
			execSsh,
			buildSshArgs: () => ['-T', 'alice@dev.example.com'],
		};

		const result = await listTreeBatchRemote(
			[
				{ rootPath: '/srv/proj/a', options: { maxDepth: 1, ignorePatterns: ['node_modules'] } },
				{ rootPath: '/srv/proj/missing', options: { maxDepth: 1 } },
				{ rootPath: '/srv/proj/.maestro/playbooks', options: { maxDepth: 1, maxFiles: 2 } },
			],
			sshConfig,
			deps
		);

		expect(execSsh).toHaveBeenCalledTimes(1);
		expect(result.success).toBe(true);
		expect(result.data).toHaveLength(3);

		// First dir: preserves spaces, quotes, tabs, and newlines inside filenames.
		expect(result.data![0]).toEqual({
			success: true,
			data: {
				directories: ['sub dir'],
				files: ['file with spaces.ts', 'quote\'s "and"\ttab\nnewline.txt'],
				truncated: false,
			},
		});

		// Second dir: failed in isolation without affecting siblings.
		expect(result.data![1].success).toBe(false);
		expect(result.data![1].error).toContain('/srv/proj/missing');

		// Third dir: enforces maxFiles truncation cleanly.
		expect(result.data![2]).toEqual({
			success: true,
			data: {
				directories: [],
				files: ['one.md', 'two.md'],
				truncated: true,
			},
		});
	});

	it('returns empty array without spawning SSH when given no entries', async () => {
		const execSsh = vi.fn();
		const res = await listTreeBatchRemote([], sshConfig, {
			execSsh,
			buildSshArgs: () => ['-T', 'alice@dev.example.com'],
		});
		expect(res).toEqual({ success: true, data: [] });
		expect(execSsh).not.toHaveBeenCalled();
	});

	it('rejects frames whose base64 path header does not match the requested path', () => {
		const sentinel = '__MAESTRO_BATCH_TEST__';
		const wrongPathB64 = Buffer.from('/srv/other', 'utf8').toString('base64');
		const stdout = [sentinel, 'H', '0', wrongPathB64, 'OK', 'F\t./a.ts', ''].join('\0');
		const parsed = parseListTreeBatchOutput(stdout, sentinel, [{ rootPath: '/srv/expected' }]);
		expect(parsed).toHaveLength(1);
		expect(parsed[0].success).toBe(false);
	});

	it('rejects non-integer, negative, out-of-range, and string maxDepth without executing SSH', async () => {
		const execSsh = vi.fn();
		const deps: RemoteFsDeps = {
			execSsh,
			buildSshArgs: () => ['-T', 'alice@dev.example.com'],
		};
		const invalidDepths: unknown[] = [
			'1; id',
			'5 && rm -rf /',
			-1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			101,
			null,
		];

		for (const badDepth of invalidDepths) {
			await expect(
				listTreeBatchRemote(
					[{ rootPath: '/srv/proj', options: { maxDepth: badDepth as number } }],
					sshConfig,
					deps
				)
			).rejects.toThrow(RangeError);
			await expect(
				listTreeRemote('/srv/proj', { maxDepth: badDepth as number }, sshConfig, deps)
			).rejects.toThrow(RangeError);
			await expect(
				treeTotalsRemote('/srv/proj', { maxDepth: badDepth as number }, sshConfig, deps)
			).rejects.toThrow(RangeError);
		}

		expect(execSsh).not.toHaveBeenCalled();
	});
});

describe('streaming tar folder transfers', () => {
	const sshConfig: SshRemoteConfig = {
		id: 'tar-remote',
		name: 'Tar Remote',
		host: 'dev.example.com',
		port: 22,
		username: 'alice',
		privateKeyPath: '/home/alice/.ssh/id_ed25519',
		enabled: true,
	};

	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-tar-test-'));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	describe('extractTarStreamSafely', () => {
		it('extracts regular files, nested directories, binary bytes, and PAX long paths safely', async () => {
			const binaryPayload = Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
			const longSubdir = 'nested/' + 'segment-'.repeat(16) + 'end';
			const archive = makeTarArchive([
				makeTarEntry({ name: './', typeFlag: '5' }),
				makeTarEntry({ name: './sub/', typeFlag: '5' }),
				makeTarEntry({ name: './sub/hello.txt', content: Buffer.from('hello world', 'utf8') }),
				makeTarEntry({ name: './img.bin', content: binaryPayload }),
				makePaxHeaderEntry({ path: `./${longSubdir}/deep.txt` }),
				makeTarEntry({ name: 'truncated', content: Buffer.from('deep-content', 'utf8') }),
			]);

			const result = await extractTarStreamSafely(Readable.from([archive]), tempDir, {
				maxFiles: 100,
				maxDepth: 16,
				maxFileBytes: 1024 * 1024,
				maxTotalBytes: 10 * 1024 * 1024,
			});

			expect(result.fileCount).toBe(3);
			expect(fs.readFileSync(path.join(tempDir, 'sub', 'hello.txt'), 'utf8')).toBe('hello world');
			expect(fs.readFileSync(path.join(tempDir, 'img.bin'))).toEqual(binaryPayload);
			expect(
				fs.readFileSync(path.join(tempDir, ...longSubdir.split('/'), 'deep.txt'), 'utf8')
			).toBe('deep-content');
		});

		it('rejects path traversal (..) and absolute paths before writing anything', async () => {
			for (const hostilePath of ['../escape.txt', 'a/../../escape.txt', '/etc/passwd']) {
				const archive = makeTarArchive([
					makeTarEntry({ name: hostilePath, content: Buffer.from('pwned') }),
				]);
				await expect(
					extractTarStreamSafely(Readable.from([archive]), tempDir, {
						maxFiles: 100,
						maxDepth: 16,
						maxFileBytes: 1024,
						maxTotalBytes: 4096,
					})
				).rejects.toThrow(TarSecurityError);
			}
			expect(fs.readdirSync(tempDir)).toEqual([]);
		});

		it('rejects symlinks as fatal TarSecurityError and hard links as fallback-eligible TarHardLinkUnsupportedError', async () => {
			const symlinkArchive = makeTarArchive([
				makeTarEntry({ name: 'evil-symlink', typeFlag: '2' }),
			]);
			await expect(
				extractTarStreamSafely(Readable.from([symlinkArchive]), tempDir, {
					maxFiles: 100,
					maxDepth: 16,
					maxFileBytes: 1024,
					maxTotalBytes: 4096,
				})
			).rejects.toThrow(TarSecurityError);

			const hardLinkArchive = makeTarArchive([
				makeTarEntry({ name: 'hard-linked-file', typeFlag: '1' }),
			]);
			await expect(
				extractTarStreamSafely(Readable.from([hardLinkArchive]), tempDir, {
					maxFiles: 100,
					maxDepth: 16,
					maxFileBytes: 1024,
					maxTotalBytes: 4096,
				})
			).rejects.toThrow(TarHardLinkUnsupportedError);
		});

		it('rejects archives missing a listed file, containing an unexpected file, or duplicating a file when expectedFiles is provided', async () => {
			const expectedFiles = new Set(['a.txt', 'dir/b.txt']);

			const missingFileArchive = makeTarArchive([
				makeTarEntry({ name: './a.txt', content: Buffer.from('alpha', 'utf8') }),
			]);
			await expect(
				extractTarStreamSafely(Readable.from([missingFileArchive]), tempDir, {
					maxFiles: 100,
					maxDepth: 16,
					maxFileBytes: 1024,
					maxTotalBytes: 4096,
					expectedFiles,
				})
			).rejects.toThrow(TarManifestMismatchError);

			const extraFileArchive = makeTarArchive([
				makeTarEntry({ name: './a.txt', content: Buffer.from('alpha', 'utf8') }),
				makeTarEntry({ name: './dir/b.txt', content: Buffer.from('beta', 'utf8') }),
				makeTarEntry({ name: './unexpected.txt', content: Buffer.from('extra', 'utf8') }),
			]);
			await expect(
				extractTarStreamSafely(Readable.from([extraFileArchive]), tempDir, {
					maxFiles: 100,
					maxDepth: 16,
					maxFileBytes: 1024,
					maxTotalBytes: 4096,
					expectedFiles,
				})
			).rejects.toThrow(TarManifestMismatchError);
			expect(fs.existsSync(path.join(tempDir, 'unexpected.txt'))).toBe(false);

			const duplicateFileArchive = makeTarArchive([
				makeTarEntry({ name: './a.txt', content: Buffer.from('alpha', 'utf8') }),
				makeTarEntry({ name: './a.txt', content: Buffer.from('alpha-2', 'utf8') }),
				makeTarEntry({ name: './dir/b.txt', content: Buffer.from('beta', 'utf8') }),
			]);
			await expect(
				extractTarStreamSafely(Readable.from([duplicateFileArchive]), tempDir, {
					maxFiles: 100,
					maxDepth: 16,
					maxFileBytes: 1024,
					maxTotalBytes: 4096,
					expectedFiles,
				})
			).rejects.toThrow(TarManifestMismatchError);
		});

		it('enforces per-file and total byte budgets while streaming', async () => {
			const archive = makeTarArchive([
				makeTarEntry({ name: 'big.bin', content: Buffer.alloc(2048, 0x41) }),
			]);
			await expect(
				extractTarStreamSafely(Readable.from([archive]), tempDir, {
					maxFiles: 100,
					maxDepth: 16,
					maxFileBytes: 1024,
					maxTotalBytes: 4096,
				})
			).rejects.toThrow(TarBudgetError);
			expect(fs.existsSync(path.join(tempDir, 'big.bin'))).toBe(false);
		});
	});

	describe('downloadDirTarRemote', () => {
		it('streams a remote folder over one SSH pipe and respects ControlMaster args', async () => {
			const archive = makeTarArchive([
				makeTarEntry({ name: './a.txt', content: Buffer.from('alpha', 'utf8') }),
				makeTarEntry({ name: './dir/b.txt', content: Buffer.from('beta', 'utf8') }),
			]);
			let capturedArgs: string[] = [];

			const mockSpawn = vi.fn((_cmd: string, args: string[]) => {
				capturedArgs = args;
				const child = new EventEmitter() as unknown as ChildProcess;
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				(child as any).stdout = stdout;
				(child as any).stderr = stderr;
				(child as any).kill = vi.fn();
				(child as any).exitCode = null;
				queueMicrotask(() => {
					stdout.end(archive);
					stderr.end();
					(child as any).exitCode = 0;
					child.emit('close', 0);
				});
				return child;
			}) as unknown as TarTransferDeps['spawn'];

			const res = await downloadDirTarRemote(
				'/srv/folder',
				tempDir,
				sshConfig,
				{
					maxFiles: 100,
					maxDepth: 16,
					maxFileBytes: 1024 * 1024,
					maxTotalBytes: 10 * 1024 * 1024,
				},
				{
					spawn: mockSpawn,
					resolveSshPath: async () => 'ssh',
					buildSshArgs: () => ['-T', '-p', '22', 'alice@dev.example.com'],
					resolveControlPath: async () => '/tmp/cm-sock',
				}
			);

			expect(res).toEqual({
				success: true,
				fileCount: 2,
				extractedFiles: ['a.txt', 'dir/b.txt'],
			});
			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(capturedArgs).toContain('ControlPath=/tmp/cm-sock');
			expect(fs.readFileSync(path.join(tempDir, 'a.txt'), 'utf8')).toBe('alpha');
			expect(fs.readFileSync(path.join(tempDir, 'dir', 'b.txt'), 'utf8')).toBe('beta');
		});

		it('returns fallback: true when remote tar is unavailable (exit 127)', async () => {
			const mockSpawn = vi.fn(() => {
				const child = new EventEmitter() as unknown as ChildProcess;
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				(child as any).stdout = stdout;
				(child as any).stderr = stderr;
				(child as any).kill = vi.fn();
				(child as any).exitCode = null;
				queueMicrotask(() => {
					stdout.end();
					stderr.end('tar: not found');
					(child as any).exitCode = 127;
					child.emit('close', 127);
				});
				return child;
			}) as unknown as TarTransferDeps['spawn'];

			const res = await downloadDirTarRemote(
				'/srv/folder',
				tempDir,
				sshConfig,
				{
					maxFiles: 100,
					maxDepth: 16,
					maxFileBytes: 1024,
					maxTotalBytes: 4096,
				},
				{
					spawn: mockSpawn,
					resolveSshPath: async () => 'ssh',
					buildSshArgs: () => ['-T', 'alice@dev.example.com'],
					resolveControlPath: async () => undefined,
				}
			);

			expect(res.success).toBe(false);
			expect(res.fallback).toBe(true);
		});

		it('returns fallback: false when remote archive attempts path traversal', async () => {
			const archive = makeTarArchive([
				makeTarEntry({ name: '../../etc/evil', content: Buffer.from('x') }),
			]);
			const mockSpawn = vi.fn(() => {
				const child = new EventEmitter() as unknown as ChildProcess;
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				(child as any).stdout = stdout;
				(child as any).stderr = stderr;
				(child as any).kill = vi.fn();
				(child as any).exitCode = null;
				queueMicrotask(() => {
					stdout.end(archive);
					stderr.end();
					(child as any).exitCode = 0;
					child.emit('close', 0);
				});
				return child;
			}) as unknown as TarTransferDeps['spawn'];

			const res = await downloadDirTarRemote(
				'/srv/folder',
				tempDir,
				sshConfig,
				{
					maxFiles: 100,
					maxDepth: 16,
					maxFileBytes: 1024,
					maxTotalBytes: 4096,
				},
				{
					spawn: mockSpawn,
					resolveSshPath: async () => 'ssh',
					buildSshArgs: () => ['-T', 'alice@dev.example.com'],
					resolveControlPath: async () => undefined,
				}
			);

			expect(res.success).toBe(false);
			expect(res.fallback).toBe(false);
			expect(res.error).toContain('outside the folder');
		});

		it('returns fallback: true for hard links (type 1) while keeping symlinks (type 2) fatal (fallback: false)', async () => {
			const runWithArchive = async (archive: Buffer) => {
				const mockSpawn = vi.fn(() => {
					const child = new EventEmitter() as unknown as ChildProcess;
					const stdout = new PassThrough();
					const stderr = new PassThrough();
					(child as any).stdout = stdout;
					(child as any).stderr = stderr;
					(child as any).kill = vi.fn();
					(child as any).exitCode = null;
					queueMicrotask(() => {
						stdout.end(archive);
						stderr.end();
						(child as any).exitCode = 0;
						child.emit('close', 0);
					});
					return child;
				}) as unknown as TarTransferDeps['spawn'];

				return downloadDirTarRemote(
					'/srv/folder',
					tempDir,
					sshConfig,
					{
						maxFiles: 100,
						maxDepth: 16,
						maxFileBytes: 1024,
						maxTotalBytes: 4096,
					},
					{
						spawn: mockSpawn,
						resolveSshPath: async () => 'ssh',
						buildSshArgs: () => ['-T', 'alice@dev.example.com'],
						resolveControlPath: async () => undefined,
					}
				);
			};

			const hardLinkArchive = makeTarArchive([
				makeTarEntry({ name: './a.txt', content: Buffer.from('alpha', 'utf8') }),
				makeTarEntry({ name: './b.txt', typeFlag: '1' }),
			]);
			const hardLinkRes = await runWithArchive(hardLinkArchive);
			expect(hardLinkRes.success).toBe(false);
			expect(hardLinkRes.fallback).toBe(true);
			expect(hardLinkRes.partialWrite).toBe(true);

			const symlinkArchive = makeTarArchive([makeTarEntry({ name: './link.txt', typeFlag: '2' })]);
			const symlinkRes = await runWithArchive(symlinkArchive);
			expect(symlinkRes.success).toBe(false);
			expect(symlinkRes.fallback).toBe(false);
		});

		it('returns fallback: false when extracted files do not match expectedFiles manifest', async () => {
			const incompleteArchive = makeTarArchive([
				makeTarEntry({ name: './a.txt', content: Buffer.from('alpha', 'utf8') }),
			]);
			const mockSpawn = vi.fn(() => {
				const child = new EventEmitter() as unknown as ChildProcess;
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				(child as any).stdout = stdout;
				(child as any).stderr = stderr;
				(child as any).kill = vi.fn();
				(child as any).exitCode = null;
				queueMicrotask(() => {
					stdout.end(incompleteArchive);
					stderr.end();
					(child as any).exitCode = 0;
					child.emit('close', 0);
				});
				return child;
			}) as unknown as TarTransferDeps['spawn'];

			const res = await downloadDirTarRemote(
				'/srv/folder',
				tempDir,
				sshConfig,
				{
					maxFiles: 100,
					maxDepth: 16,
					maxFileBytes: 1024,
					maxTotalBytes: 4096,
					expectedFiles: new Set(['a.txt', 'missing.txt']),
				},
				{
					spawn: mockSpawn,
					resolveSshPath: async () => 'ssh',
					buildSshArgs: () => ['-T', 'alice@dev.example.com'],
					resolveControlPath: async () => undefined,
				}
			);

			expect(res.success).toBe(false);
			expect(res.fallback).toBe(false);
			expect(res.error).toContain('missing.txt');
		});

		it('delegates timed-out tar child termination to stopProcess and escalates from SIGTERM to SIGKILL when the child ignores SIGTERM', async () => {
			vi.useFakeTimers();
			const stopSpy = vi.spyOn(termination, 'stopProcess');
			try {
				const signals: string[] = [];
				const child = new EventEmitter() as unknown as ChildProcess;
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				(child as any).stdout = stdout;
				(child as any).stderr = stderr;
				(child as any).exitCode = null;
				(child as any).signalCode = null;
				(child as any).killed = false;
				(child as any).pid = FAKE_CHILD_PID;
				(child as any).kill = vi.fn((sig: string) => {
					signals.push(sig);
					// Node sets `child.killed = true` immediately on SIGTERM even if the child ignores it.
					(child as any).killed = true;
					if (sig === 'SIGKILL') {
						(child as any).signalCode = 'SIGKILL';
						stdout.end();
						stderr.end();
						child.emit('exit', null, 'SIGKILL');
						child.emit('close', null, 'SIGKILL');
					}
					return true;
				});

				const mockSpawn = vi.fn(() => child) as unknown as TarTransferDeps['spawn'];
				const promise = downloadDirTarRemote(
					'/srv/hanging',
					tempDir,
					sshConfig,
					{
						maxFiles: 100,
						maxDepth: 16,
						maxFileBytes: 1024,
						maxTotalBytes: 4096,
						timeoutMs: 50,
					},
					{
						spawn: mockSpawn,
						resolveSshPath: async () => 'ssh',
						buildSshArgs: () => ['-T', 'alice@dev.example.com'],
						resolveControlPath: async () => undefined,
					}
				);

				// Advance past transfer timeout -> stopProcess sends SIGTERM, child ignores it.
				await vi.advanceTimersByTimeAsync(60);
				expect(stopSpy).toHaveBeenCalledWith(
					{ child },
					{ from: 'terminate', graceMs: 1000, label: 'remote-fs-tar' }
				);
				expect(signals).toEqual(['SIGTERM']);
				expect((child as any).killed).toBe(true);

				// Advance past 1000ms grace period -> stopProcess escalates to SIGKILL.
				await vi.advanceTimersByTimeAsync(1050);
				const res = await promise;
				expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
				expect(res.success).toBe(false);
				expect(res.fallback).toBe(true);
				expect(res.error).toContain('timed out');
			} finally {
				stopSpy.mockRestore();
				vi.useRealTimers();
			}
		});

		it('does not escalate to SIGKILL when a timed-out tar child exits cleanly after SIGTERM', async () => {
			vi.useFakeTimers();
			const stopSpy = vi.spyOn(termination, 'stopProcess');
			try {
				const signals: string[] = [];
				const child = new EventEmitter() as unknown as ChildProcess;
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				(child as any).stdout = stdout;
				(child as any).stderr = stderr;
				(child as any).exitCode = null;
				(child as any).signalCode = null;
				(child as any).killed = false;
				(child as any).pid = FAKE_CHILD_PID;
				(child as any).kill = vi.fn((sig: string) => {
					signals.push(sig);
					(child as any).killed = true;
					if (sig === 'SIGTERM') {
						setTimeout(() => {
							(child as any).exitCode = 143;
							stdout.end();
							stderr.end();
							child.emit('exit', 143, null);
							child.emit('close', 143, null);
						}, 100);
					}
					return true;
				});

				const mockSpawn = vi.fn(() => child) as unknown as TarTransferDeps['spawn'];
				const promise = downloadDirTarRemote(
					'/srv/slow-exit',
					tempDir,
					sshConfig,
					{
						maxFiles: 100,
						maxDepth: 16,
						maxFileBytes: 1024,
						maxTotalBytes: 4096,
						timeoutMs: 50,
					},
					{
						spawn: mockSpawn,
						resolveSshPath: async () => 'ssh',
						buildSshArgs: () => ['-T', 'alice@dev.example.com'],
						resolveControlPath: async () => undefined,
					}
				);

				await vi.advanceTimersByTimeAsync(1500);
				const res = await promise;
				expect(stopSpy).toHaveBeenCalledWith(
					{ child },
					{ from: 'terminate', graceMs: 1000, label: 'remote-fs-tar' }
				);
				expect(signals).toEqual(['SIGTERM']);
				expect(res.success).toBe(false);
				expect(res.fallback).toBe(true);
				expect(res.error).toContain('timed out');
			} finally {
				stopSpy.mockRestore();
				vi.useRealTimers();
			}
		});
	});

	describe('uploadDirTarRemote', () => {
		it('pipes local tar stdout into SSH remote tar stdin in one connection', async () => {
			const receivedChunks: Buffer[] = [];
			let sshArgsCaptured: string[] = [];

			const mockSpawn = vi.fn((cmd: string, args: string[]) => {
				const child = new EventEmitter() as unknown as ChildProcess;
				(child as any).kill = vi.fn();
				(child as any).exitCode = null;
				if (cmd === 'tar') {
					const stdout = new PassThrough();
					const stderr = new PassThrough();
					(child as any).stdout = stdout;
					(child as any).stderr = stderr;
					queueMicrotask(() => {
						stdout.end(Buffer.from('fake-tar-payload'));
						stderr.end();
						(child as any).exitCode = 0;
						child.emit('close', 0);
					});
				} else {
					sshArgsCaptured = args;
					const stdin = new PassThrough();
					const stderr = new PassThrough();
					(child as any).stdin = stdin;
					(child as any).stderr = stderr;
					stdin.on('data', (chunk: Buffer) => receivedChunks.push(chunk));
					stdin.on('end', () => {
						stderr.end();
						(child as any).exitCode = 0;
						child.emit('close', 0);
					});
				}
				return child;
			}) as unknown as TarTransferDeps['spawn'];

			const res = await uploadDirTarRemote(tempDir, '/srv/dest', sshConfig, {
				spawn: mockSpawn,
				resolveSshPath: async () => 'ssh',
				buildSshArgs: () => ['-T', 'alice@dev.example.com'],
				resolveControlPath: async () => '/tmp/cm-up',
			});

			expect(res).toEqual({ success: true });
			expect(Buffer.concat(receivedChunks).toString('utf8')).toBe('fake-tar-payload');
			expect(sshArgsCaptured).toContain('ControlPath=/tmp/cm-up');
			expect(sshArgsCaptured[sshArgsCaptured.length - 1]).toContain('tar -xf - -C');
		});

		it('signals fallback: true when local tar binary is missing (ENOENT)', async () => {
			const mockSpawn = vi.fn((cmd: string) => {
				const child = new EventEmitter() as unknown as ChildProcess;
				(child as any).kill = vi.fn();
				(child as any).exitCode = null;
				if (cmd === 'tar') {
					(child as any).stdout = new PassThrough();
					(child as any).stderr = new PassThrough();
					queueMicrotask(() => {
						child.emit('error', Object.assign(new Error('spawn tar ENOENT'), { code: 'ENOENT' }));
					});
				} else {
					const stdin = new PassThrough();
					(child as any).stdin = stdin;
					(child as any).stderr = new PassThrough();
					stdin.resume();
					stdin.on('end', () => {
						(child as any).exitCode = 0;
						child.emit('close', 0);
					});
				}
				return child;
			}) as unknown as TarTransferDeps['spawn'];

			const res = await uploadDirTarRemote(tempDir, '/srv/dest', sshConfig, {
				spawn: mockSpawn,
				resolveSshPath: async () => 'ssh',
				buildSshArgs: () => ['-T', 'alice@dev.example.com'],
				resolveControlPath: async () => undefined,
			});

			expect(res.success).toBe(false);
			expect(res.fallback).toBe(true);
		});
	});
});
