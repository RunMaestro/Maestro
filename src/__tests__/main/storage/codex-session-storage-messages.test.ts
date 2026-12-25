/**
 * Tests for Codex session storage readSessionMessages - specifically verifying
 * that tool calls are properly parsed with toolUse for ToolCallCard rendering.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'path';

// Mock Electron app
vi.mock('electron', () => ({
	app: { getPath: () => '/tmp' },
}));

// The session cache lives under the app data folder (read with a CommonJS require of electron).
vi.mock('../../../main/utils/app-user-data', () => ({ getAppUserDataDir: () => '/tmp' }));

// Mock remote-fs
vi.mock('../../../main/utils/remote-fs', () => ({
	readFileRemote: vi.fn(),
	readFileFirstLineRemote: vi.fn(),
	readDirRemote: vi.fn(),
	statRemote: vi.fn(),
	listFilesWithStatsRemote: vi.fn(),
}));

// Mock fs (both default and named exports so SessionInfoCache & atomicWriteFile share the same mocks)
vi.mock('fs/promises', async () => (await import('../../helpers/mockFs')).createMockFsPromises());

// Transcript reads stream; feed them from the readFile stub above.
vi.mock('../../../shared/maestro-lib/storage/jsonl-stream', async () =>
	(await import('../../helpers/mockJsonlStream')).jsonlStreamFromReadFileMock()
);

// The real parse, wrapped so a test can make one read fail.
vi.mock('../../../main/transcript-parse/transcript-parse-pool', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../main/transcript-parse/transcript-parse-pool')>();
	return { ...actual, runTranscriptParse: vi.fn(actual.runTranscriptParse) };
});

import fs from 'fs/promises';
import { runTranscriptParse } from '../../../main/transcript-parse/transcript-parse-pool';
import { captureException } from '../../../main/utils/sentry';
import { CodexSessionStorage } from '../../../main/storage/codex-session-storage';
import {
	SESSION_INFO_CACHE_VERSION,
	fileFingerprint,
	setSessionInfoCacheForTest,
} from '../../../main/storage/session-info-cache';
import {
	listFilesWithStatsRemote,
	readDirRemote,
	readFileFirstLineRemote,
	readFileRemote,
	statRemote,
} from '../../../main/utils/remote-fs';
import { readFirstJsonlLine } from '../../../main/utils/jsonl-stream';
import type { SshRemoteConfig } from '../../../shared/types';
import type Store from 'electron-store';
import type { ClaudeSessionOriginsData } from '../../../main/stores/types';

/**
 * Create a realistic Codex v0.111.0 session JSONL content
 */
function createSessionContent(): string {
	const lines = [
		// Line 1: session metadata
		JSON.stringify({
			timestamp: '2026-03-08T03:10:29.069Z',
			type: 'session_meta',
			payload: {
				id: '019ccb6c-c0fd-7b70-92b7-558f514099c6',
				timestamp: '2026-03-08T03:10:28.101Z',
				cwd: 'C:\\Users\\test\\project',
				cli_version: '0.111.0',
			},
		}),
		// Line 2: user message
		JSON.stringify({
			timestamp: '2026-03-08T03:10:29.070Z',
			type: 'response_item',
			payload: {
				type: 'message',
				role: 'user',
				content: [{ type: 'input_text', text: 'Fix the bug in main.ts' }],
			},
		}),
		// Line 3: assistant message
		JSON.stringify({
			timestamp: '2026-03-08T03:10:33.000Z',
			type: 'response_item',
			payload: {
				type: 'message',
				role: 'assistant',
				content: [
					{
						type: 'output_text',
						text: "I'll review the code first.",
					},
				],
			},
		}),
		// Line 4: function_call
		JSON.stringify({
			timestamp: '2026-03-08T03:10:33.593Z',
			type: 'response_item',
			payload: {
				type: 'function_call',
				name: 'shell_command',
				arguments: '{"command":"cat main.ts","workdir":"C:\\\\Users\\\\test\\\\project"}',
				call_id: 'call_abc123',
			},
		}),
		// Line 5: function_call_output
		JSON.stringify({
			timestamp: '2026-03-08T03:10:40.169Z',
			type: 'response_item',
			payload: {
				type: 'function_call_output',
				call_id: 'call_abc123',
				output: 'Exit code: 0\nWall time: 1 seconds\nOutput:\nconst x = 1;',
			},
		}),
		// Line 6: custom_tool_call (apply_patch)
		JSON.stringify({
			timestamp: '2026-03-08T03:10:41.000Z',
			type: 'response_item',
			payload: {
				type: 'custom_tool_call',
				name: 'apply_patch',
				arguments:
					'{"patch":"--- a/main.ts\\n+++ b/main.ts\\n@@ -1 +1 @@\\n-const x = 1;\\n+const x = 2;"}',
				call_id: 'call_def456',
			},
		}),
		// Line 7: custom_tool_call_output
		JSON.stringify({
			timestamp: '2026-03-08T03:10:42.000Z',
			type: 'response_item',
			payload: {
				type: 'custom_tool_call_output',
				call_id: 'call_def456',
				output: 'Patch applied successfully',
			},
		}),
		// Line 8: final assistant message
		JSON.stringify({
			timestamp: '2026-03-08T03:10:44.000Z',
			type: 'response_item',
			payload: {
				type: 'message',
				role: 'assistant',
				content: [{ type: 'output_text', text: 'Fixed the bug.' }],
			},
		}),
	];
	return lines.join('\n');
}

