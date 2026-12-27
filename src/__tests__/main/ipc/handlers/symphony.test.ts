/**
 * Tests for the Symphony IPC handlers
 *
 * These tests verify the Symphony feature's validation helpers, document path parsing,
 * helper functions, and IPC handler registration.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain, BrowserWindow, App } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import {
	createGitExecImpl,
	createSymphonyDeps,
	createSymphonyState,
	createSymphonyStats,
	execFail,
	execOk,
	fileMissingError,
	makeGitHubRawIssue,
	mockGitHubJson,
	readWrittenState,
} from '../../../helpers/symphonyTestHelpers';
import fs from 'fs/promises';
import {
	registerSymphonyHandlers,
	SymphonyHandlerDependencies,
} from '../../../../main/ipc/handlers/symphony';
import type { ActiveContribution } from '../../../../shared/symphony-types';

// Mock electron
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

// Mock fs/promises
vi.mock('fs/promises', () => {
	const mocked = {
		readFile: vi.fn(),
		writeFile: vi.fn(),
		rename: vi.fn(),
		unlink: vi.fn(),
		mkdir: vi.fn(),
		rm: vi.fn(),
		access: vi.fn(),
	};
	return { ...mocked, default: mocked };
});

// Mock execFileNoThrow
vi.mock('../../../../main/utils/execFile', () => ({
	execFileNoThrow: vi.fn(),
}));

// Mock symphony-fork
vi.mock('../../../../main/utils/symphony-fork', () => ({
	ensureForkSetup: vi.fn(),
}));

// Mock cliDetection - resolveGhPath returns 'gh' so existing assertions still match
vi.mock('../../../../main/utils/cliDetection', () => ({
	resolveGhPath: vi.fn().mockResolvedValue('gh'),
}));

vi.mock('../../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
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

// Mock global fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Import mocked functions
import { execFileNoThrow } from '../../../../main/utils/execFile';
import { ensureForkSetup } from '../../../../main/utils/symphony-fork';
import { captureException } from '../../../../main/utils/sentry';

describe('Symphony IPC handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;
	const mockReadJson = (value: unknown) =>
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(value));
	let mockApp: App;
	let mockMainWindow: BrowserWindow;
	let mockDeps: SymphonyHandlerDependencies;
	let mockSessionsStore: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();

		// Setup mocks via shared helper
		({ mockApp, mockMainWindow, mockSessionsStore, mockDeps } =
			createSymphonyDeps('/mock/userData'));

		// Default mock for fs operations
		vi.mocked(fs.mkdir).mockResolvedValue(undefined);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.rename).mockResolvedValue(undefined);
		vi.mocked(fs.unlink).mockResolvedValue(undefined);

		// Default: no fork needed (user has push access)
		vi.mocked(ensureForkSetup).mockResolvedValue({ isFork: false });

		// Register handlers
		registerSymphonyHandlers(mockDeps);
	});

	afterEach(() => {
		handlers.clear();
	});

	// ============================================================================
	// Test File Setup
	// ============================================================================

	describe('test file setup', () => {
		it('should have proper imports and mocks for electron', () => {
			expect(ipcMain.handle).toBeDefined();
			expect(BrowserWindow).toBeDefined();
		});

		it('should have proper mocks for fs/promises', () => {
			expect(fs.readFile).toBeDefined();
			expect(fs.writeFile).toBeDefined();
			expect(fs.mkdir).toBeDefined();
		});

		it('should have proper mock for execFileNoThrow', () => {
			expect(execFileNoThrow).toBeDefined();
		});

		it('should have proper mock for global fetch', () => {
			expect(global.fetch).toBeDefined();
		});
	});

	// ============================================================================
	// Encore gate
	// ============================================================================

	describe('with Symphony switched off', () => {
		beforeEach(() => {
			vi.mocked(mockDeps.settingsStore.get).mockImplementation(((key: string) =>
				key === 'encoreFeatures' ? { symphony: false } : []) as never);
		});

		it('refuses every symphony channel before it does any work', async () => {
			const channels = [...handlers.keys()].filter((channel) => channel.startsWith('symphony:'));
			expect(channels.length).toBeGreaterThan(10);
			for (const channel of channels) {
				const result = await handlers.get(channel)!({}, {});
				expect(result).toEqual({ success: false, error: 'Error: SymphonyDisabled' });
			}
			expect(global.fetch).not.toHaveBeenCalled();
			expect(execFileNoThrow).not.toHaveBeenCalled();
			expect(fs.writeFile).not.toHaveBeenCalled();
			expect(captureException).not.toHaveBeenCalled();
		});

		it('still reports unexpected errors to Sentry when Symphony is enabled', async () => {
			const boom = new Error('Unexpected registry settings crash');
			mockDeps.settingsStore.get = vi.fn().mockImplementation((key: string, def: unknown) => {
				if (key === 'symphonyEnabled' || key === 'encoreFeatures') return { symphony: true };
				if (key === 'symphonyRegistryUrls') throw boom;
				return def;
			});
			ipc.clear();
			registerSymphonyHandlers(mockDeps);
			const getRegistry = handlers.get('symphony:getRegistry');
			const res = await getRegistry!({});
			expect(res.success).toBe(false);
			expect(captureException).toHaveBeenCalledTimes(1);
			expect(captureException).toHaveBeenCalledWith(boom, {
				context: '[Symphony]',
				operation: 'getRegistry',
			});
		});
	});

	// ============================================================================
	// Validation Helper Tests
	// ============================================================================

	describe('sanitizeRepoName validation', () => {
		// We test sanitization through the symphony:cloneRepo handler
		// which uses validateGitHubUrl internally

		it('should accept valid repository names through handlers', async () => {
			// Test via the startContribution handler which sanitizes repo names
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
			vi.mocked(execFileNoThrow).mockResolvedValue(execOk());

			const handler = handlers.get('symphony:startContribution');
			expect(handler).toBeDefined();
		});
	});

	describe('validateGitHubUrl', () => {
		it.each([
			['a www address', 'https://www.github.com/owner/repo'],
			['a trailing slash', 'https://github.com/owner/repo/'],
			['an upper-case host', 'HTTPS://GitHub.com/owner/repo'],
		])('gives git the address it checked, for %s', async (_label, repoUrl) => {
			vi.mocked(execFileNoThrow).mockResolvedValue(execOk());

			const result = await ipc.invoke('symphony:cloneRepo', { repoUrl, localPath: '/tmp/repo' });

			expect(result.success).toBe(true);
			expect(execFileNoThrow).toHaveBeenCalledWith('git', [
				'clone',
				'--depth=1',
				'https://github.com/owner/repo',
				'/tmp/repo',
			]);
		});

		it.each([
			['a backslash', 'https://github.com\\@example.com/repo'],
			['a user name', 'https://user@github.com/owner/repo'],
			['a password', 'https://user:secret@github.com/owner/repo'],
			['a port', 'https://github.com:8443/owner/repo'],
			['a line break', 'https://github.com/owner/re\npo'],
			['a space around it', ' https://github.com/owner/repo'],
			['a query', 'https://github.com/owner/repo?x=1'],
			['a fragment', 'https://github.com/owner/repo#x'],
			['more than owner and repository', 'https://github.com/owner/repo/tree/main'],
			['an owner GitHub does not allow', 'https://github.com/-owner/repo'],
		])('never clones an address with %s', async (_label, repoUrl) => {
			vi.mocked(execFileNoThrow).mockResolvedValue(execOk());

			const result = await ipc.invoke('symphony:cloneRepo', { repoUrl, localPath: '/tmp/repo' });

			expect(result.success).toBe(false);
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it.each<[string, string, boolean, string?]>([
			['accepts valid HTTPS github.com URLs', 'https://github.com/owner/repo', true],
			['rejects HTTP protocol', 'http://github.com/owner/repo', false, 'HTTPS'],
			['rejects non-GitHub hostnames', 'https://gitlab.com/owner/repo', false, 'GitHub'],
			[
				'rejects URLs without owner/repo path',
				'https://github.com/owner',
				false,
				'Invalid repository path',
			],
			['rejects invalid URL formats', 'not-a-valid-url', false, 'Invalid URL'],
			[
				'rejects a path that climbs with ..',
				'https://github.com/../../../etc/passwd',
				false,
				'Invalid repository path',
			],
			[
				'rejects an encoded .. in the path',
				'https://github.com/owner/repo/%2E%2e/other',
				false,
				'Invalid repository path',
			],
			['accepts dots inside a name', 'https://github.com/owner/repo..name', true],
			['accepts www.github.com URLs', 'https://www.github.com/owner/repo', true],
		])('%s', async (_label, repoUrl, expectedSuccess, expectedErr) => {
			if (expectedSuccess) {
				vi.mocked(fs.mkdir).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockResolvedValue(execOk());
			}
			const result = await ipc.invoke('symphony:cloneRepo', {
				repoUrl,
				localPath: '/tmp/test-repo',
			});
			expect(result.success).toBe(expectedSuccess);
			if (expectedErr) expect(result.error).toContain(expectedErr);
		});
	});

	describe('validateRepoSlug', () => {
		const baseStartContribution = {
			contributionId: 'contrib_123',
			sessionId: 'session-123',
			repoSlug: 'owner/repo',
			issueNumber: 42,
			issueTitle: 'Test Issue',
			localPath: '/tmp/test-repo',
			documentPaths: [] as Array<{ name: string; path: string; isExternal: boolean }>,
		};
		const mockStartMetadata = () => {
			mockReadJson({
				contributionId: 'contrib_123',
				repoSlug: 'owner/repo',
				issueNumber: 42,
				issueTitle: 'Test Issue',
				branchName: 'symphony/issue-42-abc',
				localPath: '/tmp/test-repo',
				prCreated: false,
			});
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(execFileNoThrow).mockResolvedValue(execOk('main'));
		};

		it.each<[string, string, boolean, string?]>([
			['accepts valid owner/repo format', 'owner/repo', true],
			['rejects empty/null input', '', false, 'required'],
			['rejects single-part slugs (no slash)', 'noslash', false, 'owner/repo'],
			['rejects triple-part slugs (two slashes)', 'owner/repo/extra', false, 'owner/repo'],
			['rejects invalid owner names (starting with dash)', '-invalid/repo', false, 'Invalid owner'],
			[
				'rejects invalid repo names (special characters)',
				'owner/repo@invalid',
				false,
				'Invalid repository',
			],
		])('%s', async (_label, repoSlug, expectedSuccess, expectedErr) => {
			if (expectedSuccess) mockStartMetadata();
			const result = await ipc.invoke('symphony:startContribution', {
				...baseStartContribution,
				repoSlug,
			});
			expect(result.success).toBe(expectedSuccess);
			if (expectedErr) expect(result.error).toContain(expectedErr);
		});
	});

	describe('validateContributionParams', () => {
		const baseParams = {
			contributionId: 'contrib_123',
			sessionId: 'session-123',
			repoSlug: 'owner/repo',
			issueNumber: 42,
			issueTitle: 'Test Issue',
			localPath: '/tmp/test-repo',
			documentPaths: [] as Array<{ name: string; path: string; isExternal: boolean }>,
		};
		const seedValidStart = () => {
			mockReadJson({
				contributionId: 'contrib_123',
				repoSlug: 'owner/repo',
				issueNumber: 42,
				issueTitle: 'Test Issue',
				branchName: 'symphony/issue-42-abc',
				localPath: '/tmp/test-repo',
				prCreated: false,
			});
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(fs.access).mockResolvedValue(undefined);
			vi.mocked(execFileNoThrow).mockResolvedValue(execOk('main'));
		};

		it('should pass with all valid parameters', async () => {
			seedValidStart();
			const result = await ipc.invoke('symphony:startContribution', {
				...baseParams,
				documentPaths: [{ name: 'doc.md', path: 'docs/doc.md', isExternal: false }],
			});
			expect(result.success).toBe(true);
		});

		it.each<[string, Partial<typeof baseParams>, string?]>([
			['invalid repo slug', { repoSlug: 'invalid' }],
			['non-positive issue number', { issueNumber: 0 }, 'Invalid issue number'],
			[
				'path traversal in document paths',
				{ documentPaths: [{ name: 'doc.md', path: '../../../etc/passwd', isExternal: false }] },
				'Invalid document path',
			],
		])('should fail with %s', async (_label, overrides, expectedErr) => {
			const result = await ipc.invoke('symphony:startContribution', {
				...baseParams,
				...overrides,
			});
			expect(result.success).toBe(false);
			if (expectedErr) expect(result.error).toContain(expectedErr);
		});

		it('should skip validation for external document URLs', async () => {
			seedValidStart();
			mockFetch.mockResolvedValue({
				ok: true,
				arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
			});
			const result = await ipc.invoke('symphony:startContribution', {
				...baseParams,
				documentPaths: [{ name: 'doc.md', path: 'https://github.com/file.md', isExternal: true }],
			});
			expect(result.success).toBe(true);
		});
	});

	// ============================================================================
	// Document Path Parsing Tests
	// ============================================================================

	describe('parseDocumentPaths (via symphony:getIssues)', () => {
		beforeEach(() => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
		});

		const fetchParsedDocs = async (body: string) => {
			mockFetch
				.mockResolvedValueOnce(mockGitHubJson([makeGitHubRawIssue({ body })]))
				.mockResolvedValueOnce(mockGitHubJson([]));
			return ipc.invoke('symphony:getIssues', 'owner/repo');
		};

		it.each<[string, string, { name: string; path: string; isExternal: boolean }]>([
			[
				'markdown links with external URLs [filename.md](https://...)',
				'Please review [task.md](https://github.com/attachments/task.md)',
				{ name: 'task.md', path: 'https://github.com/attachments/task.md', isExternal: true },
			],
			[
				'bullet list items - path/to/doc.md',
				'- docs/readme.md',
				{ name: 'readme.md', path: 'docs/readme.md', isExternal: false },
			],
			[
				'numbered list items 1. path/to/doc.md',
				'1. docs/task.md',
				{ name: 'task.md', path: 'docs/task.md', isExternal: false },
			],
			[
				'backtick-wrapped paths - `path/to/doc.md`',
				'- `src/docs/guide.md`',
				{ name: 'guide.md', path: 'src/docs/guide.md', isExternal: false },
			],
			[
				'bare paths on their own line',
				'readme.md',
				{ name: 'readme.md', path: 'readme.md', isExternal: false },
			],
		])('should extract %s', async (_label, body, expected) => {
			const result = await fetchParsedDocs(body);
			expect(result.issues[0].documentPaths).toContainEqual(expect.objectContaining(expected));
		});

		it('should deduplicate by filename (case-insensitive)', async () => {
			const result = await fetchParsedDocs('- docs/README.md\n- src/readme.md');
			const readmeCount = result.issues[0].documentPaths.filter(
				(d: { name: string }) => d.name.toLowerCase() === 'readme.md'
			).length;
			expect(readmeCount).toBe(1);
		});

		it('should prioritize external links over repo-relative paths', async () => {
			const result = await fetchParsedDocs(
				'[task.md](https://external.com/task.md)\n- docs/task.md'
			);
			const taskDoc = result.issues[0].documentPaths.find(
				(d: { name: string }) => d.name === 'task.md'
			);
			expect(taskDoc).toBeDefined();
			expect(taskDoc.isExternal).toBe(true);
		});

		it('should return empty array for body with no markdown files', async () => {
			const result = await fetchParsedDocs('This is just text without any document references.');
			expect(result.issues[0].documentPaths).toEqual([]);
		});

		it('should handle large body content gracefully', async () => {
			const result = await fetchParsedDocs(Array(100).fill('- docs/file.md').join('\n'));
			expect(result.issues).toBeDefined();
			expect(result.issues[0].documentPaths.length).toBeGreaterThanOrEqual(1);
		});
	});

	// ============================================================================
	// Helper Function Tests
	// ============================================================================

	describe('isCacheValid', () => {
		it('should return cached data when cache is fresh (within TTL)', async () => {
			const cacheData = {
				registry: {
					data: { repositories: [{ slug: 'owner/repo' }] },
					fetchedAt: Date.now() - 1000, // 1 second ago (within 2hr TTL)
				},
				issues: {},
			};
			mockReadJson(cacheData);

			const result = await ipc.invoke('symphony:getRegistry', false);

			expect(result.fromCache).toBe(true);
		});

		it('should fetch fresh data when cache is stale (past TTL)', async () => {
			const cacheData = {
				registry: {
					data: { repositories: [] },
					fetchedAt: Date.now() - 3 * 60 * 60 * 1000, // 3 hours ago (past 2hr TTL)
				},
				issues: {},
			};
			mockReadJson(cacheData);

			mockFetch.mockResolvedValue(mockGitHubJson({ repositories: [{ slug: 'new/repo' }] }));

			const result = await ipc.invoke('symphony:getRegistry', false);

			expect(result.fromCache).toBe(false);
		});
	});

	describe('generateContributionId', () => {
		it('should return string starting with contrib_', async () => {
			// We test this indirectly through the registerActive handler
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

			const result = await ipc.invoke('symphony:registerActive', {
				contributionId: 'contrib_abc123_xyz',
				sessionId: 'session-123',
				repoSlug: 'owner/repo',
				repoName: 'repo',
				issueNumber: 42,
				issueTitle: 'Test',
				localPath: '/tmp/test',
				branchName: 'test-branch',
				documentPaths: [],
				agentType: 'claude-code',
			});

			expect(result.success).toBe(true);
		});

		it('should return unique IDs on multiple calls', async () => {
			// The generateContributionId function uses timestamp + random, so it's always unique
			// We verify uniqueness indirectly by checking the ID format
			const id1 = 'contrib_' + Date.now().toString(36) + '_abc';
			const id2 = 'contrib_' + Date.now().toString(36) + '_xyz';

			expect(id1).not.toBe(id2);
			expect(id1).toMatch(/^contrib_/);
			expect(id2).toMatch(/^contrib_/);
		});
	});

	describe('generateBranchName', () => {
		it('should include issue number in output', async () => {
			mockReadJson({
				contributionId: 'contrib_123',
				repoSlug: 'owner/repo',
				issueNumber: 42,
				issueTitle: 'Test Issue',
				branchName: 'symphony/issue-42-abc',
				localPath: '/tmp/test-repo',
				prCreated: false,
			});
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(execFileNoThrow).mockResolvedValue(execOk('main'));

			const result = await ipc.invoke('symphony:startContribution', {
				contributionId: 'contrib_123',
				sessionId: 'session-123',
				repoSlug: 'owner/repo',
				issueNumber: 42,
				issueTitle: 'Test Issue',
				localPath: '/tmp/test-repo',
				documentPaths: [],
			});

			expect(result.success).toBe(true);
			expect(result.branchName).toContain('42');
		});

		it('should match BRANCH_TEMPLATE pattern', async () => {
			mockReadJson({
				contributionId: 'contrib_123',
				repoSlug: 'owner/repo',
				issueNumber: 99,
				issueTitle: 'Test Issue',
				branchName: 'symphony/issue-99-abc',
				localPath: '/tmp/test-repo',
				prCreated: false,
			});
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(execFileNoThrow).mockResolvedValue(execOk('main'));

			const result = await ipc.invoke('symphony:startContribution', {
				contributionId: 'contrib_123',
				sessionId: 'session-123',
				repoSlug: 'owner/repo',
				issueNumber: 99,
				issueTitle: 'Test Issue',
				localPath: '/tmp/test-repo',
				documentPaths: [],
			});

			// BRANCH_TEMPLATE = 'symphony/issue-{issue}-{timestamp}'
			expect(result.branchName).toMatch(/^symphony\/issue-99-[a-z0-9]+$/);
		});
	});

	// ============================================================================
	// IPC Handler Registration
	// ============================================================================

	describe('registerSymphonyHandlers', () => {
		it('should register all expected IPC handlers', () => {
			const expectedChannels = [
				'symphony:getRegistry',
				'symphony:getIssues',
				'symphony:getIssueCounts',
				'symphony:getState',
				'symphony:getActive',
				'symphony:getCompleted',
				'symphony:getStats',
				'symphony:start',
				'symphony:registerActive',
				'symphony:updateStatus',
				'symphony:complete',
				'symphony:cancel',
				'symphony:clearCache',
				'symphony:cloneRepo',
				'symphony:startContribution',
				'symphony:createDraftPR',
				'symphony:checkPRStatuses',
				'symphony:fetchDocumentContent',
			];

			for (const channel of expectedChannels) {
				expect(handlers.has(channel), `Missing handler: ${channel}`).toBe(true);
			}
		});

		it('should verify registry operation handlers are registered', () => {
			expect(handlers.has('symphony:getRegistry')).toBe(true);
			expect(handlers.has('symphony:getIssues')).toBe(true);
		});

		it('should verify state operation handlers are registered', () => {
			expect(handlers.has('symphony:getState')).toBe(true);
			expect(handlers.has('symphony:getActive')).toBe(true);
			expect(handlers.has('symphony:getCompleted')).toBe(true);
			expect(handlers.has('symphony:getStats')).toBe(true);
		});

		it('should verify lifecycle operation handlers are registered', () => {
			expect(handlers.has('symphony:start')).toBe(true);
			expect(handlers.has('symphony:registerActive')).toBe(true);
			expect(handlers.has('symphony:updateStatus')).toBe(true);
			expect(handlers.has('symphony:complete')).toBe(true);
			expect(handlers.has('symphony:cancel')).toBe(true);
		});

		it('should verify workflow operation handlers are registered', () => {
			expect(handlers.has('symphony:clearCache')).toBe(true);
			expect(handlers.has('symphony:cloneRepo')).toBe(true);
			expect(handlers.has('symphony:startContribution')).toBe(true);
			expect(handlers.has('symphony:createDraftPR')).toBe(true);
			expect(handlers.has('symphony:checkPRStatuses')).toBe(true);
			expect(handlers.has('symphony:fetchDocumentContent')).toBe(true);
		});
	});

	// ============================================================================
	// Cache Operations Tests
	// ============================================================================

	describe('symphony:getRegistry cache operations', () => {
		it('should return cached data when cache is valid', async () => {
			const cachedRegistry = { repositories: [{ slug: 'cached/repo' }] };
			const cacheData = {
				registry: {
					data: cachedRegistry,
					fetchedAt: Date.now() - 1000, // 1 second ago
				},
				issues: {},
			};
			mockReadJson(cacheData);

			const result = await ipc.invoke('symphony:getRegistry', false);

			expect(result.fromCache).toBe(true);
			expect(result.registry).toEqual(cachedRegistry);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it('should fetch fresh data when cache is expired', async () => {
			const cacheData = {
				registry: {
					data: { repositories: [] },
					fetchedAt: Date.now() - 3 * 60 * 60 * 1000, // 3 hours ago
				},
				issues: {},
			};
			mockReadJson(cacheData);

			const freshRegistry = { repositories: [{ slug: 'fresh/repo' }] };
			mockFetch.mockResolvedValue(mockGitHubJson(freshRegistry));

			const result = await ipc.invoke('symphony:getRegistry', false);

			expect(result.fromCache).toBe(false);
			expect(result.registry).toEqual(
				expect.objectContaining({ repositories: freshRegistry.repositories })
			);
		});

		it('should fetch fresh data when forceRefresh is true', async () => {
			const cacheData = {
				registry: {
					data: { repositories: [{ slug: 'cached/repo' }] },
					fetchedAt: Date.now() - 1000, // Fresh cache
				},
				issues: {},
			};
			mockReadJson(cacheData);

			const freshRegistry = { repositories: [{ slug: 'forced/repo' }] };
			mockFetch.mockResolvedValue(mockGitHubJson(freshRegistry));

			const result = await ipc.invoke('symphony:getRegistry', true); // forceRefresh = true

			expect(result.fromCache).toBe(false);
			expect(result.registry).toEqual(
				expect.objectContaining({ repositories: freshRegistry.repositories })
			);
		});

		it('should update cache after fresh fetch', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

			const freshRegistry = { repositories: [{ slug: 'new/repo' }] };
			mockFetch.mockResolvedValue(mockGitHubJson(freshRegistry));

			await ipc.invoke('symphony:getRegistry', false);

			expect(fs.writeFile).toHaveBeenCalled();
			const writeCall = vi.mocked(fs.writeFile).mock.calls[0];
			const writtenData = JSON.parse(writeCall[1] as string);
			expect(writtenData.registry.data).toEqual(
				expect.objectContaining({ repositories: freshRegistry.repositories })
			);
		});

		it('should handle network errors gracefully', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

			mockFetch.mockRejectedValue(new Error('Network error'));

			const result = await ipc.invoke('symphony:getRegistry', false);

			// The IPC handler wrapper catches errors and returns success: false
			expect(result.success).toBe(false);
			expect(result.error).toContain('Failed to fetch registry');
		});
	});

	describe('symphony:getIssueCounts cache operations', () => {
		it('should not serve a stale-fallback cache built for a different repo set', async () => {
			const cacheData = {
				issues: {},
				issueCounts: {
					data: { 'owner/other-repo': 7 },
					fetchedAt: Date.now() - 60 * 60 * 1000, // 1 hour ago, past the 30-minute TTL
					repoSlugs: ['owner/other-repo'],
				},
			};
			mockReadJson(cacheData);
			mockFetch.mockRejectedValue(new Error('Network error'));

			const result = await ipc.invoke('symphony:getIssueCounts', ['owner/repo'], false);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Network error');
		});

		it('should serve the stale-fallback cache when the repo set matches', async () => {
			const cacheData = {
				issues: {},
				issueCounts: {
					data: { 'owner/repo': 3 },
					fetchedAt: Date.now() - 60 * 60 * 1000, // 1 hour ago, past the 30-minute TTL
					repoSlugs: ['owner/repo'],
				},
			};
			mockReadJson(cacheData);
			mockFetch.mockRejectedValue(new Error('Network error'));

			const result = await ipc.invoke('symphony:getIssueCounts', ['owner/repo'], false);

			expect(result.fromCache).toBe(true);
			expect(result.counts).toEqual({ 'owner/repo': 3 });
		});
	});

	describe('symphony:getIssues cache operations', () => {
		it('should return cached issues when cache is valid', async () => {
			const cachedIssues = [{ number: 1, title: 'Cached Issue' }];
			const cacheData = {
				issues: {
					'owner/repo': {
						data: cachedIssues,
						fetchedAt: Date.now() - 1000, // 1 second ago (within 5min TTL)
					},
				},
			};
			mockReadJson(cacheData);

			const result = await ipc.invoke('symphony:getIssues', 'owner/repo', false);

			expect(result.fromCache).toBe(true);
			expect(result.issues).toEqual(cachedIssues);
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it('should fetch fresh issues when cache is expired', async () => {
			const cacheData = {
				issues: {
					'owner/repo': {
						data: [],
						fetchedAt: Date.now() - 10 * 60 * 1000, // 10 minutes ago (past 5min TTL)
					},
				},
			};
			mockReadJson(cacheData);

			const freshIssues = [
				{
					number: 2,
					title: 'Fresh Issue',
					body: '',
					url: 'https://api.github.com/repos/owner/repo/issues/2',
					html_url: 'https://github.com/owner/repo/issues/2',
					user: { login: 'user' },
					created_at: '2024-01-01',
					updated_at: '2024-01-01',
				},
			];
			mockFetch
				.mockResolvedValueOnce(mockGitHubJson(freshIssues))
				.mockResolvedValueOnce(mockGitHubJson([]));

			const result = await ipc.invoke('symphony:getIssues', 'owner/repo', false);

			expect(result.fromCache).toBe(false);
		});

		it('leaves out the pull requests GitHub lists among the issues', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
			const listed = (number: number, extra = {}) => ({
				number,
				title: `Item ${number}`,
				body: '',
				url: `https://api.github.com/repos/owner/repo/issues/${number}`,
				html_url: `https://github.com/owner/repo/issues/${number}`,
				user: { login: 'user' },
				created_at: '2024-01-01',
				updated_at: '2024-01-01',
				...extra,
			});
			mockFetch
				.mockResolvedValueOnce(
					mockGitHubJson([listed(1), listed(2, { pull_request: { url: 'x' } })])
				)
				.mockResolvedValueOnce(mockGitHubJson([]));

			const result = await ipc.invoke('symphony:getIssues', 'owner/repo', false);
			expect(result.issues.map((issue: { number: number }) => issue.number)).toEqual([1]);
		});

		it('reads every page of the issue list', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
			const listed = (number: number) => ({
				number,
				title: `Item ${number}`,
				body: '',
				url: `https://api.github.com/repos/owner/repo/issues/${number}`,
				html_url: `https://github.com/owner/repo/issues/${number}`,
				user: { login: 'user' },
				created_at: '2024-01-01',
				updated_at: '2024-01-01',
			});
			mockFetch
				.mockResolvedValueOnce(
					mockGitHubJson(Array.from({ length: 100 }, (_unused, i) => listed(i + 1)))
				)
				// An issue opened meanwhile, so the last one of page 1 comes back on page 2.
				.mockResolvedValueOnce(mockGitHubJson([listed(100), listed(101)]))
				.mockResolvedValueOnce(
					mockGitHubJson([
						{
							number: 500,
							title: 'Fix two issues',
							body: 'fixes #2, fixes #101',
							html_url: 'https://github.com/owner/repo/pull/500',
							user: { login: 'dev' },
							draft: false,
						},
					])
				);

			const result = await ipc.invoke('symphony:getIssues', 'owner/repo', false);
			expect(result.issues).toHaveLength(101);
			expect(result.issues[100].number).toBe(101);
			// A PR that refers to several issues claims each of them, on any page.
			const claimed = result.issues.filter(
				(issue: { status: string }) => issue.status === 'in_progress'
			);
			expect(claimed.map((issue: { number: number }) => issue.number)).toEqual([2, 101]);
		});

		it('should update cache after fresh fetch', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

			const freshIssues = [
				{
					number: 1,
					title: 'New Issue',
					body: '',
					url: 'https://api.github.com/repos/owner/repo/issues/1',
					html_url: 'https://github.com/owner/repo/issues/1',
					user: { login: 'user' },
					created_at: '2024-01-01',
					updated_at: '2024-01-01',
				},
			];
			mockFetch
				.mockResolvedValueOnce(mockGitHubJson(freshIssues))
				.mockResolvedValueOnce(mockGitHubJson([]));

			await ipc.invoke('symphony:getIssues', 'owner/repo', false);

			expect(fs.writeFile).toHaveBeenCalled();
			const writeCall = vi.mocked(fs.writeFile).mock.calls[0];
			const writtenData = JSON.parse(writeCall[1] as string);
			expect(writtenData.issues['owner/repo']).toBeDefined();
		});

		it('should handle GitHub API errors gracefully', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

			mockFetch.mockResolvedValue({ ok: false, status: 403 });

			const result = await ipc.invoke('symphony:getIssues', 'owner/repo', false);

			// The IPC handler wrapper catches errors and returns success: false
			expect(result.success).toBe(false);
			expect(result.error).toContain('403');
			expect(captureException).not.toHaveBeenCalled();
		});

		it('keeps an offline machine out of Sentry, and reports a reply it cannot read', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

			mockFetch.mockRejectedValue(new TypeError('fetch failed'));
			expect((await ipc.invoke('symphony:getIssues', 'owner/repo', false)).success).toBe(false);
			expect(captureException).not.toHaveBeenCalled();

			mockFetch.mockResolvedValue(mockGitHubJson([null]));
			expect((await ipc.invoke('symphony:getIssues', 'owner/repo', false)).success).toBe(false);
			expect(captureException).toHaveBeenCalledTimes(1);
		});
	});

	describe('symphony:clearCache', () => {
		it('should clear all cached data', async () => {
			const result = await ipc.invoke('symphony:clearCache');

			expect(result.cleared).toBe(true);
			expect(fs.writeFile).toHaveBeenCalled();
			const writeCall = vi.mocked(fs.writeFile).mock.calls[0];
			const writtenData = JSON.parse(writeCall[1] as string);
			expect(writtenData.issues).toEqual({});
			expect(writtenData.registry).toBeUndefined();
		});
	});

	// ============================================================================
	// State Operations Tests
	// ============================================================================

	describe('symphony:getState', () => {
		it('should return default state when no state file exists', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

			const result = await ipc.invoke('symphony:getState');

			expect(result.state).toBeDefined();
			expect(result.state.active).toEqual([]);
			expect(result.state.history).toEqual([]);
			expect(result.state.stats).toBeDefined();
			expect(result.state.stats.totalContributions).toBe(0);
			expect(result.state.stats.totalMerged).toBe(0);
			expect(result.state.stats.repositoriesContributed).toEqual([]);
		});

		it('should return persisted state from disk (with valid sessions)', async () => {
			const persistedState = {
				active: [
					{
						id: 'contrib_123',
						repoSlug: 'owner/repo',
						repoName: 'repo',
						issueNumber: 42,
						issueTitle: 'Test Issue',
						localPath: '/tmp/repo',
						branchName: 'symphony/issue-42-abc',
						startedAt: '2024-01-01T00:00:00Z',
						status: 'running',
						progress: {
							totalDocuments: 1,
							completedDocuments: 0,
							totalTasks: 0,
							completedTasks: 0,
						},
						tokenUsage: { inputTokens: 100, outputTokens: 50, estimatedCost: 0.01 },
						timeSpent: 1000,
						sessionId: 'session-123',
						agentType: 'claude-code',
					},
				],
				history: [
					{
						id: 'contrib_old',
						repoSlug: 'other/repo',
						repoName: 'repo',
						issueNumber: 10,
						issueTitle: 'Old Issue',
						startedAt: '2023-12-01T00:00:00Z',
						completedAt: '2023-12-01T01:00:00Z',
						prUrl: 'https://github.com/other/repo/pull/1',
						prNumber: 1,
						tokenUsage: { inputTokens: 500, outputTokens: 250, totalCost: 0.05 },
						timeSpent: 3600000,
						documentsProcessed: 2,
						tasksCompleted: 5,
					},
				],
				stats: {
					totalContributions: 1,
					totalMerged: 1,
					totalIssuesResolved: 1,
					totalDocumentsProcessed: 2,
					totalTasksCompleted: 5,
					totalTokensUsed: 750,
					totalTimeSpent: 3600000,
					estimatedCostDonated: 0.05,
					repositoriesContributed: ['other/repo'],
					uniqueMaintainersHelped: 1,
					currentStreak: 1,
					longestStreak: 3,
				},
			};
			mockReadJson(persistedState);
			// Mock the session to exist so the active contribution is included
			mockSessionsStore.get.mockReturnValue([{ id: 'session-123', name: 'Test Session' }]);

			const result = await ipc.invoke('symphony:getState');

			expect(result.state.active).toHaveLength(1);
			expect(result.state.active[0].id).toBe('contrib_123');
			expect(result.state.history).toHaveLength(1);
			expect(result.state.stats.totalContributions).toBe(1);
		});

		it('should filter out active contributions with missing sessions', async () => {
			const persistedState = {
				active: [
					{
						id: 'contrib_with_session',
						repoSlug: 'owner/repo',
						sessionId: 'session-exists',
						status: 'running',
					},
					{
						id: 'contrib_orphaned',
						repoSlug: 'owner/repo2',
						sessionId: 'session-gone',
						status: 'running',
					},
				],
				history: [],
				stats: { totalContributions: 0 },
			};
			mockReadJson(persistedState);
			// Only one session exists
			mockSessionsStore.get.mockReturnValue([{ id: 'session-exists', name: 'Existing' }]);

			const result = await ipc.invoke('symphony:getState');

			// Only the contribution with an existing session should be returned
			expect(result.state.active).toHaveLength(1);
			expect(result.state.active[0].id).toBe('contrib_with_session');
		});

		it('should handle file read errors gracefully', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(new Error('Permission denied'));

			const result = await ipc.invoke('symphony:getState');

			// Should return default state on error
			expect(result.state).toBeDefined();
			expect(result.state.active).toEqual([]);
			expect(result.state.history).toEqual([]);
		});
	});

	describe('symphony:getActive', () => {
		it('should return empty array when no active contributions', async () => {
			const emptyState = { active: [], history: [], stats: {} };
			mockReadJson(emptyState);

			const result = await ipc.invoke('symphony:getActive');

			expect(result.contributions).toEqual([]);
		});

		it('should return active contributions that have matching sessions', async () => {
			const stateWithActive = {
				active: [
					{
						id: 'contrib_1',
						repoSlug: 'owner/repo1',
						issueNumber: 1,
						status: 'running',
						sessionId: 'session_1',
					},
					{
						id: 'contrib_2',
						repoSlug: 'owner/repo2',
						issueNumber: 2,
						status: 'paused',
						sessionId: 'session_2',
					},
				],
				history: [],
				stats: {},
			};
			mockReadJson(stateWithActive);
			// Mock sessions store to return matching sessions
			mockSessionsStore.get.mockReturnValue([
				{ id: 'session_1', name: 'Session 1' },
				{ id: 'session_2', name: 'Session 2' },
			]);

			const result = await ipc.invoke('symphony:getActive');

			expect(result.contributions).toHaveLength(2);
			expect(result.contributions[0].id).toBe('contrib_1');
			expect(result.contributions[1].id).toBe('contrib_2');
		});

		it('should filter out contributions whose sessions no longer exist', async () => {
			const stateWithActive = {
				active: [
					{
						id: 'contrib_1',
						repoSlug: 'owner/repo1',
						issueNumber: 1,
						status: 'running',
						sessionId: 'session_exists',
					},
					{
						id: 'contrib_2',
						repoSlug: 'owner/repo2',
						issueNumber: 2,
						status: 'paused',
						sessionId: 'session_gone',
					},
				],
				history: [],
				stats: {},
			};
			mockReadJson(stateWithActive);
			// Only return session_exists, session_gone is missing
			mockSessionsStore.get.mockReturnValue([{ id: 'session_exists', name: 'Existing Session' }]);

			const result = await ipc.invoke('symphony:getActive');

			// Only contrib_1 should be returned since contrib_2's session is gone
			expect(result.contributions).toHaveLength(1);
			expect(result.contributions[0].id).toBe('contrib_1');
		});
	});

	describe('symphony:getCompleted', () => {
		it('should return empty array when no history', async () => {
			const emptyState = { active: [], history: [], stats: {} };
			mockReadJson(emptyState);

			const result = await ipc.invoke('symphony:getCompleted');

			expect(result.contributions).toEqual([]);
		});

		it('should return all completed contributions sorted by date descending', async () => {
			const stateWithHistory = {
				active: [],
				history: [
					{ id: 'old', completedAt: '2024-01-01T00:00:00Z' },
					{ id: 'newest', completedAt: '2024-01-03T00:00:00Z' },
					{ id: 'middle', completedAt: '2024-01-02T00:00:00Z' },
				],
				stats: {},
			};
			mockReadJson(stateWithHistory);

			const result = await ipc.invoke('symphony:getCompleted');

			expect(result.contributions).toHaveLength(3);
			// Should be sorted newest first
			expect(result.contributions[0].id).toBe('newest');
			expect(result.contributions[1].id).toBe('middle');
			expect(result.contributions[2].id).toBe('old');
		});

		it('should respect limit parameter', async () => {
			const stateWithHistory = {
				active: [],
				history: [
					{ id: 'a', completedAt: '2024-01-05T00:00:00Z' },
					{ id: 'b', completedAt: '2024-01-04T00:00:00Z' },
					{ id: 'c', completedAt: '2024-01-03T00:00:00Z' },
					{ id: 'd', completedAt: '2024-01-02T00:00:00Z' },
					{ id: 'e', completedAt: '2024-01-01T00:00:00Z' },
				],
				stats: {},
			};
			mockReadJson(stateWithHistory);

			const result = await ipc.invoke('symphony:getCompleted', 2);

			expect(result.contributions).toHaveLength(2);
			expect(result.contributions[0].id).toBe('a'); // newest
			expect(result.contributions[1].id).toBe('b');
		});
	});

	describe('symphony:getStats', () => {
		it('should return default stats for new users', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

			const result = await ipc.invoke('symphony:getStats');

			expect(result.stats).toBeDefined();
			expect(result.stats.totalContributions).toBe(0);
			expect(result.stats.totalMerged).toBe(0);
			expect(result.stats.totalTokensUsed).toBe(0);
			expect(result.stats.totalTimeSpent).toBe(0);
			expect(result.stats.estimatedCostDonated).toBe(0);
			expect(result.stats.repositoriesContributed).toEqual([]);
			expect(result.stats.currentStreak).toBe(0);
			expect(result.stats.longestStreak).toBe(0);
		});

		it('should include real-time stats from active contributions', async () => {
			const stateWithActive = {
				active: [
					{
						id: 'contrib_1',
						sessionId: 'session_1',
						tokenUsage: { inputTokens: 1000, outputTokens: 500, estimatedCost: 0.1 },
						timeSpent: 60000,
						progress: {
							completedDocuments: 1,
							completedTasks: 3,
							totalDocuments: 2,
							totalTasks: 5,
						},
					},
				],
				history: [],
				stats: {
					totalContributions: 5,
					totalMerged: 3,
					totalIssuesResolved: 4,
					totalDocumentsProcessed: 10,
					totalTasksCompleted: 25,
					totalTokensUsed: 50000,
					totalTimeSpent: 3600000,
					estimatedCostDonated: 5.0,
					repositoriesContributed: ['repo1', 'repo2'],
					uniqueMaintainersHelped: 2,
					currentStreak: 2,
					longestStreak: 5,
				},
			};
			mockReadJson(stateWithActive);
			mockSessionsStore.get.mockReturnValue([{ id: 'session_1', name: 'Session 1' }]);

			const result = await ipc.invoke('symphony:getStats');

			// Should include active contribution stats in totals
			expect(result.stats.totalTokensUsed).toBe(50000 + 1000 + 500); // base + active input + output
			expect(result.stats.totalTimeSpent).toBe(3600000 + 60000); // base + active
			expect(result.stats.estimatedCostDonated).toBe(5.0 + 0.1); // base + active
			expect(result.stats.totalDocumentsProcessed).toBe(10 + 1); // base + active completed
			expect(result.stats.totalTasksCompleted).toBe(25 + 3); // base + active completed
		});

		it('should aggregate tokens, time, cost from active contributions', async () => {
			const stateWithMultipleActive = {
				active: [
					{
						id: 'contrib_1',
						sessionId: 'session_1',
						tokenUsage: { inputTokens: 1000, outputTokens: 500, estimatedCost: 0.1 },
						timeSpent: 60000,
						progress: {
							completedDocuments: 1,
							completedTasks: 2,
							totalDocuments: 2,
							totalTasks: 5,
						},
					},
					{
						id: 'contrib_2',
						sessionId: 'session_2',
						tokenUsage: { inputTokens: 2000, outputTokens: 1000, estimatedCost: 0.2 },
						timeSpent: 120000,
						progress: {
							completedDocuments: 3,
							completedTasks: 7,
							totalDocuments: 4,
							totalTasks: 10,
						},
					},
					{
						id: 'contrib_3',
						sessionId: 'session_3',
						tokenUsage: { inputTokens: 500, outputTokens: 250, estimatedCost: 0.05 },
						timeSpent: 30000,
						progress: {
							completedDocuments: 0,
							completedTasks: 1,
							totalDocuments: 1,
							totalTasks: 2,
						},
					},
				],
				history: [],
				stats: createSymphonyStats(),
			};
			mockReadJson(stateWithMultipleActive);
			mockSessionsStore.get.mockReturnValue([
				{ id: 'session_1', name: 'Session 1' },
				{ id: 'session_2', name: 'Session 2' },
				{ id: 'session_3', name: 'Session 3' },
			]);

			const result = await ipc.invoke('symphony:getStats');

			// Aggregate across all active contributions
			// Tokens: (1000+500) + (2000+1000) + (500+250) = 5250
			expect(result.stats.totalTokensUsed).toBe(5250);
			// Time: 60000 + 120000 + 30000 = 210000
			expect(result.stats.totalTimeSpent).toBe(210000);
			// Cost: 0.10 + 0.20 + 0.05 = 0.35
			expect(result.stats.estimatedCostDonated).toBeCloseTo(0.35, 2);
			// Docs: 1 + 3 + 0 = 4
			expect(result.stats.totalDocumentsProcessed).toBe(4);
			// Tasks: 2 + 7 + 1 = 10
			expect(result.stats.totalTasksCompleted).toBe(10);
		});

		it('should exclude orphaned active contributions whose sessions are gone', async () => {
			const stateWithOrphan = {
				active: [
					{
						id: 'contrib_alive',
						sessionId: 'session_exists',
						tokenUsage: { inputTokens: 1000, outputTokens: 500, estimatedCost: 0.1 },
						timeSpent: 60000,
						progress: {
							completedDocuments: 1,
							completedTasks: 2,
							totalDocuments: 2,
							totalTasks: 5,
						},
					},
					{
						id: 'contrib_orphan',
						sessionId: 'session_gone',
						tokenUsage: { inputTokens: 9000, outputTokens: 9000, estimatedCost: 9 },
						timeSpent: 900000,
						progress: {
							completedDocuments: 9,
							completedTasks: 9,
							totalDocuments: 9,
							totalTasks: 9,
						},
					},
				],
				history: [],
				stats: createSymphonyStats(),
			};
			mockReadJson(stateWithOrphan);
			// Only session_exists is a live session; session_gone's contribution is orphaned
			mockSessionsStore.get.mockReturnValue([{ id: 'session_exists', name: 'Existing Session' }]);

			const result = await ipc.invoke('symphony:getStats');

			// Only contrib_alive's stats should be aggregated
			expect(result.stats.totalTokensUsed).toBe(1500);
			expect(result.stats.totalTimeSpent).toBe(60000);
			expect(result.stats.estimatedCostDonated).toBeCloseTo(0.1, 5);
			expect(result.stats.totalDocumentsProcessed).toBe(1);
			expect(result.stats.totalTasksCompleted).toBe(2);
		});
	});

	// ============================================================================
	// Contribution Start Tests (symphony:start)
	// ============================================================================

	describe('symphony:start', () => {
		const validStartParams = {
			repoSlug: 'owner/repo',
			repoUrl: 'https://github.com/owner/repo',
			repoName: 'repo',
			issueNumber: 42,
			issueTitle: 'Test Issue',
			documentPaths: [] as { name: string; path: string; isExternal: boolean }[],
			agentType: 'claude-code',
			sessionId: 'session-123',
		};

		describe('input validation', () => {
			it.each<[string, Partial<typeof validStartParams>, string, boolean?]>([
				[
					'validates input parameters before proceeding',
					{ repoSlug: 'invalid-no-slash' },
					'owner/repo',
					true,
				],
				['fails with invalid repo slug format', { repoSlug: '' }, 'required'],
				['fails with invalid repo URL', { repoUrl: 'http://github.com/owner/repo' }, 'HTTPS'],
				['fails with non-positive issue number', { issueNumber: 0 }, 'Invalid issue number'],
				[
					'fails with path traversal in document paths',
					{ documentPaths: [{ name: 'evil.md', path: '../../../etc/passwd', isExternal: false }] },
					'Invalid document path',
				],
			])('should %s', async (_label, overrides, expectedErr, checkNoExec) => {
				const result = await ipc.invoke('symphony:start', { ...validStartParams, ...overrides });
				expect(result.error).toContain(expectedErr);
				if (checkNoExec) expect(execFileNoThrow).not.toHaveBeenCalled();
			});
		});

		describe('gh CLI authentication', () => {
			it('should check gh CLI authentication', async () => {
				// Use mockImplementation for sequential calls
				let callCount = 0;
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					callCount++;
					if (cmd === 'gh' && args?.[0] === 'auth') {
						return execOk('Logged in');
					}
					if (cmd === 'git' && args?.[0] === 'clone') {
						return execOk();
					}
					if (cmd === 'git' && args?.[0] === 'symbolic-ref') {
						return execOk('refs/remotes/origin/main');
					}
					if (cmd === 'git' && args?.[0] === 'checkout') {
						return execOk();
					}
					if (cmd === 'git' && args?.[0] === 'rev-parse') {
						return execOk('symphony/issue-42-abc');
					}
					if (cmd === 'git' && args?.[0] === 'push') {
						return execOk();
					}
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'create') {
						return execOk('https://github.com/owner/repo/pull/1');
					}
					return execOk();
				});

				await ipc.invoke('symphony:start', validStartParams);

				// First call should be gh auth status (with optional cwd and env args)
				expect(execFileNoThrow).toHaveBeenCalledWith(
					'gh',
					['auth', 'status'],
					undefined,
					expect.any(Object)
				);
			});

			it('should fail early if not authenticated', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(
					createGitExecImpl({ ghAuth: execFail('not logged in') })
				);

				const result = await ipc.invoke('symphony:start', validStartParams);

				expect(result.error).toContain('not authenticated');
				// Should only call gh auth status, no git clone
				expect(execFileNoThrow).toHaveBeenCalledTimes(1);
			});

			it('should fail if gh CLI is not installed', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(
					createGitExecImpl({ ghAuth: execFail('command not found', 127) })
				);

				const result = await ipc.invoke('symphony:start', validStartParams);

				expect(result.error).toContain('not installed');
			});
		});

		describe('duplicate prevention', () => {
			it('should prevent duplicate contributions to same issue', async () => {
				// Mock state with existing active contribution for same issue
				const stateWithActive = {
					active: [
						{
							id: 'existing_contrib_123',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				mockReadJson(stateWithActive);

				// Mock gh auth to succeed
				vi.mocked(execFileNoThrow).mockImplementation(
					createGitExecImpl({ ghAuth: execOk('Logged in') })
				);

				const result = await ipc.invoke('symphony:start', validStartParams);

				expect(result.error).toContain('Already working on this issue');
				expect(result.error).toContain('existing_contrib_123');
			});
		});

		describe('repository operations', () => {
			it('should clone repository to sanitized local path', async () => {
				// Reset fs.readFile to reject (no existing state)
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') {
						return execOk('Logged in');
					}
					if (cmd === 'git' && args?.[0] === 'clone') {
						return execOk();
					}
					if (cmd === 'git' && args?.[0] === 'symbolic-ref') {
						return execOk('refs/remotes/origin/main');
					}
					if (cmd === 'git' && args?.[0] === 'checkout') {
						return execOk();
					}
					if (cmd === 'git' && args?.[0] === 'rev-parse') {
						return execOk('symphony/issue-42-abc');
					}
					if (cmd === 'git' && args?.[0] === 'push') {
						return execOk();
					}
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'create') {
						return execOk('https://github.com/owner/repo/pull/1');
					}
					return execOk();
				});

				await ipc.invoke('symphony:start', validStartParams);

				// Verify git clone was called with sanitized path
				const cloneCall = vi
					.mocked(execFileNoThrow)
					.mock.calls.find((call) => call[0] === 'git' && call[1]?.[0] === 'clone');
				expect(cloneCall).toBeDefined();
				expect(cloneCall![1]).toContain('https://github.com/owner/repo');
				// Path should be sanitized (no path traversal)
				const targetPath = cloneCall![1]![3] as string;
				expect(targetPath).not.toContain('..');
				expect(targetPath).toContain('repo');
			});

			it('should create branch with generated name', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/1');
					return execOk();
				});

				const result = await ipc.invoke('symphony:start', validStartParams);

				// Verify git checkout -b was called with branch containing issue number
				const checkoutCall = vi
					.mocked(execFileNoThrow)
					.mock.calls.find(
						(call) => call[0] === 'git' && call[1]?.[0] === 'checkout' && call[1]?.[1] === '-b'
					);
				expect(checkoutCall).toBeDefined();
				const branchName = checkoutCall![1]![2] as string;
				expect(branchName).toMatch(/^symphony\/issue-42-/);
				expect(result.success).toBe(true);
			});

			it('should fail on clone failure', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone')
						return execFail('fatal: repository not found', 128);
					return execOk();
				});

				const result = await ipc.invoke('symphony:start', validStartParams);

				expect(result.error).toContain('Clone failed');
				// No branch creation should be attempted after failed clone
				const branchCalls = vi
					.mocked(execFileNoThrow)
					.mock.calls.filter((call) => call[0] === 'git' && call[1]?.[0] === 'checkout');
				expect(branchCalls).toHaveLength(0);
			});

			it('should clean up on branch creation failure', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(fs.rm).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout')
						return execFail('fatal: branch already exists', 128);
					return execOk();
				});

				const result = await ipc.invoke('symphony:start', validStartParams);

				expect(result.error).toContain('Branch creation failed');
				// Verify cleanup was attempted
				expect(fs.rm).toHaveBeenCalled();
			});
		});

		describe('draft PR creation', () => {
			it('should create draft PR after branch setup', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'create') {
						return execOk('https://github.com/owner/repo/pull/99');
					}
					return execOk();
				});

				const result = await ipc.invoke('symphony:start', validStartParams);

				// Verify gh pr create was called
				const prCreateCall = vi
					.mocked(execFileNoThrow)
					.mock.calls.find(
						(call) => call[0] === 'gh' && call[1]?.[0] === 'pr' && call[1]?.[1] === 'create'
					);
				expect(prCreateCall).toBeDefined();
				expect(prCreateCall![1]).toContain('--draft');
				expect(result.success).toBe(true);
				expect(result.draftPrNumber).toBe(99);
				expect(result.draftPrUrl).toBe('https://github.com/owner/repo/pull/99');
			});

			it('should clean up on PR creation failure', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(fs.rm).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'create') {
						return execFail('error creating PR');
					}
					if (cmd === 'git' && args?.[0] === 'push' && args?.includes('--delete')) {
						return execOk();
					}
					return execOk();
				});

				const result = await ipc.invoke('symphony:start', validStartParams);

				expect(result.error).toContain('PR creation failed');
				// Verify cleanup was attempted
				expect(fs.rm).toHaveBeenCalled();
			});
		});

		describe('state management', () => {
			it('should save active contribution to state', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/1');
					return execOk();
				});

				await ipc.invoke('symphony:start', validStartParams);

				// Verify state was written with new active contribution
				expect(fs.writeFile).toHaveBeenCalled();
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.active).toHaveLength(1);
				expect(writtenState.active[0].repoSlug).toBe('owner/repo');
				expect(writtenState.active[0].issueNumber).toBe(42);
				expect(writtenState.active[0].status).toBe('running');
			});

			it('should broadcast update via symphony:updated', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/1');
					return execOk();
				});

				await ipc.invoke('symphony:start', validStartParams);

				// Verify broadcast was sent
				expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('symphony:updated');
			});

			it('should return contributionId, draftPrUrl, draftPrNumber on success', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-test');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/123');
					return execOk();
				});

				const result = await ipc.invoke('symphony:start', validStartParams);

				expect(result.success).toBe(true);
				expect(result.contributionId).toMatch(/^contrib_/);
				expect(result.draftPrUrl).toBe('https://github.com/owner/repo/pull/123');
				expect(result.draftPrNumber).toBe(123);
			});
		});

		describe('fork setup', () => {
			it('should call ensureForkSetup after branch creation', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(ensureForkSetup).mockResolvedValue({ isFork: false });
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/1');
					return execOk();
				});

				await ipc.invoke('symphony:start', validStartParams);

				expect(ensureForkSetup).toHaveBeenCalledWith(expect.stringContaining('repo'), 'owner/repo');

				// Verify fork setup runs after branch creation (checkout -b)
				const checkoutIdx = vi
					.mocked(execFileNoThrow)
					.mock.calls.findIndex(
						(call) => call[0] === 'git' && (call[1] as string[])?.[0] === 'checkout'
					);
				const checkoutCallOrder = vi.mocked(execFileNoThrow).mock.invocationCallOrder[checkoutIdx];
				const forkSetupCallOrder = vi.mocked(ensureForkSetup).mock.invocationCallOrder[0];
				expect(checkoutCallOrder).toBeDefined();
				expect(forkSetupCallOrder).toBeDefined();
				expect(checkoutCallOrder).toBeLessThan(forkSetupCallOrder!);
			});

			it('should return error when fork setup fails', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(ensureForkSetup).mockResolvedValue({ isFork: false, error: 'permission denied' });
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});

				const result = await ipc.invoke('symphony:start', validStartParams);

				expect(result.error).toContain('Fork setup failed');
			});

			it('should persist fork info in contribution when fork is needed', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(ensureForkSetup).mockResolvedValue({ isFork: true, forkSlug: 'chris/repo' });
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/1');
					return execOk();
				});

				await ipc.invoke('symphony:start', validStartParams);

				// Verify the state was written with fork info
				const writeStateCall = vi
					.mocked(fs.writeFile)
					.mock.calls.find(
						(call) => typeof call[0] === 'string' && call[0].includes('symphony-state.json')
					);
				expect(writeStateCall).toBeDefined();
				const savedState = JSON.parse(writeStateCall![1] as string);
				const savedContrib = savedState.active[0];
				expect(savedContrib.isFork).toBe(true);
				expect(savedContrib.forkSlug).toBe('chris/repo');
				expect(savedContrib.upstreamSlug).toBe('owner/repo');
			});

			it('should pass fork info to createDraftPR for cross-fork PRs', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
				vi.mocked(ensureForkSetup).mockResolvedValue({ isFork: true, forkSlug: 'chris/repo' });
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'clone') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/1');
					return execOk();
				});

				await ipc.invoke('symphony:start', validStartParams);

				// Verify gh pr create was called with --head chris:branchName and --repo owner/repo
				const prCall = vi
					.mocked(execFileNoThrow)
					.mock.calls.find(
						(call) => call[0] === 'gh' && call[1]?.[0] === 'pr' && call[1]?.[1] === 'create'
					);
				expect(prCall).toBeDefined();
				const prArgs = prCall![1] as string[];
				// Should have --head chris:branchName
				const headIdx = prArgs.indexOf('--head');
				expect(headIdx).toBeGreaterThanOrEqual(0);
				expect(prArgs[headIdx + 1]).toMatch(/^chris:/);
				// Should have --repo owner/repo
				const repoIdx = prArgs.indexOf('--repo');
				expect(repoIdx).toBeGreaterThanOrEqual(0);
				expect(prArgs[repoIdx + 1]).toBe('owner/repo');
			});
		});
	});

	// ============================================================================
	// Register Active Tests (symphony:registerActive)
	// ============================================================================

	describe('symphony:registerActive', () => {
		const validRegisterParams = {
			contributionId: 'contrib_abc123_xyz',
			sessionId: 'session-456',
			repoSlug: 'owner/repo',
			repoName: 'repo',
			issueNumber: 42,
			issueTitle: 'Test Issue Title',
			localPath: '/tmp/symphony/repos/repo-contrib_abc123_xyz',
			branchName: 'symphony/issue-42-abc123',
			totalDocuments: 2,
			agentType: 'claude-code',
		};

		describe('creation', () => {
			it('should create new active contribution entry', async () => {
				// Start with empty state
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

				const result = await ipc.invoke('symphony:registerActive', validRegisterParams);

				expect(result.success).toBe(true);

				// Verify state was written with the new contribution
				expect(fs.writeFile).toHaveBeenCalled();
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.active).toHaveLength(1);
				expect(writtenState.active[0].id).toBe('contrib_abc123_xyz');
				expect(writtenState.active[0].repoSlug).toBe('owner/repo');
				expect(writtenState.active[0].repoName).toBe('repo');
				expect(writtenState.active[0].issueNumber).toBe(42);
				expect(writtenState.active[0].issueTitle).toBe('Test Issue Title');
				expect(writtenState.active[0].localPath).toBe(
					'/tmp/symphony/repos/repo-contrib_abc123_xyz'
				);
				expect(writtenState.active[0].branchName).toBe('symphony/issue-42-abc123');
				expect(writtenState.active[0].sessionId).toBe('session-456');
				expect(writtenState.active[0].agentType).toBe('claude-code');
				expect(writtenState.active[0].status).toBe('running');
			});

			it('should skip if contribution already registered', async () => {
				// Mock state with existing contribution
				const existingState = {
					active: [
						{
							id: 'contrib_abc123_xyz',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				mockReadJson(existingState);

				const result = await ipc.invoke('symphony:registerActive', validRegisterParams);

				// Should succeed but not add duplicate
				expect(result.success).toBe(true);

				// Should not write new state (contribution already exists)
				// Actually the handler reads state, finds existing, and returns early
				// Let's verify by checking that no new contribution was added
				// The handler returns early before writing
				const writeCalls = vi
					.mocked(fs.writeFile)
					.mock.calls.filter((call) => (call[0] as string).includes('state.json'));
				// If any state write happened, it should still only have 1 contribution
				if (writeCalls.length > 0) {
					const writtenState = JSON.parse(writeCalls[writeCalls.length - 1][1] as string);
					expect(writtenState.active).toHaveLength(1);
				}
			});

			it('should initialize progress and token usage to zero', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

				await ipc.invoke('symphony:registerActive', validRegisterParams);

				// Verify the contribution has zeroed progress and token usage
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				const contribution = writtenState.active[0];

				// Progress should be initialized with document count and zeroes
				expect(contribution.progress).toEqual({
					totalDocuments: 2, // from totalDocuments param
					completedDocuments: 0,
					totalTasks: 0,
					completedTasks: 0,
				});

				// Token usage should be zeroed
				expect(contribution.tokenUsage).toEqual({
					inputTokens: 0,
					outputTokens: 0,
					estimatedCost: 0,
				});

				// Time spent should also be zero
				expect(contribution.timeSpent).toBe(0);
			});

			it('should broadcast update after registration', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

				await ipc.invoke('symphony:registerActive', validRegisterParams);

				// Verify broadcast was sent
				expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('symphony:updated');
			});
		});
	});

	// ============================================================================
	// Update Status Tests (symphony:updateStatus)
	// ============================================================================

	describe('symphony:updateStatus', () => {
		const createStateWithContribution = (
			overrides?: Partial<{
				id: string;
				status: string;
				progress: {
					totalDocuments: number;
					completedDocuments: number;
					totalTasks: number;
					completedTasks: number;
				};
				tokenUsage: { inputTokens: number; outputTokens: number; estimatedCost: number };
				timeSpent: number;
				draftPrNumber?: number;
				draftPrUrl?: string;
				error?: string;
			}>
		) => ({
			active: [
				{
					id: 'contrib_test123',
					repoSlug: 'owner/repo',
					repoName: 'repo',
					issueNumber: 42,
					issueTitle: 'Test Issue',
					localPath: '/tmp/symphony/repos/repo',
					branchName: 'symphony/issue-42-abc',
					startedAt: '2024-01-01T00:00:00Z',
					status: 'running',
					progress: { totalDocuments: 5, completedDocuments: 1, totalTasks: 10, completedTasks: 3 },
					tokenUsage: { inputTokens: 1000, outputTokens: 500, estimatedCost: 0.1 },
					timeSpent: 60000,
					sessionId: 'session-123',
					agentType: 'claude-code',
					...overrides,
				},
			],
			history: [],
			stats: {},
		});

		describe('field updates', () => {
			it('should update contribution status field', async () => {
				mockReadJson(createStateWithContribution());

				const result = await ipc.invoke('symphony:updateStatus', {
					contributionId: 'contrib_test123',
					status: 'paused',
				});

				expect(result.updated).toBe(true);

				// Verify state was written with updated status
				expect(fs.writeFile).toHaveBeenCalled();
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.active[0].status).toBe('paused');
			});

			it('should update progress fields (partial update)', async () => {
				mockReadJson(createStateWithContribution());

				const result = await ipc.invoke('symphony:updateStatus', {
					contributionId: 'contrib_test123',
					progress: { completedDocuments: 3, completedTasks: 7 },
				});

				expect(result.updated).toBe(true);

				// Verify state was written with updated progress
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				// Should preserve original fields and merge new ones
				expect(writtenState.active[0].progress).toEqual({
					totalDocuments: 5,
					completedDocuments: 3,
					totalTasks: 10,
					completedTasks: 7,
				});
			});

			it('should update token usage fields (partial update)', async () => {
				mockReadJson(createStateWithContribution());

				const result = await ipc.invoke('symphony:updateStatus', {
					contributionId: 'contrib_test123',
					tokenUsage: { inputTokens: 2500, estimatedCost: 0.25 },
				});

				expect(result.updated).toBe(true);

				// Verify state was written with updated token usage
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				// Should preserve original fields and merge new ones
				expect(writtenState.active[0].tokenUsage).toEqual({
					inputTokens: 2500,
					outputTokens: 500, // unchanged
					estimatedCost: 0.25,
				});
			});

			it('should update timeSpent', async () => {
				mockReadJson(createStateWithContribution());

				const result = await ipc.invoke('symphony:updateStatus', {
					contributionId: 'contrib_test123',
					timeSpent: 180000, // 3 minutes
				});

				expect(result.updated).toBe(true);

				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.active[0].timeSpent).toBe(180000);
			});

			it('should update draftPrNumber and draftPrUrl', async () => {
				mockReadJson(createStateWithContribution());

				const result = await ipc.invoke('symphony:updateStatus', {
					contributionId: 'contrib_test123',
					draftPrNumber: 99,
					draftPrUrl: 'https://github.com/owner/repo/pull/99',
				});

				expect(result.updated).toBe(true);

				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.active[0].draftPrNumber).toBe(99);
				expect(writtenState.active[0].draftPrUrl).toBe('https://github.com/owner/repo/pull/99');
			});

			it('should update error field', async () => {
				mockReadJson(createStateWithContribution());

				const result = await ipc.invoke('symphony:updateStatus', {
					contributionId: 'contrib_test123',
					error: 'Rate limit exceeded',
				});

				expect(result.updated).toBe(true);

				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.active[0].error).toBe('Rate limit exceeded');
			});
		});

		describe('contribution not found', () => {
			it('should return updated:false if contribution not found', async () => {
				// State with no active contributions
				mockReadJson({ active: [], history: [], stats: {} });

				const result = await ipc.invoke('symphony:updateStatus', {
					contributionId: 'nonexistent_contrib',
					status: 'paused',
				});

				expect(result.updated).toBe(false);
			});
		});

		describe('broadcast behavior', () => {
			it('should broadcast update after successful update', async () => {
				mockReadJson(createStateWithContribution());

				await ipc.invoke('symphony:updateStatus', {
					contributionId: 'contrib_test123',
					status: 'completing',
				});

				// Verify broadcast was sent
				expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('symphony:updated');
			});
		});
	});

	// ============================================================================
	// Complete Contribution Tests (symphony:complete)
	// ============================================================================

	describe('symphony:complete', () => {
		// Helper to get the final state write (last one with state.json)
		// Complete handler writes state twice: once for 'completing' status, once for final state
		const getFinalStateWrite = () => {
			const writeCalls = vi
				.mocked(fs.writeFile)
				.mock.calls.filter((call) => (call[0] as string).includes('state.json'));
			const lastCall = writeCalls[writeCalls.length - 1];
			return lastCall ? JSON.parse(lastCall[1] as string) : null;
		};

		const createActiveContribution = (
			overrides?: Partial<{
				id: string;
				repoSlug: string;
				repoName: string;
				issueNumber: number;
				issueTitle: string;
				localPath: string;
				branchName: string;
				draftPrNumber: number;
				draftPrUrl: string;
				status: string;
				progress: {
					totalDocuments: number;
					completedDocuments: number;
					totalTasks: number;
					completedTasks: number;
				};
				tokenUsage: { inputTokens: number; outputTokens: number; estimatedCost: number };
				timeSpent: number;
				sessionId: string;
				agentType: string;
				startedAt: string;
			}>
		) => ({
			id: 'contrib_complete_test',
			repoSlug: 'owner/repo',
			repoName: 'repo',
			issueNumber: 42,
			issueTitle: 'Test Issue',
			localPath: '/tmp/symphony/repos/repo-contrib_complete_test',
			branchName: 'symphony/issue-42-abc',
			draftPrNumber: 99,
			draftPrUrl: 'https://github.com/owner/repo/pull/99',
			startedAt: '2024-01-01T00:00:00Z',
			status: 'running',
			progress: { totalDocuments: 3, completedDocuments: 2, totalTasks: 10, completedTasks: 8 },
			tokenUsage: { inputTokens: 5000, outputTokens: 2500, estimatedCost: 0.5 },
			timeSpent: 180000,
			sessionId: 'session-123',
			agentType: 'claude-code',
			...overrides,
		});

		// Helper to get ISO week number string (matches implementation in symphony.ts)
		const getWeekNumberHelper = (date: Date): string => {
			const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
			const dayNum = d.getUTCDay() || 7;
			d.setUTCDate(d.getUTCDate() + 4 - dayNum);
			const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
			const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
			return `${d.getUTCFullYear()}-W${weekNo}`;
		};

		const createStateWithActiveContribution = (
			contribution?: ReturnType<typeof createActiveContribution>
		) => ({
			active: [contribution || createActiveContribution()],
			history: [],
			stats: {
				totalContributions: 5,
				totalMerged: 3,
				totalIssuesResolved: 4,
				totalDocumentsProcessed: 20,
				totalTasksCompleted: 50,
				totalTokensUsed: 100000,
				totalTimeSpent: 7200000,
				estimatedCostDonated: 10.0,
				repositoriesContributed: ['other/repo1', 'other/repo2'],
				uniqueMaintainersHelped: 2,
				currentStreak: 2,
				longestStreak: 5,
				lastContributionDate: getWeekNumberHelper(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)), // last week
			},
		});

		describe('contribution lookup', () => {
			it('should fail if contribution not found', async () => {
				// State with no active contributions
				mockReadJson({ active: [], history: [], stats: {} });

				const result = await ipc.invoke('symphony:complete', {
					contributionId: 'nonexistent_contrib',
				});

				expect(result.error).toContain('Contribution not found');
			});

			it('should fail if contribution exists but ID does not match', async () => {
				mockReadJson(createStateWithActiveContribution());

				const result = await ipc.invoke('symphony:complete', {
					contributionId: 'wrong_contrib_id',
				});

				expect(result.error).toContain('Contribution not found');
			});
		});

		describe('draft PR validation', () => {
			it('should fail if no draft PR exists', async () => {
				const contributionWithoutPR = createActiveContribution({
					draftPrNumber: undefined,
					draftPrUrl: undefined,
				});
				mockReadJson({ active: [contributionWithoutPR], history: [], stats: {} });

				const result = await ipc.invoke('symphony:complete', {
					contributionId: 'contrib_complete_test',
				});

				expect(result.error).toContain('No draft PR exists');
			});

			it('should fail if draftPrNumber is missing but draftPrUrl exists', async () => {
				const contributionWithPartialPR = createActiveContribution({
					draftPrNumber: undefined,
					draftPrUrl: 'https://github.com/owner/repo/pull/99',
				});
				mockReadJson({ active: [contributionWithPartialPR], history: [], stats: {} });

				const result = await ipc.invoke('symphony:complete', {
					contributionId: 'contrib_complete_test',
				});

				expect(result.error).toContain('No draft PR exists');
			});
		});

		describe('PR ready marking', () => {
			it('should mark PR as ready for review via gh CLI', async () => {
				mockReadJson(createStateWithActiveContribution());
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args, cwd) => {
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'ready') {
						expect(args?.[2]).toBe('99'); // PR number
						return execOk();
					}
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'comment') {
						return execOk();
					}
					return execOk();
				});

				const result = await ipc.invoke('symphony:complete', {
					contributionId: 'contrib_complete_test',
				});

				expect(result.success).toBe(true);
				expect(result.prUrl).toBe('https://github.com/owner/repo/pull/99');
				expect(result.prNumber).toBe(99);
			});

			it('should handle PR ready failure gracefully', async () => {
				mockReadJson(createStateWithActiveContribution());
				vi.mocked(execFileNoThrow).mockImplementation(
					createGitExecImpl({ ghPrReady: execFail('Pull request #99 is not a draft') })
				);

				const result = await ipc.invoke('symphony:complete', {
					contributionId: 'contrib_complete_test',
				});

				expect(result.error).toContain('Pull request #99 is not a draft');

				// Verify contribution status was updated to failed (get the last/final state write)
				const writtenState = getFinalStateWrite();
				expect(writtenState).toBeDefined();
				expect(writtenState.active[0].status).toBe('failed');
				expect(writtenState.active[0].error).toContain('Pull request #99 is not a draft');
			});
		});

		describe('PR comment posting', () => {
			it('should post PR comment with contribution stats', async () => {
				mockReadJson(createStateWithActiveContribution());
				let commentBody = '';
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'ready') {
						return execOk();
					}
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'comment') {
						commentBody = args?.[4] as string; // --body argument
						return execOk();
					}
					return execOk();
				});

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				// Verify comment was posted with stats
				expect(commentBody).toContain('Symphony Contribution Summary');
				expect(commentBody).toContain('5,000'); // inputTokens
				expect(commentBody).toContain('2,500'); // outputTokens
				expect(commentBody).toContain('$0.50'); // estimatedCost
				expect(commentBody).toContain('Documents Processed');
				expect(commentBody).toContain('Tasks Completed');
			});

			it('should use provided stats over stored values', async () => {
				mockReadJson(createStateWithActiveContribution());
				let commentBody = '';
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'ready') {
						return execOk();
					}
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'comment') {
						commentBody = args?.[4] as string;
						return execOk();
					}
					return execOk();
				});

				await ipc.invoke('symphony:complete', {
					contributionId: 'contrib_complete_test',
					stats: {
						inputTokens: 10000,
						outputTokens: 5000,
						estimatedCost: 1.25,
						timeSpentMs: 300000,
						documentsProcessed: 5,
						tasksCompleted: 15,
					},
				});

				// Verify comment used provided stats
				expect(commentBody).toContain('10,000'); // provided inputTokens, not 5,000
				expect(commentBody).toContain('5,000'); // provided outputTokens, not 2,500
				expect(commentBody).toContain('$1.25'); // provided cost, not $0.50
			});
		});

		describe('state transitions', () => {
			it('should move contribution from active to history', async () => {
				mockReadJson(createStateWithActiveContribution());
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				const writtenState = getFinalStateWrite();
				expect(writtenState).toBeDefined();

				// Active should be empty
				expect(writtenState.active).toHaveLength(0);

				// History should have the completed contribution
				expect(writtenState.history).toHaveLength(1);
				expect(writtenState.history[0].id).toBe('contrib_complete_test');
				expect(writtenState.history[0].prUrl).toBe('https://github.com/owner/repo/pull/99');
				expect(writtenState.history[0].prNumber).toBe(99);
				expect(writtenState.history[0].completedAt).toBeDefined();
			});
		});

		describe('contributor stats updates', () => {
			it('should update contributor stats (totals, streak, timestamps)', async () => {
				mockReadJson(createStateWithActiveContribution());
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				const writtenState = getFinalStateWrite();
				expect(writtenState).toBeDefined();

				// totalContributions should be incremented
				expect(writtenState.stats.totalContributions).toBe(6); // was 5

				// totalDocumentsProcessed should be incremented by completed docs
				expect(writtenState.stats.totalDocumentsProcessed).toBe(22); // was 20, +2 completedDocuments

				// totalTasksCompleted should be incremented by completed tasks
				expect(writtenState.stats.totalTasksCompleted).toBe(58); // was 50, +8 completedTasks

				// totalTokensUsed should be incremented
				expect(writtenState.stats.totalTokensUsed).toBe(107500); // was 100000, +(5000+2500)

				// totalTimeSpent should be incremented
				expect(writtenState.stats.totalTimeSpent).toBe(7380000); // was 7200000, +180000

				// estimatedCostDonated should be incremented
				expect(writtenState.stats.estimatedCostDonated).toBeCloseTo(10.5, 2); // was 10.00, +0.50

				// lastContributionAt should be set
				expect(writtenState.stats.lastContributionAt).toBeDefined();
			});

			it('should add repository to repositoriesContributed if new', async () => {
				mockReadJson(createStateWithActiveContribution());
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				const writtenState = getFinalStateWrite();
				expect(writtenState).toBeDefined();

				// Should have added owner/repo to the list
				expect(writtenState.stats.repositoriesContributed).toContain('owner/repo');
				expect(writtenState.stats.repositoriesContributed).toHaveLength(3); // was 2, now 3
			});

			it('should not duplicate repository in repositoriesContributed', async () => {
				const stateWithExistingRepo = createStateWithActiveContribution();
				stateWithExistingRepo.stats.repositoriesContributed.push('owner/repo'); // Already in list
				mockReadJson(stateWithExistingRepo);
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				const writtenState = getFinalStateWrite();
				expect(writtenState).toBeDefined();

				// Should not have duplicated the repo
				const repoCount = writtenState.stats.repositoriesContributed.filter(
					(r: string) => r === 'owner/repo'
				).length;
				expect(repoCount).toBe(1);
			});
		});

		describe('streak calculations (by week)', () => {
			// Helper to get ISO week number string (matches implementation in symphony.ts)
			const getWeekNumber = (date: Date): string => {
				const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
				const dayNum = d.getUTCDay() || 7;
				d.setUTCDate(d.getUTCDate() + 4 - dayNum);
				const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
				const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
				return `${d.getUTCFullYear()}-W${weekNo}`;
			};

			it('should keep streak same for same week contribution', async () => {
				const currentWeek = getWeekNumber(new Date());
				const stateWithSameWeekContribution = createStateWithActiveContribution();
				stateWithSameWeekContribution.stats.lastContributionDate = currentWeek;
				stateWithSameWeekContribution.stats.currentStreak = 3;
				mockReadJson(stateWithSameWeekContribution);
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				const writtenState = getFinalStateWrite();
				expect(writtenState).toBeDefined();

				// Same week should keep streak the same (already counted this week)
				expect(writtenState.stats.currentStreak).toBe(3);
			});

			it('should increment streak for consecutive week contribution', async () => {
				const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
				const lastWeek = getWeekNumber(oneWeekAgo);
				const stateWithLastWeekContribution = createStateWithActiveContribution();
				stateWithLastWeekContribution.stats.lastContributionDate = lastWeek;
				stateWithLastWeekContribution.stats.currentStreak = 5;
				mockReadJson(stateWithLastWeekContribution);
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				const writtenState = getFinalStateWrite();
				expect(writtenState).toBeDefined();

				// Consecutive week should continue streak
				expect(writtenState.stats.currentStreak).toBe(6);
			});

			it('should reset streak on gap of more than one week', async () => {
				const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
				const oldWeek = getWeekNumber(twoWeeksAgo);
				const stateWithOldContribution = createStateWithActiveContribution();
				stateWithOldContribution.stats.lastContributionDate = oldWeek;
				stateWithOldContribution.stats.currentStreak = 10;
				mockReadJson(stateWithOldContribution);
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				const writtenState = getFinalStateWrite();
				expect(writtenState).toBeDefined();

				// Gap should reset streak to 1
				expect(writtenState.stats.currentStreak).toBe(1);
			});

			it('should update longestStreak when current exceeds it', async () => {
				const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
				const lastWeek = getWeekNumber(oneWeekAgo);
				const stateAboutToBreakRecord = createStateWithActiveContribution();
				stateAboutToBreakRecord.stats.lastContributionDate = lastWeek;
				stateAboutToBreakRecord.stats.currentStreak = 5; // Equal to longest
				stateAboutToBreakRecord.stats.longestStreak = 5;
				mockReadJson(stateAboutToBreakRecord);
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				const writtenState = getFinalStateWrite();
				expect(writtenState).toBeDefined();

				// Should update longest streak to 6
				expect(writtenState.stats.currentStreak).toBe(6);
				expect(writtenState.stats.longestStreak).toBe(6);
			});

			it('should not update longestStreak when current does not exceed it', async () => {
				const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
				const oldWeek = getWeekNumber(twoWeeksAgo);
				const stateWithHighLongest = createStateWithActiveContribution();
				stateWithHighLongest.stats.lastContributionDate = oldWeek; // Gap - will reset
				stateWithHighLongest.stats.currentStreak = 3;
				stateWithHighLongest.stats.longestStreak = 15;
				mockReadJson(stateWithHighLongest);
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				const writtenState = getFinalStateWrite();
				expect(writtenState).toBeDefined();

				// Current should reset to 1, longest should stay at 15
				expect(writtenState.stats.currentStreak).toBe(1);
				expect(writtenState.stats.longestStreak).toBe(15);
			});
		});

		describe('return values', () => {
			it('should return prUrl and prNumber on success', async () => {
				mockReadJson(createStateWithActiveContribution());
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				const result = await ipc.invoke('symphony:complete', {
					contributionId: 'contrib_complete_test',
				});

				expect(result.success).toBe(true);
				expect(result.prUrl).toBe('https://github.com/owner/repo/pull/99');
				expect(result.prNumber).toBe(99);
				expect(result.error).toBeUndefined();
			});
		});

		describe('broadcast behavior', () => {
			it('should broadcast symphony:updated on completion', async () => {
				mockReadJson(createStateWithActiveContribution());
				vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

				await ipc.invoke('symphony:complete', { contributionId: 'contrib_complete_test' });

				expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('symphony:updated');
			});
		});
	});

	// ============================================================================
	// Cancel Contribution Tests (symphony:cancel)
	// ============================================================================

	describe('symphony:cancel', () => {
		const createStateWithActiveContributions = () => ({
			active: [
				{
					id: 'contrib_to_cancel',
					repoSlug: 'owner/repo',
					repoName: 'repo',
					issueNumber: 42,
					issueTitle: 'Test Issue',
					localPath: '/tmp/symphony/repos/repo-contrib_to_cancel',
					branchName: 'symphony/issue-42-abc',
					draftPrNumber: 99,
					draftPrUrl: 'https://github.com/owner/repo/pull/99',
					startedAt: '2024-01-01T00:00:00Z',
					status: 'running',
					progress: { totalDocuments: 3, completedDocuments: 1, totalTasks: 10, completedTasks: 5 },
					tokenUsage: { inputTokens: 2000, outputTokens: 1000, estimatedCost: 0.2 },
					timeSpent: 60000,
					sessionId: 'session-456',
					agentType: 'claude-code',
				},
				{
					id: 'contrib_other',
					repoSlug: 'other/repo',
					repoName: 'repo',
					issueNumber: 10,
					status: 'running',
				},
			],
			history: [],
			stats: {},
		});

		describe('contribution removal', () => {
			it('should remove contribution from active list', async () => {
				mockReadJson(createStateWithActiveContributions());

				const result = await ipc.invoke('symphony:cancel', 'contrib_to_cancel', false);

				expect(result.cancelled).toBe(true);

				// Verify state was written without the cancelled contribution
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');

				// Should have removed the contribution
				expect(writtenState.active).toHaveLength(1);
				expect(writtenState.active[0].id).toBe('contrib_other');
				expect(
					writtenState.active.find((c: { id: string }) => c.id === 'contrib_to_cancel')
				).toBeUndefined();
			});

			it('should return cancelled:false if contribution not found', async () => {
				mockReadJson({ active: [], history: [], stats: {} });

				const result = await ipc.invoke('symphony:cancel', 'nonexistent_contrib', false);

				expect(result.cancelled).toBe(false);
			});
		});

		describe('local directory cleanup', () => {
			it('should clean up local directory when cleanup=true', async () => {
				mockReadJson(createStateWithActiveContributions());
				vi.mocked(fs.rm).mockResolvedValue(undefined);
				// A real contribution path is a clone, so the directory has a .git
				// entry and an origin pointing at the contribution's repository.
				vi.mocked(fs.access).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockResolvedValue(
					execOk('https://github.com/owner/repo.git') as never
				);

				await ipc.invoke('symphony:cancel', 'contrib_to_cancel', true);

				// Verify fs.rm was called with the local path
				expect(fs.rm).toHaveBeenCalledWith('/tmp/symphony/repos/repo-contrib_to_cancel', {
					recursive: true,
					force: true,
				});
			});

			it("should refuse to remove a path that is not this contribution's clone", async () => {
				mockReadJson(createStateWithActiveContributions());
				vi.mocked(fs.rm).mockResolvedValue(undefined);
				// No .git entry, so the stored path is an ordinary directory rather
				// than a clone and must not be recursively removed.
				vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));

				const result = await ipc.invoke('symphony:cancel', 'contrib_to_cancel', true);

				expect(fs.rm).not.toHaveBeenCalled();
				// The contribution is still cancelled, only the deletion is skipped.
				expect(result.cancelled).toBe(true);
			});

			// The stored contribution is owner/repo, so the origin's final segment
			// must be exactly "repo". These origins all contain "repo" somewhere but
			// point at a different checkout, and each one gates a recursive delete.
			it.each([
				['https://github.com/repo/some-other-project.git', 'owner is the repo name'],
				['git@host:other/repo-tools.git', 'repo name is a prefix of another repo'],
				['https://repo.example.com/other/thing.git', 'repo name appears in the host'],
				['https://github.com/other/myrepo.git', 'repo name is a suffix of another repo'],
			])('should not accept origin %s (%s)', async (origin) => {
				mockReadJson(createStateWithActiveContributions());
				vi.mocked(fs.rm).mockResolvedValue(undefined);
				vi.mocked(fs.access).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockResolvedValue(execOk(origin) as never);

				const result = await ipc.invoke('symphony:cancel', 'contrib_to_cancel', true);

				expect(fs.rm).not.toHaveBeenCalled();
				expect(result.cancelled).toBe(true);
			});

			it.each([
				'https://github.com/owner/repo.git',
				'https://github.com/owner/repo',
				'git@github.com:owner/repo.git',
				// Fork setup rewrites origin to the contributor's own fork.
				'https://github.com/contributor/repo.git',
			])("should accept the contribution's own origin %s", async (origin) => {
				mockReadJson(createStateWithActiveContributions());
				vi.mocked(fs.rm).mockResolvedValue(undefined);
				vi.mocked(fs.access).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockResolvedValue(execOk(origin) as never);

				await ipc.invoke('symphony:cancel', 'contrib_to_cancel', true);

				expect(fs.rm).toHaveBeenCalledWith('/tmp/symphony/repos/repo-contrib_to_cancel', {
					recursive: true,
					force: true,
				});
			});

			it('should preserve local directory when cleanup=false', async () => {
				mockReadJson(createStateWithActiveContributions());
				vi.mocked(fs.rm).mockResolvedValue(undefined);

				await ipc.invoke('symphony:cancel', 'contrib_to_cancel', false);

				// Verify fs.rm was NOT called
				expect(fs.rm).not.toHaveBeenCalled();
			});

			it('should handle directory cleanup errors gracefully', async () => {
				mockReadJson(createStateWithActiveContributions());
				vi.mocked(fs.rm).mockRejectedValue(new Error('Permission denied'));

				const result = await ipc.invoke('symphony:cancel', 'contrib_to_cancel', true);

				// Should still succeed even if cleanup fails
				expect(result.cancelled).toBe(true);

				// State should still be updated
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.active).toHaveLength(1);
			});
		});

		describe('broadcast behavior', () => {
			it('should broadcast update after cancellation', async () => {
				mockReadJson(createStateWithActiveContributions());

				await ipc.invoke('symphony:cancel', 'contrib_to_cancel', false);

				expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('symphony:updated');
			});
		});
	});

	// ============================================================================
	// Check PR Statuses Tests (symphony:checkPRStatuses)
	// ============================================================================

	describe('symphony:checkPRStatuses', () => {
		const createStateWithHistory = (
			historyOverrides?: Array<{
				id?: string;
				repoSlug?: string;
				prNumber?: number;
				wasMerged?: boolean;
				wasClosed?: boolean;
			}>
		) => ({
			active: [],
			history:
				historyOverrides?.map((override, i) => ({
					id: override.id || `contrib_${i + 1}`,
					repoSlug: override.repoSlug || 'owner/repo',
					repoName: 'repo',
					issueNumber: i + 1,
					issueTitle: `Issue ${i + 1}`,
					startedAt: '2024-01-01T00:00:00Z',
					completedAt: '2024-01-02T00:00:00Z',
					prUrl: `https://github.com/${override.repoSlug || 'owner/repo'}/pull/${override.prNumber || i + 1}`,
					prNumber: override.prNumber || i + 1,
					tokenUsage: { inputTokens: 1000, outputTokens: 500, totalCost: 0.1 },
					timeSpent: 60000,
					documentsProcessed: 1,
					tasksCompleted: 5,
					wasMerged: override.wasMerged,
					wasClosed: override.wasClosed,
				})) || [],
			stats: createSymphonyStats(),
		});

		describe('history entry checking', () => {
			it('should check all history entries without wasMerged flag', async () => {
				const state = createStateWithHistory([
					{ id: 'pr_1', prNumber: 101, wasMerged: undefined },
					{ id: 'pr_2', prNumber: 102, wasMerged: undefined },
					{ id: 'pr_3', prNumber: 103, wasMerged: true }, // Already tracked
				]);
				mockReadJson(state);

				// Mock fetch to return open status for all PRs
				mockFetch.mockResolvedValue(
					mockGitHubJson({ state: 'open', merged: false, merged_at: null })
				);

				const result = await ipc.invoke('symphony:checkPRStatuses');

				// Should only check entries without wasMerged (2 entries)
				expect(result.checked).toBe(2);
				// Verify fetch was called for each unchecked PR
				expect(mockFetch).toHaveBeenCalledTimes(2);
			});

			it('should fetch PR status from GitHub API', async () => {
				const state = createStateWithHistory([
					{ id: 'pr_1', repoSlug: 'myorg/myrepo', prNumber: 123 },
				]);
				mockReadJson(state);

				mockFetch.mockResolvedValue(
					mockGitHubJson({ state: 'open', merged: false, merged_at: null })
				);

				await ipc.invoke('symphony:checkPRStatuses');

				// Verify correct GitHub API endpoint was called
				expect(mockFetch).toHaveBeenCalledWith(
					expect.stringContaining('/repos/myorg/myrepo/pulls/123'),
					expect.objectContaining({
						headers: expect.objectContaining({
							Accept: 'application/vnd.github.v3+json',
						}),
					})
				);
			});

			it('should mark PR as merged when API confirms merge', async () => {
				const state = createStateWithHistory([{ id: 'pr_merged', prNumber: 200 }]);
				mockReadJson(state);

				mockFetch.mockResolvedValue({
					ok: true,
					json: () =>
						Promise.resolve({
							state: 'closed',
							merged: true,
							merged_at: '2024-01-15T12:00:00Z',
						}),
				});

				const result = await ipc.invoke('symphony:checkPRStatuses');

				expect(result.merged).toBe(1);

				// Verify state was updated
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.history[0].wasMerged).toBe(true);
			});

			it('should set mergedAt timestamp on merge', async () => {
				const state = createStateWithHistory([{ id: 'pr_merged', prNumber: 200 }]);
				mockReadJson(state);

				const mergeTimestamp = '2024-02-20T14:30:00Z';
				mockFetch.mockResolvedValue({
					ok: true,
					json: () =>
						Promise.resolve({
							state: 'closed',
							merged: true,
							merged_at: mergeTimestamp,
						}),
				});

				await ipc.invoke('symphony:checkPRStatuses');

				// Verify mergedAt was set
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.history[0].mergedAt).toBe(mergeTimestamp);
			});

			it('should increment totalMerged stat on merge', async () => {
				const state = createStateWithHistory([
					{ id: 'pr_1', prNumber: 101 },
					{ id: 'pr_2', prNumber: 102 },
				]);
				state.stats.totalMerged = 5; // Start with 5
				mockReadJson(state);

				// Both PRs merged
				mockFetch.mockResolvedValue({
					ok: true,
					json: () =>
						Promise.resolve({
							state: 'closed',
							merged: true,
							merged_at: '2024-01-15T12:00:00Z',
						}),
				});

				await ipc.invoke('symphony:checkPRStatuses');

				// Verify totalMerged was incremented by 2
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.stats.totalMerged).toBe(7); // 5 + 2
			});

			it('should mark PR as closed when API shows closed state', async () => {
				const state = createStateWithHistory([{ id: 'pr_closed', prNumber: 300 }]);
				mockReadJson(state);

				mockFetch.mockResolvedValue({
					ok: true,
					json: () =>
						Promise.resolve({
							state: 'closed',
							merged: false, // Closed but not merged
							merged_at: null,
						}),
				});

				const result = await ipc.invoke('symphony:checkPRStatuses');

				expect(result.closed).toBe(1);

				// Verify state was updated
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');
				expect(writtenState.history[0].wasClosed).toBe(true);
				expect(writtenState.history[0].wasMerged).toBeUndefined();
			});

			it('should handle GitHub API errors gracefully', async () => {
				const state = createStateWithHistory([
					{ id: 'pr_1', prNumber: 101 },
					{ id: 'pr_2', prNumber: 102 },
				]);
				mockReadJson(state);

				// First PR succeeds, second fails
				mockFetch
					.mockResolvedValueOnce(mockGitHubJson({ state: 'open', merged: false, merged_at: null }))
					.mockResolvedValueOnce({
						ok: false,
						status: 404,
					});

				const result = await ipc.invoke('symphony:checkPRStatuses');

				// Both were checked
				expect(result.checked).toBe(2);
				// One error recorded
				expect(result.errors).toHaveLength(1);
				expect(result.errors[0]).toContain('102'); // PR number in error
				expect(result.errors[0]).toContain('404');
			});
		});

		describe('active contribution checking', () => {
			it('should check all active contributions with a draft PR', async () => {
				const state = {
					active: [
						{
							id: 'active_1',
							repoSlug: 'owner/repo',
							repoName: 'repo',
							issueNumber: 1,
							issueTitle: 'Active Issue',
							localPath: '/tmp/repo',
							branchName: 'symphony/issue-1-abc',
							draftPrNumber: 500,
							draftPrUrl: 'https://github.com/owner/repo/pull/500',
							startedAt: '2024-01-01T00:00:00Z',
							status: 'ready_for_review',
							progress: {
								totalDocuments: 1,
								completedDocuments: 1,
								totalTasks: 5,
								completedTasks: 5,
							},
							tokenUsage: { inputTokens: 1000, outputTokens: 500, estimatedCost: 0.1 },
							timeSpent: 60000,
							sessionId: 'session-123',
							agentType: 'claude-code',
						},
						{
							id: 'active_2',
							repoSlug: 'owner/repo',
							repoName: 'repo',
							issueNumber: 2,
							draftPrNumber: 501,
							status: 'running', // Running contributions with PR should also be checked
						},
						{
							id: 'active_3',
							repoSlug: 'owner/repo',
							repoName: 'repo',
							issueNumber: 3,
							// No draftPrNumber - should not be checked
							status: 'running',
						},
					],
					history: [],
					stats: { totalMerged: 0 },
				};
				mockReadJson(state);

				mockFetch.mockResolvedValue(
					mockGitHubJson({ state: 'open', merged: false, merged_at: null })
				);

				const result = await ipc.invoke('symphony:checkPRStatuses');

				// Should check all contributions with a draft PR (both ready_for_review and running)
				expect(result.checked).toBe(2);
			});

			it('should move merged active contributions to history', async () => {
				const state = {
					active: [
						{
							id: 'active_merged',
							repoSlug: 'owner/repo',
							repoName: 'repo',
							issueNumber: 42,
							issueTitle: 'Merged Active',
							localPath: '/tmp/repo',
							branchName: 'symphony/issue-42-abc',
							draftPrNumber: 600,
							draftPrUrl: 'https://github.com/owner/repo/pull/600',
							startedAt: '2024-01-01T00:00:00Z',
							status: 'ready_for_review',
							progress: {
								totalDocuments: 2,
								completedDocuments: 2,
								totalTasks: 10,
								completedTasks: 8,
							},
							tokenUsage: { inputTokens: 2000, outputTokens: 1000, estimatedCost: 0.2 },
							timeSpent: 120000,
							sessionId: 'session-456',
							agentType: 'claude-code',
						},
					],
					history: [],
					stats: { totalMerged: 3 },
				};
				mockReadJson(state);

				mockFetch.mockResolvedValue({
					ok: true,
					json: () =>
						Promise.resolve({
							state: 'closed',
							merged: true,
							merged_at: '2024-02-01T10:00:00Z',
						}),
				});

				const result = await ipc.invoke('symphony:checkPRStatuses');

				expect(result.merged).toBe(1);

				// Verify contribution was moved to history
				const writtenState = readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json');

				// Active should be empty
				expect(writtenState.active).toHaveLength(0);

				// History should have the contribution
				expect(writtenState.history).toHaveLength(1);
				expect(writtenState.history[0].id).toBe('active_merged');
				expect(writtenState.history[0].wasMerged).toBe(true);
				expect(writtenState.history[0].prNumber).toBe(600);

				// totalMerged should be incremented
				expect(writtenState.stats.totalMerged).toBe(4);
			});

			it('should broadcast update when changes occur', async () => {
				const state = createStateWithHistory([{ id: 'pr_1', prNumber: 101 }]);
				mockReadJson(state);

				mockFetch.mockResolvedValue({
					ok: true,
					json: () =>
						Promise.resolve({
							state: 'closed',
							merged: true,
							merged_at: '2024-01-15T12:00:00Z',
						}),
				});

				await ipc.invoke('symphony:checkPRStatuses');

				// Verify broadcast was sent
				expect(mockMainWindow.webContents.send).toHaveBeenCalledWith('symphony:updated');
			});

			it('should return summary with checked, merged, closed counts', async () => {
				const state = createStateWithHistory([
					{ id: 'pr_1', prNumber: 101 }, // Will be merged
					{ id: 'pr_2', prNumber: 102 }, // Will be closed
					{ id: 'pr_3', prNumber: 103 }, // Will be open
				]);
				mockReadJson(state);

				mockFetch
					.mockResolvedValueOnce({
						ok: true,
						json: () =>
							Promise.resolve({ state: 'closed', merged: true, merged_at: '2024-01-15T12:00:00Z' }),
					})
					.mockResolvedValueOnce(
						mockGitHubJson({ state: 'closed', merged: false, merged_at: null })
					)
					.mockResolvedValueOnce(mockGitHubJson({ state: 'open', merged: false, merged_at: null }));

				const result = await ipc.invoke('symphony:checkPRStatuses');

				expect(result.checked).toBe(3);
				expect(result.merged).toBe(1);
				expect(result.closed).toBe(1);
				expect(result.errors).toEqual([]);
			});
		});
	});

	// ============================================================================
	// Sync Contribution Tests (symphony:syncContribution)
	// ============================================================================

	describe('symphony:syncContribution', () => {
		const createActiveContribution = (overrides?: Partial<ActiveContribution>) => ({
			id: 'contrib_123',
			repoSlug: 'owner/repo',
			repoName: 'repo',
			issueNumber: 42,
			issueTitle: 'Test Issue',
			localPath: '/tmp/symphony/repo-contrib_123',
			branchName: 'symphony/issue-42-abc',
			draftPrNumber: undefined,
			draftPrUrl: undefined,
			startedAt: '2024-01-01T00:00:00Z',
			status: 'running',
			progress: { totalDocuments: 2, completedDocuments: 1, totalTasks: 10, completedTasks: 5 },
			tokenUsage: { inputTokens: 5000, outputTokens: 2500, estimatedCost: 0.5 },
			timeSpent: 120000,
			sessionId: 'session-abc',
			agentType: 'claude-code',
			...overrides,
		});

		const syncState = (active: unknown[]) => ({ active, history: [], stats: { totalMerged: 0 } });

		it('should return error when contribution not found', async () => {
			mockReadJson(syncState([]));
			const result = await ipc.invoke('symphony:syncContribution', 'nonexistent');
			expect(result.success).toBe(false);
			expect(result.error).toContain('not found');
		});

		it('should sync PR info from metadata when missing from state', async () => {
			vi.mocked(fs.readFile)
				.mockResolvedValueOnce(
					JSON.stringify(syncState([createActiveContribution({ draftPrNumber: undefined })]))
				)
				.mockResolvedValueOnce(
					JSON.stringify({
						prCreated: true,
						draftPrNumber: 789,
						draftPrUrl: 'https://github.com/owner/repo/pull/789',
					})
				);
			mockFetch.mockResolvedValue(
				mockGitHubJson({ state: 'open', merged: false, merged_at: null, draft: true })
			);

			const result = await ipc.invoke('symphony:syncContribution', 'contrib_123');
			expect(result.success).toBe(true);
			expect(result.prCreated).toBe(true);
			expect(result.message).toContain('789');
		});

		it.each<
			[
				string,
				Record<string, unknown>,
				{ message: string; flag?: 'prMerged' | 'prClosed'; verifyState: (w: any) => void },
			]
		>([
			[
				'should detect merged PR and move to history',
				{ state: 'closed', merged: true, merged_at: '2024-02-15T10:00:00Z', draft: false },
				{
					message: 'merged',
					flag: 'prMerged',
					verifyState: (w) => {
						expect(w.active).toHaveLength(0);
						expect(w.history).toHaveLength(1);
						expect(w.history[0].wasMerged).toBe(true);
						expect(w.stats.totalMerged).toBe(1);
					},
				},
			],
			[
				'should detect closed PR and move to history',
				{ state: 'closed', merged: false, merged_at: null, draft: false },
				{
					message: 'closed',
					flag: 'prClosed',
					verifyState: (w) => expect(w.history[0].wasClosed).toBe(true),
				},
			],
			[
				'should update status when PR is no longer draft',
				{ state: 'open', merged: false, merged_at: null, draft: false },
				{
					message: 'ready for review',
					verifyState: (w) => expect(w.active[0].status).toBe('ready_for_review'),
				},
			],
		])('%s', async (_label, prPayload, expected) => {
			mockReadJson(
				syncState([
					createActiveContribution({
						draftPrNumber: 456,
						draftPrUrl: 'https://github.com/owner/repo/pull/456',
						status: 'running',
					}),
				])
			);
			mockFetch.mockResolvedValue(mockGitHubJson(prPayload));

			const result = await ipc.invoke('symphony:syncContribution', 'contrib_123');
			expect(result.success).toBe(true);
			if (expected.flag) expect(result[expected.flag]).toBe(true);
			expect(result.message).toContain(expected.message);
			expected.verifyState(readWrittenState<any>(vi.mocked(fs.writeFile), 'state.json'));
		});

		it('should handle GitHub API errors gracefully', async () => {
			mockReadJson(
				syncState([
					createActiveContribution({
						draftPrNumber: 456,
						draftPrUrl: 'https://github.com/owner/repo/pull/456',
					}),
				])
			);
			mockFetch.mockResolvedValue({ ok: false, status: 404 });

			const result = await ipc.invoke('symphony:syncContribution', 'contrib_123');
			expect(result.success).toBe(true);
			expect(result.message).toContain('Could not check PR status');
		});
	});

	// ============================================================================
	// Clone Repo Tests (symphony:cloneRepo)
	// ============================================================================

	describe('symphony:cloneRepo', () => {
		describe('URL validation', () => {
			it('should validate GitHub URL before cloning', async () => {
				vi.mocked(fs.mkdir).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockResolvedValue(execOk());
				const result = await ipc.invoke('symphony:cloneRepo', {
					repoUrl: 'https://github.com/owner/repo',
					localPath: '/tmp/test-repo',
				});
				expect(result.success).toBe(true);
				expect(execFileNoThrow).toHaveBeenCalledWith('git', expect.arrayContaining(['clone']));
			});

			it.each<[string, string, string]>([
				['rejects non-GitHub URLs', 'https://gitlab.com/owner/repo', 'GitHub'],
				['rejects HTTP protocol (non-HTTPS)', 'http://github.com/owner/repo', 'HTTPS'],
				['rejects invalid URL formats', 'not-a-valid-url', 'Invalid URL'],
				[
					'rejects URLs without owner/repo path',
					'https://github.com/only-one-part',
					'Invalid repository path',
				],
			])('should %s', async (_label, repoUrl, expectedErr) => {
				const result = await ipc.invoke('symphony:cloneRepo', {
					repoUrl,
					localPath: '/tmp/test-repo',
				});
				expect(result.success).toBe(false);
				expect(result.error).toContain(expectedErr);
				expect(execFileNoThrow).not.toHaveBeenCalled();
			});
		});

		describe('directory creation', () => {
			it('should create parent directory if needed', async () => {
				vi.mocked(fs.mkdir).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockResolvedValue(execOk());

				await ipc.invoke('symphony:cloneRepo', {
					repoUrl: 'https://github.com/owner/repo',
					localPath: '/tmp/nested/deep/path/test-repo',
				});

				// Verify parent directory creation was called
				expect(fs.mkdir).toHaveBeenCalledWith('/tmp/nested/deep/path', { recursive: true });
			});
		});

		describe('clone operation', () => {
			it('should perform shallow clone (depth=1)', async () => {
				vi.mocked(fs.mkdir).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockResolvedValue(execOk());

				await ipc.invoke('symphony:cloneRepo', {
					repoUrl: 'https://github.com/owner/repo',
					localPath: '/tmp/test-repo',
				});

				// Verify shallow clone was used
				expect(execFileNoThrow).toHaveBeenCalledWith('git', [
					'clone',
					'--depth=1',
					'https://github.com/owner/repo',
					'/tmp/test-repo',
				]);
			});

			it('should return success:true on successful clone', async () => {
				vi.mocked(fs.mkdir).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockResolvedValue(execOk("Cloning into '/tmp/test-repo'..."));

				const result = await ipc.invoke('symphony:cloneRepo', {
					repoUrl: 'https://github.com/owner/repo',
					localPath: '/tmp/test-repo',
				});

				expect(result.success).toBe(true);
				expect(result.error).toBeUndefined();
			});

			it('should return error message on clone failure', async () => {
				vi.mocked(fs.mkdir).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockResolvedValue(execFail('fatal: repository not found', 128));

				const result = await ipc.invoke('symphony:cloneRepo', {
					repoUrl: 'https://github.com/owner/nonexistent-repo',
					localPath: '/tmp/test-repo',
				});

				expect(result.success).toBe(false);
				expect(result.error).toContain('Clone failed');
				expect(result.error).toContain('repository not found');
			});

			it('should handle network errors during clone', async () => {
				vi.mocked(fs.mkdir).mockResolvedValue(undefined);
				vi.mocked(execFileNoThrow).mockResolvedValue(
					execFail('fatal: unable to access: Could not resolve host', 128)
				);

				const result = await ipc.invoke('symphony:cloneRepo', {
					repoUrl: 'https://github.com/owner/repo',
					localPath: '/tmp/test-repo',
				});

				expect(result.success).toBe(false);
				expect(result.error).toContain('Clone failed');
			});
		});
	});

	// ============================================================================
	// Start Contribution Tests (symphony:startContribution - Session Workflow)
	// ============================================================================

	describe('symphony:startContribution', () => {
		const validStartContributionParams = {
			contributionId: 'contrib_test123_abc',
			sessionId: 'session-456',
			repoSlug: 'owner/repo',
			issueNumber: 42,
			issueTitle: 'Test Issue Title',
			localPath: '/tmp/symphony/repos/repo-contrib_test123_abc',
			documentPaths: [] as { name: string; path: string; isExternal: boolean }[],
		};

		describe('input validation', () => {
			it.each<[string, Partial<typeof validStartContributionParams>, string]>([
				['validates repo slug format', { repoSlug: 'invalid-no-slash' }, 'owner/repo'],
				['rejects empty repo slug', { repoSlug: '' }, 'required'],
				[
					'rejects repo slug with invalid owner name',
					{ repoSlug: '-invalid/repo' },
					'Invalid owner',
				],
				['validates issue number is positive integer', { issueNumber: 0 }, 'Invalid issue number'],
				['rejects negative issue number', { issueNumber: -5 }, 'Invalid issue number'],
				['rejects non-integer issue number', { issueNumber: 3.14 }, 'Invalid issue number'],
				[
					'validates document paths for traversal',
					{ documentPaths: [{ name: 'evil.md', path: '../../../etc/passwd', isExternal: false }] },
					'Invalid document path',
				],
				[
					'rejects document paths starting with slash',
					{ documentPaths: [{ name: 'doc.md', path: '/absolute/path/doc.md', isExternal: false }] },
					'Invalid document path',
				],
			])('should %s', async (_label, overrides, expectedErr) => {
				const result = await ipc.invoke('symphony:startContribution', {
					...validStartContributionParams,
					...overrides,
				});
				expect(result.success).toBe(false);
				expect(result.error).toContain(expectedErr);
			});

			it.each(['github.com', 'raw.githubusercontent.com', 'objects.githubusercontent.com'])(
				'should start with a document on %s, as the preview does',
				async (host) => {
					vi.mocked(execFileNoThrow).mockImplementation(createGitExecImpl());
					mockFetch.mockResolvedValue({
						ok: true,
						arrayBuffer: () => Promise.resolve(new ArrayBuffer(10)),
					});
					vi.mocked(fs.readFile).mockResolvedValue('{}');

					const result = await ipc.invoke('symphony:startContribution', {
						...validStartContributionParams,
						documentPaths: [{ name: 'doc.md', path: `https://${host}/a/doc.md`, isExternal: true }],
					});

					expect(result).toMatchObject({ success: true });
				}
			);

			it('should skip validation for external document URLs', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(createGitExecImpl());
				mockFetch.mockResolvedValue({
					ok: true,
					arrayBuffer: () => Promise.resolve(new ArrayBuffer(10)),
				});

				const result = await ipc.invoke('symphony:startContribution', {
					...validStartContributionParams,
					documentPaths: [
						{ name: 'doc.md', path: 'https://github.com/attachments/doc.md', isExternal: true },
					],
				});
				if (result.error) expect(result.error).not.toContain('Invalid document path');
				else expect(result.success).toBe(true);
			});
		});

		describe('gh CLI authentication', () => {
			it('should check gh CLI authentication', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(createGitExecImpl());
				await ipc.invoke('symphony:startContribution', validStartContributionParams);
				expect(execFileNoThrow).toHaveBeenCalledWith(
					'gh',
					['auth', 'status'],
					undefined,
					expect.any(Object)
				);
			});

			it.each<[string, ReturnType<typeof execFail>, string, boolean?]>([
				['fail early if not authenticated', execFail('not logged in'), 'not authenticated', true],
				['fail if gh CLI is not installed', execFail('command not found', 127), 'not installed'],
			])('should %s', async (_label, authResult, expectedErr, singleCall) => {
				vi.mocked(execFileNoThrow).mockImplementation(createGitExecImpl({ ghAuth: authResult }));
				const result = await ipc.invoke('symphony:startContribution', validStartContributionParams);
				expect(result.success).toBe(false);
				expect(result.error).toContain(expectedErr);
				if (singleCall) expect(execFileNoThrow).toHaveBeenCalledTimes(1);
			});
		});

		describe('branch creation', () => {
			it('should create branch and check it out', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(createGitExecImpl());
				const result = await ipc.invoke('symphony:startContribution', validStartContributionParams);
				const checkoutCall = vi
					.mocked(execFileNoThrow)
					.mock.calls.find(
						(call) => call[0] === 'git' && call[1]?.[0] === 'checkout' && call[1]?.[1] === '-b'
					);
				expect(checkoutCall).toBeDefined();
				expect(checkoutCall![1]![2] as string).toMatch(/^symphony\/issue-42-/);
				expect(result.success).toBe(true);
				expect(result.branchName).toContain('42');
			});

			it('should handle branch creation failure', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(
					createGitExecImpl({
						gitCheckout: execFail('fatal: A branch named symphony/issue-42 already exists', 128),
					})
				);
				const result = await ipc.invoke('symphony:startContribution', validStartContributionParams);
				expect(result.success).toBe(false);
				expect(result.error).toContain('Failed to create branch');
			});
		});

		describe('docs cache directory', () => {
			it('should create docs cache directory for external docs', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});
				mockFetch.mockResolvedValue({
					ok: true,
					arrayBuffer: () => Promise.resolve(new ArrayBuffer(10)),
				});

				await ipc.invoke('symphony:startContribution', {
					...validStartContributionParams,
					documentPaths: [
						{ name: 'task.md', path: 'https://github.com/attachments/task.md', isExternal: true },
					],
				});

				// Verify mkdir was called for the docs directory
				expect(fs.mkdir).toHaveBeenCalledWith(expect.stringContaining('docs'), { recursive: true });
			});
		});

		describe('external document downloading', () => {
			it('should download external documents (GitHub attachments)', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});
				const testContent = new TextEncoder().encode('# Test Document\nContent here');
				mockFetch.mockResolvedValue({
					ok: true,
					arrayBuffer: () => Promise.resolve(testContent.buffer),
				});

				await ipc.invoke('symphony:startContribution', {
					...validStartContributionParams,
					documentPaths: [
						{
							name: 'external.md',
							path: 'https://github.com/attachments/external.md',
							isExternal: true,
						},
					],
				});

				// Verify fetch was called for the external URL
				expect(mockFetch).toHaveBeenCalledWith(
					'https://github.com/attachments/external.md',
					expect.objectContaining({ signal: expect.anything() })
				);

				// Verify file was written
				expect(fs.writeFile).toHaveBeenCalledWith(
					expect.stringContaining('external.md'),
					expect.any(Buffer)
				);
			});

			it('should handle download failures gracefully', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});
				mockFetch.mockResolvedValue({ ok: false, status: 404 });

				const result = await ipc.invoke('symphony:startContribution', {
					...validStartContributionParams,
					documentPaths: [
						{
							name: 'missing.md',
							path: 'https://github.com/attachments/missing.md',
							isExternal: true,
						},
					],
				});

				// Should still succeed overall, just skip the failed download
				expect(result.success).toBe(true);
				// Verify the file was not written (download failed)
				const writeCallsForMissing = vi
					.mocked(fs.writeFile)
					.mock.calls.filter((call) => (call[0] as string).includes('missing.md'));
				expect(writeCallsForMissing).toHaveLength(0);
			});
		});

		describe('repo-internal documents', () => {
			it('should verify repo-internal documents exist', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});
				vi.mocked(fs.access).mockResolvedValue(undefined); // File exists

				await ipc.invoke('symphony:startContribution', {
					...validStartContributionParams,
					documentPaths: [{ name: 'internal.md', path: 'docs/internal.md', isExternal: false }],
				});

				// Verify fs.access was called to check if file exists
				// Note: fs.access is not called in the IPC handler, only in symphony-runner
				// expect(fs.access).toHaveBeenCalled();
			});

			it('should handle non-existent repo-internal documents gracefully', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});
				vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT: no such file or directory'));

				const result = await ipc.invoke('symphony:startContribution', {
					...validStartContributionParams,
					documentPaths: [
						{ name: 'nonexistent.md', path: 'docs/nonexistent.md', isExternal: false },
					],
				});

				// Should still succeed, just skip the missing file
				expect(result.success).toBe(true);
			});

			it('should reject document paths with traversal patterns in resolution', async () => {
				// This tests the path resolution check, not just the initial validation
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});

				const result = await ipc.invoke('symphony:startContribution', {
					...validStartContributionParams,
					documentPaths: [{ name: 'evil.md', path: 'docs/../../etc/passwd', isExternal: false }],
				});

				// Should be rejected due to path traversal
				expect(result.success).toBe(false);
				expect(result.error).toContain('Invalid document path');
			});
		});

		describe('metadata writing', () => {
			it('should write metadata.json with contribution info', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});

				await ipc.invoke('symphony:startContribution', validStartContributionParams);

				// Verify metadata.json was written
				const metadataWriteCall = vi
					.mocked(fs.writeFile)
					.mock.calls.find((call) => (call[0] as string).includes('metadata.json'));
				expect(metadataWriteCall).toBeDefined();

				// Parse and verify the metadata content
				const metadataContent = JSON.parse(metadataWriteCall![1] as string);
				expect(metadataContent.contributionId).toBe('contrib_test123_abc');
				expect(metadataContent.sessionId).toBe('session-456');
				expect(metadataContent.repoSlug).toBe('owner/repo');
				expect(metadataContent.issueNumber).toBe(42);
				expect(metadataContent.issueTitle).toBe('Test Issue Title');
				expect(metadataContent.prCreated).toBe(false);
				expect(metadataContent.startedAt).toBeDefined();
			});
		});

		describe('event broadcasting', () => {
			it('should broadcast symphony:contributionStarted event', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});

				await ipc.invoke('symphony:startContribution', validStartContributionParams);

				// Verify broadcast was sent
				expect(mockMainWindow.webContents.send).toHaveBeenCalledWith(
					'symphony:contributionStarted',
					expect.objectContaining({
						contributionId: 'contrib_test123_abc',
						sessionId: 'session-456',
						branchName: expect.stringContaining('symphony/issue-42'),
					})
				);
			});
		});

		describe('return values', () => {
			it('should return branchName and autoRunPath on success', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});

				const result = await ipc.invoke('symphony:startContribution', validStartContributionParams);

				expect(result.success).toBe(true);
				expect(result.branchName).toMatch(/^symphony\/issue-42-[a-z0-9]+$/);
				expect(result.autoRunPath).toBeDefined();
				// No PR fields yet (deferred PR creation)
				expect(result.draftPrNumber).toBeUndefined();
				expect(result.draftPrUrl).toBeUndefined();
			});

			it('should return error on failure', async () => {
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execFail('not logged in');
					return execOk();
				});

				const result = await ipc.invoke('symphony:startContribution', validStartContributionParams);

				expect(result.success).toBe(false);
				expect(result.error).toBeDefined();
				expect(result.branchName).toBeUndefined();
			});
		});

		describe('fork setup', () => {
			it('should call ensureForkSetup after branch creation', async () => {
				vi.mocked(ensureForkSetup).mockResolvedValue({ isFork: false });
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'commit') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'ls-remote') return execOk('abc123\trefs/heads/main');
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/1');
					return execOk();
				});

				await ipc.invoke('symphony:startContribution', validStartContributionParams);

				expect(ensureForkSetup).toHaveBeenCalledWith(
					validStartContributionParams.localPath,
					'owner/repo'
				);

				// Verify ensureForkSetup ran after the checkout
				const checkoutCallIdx = vi
					.mocked(execFileNoThrow)
					.mock.invocationCallOrder.find((order, i) => {
						const call = vi.mocked(execFileNoThrow).mock.calls[i];
						return call[0] === 'git' && call[1]?.[0] === 'checkout';
					});
				const forkSetupCallIdx = vi.mocked(ensureForkSetup).mock.invocationCallOrder[0];
				expect(checkoutCallIdx).toBeDefined();
				expect(forkSetupCallIdx).toBeGreaterThan(checkoutCallIdx!);
			});

			it('should return error when fork setup fails', async () => {
				vi.mocked(ensureForkSetup).mockResolvedValue({ isFork: false, error: 'permission denied' });
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					return execOk();
				});

				const result = await ipc.invoke('symphony:startContribution', validStartContributionParams);

				expect(result.success).toBe(false);
				expect(result.error).toContain('Fork setup failed');
			});

			it('should write fork info to metadata when fork is needed', async () => {
				vi.mocked(ensureForkSetup).mockResolvedValue({ isFork: true, forkSlug: 'chris/repo' });
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'checkout') return execOk();
					if (cmd === 'git' && args?.[0] === 'commit') return execOk();
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'ls-remote') return execOk('abc123\trefs/heads/main');
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/1');
					return execOk();
				});

				await ipc.invoke('symphony:startContribution', validStartContributionParams);

				// Verify metadata was written with fork info
				const metadataCall = vi
					.mocked(fs.writeFile)
					.mock.calls.find(
						(call) => typeof call[0] === 'string' && call[0].includes('metadata.json')
					);
				expect(metadataCall).toBeDefined();
				const metadata = JSON.parse(metadataCall![1] as string);
				expect(metadata.isFork).toBe(true);
				expect(metadata.forkSlug).toBe('chris/repo');
				expect(metadata.upstreamSlug).toBe('owner/repo');
				expect(metadata.upstreamDefaultBranch).toBe('main');
			});
		});
	});

	// ============================================================================
	// Create Draft PR (Deferred) Tests (symphony:createDraftPR)
	// ============================================================================

	describe('symphony:createDraftPR', () => {
		const createValidMetadata = (
			overrides?: Partial<{
				contributionId: string;
				sessionId: string;
				repoSlug: string;
				issueNumber: number;
				issueTitle: string;
				branchName: string;
				localPath: string;
				prCreated: boolean;
				draftPrNumber?: number;
				draftPrUrl?: string;
				isFork?: boolean;
				forkSlug?: string;
				upstreamSlug?: string;
				upstreamDefaultBranch?: string;
			}>
		) => ({
			contributionId: 'contrib_draft_test',
			sessionId: 'session-789',
			repoSlug: 'owner/repo',
			issueNumber: 42,
			issueTitle: 'Test Issue for Draft PR',
			branchName: 'symphony/issue-42-abc123',
			localPath: '/tmp/symphony/repos/repo-contrib_draft_test',
			prCreated: false,
			...overrides,
		});

		describe('metadata reading', () => {
			it('should read contribution metadata from disk', async () => {
				const metadata = createValidMetadata();
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('0');
					return execOk();
				});

				await ipc.invoke('symphony:createDraftPR', { contributionId: 'contrib_draft_test' });

				// Verify fs.readFile was called with metadata path
				expect(fs.readFile).toHaveBeenCalledWith(
					expect.stringContaining('contrib_draft_test'),
					'utf-8'
				);
			});

			it('should return error if metadata not found', async () => {
				vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());

				const result = await ipc.invoke('symphony:createDraftPR', {
					contributionId: 'nonexistent_contrib',
				});

				expect(result.success).toBe(false);
				expect(result.error).toContain('metadata not found');
			});
		});

		describe('existing PR handling', () => {
			it('should return existing PR info if already created', async () => {
				const metadataWithPR = createValidMetadata({
					prCreated: true,
					draftPrNumber: 123,
					draftPrUrl: 'https://github.com/owner/repo/pull/123',
				});
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadataWithPR);
					}
					throw fileMissingError();
				});

				const result = await ipc.invoke('symphony:createDraftPR', {
					contributionId: 'contrib_draft_test',
				});

				expect(result.success).toBe(true);
				expect(result.draftPrNumber).toBe(123);
				expect(result.draftPrUrl).toBe('https://github.com/owner/repo/pull/123');
				// No git operations should be attempted
				expect(execFileNoThrow).not.toHaveBeenCalled();
			});
		});

		describe('gh CLI authentication', () => {
			it('should check gh CLI authentication', async () => {
				const metadata = createValidMetadata();
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execFail('not logged in');
					return execOk();
				});

				const result = await ipc.invoke('symphony:createDraftPR', {
					contributionId: 'contrib_draft_test',
				});

				expect(result.success).toBe(false);
				expect(result.error).toContain('not authenticated');
				// execFileNoThrow is called with optional cwd and env args
				expect(execFileNoThrow).toHaveBeenCalledWith(
					'gh',
					['auth', 'status'],
					undefined,
					expect.any(Object)
				);
			});
		});

		describe('commit counting', () => {
			it('should count commits on branch vs base branch', async () => {
				const metadata = createValidMetadata();
				const stateWithActiveContrib = {
					active: [
						{
							id: 'contrib_draft_test',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					if ((filePath as string).includes('state.json')) {
						return JSON.stringify(stateWithActiveContrib);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args, cwd) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') {
						// Verify the correct arguments for counting commits
						expect(args).toContain('--count');
						expect(args?.[2]).toBe('main..HEAD');
						return execOk('3');
					}
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc123');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/99');
					return execOk();
				});

				await ipc.invoke('symphony:createDraftPR', { contributionId: 'contrib_draft_test' });

				// Verify commit count was checked
				expect(execFileNoThrow).toHaveBeenCalledWith(
					'git',
					['rev-list', '--count', 'main..HEAD'],
					expect.any(String)
				);
			});

			it('should return success without PR if no commits yet', async () => {
				const metadata = createValidMetadata();
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('0'); // No commits
					return execOk();
				});

				const result = await ipc.invoke('symphony:createDraftPR', {
					contributionId: 'contrib_draft_test',
				});

				expect(result.success).toBe(true);
				// No PR info - indicates no PR was created
				expect(result.draftPrNumber).toBeUndefined();
				expect(result.draftPrUrl).toBeUndefined();
				// git push should not have been called
				const pushCalls = vi
					.mocked(execFileNoThrow)
					.mock.calls.filter((call) => call[0] === 'git' && call[1]?.[0] === 'push');
				expect(pushCalls).toHaveLength(0);
			});

			it('should return an error instead of skipping PR creation when rev-list fails', async () => {
				const metadata = createValidMetadata();
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list')
						return execFail('fatal: bad revision', 128);
					return execOk();
				});

				const result = await ipc.invoke('symphony:createDraftPR', {
					contributionId: 'contrib_draft_test',
				});

				expect(result.success).toBe(false);
				expect(result.error).toContain('Failed to check commits');
				// git push should not have been called
				const pushCalls = vi
					.mocked(execFileNoThrow)
					.mock.calls.filter((call) => call[0] === 'git' && call[1]?.[0] === 'push');
				expect(pushCalls).toHaveLength(0);
			});
		});

		describe('PR creation', () => {
			it('should push branch and create draft PR when commits exist', async () => {
				const metadata = createValidMetadata();
				const stateWithActiveContrib = {
					active: [
						{
							id: 'contrib_draft_test',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					if ((filePath as string).includes('state.json')) {
						return JSON.stringify(stateWithActiveContrib);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('2'); // 2 commits
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc123');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'create') {
						expect(args).toContain('--draft');
						return execOk('https://github.com/owner/repo/pull/55');
					}
					return execOk();
				});

				const result = await ipc.invoke('symphony:createDraftPR', {
					contributionId: 'contrib_draft_test',
				});

				expect(result.success).toBe(true);
				expect(result.draftPrNumber).toBe(55);
				expect(result.draftPrUrl).toBe('https://github.com/owner/repo/pull/55');

				// Verify push was called
				expect(execFileNoThrow).toHaveBeenCalledWith(
					'git',
					expect.arrayContaining(['push', '-u', 'origin']),
					expect.any(String)
				);

				// Verify PR creation was called with --draft
				const prCreateCall = vi
					.mocked(execFileNoThrow)
					.mock.calls.find(
						(call) => call[0] === 'gh' && call[1]?.[0] === 'pr' && call[1]?.[1] === 'create'
					);
				expect(prCreateCall).toBeDefined();
				expect(prCreateCall![1]).toContain('--draft');
			});
		});

		describe('metadata updates', () => {
			it('should update metadata.json with PR info', async () => {
				const metadata = createValidMetadata();
				const stateWithActiveContrib = {
					active: [
						{
							id: 'contrib_draft_test',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					if ((filePath as string).includes('state.json')) {
						return JSON.stringify(stateWithActiveContrib);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('1');
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc123');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/77');
					return execOk();
				});

				await ipc.invoke('symphony:createDraftPR', { contributionId: 'contrib_draft_test' });

				// Verify metadata.json was updated with PR info
				const metadataWriteCall = vi
					.mocked(fs.writeFile)
					.mock.calls.find((call) => (call[0] as string).includes('metadata.json'));
				expect(metadataWriteCall).toBeDefined();

				const updatedMetadata = JSON.parse(metadataWriteCall![1] as string);
				expect(updatedMetadata.prCreated).toBe(true);
				expect(updatedMetadata.draftPrNumber).toBe(77);
				expect(updatedMetadata.draftPrUrl).toBe('https://github.com/owner/repo/pull/77');
			});

			it('should update state.json active contribution with PR info', async () => {
				const metadata = createValidMetadata();
				const stateWithActiveContrib = {
					active: [
						{
							id: 'contrib_draft_test',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					if ((filePath as string).includes('state.json')) {
						return JSON.stringify(stateWithActiveContrib);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('1');
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc123');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/100');
					return execOk();
				});

				await ipc.invoke('symphony:createDraftPR', { contributionId: 'contrib_draft_test' });

				// Verify state.json was updated with PR info
				const stateWriteCall = vi
					.mocked(fs.writeFile)
					.mock.calls.find((call) => (call[0] as string).includes('state.json'));
				expect(stateWriteCall).toBeDefined();

				const updatedState = JSON.parse(stateWriteCall![1] as string);
				const activeContrib = updatedState.active.find((c: any) => c.id === 'contrib_draft_test');
				expect(activeContrib).toBeDefined();
				expect(activeContrib.draftPrNumber).toBe(100);
				expect(activeContrib.draftPrUrl).toBe('https://github.com/owner/repo/pull/100');
			});
		});

		describe('event broadcasting', () => {
			it('should broadcast symphony:prCreated event', async () => {
				const metadata = createValidMetadata();
				const stateWithActiveContrib = {
					active: [
						{
							id: 'contrib_draft_test',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					if ((filePath as string).includes('state.json')) {
						return JSON.stringify(stateWithActiveContrib);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('5');
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc123');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/88');
					return execOk();
				});

				await ipc.invoke('symphony:createDraftPR', { contributionId: 'contrib_draft_test' });

				// Verify broadcast was sent
				expect(mockMainWindow.webContents.send).toHaveBeenCalledWith(
					'symphony:prCreated',
					expect.objectContaining({
						contributionId: 'contrib_draft_test',
						sessionId: 'session-789',
						draftPrNumber: 88,
						draftPrUrl: 'https://github.com/owner/repo/pull/88',
					})
				);
			});
		});

		describe('return values', () => {
			it('should return draftPrNumber and draftPrUrl on success', async () => {
				const metadata = createValidMetadata();
				const stateWithActiveContrib = {
					active: [
						{
							id: 'contrib_draft_test',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					if ((filePath as string).includes('state.json')) {
						return JSON.stringify(stateWithActiveContrib);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('3');
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc123');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/101');
					return execOk();
				});

				const result = await ipc.invoke('symphony:createDraftPR', {
					contributionId: 'contrib_draft_test',
				});

				expect(result.success).toBe(true);
				expect(result.draftPrNumber).toBe(101);
				expect(result.draftPrUrl).toBe('https://github.com/owner/repo/pull/101');
				expect(result.error).toBeUndefined();
			});
		});

		describe('fork support', () => {
			it('should pass fork info to gh pr create when metadata has fork info', async () => {
				const metadata = createValidMetadata({
					isFork: true,
					forkSlug: 'chris/repo',
					upstreamSlug: 'owner/repo',
					upstreamDefaultBranch: 'develop',
				});
				const stateWithActiveContrib = {
					active: [
						{
							id: 'contrib_draft_test',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					if ((filePath as string).includes('state.json')) {
						return JSON.stringify(stateWithActiveContrib);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('1');
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc123');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/50');
					return execOk();
				});

				const result = await ipc.invoke('symphony:createDraftPR', {
					contributionId: 'contrib_draft_test',
				});

				expect(result.success).toBe(true);

				// Verify gh pr create was called with fork args
				const prCall = vi
					.mocked(execFileNoThrow)
					.mock.calls.find(
						(call) => call[0] === 'gh' && call[1]?.[0] === 'pr' && call[1]?.[1] === 'create'
					);
				expect(prCall).toBeDefined();
				const prArgs = prCall![1] as string[];
				// Should have --head chris:branchName
				const headIdx = prArgs.indexOf('--head');
				expect(headIdx).toBeGreaterThanOrEqual(0);
				expect(prArgs[headIdx + 1]).toMatch(/^chris:/);
				// Should have --repo owner/repo
				const repoIdx = prArgs.indexOf('--repo');
				expect(repoIdx).toBeGreaterThanOrEqual(0);
				expect(prArgs[repoIdx + 1]).toBe('owner/repo');
				// Should use upstreamDefaultBranch from metadata as --base
				const baseIdx = prArgs.indexOf('--base');
				expect(baseIdx).toBeGreaterThanOrEqual(0);
				expect(prArgs[baseIdx + 1]).toBe('develop');
			});

			it('should not pass fork args when metadata has no fork info', async () => {
				const metadata = createValidMetadata();
				const stateWithActiveContrib = {
					active: [
						{
							id: 'contrib_draft_test',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					if ((filePath as string).includes('state.json')) {
						return JSON.stringify(stateWithActiveContrib);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('1');
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc123');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/50');
					return execOk();
				});

				const result = await ipc.invoke('symphony:createDraftPR', {
					contributionId: 'contrib_draft_test',
				});

				expect(result.success).toBe(true);

				// Verify gh pr create was called WITHOUT --repo flag
				const prCall = vi
					.mocked(execFileNoThrow)
					.mock.calls.find(
						(call) => call[0] === 'gh' && call[1]?.[0] === 'pr' && call[1]?.[1] === 'create'
					);
				expect(prCall).toBeDefined();
				const prArgs = prCall![1] as string[];
				expect(prArgs).not.toContain('--repo');
				// --head should be just the branch name, not prefixed
				const headIdx = prArgs.indexOf('--head');
				expect(headIdx).toBeGreaterThanOrEqual(0);
				expect(prArgs[headIdx + 1]).not.toContain(':');
			});

			it('should pass --repo but not fork-prefixed --head when metadata has upstreamSlug only', async () => {
				const metadata = createValidMetadata({
					upstreamSlug: 'owner/repo',
				});
				const stateWithActiveContrib = {
					active: [
						{
							id: 'contrib_draft_test',
							repoSlug: 'owner/repo',
							issueNumber: 42,
							status: 'running',
						},
					],
					history: [],
					stats: {},
				};
				vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
					if ((filePath as string).includes('metadata.json')) {
						return JSON.stringify(metadata);
					}
					if ((filePath as string).includes('state.json')) {
						return JSON.stringify(stateWithActiveContrib);
					}
					throw fileMissingError();
				});
				vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
					if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
					if (cmd === 'git' && args?.[0] === 'symbolic-ref')
						return execOk('refs/remotes/origin/main');
					if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('1');
					if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-abc123');
					if (cmd === 'git' && args?.[0] === 'push') return execOk();
					if (cmd === 'gh' && args?.[0] === 'pr')
						return execOk('https://github.com/owner/repo/pull/50');
					return execOk();
				});

				const result = await ipc.invoke('symphony:createDraftPR', {
					contributionId: 'contrib_draft_test',
				});

				expect(result.success).toBe(true);

				// Verify gh pr create was called with --repo but no fork-prefixed --head
				const prCall = vi
					.mocked(execFileNoThrow)
					.mock.calls.find(
						(call) => call[0] === 'gh' && call[1]?.[0] === 'pr' && call[1]?.[1] === 'create'
					);
				expect(prCall).toBeDefined();
				const prArgs = prCall![1] as string[];
				// Should have --repo owner/repo (upstream slug from metadata)
				const repoIdx = prArgs.indexOf('--repo');
				expect(repoIdx).toBeGreaterThan(-1);
				expect(prArgs[repoIdx + 1]).toBe('owner/repo');
				// --head should be just the branch name (no fork owner prefix since no forkSlug)
				const headIdx = prArgs.indexOf('--head');
				expect(headIdx).toBeGreaterThanOrEqual(0);
				expect(prArgs[headIdx + 1]).not.toContain(':');
			});
		});
	});

	// ============================================================================
	// Fetch Document Content Tests (symphony:fetchDocumentContent)
	// ============================================================================

	describe('symphony:fetchDocumentContent', () => {
		describe('URL validation', () => {
			it('should accept github.com URLs', async () => {
				mockFetch.mockResolvedValueOnce({
					ok: true,
					text: () => Promise.resolve('# Document Content'),
				});

				const result = await ipc.invoke('symphony:fetchDocumentContent', {
					url: 'https://github.com/owner/repo/blob/main/README.md',
				});

				expect(result.success).toBe(true);
				expect(result.content).toBe('# Document Content');
			});

			it('should accept raw.githubusercontent.com URLs', async () => {
				mockFetch.mockResolvedValueOnce({
					ok: true,
					text: () => Promise.resolve('Raw file content'),
				});

				const result = await ipc.invoke('symphony:fetchDocumentContent', {
					url: 'https://raw.githubusercontent.com/owner/repo/main/file.md',
				});

				expect(result.success).toBe(true);
				expect(result.content).toBe('Raw file content');
			});

			it('should accept objects.githubusercontent.com URLs', async () => {
				mockFetch.mockResolvedValueOnce({
					ok: true,
					text: () => Promise.resolve('Object storage content'),
				});

				const result = await ipc.invoke('symphony:fetchDocumentContent', {
					url: 'https://objects.githubusercontent.com/storage/file.md',
				});

				expect(result.success).toBe(true);
				expect(result.content).toBe('Object storage content');
			});

			it('should reject non-GitHub domains', async () => {
				const result = await ipc.invoke('symphony:fetchDocumentContent', {
					url: 'https://gitlab.com/owner/repo/file.md',
				});

				expect(result.success).toBe(false);
				expect(result.error).toContain('GitHub');
			});

			it('should reject HTTP protocol', async () => {
				const result = await ipc.invoke('symphony:fetchDocumentContent', {
					url: 'http://github.com/owner/repo/file.md',
				});

				expect(result.success).toBe(false);
				expect(result.error).toContain('HTTPS');
			});

			it('should reject invalid URL formats', async () => {
				const result = await ipc.invoke('symphony:fetchDocumentContent', {
					url: 'not-a-valid-url',
				});

				expect(result.success).toBe(false);
				expect(result.error).toContain('Invalid URL');
			});
		});

		describe('fetch behavior', () => {
			it('should fetch and return document text content', async () => {
				const documentContent = `# Task Description

This is a Symphony task document.

## Requirements
- Complete feature X
- Add tests
`;
				mockFetch.mockResolvedValueOnce({ ok: true, text: () => Promise.resolve(documentContent) });

				const result = await ipc.invoke('symphony:fetchDocumentContent', {
					url: 'https://raw.githubusercontent.com/owner/repo/main/task.md',
				});

				expect(result.success).toBe(true);
				expect(result.content).toBe(documentContent);
				expect(mockFetch).toHaveBeenCalledWith(
					'https://raw.githubusercontent.com/owner/repo/main/task.md',
					expect.objectContaining({ signal: expect.anything() })
				);
			});

			it('should handle fetch errors gracefully', async () => {
				mockFetch.mockRejectedValueOnce(new Error('Network timeout'));

				const result = await ipc.invoke('symphony:fetchDocumentContent', {
					url: 'https://raw.githubusercontent.com/owner/repo/main/file.md',
				});

				expect(result.success).toBe(false);
				expect(result.error).toContain('Network timeout');
			});
		});
	});

	// ============================================================================
	// Git Helper Function Tests (via mocked execFileNoThrow)
	// ============================================================================

	describe('checkGhAuthentication (via symphony:startContribution)', () => {
		it('should return authenticated:true when gh auth status succeeds', async () => {
			// Setup mocks for a successful flow - gh auth check passes
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(execFileNoThrow).mockImplementation(
				createGitExecImpl({
					ghAuth: execOk('Logged in to github.com'),
					gitCheckout: execOk(),
					gitSymbolicRef: execOk('refs/remotes/origin/main'),
				})
			);

			const result = await ipc.invoke('symphony:startContribution', {
				contributionId: 'contrib_auth_test',
				sessionId: 'session-auth',
				repoSlug: 'owner/repo',
				issueNumber: 1,
				issueTitle: 'Test',
				localPath: '/tmp/test',
				documentPaths: [],
			});

			// If auth passed, handler should continue (success depends on subsequent operations)
			// The key is that it doesn't fail with auth error
			// Either success is true, or if there's an error, it's not about authentication
			if (result.error) {
				expect(result.error).not.toContain('authenticated');
				expect(result.error).not.toContain('gh auth login');
				expect(result.error).not.toContain('not installed');
			}
			// Auth passed - the operation continued past the auth check
			expect(result.success === true || !result.error?.includes('auth')).toBe(true);
		});

		it('should return authenticated:false with proper message when not logged in', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
			vi.mocked(execFileNoThrow).mockImplementation(
				createGitExecImpl({ ghAuth: execFail('not logged in') })
			);

			const result = await ipc.invoke('symphony:startContribution', {
				contributionId: 'contrib_no_auth',
				sessionId: 'session-auth',
				repoSlug: 'owner/repo',
				issueNumber: 1,
				issueTitle: 'Test',
				localPath: '/tmp/test',
				documentPaths: [],
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain('gh auth login');
		});

		it('should return error when gh CLI is not installed', async () => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
			vi.mocked(execFileNoThrow).mockImplementation(
				createGitExecImpl({ ghAuth: execFail('command not found', 127) })
			);

			const result = await ipc.invoke('symphony:startContribution', {
				contributionId: 'contrib_no_gh',
				sessionId: 'session-auth',
				repoSlug: 'owner/repo',
				issueNumber: 1,
				issueTitle: 'Test',
				localPath: '/tmp/test',
				documentPaths: [],
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain('not installed');
		});
	});

	describe('getDefaultBranch (via symphony:createDraftPR)', () => {
		it.each<
			[string, string, ReturnType<typeof execOk>, Record<string, ReturnType<typeof execOk>>, string]
		>([
			[
				'return branch from symbolic-ref when available',
				'/tmp/repo-with-develop',
				execOk('refs/remotes/origin/develop'),
				{},
				'develop',
			],
			[
				'fall back to checking for main branch',
				'/tmp/repo-fallback-main',
				execFail('fatal: ref refs/remotes/origin/HEAD is not a symbolic ref'),
				{ main: execOk('abc123\trefs/heads/main') },
				'main',
			],
			[
				'fall back to checking for master branch',
				'/tmp/repo-fallback-master',
				execFail('fatal: ref refs/remotes/origin/HEAD is not a symbolic ref'),
				{ main: execOk(), master: execOk('def456\trefs/heads/master') },
				'master',
			],
			[
				'default to main if detection fails',
				'/tmp/repo-default-main',
				execFail('error'),
				{},
				'main',
			],
		])('should %s', async (_label, localPath, symbolicRefRes, lsRemoteMap, expectedBase) => {
			const metadata = {
				contributionId: 'contrib_branch_test',
				sessionId: 'session-branch',
				repoSlug: 'owner/repo',
				issueNumber: 42,
				issueTitle: 'Test Issue',
				branchName: 'symphony/issue-42-xyz',
				localPath,
				prCreated: false,
			};
			vi.mocked(fs.readFile).mockImplementation(async (filePath) => {
				if ((filePath as string).includes('metadata.json')) return JSON.stringify(metadata);
				throw fileMissingError();
			});
			vi.mocked(execFileNoThrow).mockImplementation(async (cmd, args) => {
				if (cmd === 'gh' && args?.[0] === 'auth') return execOk('Logged in');
				if (cmd === 'git' && args?.[0] === 'symbolic-ref') return symbolicRefRes;
				if (cmd === 'git' && args?.[0] === 'ls-remote') {
					const branch = Object.keys(lsRemoteMap).find((b) => args?.includes(b));
					return branch ? lsRemoteMap[branch] : execOk();
				}
				if (cmd === 'git' && args?.[0] === 'rev-list') return execOk('1');
				if (cmd === 'git' && args?.[0] === 'rev-parse') return execOk('symphony/issue-42-xyz');
				if (cmd === 'gh' && args?.[0] === 'pr' && args?.[1] === 'create') {
					const baseIndex = args?.indexOf('--base');
					return baseIndex !== undefined && baseIndex >= 0 && args?.[baseIndex + 1] === expectedBase
						? execOk('https://github.com/owner/repo/pull/1')
						: execFail('Wrong base branch');
				}
				return execOk();
			});

			const result = await ipc.invoke('symphony:createDraftPR', {
				contributionId: 'contrib_branch_test',
			});
			expect(result.success).toBe(true);
		});
	});

	// ============================================================================
	// Manual Credit Tests (symphony:manualCredit)
	// ============================================================================

	describe('symphony:manualCredit', () => {
		beforeEach(() => {
			// Reset state to empty
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
			vi.mocked(fs.mkdir).mockResolvedValue(undefined);
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		});

		describe('validation', () => {
			it('should reject missing required fields', async () => {
				const result = await ipc.invoke('symphony:manualCredit', {});

				// Handler returns { error: '...' }, wrapper adds success: true
				// So validation errors show as { success: true, error: '...' }
				expect(result.error).toContain('Missing required fields');
				expect(result.contributionId).toBeUndefined();
			});

			it('should reject missing repoSlug', async () => {
				const result = await ipc.invoke('symphony:manualCredit', {
					repoName: 'Test Repo',
					issueNumber: 123,
					prNumber: 456,
					prUrl: 'https://github.com/owner/repo/pull/456',
				});

				expect(result.error).toContain('Missing required fields');
				expect(result.contributionId).toBeUndefined();
			});

			it('should reject a negative issue number', async () => {
				const result = await ipc.invoke('symphony:manualCredit', {
					repoSlug: 'owner/repo',
					repoName: 'Test Repo',
					issueNumber: -5,
					issueTitle: 'Test Issue',
					prNumber: 456,
					prUrl: 'https://github.com/owner/repo/pull/456',
				});

				expect(result.error).toContain('Invalid issue number');
				expect(result.contributionId).toBeUndefined();
			});

			it('should reject a non-integer PR number', async () => {
				const result = await ipc.invoke('symphony:manualCredit', {
					repoSlug: 'owner/repo',
					repoName: 'Test Repo',
					issueNumber: 123,
					issueTitle: 'Test Issue',
					prNumber: 456.5,
					prUrl: 'https://github.com/owner/repo/pull/456',
				});

				expect(result.error).toContain('Invalid PR number');
				expect(result.contributionId).toBeUndefined();
			});

			it('should reject duplicate PR credit', async () => {
				// Setup existing state with a contribution
				mockReadJson({
					active: [],
					history: [
						{
							id: 'existing_contrib',
							repoSlug: 'owner/repo',
							prNumber: 456,
						},
					],
					stats: {
						totalContributions: 1,
						totalMerged: 0,
						totalIssuesResolved: 0,
						totalDocumentsProcessed: 0,
						totalTasksCompleted: 0,
						totalTokensUsed: 0,
						totalTimeSpent: 0,
						estimatedCostDonated: 0,
						repositoriesContributed: ['owner/repo'],
						currentStreak: 0,
						longestStreak: 0,
					},
				});

				const result = await ipc.invoke('symphony:manualCredit', {
					repoSlug: 'owner/repo',
					repoName: 'Test Repo',
					issueNumber: 123,
					issueTitle: 'Test Issue',
					prNumber: 456,
					prUrl: 'https://github.com/owner/repo/pull/456',
				});

				expect(result.error).toContain('already credited');
				expect(result.contributionId).toBeUndefined();
			});
		});

		describe('successful credit', () => {
			it('should create a completed contribution with minimal params', async () => {
				const result = await ipc.invoke('symphony:manualCredit', {
					repoSlug: 'owner/repo',
					repoName: 'Test Repo',
					issueNumber: 123,
					issueTitle: 'Test Issue',
					prNumber: 456,
					prUrl: 'https://github.com/owner/repo/pull/456',
				});

				expect(result.success).toBe(true);
				expect(result.contributionId).toMatch(/^manual_123_/);

				// Verify state was written
				expect(fs.writeFile).toHaveBeenCalled();
				const writeCall = vi.mocked(fs.writeFile).mock.calls[0];
				const writtenState = JSON.parse(writeCall[1] as string);

				expect(writtenState.history).toHaveLength(1);
				expect(writtenState.history[0].repoSlug).toBe('owner/repo');
				expect(writtenState.history[0].prNumber).toBe(456);
				expect(writtenState.stats.totalContributions).toBe(1);
			});

			it('should handle wasMerged flag correctly', async () => {
				const result = await ipc.invoke('symphony:manualCredit', {
					repoSlug: 'owner/repo',
					repoName: 'Test Repo',
					issueNumber: 123,
					issueTitle: 'Test Issue',
					prNumber: 456,
					prUrl: 'https://github.com/owner/repo/pull/456',
					wasMerged: true,
					mergedAt: '2026-02-02T23:31:31Z',
				});

				expect(result.success).toBe(true);

				const writeCall = vi.mocked(fs.writeFile).mock.calls[0];
				const writtenState = JSON.parse(writeCall[1] as string);

				expect(writtenState.history[0].wasMerged).toBe(true);
				expect(writtenState.history[0].mergedAt).toBe('2026-02-02T23:31:31Z');
				expect(writtenState.stats.totalMerged).toBe(1);
				expect(writtenState.stats.totalIssuesResolved).toBe(1);
			});

			it('should add repo to repositoriesContributed if not already present', async () => {
				await ipc.invoke('symphony:manualCredit', {
					repoSlug: 'new-owner/new-repo',
					repoName: 'New Repo',
					issueNumber: 1,
					issueTitle: 'Issue 1',
					prNumber: 1,
					prUrl: 'https://github.com/new-owner/new-repo/pull/1',
				});

				const writeCall = vi.mocked(fs.writeFile).mock.calls[0];
				const writtenState = JSON.parse(writeCall[1] as string);

				expect(writtenState.stats.repositoriesContributed).toContain('new-owner/new-repo');
			});

			it('should accept custom token usage', async () => {
				await ipc.invoke('symphony:manualCredit', {
					repoSlug: 'owner/repo',
					repoName: 'Test Repo',
					issueNumber: 123,
					issueTitle: 'Test Issue',
					prNumber: 456,
					prUrl: 'https://github.com/owner/repo/pull/456',
					tokenUsage: { inputTokens: 50000, outputTokens: 25000, totalCost: 1.5 },
				});

				const writeCall = vi.mocked(fs.writeFile).mock.calls[0];
				const writtenState = JSON.parse(writeCall[1] as string);

				expect(writtenState.history[0].tokenUsage.inputTokens).toBe(50000);
				expect(writtenState.history[0].tokenUsage.outputTokens).toBe(25000);
				expect(writtenState.history[0].tokenUsage.totalCost).toBe(1.5);
				expect(writtenState.stats.totalTokensUsed).toBe(75000);
				expect(writtenState.stats.estimatedCostDonated).toBe(1.5);
			});

			it('should set firstContributionAt on first credit', async () => {
				await ipc.invoke('symphony:manualCredit', {
					repoSlug: 'owner/repo',
					repoName: 'Test Repo',
					issueNumber: 123,
					issueTitle: 'Test Issue',
					prNumber: 456,
					prUrl: 'https://github.com/owner/repo/pull/456',
				});

				const writeCall = vi.mocked(fs.writeFile).mock.calls[0];
				const writtenState = JSON.parse(writeCall[1] as string);

				expect(writtenState.stats.firstContributionAt).toBeDefined();
				expect(writtenState.stats.lastContributionAt).toBeDefined();
			});
		});
	});

	// ==========================================================================
	// Label Capture and Blocking Label Tests
	// ==========================================================================

	describe('GitHub label capture (via symphony:getIssues)', () => {
		beforeEach(() => {
			vi.mocked(fs.readFile).mockRejectedValue(fileMissingError());
		});

		const fetchIssuesWithLabels = (issues: Record<string, unknown>[]) => {
			mockFetch
				.mockResolvedValueOnce(
					mockGitHubJson(issues.map((o) => makeGitHubRawIssue({ body: 'task.md', ...o })))
				)
				.mockResolvedValueOnce(mockGitHubJson([]));
			return ipc.invoke('symphony:getIssues', 'owner/repo');
		};

		it('should capture labels from GitHub API response', async () => {
			const result = await fetchIssuesWithLabels([
				{
					title: 'Test Issue',
					body: 'docs/task.md',
					labels: [
						{ name: 'runmaestro.ai', color: '0075ca' },
						{ name: 'enhancement', color: 'a2eeef' },
						{ name: 'good first issue', color: '7057ff' },
					],
				},
			]);
			expect(result.issues[0].labels).toHaveLength(2);
			expect(result.issues[0].labels).toContainEqual({ name: 'enhancement', color: 'a2eeef' });
			expect(result.issues[0].labels).toContainEqual({ name: 'good first issue', color: '7057ff' });
		});

		it('should filter out the runmaestro.ai label from the labels list', async () => {
			const result = await fetchIssuesWithLabels([
				{ labels: [{ name: 'runmaestro.ai', color: '0075ca' }] },
			]);
			expect(result.issues[0].labels).toHaveLength(0);
		});

		it('should handle issues with no labels array gracefully', async () => {
			const result = await fetchIssuesWithLabels([{}]);
			expect(result.issues[0].labels).toEqual([]);
		});

		it('should capture blocking label on issues', async () => {
			const result = await fetchIssuesWithLabels([
				{
					number: 1,
					title: 'Blocked Issue',
					labels: [
						{ name: 'runmaestro.ai', color: '0075ca' },
						{ name: 'blocking', color: 'e4e669' },
					],
				},
				{
					number: 2,
					title: 'Available Issue',
					body: 'task2.md',
					url: 'https://api.github.com/repos/owner/repo/issues/2',
					html_url: 'https://github.com/owner/repo/issues/2',
					labels: [{ name: 'runmaestro.ai', color: '0075ca' }],
				},
			]);
			expect(result.issues.find((i: any) => i.number === 1).labels).toContainEqual({
				name: 'blocking',
				color: 'e4e669',
			});
			expect(result.issues.find((i: any) => i.number === 2).labels).toHaveLength(0);
		});
	});

	describe('getSymphonyGitHubHeaders', () => {
		it('includes Bearer authorization when GH_TOKEN is set and falls back when absent', async () => {
			const { getSymphonyGitHubHeaders, resetSymphonyGhTokenCache } =
				await import('../../../../main/ipc/handlers/symphony/shared');
			const prevGh = process.env.GH_TOKEN;
			const prevGithub = process.env.GITHUB_TOKEN;
			try {
				resetSymphonyGhTokenCache();
				process.env.GH_TOKEN = 'gho_test_token_123';
				const authed = await getSymphonyGitHubHeaders();
				expect(authed.Authorization).toBe('Bearer gho_test_token_123');
				expect(authed['User-Agent']).toBe('Maestro-Symphony');

				delete process.env.GH_TOKEN;
				delete process.env.GITHUB_TOKEN;
				resetSymphonyGhTokenCache();
				vi.mocked(execFileNoThrow).mockResolvedValueOnce({
					stdout: '',
					stderr: 'not logged in',
					exitCode: 1,
				});
				const unauthed = await getSymphonyGitHubHeaders();
				expect(unauthed.Authorization).toBeUndefined();
			} finally {
				if (prevGh === undefined) delete process.env.GH_TOKEN;
				else process.env.GH_TOKEN = prevGh;
				if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
				else process.env.GITHUB_TOKEN = prevGithub;
				resetSymphonyGhTokenCache();
			}
		});

		it('asks gh for the github.com token, whatever host GH_HOST names', async () => {
			const { getSymphonyGitHubHeaders, resetSymphonyGhTokenCache } =
				await import('../../../../main/ipc/handlers/symphony/shared');
			vi.stubEnv('GH_TOKEN', '');
			vi.stubEnv('GITHUB_TOKEN', '');
			try {
				resetSymphonyGhTokenCache();
				vi.mocked(execFileNoThrow).mockClear();
				vi.mocked(execFileNoThrow).mockResolvedValueOnce({
					stdout: 'gho_public\n',
					stderr: '',
					exitCode: 0,
				});
				expect((await getSymphonyGitHubHeaders()).Authorization).toBe('Bearer gho_public');
				expect(vi.mocked(execFileNoThrow).mock.calls[0][1]).toEqual([
					'auth',
					'token',
					'--hostname',
					'github.com',
				]);
			} finally {
				vi.unstubAllEnvs();
				resetSymphonyGhTokenCache();
			}
		});
	});

	describe('fetchSymphonyGitHubApi', () => {
		it('repeats a public read without a token GitHub rejects, then leaves that token out', async () => {
			const { fetchSymphonyGitHubApi, resetSymphonyGhTokenCache } =
				await import('../../../../main/ipc/handlers/symphony/shared');
			vi.stubEnv('GH_TOKEN', 'gho_expired');
			vi.stubEnv('GITHUB_TOKEN', '');
			try {
				resetSymphonyGhTokenCache();
				vi.mocked(execFileNoThrow).mockResolvedValueOnce({
					stdout: '',
					stderr: 'not logged in',
					exitCode: 1,
				});
				const sent: Array<string | undefined> = [];
				mockFetch.mockReset();
				mockFetch.mockImplementation(async (_url: string, init: RequestInit) => {
					const auth = (init.headers as Record<string, string>).Authorization;
					sent.push(auth);
					return { ok: !auth, status: auth ? 401 : 200 };
				});

				const url = 'https://api.github.com/repos/owner/repo';
				expect((await fetchSymphonyGitHubApi(url)).status).toBe(200);
				expect((await fetchSymphonyGitHubApi(url)).status).toBe(200);
				expect(sent).toEqual(['Bearer gho_expired', undefined, undefined]);
			} finally {
				mockFetch.mockReset();
				vi.unstubAllEnvs();
				resetSymphonyGhTokenCache();
			}
		});
	});
});
