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

// The derivation-upgrade helpers and version constant stay real; only disk I/O
// and path encoding are mocked.
vi.mock('../../../../main/utils/statsCache', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/utils/statsCache')>()),
	encodeClaudeProjectPath: vi.fn((p: string) => p.replace(/[^a-zA-Z0-9]/g, '-')),
	loadStatsCache: vi.fn(),
	saveStatsCache: vi.fn(),
	statsCacheScope: vi.fn().mockResolvedValue(undefined),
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
			const { loadStatsCache, STATS_CACHE_VERSION } =
				await import('../../../../main/utils/statsCache');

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
				version: STATS_CACHE_VERSION,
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
			// Nothing changed, so the stored record is left alone.
			await handler({}, '/project', 'sess-1', 'user');
			expect(mockClaudeSessionOriginsStore.set).not.toHaveBeenCalled();

			await handler({}, '/project', 'sess-1', 'auto');
			expect(mockClaudeSessionOriginsStore.set).toHaveBeenCalledWith('origins', {
				'/project': {
					'sess-1': { origin: 'auto', sessionName: 'TypeSafe.ai JEV Skill', starred: true },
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
			const {
				loadStatsCache,
				saveStatsCache,
				STATS_CACHE_MIN_UPGRADABLE_VERSION,
				STATS_CACHE_VERSION,
			} = await import('../../../../main/utils/statsCache');
			const entry = (costUsd: number, tokens: number, extra: Record<string, unknown> = {}) => ({
				messages: 1,
				costUsd,
				sizeBytes: 100,
				tokens,
				oldestTimestamp: null,
				// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
				fileMtimeMs: 1000,
				...extra,
			});
			vi.mocked(loadStatsCache).mockResolvedValue({
				version: STATS_CACHE_MIN_UPGRADABLE_VERSION,
				// A previous run re-parsed one session ($4 -> $2) before it was killed.
				upgrade: {
					toVersion: STATS_CACHE_VERSION,
					baseline: {
						costUsd: { oldSum: 4, newSum: 2 },
						tokens: { oldSum: 2_000_000, newSum: 1_000_000 },
					},
				},
				sessions: {
					live: entry(6, 2_000_000),
					done: entry(5, 5, { derivedVersion: STATS_CACHE_VERSION }),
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
			expect(saved.version).toBe(STATS_CACHE_VERSION);
			expect(saved.upgrade).toBeUndefined();
			expect(saved.sessions.live).toMatchObject({
				costUsd: 3,
				derivedVersion: STATS_CACHE_VERSION,
			});
			expect(saved.sessions.done.costUsd).toBe(5);
			// Both runs' sums: $10 -> $5 halves the archived session, once.
			expect(saved.sessions.gone.costUsd).toBeCloseTo(6, 10);
			expect(saved.sessions.gone.tokens).toBe(2_000_000);
			expect(saved.sessions.gone.derivedVersion).toBe(STATS_CACHE_VERSION);
		});

		it('carries forward an unfinished earlier upgrade baseline across a version bump', async () => {
			await listSessionFiles(['done6.jsonl', 'stale5.jsonl']);
			const { loadStatsCache, saveStatsCache, STATS_CACHE_VERSION } =
				await import('../../../../main/utils/statsCache');
			const entry = (costUsd: number, tokens: number, extra: Record<string, unknown> = {}) => ({
				messages: 1,
				costUsd,
				sizeBytes: 100,
				tokens,
				oldestTimestamp: null,
				// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
				fileMtimeMs: 1000,
				...extra,
			});
			vi.mocked(loadStatsCache).mockResolvedValue({
				version: 5,
				// Interrupted v5 -> v6 run had already re-parsed done6 ($1 -> $2).
				upgrade: {
					toVersion: 6,
					baseline: {
						costUsd: { oldSum: 1, newSum: 2 },
						tokens: { oldSum: 1_000_000, newSum: 1_000_000 },
					},
				},
				sessions: {
					done6: entry(2, 1_000_000, { derivedVersion: 6 }),
					stale5: entry(1, 1_000_000),
					gone: entry(4, 2_000_000, { archived: true }),
				},
				totals: {
					totalSessions: 3,
					totalMessages: 3,
					totalCostUsd: 7,
					totalSizeBytes: 300,
					totalTokens: 4_000_000,
					oldestTimestamp: null,
				},
				lastUpdated: 0,
			} as never);

			const handler = handlers.get('claude:getProjectStats')!;
			await handler({} as any, '/test/project');

			const saved = vi.mocked(saveStatsCache).mock.calls.at(-1)![1];
			expect(saved.version).toBe(STATS_CACHE_VERSION);
			// stale5 re-parses $1 -> $3 (baselines[5] = 3x); archived $4 becomes $12.
			expect(saved.sessions.gone.costUsd).toBeCloseTo(12, 10);
			expect(saved.sessions.gone.derivedVersion).toBe(STATS_CACHE_VERSION);
		});

		it('does not inflate archived costs from a new session stamped during an interrupted upgrade', async () => {
			const fs = await listSessionFiles(['new6.jsonl', 'stale5.jsonl']);
			const oneHourTranscript = `${JSON.stringify({
				type: 'assistant',
				requestId: 'req_1h',
				message: {
					id: 'msg_1h',
					model: 'claude-sonnet-4-6',
					usage: {
						input_tokens: 0,
						output_tokens: 0,
						cache_creation_input_tokens: 1_000_000,
						cache_creation: { ephemeral_1h_input_tokens: 1_000_000 },
					},
				},
			})}\n`;
			const plainTranscript = `${JSON.stringify({
				type: 'assistant',
				message: { usage: { input_tokens: 1_000_000 } },
			})}\n`;
			vi.mocked(fs.default.readFile).mockImplementation(async (p) =>
				String(p).endsWith('new6.jsonl') ? oneHourTranscript : plainTranscript
			);

			const { loadStatsCache, saveStatsCache, STATS_CACHE_VERSION } =
				await import('../../../../main/utils/statsCache');
			const entry = (costUsd: number, tokens: number, extra: Record<string, unknown> = {}) => ({
				messages: 1,
				costUsd,
				sizeBytes: 100,
				tokens,
				oldestTimestamp: null,
				// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
				fileMtimeMs: 1000,
				...extra,
			});
			vi.mocked(loadStatsCache).mockResolvedValue({
				version: 5,
				upgrade: {
					toVersion: 6,
					baseline: {
						costUsd: { oldSum: 1, newSum: 2 },
						tokens: { oldSum: 1_000_000, newSum: 1_000_000 },
					},
				},
				sessions: {
					// First seen during the v6 upgrade (never in carried baseline): $1 -> $6.
					new6: entry(1, 1_000_000, { derivedVersion: 6 }),
					stale5: entry(1, 1_000_000),
					gone: entry(4, 2_000_000, { archived: true }),
				},
				totals: {
					totalSessions: 3,
					totalMessages: 3,
					totalCostUsd: 6,
					totalSizeBytes: 300,
					totalTokens: 4_000_000,
					oldestTimestamp: null,
				},
				lastUpdated: 0,
			} as never);

			const handler = handlers.get('claude:getProjectStats')!;
			await handler({} as any, '/test/project');

			const saved = vi.mocked(saveStatsCache).mock.calls.at(-1)![1];
			expect(saved.version).toBe(STATS_CACHE_VERSION);
			// v5 archived entry scales only by baselines[5] (1 -> 3 = 3x -> $12), not inflated by new6 ($20).
			expect(saved.sessions.gone.costUsd).toBeCloseTo(12, 10);
		});

		it('scales an archived session re-derived at v6 by the 6 -> 7 ratio only, and composes v5 when no v5 live entries remain', async () => {
			const fs = await listSessionFiles(['done6.jsonl']);
			vi.mocked(fs.default.readFile).mockResolvedValue(
				`${JSON.stringify({
					type: 'assistant',
					message: { usage: { input_tokens: 1_000_000 } },
				})}\n` as never
			);
			const { loadStatsCache, saveStatsCache, STATS_CACHE_VERSION } =
				await import('../../../../main/utils/statsCache');
			const entry = (costUsd: number, tokens: number, extra: Record<string, unknown> = {}) => ({
				messages: 1,
				costUsd,
				sizeBytes: 100,
				tokens,
				oldestTimestamp: null,
				// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
				fileMtimeMs: 1000,
				...extra,
			});
			vi.mocked(loadStatsCache).mockResolvedValue({
				version: 5,
				upgrade: {
					toVersion: 6,
					baseline: {
						costUsd: { oldSum: 1, newSum: 2 },
						tokens: { oldSum: 1_000_000, newSum: 1_000_000 },
					},
				},
				sessions: {
					done6: entry(2, 1_000_000, { derivedVersion: 6 }),
					gone6: entry(4, 2_000_000, { archived: true, derivedVersion: 6 }),
					gone5: entry(4, 2_000_000, { archived: true }),
				},
				totals: {
					totalSessions: 3,
					totalMessages: 3,
					totalCostUsd: 10,
					totalSizeBytes: 300,
					totalTokens: 5_000_000,
					oldestTimestamp: null,
				},
				lastUpdated: 0,
			} as never);

			const handler = handlers.get('claude:getProjectStats')!;
			await handler({} as any, '/test/project');

			const saved = vi.mocked(saveStatsCache).mock.calls.at(-1)![1];
			expect(saved.version).toBe(STATS_CACHE_VERSION);
			// gone6 (already v6) gets only 6 -> 7 (2 -> 3 = 1.5x -> $6).
			expect(saved.sessions.gone6.costUsd).toBeCloseTo(6, 10);
			// gone5 (no v5 live entries left) composes carried 5 -> 6 (2x) * 6 -> 7 (1.5x) = 3x -> $12.
			expect(saved.sessions.gone5.costUsd).toBeCloseTo(12, 10);
		});

		it('defers finalization when a live transcript fails to read, then rescales archived once it succeeds', async () => {
			const fs = await listSessionFiles(['live.jsonl']);
			const oneHourTranscript = `${JSON.stringify({
				type: 'assistant',
				requestId: 'req_1h',
				message: {
					id: 'msg_1h',
					model: 'claude-sonnet-4-6',
					usage: {
						input_tokens: 0,
						output_tokens: 0,
						cache_creation_input_tokens: 1_000_000,
						cache_creation: { ephemeral_1h_input_tokens: 1_000_000 },
					},
				},
			})}\n`;
			vi.mocked(fs.default.readFile).mockRejectedValueOnce(
				Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
			);

			const { loadStatsCache, saveStatsCache, STATS_CACHE_VERSION } =
				await import('../../../../main/utils/statsCache');
			vi.mocked(loadStatsCache).mockResolvedValueOnce({
				version: 6,
				sessions: {
					live: {
						messages: 1,
						costUsd: 3.75,
						sizeBytes: 100,
						tokens: 1_000_000,
						oldestTimestamp: null,
						// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
						fileMtimeMs: 1000,
					},
					gone: {
						messages: 1,
						costUsd: 3.75,
						sizeBytes: 100,
						tokens: 1_000_000,
						oldestTimestamp: null,
						fileMtimeMs: 5000,
						archived: true,
					},
				},
				totals: {
					totalSessions: 2,
					totalMessages: 2,
					totalCostUsd: 7.5,
					totalSizeBytes: 200,
					totalTokens: 2_000_000,
					oldestTimestamp: null,
				},
				lastUpdated: 0,
			} as never);

			const handler = handlers.get('claude:getProjectStats')!;
			const firstResult = (await handler({} as any, '/test/project')) as { totalCostUsd: number };
			expect(firstResult.totalCostUsd).toBeCloseTo(7.5, 10);

			const saved1 = vi.mocked(saveStatsCache).mock.calls.at(-1)![1];
			expect(saved1.version).toBe(6);
			expect(saved1.upgrade).toBeDefined();
			expect(saved1.upgrade?.deferredScans).toBe(1);
			expect(saved1.sessions.gone.costUsd).toBeCloseTo(3.75, 10);

			// Second scan: live.jsonl succeeds; upgrade finalizes and rescales gone to $6 (total $12).
			vi.mocked(fs.default.readFile).mockResolvedValue(oneHourTranscript as never);
			vi.mocked(loadStatsCache).mockResolvedValueOnce(saved1);

			const secondResult = (await handler({} as any, '/test/project')) as { totalCostUsd: number };
			const saved2 = vi.mocked(saveStatsCache).mock.calls.at(-1)![1];
			expect(saved2.version).toBe(STATS_CACHE_VERSION);
			expect(saved2.upgrade).toBeUndefined();
			expect(saved2.sessions.live.costUsd).toBeCloseTo(6, 10);
			expect(saved2.sessions.gone.costUsd).toBeCloseTo(6, 10);
			expect(secondResult.totalCostUsd).toBeCloseTo(12, 10);
		});

		it('does not take a pricing sample from a transcript that grew since it was cached', async () => {
			const fs = await listSessionFiles(['live.jsonl']);
			vi.mocked(fs.default.readFile).mockResolvedValue(
				`${JSON.stringify({
					type: 'assistant',
					requestId: 'req_1h',
					message: {
						id: 'msg_1h',
						model: 'claude-sonnet-4-6',
						usage: {
							input_tokens: 0,
							output_tokens: 0,
							cache_creation_input_tokens: 1_000_000,
							cache_creation: { ephemeral_1h_input_tokens: 1_000_000 },
						},
					},
				})}\n` as never
			);

			const { loadStatsCache, saveStatsCache } = await import('../../../../main/utils/statsCache');
			const entry = (archived: boolean) => ({
				messages: 1,
				costUsd: 3.75,
				sizeBytes: 100,
				tokens: 1_000_000,
				oldestTimestamp: null,
				// Older than the file's mtime (1000): the transcript changed since.
				fileMtimeMs: 500,
				...(archived ? { archived: true } : {}),
			});
			vi.mocked(loadStatsCache).mockResolvedValueOnce({
				version: 6,
				sessions: { live: entry(false), gone: entry(true) },
				totals: {
					totalSessions: 2,
					totalMessages: 2,
					totalCostUsd: 7.5,
					totalSizeBytes: 200,
					totalTokens: 2_000_000,
					oldestTimestamp: null,
				},
				lastUpdated: 0,
			} as never);

			await handlers.get('claude:getProjectStats')!({} as any, '/test/project');
			const saved = vi.mocked(saveStatsCache).mock.calls.at(-1)![1];
			expect(saved.sessions.live.costUsd).toBeCloseTo(6, 10);
			// No comparable sample, so the archive is left as it was rather than
			// scaled by a ratio that includes the transcript's new content.
			expect(saved.sessions.gone.costUsd).toBeCloseTo(3.75, 10);
		});

		it('re-derives unchanged transcripts with 1h cache writes at 2x input and rescales archived cost', async () => {
			const fs = await listSessionFiles(['live.jsonl']);
			const oneHourTranscript = `${JSON.stringify({
				type: 'assistant',
				requestId: 'req_1h',
				message: {
					id: 'msg_1h',
					model: 'claude-sonnet-4-6',
					usage: {
						input_tokens: 0,
						output_tokens: 0,
						cache_creation_input_tokens: 1_000_000,
						cache_creation: { ephemeral_1h_input_tokens: 1_000_000 },
					},
				},
			})}\n`;
			vi.mocked(fs.default.readFile).mockResolvedValue(oneHourTranscript as never);

			const { loadStatsCache, saveStatsCache, STATS_CACHE_VERSION } =
				await import('../../../../main/utils/statsCache');
			vi.mocked(loadStatsCache).mockResolvedValue({
				version: 6,
				sessions: {
					live: {
						messages: 1,
						costUsd: 3.75,
						sizeBytes: 100,
						tokens: 1_000_000,
						oldestTimestamp: null,
						// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
						fileMtimeMs: 1000,
					},
					gone: {
						messages: 1,
						costUsd: 3.75,
						sizeBytes: 100,
						tokens: 1_000_000,
						oldestTimestamp: null,
						fileMtimeMs: 5000,
						archived: true,
					},
				},
				totals: {
					totalSessions: 2,
					totalMessages: 2,
					totalCostUsd: 7.5,
					totalSizeBytes: 200,
					totalTokens: 2_000_000,
					oldestTimestamp: null,
				},
				lastUpdated: 0,
			} as never);

			const handler = handlers.get('claude:getProjectStats')!;
			const result = (await handler({} as any, '/test/project')) as { totalCostUsd: number };

			const saved = vi.mocked(saveStatsCache).mock.calls.at(-1)![1];
			expect(saved.version).toBe(STATS_CACHE_VERSION);
			expect(saved.sessions.live.costUsd).toBeCloseTo(6, 10);
			expect(saved.sessions.gone.costUsd).toBeCloseTo(6, 10);
			expect(result.totalCostUsd).toBeCloseTo(12, 10);
		});

		it('drops a pricing sample whose transcript grows during the parse while keeping the live result', async () => {
			const fs = await listSessionFiles(['unchanged.jsonl', 'growing.jsonl']);
			const make1hLine = (id: string) =>
				`${JSON.stringify({
					type: 'assistant',
					requestId: `req_${id}`,
					message: {
						id: `msg_${id}`,
						model: 'claude-sonnet-4-6',
						usage: {
							input_tokens: 0,
							output_tokens: 0,
							cache_creation_input_tokens: 1_000_000,
							cache_creation: { ephemeral_1h_input_tokens: 1_000_000 },
						},
					},
				})}\n`;
			let growingGrew = false;
			vi.mocked(fs.default.stat).mockImplementation((async (p: unknown) => ({
				size: String(p).endsWith('growing.jsonl') && growingGrew ? 200 : 100,
				mtimeMs: 1000,
			})) as never);
			vi.mocked(fs.default.readFile).mockImplementation((async (p: unknown) => {
				if (String(p).endsWith('growing.jsonl')) {
					growingGrew = true;
					return `${make1hLine('1')}${make1hLine('2')}`;
				}
				return make1hLine('1');
			}) as never);

			const { loadStatsCache, saveStatsCache } = await import('../../../../main/utils/statsCache');
			const entry = (archived: boolean) => ({
				messages: 1,
				costUsd: 3.75,
				sizeBytes: 100,
				tokens: 1_000_000,
				oldestTimestamp: null,
				fileMtimeMs: 1000,
				...(archived ? { archived: true } : {}),
			});
			vi.mocked(loadStatsCache).mockResolvedValueOnce({
				version: 6,
				sessions: {
					unchanged: entry(false),
					growing: entry(false),
					gone: entry(true),
				},
				totals: {
					totalSessions: 3,
					totalMessages: 3,
					totalCostUsd: 11.25,
					totalSizeBytes: 300,
					totalTokens: 3_000_000,
					oldestTimestamp: null,
				},
				lastUpdated: 0,
			} as never);

			await handlers.get('claude:getProjectStats')!({} as any, '/test/project');
			const saved = vi.mocked(saveStatsCache).mock.calls.at(-1)![1];
			expect(saved.sessions.growing.costUsd).toBeCloseTo(12, 10);
			expect(saved.sessions.unchanged.costUsd).toBeCloseTo(6, 10);
			// Growing transcript was excluded from the baseline; only the unchanged $3.75 -> $6 sample scaled gone.
			expect(saved.sessions.gone.costUsd).toBeCloseTo(6, 10);
		});

		it('does not take a pricing sample when the cached mtime is newer than the discovered file', async () => {
			const fs = await listSessionFiles(['live.jsonl']);
			vi.mocked(fs.default.readFile).mockResolvedValue(
				`${JSON.stringify({
					type: 'assistant',
					requestId: 'req_1h',
					message: {
						id: 'msg_1h',
						model: 'claude-sonnet-4-6',
						usage: {
							input_tokens: 0,
							output_tokens: 0,
							cache_creation_input_tokens: 1_000_000,
							cache_creation: { ephemeral_1h_input_tokens: 1_000_000 },
						},
					},
				})}\n` as never
			);

			const { loadStatsCache, saveStatsCache } = await import('../../../../main/utils/statsCache');
			const entry = (archived: boolean) => ({
				messages: 1,
				costUsd: 3.75,
				sizeBytes: 100,
				tokens: 1_000_000,
				oldestTimestamp: null,
				// Newer than the file's mtime (1000): could be a replaced transcript with an older mtime.
				fileMtimeMs: 5000,
				...(archived ? { archived: true } : {}),
			});
			vi.mocked(loadStatsCache).mockResolvedValueOnce({
				version: 6,
				sessions: { live: entry(false), gone: entry(true) },
				totals: {
					totalSessions: 2,
					totalMessages: 2,
					totalCostUsd: 7.5,
					totalSizeBytes: 200,
					totalTokens: 2_000_000,
					oldestTimestamp: null,
				},
				lastUpdated: 0,
			} as never);

			await handlers.get('claude:getProjectStats')!({} as any, '/test/project');
			const saved = vi.mocked(saveStatsCache).mock.calls.at(-1)![1];
			expect(saved.sessions.live.costUsd).toBeCloseTo(6, 10);
			expect(saved.sessions.gone.costUsd).toBeCloseTo(3.75, 10);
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