describe('CodexSessionStorage - readSessionMessages', () => {
	let storage: CodexSessionStorage;

	beforeEach(() => {
		setSessionInfoCacheForTest('codex', null);
		storage = new CodexSessionStorage();
		vi.clearAllMocks();
	});

	it.each([
		[undefined, '~/.codex/sessions'],
		['~/.codex-work/', '~/.codex-work/sessions'],
		['$HOME/codex-work', '$HOME/codex-work/sessions'],
		['/srv/account with spaces', '/srv/account with spaces/sessions'],
	])('reads remote rollouts under the selected account %s', async (accountDir, sessionsDir) => {
		const sshConfig: SshRemoteConfig = {
			id: 'remote',
			name: 'Remote',
			host: 'example.test',
			port: 22,
			username: 'test',
			privateKeyPath: '',
			enabled: true,
			useSshConfig: false,
		};
		const sessionId = '019ccb6c-c0fd-7b70-92b7-558f514099c6';
		const filename = `rollout-2026-03-08T03-10-28-${sessionId}.jsonl`;
		setSessionInfoCacheForTest('codex', null);
		vi.mocked(listFilesWithStatsRemote).mockResolvedValue({
			success: true,
			data: [
				{
					path: `2026/03/08/${filename}`,
					size: 200,
					mtime: 1_776_000_000_000,
					birthtime: 0,
					ctime: 1_776_000_000_000,
				},
			],
		});
		vi.mocked(readFileRemote).mockResolvedValue({ success: true, data: createSessionContent() });

		const [listed] = await storage.listSessions('C:\\Users\\test\\project', sshConfig, accountDir);
		expect(listed?.sessionId).toBe(sessionId);
		expect(listFilesWithStatsRemote).toHaveBeenCalledWith(sessionsDir, [], sshConfig);
		expect(readDirRemote).not.toHaveBeenCalled();
		expect(statRemote).not.toHaveBeenCalled();
		expect(readFileRemote).toHaveBeenCalledWith(`${sessionsDir}/2026/03/08/${filename}`, sshConfig);
		expect(fs.readdir).not.toHaveBeenCalled();

		// Second call with unchanged (size, mtime) hits SessionInfoCache with 0 remote file reads.
		vi.mocked(readFileRemote).mockClear();
		const [cached] = await storage.listSessions('C:\\Users\\test\\project', sshConfig, accountDir);
		expect(cached?.sessionId).toBe(sessionId);
		expect(readFileRemote).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		'attaches persisted Relay origin using normalized keys: %s',
		async (normalized) => {
			const project = 'C:\\Users\\test\\project';
			const sessionId = '019ccb6c-c0fd-7b70-92b7-558f514099c6';
			const store = {
				get: vi.fn(() => ({
					[normalized ? path.resolve(project) : project]: {
						[sessionId]: { origin: 'relay', sessionName: 'Named', starred: true },
					},
				})),
			} as unknown as Store<ClaudeSessionOriginsData>;
			storage = new CodexSessionStorage(store);
			vi.spyOn(storage as any, 'findAllSessionFiles').mockResolvedValue([
				{
					filePath: '/fake/rollout.jsonl',
					filename: `rollout-20260308_031029-${sessionId}.jsonl`,
				},
			]);
			vi.mocked(fs.stat).mockResolvedValue({ size: 200, mtimeMs: Date.now() } as any);
			vi.mocked(fs.readFile).mockImplementation(async (file) => {
				if (String(file).includes('stats-cache'))
					throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				return createSessionContent();
			});
			const [listed] = await storage.listSessions(project);
			expect(listed).toMatchObject({
				sessionId,
				origin: 'relay',
				sessionName: 'Named',
				starred: true,
			});
		}
	);

	it('lists several projects from one walk of the rollouts, each as listSessions would', async () => {
		const project = 'C:\\Users\\test\\project';
		const findAll = vi.spyOn(storage as any, 'findAllSessionFiles').mockResolvedValue([
			{
				filePath: '/fake/rollout.jsonl',
				filename: 'rollout-20260308_031029-019ccb6c-c0fd-7b70-92b7-558f514099c6.jsonl',
			},
		]);
		vi.mocked(fs.stat).mockResolvedValue({ size: 200, mtimeMs: 1_000 } as any);
		vi.mocked(fs.readFile).mockImplementation(async (file) => {
			if (String(file).includes('stats-cache'))
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			return createSessionContent();
		});
		const byProject = await storage.listSessionsForProjects([project, '/elsewhere']);
		expect(findAll).toHaveBeenCalledTimes(1);
		const single = await storage.listSessions(project);
		expect(byProject.get(project)).toEqual(single);
		expect(byProject.get(project)).toHaveLength(1);
		expect(byProject.get('/elsewhere')).toEqual([]);
	});

	it('names an oversized rollout against the project its first line names, and an unreadable one against every project', async () => {
		const big = 200 * 1024 * 1024;
		vi.spyOn(storage as any, 'findAllSessionFiles').mockResolvedValue([
			{ filePath: '/fake/big-a.jsonl', filename: 'rollout-a.jsonl' },
			{ filePath: '/fake/big-unknown.jsonl', filename: 'rollout-b.jsonl' },
		]);
		vi.mocked(fs.stat).mockResolvedValue({ size: big, mtimeMs: 1_000 } as any);
		vi.mocked(readFirstJsonlLine).mockImplementation(async (file) =>
			String(file).includes('big-a')
				? JSON.stringify({ type: 'session_meta', payload: { cwd: '/work/a' } })
				: null
		);
		vi.mocked(fs.readFile).mockImplementation(async () => {
			throw new Error('no cache');
		});
		const skipped: Array<[string, number]> = [];
		const byProject = await storage.listSessionsForProjects(['/work/a', '/work/b'], undefined, {
			onSkippedFile: (projectPath, file) => skipped.push([projectPath, file.sizeBytes]),
		});
		expect(byProject.get('/work/a')).toEqual([]);
		expect(skipped).toEqual([
			['/work/a', big],
			['/work/a', big],
			['/work/b', big],
		]);
		const single = vi.fn();
		await storage.listSessions('/work/b', undefined, undefined, { onSkippedFile: single });
		expect(single).toHaveBeenCalledTimes(1);
	});

	it('counts a date folder it could not list against every project', async () => {
		vi.mocked(fs.access).mockResolvedValue(undefined);
		vi.mocked(fs.readdir).mockImplementation((async (dir: string) => {
			if (String(dir).endsWith('sessions')) return ['2026'];
			if (String(dir).endsWith('2026')) return ['11'];
			if (String(dir).endsWith('11')) return ['20', '21'];
			if (String(dir).endsWith('20')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
			return [];
		}) as never);
		vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => true, size: 1, mtimeMs: 1 } as any);
		vi.mocked(fs.readFile).mockImplementation(async () => {
			throw new Error('no cache');
		});
		const skipped: Array<[string, string]> = [];
		await storage.listSessionsForProjects(['/work/a', '/work/b'], undefined, {
			onSkippedFile: (projectPath, file) => skipped.push([projectPath, file.reason]),
		});
		expect(skipped).toEqual([
			['/work/a', 'unreadable'],
			['/work/b', 'unreadable'],
		]);
	});

	describe('a walk that cannot read everything', () => {
		const eacces = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
		const cachedSession = (projectPath: string) => ({
			sessionId: 'cached',
			projectPath,
			timestamp: '2026-01-20T10:00:00Z',
			modifiedAt: '2026-01-20T10:00:00Z',
			firstMessage: '',
			messageCount: 1,
			sizeBytes: 10,
			inputTokens: 1,
			outputTokens: 1,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			durationSeconds: 0,
		});
		/** Serve `entries` as the SessionInfoCache scope file, and nothing else through readFile. */
		function serveCache(
			entries: Record<
				string,
				{ session: ReturnType<typeof cachedSession>; size?: number; mtimeMs: number }
			>
		) {
			const cacheEntries = Object.fromEntries(
				Object.entries(entries).map(([key, entry]) => [
					key,
					{
						fingerprint: fileFingerprint(entry.size ?? 10, entry.mtimeMs),
						info: entry.session,
					},
				])
			);
			vi.mocked(fs.readFile).mockImplementation((async (file: string) => {
				if (String(file).includes('stats-cache')) {
					return JSON.stringify({
						version: SESSION_INFO_CACHE_VERSION,
						agentId: 'codex',
						scopeKey: 'test',
						savedAt: 1,
						entries: cacheEntries,
					});
				}
				throw new Error('no transcript');
			}) as never);
		}

		it('keeps the rollouts of a readable month when another cannot be listed, and the cache of the one it missed', async () => {
			const sessionsDir: string = (storage as any).getSessionsDir();
			const january = path.join(sessionsDir, '2026', '01', '20', 'rollout-jan.jsonl');
			const february = path.join(sessionsDir, '2026', '02', '03', 'rollout-feb.jsonl');
			serveCache({
				[january]: { session: cachedSession('/work/a'), size: 10, mtimeMs: 1 },
				[february]: { session: cachedSession('/work/a'), size: 10, mtimeMs: 1 },
			});
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(fs.readdir).mockImplementation((async (dir: string) => {
				if (dir === sessionsDir) return ['2026'];
				if (dir === path.join(sessionsDir, '2026')) return ['01', '02'];
				if (dir === path.join(sessionsDir, '2026', '01')) return ['20'];
				if (dir === path.join(sessionsDir, '2026', '02')) throw eacces();
				if (dir === path.join(sessionsDir, '2026', '01', '20')) return ['rollout-jan.jsonl'];
				return [];
			}) as never);
			vi.mocked(fs.stat).mockImplementation((async (target: string) => ({
				isDirectory: () => !String(target).endsWith('.jsonl'),
				size: 10,
				mtimeMs: 1,
			})) as never);
			const skipped: string[] = [];
			const byProject = await storage.listSessionsForProjects(['/work/a', '/work/b'], undefined, {
				onSkippedFile: (projectPath) => skipped.push(projectPath),
			});
			expect(byProject.get('/work/a')?.map((s) => s.sessionId)).toEqual(['cached']);
			expect(skipped).toEqual(['/work/a', '/work/b']);
			// February's entry is not pruned on a walk that could not see it.
			expect(fs.writeFile).not.toHaveBeenCalled();
		});

		it('says a sessions folder that is there but cannot be opened misses every project', async () => {
			vi.mocked(fs.access).mockRejectedValue(eacces());
			serveCache({});
			const skipped: Array<[string, string]> = [];
			await storage.listSessionsForProjects(['/work/a', '/work/b'], undefined, {
				onSkippedFile: (projectPath, file) => skipped.push([projectPath, file.reason]),
			});
			expect(skipped).toEqual([
				['/work/a', 'unreadable'],
				['/work/b', 'unreadable'],
			]);
		});

		it('never serves an older cached reading of a rollout now too large, and reads only a bounded header', async () => {
			const big = 200 * 1024 * 1024;
			vi.spyOn(storage as any, 'findAllSessionFiles').mockResolvedValue([
				{ filePath: '/fake/grown.jsonl', filename: 'rollout-grown.jsonl' },
			]);
			serveCache({
				'/fake/grown.jsonl': { session: cachedSession('/work/a'), size: 10, mtimeMs: 1 },
			});
			vi.mocked(fs.stat).mockResolvedValue({ size: big, mtimeMs: 1 } as any);
			vi.mocked(readFirstJsonlLine).mockResolvedValue(
				JSON.stringify({ type: 'session_meta', payload: { cwd: '/work/a' } })
			);
			const skipped = vi.fn();
			const byProject = await storage.listSessionsForProjects(['/work/a', '/work/b'], undefined, {
				onSkippedFile: skipped,
			});
			expect(byProject.get('/work/a')).toEqual([]);
			expect(skipped).toHaveBeenCalledTimes(1);
			expect(readFirstJsonlLine).toHaveBeenCalledWith('/fake/grown.jsonl', {
				maxBytes: expect.any(Number),
			});
		});

		it('names an unreadable rollout without reporting it as a bug, at the stat and at the read', async () => {
			vi.spyOn(storage as any, 'findAllSessionFiles').mockResolvedValue([
				{ filePath: '/fake/locked.jsonl', filename: 'rollout-locked.jsonl' },
				{ filePath: '/fake/unread.jsonl', filename: 'rollout-unread.jsonl' },
			]);
			serveCache({});
			vi.mocked(fs.stat).mockImplementation((async (file: string) => {
				if (String(file).includes('locked')) throw eacces();
				return { size: 10, mtimeMs: 1 };
			}) as never);
			vi.mocked(runTranscriptParse).mockRejectedValueOnce(eacces());
			const skipped: string[] = [];
			await storage.listSessionsForProjects(['/work/a', '/work/b'], undefined, {
				onSkippedFile: (projectPath, file) => skipped.push(`${projectPath} ${file.reason}`),
			});
			expect(skipped).toContain('/work/a unreadable');
			expect(skipped.filter((entry) => entry === '/work/a unreadable')).toHaveLength(2);
			expect(captureException).not.toHaveBeenCalled();
		});
	});

	it('keeps distinct response items around malformed rows after shared native parsing', async () => {
		vi.spyOn(storage, 'findSessionFile').mockResolvedValue('/isolated/rollout.jsonl');
		vi.mocked(fs.readFile).mockResolvedValue(
			'broken\n' +
				[
					{
						type: 'response_item',
						payload: {
							type: 'message',
							id: 'one',
							role: 'user',
							content: [{ type: 'input_text', text: 'same' }],
						},
					},
					{
						type: 'response_item',
						payload: {
							type: 'message',
							id: 'two',
							role: 'user',
							content: [{ type: 'input_text', text: 'same' }],
						},
					},
				]
					.map((r) => JSON.stringify(r))
					.join('\n')
		);
		const result = await storage.readSessionMessages('/project', 's', { offset: 0, limit: 50 });
		expect(result.messages.map((m) => m.uuid)).toEqual(['one', 'two']);
	});

	it('should parse function_call entries with toolUse', async () => {
		const content = createSessionContent();

		// Mock findSessionFile to return a path
		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/test.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue(content);

		const result = await storage.readSessionMessages('C:\\Users\\test\\project', 'test-session', {
			offset: 0,
			limit: 50,
		});

		expect(result.messages.length).toBeGreaterThan(0);

		// Find the shell_command tool call message
		const shellMsg = result.messages.find((m) => m.content === 'Tool: shell_command');
		expect(shellMsg).toBeDefined();
		expect(shellMsg!.toolUse).toBeDefined();
		expect(Array.isArray(shellMsg!.toolUse)).toBe(true);

		const toolUseArr = shellMsg!.toolUse as any[];
		expect(toolUseArr.length).toBe(1);
		expect(toolUseArr[0].tool).toBe('shell_command');
		expect(toolUseArr[0].state).toBeDefined();
		expect(toolUseArr[0].state.status).toBe('completed');
		expect(toolUseArr[0].state.input).toBeDefined();
		expect(toolUseArr[0].state.output).toBe(
			'Exit code: 0\nWall time: 1 seconds\nOutput:\nconst x = 1;'
		);
	});

	it('should parse custom_tool_call entries with toolUse', async () => {
		const content = createSessionContent();

		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/test.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue(content);

		const result = await storage.readSessionMessages('C:\\Users\\test\\project', 'test-session', {
			offset: 0,
			limit: 50,
		});

		const patchMsg = result.messages.find((m) => m.content === 'Tool: apply_patch');
		expect(patchMsg).toBeDefined();
		expect(patchMsg!.toolUse).toBeDefined();

		const toolUseArr = patchMsg!.toolUse as any[];
		expect(toolUseArr[0].tool).toBe('apply_patch');
		expect(toolUseArr[0].state.output).toBe('Patch applied successfully');
	});

	it('should NOT create messages for function_call_output entries', async () => {
		const content = createSessionContent();

		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/test.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue(content);

		const result = await storage.readSessionMessages('C:\\Users\\test\\project', 'test-session', {
			offset: 0,
			limit: 50,
		});

		// Should have: user msg, assistant msg, shell_command tool, apply_patch tool, final assistant msg = 5
		expect(result.messages.length).toBe(5);

		// Verify no message contains raw output text as content
		const outputMsg = result.messages.find((m) => m.content.includes('Exit code:'));
		expect(outputMsg).toBeUndefined();
	});

	it('should render plain text messages without toolUse', async () => {
		const content = createSessionContent();

		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/test.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue(content);

		const result = await storage.readSessionMessages('C:\\Users\\test\\project', 'test-session', {
			offset: 0,
			limit: 50,
		});

		const textMsg = result.messages.find((m) => m.content === "I'll review the code first.");
		expect(textMsg).toBeDefined();
		expect(textMsg!.toolUse).toBeUndefined();
	});

	it('toolUse array entries should satisfy ToolCallCard interface', async () => {
		const content = createSessionContent();

		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/test.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue(content);

		const result = await storage.readSessionMessages('C:\\Users\\test\\project', 'test-session', {
			offset: 0,
			limit: 50,
		});

		// Check all messages with toolUse
		for (const msg of result.messages) {
			if (msg.toolUse) {
				const arr = msg.toolUse as any[];
				expect(Array.isArray(arr)).toBe(true);
				expect(arr.length).toBeGreaterThan(0);

				for (const entry of arr) {
					// Must have 'tool' or 'name' for getToolName()
					expect(entry.tool || entry.name).toBeTruthy();
					// Must have state for ToolCallCard rendering
					expect(entry.state).toBeDefined();
					expect(entry.state.status).toBeDefined();
				}
			}
		}
	});

	it('should handle function_call_output with no matching call_id', async () => {
		const lines = [
			JSON.stringify({
				timestamp: '2026-03-08T03:10:29.069Z',
				type: 'session_meta',
				payload: {
					id: 'orphan-test-session',
					timestamp: '2026-03-08T03:10:28.101Z',
					cwd: 'C:\\Users\\test\\project',
				},
			}),
			// Output without a preceding tool call
			JSON.stringify({
				timestamp: '2026-03-08T03:10:40.000Z',
				type: 'response_item',
				payload: {
					type: 'function_call_output',
					call_id: 'call_nonexistent',
					output: 'Orphaned output text',
				},
			}),
		];
		const content = lines.join('\n');

		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/orphan.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue(content);

		const result = await storage.readSessionMessages('C:\\Users\\test\\project', 'orphan-session', {
			offset: 0,
			limit: 50,
		});

		// Should create a standalone message with the output text
		const orphanMsg = result.messages.find((m) => m.content === 'Orphaned output text');
		expect(orphanMsg).toBeDefined();
		expect(orphanMsg!.toolUse).toBeUndefined();
	});

	it('should handle empty session file', async () => {
		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/empty.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue('');

		const result = await storage.readSessionMessages('C:\\Users\\test\\project', 'empty-session', {
			offset: 0,
			limit: 50,
		});

		expect(result.messages).toEqual([]);
		expect(result.total).toBe(0);
	});

	it('should handle session file with only malformed JSON lines', async () => {
		const content = 'not json line 1\nalso not json\n{broken json';

		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/bad.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue(content);

		const result = await storage.readSessionMessages('C:\\Users\\test\\project', 'bad-session', {
			offset: 0,
			limit: 50,
		});

		// Malformed lines should be silently skipped
		expect(result.messages).toEqual([]);
		expect(result.total).toBe(0);
	});

	it('should handle legacy item.completed tool_call and tool_result entries', async () => {
		const lines = [
			JSON.stringify({
				timestamp: '2026-03-08T03:10:29.069Z',
				type: 'session_meta',
				payload: {
					id: 'legacy-test',
					timestamp: '2026-03-08T03:10:28.101Z',
					cwd: 'C:\\Users\\test\\project',
				},
			}),
			JSON.stringify({
				timestamp: '2026-03-08T03:10:33.000Z',
				type: 'item.completed',
				item: {
					id: 'item_tool1',
					type: 'tool_call',
					tool: 'shell',
					args: { command: ['echo', 'hello'] },
				},
			}),
			JSON.stringify({
				timestamp: '2026-03-08T03:10:34.000Z',
				type: 'item.completed',
				item: {
					id: 'item_result1',
					type: 'tool_result',
					output: 'hello',
				},
			}),
		];
		const content = lines.join('\n');

		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/legacy.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue(content);

		const result = await storage.readSessionMessages('C:\\Users\\test\\project', 'legacy-session', {
			offset: 0,
			limit: 50,
		});

		// Should have tool_call message and tool_result message
		const toolMsg = result.messages.find((m) => m.content === 'Tool: shell');
		expect(toolMsg).toBeDefined();
		expect(toolMsg!.toolUse).toBeDefined();

		const resultMsg = result.messages.find((m) => m.content === 'hello');
		expect(resultMsg).toBeDefined();
	});

	it('should handle function_call_output with empty output string', async () => {
		const lines = [
			JSON.stringify({
				timestamp: '2026-03-08T03:10:29.069Z',
				type: 'session_meta',
				payload: {
					id: 'empty-output-test',
					cwd: 'C:\\Users\\test\\project',
				},
			}),
			JSON.stringify({
				timestamp: '2026-03-08T03:10:33.000Z',
				type: 'response_item',
				payload: {
					type: 'function_call',
					name: 'write_file',
					arguments: '{"path":"test.txt"}',
					call_id: 'call_empty_out',
				},
			}),
			JSON.stringify({
				timestamp: '2026-03-08T03:10:34.000Z',
				type: 'response_item',
				payload: {
					type: 'function_call_output',
					call_id: 'call_empty_out',
					output: '',
				},
			}),
		];
		const content = lines.join('\n');

		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/empty-out.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue(content);

		const result = await storage.readSessionMessages(
			'C:\\Users\\test\\project',
			'empty-output-session',
			{ offset: 0, limit: 50 }
		);

		// The tool call should exist and have its output merged (even if empty)
		const toolMsg = result.messages.find((m) => m.content === 'Tool: write_file');
		expect(toolMsg).toBeDefined();
		const toolUseArr = toolMsg!.toolUse as any[];
		expect(toolUseArr[0].state.status).toBe('completed');
		expect(toolUseArr[0].state.output).toBe('');
	});

	it('merges a tool output into a call older than the page instead of adding a message', async () => {
		// Messages are paged without holding the whole rollout (#1862). A call that
		// has scrolled out of the page still exists, so its output must merge, not
		// surface as a standalone message that would change the count and the page.
		const message = (i: number) =>
			JSON.stringify({
				timestamp: '2026-03-08T03:10:30.000Z',
				type: 'response_item',
				payload: {
					type: 'message',
					role: i % 2 === 0 ? 'user' : 'assistant',
					id: `msg_${i}`,
					content: [{ type: 'input_text', text: `message ${i}` }],
				},
			});
		const lines = [
			JSON.stringify({
				timestamp: '2026-03-08T03:10:29.000Z',
				type: 'response_item',
				payload: {
					type: 'function_call',
					name: 'shell_command',
					arguments: '{"command":"ls"}',
					call_id: 'call_old',
				},
			}),
			...Array.from({ length: 200 }, (_, i) => message(i)),
			JSON.stringify({
				timestamp: '2026-03-08T03:11:00.000Z',
				type: 'response_item',
				payload: { type: 'function_call_output', call_id: 'call_old', output: 'a.txt' },
			}),
		];
		vi.spyOn(storage as any, 'findSessionFile').mockResolvedValue(
			'/home/user/.codex/sessions/2026/03/08/long.jsonl'
		);
		vi.mocked(fs.readFile).mockResolvedValue(lines.join('\n'));

		const page = await storage.readSessionMessages('C:\\Users\\test\\project', 'long-session', {
			offset: 0,
			limit: 5,
		});
		const everything = await storage.readSessionMessages(
			'C:\\Users\\test\\project',
			'long-session',
			{ offset: 0, limit: 1000 }
		);

		expect(page.total).toBe(201);
		expect(everything.total).toBe(201);
		expect(page.messages.map((m) => m.content)).toEqual(
			everything.messages.slice(-5).map((m) => m.content)
		);
		expect(page.messages.some((m) => m.content === 'a.txt')).toBe(false);
		const call = everything.messages[0].toolUse as any[];
		expect(call[0].state).toMatchObject({ status: 'completed', output: 'a.txt' });
	});

	it('finds an ISO-named rollout by its header without reading other rollouts whole', async () => {
		// Current rollout names carry an ISO timestamp the filename pattern does
		// not match, so the lookup falls back to each file's header. It must read
		// only that header: the fallback runs for every rollout until the match,
		// and a rollout can be hundreds of MB (#1862).
		// Built with path.join because the lookup joins with the platform
		// separator: on Windows it asks for `\home\user\...`, not `/home/user/...`.
		const sessionsDir = path.join('/home/user/.codex', 'sessions');
		const dir = path.join(sessionsDir, '2026', '03', '08');
		const other = path.join(
			dir,
			'rollout-2026-03-08T03-10-28-019ccb6c-0000-7000-8000-000000000001.jsonl'
		);
		const target = path.join(
			dir,
			'rollout-2026-03-08T03-12-00-019ccb6c-c0fd-7b70-92b7-558f514099c6.jsonl'
		);
		vi.spyOn(storage as any, 'getSessionsDir').mockReturnValue(sessionsDir);
		vi.mocked(fs.access).mockResolvedValue(undefined);
		vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => true } as any);
		vi.mocked(fs.readdir)
			.mockResolvedValueOnce(['2026'] as any)
			.mockResolvedValueOnce(['03'] as any)
			.mockResolvedValueOnce(['08'] as any)
			.mockResolvedValueOnce([path.basename(other), path.basename(target)] as any);
		const headers: Record<string, string> = {
			[other]: JSON.stringify({ type: 'session_meta', payload: { id: 'someone-else' } }),
			[target]: JSON.stringify({
				type: 'session_meta',
				payload: { id: '019ccb6c-c0fd-7b70-92b7-558f514099c6' },
			}),
		};
		vi.mocked(readFirstJsonlLine).mockImplementation(async (filePath) => headers[filePath]);
		vi.mocked(fs.readFile).mockResolvedValue(createSessionContent());

		const result = await storage.readSessionMessages(
			'C:\\Users\\test\\project',
			'019ccb6c-c0fd-7b70-92b7-558f514099c6',
			{ offset: 0, limit: 50 }
		);

		expect(result.total).toBeGreaterThan(0);
		expect(readFirstJsonlLine).toHaveBeenCalledWith(
			other,
			expect.objectContaining({ maxBytes: 64 * 1024 })
		);
		// The only whole read is the transcript stream of the match.
		expect(vi.mocked(fs.readFile).mock.calls.map(([p]) => p)).toEqual([target]);
	});

	it('does not cache legacy header-derived session IDs by path alone while keeping filename-encoded IDs cached', async () => {
		const dir = '/home/user/.codex/sessions/2026/03/08';
		const legacyFile = `${dir}/legacy-custom.jsonl`;
		const rolloutFile = `${dir}/rollout-20260308_031200-deadbeef-1111.jsonl`;
		const findAllSpy = vi.spyOn(storage as any, 'findAllSessionFiles').mockResolvedValue(
			[legacyFile, rolloutFile].map((filePath) => ({
				filePath,
				filename: filePath.split('/').pop(),
			}))
		);
		vi.mocked(fs.access).mockResolvedValue(undefined);

		let legacyHeaderId = 'header-session-old';
		vi.mocked(readFirstJsonlLine).mockImplementation(async (filePath) => {
			if (filePath === legacyFile) {
				return JSON.stringify({ type: 'session_meta', payload: { id: legacyHeaderId } });
			}
			return null;
		});

		// First lookup resolves legacy header-derived ID and also sees filename-encoded rollout.
		expect(await storage.findSessionFile('header-session-old')).toBe(legacyFile);
		expect(await storage.findSessionFile('deadbeef-1111')).toBe(rolloutFile);

		// Filename-encoded ID is cached: repeat lookup succeeds via fs.access without re-walking.
		const callsBeforeCachedHit = findAllSpy.mock.calls.length;
		expect(await storage.findSessionFile('deadbeef-1111')).toBe(rolloutFile);
		expect(findAllSpy.mock.calls.length).toBe(callsBeforeCachedHit);

		// Rewrite the legacy file header in place: old header ID must NOT match a stale cache entry.
		legacyHeaderId = 'header-session-new';
		expect(await storage.findSessionFile('header-session-old')).toBeNull();
		expect(await storage.findSessionFile('header-session-new')).toBe(legacyFile);
	});

	it('checks all filename IDs before reading any headers and uses bounded first-line read for remote legacy files >64 KiB', async () => {
		const sshConfig: SshRemoteConfig = {
			id: 'ssh-codex',
			name: 'dev',
			host: 'dev.example.com',
			port: 22,
			username: 'alice',
			enabled: true,
		};
		const legacyBig = '~/.codex/sessions/2026/01/01/legacy-big.jsonl';
		const filenameMatch = '~/.codex/sessions/2026/01/02/rollout-20260102_010203-aaaa-bbbb.jsonl';
		vi.spyOn(storage as any, 'findAllRemoteSessionFilesWithStats').mockResolvedValue([
			{ filePath: legacyBig, filename: 'legacy-big.jsonl', size: 512 * 1024, mtime: 1000 },
			{
				filePath: filenameMatch,
				filename: 'rollout-20260102_010203-aaaa-bbbb.jsonl',
				size: 1024,
				mtime: 2000,
			},
		]);

		// Filename match later in the list must resolve with ZERO header reads.
		expect(await storage.findSessionFile('aaaa-bbbb', undefined, sshConfig)).toBe(filenameMatch);
		expect(readFileFirstLineRemote).not.toHaveBeenCalled();

		// Legacy remote file >64 KiB resolves via bounded first-line read (not readFileRemote maxBytes).
		vi.mocked(readFileFirstLineRemote).mockResolvedValueOnce({
			success: true,
			data: JSON.stringify({ type: 'session_meta', payload: { id: 'legacy-over-64k' } }),
		});
		expect(await storage.findSessionFile('legacy-over-64k', undefined, sshConfig)).toBe(legacyBig);
		expect(readFileFirstLineRemote).toHaveBeenCalledWith(legacyBig, sshConfig, 64 * 1024);
		expect(readFileRemote).not.toHaveBeenCalled();
	});

	describe('remote header memo', () => {
		const sshConfig: SshRemoteConfig = {
			id: 'ssh-codex',
			name: 'dev',
			host: 'dev.example.com',
			port: 22,
			username: 'alice',
			privateKeyPath: '',
			enabled: true,
		};
		const dir = '~/.codex/sessions/2026/01/01';
		const fileA = `${dir}/legacy-a.jsonl`;
		const fileB = `${dir}/legacy-b.jsonl`;
		let listing: Array<{ filePath: string; filename: string; size: number; mtimeMs: number }>;
		let headers: Record<string, string>;

		beforeEach(() => {
			listing = [
				{ filePath: fileA, filename: 'legacy-a.jsonl', size: 100, mtimeMs: 1000 },
				{ filePath: fileB, filename: 'legacy-b.jsonl', size: 200, mtimeMs: 2000 },
			];
			headers = {
				[fileA]: JSON.stringify({ type: 'session_meta', payload: { id: 'id-a' } }),
				[fileB]: JSON.stringify({ type: 'session_meta', payload: { id: 'id-b' } }),
			};
			vi.spyOn(storage as any, 'findAllRemoteSessionFilesWithStats').mockImplementation(
				async () => listing
			);
			vi.mocked(readFileFirstLineRemote).mockImplementation(async (filePath) => ({
				success: true,
				data: headers[filePath],
			}));
		});

		it('reads each unchanged header once, so a repeated miss spawns no header reads', async () => {
			expect(await storage.findSessionFile('missing', undefined, sshConfig)).toBeNull();
			expect(readFileFirstLineRemote).toHaveBeenCalledTimes(2);

			expect(await storage.findSessionFile('missing', undefined, sshConfig)).toBeNull();
			// A header seen during the miss answers a later lookup with no read.
			expect(await storage.findSessionFile('id-b', undefined, sshConfig)).toBe(fileB);
			expect(readFileFirstLineRemote).toHaveBeenCalledTimes(2);
		});

		it('re-reads only a rollout whose size or mtime changed, so a rewritten header stops matching', async () => {
			expect(await storage.findSessionFile('id-a', undefined, sshConfig)).toBe(fileA);
			vi.mocked(readFileFirstLineRemote).mockClear();

			headers[fileA] = JSON.stringify({ type: 'session_meta', payload: { id: 'id-a2' } });
			listing[0] = { ...listing[0], size: 150, mtimeMs: 3000 };

			expect(await storage.findSessionFile('id-a', undefined, sshConfig)).toBeNull();
			expect(await storage.findSessionFile('id-a2', undefined, sshConfig)).toBe(fileA);
			// fileA once for its new stamp, fileB once (first seen now).
			expect(vi.mocked(readFileFirstLineRemote).mock.calls.map(([p]) => p)).toEqual([fileA, fileB]);
		});

		it('does not remember a failed read, so an ssh hiccup never pins a miss', async () => {
			vi.mocked(readFileFirstLineRemote).mockImplementationOnce(async () => ({
				success: false,
				error: 'ssh: connection reset',
			}));
			expect(await storage.findSessionFile('id-a', undefined, sshConfig)).toBeNull();
			expect(await storage.findSessionFile('id-a', undefined, sshConfig)).toBe(fileA);
		});

		it('shares one header read per file across concurrent lookups', async () => {
			const [missing, found] = await Promise.all([
				storage.findSessionFile('missing', undefined, sshConfig),
				storage.findSessionFile('id-b', undefined, sshConfig),
			]);
			expect(missing).toBeNull();
			expect(found).toBe(fileB);
			expect(vi.mocked(readFileFirstLineRemote).mock.calls.map(([p]) => p)).toEqual([fileA, fileB]);
		});

		it('keeps headers per remote', async () => {
			await storage.findSessionFile('missing', undefined, sshConfig);
			await storage.findSessionFile('missing', undefined, { ...sshConfig, id: 'ssh-other' });
			expect(readFileFirstLineRemote).toHaveBeenCalledTimes(4);
		});
	});
});
