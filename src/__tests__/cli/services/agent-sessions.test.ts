/**
 * @file agent-sessions.test.ts
 * @description Tests for the CLI agent-sessions service
 *
 * Tests session listing from Claude Code's .jsonl files on disk.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { listClaudeSessions } from '../../../cli/services/agent-sessions';
import { readClaudeSubagentTranscriptsSync } from '../../../shared/claudeSessionUsage';

// Mock fs
vi.mock('fs', async () => (await import('../../helpers/mockFs')).createMockFsSync());

// The fs mock above answers every readdirSync with the session listing, which
// would hand the session files back as their own "subagents". Subagent reads are
// stubbed instead and driven per test.
vi.mock('../../../shared/claudeSessionUsage', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/claudeSessionUsage')>()),
	readClaudeSubagentTranscriptsSync: vi.fn(() => []),
}));

// Mock os
vi.mock('os', () => ({
	homedir: vi.fn(() => '/home/testuser'),
	platform: vi.fn(() => 'darwin'),
}));

describe('listClaudeSessions', () => {
	const projectPath = '/path/to/project';
	// encodeClaudeProjectPath: replace all non-alphanumeric with -
	const encodedPath = '-path-to-project';
	const sessionsDir = path.join('/home/testuser', '.claude', 'projects', encodedPath);

	const makeJsonlContent = (
		opts: {
			userMessage?: string;
			assistantMessage?: string;
			timestamp?: string;
			inputTokens?: number;
			outputTokens?: number;
		} = {}
	) => {
		const lines: string[] = [];
		const ts = opts.timestamp || '2026-02-08T10:00:00.000Z';

		if (opts.userMessage) {
			lines.push(
				JSON.stringify({
					type: 'user',
					timestamp: ts,
					message: { role: 'user', content: opts.userMessage },
				})
			);
		}
		if (opts.assistantMessage) {
			lines.push(
				JSON.stringify({
					type: 'assistant',
					timestamp: ts,
					message: { role: 'assistant', content: opts.assistantMessage },
				})
			);
		}
		if (opts.inputTokens || opts.outputTokens) {
			lines.push(
				JSON.stringify({
					type: 'result',
					timestamp: ts,
					usage: {
						input_tokens: opts.inputTokens || 0,
						output_tokens: opts.outputTokens || 0,
					},
				})
			);
		}
		return lines.join('\n');
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('should return empty result when project directory does not exist', () => {
		vi.mocked(fs.existsSync).mockReturnValue(false);

		const result = listClaudeSessions(projectPath);

		expect(result.sessions).toEqual([]);
		expect(result.totalCount).toBe(0);
	});

	it('should parse session files and return sorted results', () => {
		vi.mocked(fs.existsSync).mockImplementation((p) => {
			if (p === sessionsDir) return true;
			// Origins file doesn't exist
			return false;
		});

		vi.mocked(fs.readdirSync).mockReturnValue([
			'session-old.jsonl' as unknown as fs.Dirent,
			'session-new.jsonl' as unknown as fs.Dirent,
		]);

		vi.mocked(fs.statSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('session-old')) {
				return { size: 500, mtimeMs: new Date('2026-02-01T00:00:00Z').getTime() } as fs.Stats;
			}
			return { size: 800, mtimeMs: new Date('2026-02-08T00:00:00Z').getTime() } as fs.Stats;
		});

		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('session-old')) {
				return makeJsonlContent({
					userMessage: 'Old task',
					assistantMessage: 'Old response',
					timestamp: '2026-02-01T00:00:00.000Z',
					inputTokens: 100,
					outputTokens: 50,
				});
			}
			if (pStr.includes('session-new')) {
				return makeJsonlContent({
					userMessage: 'New task',
					assistantMessage: 'New response',
					timestamp: '2026-02-08T00:00:00.000Z',
					inputTokens: 200,
					outputTokens: 100,
				});
			}
			// Origins store - not found
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		const result = listClaudeSessions(projectPath);

		expect(result.totalCount).toBe(2);
		expect(result.sessions).toHaveLength(2);
		// Newest first
		expect(result.sessions[0].sessionId).toBe('session-new');
		expect(result.sessions[1].sessionId).toBe('session-old');
	});

	it('should skip empty (0-byte) session files', () => {
		vi.mocked(fs.existsSync).mockImplementation((p) => {
			if (p === sessionsDir) return true;
			return false;
		});

		vi.mocked(fs.readdirSync).mockReturnValue([
			'session-empty.jsonl' as unknown as fs.Dirent,
			'session-valid.jsonl' as unknown as fs.Dirent,
		]);

		vi.mocked(fs.statSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('session-empty')) {
				return { size: 0, mtimeMs: Date.now() } as fs.Stats;
			}
			return { size: 500, mtimeMs: Date.now() } as fs.Stats;
		});

		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('session-valid')) {
				return makeJsonlContent({
					userMessage: 'Hello',
					assistantMessage: 'Hi there',
				});
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		const result = listClaudeSessions(projectPath);

		expect(result.totalCount).toBe(1);
		expect(result.sessions[0].sessionId).toBe('session-valid');
	});

	it('should apply limit to results', () => {
		vi.mocked(fs.existsSync).mockImplementation((p) => {
			if (p === sessionsDir) return true;
			return false;
		});

		vi.mocked(fs.readdirSync).mockReturnValue([
			'session-1.jsonl' as unknown as fs.Dirent,
			'session-2.jsonl' as unknown as fs.Dirent,
			'session-3.jsonl' as unknown as fs.Dirent,
		]);

		vi.mocked(fs.statSync).mockReturnValue({
			size: 500,
			mtimeMs: Date.now(),
		} as fs.Stats);

		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('.jsonl')) {
				return makeJsonlContent({ userMessage: 'Task', assistantMessage: 'Response' });
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		const result = listClaudeSessions(projectPath, { limit: 2 });

		expect(result.totalCount).toBe(3);
		expect(result.sessions).toHaveLength(2);
	});

	it('should skip sessions for pagination', () => {
		vi.mocked(fs.existsSync).mockImplementation((p) => {
			if (p === sessionsDir) return true;
			return false;
		});

		vi.mocked(fs.readdirSync).mockReturnValue([
			'session-a.jsonl' as unknown as fs.Dirent,
			'session-b.jsonl' as unknown as fs.Dirent,
			'session-c.jsonl' as unknown as fs.Dirent,
		]);

		vi.mocked(fs.statSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('session-a')) return { size: 500, mtimeMs: 3000 } as fs.Stats;
			if (pStr.includes('session-b')) return { size: 500, mtimeMs: 2000 } as fs.Stats;
			return { size: 500, mtimeMs: 1000 } as fs.Stats;
		});

		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('.jsonl')) {
				return makeJsonlContent({ userMessage: 'Task', assistantMessage: 'Response' });
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		// Skip first 2, get the last one
		const result = listClaudeSessions(projectPath, { skip: 2, limit: 10 });

		expect(result.totalCount).toBe(3);
		expect(result.sessions).toHaveLength(1);
		// Sorted newest first: session-a (3000), session-b (2000), session-c (1000)
		// After skip 2, only session-c remains
		expect(result.sessions[0].sessionId).toBe('session-c');
	});

	it('should combine skip and limit for pagination', () => {
		vi.mocked(fs.existsSync).mockImplementation((p) => {
			if (p === sessionsDir) return true;
			return false;
		});

		vi.mocked(fs.readdirSync).mockReturnValue([
			'session-1.jsonl' as unknown as fs.Dirent,
			'session-2.jsonl' as unknown as fs.Dirent,
			'session-3.jsonl' as unknown as fs.Dirent,
			'session-4.jsonl' as unknown as fs.Dirent,
		]);

		vi.mocked(fs.statSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('session-1')) return { size: 500, mtimeMs: 4000 } as fs.Stats;
			if (pStr.includes('session-2')) return { size: 500, mtimeMs: 3000 } as fs.Stats;
			if (pStr.includes('session-3')) return { size: 500, mtimeMs: 2000 } as fs.Stats;
			return { size: 500, mtimeMs: 1000 } as fs.Stats;
		});

		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('.jsonl')) {
				return makeJsonlContent({ userMessage: 'Task', assistantMessage: 'Response' });
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		// Skip 1, take 2 → sessions 2 and 3
		const result = listClaudeSessions(projectPath, { skip: 1, limit: 2 });

		expect(result.totalCount).toBe(4);
		expect(result.sessions).toHaveLength(2);
		expect(result.sessions[0].sessionId).toBe('session-2');
		expect(result.sessions[1].sessionId).toBe('session-3');
	});

	it('should filter sessions by search keyword in first message', () => {
		vi.mocked(fs.existsSync).mockImplementation((p) => {
			if (p === sessionsDir) return true;
			return false;
		});

		vi.mocked(fs.readdirSync).mockReturnValue([
			'session-auth.jsonl' as unknown as fs.Dirent,
			'session-tests.jsonl' as unknown as fs.Dirent,
		]);

		vi.mocked(fs.statSync).mockReturnValue({
			size: 500,
			mtimeMs: Date.now(),
		} as fs.Stats);

		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('session-auth')) {
				return makeJsonlContent({
					userMessage: 'Fix the authentication flow',
					assistantMessage: 'I will help fix auth',
				});
			}
			if (pStr.includes('session-tests')) {
				return makeJsonlContent({
					userMessage: 'Write unit tests',
					assistantMessage: 'I will write tests',
				});
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		const result = listClaudeSessions(projectPath, { search: 'auth' });

		expect(result.totalCount).toBe(2);
		expect(result.filteredCount).toBe(1);
		expect(result.sessions).toHaveLength(1);
		expect(result.sessions[0].sessionId).toBe('session-auth');
	});

	it('should attach session names from origins store', () => {
		vi.mocked(os.platform).mockReturnValue('darwin');

		vi.mocked(fs.existsSync).mockImplementation((p) => {
			if (p === sessionsDir) return true;
			return false;
		});

		vi.mocked(fs.readdirSync).mockReturnValue(['session-named.jsonl' as unknown as fs.Dirent]);

		vi.mocked(fs.statSync).mockReturnValue({
			size: 500,
			mtimeMs: Date.now(),
		} as fs.Stats);

		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.endsWith('maestro-claude-session-origins.json')) {
				return JSON.stringify({
					origins: {
						[projectPath]: {
							'session-named': {
								origin: 'user',
								sessionName: 'My Named Session',
								starred: true,
							},
						},
					},
				});
			}
			if (pStr.includes('session-named.jsonl')) {
				return makeJsonlContent({
					userMessage: 'Do something',
					assistantMessage: 'Done',
				});
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		const result = listClaudeSessions(projectPath);

		expect(result.sessions).toHaveLength(1);
		expect(result.sessions[0].sessionName).toBe('My Named Session');
		expect(result.sessions[0].starred).toBe(true);
		expect(result.sessions[0].origin).toBe('user');
	});

	// The origins store used to be read from a hard-coded `Maestro` folder that
	// ignored MAESTRO_USER_DATA, so an agent the app spawned with a dev data dir
	// listed its sessions without their names. It now shares the CLI's resolver.
	it('reads the origins store from MAESTRO_USER_DATA', () => {
		const saved = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = '/data/maestro-dev';
		const originsPath = path.join(
			path.resolve('/data/maestro-dev'),
			'maestro-claude-session-origins.json'
		);
		try {
			vi.mocked(fs.existsSync).mockImplementation((p) => p === sessionsDir);
			vi.mocked(fs.readdirSync).mockReturnValue(['session-named.jsonl' as unknown as fs.Dirent]);
			vi.mocked(fs.statSync).mockReturnValue({ size: 500, mtimeMs: Date.now() } as fs.Stats);
			vi.mocked(fs.readFileSync).mockImplementation((p) => {
				const pStr = p.toString();
				if (pStr === originsPath) {
					return JSON.stringify({
						origins: { [projectPath]: { 'session-named': { sessionName: 'From Dev Data' } } },
					});
				}
				if (pStr.includes('session-named.jsonl')) {
					return makeJsonlContent({ userMessage: 'Do something', assistantMessage: 'Done' });
				}
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});

			const result = listClaudeSessions(projectPath);

			expect(result.sessions[0].sessionName).toBe('From Dev Data');
		} finally {
			if (saved === undefined) delete process.env.MAESTRO_USER_DATA;
			else process.env.MAESTRO_USER_DATA = saved;
		}
	});

	it('should search in session names from origins store', () => {
		vi.mocked(os.platform).mockReturnValue('darwin');

		vi.mocked(fs.existsSync).mockImplementation((p) => {
			if (p === sessionsDir) return true;
			return false;
		});

		vi.mocked(fs.readdirSync).mockReturnValue([
			'session-1.jsonl' as unknown as fs.Dirent,
			'session-2.jsonl' as unknown as fs.Dirent,
		]);

		vi.mocked(fs.statSync).mockReturnValue({
			size: 500,
			mtimeMs: Date.now(),
		} as fs.Stats);

		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.endsWith('maestro-claude-session-origins.json')) {
				return JSON.stringify({
					origins: {
						[projectPath]: {
							'session-1': {
								origin: 'user',
								sessionName: 'Refactor auth module',
							},
							'session-2': {
								origin: 'user',
								sessionName: 'Database migration',
							},
						},
					},
				});
			}
			if (pStr.includes('session-1.jsonl')) {
				return makeJsonlContent({ userMessage: 'Start refactoring', assistantMessage: 'OK' });
			}
			if (pStr.includes('session-2.jsonl')) {
				return makeJsonlContent({ userMessage: 'Start migration', assistantMessage: 'OK' });
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		const result = listClaudeSessions(projectPath, { search: 'migration' });

		expect(result.filteredCount).toBe(1);
		expect(result.sessions[0].sessionName).toBe('Database migration');
	});

	// The desktop store is `maestro-claude-session-origins` and lives in the sync
	// directory when a custom Storage Location is set. The CLI used to read
	// `claude-session-origins.json` from the data directory, a file nothing
	// writes, so every listing came back without names.
	describe('origins store location', () => {
		const dataDir = path.resolve('/data/Maestro');
		const syncDir = path.resolve('/sync/Maestro');
		const originalUserData = process.env.MAESTRO_USER_DATA;

		const originsFor = (sessionName: string) =>
			JSON.stringify({
				origins: { [projectPath]: { 'session-a': { origin: 'user', sessionName } } },
			});

		/** Serve the transcript plus the given files by absolute path. */
		function mockDisk(files: Record<string, string>, existingDirs: string[] = []): void {
			vi.mocked(fs.existsSync).mockImplementation(
				(p) => p === sessionsDir || existingDirs.includes(p as string)
			);
			vi.mocked(fs.readdirSync).mockReturnValue(['session-a.jsonl' as unknown as fs.Dirent]);
			vi.mocked(fs.statSync).mockReturnValue({ size: 500, mtimeMs: Date.now() } as fs.Stats);
			vi.mocked(fs.readFileSync).mockImplementation((p) => {
				const pStr = p.toString();
				if (pStr.endsWith('session-a.jsonl')) {
					return makeJsonlContent({ userMessage: 'Hi', assistantMessage: 'Hello' });
				}
				if (files[pStr] !== undefined) return files[pStr];
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});
		}

		beforeEach(() => {
			process.env.MAESTRO_USER_DATA = dataDir;
		});

		afterEach(() => {
			if (originalUserData === undefined) delete process.env.MAESTRO_USER_DATA;
			else process.env.MAESTRO_USER_DATA = originalUserData;
		});

		it('reads the store from the data directory when no custom location is set', () => {
			mockDisk({
				[path.join(dataDir, 'maestro-claude-session-origins.json')]: originsFor('From data dir'),
			});

			expect(listClaudeSessions(projectPath).sessions[0].sessionName).toBe('From data dir');
		});

		it('reads the store from the sync directory when a custom location is set', () => {
			mockDisk(
				{
					[path.join(dataDir, 'maestro-bootstrap.json')]: JSON.stringify({
						customSyncPath: syncDir,
					}),
					[path.join(dataDir, 'maestro-claude-session-origins.json')]: originsFor('Stale copy'),
					[path.join(syncDir, 'maestro-claude-session-origins.json')]: originsFor('From sync dir'),
				},
				[syncDir]
			);

			expect(listClaudeSessions(projectPath).sessions[0].sessionName).toBe('From sync dir');
		});

		it('does not read a store under the old file name', () => {
			mockDisk({
				[path.join(dataDir, 'claude-session-origins.json')]: originsFor('Old name'),
			});

			const session = listClaudeSessions(projectPath).sessions[0];
			expect(session.sessionName).toBeUndefined();
			expect(vi.mocked(fs.readFileSync).mock.calls.map(([p]) => p)).not.toContain(
				path.join(dataDir, 'claude-session-origins.json')
			);
		});
	});

	it('should extract token counts and calculate cost', () => {
		vi.mocked(fs.existsSync).mockImplementation((p) => {
			if (p === sessionsDir) return true;
			return false;
		});

		vi.mocked(fs.readdirSync).mockReturnValue(['session-tokens.jsonl' as unknown as fs.Dirent]);

		vi.mocked(fs.statSync).mockReturnValue({
			size: 1000,
			mtimeMs: Date.now(),
		} as fs.Stats);

		const content = [
			JSON.stringify({
				type: 'user',
				timestamp: '2026-02-08T10:00:00.000Z',
				message: { role: 'user', content: 'Hello' },
			}),
			JSON.stringify({
				type: 'assistant',
				timestamp: '2026-02-08T10:00:05.000Z',
				message: { role: 'assistant', content: 'Hi there' },
			}),
			JSON.stringify({
				type: 'result',
				timestamp: '2026-02-08T10:00:05.000Z',
				usage: {
					input_tokens: 1000,
					output_tokens: 500,
					cache_read_input_tokens: 200,
					cache_creation_input_tokens: 100,
				},
			}),
		].join('\n');

		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = p.toString();
			if (pStr.includes('session-tokens.jsonl')) return content;
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		const result = listClaudeSessions(projectPath);

		expect(result.sessions).toHaveLength(1);
		const session = result.sessions[0];
		expect(session.inputTokens).toBe(1000);
		expect(session.outputTokens).toBe(500);
		expect(session.cacheReadTokens).toBe(200);
		expect(session.cacheCreationTokens).toBe(100);
		expect(session.costUsd).toBeGreaterThan(0);
		expect(session.durationSeconds).toBe(5);
	});

	it("prices a session's subagent transcripts into its cost and tokens", () => {
		vi.mocked(fs.existsSync).mockImplementation((p) => p === sessionsDir);
		vi.mocked(fs.readdirSync).mockReturnValue(['session-sub.jsonl' as unknown as fs.Dirent]);
		vi.mocked(fs.statSync).mockReturnValue({ size: 1000, mtimeMs: Date.now() } as fs.Stats);
		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			if (p.toString().includes('session-sub.jsonl')) {
				return makeJsonlContent({ userMessage: 'Go', inputTokens: 1000, outputTokens: 0 });
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});
		vi.mocked(readClaudeSubagentTranscriptsSync).mockReturnValueOnce([
			makeJsonlContent({ inputTokens: 3000, outputTokens: 0 }),
		]);

		const [session] = listClaudeSessions(projectPath).sessions;

		expect(readClaudeSubagentTranscriptsSync).toHaveBeenCalledWith(
			path.join(sessionsDir, 'session-sub.jsonl')
		);
		expect(session.inputTokens).toBe(4000);
	});

	it('excludes unreadable files from skip offsets and keeps pagination totals stable across pages', () => {
		vi.mocked(fs.existsSync).mockImplementation((p) => p === sessionsDir);
		// Sorted newest-first: 6 (unreadable), 5, 4 (unreadable), 3, 2, 1 (unreadable)
		// Readable sessions in order: [5, 3, 2] -> totalCount = 3 on EVERY page.
		vi.mocked(fs.readdirSync).mockReturnValue([
			'session-1.jsonl',
			'session-2.jsonl',
			'session-3.jsonl',
			'session-4.jsonl',
			'session-5.jsonl',
			'session-6.jsonl',
		] as unknown as fs.Dirent[]);
		vi.mocked(fs.statSync).mockImplementation((p) => {
			const idx = Number(/session-(\d+)\.jsonl$/.exec(String(p))?.[1] ?? 0);
			return { size: 500, mtimeMs: idx * 1000 } as fs.Stats;
		});
		const unreadable = new Set(['session-6.jsonl', 'session-4.jsonl', 'session-1.jsonl']);
		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = String(p);
			if ([...unreadable].some((name) => pStr.includes(name))) {
				throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
			}
			if (pStr.endsWith('.jsonl')) {
				return makeJsonlContent({ userMessage: 'Task', assistantMessage: 'Done' });
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		const page1 = listClaudeSessions(projectPath, { skip: 0, limit: 2 });
		expect(page1.totalCount).toBe(3);
		expect(page1.filteredCount).toBe(3);
		expect(page1.sessions.map((s) => s.sessionId)).toEqual(['session-5', 'session-3']);

		const page2 = listClaudeSessions(projectPath, { skip: 2, limit: 2 });
		expect(page2.totalCount).toBe(3);
		expect(page2.filteredCount).toBe(3);
		expect(page2.sessions.map((s) => s.sessionId)).toEqual(['session-2']);

		const page3 = listClaudeSessions(projectPath, { skip: 3, limit: 2 });
		expect(page3.totalCount).toBe(3);
		expect(page3.filteredCount).toBe(3);
		expect(page3.sessions).toEqual([]);
	});

	it('skips unreadable files inside the page and fills up to limit', () => {
		vi.mocked(fs.existsSync).mockImplementation((p) => p === sessionsDir);
		vi.mocked(fs.readdirSync).mockReturnValue([
			'session-1.jsonl',
			'session-2.jsonl',
			'session-3.jsonl',
			'session-4.jsonl',
		] as unknown as fs.Dirent[]);
		vi.mocked(fs.statSync).mockImplementation((p) => {
			const idx = Number(/session-(\d+)\.jsonl$/.exec(String(p))?.[1] ?? 0);
			return { size: 500, mtimeMs: idx * 1000 } as fs.Stats;
		});
		vi.mocked(fs.readFileSync).mockImplementation((p) => {
			const pStr = String(p);
			if (pStr.includes('session-3.jsonl')) {
				throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
			}
			if (pStr.endsWith('.jsonl')) {
				return makeJsonlContent({ userMessage: 'Task', assistantMessage: 'Done' });
			}
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		});

		const result = listClaudeSessions(projectPath, { limit: 2 });

		expect(result.totalCount).toBe(3);
		expect(result.filteredCount).toBe(3);
		expect(result.sessions.map((s) => s.sessionId)).toEqual(['session-4', 'session-2']);
	});
});
