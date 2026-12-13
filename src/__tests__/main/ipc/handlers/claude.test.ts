import fs from 'fs/promises';
/**
 * Tests for the Claude Session IPC handlers
 *
 * These tests verify the live Claude Code session management functionality:
 * - Get project stats (with progressive updates and cache upgrade)
 * - Session origins tracking (Maestro vs CLI)
 * - Get available slash commands and skills
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import {
	registerClaudeHandlers,
	ClaudeHandlerDependencies,
} from '../../../../main/ipc/handlers/claude';
import { captureException } from '../../../../main/utils/sentry';

// Mock electron's ipcMain and app
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron({
		app: { getPath: vi.fn().mockReturnValue('/mock/app/path') },
	})
);

// Mock the web-desktop bridge fanout. Stats updates now route through
// safeSend, which always broadcasts to bridge clients even when the desktop
// window is unavailable. Mocking it lets us assert web clients receive the
// event without a live Electron renderer.
vi.mock('../../../../main/web-server/handlers/bridgeHandlers', () => ({
	broadcastBridgeEvent: vi.fn(),
}));
import { broadcastBridgeEvent } from '../../../../main/web-server/handlers/bridgeHandlers';

// Mock fs/promises
vi.mock('fs/promises', async () =>
	(await import('../../../helpers/mockFs')).createMockFsPromises()
);

// Transcript reads stream; feed them from the readFile stub above.
vi.mock('../../../../main/utils/jsonl-stream', async () =>
	(await import('../../../helpers/mockJsonlStream')).jsonlStreamFromReadFileMock()
);

// Mock path - we need to preserve the actual path functionality but mock specific behaviors
vi.mock('path', async () => {
	const actual = await vi.importActual<typeof import('path')>('path');
	return {
		default: {
			...actual,
			join: vi.fn((...args: string[]) => args.join('/')),
			dirname: vi.fn((p: string) => p.split('/').slice(0, -1).join('/')),
		},
	};
});

// Mock os module
vi.mock('os', () => ({
	default: {
		homedir: vi.fn().mockReturnValue('/mock/home'),
	},
}));

// Session usage now goes through the shared subagent-aware helper. Delegate to
// the mocked pricing above so the cost assertions keep one formula, and report
// no subagents (that module is covered by shared/claudeSessionUsage.test.ts).
vi.mock('../../../../shared/claudeSessionUsage', async () => {
	const { computeClaudeUsageCost } = await import('../../../../main/utils/pricing');
	const price = (content: string, subagents: readonly string[] = []) =>
		computeClaudeUsageCost(subagents.length ? [content, ...subagents].join('\n') : content);
	return {
		readClaudeSubagentTranscripts: vi.fn(async () => []),
		readClaudeSubagentTranscriptsSync: vi.fn(() => []),
		listClaudeSubagentTranscriptPaths: vi.fn(async () => []),
		isAbsentTranscriptError: vi.fn(() => false),
		computeClaudeUsageWithSubagents: vi.fn(price),
		computeClaudeSessionUsage: vi.fn(async (_filePath: string, content: string) => price(content)),
	};
});

// The derivation-upgrade helpers stay real (they are pure); only disk I/O and
// the version are pinned.
vi.mock('../../../../main/utils/statsCache', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/utils/statsCache')>()),
	encodeClaudeProjectPath: vi.fn((p: string) => p.replace(/[^a-zA-Z0-9]/g, '-')),
	loadStatsCache: vi.fn(),
	saveStatsCache: vi.fn(),
	statsCacheScope: vi.fn().mockResolvedValue(undefined),
	STATS_CACHE_VERSION: 1,
}));

// Mock constants
vi.mock('../../../../main/constants', () => ({
	CLAUDE_SESSION_PARSE_LIMITS: {
		FIRST_MESSAGE_SCAN_LINES: 10,
		FIRST_MESSAGE_PREVIEW_LENGTH: 100,
		LAST_TIMESTAMP_SCAN_LINES: 5,
		OLDEST_TIMESTAMP_SCAN_LINES: 10,
	},
}));

// Mock pricing utility. Flat Sonnet-tier rates keep the cost assertions in these
// fixtures stable; the real per-model logic is exercised in modelPricing.test.ts.
// Helpers live inside the factory because vi.mock is hoisted above top-level vars.
vi.mock('../../../../main/utils/pricing', () => {
	const flatCost = (input: number, output: number, cacheRead: number, cacheCreation: number) =>
		(input / 1_000_000) * 3 +
		(output / 1_000_000) * 15 +
		(cacheRead / 1_000_000) * 0.3 +
		(cacheCreation / 1_000_000) * 3.75;
	const sumMatches = (content: string, key: string) => {
		let total = 0;
		for (const m of content.matchAll(new RegExp(`"${key}"\\s*:\\s*(\\d+)`, 'g'))) {
			total += parseInt(m[1], 10);
		}
		return total;
	};
	return {
		calculateClaudeCost: vi.fn(flatCost),
		calculateModelCost: vi.fn(
			(tokens: {
				inputTokens: number;
				outputTokens: number;
				cacheReadTokens?: number;
				cacheCreationTokens?: number;
			}) =>
				flatCost(
					tokens.inputTokens,
					tokens.outputTokens,
					tokens.cacheReadTokens ?? 0,
					tokens.cacheCreationTokens ?? 0
				)
		),
		computeClaudeUsageCost: vi.fn((content: string) => {
			const inputTokens = sumMatches(content, 'input_tokens');
			const outputTokens = sumMatches(content, 'output_tokens');
			const cacheReadTokens = sumMatches(content, 'cache_read_input_tokens');
			const cacheCreationTokens = sumMatches(content, 'cache_creation_input_tokens');
			return {
				inputTokens,
				outputTokens,
				cacheReadTokens,
				cacheCreationTokens,
				costUsd: flatCost(inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens),
			};
		}),
	};
});

describe('Claude IPC handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;
	let mockClaudeSessionOriginsStore: {
		get: ReturnType<typeof vi.fn>;
		set: ReturnType<typeof vi.fn>;
	};
	let mockGetMainWindow: ReturnType<typeof vi.fn>;
	let mockDependencies: ClaudeHandlerDependencies;

	beforeEach(() => {
		// Clear mocks
		vi.clearAllMocks();
		ipc.clear();

		// Create mock dependencies
		mockClaudeSessionOriginsStore = {
			get: vi.fn().mockReturnValue({}),
			set: vi.fn(),
		};

		mockGetMainWindow = vi.fn().mockReturnValue(null);

		mockDependencies = {
			claudeSessionOriginsStore:
				mockClaudeSessionOriginsStore as unknown as ClaudeHandlerDependencies['claudeSessionOriginsStore'],
			getMainWindow: mockGetMainWindow,
		};

		// Register handlers
		registerClaudeHandlers(mockDependencies);
	});

	afterEach(() => {
		handlers.clear();
	});

	it('reads custom command and plugin files from the supplied Claude account', async () => {
		vi.mocked(fs.readdir).mockResolvedValue([]);
		vi.mocked(fs.readFile).mockResolvedValue('{}');
		await handlers.get('claude:getCommands')!({}, '/project', '/accounts/work');
		expect(fs.readdir).toHaveBeenCalledWith('/accounts/work/commands', { withFileTypes: true });
		expect(fs.readdir).toHaveBeenCalledWith('/project/.claude/commands', { withFileTypes: true });
		expect(fs.readFile).toHaveBeenCalledWith('/accounts/work/settings.json', 'utf-8');
		expect(fs.readFile).toHaveBeenCalledWith(
			'/accounts/work/plugins/installed_plugins.json',
			'utf-8'
		);
	});

	describe('registration', () => {
		it('should register all live claude handlers', () => {
			const expectedChannels = [
				'claude:getProjectStats',
				'claude:getCommands',
				'claude:getSkills',
				'claude:registerSessionOrigin',
				'claude:updateSessionName',
				'claude:updateSessionStarred',
				'claude:updateSessionContextUsage',
				'claude:getSessionOrigins',
			];

			for (const channel of expectedChannels) {
				expect(handlers.has(channel), `Handler for ${channel} should be registered`).toBe(true);
			}

			// Verify total count matches - ensures no handlers are added without updating this test
			expect(handlers.size).toBe(expectedChannels.length);
		});
	});

	describe('web-desktop bridge fanout', () => {
		it('should route claude:projectStatsUpdate to bridge clients even with no desktop window', async () => {
			// mockGetMainWindow returns null in this suite, so only the bridge
			// path can deliver the progressive stats update. Before the safeSend
			// migration a null window starved web-desktop clients entirely.
			const fs = await import('fs/promises');
			const { loadStatsCache } = await import('../../../../main/utils/statsCache');

			vi.mocked(fs.default.access).mockResolvedValue(undefined);
			vi.mocked(fs.default.readdir).mockResolvedValue(['sess1.jsonl'] as unknown as Awaited<
				ReturnType<typeof fs.default.readdir>
			>);
			vi.mocked(fs.default.stat).mockResolvedValue({
				size: 100,
				mtimeMs: 1000,
				mtime: new Date('2024-01-15T10:00:00Z'),
			} as unknown as Awaited<ReturnType<typeof fs.default.stat>>);
			// A cached, unchanged session keeps the reparse list empty so the
			// handler emits a single immediate progressive update from cache.
			vi.mocked(loadStatsCache).mockResolvedValue({
				version: 1,
				sessions: {
					sess1: {
						messages: 5,
						inputTokens: 100,
						outputTokens: 100,
						costUsd: 0.1,
						sizeBytes: 100,
						tokens: 200,
						oldestTimestamp: '2024-01-01T00:00:00Z',
						fileMtimeMs: 1000,
						archived: false,
					},
				},
				totals: {
					totalSessions: 1,
					totalMessages: 5,
					totalCostUsd: 0.1,
					totalSizeBytes: 100,
					totalTokens: 200,
					oldestTimestamp: '2024-01-01T00:00:00Z',
				},
				lastUpdated: 0,
			} as never);

			const handler = handlers.get('claude:getProjectStats');
			await handler!({} as any, '/test/project');

			const channels = vi.mocked(broadcastBridgeEvent).mock.calls.map((c) => c[0]);
			expect(channels).toContain('claude:projectStatsUpdate');
		});
	});

	describe('claude:registerSessionOrigin', () => {
		it('keeps the saved name and star when a turn re-registers the session', async () => {
			// Runs on every turn; replacing the record wiped tab names out of "All Named".
			mockClaudeSessionOriginsStore.get.mockReturnValue({
				'/project': {
					'sess-1': { origin: 'user', sessionName: 'TypeSafe.ai JEV Skill', starred: true },
				},
			});

			const handler = handlers.get('claude:registerSessionOrigin')!;
			await handler({}, '/project', 'sess-1', 'user');

			expect(mockClaudeSessionOriginsStore.set).toHaveBeenCalledWith('origins', {
				'/project': {
					'sess-1': { origin: 'user', sessionName: 'TypeSafe.ai JEV Skill', starred: true },
				},
			});
		});

		it('stores a first registration with no name as the bare origin', async () => {
			const handler = handlers.get('claude:registerSessionOrigin')!;
			await handler({}, '/project', 'sess-new', 'auto');

			expect(mockClaudeSessionOriginsStore.set).toHaveBeenCalledWith('origins', {
				'/project': { 'sess-new': 'auto' },
			});
		});
	});

	describe('claude:getSkills', () => {
		it('finds skills via SKILL.md on case-sensitive filesystems (Linux/WSL)', async () => {
			const fs = await import('fs/promises');

			// Simulate a case-sensitive filesystem: SKILL.md exists, skill.md does not.
			// Only the project-level skills directory has entries; user dir is empty.
			vi.mocked(fs.default.readdir).mockImplementation(async (dir: any) => {
				if (String(dir) === '/test/project/.claude/skills') {
					return [{ name: 'Research', isDirectory: () => true }] as any;
				}
				return [] as any;
			});
			vi.mocked(fs.default.readFile).mockImplementation(async (filePath: any) => {
				const p = String(filePath);
				if (p === '/test/project/.claude/skills/Research/SKILL.md') {
					return '---\nname: Research\ndescription: Deep literature review\n---\n\nBody';
				}
				const enoent: NodeJS.ErrnoException = Object.assign(new Error('ENOENT'), {
					code: 'ENOENT',
				});
				throw enoent;
			});

			const handler = handlers.get('claude:getSkills');
			const result = await handler!({} as any, '/test/project');

			expect(result).toHaveLength(1);
			expect(result[0]).toMatchObject({
				name: 'Research',
				description: 'Deep literature review',
				source: 'project',
			});
		});

		it('propagates non-ENOENT filesystem errors from scanSkillsDir', async () => {
			const fs = await import('fs/promises');

			// A permission error on the skills directory must NOT be silently
			// swallowed - it should propagate so Sentry captures it.
			vi.mocked(fs.default.readdir).mockImplementation(async () => {
				throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
			});

			const handler = handlers.get('claude:getSkills');
			await expect(handler!({} as any, '/test/project')).rejects.toMatchObject({
				code: 'EACCES',
			});
		});

		it('propagates non-ENOENT filesystem errors from parseSkillFile', async () => {
			const fs = await import('fs/promises');

			vi.mocked(fs.default.readdir).mockImplementation(async (dir: any) => {
				if (String(dir) === '/test/project/.claude/skills') {
					return [{ name: 'Locked', isDirectory: () => true }] as any;
				}
				return [] as any;
			});
			// The skill dir lists fine but SKILL.md is locked - this must
			// surface, not be silently dropped as "skill not found".
			vi.mocked(fs.default.readFile).mockImplementation(async () => {
				throw Object.assign(new Error('IO error'), { code: 'EIO' });
			});

			const handler = handlers.get('claude:getSkills');
			await expect(handler!({} as any, '/test/project')).rejects.toMatchObject({
				code: 'EIO',
			});
		});

		it('falls back to lowercase skill.md for legacy layouts', async () => {
			const fs = await import('fs/promises');

			vi.mocked(fs.default.readdir).mockImplementation(async (dir: any) => {
				if (String(dir) === '/test/project/.claude/skills') {
					return [{ name: 'Legacy', isDirectory: () => true }] as any;
				}
				return [] as any;
			});
			vi.mocked(fs.default.readFile).mockImplementation(async (filePath: any) => {
				const p = String(filePath);
				// Only lowercase skill.md exists
				if (p === '/test/project/.claude/skills/Legacy/skill.md') {
					return '---\ndescription: Legacy skill\n---\n\nBody';
				}
				const enoent: NodeJS.ErrnoException = Object.assign(new Error('ENOENT'), {
					code: 'ENOENT',
				});
				throw enoent;
			});

			const handler = handlers.get('claude:getSkills');
			const result = await handler!({} as any, '/test/project');

			expect(result).toHaveLength(1);
			expect(result[0]).toMatchObject({
				name: 'Legacy',
				description: 'Legacy skill',
			});
		});
	});

	// MAESTRO-YJ: the stats walk reads every transcript it discovers under
	// ~/.claude/projects. A tree we lack permission on paged one Sentry event per
	// file per refresh; it's environmental, so it stays a local warn.
	describe('claude:getProjectStats scans', () => {
		const transcript = `${JSON.stringify({
			type: 'assistant',
			message: { usage: { input_tokens: 1_000_000 } },
		})}\n`;

		const listSessionFiles = async (names: string[]) => {
			const fs = await import('fs/promises');
			vi.mocked(fs.default.access).mockResolvedValue(undefined);
			vi.mocked(fs.default.readdir).mockResolvedValue(
				names as unknown as Awaited<ReturnType<typeof fs.default.readdir>>
			);
			vi.mocked(fs.default.stat).mockResolvedValue({
				size: 100,
				mtimeMs: 1000,
			} as unknown as Awaited<ReturnType<typeof fs.default.stat>>);
			vi.mocked(fs.default.readFile).mockResolvedValue(transcript as never);
			return fs;
		};

		it('shares one scan between concurrent requests for the same project', async () => {
			await listSessionFiles(['a.jsonl']);
			const { loadStatsCache } = await import('../../../../main/utils/statsCache');
			vi.mocked(loadStatsCache).mockResolvedValue(null);

			const handler = handlers.get('claude:getProjectStats')!;
			const [first, second] = await Promise.all([
				handler({} as any, '/test/project'),
				handler({} as any, '/test/project'),
			]);

			expect(vi.mocked(loadStatsCache)).toHaveBeenCalledTimes(1);
			expect(second).toEqual(first);
		});

		it('resumes a part-done upgrade: skips upgraded entries and rescales archived ones once', async () => {
			const fs = await listSessionFiles(['live.jsonl', 'done.jsonl']);
			const { loadStatsCache, saveStatsCache } = await import('../../../../main/utils/statsCache');
			const entry = (costUsd: number, tokens: number, extra: Record<string, unknown> = {}) => ({
				messages: 1,
				costUsd,
				sizeBytes: 100,
				tokens,
				oldestTimestamp: null,
				// Newer than the file, so only the derivation can force a re-parse.
				fileMtimeMs: 5000,
				...extra,
			});
			vi.mocked(loadStatsCache).mockResolvedValue({
				version: 0,
				// A previous run re-parsed one session ($4 -> $2) before it was killed.
				upgrade: {
					toVersion: 1,
					baseline: {
						costUsd: { oldSum: 4, newSum: 2 },
						tokens: { oldSum: 2_000_000, newSum: 1_000_000 },
					},
				},
				sessions: {
					live: entry(6, 2_000_000),
					done: entry(5, 5, { derivedVersion: 1 }),
					gone: entry(12, 4_000_000, { archived: true }),
				},
				totals: {
					totalSessions: 3,
					totalMessages: 3,
					totalCostUsd: 23,
					totalSizeBytes: 300,
					totalTokens: 6_000_005,
					oldestTimestamp: null,
				},
				lastUpdated: 0,
			} as never);

			const handler = handlers.get('claude:getProjectStats')!;
			await handler({} as any, '/test/project');

			// Only the session still derived by the old parser was read again.
			expect(vi.mocked(fs.default.readFile)).toHaveBeenCalledTimes(1);
			const saved = vi.mocked(saveStatsCache).mock.calls.at(-1)![1];
			expect(saved.version).toBe(1);
			expect(saved.upgrade).toBeUndefined();
			expect(saved.sessions.live).toMatchObject({ costUsd: 3, derivedVersion: 1 });
			expect(saved.sessions.done.costUsd).toBe(5);
			// Both runs' sums: $10 -> $5 halves the archived session, once.
			expect(saved.sessions.gone.costUsd).toBeCloseTo(6, 10);
			expect(saved.sessions.gone.tokens).toBe(2_000_000);
			expect(saved.sessions.gone.derivedVersion).toBe(1);
		});
	});

	describe('claude:getProjectStats unreadable transcripts', () => {
		const listOneSessionFile = async () => {
			const fs = await import('fs/promises');
			vi.mocked(fs.default.access).mockResolvedValue(undefined);
			vi.mocked(fs.default.readdir).mockResolvedValue(['session-1.jsonl'] as unknown as Awaited<
				ReturnType<typeof fs.default.readdir>
			>);
			vi.mocked(fs.default.stat).mockResolvedValue({
				size: 1024,
				mtime: new Date('2026-08-06T02:00:00Z'),
				mtimeMs: Date.parse('2026-08-06T02:00:00Z'),
			} as unknown as Awaited<ReturnType<typeof fs.default.stat>>);
			return fs;
		};

		it.each(['EACCES', 'EPERM', 'ENOENT'])(
			'skips captureException when the read fails with %s',
			async (code) => {
				const fs = await listOneSessionFile();
				vi.mocked(fs.default.readFile).mockRejectedValue(
					Object.assign(new Error(`${code}: permission denied, open 'session-1.jsonl'`), { code })
				);

				const handler = handlers.get('claude:getProjectStats');
				await handler!({} as any, '/test/project');

				expect(vi.mocked(captureException)).not.toHaveBeenCalled();
			}
		);

		it('still reports an unexpected read failure', async () => {
			const fs = await listOneSessionFile();
			vi.mocked(fs.default.readFile).mockRejectedValue(
				Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
			);

			const handler = handlers.get('claude:getProjectStats');
			await handler!({} as any, '/test/project');

			expect(vi.mocked(captureException)).toHaveBeenCalledTimes(1);
		});
	});
});
