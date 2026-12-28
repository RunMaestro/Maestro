/**
 * Tests for the Cue GitHub poller provider.
 *
 * Tests cover:
 * - gh CLI availability check
 * - Repo auto-detection
 * - PR and issue polling with event emission
 * - Seen-item tracking and first-run seeding
 * - CueEvent payload shapes
 * - Body truncation
 * - Cleanup and timer management
 * - Error handling
 *
 * Note: The poller uses execFile (not exec) to avoid shell injection.
 * The mock here simulates execFile's callback-based API via promisify.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Hoisted mock references (vi.hoisted runs before vi.mock hoisting)
const {
	mockExecFile,
	mockIsCueDbReady,
	mockIsGitHubItemSeen,
	mockMarkGitHubItemSeen,
	mockHasAnyGitHubSeen,
	mockPruneGitHubSeen,
	mockPruneSusFactorBlocks,
	mockGetGitHubItemState,
	mockRecordGitHubRetrigger,
	mockSetGitHubItemRevision,
	mockCaptureException,
} = vi.hoisted(() => ({
	mockExecFile: vi.fn(),
	mockIsCueDbReady: vi.fn<() => boolean>().mockReturnValue(true),
	mockIsGitHubItemSeen: vi.fn<(subId: string, key: string) => boolean>().mockReturnValue(false),
	mockMarkGitHubItemSeen: vi.fn<(subId: string, key: string, lastRevision?: string) => void>(),
	mockHasAnyGitHubSeen: vi.fn<(subId: string) => boolean>().mockReturnValue(true),
	mockPruneGitHubSeen: vi.fn<(olderThanMs: number) => void>(),
	mockPruneSusFactorBlocks: vi.fn<(olderThanMs: number) => void>(),
	mockGetGitHubItemState: vi
		.fn<(subId: string, key: string) => { lastRevision: string | null; fireCount: number } | null>()
		.mockReturnValue(null),
	mockRecordGitHubRetrigger: vi.fn<(subId: string, key: string, newRevision: string) => void>(),
	mockSetGitHubItemRevision: vi.fn<(subId: string, key: string, revision: string) => void>(),
	mockCaptureException: vi.fn(),
}));

vi.mock('../../../main/utils/sentry', () => ({
	captureException: (err: unknown, extra?: unknown) => {
		mockCaptureException(err, extra);
		return Promise.resolve();
	},
}));

// Mock crypto.randomUUID
let uuidCounter = 0;
vi.mock('crypto', () => ({
	randomUUID: vi.fn(() => `test-uuid-${++uuidCounter}`),
}));

// Mock child_process.execFile (safe - no shell injection via execFile)
vi.mock('child_process', () => ({
	default: { execFile: mockExecFile },
	execFile: mockExecFile,
}));

// Mock cliDetection - resolveGhPath returns 'gh', getExpandedEnv returns process.env
vi.mock('../../../main/utils/cliDetection', () => ({
	resolveGhPath: vi.fn().mockResolvedValue('gh'),
	getExpandedEnv: vi.fn().mockReturnValue(process.env),
}));

// Mock cue-db functions
vi.mock('../../../main/cue/cue-db', () => ({
	isCueDbReady: () => mockIsCueDbReady(),
	isGitHubItemSeen: (subId: string, key: string) => mockIsGitHubItemSeen(subId, key),
	markGitHubItemSeen: (subId: string, key: string, lastRevision?: string) =>
		mockMarkGitHubItemSeen(subId, key, lastRevision),
	hasAnyGitHubSeen: (subId: string) => mockHasAnyGitHubSeen(subId),
	pruneGitHubSeen: (olderThanMs: number) => mockPruneGitHubSeen(olderThanMs),
	pruneSusFactorBlocks: (olderThanMs: number) => mockPruneSusFactorBlocks(olderThanMs),
	getGitHubItemState: (subId: string, key: string) => mockGetGitHubItemState(subId, key),
	recordGitHubRetrigger: (subId: string, key: string, newRevision: string) =>
		mockRecordGitHubRetrigger(subId, key, newRevision),
	setGitHubItemRevision: (subId: string, key: string, revision: string) =>
		mockSetGitHubItemRevision(subId, key, revision),
}));

import {
	reserveLabelEvent,
	resetGitHubChangeReservationsForTests,
} from '../../../main/cue/cue-github-items';
import type { CueEmitOutcome } from '../../../main/cue/triggers/cue-guarded-emit';
import type { CueEvent } from '../../../main/cue/cue-types';
import {
	createCueGitHubPoller,
	isGitHubConnectivityError,
	isGitHubAuthError,
	isGitHubRateLimitError,
	GITHUB_RATE_LIMIT_MAX_BACKOFF_MS,
	type CueGitHubPollerConfig,
} from '../../../main/cue/cue-github-poller';

// Helper: make mockExecFile (callback-style) resolve/reject
function setupExecFile(responses: Record<string, string>) {
	mockExecFile.mockImplementation(
		(
			cmd: string,
			args: string[],
			_opts: unknown,
			cb: (err: Error | null, stdout: string, stderr: string) => void
		) => {
			const key = `${cmd} ${args.join(' ')}`;
			for (const [pattern, stdout] of Object.entries(responses)) {
				if (key.includes(pattern)) {
					cb(null, stdout, '');
					return;
				}
			}
			cb(new Error(`Command not found: ${key}`), '', '');
		}
	);
}

function setupExecFileReject(pattern: string, errorMsg: string) {
	mockExecFile.mockImplementation(
		(
			cmd: string,
			args: string[],
			_opts: unknown,
			cb: (err: Error | null, stdout: string, stderr: string) => void
		) => {
			const key = `${cmd} ${args.join(' ')}`;
			if (key.includes(pattern)) {
				cb(new Error(errorMsg), '', '');
				return;
			}
			cb(null, '', '');
		}
	);
}

const samplePRs = [
	{
		number: 1,
		title: 'Add feature',
		author: { login: 'alice' },
		url: 'https://github.com/owner/repo/pull/1',
		body: 'Feature description',
		state: 'OPEN',
		isDraft: false,
		labels: [{ name: 'enhancement' }],
		headRefName: 'feature-branch',
		baseRefName: 'main',
		createdAt: '2026-03-01T00:00:00Z',
		updatedAt: '2026-03-02T00:00:00Z',
	},
	{
		number: 2,
		title: 'Fix bug',
		author: { login: 'bob' },
		url: 'https://github.com/owner/repo/pull/2',
		body: 'Bug fix',
		state: 'OPEN',
		isDraft: true,
		labels: [{ name: 'bug' }, { name: 'urgent' }],
		headRefName: 'fix-branch',
		baseRefName: 'main',
		createdAt: '2026-03-01T12:00:00Z',
		updatedAt: '2026-03-02T12:00:00Z',
	},
	{
		number: 3,
		title: 'Docs update',
		author: { login: 'charlie' },
		url: 'https://github.com/owner/repo/pull/3',
		body: null,
		state: 'OPEN',
		isDraft: false,
		labels: [],
		headRefName: 'docs',
		baseRefName: 'main',
		createdAt: '2026-03-02T00:00:00Z',
		updatedAt: '2026-03-03T00:00:00Z',
	},
];

const sampleIssues = [
	{
		number: 10,
		title: 'Bug report',
		author: { login: 'dave' },
		url: 'https://github.com/owner/repo/issues/10',
		body: 'Something is broken',
		state: 'OPEN',
		labels: [{ name: 'bug' }],
		assignees: [{ login: 'alice' }, { login: 'bob' }],
		createdAt: '2026-03-01T00:00:00Z',
		updatedAt: '2026-03-02T00:00:00Z',
	},
	{
		number: 11,
		title: 'Feature request',
		author: { login: 'eve' },
		url: 'https://github.com/owner/repo/issues/11',
		body: 'Please add this',
		state: 'OPEN',
		labels: [],
		assignees: [],
		createdAt: '2026-03-02T00:00:00Z',
		updatedAt: '2026-03-03T00:00:00Z',
	},
];

function makeConfig(overrides: Partial<CueGitHubPollerConfig> = {}): CueGitHubPollerConfig {
	return {
		eventType: 'github.pull_request',
		repo: 'owner/repo',
		pollMinutes: 5,
		projectRoot: '/projects/test',
		// Every event reaches the run manager at once (no SusFactor scoring).
		onEvent: vi.fn((_event: unknown, onOutcome: (outcome: 'emitted') => void) =>
			onOutcome('emitted')
		),
		onLog: vi.fn(),
		triggerName: 'test-trigger',
		subscriptionId: 'session-1:test-sub',
		...overrides,
	};
}

describe('cue-github-poller', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		uuidCounter = 0;
		mockIsCueDbReady.mockReturnValue(true);
		mockIsGitHubItemSeen.mockReturnValue(false);
		mockHasAnyGitHubSeen.mockReturnValue(true); // not first run by default
		mockGetGitHubItemState.mockReturnValue(null);
	});

	it('skips polling while Cue DB is not ready', async () => {
		mockIsCueDbReady.mockReturnValue(false);
		const config = makeConfig();
		setupExecFile({
			'--version': '2.0.0',
			'pr list': JSON.stringify(samplePRs),
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		expect(config.onLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('Cue database not ready')
		);
		expect(mockExecFile).not.toHaveBeenCalled();
		expect(config.onEvent).not.toHaveBeenCalled();

		cleanup();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('gh CLI not available - warning logged, no events fired, no crash', async () => {
		const config = makeConfig();
		setupExecFileReject('--version', 'gh not found');

		const cleanup = createCueGitHubPoller(config);

		// Advance past initial 2s delay
		await vi.advanceTimersByTimeAsync(2000);

		expect(config.onLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('GitHub CLI (gh) not found')
		);
		expect(config.onEvent).not.toHaveBeenCalled();

		cleanup();
	});

	it('runs one poll at a time: a pollNow during a poll runs one more afterwards', async () => {
		// Webhooks call pollNow; two polls side by side could fire the same items.
		let inFlight = 0;
		let maxInFlight = 0;
		let prLists = 0;
		mockExecFile.mockImplementation(
			(
				cmd: string,
				args: string[],
				_opts: unknown,
				cb: (err: Error | null, stdout: string, stderr: string) => void
			) => {
				const key = `${cmd} ${args.join(' ')}`;
				if (key.includes('--version')) return cb(null, '2.0.0', '');
				if (key.includes('pr list')) {
					prLists++;
					inFlight++;
					maxInFlight = Math.max(maxInFlight, inFlight);
					setTimeout(() => {
						inFlight--;
						cb(null, '[]', '');
					}, 1000);
					return;
				}
				cb(new Error(`Command not found: ${key}`), '', '');
			}
		);
		let handle: { pollNow: () => void } | undefined;
		const cleanup = createCueGitHubPoller(makeConfig({ onReady: (h) => (handle = h) }));
		await vi.advanceTimersByTimeAsync(2000); // the first poll is waiting on gh

		handle!.pollNow();
		handle!.pollNow();
		await vi.advanceTimersByTimeAsync(3000);

		expect(maxInFlight).toBe(1);
		expect(prLists).toBe(2);
		cleanup();
	});

	it('gh that runs but exits non-zero is reported to the user, not to Sentry (MAESTRO-15J)', async () => {
		const config = makeConfig();
		mockExecFile.mockImplementation(
			(
				cmd: string,
				args: string[],
				_opts: unknown,
				cb: (err: Error | null, stdout: string, stderr: string) => void
			) => {
				if (args.includes('--version')) {
					// execFile's shape for a process that exited non-zero: the
					// exit status lands on `code` as a number, stderr in the message.
					const err = Object.assign(
						new Error(
							`Command failed: ${cmd} --version\nNo version is set for command gh\nConsider adding one of the following versions`
						),
						{ code: 126 }
					);
					cb(err, '', '');
					return;
				}
				cb(null, '', '');
			}
		);

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		expect(config.onLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('exited with code 126')
		);
		expect(config.onLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('No version is set for command gh')
		);
		expect(mockCaptureException).not.toHaveBeenCalled();
		expect(config.onEvent).not.toHaveBeenCalled();

		cleanup();
	});

	it('gh lookup failing with a non-exit error still reaches Sentry', async () => {
		const config = makeConfig();
		mockExecFile.mockImplementation(
			(
				_cmd: string,
				args: string[],
				_opts: unknown,
				cb: (err: Error | null, stdout: string, stderr: string) => void
			) => {
				if (args.includes('--version')) {
					cb(Object.assign(new Error('spawn gh EACCES'), { code: 'EACCES' }), '', '');
					return;
				}
				cb(null, '', '');
			}
		);

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		expect(mockCaptureException).toHaveBeenCalledWith(
			expect.any(Error),
			expect.objectContaining({ operation: 'cue:github:resolveGh' })
		);

		cleanup();
	});

	it('repo auto-detection - resolves from gh repo view', async () => {
		const config = makeConfig({ repo: undefined });
		setupExecFile({
			'--version': '2.0.0',
			'repo view': 'auto-owner/auto-repo\n',
			'pr list': JSON.stringify(samplePRs),
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		// Should have auto-detected repo and used it in pr list
		expect(mockExecFile).toHaveBeenCalledWith(
			'gh',
			expect.arrayContaining(['repo', 'view']),
			expect.anything(),
			expect.any(Function)
		);

		cleanup();
	});

	it('repo auto-detection failure - warning logged, poll skipped', async () => {
		const config = makeConfig({ repo: undefined });
		setupExecFile({ '--version': '2.0.0' });
		// repo view will hit the default reject

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		expect(config.onLog).toHaveBeenCalledWith(
			'warn',
			expect.stringContaining('Could not auto-detect repo')
		);
		expect(config.onEvent).not.toHaveBeenCalled();

		cleanup();
	});

	it('PR polling - new items fire events', async () => {
		const config = makeConfig();
		setupExecFile({
			'--version': '2.0.0',
			'pr list': JSON.stringify(samplePRs),
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		expect(config.onEvent).toHaveBeenCalledTimes(3);

		cleanup();
	});

	it('PR polling - seen items are skipped', async () => {
		mockIsGitHubItemSeen.mockImplementation(((_subId: string, itemKey: string) => {
			return itemKey === 'pr:owner/repo:2'; // PR #2 already seen
		}) as (subId: string, key: string) => boolean);

		const config = makeConfig();
		setupExecFile({
			'--version': '2.0.0',
			'pr list': JSON.stringify(samplePRs),
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		expect(config.onEvent).toHaveBeenCalledTimes(2);

		cleanup();
	});

	it('PR polling - marks items as seen with correct keys', async () => {
		const config = makeConfig();
		setupExecFile({
			'--version': '2.0.0',
			'pr list': JSON.stringify(samplePRs),
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		expect(mockMarkGitHubItemSeen).toHaveBeenCalledWith(
			'session-1:test-sub',
			'pr:owner/repo:1',
			'2026-03-02T00:00:00Z'
		);
		expect(mockMarkGitHubItemSeen).toHaveBeenCalledWith(
			'session-1:test-sub',
			'pr:owner/repo:2',
			'2026-03-02T12:00:00Z'
		);
		expect(mockMarkGitHubItemSeen).toHaveBeenCalledWith(
			'session-1:test-sub',
			'pr:owner/repo:3',
			'2026-03-03T00:00:00Z'
		);

		cleanup();
	});

	it('issue polling - new items fire events with assignees', async () => {
		const config = makeConfig({ eventType: 'github.issue' });
		setupExecFile({
			'--version': '2.0.0',
			'issue list': JSON.stringify(sampleIssues),
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		expect(config.onEvent).toHaveBeenCalledTimes(2);
		const event = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls[0][0];
		expect(event.payload.assignees).toBe('alice,bob');

		cleanup();
	});

	it('CueEvent payload shape for PRs', async () => {
		const config = makeConfig();
		setupExecFile({
			'--version': '2.0.0',
			'pr list': JSON.stringify([samplePRs[0]]),
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		const event = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls[0][0];
		expect(event.type).toBe('github.pull_request');
		expect(event.triggerName).toBe('test-trigger');
		expect(event.payload).toEqual({
			type: 'pull_request',
			number: 1,
			title: 'Add feature',
			author: 'alice',
			url: 'https://github.com/owner/repo/pull/1',
			body: 'Feature description',
			state: 'open',
			draft: false,
			labels: 'enhancement',
			head_branch: 'feature-branch',
			base_branch: 'main',
			repo: 'owner/repo',
			created_at: '2026-03-01T00:00:00Z',
			updated_at: '2026-03-02T00:00:00Z',
			merged_at: '',
			is_retrigger: false,
			retrigger_count: 0,
			new_comments: [],
		});

		cleanup();
	});

	it('CueEvent payload shape for issues', async () => {
		const config = makeConfig({ eventType: 'github.issue' });
		setupExecFile({
			'--version': '2.0.0',
			'issue list': JSON.stringify([sampleIssues[0]]),
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		const event = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls[0][0];
		expect(event.type).toBe('github.issue');
		expect(event.payload).toEqual({
			type: 'issue',
			number: 10,
			title: 'Bug report',
			author: 'dave',
			url: 'https://github.com/owner/repo/issues/10',
			body: 'Something is broken',
			state: 'open',
			labels: 'bug',
			assignees: 'alice,bob',
			repo: 'owner/repo',
			created_at: '2026-03-01T00:00:00Z',
			updated_at: '2026-03-02T00:00:00Z',
			is_retrigger: false,
			retrigger_count: 0,
			new_comments: [],
		});

		cleanup();
	});

	it('body truncation - body exceeding 5000 chars is truncated', async () => {
		const longBody = 'x'.repeat(6000);
		const config = makeConfig();
		setupExecFile({
			'--version': '2.0.0',
			'pr list': JSON.stringify([{ ...samplePRs[0], body: longBody }]),
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		const event = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls[0][0];
		expect(event.payload.body).toHaveLength(5000);

		cleanup();
	});

	it('first-run seeding - no events on first poll', async () => {
		mockHasAnyGitHubSeen.mockReturnValue(false); // first run

		const config = makeConfig();
		setupExecFile({
			'--version': '2.0.0',
			'pr list': JSON.stringify(samplePRs),
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		expect(config.onEvent).not.toHaveBeenCalled();
		// One row per existing item, plus the seed marker.
		expect(mockMarkGitHubItemSeen.mock.calls.map((c) => c[1])).toEqual([
			'pr:owner/repo:1',
			'pr:owner/repo:2',
			'pr:owner/repo:3',
			'__seed_marker__',
		]);
		expect(config.onLog).toHaveBeenCalledWith(
			'info',
			expect.stringContaining('seeded 3 existing pull_request(s)')
		);

		cleanup();
	});

	it('second poll fires events after seeding', async () => {
		// First poll: seeding (no seen records)
		mockHasAnyGitHubSeen.mockReturnValueOnce(false);
		// Second poll: has seen records now
		mockHasAnyGitHubSeen.mockReturnValue(true);

		const newPR = {
			...samplePRs[0],
			number: 99,
			title: 'New PR',
		};

		const config = makeConfig({ pollMinutes: 1 });

		let callCount = 0;
		mockExecFile.mockImplementation(
			(
				cmd: string,
				args: string[],
				_opts: unknown,
				cb: (err: Error | null, stdout: string, stderr: string) => void
			) => {
				const key = `${cmd} ${args.join(' ')}`;
				if (key.includes('--version')) {
					cb(null, '2.0.0', '');
				} else if (key.includes('pr list')) {
					callCount++;
					if (callCount === 1) {
						cb(null, JSON.stringify(samplePRs), '');
					} else {
						cb(null, JSON.stringify([newPR]), '');
					}
				} else {
					cb(new Error('not found'), '', '');
				}
			}
		);

		const cleanup = createCueGitHubPoller(config);

		// First poll at 2s
		await vi.advanceTimersByTimeAsync(2000);
		expect(config.onEvent).not.toHaveBeenCalled(); // seeded

		// Second poll at 2s + 1min
		await vi.advanceTimersByTimeAsync(60000);
		expect(config.onEvent).toHaveBeenCalledTimes(1);

		cleanup();
	});

	it('cleanup stops polling', async () => {
		const config = makeConfig({ pollMinutes: 1 });
		setupExecFile({
			'--version': '2.0.0',
			'pr list': JSON.stringify(samplePRs),
		});

		const cleanup = createCueGitHubPoller(config);

		// First poll
		await vi.advanceTimersByTimeAsync(2000);
		const callCountAfterFirst = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls.length;

		cleanup();

		// Advance past poll interval - no new polls should occur
		await vi.advanceTimersByTimeAsync(600000);
		expect((config.onEvent as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
			callCountAfterFirst
		);
	});

	it('initial poll delay - first poll at 2s, not immediately', async () => {
		const config = makeConfig();
		setupExecFile({
			'--version': '2.0.0',
			'pr list': JSON.stringify(samplePRs),
		});

		createCueGitHubPoller(config);

		// At 0ms, nothing should have happened
		expect(mockExecFile).not.toHaveBeenCalled();

		// At 1999ms, still nothing
		await vi.advanceTimersByTimeAsync(1999);
		expect(mockExecFile).not.toHaveBeenCalled();

		// At 2000ms, poll starts
		await vi.advanceTimersByTimeAsync(1);
		expect(mockExecFile).toHaveBeenCalled();
	});

	it('poll interval - subsequent polls at configured interval', async () => {
		const config = makeConfig({ pollMinutes: 2 });
		let pollCount = 0;
		mockExecFile.mockImplementation(
			(
				cmd: string,
				args: string[],
				_opts: unknown,
				cb: (err: Error | null, stdout: string, stderr: string) => void
			) => {
				const key = `${cmd} ${args.join(' ')}`;
				if (key.includes('--version')) {
					cb(null, '2.0.0', '');
				} else if (key.includes('pr list')) {
					pollCount++;
					cb(null, JSON.stringify([]), '');
				} else {
					cb(new Error('not found'), '', '');
				}
			}
		);

		const cleanup = createCueGitHubPoller(config);

		// Initial poll at 2s
		await vi.advanceTimersByTimeAsync(2000);
		expect(pollCount).toBe(1);

		// Second poll at 2s + 2min
		await vi.advanceTimersByTimeAsync(120000);
		expect(pollCount).toBe(2);

		// Third poll at 2s + 4min
		await vi.advanceTimersByTimeAsync(120000);
		expect(pollCount).toBe(3);

		cleanup();
	});

	it('gh parse error - invalid JSON from gh, error logged, no crash', async () => {
		const config = makeConfig();
		setupExecFile({
			'--version': '2.0.0',
			'pr list': 'not valid json{{{',
		});

		const cleanup = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		expect(config.onLog).toHaveBeenCalledWith('warn', expect.stringContaining('malformed JSON'));
		expect(config.onEvent).not.toHaveBeenCalled();

		cleanup();
	});

	it('stopped during iteration - remaining items skipped', async () => {
		const config = makeConfig();

		// Track onEvent calls to call cleanup mid-iteration
		let cleanupFn: (() => void) | null = null;
		let eventCallCount = 0;
		const originalOnEvent = vi.fn((_event: unknown, onOutcome: (outcome: 'emitted') => void) => {
			onOutcome('emitted');
			eventCallCount++;
			if (eventCallCount === 1 && cleanupFn) {
				cleanupFn(); // Stop after first event
			}
		});
		config.onEvent = originalOnEvent;

		setupExecFile({
			'--version': '2.0.0',
			'pr list': JSON.stringify(samplePRs),
		});

		cleanupFn = createCueGitHubPoller(config);
		await vi.advanceTimersByTimeAsync(2000);

		// Should have fired 1 event then stopped (remaining 2 skipped)
		expect(eventCallCount).toBe(1);
	});

	describe('first poll error resilience (Fix 3)', () => {
		it('places seed marker when first poll fails', async () => {
			const config = makeConfig();

			// First call (--version) succeeds, but pr list fails
			let callCount = 0;
			mockExecFile.mockImplementation(
				(
					cmd: string,
					args: string[],
					_opts: unknown,
					cb: (err: Error | null, stdout: string, stderr: string) => void
				) => {
					const key = `${cmd} ${args.join(' ')}`;
					if (key.includes('--version')) {
						cb(null, '2.0.0', '');
					} else if (key.includes('pr list')) {
						callCount++;
						cb(new Error('Network timeout'), '', '');
					} else {
						cb(new Error('not found'), '', '');
					}
				}
			);

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);

			// Seed marker doesn't carry a meaningful revision - the poller passes
			// the raw item-key API which leaves lastRevision undefined.
			expect(mockMarkGitHubItemSeen).toHaveBeenCalledWith(
				'session-1:test-sub',
				'__seed_marker__',
				undefined
			);
			expect(config.onLog).toHaveBeenCalledWith('info', expect.stringContaining('seed marker set'));

			cleanup();
		});

		it('second poll after first-poll error fires events for new items', async () => {
			const config = makeConfig({ pollMinutes: 1 });

			// First poll: pr list fails
			// Second poll: pr list succeeds
			let prListCallCount = 0;
			mockExecFile.mockImplementation(
				(
					cmd: string,
					args: string[],
					_opts: unknown,
					cb: (err: Error | null, stdout: string, stderr: string) => void
				) => {
					const key = `${cmd} ${args.join(' ')}`;
					if (key.includes('--version')) {
						cb(null, '2.0.0', '');
					} else if (key.includes('pr list')) {
						prListCallCount++;
						if (prListCallCount === 1) {
							cb(new Error('Network timeout'), '', '');
						} else {
							cb(null, JSON.stringify([samplePRs[0]]), '');
						}
					} else {
						cb(new Error('not found'), '', '');
					}
				}
			);

			// After first poll error, seed marker is placed, so hasAnyGitHubSeen returns true
			// This means second poll treats items as NOT first-run and fires events
			mockHasAnyGitHubSeen.mockReturnValue(true);

			const cleanup = createCueGitHubPoller(config);

			// First poll at 2s - fails, seed marker placed
			await vi.advanceTimersByTimeAsync(2000);
			expect(config.onEvent).not.toHaveBeenCalled();

			// Second poll at 2s + 1min - succeeds, fires events
			await vi.advanceTimersByTimeAsync(60000);
			expect(config.onEvent).toHaveBeenCalledTimes(1);
			const event = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(event.payload.number).toBe(1);

			cleanup();
		});
	});

	describe('a first poll that finds nothing', () => {
		/**
		 * A real `cue_github_seen` table in miniature, so what one poll records
		 * decides whether the next poll is a first run.
		 */
		function useSeenTable(): Map<string, { lastRevision: string | null; fireCount: number }> {
			const rows = new Map<string, { lastRevision: string | null; fireCount: number }>();
			const rowKey = (subId: string, key: string) => `${subId}\u0000${key}`;
			mockHasAnyGitHubSeen.mockImplementation((subId) =>
				[...rows.keys()].some((k) => k.startsWith(`${subId}\u0000`))
			);
			mockMarkGitHubItemSeen.mockImplementation((subId, key, lastRevision) => {
				if (!rows.has(rowKey(subId, key))) {
					rows.set(rowKey(subId, key), { lastRevision: lastRevision ?? null, fireCount: 0 });
				}
			});
			mockIsGitHubItemSeen.mockImplementation((subId, key) => rows.has(rowKey(subId, key)));
			mockGetGitHubItemState.mockImplementation(
				(subId, key) => rows.get(rowKey(subId, key)) ?? null
			);
			mockSetGitHubItemRevision.mockImplementation((subId, key, revision) => {
				const row = rows.get(rowKey(subId, key));
				rows.set(rowKey(subId, key), { lastRevision: revision, fireCount: row?.fireCount ?? 0 });
			});
			return rows;
		}

		/** Answer `gh <verb> list` with each poll's next list, the last one repeating. */
		function serveLists(verb: 'pr list' | 'issue list', lists: unknown[][]) {
			let call = 0;
			mockExecFile.mockImplementation(
				(
					cmd: string,
					args: string[],
					_opts: unknown,
					cb: (err: Error | null, stdout: string, stderr: string) => void
				) => {
					const key = `${cmd} ${args.join(' ')}`;
					if (key.includes('--version')) return cb(null, '2.0.0', '');
					if (key.includes(verb)) {
						const list = lists[Math.min(call++, lists.length - 1)];
						return cb(null, JSON.stringify(list), '');
					}
					cb(new Error(`Command not found: ${key}`), '', '');
				}
			);
		}

		const firedNumbers = (config: CueGitHubPollerConfig) =>
			(config.onEvent as ReturnType<typeof vi.fn>).mock.calls.map(
				(c) => (c[0] as CueEvent).payload.number
			);

		it('fires the first pull request opened after an empty first poll, once', async () => {
			useSeenTable();
			const config = makeConfig({ pollMinutes: 1 });
			serveLists('pr list', [[], [samplePRs[0]]]);

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);
			expect(config.onEvent).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(60000);
			await vi.advanceTimersByTimeAsync(60000);
			expect(firedNumbers(config)).toEqual([1]);
			cleanup();
		});

		it('fires the first issue opened after an empty first poll, once', async () => {
			useSeenTable();
			const config = makeConfig({ eventType: 'github.issue', pollMinutes: 1 });
			serveLists('issue list', [[], [sampleIssues[0]]]);

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);
			expect(config.onEvent).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(60000);
			await vi.advanceTimersByTimeAsync(60000);
			expect(firedNumbers(config)).toEqual([10]);
			cleanup();
		});

		it('fires a merged pull request when the first poll had only unmerged closed ones', async () => {
			useSeenTable();
			const config = makeConfig({ ghState: 'merged', pollMinutes: 1 });
			const closed = { ...samplePRs[1], state: 'CLOSED', mergedAt: null };
			const merged = { ...samplePRs[0], state: 'MERGED', mergedAt: '2026-03-05T00:00:00Z' };
			serveLists('pr list', [[closed], [merged, closed]]);

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);
			await vi.advanceTimersByTimeAsync(60000);
			expect(firedNumbers(config)).toEqual([1]);
			cleanup();
		});

		it('still seeds the items a first poll finds, and fires only what comes after', async () => {
			const rows = useSeenTable();
			const config = makeConfig({ pollMinutes: 1 });
			serveLists('pr list', [
				[samplePRs[0], samplePRs[1]],
				[samplePRs[2], samplePRs[0], samplePRs[1]],
			]);

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);
			expect(config.onEvent).not.toHaveBeenCalled();
			expect(rows.has('session-1:test-sub\u0000pr:owner/repo:1')).toBe(true);
			expect(rows.has('session-1:test-sub\u0000pr:owner/repo:2')).toBe(true);

			await vi.advanceTimersByTimeAsync(60000);
			expect(firedNumbers(config)).toEqual([3]);
			cleanup();
		});

		it('fires the first label added after an empty first run of the label poller, once', async () => {
			useSeenTable();
			const config = makeConfig({ eventType: 'github.label', pollMinutes: 1 });
			const added = {
				id: 7000,
				created_at: '2026-03-04T00:00:00Z',
				label: 'ready',
				actor: 'alice',
				number: 42,
				title: 'Add feature',
				url: 'https://github.com/owner/repo/pull/42',
				body: '',
				state: 'open',
				labels: ['ready'],
				is_pr: true,
				merged: false,
				author: 'bob',
				item_created_at: '2026-03-01T00:00:00Z',
				item_updated_at: '2026-03-04T00:00:00Z',
			};
			let poll = 0;
			mockExecFile.mockImplementation(
				(
					cmd: string,
					args: string[],
					_opts: unknown,
					cb: (err: Error | null, stdout: string, stderr: string) => void
				) => {
					const key = `${cmd} ${args.join(' ')}`;
					if (key.includes('--version')) return cb(null, '2.0.0', '');
					if (key.includes('issues/events')) {
						if (key.includes('page=1')) poll++;
						const page = /[?&]page=(\d+)/.exec(key)?.[1];
						return cb(null, JSON.stringify(poll >= 2 && page === '1' ? [added] : []), '');
					}
					cb(new Error(`Command not found: ${key}`), '', '');
				}
			);

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);
			expect(mockSetGitHubItemRevision).toHaveBeenCalledWith(
				'session-1:test-sub',
				'__label_watermark__',
				'0'
			);
			expect(config.onEvent).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(60000);
			await vi.advanceTimersByTimeAsync(60000);
			expect(firedNumbers(config)).toEqual([42]);
			cleanup();
		});
	});

	describe('ghState parameter', () => {
		it('passes "closed" state to gh pr list when ghState is "closed"', async () => {
			const config = makeConfig({ ghState: 'closed' });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify([]),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);

			// Verify the gh command was called with --state closed
			const prListCall = mockExecFile.mock.calls.find((call: unknown[]) =>
				(call[1] as string[]).includes('pr')
			);
			expect(prListCall).toBeDefined();
			const args = prListCall![1] as string[];
			const stateIdx = args.indexOf('--state');
			expect(args[stateIdx + 1]).toBe('closed');

			cleanup();
		});

		it('queries closed PRs and filters by mergedAt when ghState is "merged"', async () => {
			const mergedPRs = [
				{
					number: 10,
					title: 'Merged PR',
					author: { login: 'alice' },
					url: 'https://github.com/owner/repo/pull/10',
					body: 'Already merged',
					state: 'CLOSED',
					isDraft: false,
					labels: [],
					headRefName: 'feature',
					baseRefName: 'main',
					createdAt: '2026-03-01T00:00:00Z',
					updatedAt: '2026-03-02T00:00:00Z',
					mergedAt: '2026-03-02T10:00:00Z',
				},
				{
					number: 11,
					title: 'Closed but not merged',
					author: { login: 'bob' },
					url: 'https://github.com/owner/repo/pull/11',
					body: 'Rejected',
					state: 'CLOSED',
					isDraft: false,
					labels: [],
					headRefName: 'bad-branch',
					baseRefName: 'main',
					createdAt: '2026-03-01T00:00:00Z',
					updatedAt: '2026-03-02T00:00:00Z',
					mergedAt: null,
				},
			];

			const config = makeConfig({ ghState: 'merged' });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify(mergedPRs),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);

			// Should only fire for the merged PR (number 10), not the closed one (number 11)
			expect(config.onEvent).toHaveBeenCalledTimes(1);
			const firedEvent = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(firedEvent.payload.number).toBe(10);
			expect(firedEvent.payload.state).toBe('merged');
			expect(firedEvent.payload.merged_at).toBe('2026-03-02T10:00:00Z');

			cleanup();
		});

		it('passes "all" state to gh issue list when ghState is "all"', async () => {
			const config = makeConfig({ eventType: 'github.issue', ghState: 'all' });
			setupExecFile({
				'--version': '2.0.0',
				'issue list': JSON.stringify([]),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);

			const issueListCall = mockExecFile.mock.calls.find((call: unknown[]) =>
				(call[1] as string[]).includes('issue')
			);
			expect(issueListCall).toBeDefined();
			const args = issueListCall![1] as string[];
			const stateIdx = args.indexOf('--state');
			expect(args[stateIdx + 1]).toBe('all');

			cleanup();
		});

		it('defaults to "open" state when ghState is not specified', async () => {
			const config = makeConfig(); // no ghState
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify([]),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);

			const prListCall = mockExecFile.mock.calls.find((call: unknown[]) =>
				(call[1] as string[]).includes('pr')
			);
			expect(prListCall).toBeDefined();
			const args = prListCall![1] as string[];
			const stateIdx = args.indexOf('--state');
			expect(args[stateIdx + 1]).toBe('open');

			cleanup();
		});
	});

	// ─── Phase 12C: rate-limit detection + backoff ─────────────────────────
	describe('rate limit detection (isGitHubRateLimitError)', () => {
		it('matches primary rate limit', () => {
			expect(isGitHubRateLimitError(new Error('API rate limit exceeded'))).toBe(true);
		});
		it('matches secondary rate limit', () => {
			expect(isGitHubRateLimitError(new Error('You have exceeded a secondary rate limit'))).toBe(
				true
			);
		});
		it('matches HTTP 403', () => {
			const err = Object.assign(new Error('fail'), {
				stderr: 'gh: HTTP 403: Forbidden (rate limited)',
			});
			expect(isGitHubRateLimitError(err)).toBe(true);
		});
		it('matches HTTP 429', () => {
			const err = Object.assign(new Error('fail'), { stderr: 'HTTP 429: Too Many Requests' });
			expect(isGitHubRateLimitError(err)).toBe(true);
		});
		it('is case insensitive', () => {
			expect(isGitHubRateLimitError(new Error('API RATE LIMIT EXCEEDED'))).toBe(true);
		});
		it('does NOT match generic network errors', () => {
			expect(isGitHubRateLimitError(new Error('ENOTFOUND api.github.com'))).toBe(false);
		});
		it('handles null/undefined safely', () => {
			expect(isGitHubRateLimitError(null)).toBe(false);
			expect(isGitHubRateLimitError(undefined)).toBe(false);
		});
	});

	describe('connectivity detection (isGitHubConnectivityError)', () => {
		it('matches GitHub CLI connection failures', () => {
			expect(
				isGitHubConnectivityError(
					new Error(
						'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com'
					)
				)
			).toBe(true);
		});

		it('matches DNS failures', () => {
			expect(isGitHubConnectivityError(new Error('ENOTFOUND api.github.com'))).toBe(true);
		});

		it('matches Go transport failures (gh is a Go binary, not libuv)', () => {
			// `Post "https://api.github.com/graphql": net/http: TLS handshake timeout`
			// is the same unreachable-right-now condition as ETIMEDOUT, spelled the
			// way Go's http client spells it.
			expect(
				isGitHubConnectivityError(
					new Error('Post "https://api.github.com/graphql": net/http: TLS handshake timeout')
				)
			).toBe(true);
			expect(isGitHubConnectivityError(new Error('dial tcp 140.82.121.6:443: i/o timeout'))).toBe(
				true
			);
			expect(
				isGitHubConnectivityError(new Error('dial tcp: lookup api.github.com: no such host'))
			).toBe(true);
		});

		it('does not match auth/configuration failures', () => {
			// Auth stays outside this predicate on purpose - it is a different
			// condition with different user guidance. isGitHubAuthError owns it.
			expect(isGitHubConnectivityError(new Error('gh auth login required'))).toBe(false);
			expect(isGitHubConnectivityError(new Error('HTTP 401: Bad credentials'))).toBe(false);
		});
	});

	// MAESTRO-KE: a single install whose `gh` token had gone stale filed 924
	// events - one per poll tick - because no predicate claimed HTTP 401.
	describe('auth detection (isGitHubAuthError)', () => {
		it('matches the field message verbatim', () => {
			expect(
				isGitHubAuthError(
					new Error(
						'Command failed: /usr/bin/gh issue list --repo acme/widgets --json number\n' +
							'HTTP 401: Bad credentials (https://api.github.com/graphql)\n' +
							'Try authenticating with:  gh auth login\n'
					)
				)
			).toBe(true);
		});

		it('matches an unauthenticated gh CLI', () => {
			expect(
				isGitHubAuthError(
					new Error('You are not logged into any GitHub hosts. Run gh auth login to authenticate.')
				)
			).toBe(true);
			expect(isGitHubAuthError(new Error('HTTP 401: Requires authentication'))).toBe(true);
		});

		it('reads stderr as well as message', () => {
			const err = Object.assign(new Error('Command failed: gh pr list'), {
				stderr: 'HTTP 401: Bad credentials (https://api.github.com/graphql)',
			});
			expect(isGitHubAuthError(err)).toBe(true);
		});

		it('does not match rate limits, connectivity failures, or real faults', () => {
			// 403/429 belong to isGitHubRateLimitError and get exponential backoff;
			// misrouting them here would drop that behaviour on the floor.
			expect(isGitHubAuthError(new Error('HTTP 403: API rate limit exceeded'))).toBe(false);
			expect(isGitHubAuthError(new Error('ENOTFOUND api.github.com'))).toBe(false);
			expect(isGitHubAuthError(new Error('HTTP 422: Validation Failed'))).toBe(false);
		});

		it('handles null/undefined safely', () => {
			expect(isGitHubAuthError(null)).toBe(false);
			expect(isGitHubAuthError(undefined)).toBe(false);
		});
	});

	// ─── Phase 12C + 13A: backoff + Sentry behavior ────────────────────────
	describe('rate-limit backoff and Sentry reporting', () => {
		it('emits rateLimitBackoff payload on rate-limit error without Sentry', async () => {
			const config = makeConfig();
			setupExecFileReject('pr list', 'API rate limit exceeded');
			mockExecFile.mockImplementationOnce((_c, _a, _o, cb) => cb(null, '2.0.0', ''));
			// (chain) first execFile is --version (ok) but subsequent calls (pr list)
			// match the reject pattern. Fall through to setupExecFileReject.

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			const backoffLog = (config.onLog as ReturnType<typeof vi.fn>).mock.calls.find(
				(c) => c[2] && (c[2] as { type?: string }).type === 'rateLimitBackoff'
			);
			expect(backoffLog).toBeDefined();
			expect((backoffLog?.[2] as { backoffMs: number }).backoffMs).toBeGreaterThan(5 * 60 * 1000);
			// Rate limits are NOT reported to Sentry
			expect(mockCaptureException).not.toHaveBeenCalled();

			cleanup();
		});

		it('does not report GitHub connectivity errors to Sentry', async () => {
			const config = makeConfig();
			setupExecFileReject('pr list', 'ENOTFOUND api.github.com');
			mockExecFile.mockImplementationOnce((_c, _a, _o, cb) => cb(null, '2.0.0', ''));

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			const sentryCalls = mockCaptureException.mock.calls.filter(
				(c) => (c[1] as { operation: string }).operation === 'cue:github:doPoll'
			);
			expect(sentryCalls).toHaveLength(0);

			cleanup();
		});

		it('does not report GitHub-side 5xx responses to Sentry (MAESTRO-KE)', async () => {
			const config = makeConfig();
			// `gh` surfaces a degraded GitHub as an HTTP 5xx on stderr. The poller
			// retries on its own schedule, so paging Sentry once per tick for the
			// duration of a GitHub outage is pure noise.
			setupExecFileReject(
				'pr list',
				'HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)'
			);
			mockExecFile.mockImplementationOnce((_c, _a, _o, cb) => cb(null, '2.0.0', ''));

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			// Prove the injected failure actually ran: a zero-Sentry assertion also
			// passes if polling bailed out before `pr list` (e.g. repo resolution).
			expect(
				mockExecFile.mock.calls.some((c) => (c[1] as string[]).join(' ').includes('pr list'))
			).toBe(true);
			const sentryCalls = mockCaptureException.mock.calls.filter(
				(c) => (c[1] as { operation: string }).operation === 'cue:github:doPoll'
			);
			expect(sentryCalls).toHaveLength(0);

			cleanup();
		});

		it('does not report a GitHub-side 5xx during repo auto-detection (MAESTRO-KE)', async () => {
			// Repo auto-detection runs before the poll, so a `gh repo view` failure
			// short-circuits doPoll entirely and has to suppress on its own.
			const config = makeConfig({ repo: undefined });
			mockExecFile.mockImplementation((_c, args, _o, cb) => {
				if ((args as string[]).includes('--version')) return cb(null, '2.0.0', '');
				return cb(new Error('HTTP 503: 503 Service Unavailable (https://api.github.com)'), '', '');
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			const sentryCalls = mockCaptureException.mock.calls.filter(
				(c) => (c[1] as { operation: string }).operation === 'cue:github:resolveRepo'
			);
			expect(sentryCalls).toHaveLength(0);

			cleanup();
		});

		it('does not report an unauthenticated gh CLI to Sentry (MAESTRO-KE)', async () => {
			// A stale/revoked `gh` token is only fixable by the user, and the poller
			// keeps ticking - so without a carve-out one install files an event
			// every poll interval, indefinitely.
			const config = makeConfig();
			setupExecFileReject(
				'pr list',
				'HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login'
			);
			mockExecFile.mockImplementationOnce((_c, _a, _o, cb) => cb(null, '2.0.0', ''));

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			// Prove the injected failure actually ran - a zero-Sentry assertion
			// also passes if polling never reached `pr list`.
			expect(
				mockExecFile.mock.calls.some((c) => (c[1] as string[]).join(' ').includes('pr list'))
			).toBe(true);
			const sentryCalls = mockCaptureException.mock.calls.filter(
				(c) => (c[1] as { operation: string }).operation === 'cue:github:doPoll'
			);
			expect(sentryCalls).toHaveLength(0);

			cleanup();
		});

		it('tells the user to run gh auth login instead of failing silently', async () => {
			const config = makeConfig();
			setupExecFileReject('pr list', 'HTTP 401: Bad credentials (https://api.github.com/graphql)');
			mockExecFile.mockImplementationOnce((_c, _a, _o, cb) => cb(null, '2.0.0', ''));

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			const authLog = (config.onLog as ReturnType<typeof vi.fn>).mock.calls.find(
				(c) => typeof c[1] === 'string' && (c[1] as string).includes('gh auth login')
			);
			expect(authLog).toBeDefined();
			expect(authLog?.[0]).toBe('warn');

			cleanup();
		});

		it('does not report an unauthenticated gh CLI during repo auto-detection (MAESTRO-KE)', async () => {
			const config = makeConfig({ repo: undefined });
			mockExecFile.mockImplementation((_c, args, _o, cb) => {
				if ((args as string[]).includes('--version')) return cb(null, '2.0.0', '');
				return cb(new Error('HTTP 401: Bad credentials (https://api.github.com)'), '', '');
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			const sentryCalls = mockCaptureException.mock.calls.filter(
				(c) => (c[1] as { operation: string }).operation === 'cue:github:resolveRepo'
			);
			expect(sentryCalls).toHaveLength(0);

			// Auto-detection fails before doPoll ever has a repo, so the actionable
			// guidance has to come from resolveRepo itself. Without it the only
			// message the user sees is "could not auto-detect repo", which points
			// at the project instead of at the login.
			const authLog = (config.onLog as ReturnType<typeof vi.fn>).mock.calls.find(
				(c) => typeof c[1] === 'string' && (c[1] as string).includes('gh auth login')
			);
			expect(authLog).toBeDefined();
			expect(authLog?.[0]).toBe('warn');

			cleanup();
		});

		it('reports non-rate-limit/non-connectivity/non-auth errors to Sentry with cue:github:doPoll tag', async () => {
			// Fixture is a 422: GitHub rejected a query *we* built, which is a real
			// bug on our side and must keep paging. (This case used to use
			// `gh auth login required`, which is now classified as an expected auth
			// failure - see isGitHubAuthError / MAESTRO-KE.)
			const config = makeConfig();
			setupExecFileReject(
				'pr list',
				'HTTP 422: Validation Failed (https://api.github.com/graphql)'
			);
			mockExecFile.mockImplementationOnce((_c, _a, _o, cb) => cb(null, '2.0.0', ''));

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			const sentryCalls = mockCaptureException.mock.calls.filter(
				(c) => (c[1] as { operation: string }).operation === 'cue:github:doPoll'
			);
			expect(sentryCalls.length).toBeGreaterThan(0);

			cleanup();
		});

		it('caps the backoff at GITHUB_RATE_LIMIT_MAX_BACKOFF_MS across many rate-limit hits', async () => {
			// Sanity check: constant is 1 hour.
			expect(GITHUB_RATE_LIMIT_MAX_BACKOFF_MS).toBe(60 * 60 * 1000);
			const config = makeConfig();
			let call = 0;
			mockExecFile.mockImplementation((_c, args, _o, cb) => {
				call++;
				if ((args as string[]).includes('--version')) return cb(null, '2.0.0', '');
				if ((args as string[]).includes('repo') && (args as string[]).includes('view'))
					return cb(null, 'owner/repo', '');
				return cb(new Error('secondary rate limit'), '', '');
			});

			const cleanup = createCueGitHubPoller(config);
			// Many successive rate-limited cycles - advance by a huge amount each time.
			for (let i = 0; i < 25; i++) {
				await vi.advanceTimersByTimeAsync(GITHUB_RATE_LIMIT_MAX_BACKOFF_MS + 5000);
			}

			const backoffLogs = (config.onLog as ReturnType<typeof vi.fn>).mock.calls.filter(
				(c) => c[2] && (c[2] as { type?: string }).type === 'rateLimitBackoff'
			);
			const lastBackoff = backoffLogs.at(-1)?.[2] as { backoffMs: number } | undefined;
			expect(lastBackoff?.backoffMs).toBe(GITHUB_RATE_LIMIT_MAX_BACKOFF_MS);
			// Silences unused warning
			expect(call).toBeGreaterThan(0);
			cleanup();
		});

		it('Sentry-reports seed marker failure when markGitHubItemSeen throws during first-run poll failure', async () => {
			mockHasAnyGitHubSeen.mockReturnValue(false); // first-run path
			mockMarkGitHubItemSeen.mockImplementation(() => {
				throw new Error('db not ready');
			});
			const config = makeConfig();
			setupExecFileReject('pr list', 'ECONNRESET');
			mockExecFile.mockImplementationOnce((_c, _a, _o, cb) => cb(null, '2.0.0', ''));

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			const seedSentry = mockCaptureException.mock.calls.find(
				(c) => (c[1] as { operation: string }).operation === 'cue:github:seedMarker'
			);
			expect(seedSentry).toBeDefined();

			cleanup();
		});
	});

	// PR-B 1.4: visibility-aware pause
	describe('isActive gate', () => {
		it('skips the gh fetch when isActive returns false', async () => {
			let active = false;
			const config = makeConfig({ isActive: () => active });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify(samplePRs),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2000);

			// gh CLI was never invoked because doPoll short-circuited
			expect(mockExecFile).not.toHaveBeenCalled();
			expect(config.onEvent).not.toHaveBeenCalled();

			cleanup();
		});

		it('resumes polling on the next interval when isActive flips back to true', async () => {
			let active = false;
			const config = makeConfig({ isActive: () => active });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify(samplePRs),
			});

			const cleanup = createCueGitHubPoller(config);

			// Initial poll attempt while inactive - no gh call.
			await vi.advanceTimersByTimeAsync(2100);
			expect(mockExecFile).not.toHaveBeenCalled();

			// Activate, then advance past the configured poll interval.
			active = true;
			await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

			expect(mockExecFile).toHaveBeenCalled();

			cleanup();
		});

		it('defaults to always-active when isActive is omitted', async () => {
			const config = makeConfig();
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify(samplePRs),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(mockExecFile).toHaveBeenCalled();

			cleanup();
		});
	});

	describe('re-trigger on new activity', () => {
		const updatedPR = {
			number: 42,
			title: 'Discussion PR',
			author: { login: 'alice' },
			url: 'https://github.com/owner/repo/pull/42',
			body: 'Discussion',
			state: 'OPEN',
			isDraft: false,
			labels: [],
			headRefName: 'discuss',
			baseRefName: 'main',
			createdAt: '2026-03-01T00:00:00Z',
			updatedAt: '2026-03-05T00:00:00Z',
		};

		it('does NOT re-fire when retriggerOnComments is false even if updatedAt changed', async () => {
			mockIsGitHubItemSeen.mockReturnValue(true);
			mockGetGitHubItemState.mockReturnValue({
				lastRevision: '2026-03-02T00:00:00Z',
				fireCount: 0,
			});

			const config = makeConfig({ retriggerOnComments: false });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify([updatedPR]),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onEvent).not.toHaveBeenCalled();
			expect(mockRecordGitHubRetrigger).not.toHaveBeenCalled();
			cleanup();
		});

		it('re-fires once when updatedAt advances and emits new comments in payload', async () => {
			mockIsGitHubItemSeen.mockReturnValue(true);
			mockGetGitHubItemState.mockReturnValue({
				lastRevision: '2026-03-02T00:00:00Z',
				fireCount: 0,
			});

			const config = makeConfig({ retriggerOnComments: true });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify([updatedPR]),
				'pr view': JSON.stringify({
					comments: [
						{
							author: { login: 'bob' },
							body: 'LGTM',
							createdAt: '2026-03-04T00:00:00Z',
						},
						{
							author: { login: 'carol' },
							body: 'Older comment',
							createdAt: '2026-03-01T00:00:00Z',
						},
					],
				}),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onEvent).toHaveBeenCalledTimes(1);
			const event = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(event.payload.is_retrigger).toBe(true);
			expect(event.payload.retrigger_count).toBe(1);
			expect(event.payload.new_comments).toHaveLength(1);
			expect(event.payload.new_comments[0]).toMatchObject({
				author: 'bob',
				body: 'LGTM',
			});
			expect(mockRecordGitHubRetrigger).toHaveBeenCalledWith(
				'session-1:test-sub',
				'pr:owner/repo:42',
				'2026-03-05T00:00:00Z'
			);
			cleanup();
		});

		describe('who wrote a comment', () => {
			const commentUrl = 'https://github.com/owner/repo/pull/42#issuecomment-1';
			const view = (login: string) =>
				JSON.stringify({
					comments: [
						{
							author: { login },
							body: 'Fix this.',
							createdAt: '2026-03-04T00:00:00Z',
							url: commentUrl,
						},
					],
				});

			async function pollComment(gh: Record<string, string>) {
				mockIsGitHubItemSeen.mockReturnValue(true);
				mockGetGitHubItemState.mockReturnValue({
					lastRevision: '2026-03-02T00:00:00Z',
					fireCount: 0,
				});
				const config = makeConfig({ retriggerOnComments: true });
				setupExecFile({ '--version': '2.0.0', 'pr list': JSON.stringify([updatedPR]), ...gh });
				const cleanup = createCueGitHubPoller(config);
				await vi.advanceTimersByTimeAsync(2100);
				cleanup();
				const event = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls[0][0];
				const asked = mockExecFile.mock.calls.filter(([, args]) =>
					(args as string[]).some((arg) => arg.includes('issues/42/comments'))
				);
				return { comment: event.payload.new_comments[0], asked: asked.length };
			}

			it('is the account id and type GitHub gives for a login a review bot has', async () => {
				const author = JSON.stringify({ url: commentUrl, id: 136622811, type: 'Bot' });
				const { comment } = await pollComment({
					'pr view': view('coderabbitai'),
					'issues/42/comments': `${author}\n`,
				});
				expect(comment).toMatchObject({
					author: 'coderabbitai',
					authorId: 136622811,
					authorType: 'Bot',
				});
			});

			it('stays unverified when GitHub gives no answer that can be read', async () => {
				const { comment, asked } = await pollComment({
					'pr view': view('coderabbitai'),
					'issues/42/comments': 'not json',
				});
				expect(asked).toBe(1);
				expect(comment.body).toBe('Fix this.');
				expect(comment).not.toHaveProperty('authorId');
			});

			it('leaves a rate limit to the poll, which backs off and fires nothing', async () => {
				mockIsGitHubItemSeen.mockReturnValue(true);
				mockGetGitHubItemState.mockReturnValue({
					lastRevision: '2026-03-02T00:00:00Z',
					fireCount: 0,
				});
				const config = makeConfig({ retriggerOnComments: true });
				setupExecFile({
					'--version': '2.0.0',
					'pr list': JSON.stringify([updatedPR]),
					'pr view': view('coderabbitai'),
				});
				const answer = mockExecFile.getMockImplementation()!;
				mockExecFile.mockImplementation((cmd, args, opts, cb) =>
					args.some((arg: string) => arg.includes('issues/42/comments'))
						? cb(new Error('API rate limit exceeded'), '', '')
						: answer(cmd, args, opts, cb)
				);
				const cleanup = createCueGitHubPoller(config);
				await vi.advanceTimersByTimeAsync(2100);
				cleanup();
				expect(config.onEvent).not.toHaveBeenCalled();
			});

			it('is not asked for any other login', async () => {
				const { comment, asked } = await pollComment({ 'pr view': view('bob') });
				expect(asked).toBe(0);
				expect(comment).not.toHaveProperty('authorId');
			});
		});

		it('skips re-fire when updatedAt is unchanged from last_revision', async () => {
			mockIsGitHubItemSeen.mockReturnValue(true);
			mockGetGitHubItemState.mockReturnValue({
				lastRevision: '2026-03-05T00:00:00Z', // matches PR's updatedAt
				fireCount: 0,
			});

			const config = makeConfig({ retriggerOnComments: true });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify([updatedPR]),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onEvent).not.toHaveBeenCalled();
			expect(mockRecordGitHubRetrigger).not.toHaveBeenCalled();
			cleanup();
		});

		it('enforces per-item cap (max=2): blocks fires once fireCount >= cap', async () => {
			mockIsGitHubItemSeen.mockReturnValue(true);
			mockGetGitHubItemState.mockReturnValue({
				lastRevision: '2026-03-02T00:00:00Z',
				fireCount: 2,
			});

			const config = makeConfig({ retriggerOnComments: true, maxNotifications: 2 });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify([updatedPR]),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onEvent).not.toHaveBeenCalled();
			expect(mockRecordGitHubRetrigger).not.toHaveBeenCalled();
			cleanup();
		});

		it('treats maxNotifications=0 as unlimited', async () => {
			mockIsGitHubItemSeen.mockReturnValue(true);
			mockGetGitHubItemState.mockReturnValue({
				lastRevision: '2026-03-02T00:00:00Z',
				fireCount: 9999,
			});

			const config = makeConfig({ retriggerOnComments: true, maxNotifications: 0 });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify([updatedPR]),
				'pr view': JSON.stringify({ comments: [] }),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onEvent).toHaveBeenCalledTimes(1);
			expect(mockRecordGitHubRetrigger).toHaveBeenCalled();
			cleanup();
		});

		it('initial discovery fire is NOT subject to cap and does NOT increment fireCount', async () => {
			mockIsGitHubItemSeen.mockReturnValue(false); // new item
			mockHasAnyGitHubSeen.mockReturnValue(true); // not first run (other items already seeded)

			const config = makeConfig({ retriggerOnComments: true, maxNotifications: 2 });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify([updatedPR]),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onEvent).toHaveBeenCalledTimes(1);
			const event = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(event.payload.is_retrigger).toBe(false);
			expect(event.payload.retrigger_count).toBe(0);
			expect(mockMarkGitHubItemSeen).toHaveBeenCalledWith(
				'session-1:test-sub',
				'pr:owner/repo:42',
				'2026-03-05T00:00:00Z'
			);
			expect(mockRecordGitHubRetrigger).not.toHaveBeenCalled();
			cleanup();
		});

		it('first-run seeding stores updatedAt as initial revision', async () => {
			mockIsGitHubItemSeen.mockReturnValue(false);
			mockHasAnyGitHubSeen.mockReturnValue(false); // first run

			const config = makeConfig({ retriggerOnComments: true });
			setupExecFile({
				'--version': '2.0.0',
				'pr list': JSON.stringify([updatedPR]),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			// First run seeds without firing
			expect(config.onEvent).not.toHaveBeenCalled();
			expect(mockMarkGitHubItemSeen).toHaveBeenCalledWith(
				'session-1:test-sub',
				'pr:owner/repo:42',
				'2026-03-05T00:00:00Z'
			);
			cleanup();
		});

		it('issue re-fire path works the same as PR path', async () => {
			const updatedIssue = {
				number: 7,
				title: 'Issue',
				author: { login: 'alice' },
				url: 'https://github.com/owner/repo/issues/7',
				body: 'hi',
				state: 'OPEN',
				labels: [],
				assignees: [],
				createdAt: '2026-03-01T00:00:00Z',
				updatedAt: '2026-03-05T00:00:00Z',
			};
			mockIsGitHubItemSeen.mockReturnValue(true);
			mockGetGitHubItemState.mockReturnValue({
				lastRevision: '2026-03-02T00:00:00Z',
				fireCount: 0,
			});

			const config = makeConfig({
				eventType: 'github.issue',
				retriggerOnComments: true,
			});
			setupExecFile({
				'--version': '2.0.0',
				'issue list': JSON.stringify([updatedIssue]),
				'issue view': JSON.stringify({
					comments: [
						{
							author: { login: 'bob' },
							body: 'reply',
							createdAt: '2026-03-04T00:00:00Z',
						},
					],
				}),
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onEvent).toHaveBeenCalledTimes(1);
			const event = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(event.type).toBe('github.issue');
			expect(event.payload.is_retrigger).toBe(true);
			expect(event.payload.new_comments).toHaveLength(1);
			cleanup();
		});
	});

	describe('github.label - label-add events', () => {
		/** One projected row from `gh api repos/<repo>/issues/events --jq ...`. */
		function labelEvent(overrides: Record<string, unknown> = {}) {
			return {
				id: 1000,
				created_at: '2026-03-04T00:00:00Z',
				label: 'ready-to-merge',
				actor: 'alice',
				number: 42,
				title: 'Add feature',
				url: 'https://github.com/owner/repo/pull/42',
				body: 'Feature description',
				state: 'open',
				labels: ['ready-to-merge', 'enhancement'],
				is_pr: true,
				merged: false,
				author: 'bob',
				item_created_at: '2026-03-01T00:00:00Z',
				item_updated_at: '2026-03-04T00:00:00Z',
				...overrides,
			};
		}

		/** Serve the events feed one page at a time, keyed by `page=N`. */
		function setupLabelFeed(pages: Record<number, unknown[]>) {
			mockExecFile.mockImplementation(
				(
					cmd: string,
					args: string[],
					_opts: unknown,
					cb: (err: Error | null, stdout: string, stderr: string) => void
				) => {
					const key = `${cmd} ${args.join(' ')}`;
					if (key.includes('--version')) return cb(null, '2.0.0', '');
					if (key.includes('issues/events')) {
						const match = key.match(/[?&]page=(\d+)/);
						const page = match ? parseInt(match[1], 10) : 1;
						return cb(null, JSON.stringify(pages[page] ?? []), '');
					}
					cb(new Error(`Command not found: ${key}`), '', '');
				}
			);
		}

		/** Only the watermark row exists; no label add has a row yet. */
		function watermarkAt(revision: string) {
			mockGetGitHubItemState.mockImplementation((_subId: string, key: string) =>
				key === '__label_watermark__' ? { lastRevision: revision, fireCount: 0 } : null
			);
		}

		function labelConfig(overrides: Partial<CueGitHubPollerConfig> = {}) {
			return makeConfig({ eventType: 'github.label', ...overrides });
		}

		it('first run records the watermark and fires nothing', async () => {
			mockGetGitHubItemState.mockReturnValue(null);
			const config = labelConfig();
			setupLabelFeed({ 1: [labelEvent({ id: 5000 }), labelEvent({ id: 4000 })] });

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onEvent).not.toHaveBeenCalled();
			expect(mockSetGitHubItemRevision).toHaveBeenCalledWith(
				'session-1:test-sub',
				'__label_watermark__',
				'5000'
			);
			cleanup();
		});

		it('fires oldest-first for events past the watermark and carries the label payload', async () => {
			watermarkAt('4000');
			const config = labelConfig();
			setupLabelFeed({
				1: [
					labelEvent({ id: 6000, label: 'needs-rebase' }),
					labelEvent({ id: 5000, label: 'ready-to-merge' }),
					labelEvent({ id: 4000, label: 'already-seen' }),
				],
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			const calls = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls;
			expect(calls).toHaveLength(2);
			expect(calls[0][0].payload.label).toBe('ready-to-merge');
			expect(calls[1][0].payload.label).toBe('needs-rebase');

			const first = calls[0][0];
			expect(first.type).toBe('github.label');
			expect(first.payload.type).toBe('pull_request');
			expect(first.payload.number).toBe(42);
			expect(first.payload.label_actor).toBe('alice');
			expect(first.payload.labels).toBe('ready-to-merge,enhancement');
			expect(first.payload.repo).toBe('owner/repo');

			expect(mockSetGitHubItemRevision).toHaveBeenCalledWith(
				'session-1:test-sub',
				'__label_watermark__',
				'6000'
			);
			cleanup();
		});

		it('only fires for watched labels, matched case-insensitively', async () => {
			watermarkAt('4000');
			const config = labelConfig({ watchLabels: ['Ready-To-Merge'] });
			setupLabelFeed({
				1: [
					labelEvent({ id: 6000, label: 'wontfix' }),
					labelEvent({ id: 5000, label: 'ready-to-merge' }),
					labelEvent({ id: 4000 }),
				],
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			const calls = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls;
			expect(calls).toHaveLength(1);
			expect(calls[0][0].payload.label).toBe('ready-to-merge');
			cleanup();
		});

		it('narrows to issues when gh_label_target is "issue"', async () => {
			watermarkAt('4000');
			const config = labelConfig({ labelTarget: 'issue' });
			setupLabelFeed({
				1: [
					labelEvent({ id: 6000, is_pr: true, number: 42 }),
					labelEvent({ id: 5000, is_pr: false, number: 7 }),
					labelEvent({ id: 4000 }),
				],
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			const calls = (config.onEvent as ReturnType<typeof vi.fn>).mock.calls;
			expect(calls).toHaveLength(1);
			expect(calls[0][0].payload.type).toBe('issue');
			expect(calls[0][0].payload.number).toBe(7);
			cleanup();
		});

		it('pages back until it crosses the watermark', async () => {
			watermarkAt('4000');
			const config = labelConfig();
			setupLabelFeed({
				1: Array.from({ length: 100 }, (_, i) => labelEvent({ id: 6000 - i })),
				2: [labelEvent({ id: 5000 }), labelEvent({ id: 4000 })],
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			// 100 from page 1 plus the one page-2 event above the watermark.
			expect(config.onEvent).toHaveBeenCalledTimes(101);
			expect(config.onLog).not.toHaveBeenCalledWith(
				'warn',
				expect.stringContaining('may have been skipped')
			);
			cleanup();
		});

		it('fires once for an event that shifted onto the next page mid-scan', async () => {
			watermarkAt('4000');
			const config = labelConfig();
			setupLabelFeed({
				1: Array.from({ length: 100 }, (_, i) => labelEvent({ id: 6000 - i })),
				// New activity pushed page 1's last event (5901) onto page 2.
				2: [labelEvent({ id: 5901 }), labelEvent({ id: 5000 }), labelEvent({ id: 4000 })],
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onEvent).toHaveBeenCalledTimes(101);
			cleanup();
		});

		it('warns when the watermark is out of reach instead of skipping silently', async () => {
			watermarkAt('1');
			const config = labelConfig();
			const fullPage = (base: number) =>
				Array.from({ length: 100 }, (_, i) => labelEvent({ id: base - i }));
			setupLabelFeed({ 1: fullPage(9000), 2: fullPage(8000), 3: fullPage(7000) });

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onLog).toHaveBeenCalledWith(
				'warn',
				expect.stringContaining('may have been skipped')
			);
			cleanup();
		});

		it('advances the watermark past events it filtered out', async () => {
			watermarkAt('4000');
			const config = labelConfig({ watchLabels: ['nothing-matches'] });
			setupLabelFeed({
				1: [labelEvent({ id: 6000, label: 'wontfix' }), labelEvent({ id: 4000 })],
			});

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);

			expect(config.onEvent).not.toHaveBeenCalled();
			expect(mockSetGitHubItemRevision).toHaveBeenCalledWith(
				'session-1:test-sub',
				'__label_watermark__',
				'6000'
			);
			cleanup();
		});

		describe('an add that has not reached the run manager', () => {
			/** `cue_github_seen` rows backed by a map, so what one poll writes the next one reads. */
			function rowsBackedByMap(rows: Map<string, string>) {
				mockGetGitHubItemState.mockImplementation((_subId: string, key: string) =>
					rows.has(key) ? { lastRevision: rows.get(key)!, fireCount: 0 } : null
				);
				mockSetGitHubItemRevision.mockImplementation((_subId: string, key: string, rev: string) => {
					rows.set(key, rev);
				});
			}

			afterEach(() => {
				resetGitHubChangeReservationsForTests();
			});

			it('keeps the watermark below it, and the next poll fires only it', async () => {
				const rows = new Map([['__label_watermark__', '4000']]);
				rowsBackedByMap(rows);
				setupLabelFeed({
					1: [
						labelEvent({ id: 6000, label: 'needs-rebase', created_at: '2026-03-04T00:01:00Z' }),
						labelEvent({ id: 5000, label: 'ready-to-merge' }),
						labelEvent({ id: 4000, label: 'already-seen' }),
					],
				});
				// The engine stopped while 5000 was on its way: it never dispatched.
				const fired: string[] = [];
				const config = labelConfig({
					onEvent: vi.fn((event: CueEvent, onOutcome: (outcome: CueEmitOutcome) => void) => {
						const label = String(event.payload.label);
						fired.push(label);
						onOutcome(label === 'ready-to-merge' && fired.length === 1 ? 'not-running' : 'emitted');
					}),
				});

				const cleanup = createCueGitHubPoller(config);
				await vi.advanceTimersByTimeAsync(2100);
				expect(fired).toEqual(['ready-to-merge', 'needs-rebase']);
				expect(rows.get('__label_watermark__')).toBe('4999');

				await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
				// 6000 already has its row, so only 5000 fires again.
				expect(fired).toEqual(['ready-to-merge', 'needs-rebase', 'ready-to-merge']);
				expect(rows.get('__label_watermark__')).toBe('6000');
				cleanup();
			});

			it('waits for a webhook firing the same add, and reads it again if that never dispatched', async () => {
				const rows = new Map([['__label_watermark__', '4000']]);
				rowsBackedByMap(rows);
				setupLabelFeed({ 1: [labelEvent({ id: 5000 }), labelEvent({ id: 4000 })] });
				// The webhook took the same add first and is still scoring it.
				const webhook = reserveLabelEvent(
					'session-1:test-sub',
					'owner/repo',
					{ number: 42, label: 'ready-to-merge', labeledAt: '2026-03-04T00:00:00Z' },
					'webhook'
				);
				const config = labelConfig();

				const cleanup = createCueGitHubPoller(config);
				await vi.advanceTimersByTimeAsync(2100);
				expect(config.onEvent).not.toHaveBeenCalled();
				// Still waiting on the webhook: the watermark has not moved.
				expect(rows.get('__label_watermark__')).toBe('4000');

				webhook.release();
				await vi.advanceTimersByTimeAsync(0);
				expect(rows.get('__label_watermark__')).toBe('4999');

				await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
				expect(config.onEvent).toHaveBeenCalledTimes(1);
				expect(rows.get('__label_watermark__')).toBe('5000');
				cleanup();
			});

			it('moves past an add the webhook fired, and never fires it from the poll', async () => {
				const rows = new Map([['__label_watermark__', '4000']]);
				rowsBackedByMap(rows);
				setupLabelFeed({ 1: [labelEvent({ id: 5000 }), labelEvent({ id: 4000 })] });
				const webhook = reserveLabelEvent(
					'session-1:test-sub',
					'owner/repo',
					{ number: 42, label: 'ready-to-merge', labeledAt: '2026-03-04T00:00:00Z' },
					'webhook'
				);
				const config = labelConfig();

				const cleanup = createCueGitHubPoller(config);
				await vi.advanceTimersByTimeAsync(2100);
				webhook.commit();
				await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

				expect(config.onEvent).not.toHaveBeenCalled();
				expect(rows.get('__label_watermark__')).toBe('5000');
				cleanup();
			});
		});
	});

	describe('GitHub token from a secret file', () => {
		const TOKEN_VARS = ['GH_TOKEN', 'GITHUB_TOKEN', 'CREDENTIALS_DIRECTORY'] as const;
		let saved: Record<string, string | undefined>;
		let credentials: string;

		beforeEach(() => {
			saved = Object.fromEntries(TOKEN_VARS.map((k) => [k, process.env[k]]));
			for (const k of TOKEN_VARS) delete process.env[k];
			credentials = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cue-gh-token-')));
		});

		afterEach(() => {
			for (const k of TOKEN_VARS) {
				if (saved[k] === undefined) delete process.env[k];
				else process.env[k] = saved[k];
			}
			fs.rmSync(credentials, { recursive: true, force: true });
		});

		const pr = {
			...samplePRs[0],
			number: 42,
			updatedAt: '2026-03-05T00:00:00Z',
		};

		/** Answer every gh call Cue makes, recording each call's subcommand and env. */
		function serveAll(): Array<{ call: string; env: NodeJS.ProcessEnv }> {
			const seen: Array<{ call: string; env: NodeJS.ProcessEnv }> = [];
			mockExecFile.mockImplementation(
				(
					_cmd: string,
					args: string[],
					opts: { env: NodeJS.ProcessEnv },
					cb: (err: Error | null, stdout: string, stderr: string) => void
				) => {
					const key = args.join(' ');
					const call =
						args[0] === '--version' || args[0] === 'api' ? args[0] : args.slice(0, 2).join(' ');
					seen.push({ call, env: opts.env });
					if (key.includes('--version')) return cb(null, '2.0.0', '');
					if (key.startsWith('repo view')) return cb(null, 'owner/repo\n', '');
					if (key.startsWith('pr list')) return cb(null, JSON.stringify([pr]), '');
					if (key.startsWith('pr view')) return cb(null, JSON.stringify({ comments: [] }), '');
					if (key.startsWith('issue list')) return cb(null, '[]', '');
					if (key.includes('issues/events')) return cb(null, '[]', '');
					cb(new Error(`unexpected gh call: ${key}`), '', '');
				}
			);
			return seen;
		}

		async function runEveryGhCall(): Promise<void> {
			mockIsGitHubItemSeen.mockReturnValue(true);
			mockGetGitHubItemState.mockReturnValue({
				lastRevision: '2026-03-02T00:00:00Z',
				fireCount: 0,
			});
			const cleanups = [
				// Auto-detected repo (repo view), PR list, and comments (pr view).
				createCueGitHubPoller(makeConfig({ repo: undefined, retriggerOnComments: true })),
				createCueGitHubPoller(makeConfig({ eventType: 'github.issue' })),
				createCueGitHubPoller(makeConfig({ eventType: 'github.label' })),
			];
			await vi.advanceTimersByTimeAsync(2100);
			for (const cleanup of cleanups) cleanup();
		}

		it('hands a GH_TOKEN systemd credential to every gh call, ahead of the environment', async () => {
			fs.writeFileSync(path.join(credentials, 'GH_TOKEN'), 'file-token\n');
			process.env.CREDENTIALS_DIRECTORY = credentials;
			process.env.GH_TOKEN = 'stale-env-token';
			const seen = serveAll();

			await runEveryGhCall();

			expect(new Set(seen.map((s) => s.call))).toEqual(
				new Set(['--version', 'repo view', 'pr list', 'pr view', 'issue list', 'api'])
			);
			for (const { env } of seen) expect(env.GH_TOKEN).toBe('file-token');
			// The value goes to the child only; agents inherit process.env.
			expect(process.env.GH_TOKEN).toBe('stale-env-token');
		});

		it('hands a GITHUB_TOKEN secret file to gh under its own name', async () => {
			fs.writeFileSync(path.join(credentials, 'GITHUB_TOKEN'), 'file-token');
			process.env.CREDENTIALS_DIRECTORY = credentials;
			const seen = serveAll();

			await runEveryGhCall();

			expect(seen.length).toBeGreaterThan(0);
			for (const { env } of seen) {
				expect(env.GITHUB_TOKEN).toBe('file-token');
				expect(env.GH_TOKEN).toBeUndefined();
			}
			expect(process.env.GITHUB_TOKEN).toBeUndefined();
		});

		it('still hands gh a GH_TOKEN from the environment', async () => {
			process.env.GH_TOKEN = 'env-token';
			const seen = serveAll();

			await runEveryGhCall();

			expect(seen.length).toBeGreaterThan(0);
			for (const { env } of seen) expect(env.GH_TOKEN).toBe('env-token');
		});

		it('picks up a rotated secret file on the next poll', async () => {
			const file = path.join(credentials, 'GH_TOKEN');
			fs.writeFileSync(file, 'first-token');
			process.env.CREDENTIALS_DIRECTORY = credentials;
			const seen = serveAll();

			const cleanup = createCueGitHubPoller(makeConfig());
			await vi.advanceTimersByTimeAsync(2100);
			expect(seen.at(-1)?.env.GH_TOKEN).toBe('first-token');

			fs.writeFileSync(file, 'second-token');
			await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
			expect(seen.at(-1)?.env.GH_TOKEN).toBe('second-token');
			cleanup();
		});

		it('keeps the token out of every log line and every reported error', async () => {
			fs.writeFileSync(path.join(credentials, 'GH_TOKEN'), 'file-token');
			process.env.CREDENTIALS_DIRECTORY = credentials;
			mockExecFile.mockImplementation((_c, args, _o, cb) => {
				if ((args as string[]).includes('--version')) return cb(null, '2.0.0', '');
				const err = Object.assign(new Error('gh: unexpected failure for file-token'), {
					stderr: 'echoed file-token',
				});
				return cb(err, '', 'echoed file-token');
			});
			const config = makeConfig({ eventType: 'github.issue' });

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);
			cleanup();

			const logged = JSON.stringify((config.onLog as ReturnType<typeof vi.fn>).mock.calls);
			expect(logged).toContain('[redacted]');
			expect(logged).not.toContain('file-token');
			expect(mockCaptureException).toHaveBeenCalled();
			for (const [err] of mockCaptureException.mock.calls) {
				const e = err as Error & { stderr?: string };
				expect(e.message).not.toContain('file-token');
				expect(String(e.stack)).not.toContain('file-token');
				expect(String(e.stderr)).not.toContain('file-token');
			}
		});

		it('drops a stale variable when the token file is unusable, and says so once', async () => {
			fs.writeFileSync(path.join(credentials, 'GH_TOKEN'), '');
			process.env.CREDENTIALS_DIRECTORY = credentials;
			process.env.GH_TOKEN = 'stale-env-token';
			const seen = serveAll();
			const config = makeConfig();

			const cleanup = createCueGitHubPoller(config);
			await vi.advanceTimersByTimeAsync(2100);
			cleanup();

			expect(seen.length).toBeGreaterThan(1);
			for (const { env } of seen) expect(env.GH_TOKEN).toBeUndefined();
			const calls = (config.onLog as ReturnType<typeof vi.fn>).mock.calls;
			const tokenWarnings = calls.filter((c) =>
				String(c[1]).includes('cannot use the GitHub token')
			);
			expect(tokenWarnings).toHaveLength(1);
			expect(String(tokenWarnings[0][1])).toContain('GH_TOKEN');
			expect(String(tokenWarnings[0][1])).toContain('is empty');
			expect(JSON.stringify(calls)).not.toContain('stale-env-token');
		});
	});

	describe('PR #2252 SusFactor comment batch cursor regression', () => {
		it('does not advance retrigger cursor past comments omitted by SusFactor character budget', async () => {
			const rows = new Map<string, { lastRevision: string | null; fireCount: number }>();
			const rowKey = (subId: string, key: string) => `${subId}\u0000${key}`;
			rows.set(rowKey('session-1:test-sub', 'pr:owner/repo:1'), {
				lastRevision: '2026-03-01T00:00:00Z',
				fireCount: 1,
			});

			mockHasAnyGitHubSeen.mockReturnValue(true);
			mockIsGitHubItemSeen.mockImplementation((s, k) => rows.has(rowKey(s, k)));
			mockGetGitHubItemState.mockImplementation((s, k) => rows.get(rowKey(s, k)) ?? null);
			mockRecordGitHubRetrigger.mockImplementation((s, k, rev) => {
				const prev = rows.get(rowKey(s, k));
				rows.set(rowKey(s, k), { lastRevision: rev, fireCount: (prev?.fireCount ?? 0) + 1 });
			});

			const prSnapshot = {
				...samplePRs[0],
				updatedAt: '2026-03-01T00:05:00Z',
			};
			// 5 comments of 5,000 chars each = 25,000 chars (> default 20,000 SusFactor budget)
			const fiveComments = [1, 2, 3, 4, 5].map((n) => ({
				author: { login: `user${n}` },
				body: `C${n}-` + 'x'.repeat(4997),
				createdAt: `2026-03-01T00:0${n}:00Z`,
				url: `https://github.com/owner/repo/pull/1#issuecomment-${n}`,
			}));

			mockExecFile.mockImplementation(
				(
					cmd: string,
					args: string[],
					_opts: unknown,
					cb: (err: Error | null, stdout: string, stderr: string) => void
				) => {
					const key = `${cmd} ${args.join(' ')}`;
					if (key.includes('--version')) return cb(null, '2.0.0', '');
					if (key.includes('pr list')) return cb(null, JSON.stringify([prSnapshot]), '');
					if (key.includes('pr view'))
						return cb(null, JSON.stringify({ comments: fiveComments }), '');
					return cb(new Error(`Unexpected command: ${key}`), '', '');
				}
			);

			const received: CueEvent[] = [];
			const config = makeConfig({
				subscriptionId: 'session-1:test-sub',
				pollMinutes: 1,
				retriggerOnComments: true,
				susfactorEnabled: true,
				susfactorMaxChars: 20_000,
				onEvent: (event, onOutcome) => {
					received.push(event);
					onOutcome?.('emitted');
				},
			});

			const cleanup = createCueGitHubPoller(config);
			try {
				// Poll 1: delivers comments 1..4 (20,000 chars) and advances cursor ONLY to comment 4 (00:04), NOT updatedAt (00:05)
				await vi.advanceTimersByTimeAsync(2100);
				expect(received).toHaveLength(1);
				const firstComments = received[0].payload.new_comments as Array<{ body: string }>;
				expect(firstComments).toHaveLength(4);
				expect(rows.get(rowKey('session-1:test-sub', 'pr:owner/repo:1'))?.lastRevision).toBe(
					'2026-03-01T00:04:00Z'
				);

				// Poll 2: updatedAt (00:05) > lastRevision (00:04) -> delivers omitted comment 5 and advances cursor to 00:05!
				await vi.advanceTimersByTimeAsync(60_000);
				expect(received).toHaveLength(2);
				const secondComments = received[1].payload.new_comments as Array<{ body: string }>;
				expect(secondComments).toHaveLength(1);
				expect(secondComments[0].body.startsWith('C5-')).toBe(true);
				expect(rows.get(rowKey('session-1:test-sub', 'pr:owner/repo:1'))?.lastRevision).toBe(
					'2026-03-01T00:05:00Z'
				);
			} finally {
				cleanup();
			}
		});
	});
});
