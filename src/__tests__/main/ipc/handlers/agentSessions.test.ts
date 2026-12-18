/**
 * Tests for the agentSessions IPC handlers
 *
 * These tests verify the generic agent session management API that works
 * with any agent supporting the AgentSessionStorage interface.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';
import {
	registerAgentSessionsHandlers,
	isExpectedSessionReadError,
} from '../../../../main/ipc/handlers/agentSessions';
import * as agentSessionStorage from '../../../../main/agents';
import * as stores from '../../../../main/stores';
import type { SshRemoteConfig } from '../../../../shared/types';
import {
	GLOBAL_STATS_CACHE_MIN_UPGRADABLE_VERSION,
	GLOBAL_STATS_CACHE_VERSION,
	loadGlobalStatsCache,
	saveGlobalStatsCache,
} from '../../../../main/utils/statsCache';
import os from 'os';
import path from 'path';
import { promises as realFs } from 'fs';

// Mock electron's ipcMain
vi.mock('electron', () => ({
	ipcMain: {
		handle: vi.fn(),
		removeHandler: vi.fn(),
	},
}));

// Mock the agents module (session storage exports)
vi.mock('../../../../main/agents', () => ({
	getSessionStorage: vi.fn(),
	hasSessionStorage: vi.fn(),
	getAllSessionStorages: vi.fn(),
}));

// Mock the stores module. The agentSessions handler now resolves SSH remotes
// through the canonical store getter; in the absence of a configured remote
// we want a clean undefined return (matching the prior "no settings store"
// behavior the tests below assert against), not an "uninitialized" throw.
vi.mock('../../../../main/stores', () => ({
	getSshRemoteById: vi.fn().mockReturnValue(undefined),
}));

// The global stats scan reads and writes a cache under userData; start cold
// and discard writes so a test only ever sees the transcripts it created.
vi.mock('../../../../main/utils/statsCache', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/utils/statsCache')>()),
	loadGlobalStatsCache: vi.fn().mockResolvedValue(null),
	saveGlobalStatsCache: vi.fn().mockResolvedValue(undefined),
}));

// Mock the logger
vi.mock('../../../../main/utils/logger', () => ({
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	},
}));

describe('agentSessions IPC handlers', () => {
	let handlers: Map<string, Function>;

	beforeEach(() => {
		// Clear mocks
		vi.clearAllMocks();

		// Capture all registered handlers
		handlers = new Map();
		vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
			handlers.set(channel, handler);
		});

		// Register handlers
		registerAgentSessionsHandlers();
	});

	afterEach(() => {
		handlers.clear();
	});

	describe('registration', () => {
		it('should register all agentSessions handlers', () => {
			const expectedChannels = [
				'agentSessions:list',
				'agentSessions:listPaginated',
				'agentSessions:read',
				'agentSessions:search',
				'agentSessions:getPath',
				'agentSessions:deleteMessagePair',
				'agentSessions:hasStorage',
				'agentSessions:getAvailableStorages',
			];

			for (const channel of expectedChannels) {
				expect(handlers.has(channel)).toBe(true);
			}
		});
	});

	describe('agentSessions:list', () => {
		it('should return sessions from storage', async () => {
			const mockSessions = [
				{ sessionId: 'session-1', projectPath: '/test', firstMessage: 'Hello' },
				{ sessionId: 'session-2', projectPath: '/test', firstMessage: 'Hi' },
			];

			const mockStorage = {
				agentId: 'claude-code',
				listSessions: vi.fn().mockResolvedValue(mockSessions),
			};

			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(
				mockStorage as unknown as agentSessionStorage.AgentSessionStorage
			);

			const handler = handlers.get('agentSessions:list');
			const result = await handler!({} as any, 'claude-code', '/test');

			expect(mockStorage.listSessions).toHaveBeenCalledWith('/test', undefined);
			expect(result).toEqual(mockSessions);
		});

		it('should return empty array when no storage available', async () => {
			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(null);

			const handler = handlers.get('agentSessions:list');
			const result = await handler!({} as any, 'unknown-agent', '/test');

			expect(result).toEqual([]);
		});

		it('should pass sshRemoteId to storage when provided', async () => {
			const mockSessions = [{ sessionId: 'session-1', projectPath: '/test' }];

			const mockStorage = {
				agentId: 'claude-code',
				listSessions: vi.fn().mockResolvedValue(mockSessions),
			};

			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(
				mockStorage as unknown as agentSessionStorage.AgentSessionStorage
			);

			const handler = handlers.get('agentSessions:list');
			// Note: Without settings store, sshConfig will be undefined even if sshRemoteId is passed
			const result = await handler!({} as any, 'claude-code', '/test', 'ssh-remote-1');

			// Since no settings store is configured, sshConfig should be undefined
			expect(mockStorage.listSessions).toHaveBeenCalledWith('/test', undefined);
			expect(result).toEqual(mockSessions);
		});
	});

	describe('agentSessions:listPaginated', () => {
		it('should return paginated sessions from storage', async () => {
			const mockResult = {
				sessions: [{ sessionId: 'session-1' }],
				hasMore: true,
				totalCount: 50,
				nextCursor: 'session-1',
			};

			const mockStorage = {
				agentId: 'claude-code',
				listSessionsPaginated: vi.fn().mockResolvedValue(mockResult),
			};

			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(
				mockStorage as unknown as agentSessionStorage.AgentSessionStorage
			);

			const handler = handlers.get('agentSessions:listPaginated');
			const result = await handler!({} as any, 'claude-code', '/test', { limit: 10 });

			expect(mockStorage.listSessionsPaginated).toHaveBeenCalledWith(
				'/test',
				{ limit: 10 },
				undefined
			);
			expect(result).toEqual(mockResult);
		});

		it('should return empty result when no storage available', async () => {
			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(null);

			const handler = handlers.get('agentSessions:listPaginated');
			const result = await handler!({} as any, 'unknown-agent', '/test', {});

			expect(result).toEqual({
				sessions: [],
				hasMore: false,
				totalCount: 0,
				nextCursor: null,
			});
		});

		it('should pass sshRemoteId to storage when provided', async () => {
			const mockResult = {
				sessions: [{ sessionId: 'session-1' }],
				hasMore: false,
				totalCount: 1,
				nextCursor: null,
			};

			const mockStorage = {
				agentId: 'claude-code',
				listSessionsPaginated: vi.fn().mockResolvedValue(mockResult),
			};

			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(
				mockStorage as unknown as agentSessionStorage.AgentSessionStorage
			);

			const handler = handlers.get('agentSessions:listPaginated');
			const result = await handler!(
				{} as any,
				'claude-code',
				'/test',
				{ limit: 10 },
				'ssh-remote-1'
			);

			// Since no settings store is configured, sshConfig should be undefined
			expect(mockStorage.listSessionsPaginated).toHaveBeenCalledWith(
				'/test',
				{ limit: 10 },
				undefined
			);
			expect(result).toEqual(mockResult);
		});
	});

	describe('agentSessions:read', () => {
		it('should return session messages from storage', async () => {
			const mockResult = {
				messages: [{ type: 'user', content: 'Hello' }],
				total: 10,
				hasMore: true,
			};

			const mockStorage = {
				agentId: 'claude-code',
				readSessionMessages: vi.fn().mockResolvedValue(mockResult),
			};

			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(
				mockStorage as unknown as agentSessionStorage.AgentSessionStorage
			);

			const handler = handlers.get('agentSessions:read');
			const result = await handler!({} as any, 'claude-code', '/test', 'session-1', {
				offset: 0,
				limit: 20,
			});

			expect(mockStorage.readSessionMessages).toHaveBeenCalledWith(
				'/test',
				'session-1',
				{
					offset: 0,
					limit: 20,
				},
				undefined
			);
			expect(result).toEqual(mockResult);
		});

		it('should return empty result when no storage available', async () => {
			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(null);

			const handler = handlers.get('agentSessions:read');
			const result = await handler!({} as any, 'unknown-agent', '/test', 'session-1', {});

			expect(result).toEqual({ messages: [], total: 0, hasMore: false });
		});

		it('should pass sshRemoteId to storage when provided', async () => {
			const mockResult = {
				messages: [{ type: 'user', content: 'Hello' }],
				total: 1,
				hasMore: false,
			};

			const mockStorage = {
				agentId: 'claude-code',
				readSessionMessages: vi.fn().mockResolvedValue(mockResult),
			};

			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(
				mockStorage as unknown as agentSessionStorage.AgentSessionStorage
			);

			const handler = handlers.get('agentSessions:read');
			const result = await handler!(
				{} as any,
				'claude-code',
				'/test',
				'session-1',
				{ offset: 0, limit: 20 },
				'ssh-remote-1'
			);

			// Since no settings store is configured, sshConfig should be undefined
			expect(mockStorage.readSessionMessages).toHaveBeenCalledWith(
				'/test',
				'session-1',
				{ offset: 0, limit: 20 },
				undefined
			);
			expect(result).toEqual(mockResult);
		});

		describe('SSH agent whose remote has no copy of the session', () => {
			// `enabled` matters: the handler's getSshRemoteById drops disabled remotes.
			const sshRemote = {
				id: 'ssh-remote-1',
				host: 'remote',
				enabled: true,
			} as unknown as SshRemoteConfig;
			const empty = { messages: [], total: 0, hasMore: false };
			const local = {
				messages: [{ type: 'user', content: 'Before the move' }],
				total: 1,
				hasMore: false,
			};

			const readWith = async (readSessionMessages: ReturnType<typeof vi.fn>) => {
				vi.mocked(stores.getSshRemoteById).mockReturnValue(sshRemote);
				vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue({
					agentId: 'claude-code',
					readSessionMessages,
				} as unknown as agentSessionStorage.AgentSessionStorage);
				return handlers.get('agentSessions:read')!(
					{} as any,
					'claude-code',
					'/test',
					'session-1',
					{ offset: 0, limit: 20 },
					'ssh-remote-1'
				);
			};

			afterEach(() => {
				vi.mocked(stores.getSshRemoteById).mockReturnValue(undefined);
			});

			it('reads the transcript from the local disk', async () => {
				const read = vi.fn().mockResolvedValueOnce(empty).mockResolvedValueOnce(local);

				const result = await readWith(read);

				expect(read).toHaveBeenNthCalledWith(
					1,
					'/test',
					'session-1',
					{ offset: 0, limit: 20 },
					sshRemote
				);
				expect(read).toHaveBeenNthCalledWith(2, '/test', 'session-1', { offset: 0, limit: 20 });
				expect(result).toEqual(local);
			});

			it('keeps the empty result when the local disk has none either', async () => {
				const missing = Object.assign(new Error('no file'), { code: 'ENOENT' });
				const read = vi.fn().mockResolvedValueOnce(empty).mockRejectedValueOnce(missing);

				expect(await readWith(read)).toEqual(empty);
			});

			it('never reads locally when the remote has the session', async () => {
				const read = vi.fn().mockResolvedValue(local);

				expect(await readWith(read)).toEqual(local);
				expect(read).toHaveBeenCalledTimes(1);
			});
		});
	});

	describe('agentSessions:search', () => {
		it('should return search results from storage', async () => {
			const mockResults = [
				{
					sessionId: 'session-1',
					matchType: 'title' as const,
					matchPreview: 'Hello...',
					matchCount: 1,
				},
			];

			const mockStorage = {
				agentId: 'claude-code',
				searchSessions: vi.fn().mockResolvedValue(mockResults),
			};

			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(
				mockStorage as unknown as agentSessionStorage.AgentSessionStorage
			);

			const handler = handlers.get('agentSessions:search');
			const result = await handler!({} as any, 'claude-code', '/test', 'hello', 'all');

			expect(mockStorage.searchSessions).toHaveBeenCalledWith('/test', 'hello', 'all', undefined);
			expect(result).toEqual(mockResults);
		});

		it('should return empty array when no storage available', async () => {
			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(null);

			const handler = handlers.get('agentSessions:search');
			const result = await handler!({} as any, 'unknown-agent', '/test', 'hello', 'all');

			expect(result).toEqual([]);
		});

		it('should pass sshRemoteId to storage when provided', async () => {
			const mockResults = [
				{
					sessionId: 'session-1',
					matchType: 'title' as const,
					matchPreview: 'Hello...',
					matchCount: 1,
				},
			];

			const mockStorage = {
				agentId: 'claude-code',
				searchSessions: vi.fn().mockResolvedValue(mockResults),
			};

			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(
				mockStorage as unknown as agentSessionStorage.AgentSessionStorage
			);

			const handler = handlers.get('agentSessions:search');
			const result = await handler!(
				{} as any,
				'claude-code',
				'/test',
				'hello',
				'all',
				'ssh-remote-1'
			);

			// Since no settings store is configured, sshConfig should be undefined
			expect(mockStorage.searchSessions).toHaveBeenCalledWith('/test', 'hello', 'all', undefined);
			expect(result).toEqual(mockResults);
		});
	});

	describe('agentSessions:getPath', () => {
		it('should return session path from storage', async () => {
			const mockStorage = {
				agentId: 'claude-code',
				getSessionPath: vi.fn().mockReturnValue('/path/to/session.jsonl'),
			};

			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(
				mockStorage as unknown as agentSessionStorage.AgentSessionStorage
			);

			const handler = handlers.get('agentSessions:getPath');
			const result = await handler!({} as any, 'claude-code', '/test', 'session-1');

			expect(mockStorage.getSessionPath).toHaveBeenCalledWith('/test', 'session-1');
			expect(result).toBe('/path/to/session.jsonl');
		});

		it('should return null when no storage available', async () => {
			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(null);

			const handler = handlers.get('agentSessions:getPath');
			const result = await handler!({} as any, 'unknown-agent', '/test', 'session-1');

			expect(result).toBe(null);
		});
	});

	describe('agentSessions:deleteMessagePair', () => {
		it('should delete message pair from storage', async () => {
			const mockStorage = {
				agentId: 'claude-code',
				deleteMessagePair: vi.fn().mockResolvedValue({ success: true, linesRemoved: 3 }),
			};

			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(
				mockStorage as unknown as agentSessionStorage.AgentSessionStorage
			);

			const handler = handlers.get('agentSessions:deleteMessagePair');
			const result = await handler!(
				{} as any,
				'claude-code',
				'/test',
				'session-1',
				'uuid-123',
				'fallback content'
			);

			expect(mockStorage.deleteMessagePair).toHaveBeenCalledWith(
				'/test',
				'session-1',
				'uuid-123',
				'fallback content'
			);
			expect(result).toEqual({ success: true, linesRemoved: 3 });
		});

		it('should return error when no storage available', async () => {
			vi.mocked(agentSessionStorage.getSessionStorage).mockReturnValue(null);

			const handler = handlers.get('agentSessions:deleteMessagePair');
			const result = await handler!({} as any, 'unknown-agent', '/test', 'session-1', 'uuid-123');

			expect(result).toEqual({
				success: false,
				error: 'No session storage available for agent: unknown-agent',
			});
		});
	});

	describe('agentSessions:hasStorage', () => {
		it('should return true when storage exists', async () => {
			vi.mocked(agentSessionStorage.hasSessionStorage).mockReturnValue(true);

			const handler = handlers.get('agentSessions:hasStorage');
			const result = await handler!({} as any, 'claude-code');

			expect(agentSessionStorage.hasSessionStorage).toHaveBeenCalledWith('claude-code');
			expect(result).toBe(true);
		});

		it('should return false when storage does not exist', async () => {
			vi.mocked(agentSessionStorage.hasSessionStorage).mockReturnValue(false);

			const handler = handlers.get('agentSessions:hasStorage');
			const result = await handler!({} as any, 'unknown-agent');

			expect(result).toBe(false);
		});
	});

	describe('agentSessions:getAvailableStorages', () => {
		it('should return list of available storage agent IDs', async () => {
			const mockStorages = [{ agentId: 'claude-code' }, { agentId: 'opencode' }];

			vi.mocked(agentSessionStorage.getAllSessionStorages).mockReturnValue(
				mockStorages as unknown as agentSessionStorage.AgentSessionStorage[]
			);

			const handler = handlers.get('agentSessions:getAvailableStorages');
			const result = await handler!({} as any);

			expect(result).toEqual(['claude-code', 'opencode']);
		});
	});
});

describe('isExpectedSessionReadError', () => {
	// The global-stats loops read provider transcripts that belong to the agent
	// CLI, not to us. Failures rooted in the user's filesystem must not reach
	// Sentry (MAESTRO-W9); a genuine parse fault still must.
	it('treats an unreadable transcript as expected (MAESTRO-W9)', () => {
		const error = Object.assign(
			new Error("EACCES: permission denied, open '/Users/x/.claude/projects/a/b.jsonl'"),
			{ code: 'EACCES' }
		);
		expect(isExpectedSessionReadError(error)).toBe(true);
	});

	it('treats a transcript deleted mid-scan as expected', () => {
		const error = Object.assign(new Error('ENOENT: no such file or directory'), {
			code: 'ENOENT',
		});
		expect(isExpectedSessionReadError(error)).toBe(true);
	});

	it.each(['EPERM', 'ENOTDIR', 'EISDIR', 'EBUSY'])('treats %s as expected', (code) => {
		expect(isExpectedSessionReadError(Object.assign(new Error(code), { code }))).toBe(true);
	});

	it('still reports errors that are not filesystem conditions', () => {
		expect(isExpectedSessionReadError(new Error('Unexpected token in JSON'))).toBe(false);
		expect(isExpectedSessionReadError(new RangeError('Invalid string length'))).toBe(false);
		expect(isExpectedSessionReadError(Object.assign(new Error('boom'), { code: 'EMFILE' }))).toBe(
			false
		);
	});

	it('handles non-Error throwables', () => {
		expect(isExpectedSessionReadError(undefined)).toBe(false);
		expect(isExpectedSessionReadError('EACCES')).toBe(false);
	});
});

describe('agentSessions:getGlobalStats discovery', () => {
	let home: string;
	let getGlobalStats: () => Promise<{
		totalSessions: number;
		totalMessages: number;
		totalSizeBytes: number;
		byProvider: Record<string, { sessions: number }>;
	}>;

	beforeEach(async () => {
		home = await realFs.mkdtemp(path.join(os.tmpdir(), 'maestro-global-stats-'));
		vi.spyOn(os, 'homedir').mockReturnValue(home);
		const handlers = new Map<string, Function>();
		vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
			handlers.set(channel, handler);
		});
		registerAgentSessionsHandlers();
		const handler = handlers.get('agentSessions:getGlobalStats')!;
		getGlobalStats = () => handler({});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await realFs.rm(home, { recursive: true, force: true });
	});

	it('counts every non-empty transcript across more files than the concurrency cap', async () => {
		const claudeTranscript = '{"type":"user"}\n{"type":"assistant"}\n';
		const projects = path.join(home, '.claude', 'projects');
		// 40 transcripts across two projects: more than either pool's cap, so
		// workers must pull past their first item for the count to come out right.
		for (const project of ['-Users-a', '-Users-b']) {
			await realFs.mkdir(path.join(projects, project), { recursive: true });
			for (let i = 0; i < 20; i++) {
				await realFs.writeFile(path.join(projects, project, `s${i}.jsonl`), claudeTranscript);
			}
		}
		// Skipped: an abandoned 0-byte session, a non-transcript, and a stray file
		// where a project directory is expected.
		await realFs.writeFile(path.join(projects, '-Users-a', 'empty.jsonl'), '');
		await realFs.writeFile(path.join(projects, '-Users-a', 'notes.txt'), 'x');
		await realFs.writeFile(path.join(projects, 'stray.jsonl'), claudeTranscript);

		const codexDay = path.join(home, '.codex', 'sessions', '2026', '10', '11');
		await realFs.mkdir(codexDay, { recursive: true });
		await realFs.writeFile(
			path.join(codexDay, 'rollout.jsonl'),
			'{"type":"response_item","payload":{"type":"message","role":"user"}}\n'
		);

		const stats = await getGlobalStats();

		expect(stats.byProvider['claude-code'].sessions).toBe(40);
		expect(stats.byProvider['codex'].sessions).toBe(1);
		expect(stats.totalSessions).toBe(41);
		expect(stats.totalMessages).toBe(81);
		expect(stats.totalSizeBytes).toBe(
			40 * claudeTranscript.length +
				'{"type":"response_item","payload":{"type":"message","role":"user"}}\n'.length
		);
	});

	it('upgrades a cache from an older Claude parser: re-parses live sessions, rescales archived ones', async () => {
		const projects = path.join(home, '.claude', 'projects', '-Users-a');
		await realFs.mkdir(projects, { recursive: true });
		// One API response written as two lines (one per content block), each
		// repeating the usage: 1M Sonnet input = $3 once deduplicated.
		const line = JSON.stringify({
			type: 'assistant',
			requestId: 'req_1',
			message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1_000_000 } },
		});
		const livePath = path.join(projects, 'live.jsonl');
		await realFs.writeFile(livePath, `${line}\n${line}\n`);
		const liveMtime = (await realFs.stat(livePath)).mtimeMs;

		const cachedEntry = (inputTokens: number, costUsd: number, archived = false) => ({
			messages: 2,
			inputTokens,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			cachedInputTokens: 0,
			sizeBytes: 1,
			costUsd,
			// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
			fileMtimeMs: liveMtime,
			archived,
		});
		vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce({
			version: GLOBAL_STATS_CACHE_MIN_UPGRADABLE_VERSION,
			lastUpdated: 0,
			providers: {
				'claude-code': {
					sessions: {
						'-Users-a/live': cachedEntry(2_000_000, 6),
						'-Users-a/gone': cachedEntry(4_000_000, 12, true),
					},
				},
				codex: { sessions: {} },
			},
		});

		const stats = (await getGlobalStats()) as unknown as {
			totalCostUsd: number;
			totalInputTokens: number;
		};

		// Live re-parsed to $3; the fix halved it, so the archived $12 becomes $6.
		expect(stats.totalCostUsd).toBeCloseTo(9, 10);
		expect(stats.totalInputTokens).toBe(3_000_000);
		const saved = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
		expect(saved.version).toBe(GLOBAL_STATS_CACHE_VERSION);
	});

	it("prices a Claude session's subagent transcripts into the totals without counting them as sessions", async () => {
		const project = path.join(home, '.claude', 'projects', '-Users-a');
		const line = (id: string) =>
			JSON.stringify({
				type: 'assistant',
				requestId: `req_${id}`,
				message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: 1_000_000 } },
			});
		await realFs.mkdir(path.join(project, 's1', 'subagents'), { recursive: true });
		await realFs.writeFile(path.join(project, 's1.jsonl'), `${line('parent')}\n`);
		await realFs.writeFile(
			path.join(project, 's1', 'subagents', 'agent-x.jsonl'),
			`${line('child')}\n`
		);

		const stats = (await getGlobalStats()) as unknown as {
			totalSessions: number;
			totalInputTokens: number;
			totalCostUsd: number;
		};

		expect(stats.totalSessions).toBe(1);
		expect(stats.totalInputTokens).toBe(2_000_000);
		expect(stats.totalCostUsd).toBeCloseTo(6, 10);
	});

	it('resumes a part-done upgrade: skips upgraded entries and rescales archived ones once', async () => {
		const projects = path.join(home, '.claude', 'projects', '-Users-a');
		await realFs.mkdir(projects, { recursive: true });
		const line = JSON.stringify({
			type: 'assistant',
			requestId: 'req_1',
			message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1_000_000 } },
		});
		const livePath = path.join(projects, 'live.jsonl');
		const donePath = path.join(projects, 'done.jsonl');
		await realFs.writeFile(livePath, `${line}\n`);
		const liveMtime = (await realFs.stat(livePath)).mtimeMs;
		// Already upgraded by the killed run. Its content would parse to $3, so a
		// re-parse would show up in the total.
		await realFs.writeFile(donePath, `${line}\n`);
		const doneMtime = (await realFs.stat(donePath)).mtimeMs;

		const cachedEntry = (
			inputTokens: number,
			costUsd: number,
			fileMtimeMs: number,
			extra = {}
		) => ({
			messages: 1,
			inputTokens,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			cachedInputTokens: 0,
			sizeBytes: 1,
			costUsd,
			// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
			fileMtimeMs,
			...extra,
		});
		vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce({
			version: GLOBAL_STATS_CACHE_MIN_UPGRADABLE_VERSION,
			lastUpdated: 0,
			upgrade: {
				toVersion: GLOBAL_STATS_CACHE_VERSION,
				baseline: {
					costUsd: { oldSum: 4, newSum: 2 },
					inputTokens: { oldSum: 2_000_000, newSum: 1_000_000 },
				},
			},
			providers: {
				'claude-code': {
					sessions: {
						'-Users-a/live': cachedEntry(2_000_000, 6, liveMtime),
						'-Users-a/done': cachedEntry(5_000_000, 15, doneMtime, {
							derivedVersion: GLOBAL_STATS_CACHE_VERSION,
						}),
						'-Users-a/gone': cachedEntry(4_000_000, 12, liveMtime, { archived: true }),
					},
				},
				codex: { sessions: {} },
			},
		});

		const stats = (await getGlobalStats()) as unknown as {
			totalCostUsd: number;
			totalInputTokens: number;
		};

		// live $6 -> $3 (re-parsed), done $15 (kept), gone $12 scaled by both
		// runs' sums ($10 -> $5) to $6.
		expect(stats.totalCostUsd).toBeCloseTo(24, 10);
		expect(stats.totalInputTokens).toBe(8_000_000);
		const saved = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
		expect(saved.version).toBe(GLOBAL_STATS_CACHE_VERSION);
		expect(saved.upgrade).toBeUndefined();
		expect(saved.providers['claude-code'].sessions['-Users-a/gone'].derivedVersion).toBe(
			GLOBAL_STATS_CACHE_VERSION
		);
	});

	it('shares one scan between concurrent requests', async () => {
		vi.mocked(loadGlobalStatsCache).mockClear();
		const [first, second] = await Promise.all([getGlobalStats(), getGlobalStats()]);
		expect(vi.mocked(loadGlobalStatsCache)).toHaveBeenCalledTimes(1);
		expect(second).toEqual(first);
	});

	it('reports zero when neither provider has a transcript directory', async () => {
		const stats = await getGlobalStats();
		expect(stats.totalSessions).toBe(0);
	});

	it('re-derives unchanged Claude transcripts with 1h cache writes at 2x input and rescales archived cost', async () => {
		const projects = path.join(home, '.claude', 'projects', '-Users-a');
		await realFs.mkdir(projects, { recursive: true });
		const line = JSON.stringify({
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
		});
		const livePath = path.join(projects, 'live.jsonl');
		await realFs.writeFile(livePath, `${line}\n`);
		const liveMtime = (await realFs.stat(livePath)).mtimeMs;

		const cachedEntry = (costUsd: number, archived = false) => ({
			messages: 1,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 1_000_000,
			cachedInputTokens: 0,
			sizeBytes: 1,
			costUsd,
			// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
			fileMtimeMs: liveMtime,
			archived,
		});
		vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce({
			version: 7,
			lastUpdated: 0,
			providers: {
				'claude-code': {
					sessions: {
						'-Users-a/live': cachedEntry(3.75),
						'-Users-a/gone': cachedEntry(3.75, true),
					},
				},
				codex: { sessions: {} },
			},
		});

		const stats = (await getGlobalStats()) as unknown as {
			totalCostUsd: number;
		};

		// Live re-parsed from $3.75 (1.25x) to $6 (2x); archived $3.75 scaled by 6/3.75 to $6.
		expect(stats.totalCostUsd).toBeCloseTo(12, 10);
		const saved = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
		expect(saved.version).toBe(GLOBAL_STATS_CACHE_VERSION);
		expect(saved.providers['claude-code'].sessions['-Users-a/live'].costUsd).toBeCloseTo(6, 10);
		expect(saved.providers['claude-code'].sessions['-Users-a/gone'].costUsd).toBeCloseTo(6, 10);
	});

	it('carries forward an unfinished earlier upgrade baseline across a version bump', async () => {
		const projects = path.join(home, '.claude', 'projects', '-Users-a');
		await realFs.mkdir(projects, { recursive: true });
		const line = JSON.stringify({
			type: 'assistant',
			requestId: 'req_1',
			message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1_000_000 } },
		});
		const done7Path = path.join(projects, 'done7.jsonl');
		const stale6Path = path.join(projects, 'stale6.jsonl');
		await realFs.writeFile(done7Path, `${line}\n`);
		await realFs.writeFile(stale6Path, `${line}\n`);
		const done7Mtime = (await realFs.stat(done7Path)).mtimeMs;
		const stale6Mtime = (await realFs.stat(stale6Path)).mtimeMs;

		const cachedEntry = (
			inputTokens: number,
			costUsd: number,
			fileMtimeMs: number,
			extra = {}
		) => ({
			messages: 1,
			inputTokens,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			cachedInputTokens: 0,
			sizeBytes: 1,
			costUsd,
			// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
			fileMtimeMs,
			...extra,
		});
		vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce({
			version: 6,
			lastUpdated: 0,
			// Interrupted v6 -> v7 run had already re-parsed done7 ($1 -> $2).
			upgrade: {
				toVersion: 7,
				baseline: {
					costUsd: { oldSum: 1, newSum: 2 },
					inputTokens: { oldSum: 1_000_000, newSum: 1_000_000 },
				},
			},
			providers: {
				'claude-code': {
					sessions: {
						'-Users-a/done7': cachedEntry(1_000_000, 2, done7Mtime, { derivedVersion: 7 }),
						'-Users-a/stale6': cachedEntry(1_000_000, 1, stale6Mtime),
						'-Users-a/gone': cachedEntry(2_000_000, 4, stale6Mtime, { archived: true }),
					},
				},
				codex: { sessions: {} },
			},
		});

		const stats = (await getGlobalStats()) as unknown as {
			totalCostUsd: number;
		};

		const saved = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
		expect(saved.version).toBe(GLOBAL_STATS_CACHE_VERSION);
		// stale6 re-parses $1 -> $3 (baselines[6] = 3x); archived $4 becomes $12.
		expect(saved.providers['claude-code'].sessions['-Users-a/gone'].costUsd).toBeCloseTo(12, 10);
		expect(saved.providers['claude-code'].sessions['-Users-a/gone'].derivedVersion).toBe(
			GLOBAL_STATS_CACHE_VERSION
		);
		expect(stats.totalCostUsd).toBeCloseTo(18, 10);
	});

	it('does not inflate archived costs from a new session stamped during an interrupted upgrade', async () => {
		const projects = path.join(home, '.claude', 'projects', '-Users-a');
		await realFs.mkdir(projects, { recursive: true });
		const new7Path = path.join(projects, 'new7.jsonl');
		const stale6Path = path.join(projects, 'stale6.jsonl');
		await realFs.writeFile(
			new7Path,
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
			})}\n`
		);
		await realFs.writeFile(
			stale6Path,
			`${JSON.stringify({
				type: 'assistant',
				requestId: 'req_1',
				message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1_000_000 } },
			})}\n`
		);
		const new7Mtime = (await realFs.stat(new7Path)).mtimeMs;
		const stale6Mtime = (await realFs.stat(stale6Path)).mtimeMs;

		const cachedEntry = (
			inputTokens: number,
			costUsd: number,
			fileMtimeMs: number,
			extra = {}
		) => ({
			messages: 1,
			inputTokens,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			cachedInputTokens: 0,
			sizeBytes: 1,
			costUsd,
			// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
			fileMtimeMs,
			...extra,
		});
		vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce({
			version: 6,
			lastUpdated: 0,
			upgrade: {
				toVersion: 7,
				baseline: {
					costUsd: { oldSum: 1, newSum: 2 },
					inputTokens: { oldSum: 1_000_000, newSum: 1_000_000 },
				},
			},
			providers: {
				'claude-code': {
					sessions: {
						'-Users-a/new7': cachedEntry(1_000_000, 1, new7Mtime, { derivedVersion: 7 }),
						'-Users-a/stale6': cachedEntry(1_000_000, 1, stale6Mtime),
						'-Users-a/gone': cachedEntry(2_000_000, 4, stale6Mtime, { archived: true }),
					},
				},
				codex: { sessions: {} },
			},
		});

		await getGlobalStats();

		const saved = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
		expect(saved.version).toBe(GLOBAL_STATS_CACHE_VERSION);
		// v6 archived entry scales only by baselines[6] (1 -> 3 = 3x -> $12), not inflated by new7 ($20).
		expect(saved.providers['claude-code'].sessions['-Users-a/gone'].costUsd).toBeCloseTo(12, 10);
	});

	it('scales an archived session re-derived at v7 by 7 -> 8 only, and composes v6 when no v6 live entries remain', async () => {
		const projects = path.join(home, '.claude', 'projects', '-Users-a');
		await realFs.mkdir(projects, { recursive: true });
		const done7Path = path.join(projects, 'done7.jsonl');
		await realFs.writeFile(
			done7Path,
			`${JSON.stringify({
				type: 'assistant',
				requestId: 'req_1',
				message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1_000_000 } },
			})}\n`
		);
		const done7Mtime = (await realFs.stat(done7Path)).mtimeMs;

		const cachedEntry = (inputTokens: number, costUsd: number, extra = {}) => ({
			messages: 1,
			inputTokens,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			cachedInputTokens: 0,
			sizeBytes: 1,
			costUsd,
			// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
			fileMtimeMs: done7Mtime,
			...extra,
		});
		vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce({
			version: 6,
			lastUpdated: 0,
			upgrade: {
				toVersion: 7,
				baseline: {
					costUsd: { oldSum: 1, newSum: 2 },
					inputTokens: { oldSum: 1_000_000, newSum: 1_000_000 },
				},
			},
			providers: {
				'claude-code': {
					sessions: {
						'-Users-a/done7': cachedEntry(1_000_000, 2, { derivedVersion: 7 }),
						'-Users-a/gone7': cachedEntry(2_000_000, 4, { archived: true, derivedVersion: 7 }),
						'-Users-a/gone6': cachedEntry(2_000_000, 4, { archived: true }),
					},
				},
				codex: { sessions: {} },
			},
		});

		await getGlobalStats();

		const saved = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
		expect(saved.version).toBe(GLOBAL_STATS_CACHE_VERSION);
		expect(saved.providers['claude-code'].sessions['-Users-a/gone7'].costUsd).toBeCloseTo(6, 10);
		expect(saved.providers['claude-code'].sessions['-Users-a/gone6'].costUsd).toBeCloseTo(12, 10);
	});

	it('defers finalization when a live Claude transcript fails to read, then rescales archived once it succeeds', async () => {
		const projects = path.join(home, '.claude', 'projects', '-Users-a');
		await realFs.mkdir(projects, { recursive: true });
		const livePath = path.join(projects, 'live.jsonl');
		await realFs.writeFile(
			livePath,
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
			})}\n`
		);
		const liveMtime = (await realFs.stat(livePath)).mtimeMs;

		const pool = await import('../../../../main/transcript-parse/transcript-parse-pool');
		const spy = vi
			.spyOn(pool, 'runTranscriptParse')
			.mockRejectedValueOnce(
				Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
			);

		const cachedEntry = (costUsd: number, archived = false) => ({
			messages: 1,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 1_000_000,
			cachedInputTokens: 0,
			sizeBytes: 1,
			costUsd,
			// Real case: unchanged transcript has the same mtime as when it was cached; version alone forces re-parse.
			fileMtimeMs: liveMtime,
			archived,
		});
		vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce({
			version: 7,
			lastUpdated: 0,
			providers: {
				'claude-code': {
					sessions: {
						'-Users-a/live': cachedEntry(3.75),
						'-Users-a/gone': cachedEntry(3.75, true),
					},
				},
				codex: { sessions: {} },
			},
		});

		try {
			const first = (await getGlobalStats()) as unknown as { totalCostUsd: number };
			expect(first.totalCostUsd).toBeCloseTo(7.5, 10);

			const saved1 = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
			expect(saved1.version).toBe(7);
			expect(saved1.upgrade).toBeDefined();
			expect(saved1.upgrade?.deferredScans).toBe(1);
			expect(saved1.providers['claude-code'].sessions['-Users-a/gone'].costUsd).toBeCloseTo(
				3.75,
				10
			);

			// Second scan: live.jsonl succeeds; upgrade finalizes and rescales gone to $6 (total $12).
			spy.mockRestore();
			vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce(saved1);

			const second = (await getGlobalStats()) as unknown as { totalCostUsd: number };
			const saved2 = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
			expect(saved2.version).toBe(GLOBAL_STATS_CACHE_VERSION);
			expect(saved2.upgrade).toBeUndefined();
			expect(saved2.providers['claude-code'].sessions['-Users-a/live'].costUsd).toBeCloseTo(6, 10);
			expect(saved2.providers['claude-code'].sessions['-Users-a/gone'].costUsd).toBeCloseTo(6, 10);
			expect(second.totalCostUsd).toBeCloseTo(12, 10);
		} finally {
			spy.mockRestore();
		}
	});

	it('does not take a pricing sample from a Claude transcript that grew since it was cached', async () => {
		const projects = path.join(home, '.claude', 'projects', '-Users-a');
		await realFs.mkdir(projects, { recursive: true });
		await realFs.writeFile(
			path.join(projects, 'live.jsonl'),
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
			})}\n`
		);

		const cachedEntry = (archived: boolean) => ({
			messages: 1,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 1_000_000,
			cachedInputTokens: 0,
			sizeBytes: 1,
			costUsd: 3.75,
			// Older than the file on disk: the transcript changed since.
			fileMtimeMs: 1,
			archived,
		});
		vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce({
			version: 7,
			lastUpdated: 0,
			providers: {
				'claude-code': {
					sessions: {
						'-Users-a/live': cachedEntry(false),
						'-Users-a/gone': cachedEntry(true),
					},
				},
				codex: { sessions: {} },
			},
		});

		await getGlobalStats();
		const saved = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
		const sessions = saved.providers['claude-code'].sessions;
		expect(sessions['-Users-a/live'].costUsd).toBeCloseTo(6, 10);
		// No comparable sample, so the archive is left as it was rather than
		// scaled by a ratio that includes the transcript's new content.
		expect(sessions['-Users-a/gone'].costUsd).toBeCloseTo(3.75, 10);
	});

	it('drops a pricing sample whose transcript grows during the parse while keeping the live result', async () => {
		const projects = path.join(home, '.claude', 'projects', '-Users-a');
		await realFs.mkdir(projects, { recursive: true });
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

		const unchangedPath = path.join(projects, 'unchanged.jsonl');
		const growingPath = path.join(projects, 'growing.jsonl');
		await realFs.writeFile(unchangedPath, make1hLine('1'));
		await realFs.writeFile(growingPath, make1hLine('1'));
		const unchangedMtime = (await realFs.stat(unchangedPath)).mtimeMs;
		const growingMtime = (await realFs.stat(growingPath)).mtimeMs;

		const pool = await import('../../../../main/transcript-parse/transcript-parse-pool');
		const { runTranscriptParseTask } =
			await import('../../../../main/transcript-parse/transcript-parse-tasks');
		const spy = vi.spyOn(pool, 'runTranscriptParse').mockImplementation(async (task) => {
			if (task.filePath === growingPath) {
				await realFs.appendFile(growingPath, make1hLine('2'));
			}
			return runTranscriptParseTask(task);
		});

		const cachedEntry = (fileMtimeMs: number, archived = false) => ({
			messages: 1,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 1_000_000,
			cachedInputTokens: 0,
			sizeBytes: 1,
			costUsd: 3.75,
			fileMtimeMs,
			archived,
		});
		vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce({
			version: 7,
			lastUpdated: 0,
			providers: {
				'claude-code': {
					sessions: {
						'-Users-a/unchanged': cachedEntry(unchangedMtime),
						'-Users-a/growing': cachedEntry(growingMtime),
						'-Users-a/gone': cachedEntry(unchangedMtime, true),
					},
				},
				codex: { sessions: {} },
			},
		});

		try {
			await getGlobalStats();
			const saved = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
			const sessions = saved.providers['claude-code'].sessions;
			expect(sessions['-Users-a/growing'].costUsd).toBeCloseTo(12, 10);
			expect(sessions['-Users-a/unchanged'].costUsd).toBeCloseTo(6, 10);
			// Growing transcript was excluded from the baseline; only the unchanged $3.75 -> $6 sample scaled gone.
			expect(sessions['-Users-a/gone'].costUsd).toBeCloseTo(6, 10);
		} finally {
			spy.mockRestore();
		}
	});

	it('does not take a pricing sample when the cached mtime is newer than the discovered file', async () => {
		const projects = path.join(home, '.claude', 'projects', '-Users-a');
		await realFs.mkdir(projects, { recursive: true });
		const livePath = path.join(projects, 'live.jsonl');
		await realFs.writeFile(
			livePath,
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
			})}\n`
		);
		const liveMtime = (await realFs.stat(livePath)).mtimeMs;

		const cachedEntry = (archived: boolean) => ({
			messages: 1,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 1_000_000,
			cachedInputTokens: 0,
			sizeBytes: 1,
			costUsd: 3.75,
			// Newer than the file on disk: could be a replaced transcript with an older mtime.
			fileMtimeMs: liveMtime + 60_000,
			archived,
		});
		vi.mocked(loadGlobalStatsCache).mockResolvedValueOnce({
			version: 7,
			lastUpdated: 0,
			providers: {
				'claude-code': {
					sessions: {
						'-Users-a/live': cachedEntry(false),
						'-Users-a/gone': cachedEntry(true),
					},
				},
				codex: { sessions: {} },
			},
		});

		await getGlobalStats();
		const saved = vi.mocked(saveGlobalStatsCache).mock.calls.at(-1)![0];
		const sessions = saved.providers['claude-code'].sessions;
		expect(sessions['-Users-a/live'].costUsd).toBeCloseTo(6, 10);
		expect(sessions['-Users-a/gone'].costUsd).toBeCloseTo(3.75, 10);
	});
});
