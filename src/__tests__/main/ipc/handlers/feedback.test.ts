import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

const mockProcessManager = {
	write: vi.fn(),
};

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron({
		app: {
			isPackaged: false,
			getAppPath: () => '/mock/app',
			getVersion: () => '0.15.3',
			getPath: (name: string) => `/mock/${name}`,
		},
	})
);

vi.mock('fs/promises', async () =>
	(await import('../../../helpers/mockFs')).createMockFsPromises()
);

vi.mock('../../../../main/utils/logger', () => ({
	logger: {
		info: vi.fn(),
		error: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
		getLogFilePath: vi.fn(() => '/mock/logs/maestro-2026-08-21.log'),
	},
}));

vi.mock('../../../../main/prompt-manager', () => ({
	getPrompt: vi.fn(() => 'FEEDBACK TEMPLATE\n\n## Environment Context\n{{ENVIRONMENT}}\n'),
}));

vi.mock('../../../../main/utils/cliDetection', () => ({
	clearGhCache: vi.fn(),
	isGhInstalled: vi.fn(),
	setCachedGhStatus: vi.fn(),
	getCachedGhStatus: vi.fn(),
	getExpandedEnv: vi.fn(() => ({ PATH: '/usr/bin' })),
	resolveGhPath: vi.fn(async (customPath?: string) => customPath ?? 'gh'),
}));

vi.mock('../../../../main/stores/getters', () => ({
	getSettingsStore: vi.fn(() => ({ get: vi.fn(() => '') })),
}));

vi.mock('../../../../main/stores/instances', () => ({
	isInitialized: vi.fn(() => true),
}));

vi.mock('../../../../main/utils/execFile', () => ({
	execFileNoThrow: vi.fn(),
}));

vi.mock('../../../../main/process-manager/utils/imageUtils', () => ({
	saveImageToTempFile: vi.fn(),
	buildImagePromptPrefix: vi.fn((paths: string[]) =>
		paths.length > 0 ? `[Attached images: ${paths.join(', ')}]\n\n` : ''
	),
	cleanupTempFiles: vi.fn(),
}));

// The trace check runs against the real file system in profiling/feedback-trace.test.ts.
// Here it is a switch, so these tests pin what submit does with each answer.
vi.mock('../../../../main/profiling/feedback-trace', () => ({
	checkFeedbackTraceBundle: vi.fn(),
	forgetFeedbackTraceBundle: vi.fn(),
}));

// The window round trip has its own tests (feedback/restart-drafts.test.ts).
// Here the restart calls are switches, so these tests pin which windows and
// revisions the handlers hand them; the revision reader stays real.
vi.mock('../../../../main/feedback/restart-drafts', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/feedback/restart-drafts')>()),
	saveFeedbackDraftsForRestart: vi.fn(),
	checkFeedbackDraftsForRestart: vi.fn(),
	releaseFeedbackDraftsForRestart: vi.fn(),
}));

import fs from 'fs/promises';
import os from 'os';
import {
	clearGhCache,
	getCachedGhStatus,
	isGhInstalled,
	setCachedGhStatus,
} from '../../../../main/utils/cliDetection';
import { execFileNoThrow } from '../../../../main/utils/execFile';
import { getSettingsStore } from '../../../../main/stores/getters';
import { isInitialized } from '../../../../main/stores/instances';
import {
	cleanupTempFiles,
	saveImageToTempFile,
} from '../../../../main/process-manager/utils/imageUtils';
import { registerFeedbackHandlers } from '../../../../main/ipc/handlers/feedback';
import {
	checkFeedbackTraceBundle,
	forgetFeedbackTraceBundle,
} from '../../../../main/profiling/feedback-trace';
import { clearFeedbackRepoVerdicts, resetFeedbackSubmissionGuard } from '../../../../main/feedback';
import { feedbackReportFingerprint } from '../../../../shared/feedback';
import {
	checkFeedbackDraftsForRestart,
	releaseFeedbackDraftsForRestart,
	saveFeedbackDraftsForRestart,
	type FeedbackDraftWindow,
} from '../../../../main/feedback/restart-drafts';

/** `gh auth status` for a signed-in account, in gh 2.40+ wording. */
const statusOk = () => ({
	exitCode: 0,
	stdout: '',
	stderr:
		'github.com\n  ✓ Logged in to github.com account octocat (keyring)\n  - Active account: true',
});
/** The empty-issue probe on an account GitHub lets file: authorized, then 422. */
const probeAllowed = () => ({
	exitCode: 1,
	stdout: '{"message":"Invalid request.","status":"422"}',
	stderr: 'gh: Invalid request.\n\n"title" wasn\'t supplied. (HTTP 422)',
});

/** One screenshot upload's outcome, in attachment order. */
interface MockUploadResult {
	ok: boolean;
	downloadUrl?: string;
}

interface MockConversationGhOptions {
	uploadResults?: MockUploadResult[];
	issueUrl?: string;
	issueCreateFails?: boolean;
}

/**
 * Route the gh calls one conversational submit makes: resolve the login, check
 * the attachments repo, check the label, then upload each screenshot (one result
 * per attachment, in order), then create the issue. Anything else succeeds.
 */
function mockConversationGh(options?: MockConversationGhOptions): void {
	let uploadIndex = 0;
	vi.mocked(execFileNoThrow).mockImplementation(async (_command, args) => {
		const argv = (args ?? []) as string[];
		const joined = argv.join(' ');
		if (joined.includes('api user --jq .login')) {
			return { exitCode: 0, stdout: 'octocat\n', stderr: '' } as any;
		}
		if (joined.includes('maestro-feedback-attachments') && !joined.includes('contents/')) {
			return { exitCode: 0, stdout: '', stderr: '' } as any;
		}
		if (joined.includes('repos/RunMaestro/Maestro/labels/Maestro-feedback')) {
			return { exitCode: 0, stdout: '', stderr: '' } as any;
		}
		if (joined.includes('contents/feedback/')) {
			const upload = options?.uploadResults?.[uploadIndex++] ?? { ok: true };
			return upload.ok
				? ({
						exitCode: 0,
						stdout: JSON.stringify({
							content: {
								download_url: upload.downloadUrl ?? 'https://raw.githubusercontent.com/x/y',
							},
						}),
						stderr: '',
					} as any)
				: ({ exitCode: 1, stdout: '', stderr: 'upload failed' } as any);
		}
		if (argv[0] === 'issue' && argv[1] === 'create') {
			if (options?.issueCreateFails) {
				return { exitCode: 1, stdout: '', stderr: 'gh exploded' } as any;
			}
			return {
				exitCode: 0,
				stdout: `${options?.issueUrl ?? 'https://github.com/RunMaestro/Maestro/issues/2000'}\n`,
				stderr: '',
			} as any;
		}
		return { exitCode: 0, stdout: '', stderr: '' } as any;
	});
}

const ipc = createIpcMainHarness(ipcMain);
const registeredHandlers = ipc.handlers;

/** The app windows the handlers see; a restart's draft tests fill it. */
let appWindows: FeedbackDraftWindow[] = [];

describe('feedback handlers', () => {
	beforeEach(() => {
		clearFeedbackRepoVerdicts();
		resetFeedbackSubmissionGuard();
		vi.clearAllMocks();
		ipc.clear();
		mockProcessManager.write.mockReset();
		registerFeedbackHandlers({
			getProcessManager: () => mockProcessManager as any,
			getAppWindows: () => appWindows,
		});
	});

	it('registers feedback handlers', () => {
		expect(ipcMain.handle).toHaveBeenCalledWith('feedback:check-gh-auth', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('feedback:submit', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('feedback:compose-prompt', expect.any(Function));
	});

	it('trusts a cached install, and still proves repo access once per minute', async () => {
		vi.mocked(getCachedGhStatus).mockReturnValue({ installed: true, authenticated: true });
		vi.mocked(execFileNoThrow)
			.mockResolvedValueOnce(statusOk() as any)
			.mockResolvedValueOnce(probeAllowed() as any);

		const handler = registeredHandlers.get('feedback:check-gh-auth');
		const first = await handler!({});
		const second = await handler!({});

		expect(first).toEqual({
			authenticated: true,
			account: { host: 'github.com', login: 'octocat' },
		});
		expect(second).toEqual(first);
		expect(getCachedGhStatus).toHaveBeenCalledWith('gh');
		expect(isGhInstalled).not.toHaveBeenCalled();
		// auth status + probe, once: the second check is answered from memory.
		expect(execFileNoThrow).toHaveBeenCalledTimes(2);
	});

	// `gh auth status` only proves the token is valid. What fails at submit is a
	// WRITE refused by an org's OAuth App restriction, which still allows every
	// public read - so the probe has to be a write that cannot create anything.
	describe('the up-front repo access probe', () => {
		beforeEach(() => {
			vi.mocked(getCachedGhStatus).mockReturnValue(null);
			vi.mocked(isGhInstalled).mockResolvedValue(true);
		});

		it('POSTs an empty issue, so GitHub authorizes the write and then rejects the missing title', async () => {
			vi.mocked(execFileNoThrow)
				.mockResolvedValueOnce(statusOk() as any)
				.mockResolvedValueOnce(probeAllowed() as any);

			const result = await registeredHandlers.get('feedback:check-gh-auth')!({});

			expect(result).toMatchObject({ authenticated: true });
			expect(execFileNoThrow).toHaveBeenLastCalledWith(
				'gh',
				['api', 'repos/RunMaestro/Maestro/issues', '--method', 'POST', '--input', '-'],
				undefined,
				expect.objectContaining({ input: '{}', env: { PATH: '/usr/bin' } })
			);
		});

		it('fails up front on an OAuth restriction, names the fix, and offers the login', async () => {
			vi.mocked(execFileNoThrow)
				.mockResolvedValueOnce(statusOk() as any)
				.mockResolvedValueOnce({
					exitCode: 1,
					stdout: '',
					stderr:
						'gh: Although you appear to have the correct authorization credentials, the `RunMaestro` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited. (HTTP 403)',
				} as any);

			const result = await registeredHandlers.get('feedback:check-gh-auth')!({});

			expect(result).toMatchObject({
				authenticated: false,
				reason: 'no-repo-access',
				needsGhLogin: true,
				account: { host: 'github.com', login: 'octocat' },
				login: { args: expect.arrayContaining(['auth', 'login']) },
			});
			expect(result.message).toContain('settings/connections/applications');
		});

		it('blocks a 403 that a new login cannot fix, without offering one', async () => {
			vi.mocked(execFileNoThrow)
				.mockResolvedValueOnce(statusOk() as any)
				.mockResolvedValueOnce({
					exitCode: 1,
					stdout: '',
					stderr: 'gh: You are blocked from this repository. (HTTP 403)',
				} as any);

			const result = await registeredHandlers.get('feedback:check-gh-auth')!({});

			expect(result).toMatchObject({
				authenticated: false,
				reason: 'no-repo-access',
				needsGhLogin: false,
			});
			expect(result.login).toBeUndefined();
		});

		it('lets an inconclusive probe through: a network failure says nothing about the account', async () => {
			vi.mocked(execFileNoThrow)
				.mockResolvedValueOnce(statusOk() as any)
				.mockResolvedValueOnce({
					exitCode: 1,
					stdout: '',
					stderr: 'error connecting to api.github.com',
				} as any);

			const result = await registeredHandlers.get('feedback:check-gh-auth')!({});

			expect(result).toMatchObject({ authenticated: true });
		});

		it('names the signed-out account so the user knows which login expired', async () => {
			vi.mocked(execFileNoThrow).mockResolvedValueOnce({
				exitCode: 1,
				stdout: '',
				stderr:
					'github.com\n  X Failed to log in to github.com account octocat (keyring)\n  - Active account: true\n  - The token in keyring is invalid.',
			} as any);

			const result = await registeredHandlers.get('feedback:check-gh-auth')!({});

			expect(result).toMatchObject({
				authenticated: false,
				reason: 'not-authenticated',
				needsGhLogin: true,
				account: { host: 'github.com', login: 'octocat' },
			});
			// Signed out: there is nothing to probe.
			expect(execFileNoThrow).toHaveBeenCalledTimes(1);
		});
	});

	it('creates a structured bug report issue with uploaded screenshot markdown', async () => {
		vi.mocked(execFileNoThrow)
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: 'jeffscottward',
				stderr: '',
			} as any)
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: '{}',
				stderr: '',
			} as any)
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: JSON.stringify({
					content: {
						download_url:
							'https://raw.githubusercontent.com/jeffscottward/maestro-feedback-attachments/main/feedback/example-bug.png',
					},
				}),
				stderr: '',
			} as any)
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: '',
				stderr: '',
			} as any)
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: 'https://github.com/RunMaestro/Maestro/issues/999',
				stderr: '',
			} as any);

		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.unlink).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:submit');
		const result = await handler!(
			{},
			{
				sessionId: 'session-123',
				category: 'bug_report',
				summary: 'Feedback modal crashes',
				expectedBehavior: 'The issue should be created successfully.',
				details: 'The modal closes without creating a GitHub issue.',
				reproductionSteps: '1. Open Maestro\n2. Click Feedback\n3. Click Send Feedback',
				additionalContext: 'Occurs on the first submit attempt.',
				agentProvider: 'codex',
				sshRemoteEnabled: false,
				attachments: [{ name: 'bug.png', dataUrl: 'data:image/png;base64,abc123' }],
			}
		);
		const bodyWriteCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([targetPath]) => String(targetPath).includes('maestro-feedback-body-'));
		const writtenBody = String(bodyWriteCall?.[1] ?? '');

		expect(saveImageToTempFile).not.toHaveBeenCalled();
		expect(fs.writeFile).toHaveBeenCalled();
		expect(writtenBody).toContain('## Summary\nFeedback modal crashes');
		expect(writtenBody).toContain('- Maestro version: 0.15.3');
		expect(writtenBody).toContain('- Install source: Dev build');
		expect(writtenBody).toContain('- Agent/provider involved: codex');
		expect(writtenBody).toContain('- SSH remote execution: Disabled');
		expect(writtenBody).toContain(
			'## Steps to Reproduce\n1. Open Maestro\n2. Click Feedback\n3. Click Send Feedback'
		);
		expect(writtenBody).toContain(
			'## Expected Behavior\nThe issue should be created successfully.'
		);
		expect(writtenBody).toContain(
			'## Actual Behavior\nThe modal closes without creating a GitHub issue.'
		);
		expect(writtenBody).toContain('## Additional Context\nOccurs on the first submit attempt.');
		expect(writtenBody).toContain('## Screenshots / Recordings');
		expect(execFileNoThrow).toHaveBeenLastCalledWith(
			'gh',
			expect.arrayContaining([
				'issue',
				'create',
				'--title',
				'Bug: Feedback modal crashes',
				'--label',
				'Maestro-feedback',
			]),
			undefined,
			{ PATH: '/usr/bin' }
		);
		expect(mockProcessManager.write).not.toHaveBeenCalled();
		expect(result).toEqual({ success: true });
	});

	it('creates a structured feature request issue without screenshots', async () => {
		vi.mocked(execFileNoThrow)
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: '',
				stderr: '',
			} as any)
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: 'https://github.com/RunMaestro/Maestro/issues/1000',
				stderr: '',
			} as any);

		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.unlink).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:submit');
		const result = await handler!(
			{},
			{
				sessionId: 'session-123',
				category: 'feature_request',
				summary: 'Add a diagnostics copy action',
				expectedBehavior: 'Users should be able to copy a sanitized diagnostics block.',
				details: 'Issue reporting still requires manual environment gathering.',
				agentProvider: 'codex',
				sshRemoteEnabled: true,
			}
		);
		const bodyWriteCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([targetPath]) => String(targetPath).includes('maestro-feedback-body-'));
		const writtenBody = String(bodyWriteCall?.[1] ?? '');

		expect(writtenBody).toContain('## Summary\nAdd a diagnostics copy action');
		expect(writtenBody).toContain(
			'## Details\nIssue reporting still requires manual environment gathering.'
		);
		expect(writtenBody).toContain(
			'## Desired Outcome\nUsers should be able to copy a sanitized diagnostics block.'
		);
		expect(writtenBody).toContain('## Screenshots / Recordings\nNot provided.');
		expect(execFileNoThrow).toHaveBeenLastCalledWith(
			'gh',
			expect.arrayContaining(['--title', 'Feature: Add a diagnostics copy action']),
			undefined,
			{ PATH: '/usr/bin' }
		);
		expect(result).toEqual({ success: true });
	});

	it('tells the user to re-run gh auth login when gh rejects an expired token', async () => {
		vi.mocked(execFileNoThrow)
			.mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' } as any)
			.mockResolvedValueOnce({
				exitCode: 1,
				stdout: '',
				stderr:
					'HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login',
			} as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.unlink).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:submit');
		const result = await handler!(
			{},
			{
				sessionId: 'session-123',
				category: 'feature_request',
				summary: 'Add a diagnostics copy action',
				expectedBehavior: 'Users should be able to copy a sanitized diagnostics block.',
				details: 'Issue reporting still requires manual environment gathering.',
			}
		);

		expect(result.success).toBe(false);
		expect(result.error).toContain('Run "gh auth login"');
		expect(result.error).not.toContain('HTTP 401');
	});

	it('composes feedback prompts with uploaded screenshot markdown', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(
			'# Feedback\n\n{{FEEDBACK}}\n\n{{ATTACHMENT_CONTEXT}}\n'
		);
		vi.mocked(execFileNoThrow)
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: 'jeffscottward',
				stderr: '',
			} as any)
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: '{}',
				stderr: '',
			} as any)
			.mockResolvedValueOnce({
				exitCode: 0,
				stdout: JSON.stringify({
					content: {
						download_url:
							'https://raw.githubusercontent.com/jeffscottward/maestro-feedback-attachments/main/feedback/example-bug.png',
					},
				}),
				stderr: '',
			} as any);

		const handler = registeredHandlers.get('feedback:compose-prompt');
		const result = await handler!(
			{},
			{
				feedbackText: 'Please include the screenshot.',
				attachments: [{ name: 'bug.png', dataUrl: 'data:image/png;base64,abc123' }],
			}
		);

		expect(result.prompt).toContain('Please include the screenshot.');
		expect(result.prompt).toContain(
			'![bug.png](https://raw.githubusercontent.com/jeffscottward/maestro-feedback-attachments/main/feedback/example-bug.png)'
		);
		expect(cleanupTempFiles).not.toHaveBeenCalled();
	});

	describe('feedback:search-issues', () => {
		it('returns empty issues for empty query', async () => {
			const handler = registeredHandlers.get('feedback:search-issues');
			const result = await handler!({}, { query: '' });
			expect(result).toEqual({ issues: [] });
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it('returns empty issues when query has only stop words', async () => {
			const handler = registeredHandlers.get('feedback:search-issues');
			const result = await handler!({}, { query: 'the and or but' });
			expect(result).toEqual({ issues: [] });
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it('extracts keywords and runs parallel searches', async () => {
			const mockIssue = {
				number: 42,
				title: 'Split pane layouts',
				url: 'https://github.com/RunMaestro/Maestro/issues/42',
				state: 'open',
				labels: [{ name: 'feature' }],
				createdAt: '2026-03-01T00:00:00Z',
				author: { login: 'testuser' },
			};

			vi.mocked(execFileNoThrow).mockResolvedValue({
				exitCode: 0,
				stdout: JSON.stringify([mockIssue]),
				stderr: '',
			} as any);

			const handler = registeredHandlers.get('feedback:search-issues');
			const result = await handler!(
				{},
				{ query: 'Tiled tab groups: drag-and-drop split-pane layouts with persistence' }
			);

			// Should have called gh search multiple times (keyword chunks)
			expect(execFileNoThrow).toHaveBeenCalled();
			const calls = vi.mocked(execFileNoThrow).mock.calls;
			for (const call of calls) {
				expect(call[0]).toBe('gh');
				expect(call[1]).toContain('search');
				expect(call[1]).toContain('issues');
				expect(call[1]).toContain('--repo');
				expect(call[1]).toContain('RunMaestro/Maestro');
			}

			// Should return the issue with mapped fields
			expect(result.issues).toHaveLength(1);
			expect(result.issues[0]).toEqual({
				number: 42,
				title: 'Split pane layouts',
				url: 'https://github.com/RunMaestro/Maestro/issues/42',
				state: 'open',
				labels: ['feature'],
				createdAt: '2026-03-01T00:00:00Z',
				author: 'testuser',
				commentCount: 0,
			});
		});

		it('deduplicates issues across multiple search results', async () => {
			const issue1 = {
				number: 10,
				title: 'Issue A',
				url: 'https://github.com/RunMaestro/Maestro/issues/10',
				state: 'open',
				labels: [],
				createdAt: '2026-03-01T00:00:00Z',
				author: { login: 'user1' },
			};
			const issue2 = {
				number: 20,
				title: 'Issue B',
				url: 'https://github.com/RunMaestro/Maestro/issues/20',
				state: 'closed',
				labels: [],
				createdAt: '2026-03-02T00:00:00Z',
				author: { login: 'user2' },
			};

			// First search returns both, second returns issue1 again
			vi.mocked(execFileNoThrow)
				.mockResolvedValueOnce({
					exitCode: 0,
					stdout: JSON.stringify([issue1, issue2]),
					stderr: '',
				} as any)
				.mockResolvedValue({
					exitCode: 0,
					stdout: JSON.stringify([issue1]),
					stderr: '',
				} as any);

			const handler = registeredHandlers.get('feedback:search-issues');
			const result = await handler!(
				{},
				{ query: 'split pane tiling drag drop layouts persistence' }
			);

			const numbers = result.issues.map((i: any) => i.number);
			expect(numbers).toContain(10);
			expect(numbers).toContain(20);
			// No duplicates
			expect(new Set(numbers).size).toBe(numbers.length);
		});

		it('handles gh search failures gracefully', async () => {
			vi.mocked(execFileNoThrow).mockResolvedValue({
				exitCode: 1,
				stdout: '',
				stderr: 'error',
			} as any);

			const handler = registeredHandlers.get('feedback:search-issues');
			const result = await handler!({}, { query: 'split pane layouts' });
			expect(result).toEqual({ issues: [] });
		});

		it('handles invalid JSON from gh gracefully', async () => {
			vi.mocked(execFileNoThrow).mockResolvedValue({
				exitCode: 0,
				stdout: 'not valid json',
				stderr: '',
			} as any);

			const handler = registeredHandlers.get('feedback:search-issues');
			const result = await handler!({}, { query: 'split pane layouts' });
			expect(result).toEqual({ issues: [] });
		});

		it('caps results at 10 issues', async () => {
			const issues = Array.from({ length: 5 }, (_, i) => ({
				number: i + 1,
				title: `Issue ${i + 1}`,
				url: `https://github.com/RunMaestro/Maestro/issues/${i + 1}`,
				state: 'open',
				labels: [],
				createdAt: '2026-03-01T00:00:00Z',
				author: { login: 'user' },
			}));

			// Each search returns 5 unique issues - with enough chunks this could exceed 10
			let callCount = 0;
			vi.mocked(execFileNoThrow).mockImplementation(async () => {
				const batch = issues.map((iss) => ({
					...iss,
					number: iss.number + callCount * 5,
					title: `Issue ${iss.number + callCount * 5}`,
				}));
				callCount++;
				return { exitCode: 0, stdout: JSON.stringify(batch), stderr: '' } as any;
			});

			const handler = registeredHandlers.get('feedback:search-issues');
			const result = await handler!(
				{},
				{ query: 'alpha bravo charlie delta echo foxtrot golf hotel india juliet' }
			);

			expect(result.issues.length).toBeLessThanOrEqual(10);
		});
	});

	it('revalidates gh auth when cache is empty', async () => {
		vi.mocked(getCachedGhStatus).mockReturnValue(null);
		vi.mocked(isGhInstalled).mockResolvedValue(true);
		vi.mocked(execFileNoThrow).mockResolvedValue({
			exitCode: 0,
			stdout: '',
			stderr: '',
		} as any);

		const handler = registeredHandlers.get('feedback:check-gh-auth');
		const result = await handler!({});

		expect(execFileNoThrow).toHaveBeenCalledWith('gh', ['auth', 'status'], undefined, {
			PATH: '/usr/bin',
		});
		expect(setCachedGhStatus).toHaveBeenCalledWith('gh', true, true);
		expect(result).toEqual({ authenticated: true });
	});

	// Regression: every gh call in the feedback handler used to hardcode the bare
	// string 'gh', so Settings > GitHub CLI (gh) Path was silently ignored and
	// feedback reported "not installed" on installs where gh is not on PATH.
	it('honors a configured custom gh path when probing auth', async () => {
		vi.mocked(getSettingsStore).mockReturnValue({
			get: vi.fn(() => '/custom/bin/gh'),
		} as any);
		vi.mocked(getCachedGhStatus).mockReturnValue(null);
		vi.mocked(execFileNoThrow).mockResolvedValue({
			exitCode: 0,
			stdout: '',
			stderr: '',
		} as any);

		const handler = registeredHandlers.get('feedback:check-gh-auth');
		const result = await handler!({});

		// A configured path is authoritative, so `which`-based detection is skipped
		// and the binary itself is probed instead.
		expect(isGhInstalled).not.toHaveBeenCalled();
		expect(execFileNoThrow).toHaveBeenCalledWith('/custom/bin/gh', ['--version'], undefined, {
			PATH: '/usr/bin',
		});
		expect(execFileNoThrow).toHaveBeenCalledWith('/custom/bin/gh', ['auth', 'status'], undefined, {
			PATH: '/usr/bin',
		});
		expect(result).toEqual({ authenticated: true });
	});

	// Regression: the cache was path-agnostic, so a verdict the renderer's
	// checkGhCli() reached against the PATH-resolved gh answered for a configured
	// custom path, and a failed custom-path probe answered for everyone else.
	it('keys the cached verdict by the configured custom gh path', async () => {
		vi.mocked(getSettingsStore).mockReturnValue({
			get: vi.fn(() => '/custom/bin/gh'),
		} as any);
		vi.mocked(getCachedGhStatus).mockReturnValue(null);
		vi.mocked(execFileNoThrow).mockResolvedValue({
			exitCode: 1,
			stdout: '',
			stderr: 'no such file',
		} as any);

		const handler = registeredHandlers.get('feedback:check-gh-auth');
		const result = await handler!({});

		expect(getCachedGhStatus).toHaveBeenCalledWith('/custom/bin/gh');
		expect(setCachedGhStatus).toHaveBeenCalledWith('/custom/bin/gh', false, false);
		expect(result).toEqual({
			authenticated: false,
			reason: 'not-installed',
			message: expect.stringContaining('not installed'),
		});
	});

	it('reports a gh that is not signed in with the exact login command for that binary', async () => {
		vi.mocked(getSettingsStore).mockReturnValue({
			get: vi.fn(() => '/custom/bin/gh'),
		} as any);
		vi.mocked(getCachedGhStatus).mockReturnValue(null);
		vi.mocked(execFileNoThrow)
			.mockResolvedValueOnce({ exitCode: 0, stdout: 'gh version 2', stderr: '' } as any)
			.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'not logged in' } as any);

		const result = await registeredHandlers.get('feedback:check-gh-auth')!({});

		expect(result).toMatchObject({
			authenticated: false,
			reason: 'not-authenticated',
			login: {
				command: '/custom/bin/gh',
				args: ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'],
				display: '/custom/bin/gh auth login --hostname github.com --git-protocol https --web',
			},
		});
	});

	it('skips the cached verdict when asked for a fresh check', async () => {
		vi.mocked(getSettingsStore).mockReturnValue({ get: vi.fn(() => '') } as any);
		vi.mocked(getCachedGhStatus).mockReturnValue(null);
		vi.mocked(isGhInstalled).mockResolvedValue(true);
		vi.mocked(execFileNoThrow).mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' } as any);

		const result = await registeredHandlers.get('feedback:check-gh-auth')!({}, { fresh: true });

		expect(clearGhCache).toHaveBeenCalledOnce();
		expect(result).toEqual({ authenticated: true });
	});

	it('flags a submit that gh refused for an expired login, so the chat can offer to sign in', async () => {
		vi.mocked(execFileNoThrow)
			.mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' } as any)
			.mockResolvedValueOnce({
				exitCode: 1,
				stdout: '',
				stderr: 'HTTP 401: Bad credentials',
			} as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.unlink).mockResolvedValue(undefined);

		const result = await registeredHandlers.get('feedback:submit-conversation')!(
			{},
			{
				category: 'bug_report',
				summary: 'Player stuck',
				expectedBehavior: 'It moves',
				actualBehavior: 'It does not',
			}
		);

		expect(result).toMatchObject({ success: false, needsGhLogin: true });
	});

	describe('submitting a report', () => {
		const submit = (payload: Record<string, unknown>) =>
			registeredHandlers.get('feedback:submit-conversation')!({}, payload);

		const bodyWrites = () =>
			vi
				.mocked(fs.writeFile)
				.mock.calls.filter(([target]) => String(target).endsWith('.md'))
				.map(([target, contents]) => ({ path: String(target), contents: String(contents) }));

		const issueCreateArgs = () =>
			vi
				.mocked(execFileNoThrow)
				.mock.calls.map(([, args]) => (args ?? []) as string[])
				.filter((args) => args[0] === 'issue' && args[1] === 'create');

		beforeEach(() => {
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);
			vi.mocked(fs.unlink).mockResolvedValue(undefined);
		});

		it('gives two concurrent submissions their own temp files and upload paths', async () => {
			mockConversationGh({
				uploadResults: [
					{ ok: true, downloadUrl: 'https://raw.example/a.png' },
					{ ok: true, downloadUrl: 'https://raw.example/b.png' },
				],
			});

			const screenshot = (base64: string) => [
				{ name: 'shot.png', dataUrl: `data:image/png;base64,${base64}` },
			];
			const [first, second] = await Promise.all([
				submit({
					category: 'bug_report',
					summary: 'First report',
					expectedBehavior: 'e1',
					actualBehavior: 'a1',
					attachments: screenshot('AAA'),
				}),
				submit({
					category: 'bug_report',
					summary: 'Second report',
					expectedBehavior: 'e2',
					actualBehavior: 'a2',
					attachments: screenshot('BBB'),
				}),
			]);

			expect(first.success).toBe(true);
			expect(second.success).toBe(true);

			const uploadPayloadPaths = vi
				.mocked(fs.writeFile)
				.mock.calls.map(([target]) => String(target))
				.filter((target) => target.includes('maestro-feedback-upload-'));
			expect(new Set(uploadPayloadPaths).size).toBe(2);

			const repoPaths = vi
				.mocked(execFileNoThrow)
				.mock.calls.map(([, args]) => (args ?? []) as string[])
				.filter((args) => args.join(' ').includes('contents/feedback/'))
				.map((args) => args.find((arg) => arg.includes('contents/feedback/'))!);
			expect(repoPaths).toHaveLength(2);
			expect(repoPaths[0]).not.toBe(repoPaths[1]);

			const bodies = bodyWrites();
			expect(new Set(bodies.map((body) => body.path)).size).toBe(2);
			expect(bodies.some((body) => body.contents.includes('First report'))).toBe(true);
			expect(bodies.some((body) => body.contents.includes('Second report'))).toBe(true);
		});

		it('refuses either report after two file concurrently', async () => {
			mockConversationGh();
			const reportA = {
				category: 'bug_report',
				summary: 'Concurrent A',
				expectedBehavior: 'e',
				actualBehavior: 'a',
			};
			const reportB = { ...reportA, summary: 'Concurrent B' };

			const [firstA, firstB] = await Promise.all([submit(reportA), submit(reportB)]);
			expect(firstA.success).toBe(true);
			expect(firstB.success).toBe(true);

			const secondA = await submit(reportA);
			const secondB = await submit(reportB);
			expect(secondA).toMatchObject({ success: false });
			expect(secondA.error).toContain('already been filed');
			expect(secondB).toMatchObject({ success: false });
			expect(secondB.error).toContain('already been filed');
			expect(issueCreateArgs()).toHaveLength(2);
		});

		it('keeps the screenshots that uploaded when a later one fails, and warns', async () => {
			mockConversationGh({
				uploadResults: [{ ok: true, downloadUrl: 'https://raw.example/first.png' }, { ok: false }],
			});

			const result = await submit({
				category: 'bug_report',
				summary: 'Two screenshots',
				expectedBehavior: 'e',
				actualBehavior: 'a',
				attachments: [
					{ name: 'first.png', dataUrl: 'data:image/png;base64,AAA' },
					{ name: 'second.png', dataUrl: 'data:image/png;base64,BBB' },
				],
			});

			expect(result).toMatchObject({ success: true });
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings?.[0]).toContain('second.png');

			const body = bodyWrites()[0].contents;
			expect(body).toContain('![first.png](https://raw.example/first.png)');
			expect(body).not.toContain('second.png');
		});

		it('does not claim the issue was filed when upload and issue creation both fail', async () => {
			mockConversationGh({ uploadResults: [{ ok: false }], issueCreateFails: true });

			const result = await submit({
				category: 'bug_report',
				summary: 'Nothing was filed',
				expectedBehavior: 'e',
				actualBehavior: 'a',
				attachments: [{ name: 'shot.png', dataUrl: 'data:image/png;base64,AAA' }],
			});

			expect(result.success).toBe(false);
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings?.[0]).toContain('could not be uploaded');
			expect(result.warnings?.[0]).not.toContain('filed');
		});

		it('refuses a report that changed after the user reviewed it', async () => {
			const reviewedFingerprint = feedbackReportFingerprint({
				category: 'bug_report',
				summary: 'Old summary',
				expectedBehavior: 'e',
				actualBehavior: 'a',
			});

			const result = await submit({
				category: 'bug_report',
				summary: 'New summary',
				expectedBehavior: 'e',
				actualBehavior: 'a',
				reviewedFingerprint,
			});

			expect(result).toMatchObject({ success: false });
			expect(result.error).toContain('changed');
			expect(execFileNoThrow).not.toHaveBeenCalled();
		});

		it('refuses to file the same report twice in one session', async () => {
			mockConversationGh();
			const payload = {
				category: 'bug_report',
				summary: 'Only once',
				expectedBehavior: 'e',
				actualBehavior: 'a',
			};

			const first = await submit(payload);
			const second = await submit(payload);

			expect(first.success).toBe(true);
			expect(second).toMatchObject({ success: false });
			expect(second.error).toContain('already been filed');
			expect(issueCreateArgs()).toHaveLength(1);
		});

		it('refuses a second submit of a report that is still being filed', async () => {
			let releaseIssueCreate!: () => void;
			const issueCreateGate = new Promise<void>((resolve) => {
				releaseIssueCreate = resolve;
			});
			let markIssueCreateStarted!: () => void;
			const issueCreateStarted = new Promise<void>((resolve) => {
				markIssueCreateStarted = resolve;
			});
			vi.mocked(execFileNoThrow).mockImplementation(async (_command, args) => {
				const argv = (args ?? []) as string[];
				if (argv[0] === 'issue' && argv[1] === 'create') {
					markIssueCreateStarted();
					await issueCreateGate;
					return {
						exitCode: 0,
						stdout: 'https://github.com/RunMaestro/Maestro/issues/2001\n',
						stderr: '',
					} as any;
				}
				return { exitCode: 0, stdout: '', stderr: '' } as any;
			});
			const payload = {
				category: 'bug_report',
				summary: 'Held while filing',
				expectedBehavior: 'e',
				actualBehavior: 'a',
			};

			const firstPromise = submit(payload);
			await issueCreateStarted;

			const second = await submit(payload);
			expect(second).toMatchObject({ success: false });
			expect(second.error).toContain('already being filed');

			releaseIssueCreate();
			const first = await firstPromise;
			expect(first.success).toBe(true);
			expect(issueCreateArgs()).toHaveLength(1);
		});

		it('releases the claim when the first submit fails, so a retry can file', async () => {
			let createCount = 0;
			vi.mocked(execFileNoThrow).mockImplementation(async (_command, args) => {
				const argv = (args ?? []) as string[];
				if (argv[0] === 'issue' && argv[1] === 'create') {
					createCount += 1;
					return createCount === 1
						? ({ exitCode: 1, stdout: '', stderr: 'gh exploded' } as any)
						: ({
								exitCode: 0,
								stdout: 'https://github.com/RunMaestro/Maestro/issues/2002\n',
								stderr: '',
							} as any);
				}
				return { exitCode: 0, stdout: '', stderr: '' } as any;
			});
			const payload = {
				category: 'bug_report',
				summary: 'Retry after failure',
				expectedBehavior: 'e',
				actualBehavior: 'a',
			};

			const first = await submit(payload);
			const second = await submit(payload);

			expect(first).toMatchObject({ success: false });
			expect(second.success).toBe(true);
			expect(issueCreateArgs()).toHaveLength(2);
		});

		it('tracks different reports filing at once without overwriting their claims', async () => {
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let started = 0;
			let markBothStarted!: () => void;
			const bothStarted = new Promise<void>((resolve) => {
				markBothStarted = resolve;
			});
			let created = 0;
			vi.mocked(execFileNoThrow).mockImplementation(async (_command, args) => {
				const argv = (args ?? []) as string[];
				if (argv[0] === 'issue' && argv[1] === 'create') {
					started += 1;
					if (started === 2) markBothStarted();
					await gate;
					created += 1;
					return {
						exitCode: 0,
						stdout: `https://github.com/RunMaestro/Maestro/issues/${3000 + created}\n`,
						stderr: '',
					} as any;
				}
				return { exitCode: 0, stdout: '', stderr: '' } as any;
			});
			const reportA = {
				category: 'bug_report',
				summary: 'Report A',
				expectedBehavior: 'e',
				actualBehavior: 'a',
			};
			const reportB = { ...reportA, summary: 'Report B' };

			const firstA = submit(reportA);
			const firstB = submit(reportB);
			await bothStarted;

			const secondA = await submit(reportA);
			expect(secondA).toMatchObject({ success: false });
			expect(secondA.error).toContain('already being filed');

			release();
			const [a, b] = await Promise.all([firstA, firstB]);
			expect(a.success).toBe(true);
			expect(b.success).toBe(true);
			expect(issueCreateArgs()).toHaveLength(2);
		});

		it('keeps the performance trace when issue creation fails, then deletes it on success', async () => {
			// The caller names the trace through a link; the check answers with the real
			// file, and that file is what is read and deleted.
			const tracePath = '/mock/temp-link/maestro-profile-2026-11-24T12-34-56.zip';
			const realTracePath = '/mock/temp/maestro-profile-2026-11-24T12-34-56.zip';
			vi.mocked(checkFeedbackTraceBundle).mockResolvedValue({ ok: true, realPath: realTracePath });
			vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('zip-data'));
			let createCalls = 0;
			vi.mocked(execFileNoThrow).mockImplementation(async (_command, args) => {
				const argv = (args ?? []) as string[];
				const joined = argv.join(' ');
				if (argv[0] === 'issue' && argv[1] === 'create') {
					createCalls += 1;
					return createCalls === 1
						? ({ exitCode: 1, stdout: '', stderr: 'gh exploded' } as any)
						: ({
								exitCode: 0,
								stdout: 'https://github.com/RunMaestro/Maestro/issues/2003\n',
								stderr: '',
							} as any);
				}
				if (joined.includes('contents/feedback/')) {
					return {
						exitCode: 0,
						stdout: JSON.stringify({
							content: { download_url: 'https://raw.example/trace.zip' },
						}),
						stderr: '',
					} as any;
				}
				return { exitCode: 0, stdout: '', stderr: '' } as any;
			});
			const payload = {
				category: 'bug_report',
				summary: 'Trace attached',
				expectedBehavior: 'e',
				actualBehavior: 'a',
				performanceTracePath: tracePath,
			};
			const unlinked = () => vi.mocked(fs.unlink).mock.calls.map(([target]) => String(target));

			const first = await submit(payload);
			expect(first.success).toBe(false);
			expect(checkFeedbackTraceBundle).toHaveBeenCalledWith(tracePath);
			expect(fs.readFile).toHaveBeenCalledWith(realTracePath);
			expect(unlinked()).not.toContain(realTracePath);
			expect(forgetFeedbackTraceBundle).not.toHaveBeenCalled();

			const second = await submit(payload);
			expect(second.success).toBe(true);
			expect(unlinked()).toContain(realTracePath);
			expect(unlinked()).not.toContain(tracePath);
			expect(forgetFeedbackTraceBundle).toHaveBeenCalledWith(realTracePath);
		});

		it('refuses the whole submit when the trace path fails the check, and deletes nothing', async () => {
			mockConversationGh();
			vi.mocked(checkFeedbackTraceBundle).mockResolvedValue({
				ok: false,
				reason: 'not in the folder Maestro writes traces to',
			});
			const stolen = '/Users/me/.ssh/id_rsa';
			const report = {
				category: 'bug_report',
				summary: 'Trace from elsewhere',
				expectedBehavior: 'e',
				actualBehavior: 'a',
				attachments: [{ name: 'shot.png', dataUrl: 'data:image/png;base64,AAAA' }],
			};

			const result = await submit({ ...report, performanceTracePath: stolen });

			expect(result).toMatchObject({ success: false });
			expect(result.error).toContain('performanceTracePath');
			expect(result.error).toContain('not in the folder Maestro writes traces to');
			expect(checkFeedbackTraceBundle).toHaveBeenCalledWith(stolen);
			// Nothing was read, uploaded, filed, or deleted.
			expect(fs.readFile).not.toHaveBeenCalledWith(stolen);
			expect(vi.mocked(fs.unlink).mock.calls.map(([target]) => String(target))).not.toContain(
				stolen
			);
			const ghCalls = vi
				.mocked(execFileNoThrow)
				.mock.calls.map(([, args]) => ((args ?? []) as string[]).join(' '));
			expect(ghCalls.some((call) => call.includes('contents/feedback/'))).toBe(false);
			expect(issueCreateArgs()).toHaveLength(0);

			// The refusal released the report, so the same report without the trace still files.
			const retry = await submit(report);
			expect(retry).toMatchObject({ success: true });
		});

		it('treats an empty or null trace path as no trace', async () => {
			mockConversationGh();
			const report = {
				category: 'bug_report',
				summary: 'No trace',
				expectedBehavior: 'e',
				actualBehavior: 'a',
			};

			const empty = await submit({ ...report, performanceTracePath: '' });
			resetFeedbackSubmissionGuard();
			const none = await submit({ ...report, performanceTracePath: null });

			expect(empty).toMatchObject({ success: true });
			expect(none).toMatchObject({ success: true });
			expect(checkFeedbackTraceBundle).not.toHaveBeenCalled();
		});

		it('files a report longer than the Windows command line limit whole, via --body-file', async () => {
			mockConversationGh();
			const long = 'x'.repeat(4990);

			const result = await submit({
				category: 'bug_report',
				summary: 'Long report',
				expectedBehavior: long,
				actualBehavior: long,
				additionalContext: long,
			});

			expect(result).toMatchObject({ success: true });
			expect(bodyWrites()[0].contents).toContain(long);

			const createArgs = issueCreateArgs()[0];
			expect(createArgs).toContain('--body-file');
			expect(createArgs).not.toContain('--body');
		});
	});

	it('falls back to which-based detection when no custom path is configured', async () => {
		vi.mocked(getSettingsStore).mockReturnValue({ get: vi.fn(() => '   ') } as any);
		vi.mocked(getCachedGhStatus).mockReturnValue(null);
		vi.mocked(isGhInstalled).mockResolvedValue(true);
		vi.mocked(execFileNoThrow).mockResolvedValue({
			exitCode: 0,
			stdout: '',
			stderr: '',
		} as any);

		const handler = registeredHandlers.get('feedback:check-gh-auth');
		await handler!({});

		// A whitespace-only setting means "unset", not a path.
		expect(isGhInstalled).toHaveBeenCalled();
		expect(execFileNoThrow).not.toHaveBeenCalledWith(
			expect.anything(),
			['--version'],
			undefined,
			expect.anything()
		);
	});

	// The guard is a predicate rather than a try/catch so that a REAL settings
	// failure still surfaces instead of silently running some other binary.
	it('falls back to auto-detection when the stores are not initialised', async () => {
		vi.mocked(isInitialized).mockReturnValue(false);
		vi.mocked(getCachedGhStatus).mockReturnValue(null);
		vi.mocked(isGhInstalled).mockResolvedValue(true);
		vi.mocked(execFileNoThrow).mockResolvedValue({
			exitCode: 0,
			stdout: '',
			stderr: '',
		} as any);

		const handler = registeredHandlers.get('feedback:check-gh-auth');
		const result = await handler!({});

		expect(getSettingsStore).not.toHaveBeenCalled();
		expect(isGhInstalled).toHaveBeenCalled();
		expect(result).toEqual({ authenticated: true });
	});

	describe('feedback:get-conversation-prompt', () => {
		const getPrompt = () => registeredHandlers.get('feedback:get-conversation-prompt')!({});

		it('runs diagnostics from the home directory, not the app cwd', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined as any);

			const result = await getPrompt();

			// A Finder-launched .app has cwd '/', where no diagnostic resolves.
			expect(result.cwd).toBe(os.homedir());
		});

		it('points the agent at today log when file logging is on', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined as any);

			const { environment, prompt } = await getPrompt();

			expect(environment).toContain('/mock/logs/maestro-2026-08-21.log');
			expect(environment).toContain('today, live');
			expect(prompt).toContain(environment);
			expect(prompt).not.toContain('{{ENVIRONMENT}}');
		});

		it('names the most recent log as stale when today has none', async () => {
			vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));
			vi.mocked(fs.readdir).mockResolvedValue([
				'maestro-2026-08-01.log',
				'maestro-2026-08-19.log',
				'notes.txt',
			] as any);

			const { environment } = await getPrompt();

			expect(environment).toContain('maestro-2026-08-19.log');
			expect(environment).toContain('stale');
			expect(environment).not.toContain('maestro-2026-08-01.log');
		});

		it('tells the agent not to hunt for a log that does not exist', async () => {
			vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));
			vi.mocked(fs.readdir).mockRejectedValue(new Error('ENOENT'));

			const { environment } = await getPrompt();

			expect(environment).toContain('Do not try to read one');
		});

		it('advertises maestro-cli only when it is actually installed', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined as any);
			registeredHandlers.clear();
			registerFeedbackHandlers({
				getProcessManager: () => mockProcessManager as any,
				getAppWindows: () => appWindows,
				getMaestroCliManager: () =>
					({
						checkStatus: vi.fn().mockResolvedValue({
							installed: true,
							commandPath: '/usr/local/bin/maestro-cli',
						}),
					}) as any,
			});

			const { environment } = await getPrompt();

			expect(environment).toContain('maestro-cli: available at /usr/local/bin/maestro-cli');
		});

		it('tells the agent to skip maestro-cli diagnostics when it is missing', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined as any);
			registeredHandlers.clear();
			registerFeedbackHandlers({
				getProcessManager: () => mockProcessManager as any,
				getAppWindows: () => appWindows,
				getMaestroCliManager: () =>
					({
						checkStatus: vi.fn().mockResolvedValue({ installed: false, commandPath: null }),
					}) as any,
			});

			const { environment } = await getPrompt();

			expect(environment).toContain('maestro-cli: NOT installed');
		});

		it('still returns a prompt when the maestro-cli probe throws', async () => {
			vi.mocked(fs.access).mockResolvedValue(undefined as any);
			registeredHandlers.clear();
			registerFeedbackHandlers({
				getProcessManager: () => mockProcessManager as any,
				getAppWindows: () => appWindows,
				getMaestroCliManager: () =>
					({
						checkStatus: vi.fn().mockRejectedValue(new Error('probe blew up')),
					}) as any,
			});

			// A status probe failure must not take the whole feedback flow down.
			const { environment } = await getPrompt();

			expect(environment).toContain('Maestro version: 0.15.3');
			expect(environment).not.toContain('maestro-cli:');
		});
	});
});

describe('feedback drafts handlers', () => {
	const sampleDraft = {
		id: 'draft-1',
		suggestedName: 'App crashes on save',
		category: 'bug_report' as const,
		summary: 'App crashes on save',
		confidence: 80,
		agentType: 'claude-code',
		messages: [{ role: 'user' as const, content: 'It crashes when I save', timestamp: 1000 }],
		attachments: [
			{ id: 'a1', name: 'shot.png', dataUrl: 'data:image/png;base64,abc123', sizeBytes: 42 },
		],
		inputDraft: 'more details to add',
		includeDebugPackage: false,
		createdAt: 1000,
		updatedAt: 1000,
	};

	beforeEach(() => {
		vi.clearAllMocks();
		registeredHandlers.clear();
		registerFeedbackHandlers({
			getProcessManager: () => mockProcessManager as any,
			getAppWindows: () => appWindows,
		});
	});

	it('registers the drafts list/save/delete handlers', () => {
		expect(ipcMain.handle).toHaveBeenCalledWith('feedback:drafts:list', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('feedback:drafts:save', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('feedback:drafts:delete', expect.any(Function));
	});

	it('returns an empty list when the drafts file is missing', async () => {
		vi.mocked(fs.readFile).mockRejectedValue(new Error('ENOENT'));

		const handler = registeredHandlers.get('feedback:drafts:list');
		const result = await handler!({});

		expect(result).toEqual({ drafts: [] });
	});

	it('lists drafts sorted by updatedAt descending', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(
			JSON.stringify({
				drafts: [
					{ ...sampleDraft, id: 'older', updatedAt: 100 },
					{ ...sampleDraft, id: 'newer', updatedAt: 900 },
				],
			}) as any
		);

		const handler = registeredHandlers.get('feedback:drafts:list');
		const result = await handler!({});

		expect(result.drafts.map((d: { id: string }) => d.id)).toEqual(['newer', 'older']);
	});

	it('saves a new draft and writes it with timestamps', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ drafts: [] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:drafts:save');
		const result = await handler!({}, sampleDraft);

		expect(result.draft.id).toBe('draft-1');
		expect(result.draft.updatedAt).toBeGreaterThan(0);

		const writeCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([p]) => String(p).includes('feedback-drafts.json'));
		expect(writeCall).toBeDefined();
		const written = JSON.parse(String(writeCall?.[1]));
		expect(written.drafts).toHaveLength(1);
		expect(written.drafts[0].id).toBe('draft-1');
		expect(written.drafts[0].suggestedName).toBe('App crashes on save');
		expect(written.drafts[0].attachments).toHaveLength(1);
	});

	it('upserts an existing draft instead of duplicating it', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ drafts: [sampleDraft] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:drafts:save');
		await handler!({}, { ...sampleDraft, summary: 'Updated summary' });

		const writeCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([p]) => String(p).includes('feedback-drafts.json'));
		const written = JSON.parse(String(writeCall?.[1]));
		expect(written.drafts).toHaveLength(1);
		expect(written.drafts[0].id).toBe('draft-1');
		expect(written.drafts[0].summary).toBe('Updated summary');
		expect(written.drafts[0].createdAt).toBe(1000);
	});

	it("keeps a stored draft another window saved over the editor's copy, and saves this one beside it", async () => {
		// The stored draft changed (stamp 5000) after the copy this editor
		// started from (stamp 1000): replacing it would put older text back.
		const newer = { ...sampleDraft, summary: 'Newer text from another window', updatedAt: 5000 };
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ drafts: [newer] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:drafts:save');
		const result = await handler!(
			{},
			{ ...sampleDraft, summary: 'This window text' },
			{ baseUpdatedAt: 1000 }
		);

		expect(result.draft.id).not.toBe('draft-1');
		expect(result.draft.summary).toBe('This window text');
		const writeCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([p]) => String(p).includes('feedback-drafts.json'));
		const written = JSON.parse(String(writeCall?.[1]));
		expect(written.drafts).toHaveLength(2);
		expect(written.drafts.find((d: { id: string }) => d.id === 'draft-1').summary).toBe(
			'Newer text from another window'
		);
		expect(written.drafts.find((d: { id: string }) => d.id === result.draft.id).summary).toBe(
			'This window text'
		);
	});

	it('keeps the text of both windows that resumed one draft and both save it for a restart', async () => {
		// One draft file that keeps each write, so the second save sees the first.
		let file = JSON.stringify({ drafts: [{ ...sampleDraft, updatedAt: 1000 }] });
		vi.mocked(fs.readFile).mockImplementation(async () => file as any);
		vi.mocked(fs.writeFile).mockImplementation(async (p, data) => {
			if (String(p).includes('feedback-drafts.json')) file = String(data);
		});
		vi.mocked(fs.rename).mockResolvedValue(undefined);
		const handler = registeredHandlers.get('feedback:drafts:save');

		// Both windows resumed the stored copy (stamp 1000). The window that
		// starts the restart saves first, then main saves the other window's.
		const first = await handler!(
			{},
			{ ...sampleDraft, summary: 'Window 1 text' },
			{ baseUpdatedAt: 1000 }
		);
		const second = await handler!(
			{},
			{ ...sampleDraft, summary: 'Window 2 text' },
			{ baseUpdatedAt: 1000 }
		);

		expect(first.draft.id).toBe('draft-1');
		expect(second.draft.id).not.toBe('draft-1');
		const stored = JSON.parse(file).drafts.map((d: { id: string; summary: string }) => [
			d.id === 'draft-1',
			d.summary,
		]);
		expect(stored).toEqual(
			expect.arrayContaining([
				[true, 'Window 1 text'],
				[false, 'Window 2 text'],
			])
		);
		expect(stored).toHaveLength(2);
	});

	it("replaces the stored draft when it is still the editor's copy", async () => {
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ drafts: [sampleDraft] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:drafts:save');
		const result = await handler!(
			{},
			{ ...sampleDraft, summary: 'Edited' },
			{ baseUpdatedAt: sampleDraft.updatedAt }
		);

		expect(result.draft.id).toBe('draft-1');
		const writeCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([p]) => String(p).includes('feedback-drafts.json'));
		const written = JSON.parse(String(writeCall?.[1]));
		expect(written.drafts).toHaveLength(1);
		expect(written.drafts[0].summary).toBe('Edited');
	});

	it('moves the stored stamp forward even when a save lands in the same millisecond', async () => {
		// Two saves stamped alike would look like the same copy to `baseUpdatedAt`.
		const now = vi.spyOn(Date, 'now').mockReturnValue(5000);
		try {
			vi.mocked(fs.readFile).mockResolvedValue(
				JSON.stringify({ drafts: [{ ...sampleDraft, updatedAt: 5000 }] }) as any
			);
			vi.mocked(fs.writeFile).mockResolvedValue(undefined);

			const handler = registeredHandlers.get('feedback:drafts:save');
			const result = await handler!({}, { ...sampleDraft, summary: 'Same millisecond' });

			expect(result.draft.updatedAt).toBe(5001);
		} finally {
			now.mockRestore();
		}
	});

	it('deletes a draft by id and writes the remaining list', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ drafts: [sampleDraft] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:drafts:delete');
		const result = await handler!({}, { id: 'draft-1' });

		expect(result).toEqual({});
		const writeCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([p]) => String(p).includes('feedback-drafts.json'));
		const written = JSON.parse(String(writeCall?.[1]));
		expect(written.drafts).toEqual([]);
	});

	it('persists and clamps the submit-ready response on save', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ drafts: [] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.rename).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:drafts:save');
		const result = await handler!(
			{},
			{
				...sampleDraft,
				lastResponse: {
					confidence: 95,
					ready: true,
					message: 'Looks good',
					category: 'bug_report',
					summary: 'Crash on save',
					structured: {
						expectedBehavior: 'no crash',
						actualBehavior: 'crash',
						reproductionSteps: 'save',
						additionalContext: '',
					},
				},
			}
		);

		expect(result.draft.lastResponse?.ready).toBe(true);
		expect(result.draft.lastResponse?.structured.expectedBehavior).toBe('no crash');

		const writeCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([p]) => String(p).includes('feedback-drafts.json'));
		const written = JSON.parse(String(writeCall?.[1]));
		expect(written.drafts[0].lastResponse.ready).toBe(true);
		expect(written.drafts[0].lastResponse.structured.actualBehavior).toBe('crash');
	});

	it('normalizes a malformed lastResponse to null', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ drafts: [] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.rename).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:drafts:save');
		const result = await handler!({}, { ...sampleDraft, lastResponse: 'not-an-object' });

		expect(result.draft.lastResponse).toBeNull();
	});

	describe('the 30-draft limit', () => {
		/** A drafts file that keeps each write, holding `drafts` to start. */
		function draftsFile(drafts: Array<Record<string, unknown>>) {
			const state = { file: JSON.stringify({ drafts }), writes: 0 };
			vi.mocked(fs.readFile).mockImplementation(async () => state.file as any);
			vi.mocked(fs.writeFile).mockImplementation(async (p, data) => {
				if (String(p).includes('feedback-drafts.json')) {
					state.file = String(data);
					state.writes++;
				}
			});
			vi.mocked(fs.rename).mockResolvedValue(undefined);
			const stored = () =>
				JSON.parse(state.file).drafts as Array<{ id: string; summary: string; updatedAt: number }>;
			return { state, stored };
		}
		const fullOf = (count: number, stamp: (i: number) => unknown) =>
			Array.from({ length: count }, (_, i) => ({
				...sampleDraft,
				id: `old-${i}`,
				summary: `Old ${i}`,
				createdAt: 1,
				updatedAt: stamp(i),
			}));

		it('keeps a new draft when the stored stamps run ahead of the clock', async () => {
			// The clock was set back after these were written: 30 drafts stamped
			// an hour ahead. A new draft stamped `now` would sort last and be cut.
			const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
			try {
				const { stored } = draftsFile(fullOf(30, (i) => 1_000_000 + 3_600_000 + i));
				const save = registeredHandlers.get('feedback:drafts:save')!;

				const result = await save({}, { ...sampleDraft, id: 'brand-new', summary: 'New' });

				expect(stored().map((d) => d.id)).toContain('brand-new');
				expect(stored()).toHaveLength(30);
				expect(result.draft.updatedAt).toBe(1_000_000 + 3_600_000 + 29 + 1);
				// The oldest stored draft made room.
				expect(stored().map((d) => d.id)).not.toContain('old-0');
			} finally {
				now.mockRestore();
			}
		});

		it('keeps the conflict copy when the stored stamps run ahead of the clock', async () => {
			const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
			try {
				const ahead = fullOf(30, (i) => 1_000_000 + 3_600_000 + i);
				ahead[0] = { ...ahead[0], id: 'draft-1', summary: 'Other window text' };
				const { stored } = draftsFile(ahead);
				const save = registeredHandlers.get('feedback:drafts:save')!;

				// This window started from an older copy of draft-1 (stamp 1000), so
				// its text becomes a new draft beside the other window's.
				const result = await save(
					{},
					{ ...sampleDraft, summary: 'This window text' },
					{ baseUpdatedAt: 1000 }
				);

				expect(result.draft.id).not.toBe('draft-1');
				const summaries = stored().map((d) => d.summary);
				expect(summaries).toContain('This window text');
				expect(stored()).toHaveLength(30);
			} finally {
				now.mockRestore();
			}
		});

		it('fails the save, writing nothing, when the draft would still be cut', async () => {
			// Stamps stored as text are not counted when the new draft is stamped,
			// yet the sort still reads these as far ahead of the clock, so the new
			// draft sorts past the limit: never report it saved.
			const { state, stored } = draftsFile(fullOf(30, (i) => String(9_000_000_000_000 + i)));
			const before = stored();
			const save = registeredHandlers.get('feedback:drafts:save')!;

			await expect(save({}, { ...sampleDraft, id: 'brand-new', summary: 'New' })).rejects.toThrow(
				/saved-draft limit/
			);
			expect(state.writes).toBe(0);
			expect(stored()).toEqual(before);
		});

		it('leaves a stored draft as it is for an ifMissing save', async () => {
			const { state, stored } = draftsFile([
				{ ...sampleDraft, summary: 'Newer text from another window', updatedAt: 7000 },
			]);
			const save = registeredHandlers.get('feedback:drafts:save')!;

			const result = await save(
				{},
				{ ...sampleDraft, summary: 'This editor copy', updatedAt: 1000 },
				{ ifMissing: true }
			);

			expect(result).toEqual({
				draft: expect.objectContaining({
					id: 'draft-1',
					summary: 'Newer text from another window',
				}),
				kept: true,
			});
			expect(state.writes).toBe(0);
			expect(stored()[0].summary).toBe('Newer text from another window');
		});

		it('puts a draft the limit dropped back under the same id for an ifMissing save', async () => {
			// Another window's new draft pushed draft-1 out of a full list; its
			// editor still holds it unchanged and saves it back for the restart.
			const { stored } = draftsFile(fullOf(30, (i) => 2000 + i));
			const save = registeredHandlers.get('feedback:drafts:save')!;

			const result = await save({}, { ...sampleDraft, summary: 'Held text' }, { ifMissing: true });

			expect(result.kept).toBeUndefined();
			expect(result.draft.id).toBe('draft-1');
			expect(stored()).toHaveLength(30);
			expect(stored()[0]).toEqual(expect.objectContaining({ id: 'draft-1', summary: 'Held text' }));
			expect(stored()[0].updatedAt).toBeGreaterThan(2029);
		});
	});

	it('serializes overlapping saves so neither draft is lost (read-modify-write race)', async () => {
		// Back the mocked fs with an in-memory file so an unserialized
		// read-modify-write would clobber: both saves would read the empty base
		// and the later write would drop the earlier draft.
		const norm = (p: unknown): string => String(p).replace(/\\/g, '/');
		const draftsFile = '/mock/userData/feedback-drafts.json';
		const files = new Map<string, string>([[draftsFile, JSON.stringify({ drafts: [] })]]);
		const tmps = new Map<string, string>();
		vi.mocked(fs.mkdir).mockResolvedValue(undefined as any);
		vi.mocked(fs.readFile).mockImplementation(async (p: any) => {
			await new Promise((r) => setTimeout(r, 0));
			const content = files.get(norm(p));
			if (content === undefined) throw new Error('ENOENT');
			return content as any;
		});
		vi.mocked(fs.writeFile).mockImplementation(async (p: any, data: any) => {
			await new Promise((r) => setTimeout(r, 0));
			tmps.set(norm(p), String(data));
			return undefined as any;
		});
		vi.mocked(fs.rename).mockImplementation(async (from: any, to: any) => {
			const content = tmps.get(norm(from));
			if (content !== undefined) files.set(norm(to), content);
			tmps.delete(norm(from));
			return undefined as any;
		});

		const save = registeredHandlers.get('feedback:drafts:save');
		await Promise.all([
			save!({}, { ...sampleDraft, id: 'first' }),
			save!({}, { ...sampleDraft, id: 'second' }),
		]);

		const ids = JSON.parse(String(files.get(draftsFile)))
			.drafts.map((d: { id: string }) => d.id)
			.sort();
		expect(ids).toEqual(['first', 'second']);
	});

	it('keeps the newest messages when trimming beyond the cap', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ drafts: [] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.rename).mockResolvedValue(undefined);

		// 205 messages: only the last 200 (MAX_DRAFT_MESSAGES) survive, and they
		// must be the newest ones, not the oldest. Trimming from the front would
		// drop a user's most recent exchange on resume.
		const messages = Array.from({ length: 205 }, (_, i) => ({
			role: 'user' as const,
			content: `msg-${i}`,
			timestamp: 1000 + i,
		}));

		const handler = registeredHandlers.get('feedback:drafts:save');
		const result = await handler!({}, { ...sampleDraft, messages });

		expect(result.draft.messages).toHaveLength(200);
		// Oldest five (msg-0..msg-4) dropped; newest message survives at the end.
		expect(result.draft.messages[0].content).toBe('msg-5');
		expect(result.draft.messages[199].content).toBe('msg-204');
	});

	it('preserves long unsent composer input up to the draft message cap', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ drafts: [] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.rename).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:drafts:save');

		// 8000 chars exceeds the 5000 field cap but fits the 20000 message cap:
		// composer text in that range must survive a save/resume round-trip
		// instead of being silently truncated to the field limit.
		const longInput = 'a'.repeat(8000);
		const result = await handler!({}, { ...sampleDraft, inputDraft: longInput });
		expect(result.draft.inputDraft).toHaveLength(8000);

		// Beyond the message cap it is still clamped to MAX_DRAFT_MESSAGE_LENGTH.
		const hugeInput = 'a'.repeat(25000);
		const clamped = await handler!({}, { ...sampleDraft, inputDraft: hugeInput });
		expect(clamped.draft.inputDraft).toHaveLength(20000);
	});

	const sampleIssue = {
		number: 101,
		url: 'https://github.com/RunMaestro/Maestro/issues/101',
		title: 'Bug: Feedback modal crashes',
		category: 'bug_report' as const,
		submittedAt: 1000,
		state: 'open' as const,
		lastCheckedAt: 1000,
	};

	it('registers the submitted-issue history handlers', () => {
		expect(ipcMain.handle).toHaveBeenCalledWith('feedback:issues:list', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('feedback:issues:delete', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith(
			'feedback:issues:refresh-states',
			expect.any(Function)
		);
	});

	it('returns an empty issue history when the file is missing', async () => {
		vi.mocked(fs.readFile).mockRejectedValue(new Error('ENOENT'));

		const handler = registeredHandlers.get('feedback:issues:list');
		const result = await handler!({});

		expect(result).toEqual({ issues: [] });
	});

	it('lists submitted issues sorted by submittedAt descending', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(
			JSON.stringify({
				issues: [
					{ ...sampleIssue, number: 1, submittedAt: 100 },
					{ ...sampleIssue, number: 2, submittedAt: 900 },
				],
			}) as any
		);

		const handler = registeredHandlers.get('feedback:issues:list');
		const result = await handler!({});

		expect(result.issues.map((i: { number: number }) => i.number)).toEqual([2, 1]);
	});

	it('deletes a submitted issue by number and writes the remaining list', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(
			JSON.stringify({ issues: [sampleIssue, { ...sampleIssue, number: 202 }] }) as any
		);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.rename).mockResolvedValue(undefined);

		const handler = registeredHandlers.get('feedback:issues:delete');
		const result = await handler!({}, { number: 101 });

		expect(result).toEqual({});
		const writeCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([p]) => String(p).includes('feedback-submitted-issues.json'));
		const written = JSON.parse(String(writeCall?.[1]));
		expect(written.issues.map((i: { number: number }) => i.number)).toEqual([202]);
	});

	it('refresh-states updates open/closed from a gh GraphQL response', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ issues: [sampleIssue] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.rename).mockResolvedValue(undefined);
		vi.mocked(execFileNoThrow).mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({ data: { repository: { i101: { number: 101, state: 'CLOSED' } } } }),
			stderr: '',
		} as any);

		const handler = registeredHandlers.get('feedback:issues:refresh-states');
		const result = await handler!({});

		expect(result.issues[0].state).toBe('closed');
		const writeCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([p]) => String(p).includes('feedback-submitted-issues.json'));
		const written = JSON.parse(String(writeCall?.[1]));
		expect(written.issues[0].state).toBe('closed');
	});

	it('refresh-states returns the cached list unchanged when gh fails', async () => {
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ issues: [sampleIssue] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(execFileNoThrow).mockResolvedValue({
			exitCode: 1,
			stdout: '',
			stderr: 'gh: not authenticated',
		} as any);

		const handler = registeredHandlers.get('feedback:issues:refresh-states');
		const result = await handler!({});

		expect(result.issues[0].state).toBe('open');
		// No persistence when the refresh could not resolve any state.
		const writeCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([p]) => String(p).includes('feedback-submitted-issues.json'));
		expect(writeCall).toBeUndefined();
	});

	it('records a submitted issue after a successful submit', async () => {
		// The issue-history file starts empty; the submit path appends to it.
		vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ issues: [] }) as any);
		vi.mocked(fs.writeFile).mockResolvedValue(undefined);
		vi.mocked(fs.unlink).mockResolvedValue(undefined);
		vi.mocked(fs.rename).mockResolvedValue(undefined);
		// Args-aware so the test does not depend on the exact pre-create gh call
		// count: the issue-create call returns the URL, everything else succeeds.
		vi.mocked(execFileNoThrow).mockImplementation((_cmd: any, args: any) => {
			const argv: string[] = Array.isArray(args) ? args : [];
			if (argv.includes('issue') && argv.includes('create')) {
				return Promise.resolve({
					exitCode: 0,
					stdout: 'https://github.com/RunMaestro/Maestro/issues/456',
					stderr: '',
				} as any);
			}
			return Promise.resolve({ exitCode: 0, stdout: '{}', stderr: '' } as any);
		});

		const handler = registeredHandlers.get('feedback:submit');
		const result = await handler!(
			{},
			{
				sessionId: 'session-1',
				category: 'bug_report',
				summary: 'Something broke',
				expectedBehavior: 'It should work.',
				details: 'It did not work.',
				reproductionSteps: '1. Do the thing\n2. Watch it break',
			}
		);

		expect(result.success).toBe(true);
		const writeCall = vi
			.mocked(fs.writeFile)
			.mock.calls.find(([p]) => String(p).includes('feedback-submitted-issues.json'));
		expect(writeCall).toBeDefined();
		const written = JSON.parse(String(writeCall?.[1]));
		expect(written.issues).toHaveLength(1);
		expect(written.issues[0].number).toBe(456);
		expect(written.issues[0].state).toBe('open');
		expect(written.issues[0].url).toBe('https://github.com/RunMaestro/Maestro/issues/456');
	});
});

describe('feedback restart draft handlers', () => {
	/** A registered app window whose renderer is `webContents`. */
	const appWindow = (id: string, { destroyed = false } = {}): FeedbackDraftWindow => {
		const webContents = { id: `${id}-contents` };
		return {
			id,
			browserWindow: {
				isDestroyed: () => destroyed,
				get webContents() {
					if (destroyed) throw new Error('Object has been destroyed');
					return webContents;
				},
			} as unknown as FeedbackDraftWindow['browserWindow'],
		};
	};
	const senderOf = (win: FeedbackDraftWindow) => ({ sender: win.browserWindow.webContents });

	beforeEach(() => {
		vi.clearAllMocks();
		registeredHandlers.clear();
		appWindows = [];
		registerFeedbackHandlers({
			getProcessManager: () => mockProcessManager as any,
			getAppWindows: () => appWindows,
		});
	});

	it('registers the save, check and release handlers', () => {
		expect(ipcMain.handle).toHaveBeenCalledWith(
			'feedback:drafts:saveOpenForRestart',
			expect.any(Function)
		);
		expect(ipcMain.handle).toHaveBeenCalledWith(
			'feedback:drafts:checkOpenForRestart',
			expect.any(Function)
		);
		expect(ipcMain.handle).toHaveBeenCalledWith(
			'feedback:drafts:releaseOpenForRestart',
			expect.any(Function)
		);
	});

	it('releases the pause in every app window but the one that started the restart', async () => {
		const primary = appWindow('primary');
		const second = appWindow('second');
		appWindows = [primary, second];
		vi.mocked(releaseFeedbackDraftsForRestart).mockResolvedValue(undefined);

		await registeredHandlers.get('feedback:drafts:releaseOpenForRestart')!(senderOf(primary));

		expect(releaseFeedbackDraftsForRestart).toHaveBeenCalledWith([second]);
	});

	it('asks every app window but the one that started the restart to save', async () => {
		const primary = appWindow('primary');
		const second = appWindow('second');
		const closed = appWindow('closed', { destroyed: true });
		appWindows = [primary, second, closed];
		vi.mocked(saveFeedbackDraftsForRestart).mockResolvedValue({
			ok: true,
			revisions: { second: 4 },
		});

		const result = await registeredHandlers.get('feedback:drafts:saveOpenForRestart')!(
			senderOf(primary)
		);

		expect(result).toEqual({ ok: true, revisions: { second: 4 } });
		// The closed window is passed on, and its webContents never read (they
		// throw once destroyed): the round trip skips it as gone. Compared by
		// identity, since a deep compare would read them.
		const [asked] = vi.mocked(saveFeedbackDraftsForRestart).mock.calls[0];
		expect(asked).toHaveLength(2);
		expect(asked[0]).toBe(second);
		expect(asked[1]).toBe(closed);
	});

	it('checks the same windows against the revisions the renderer sends back', async () => {
		const primary = appWindow('primary');
		const second = appWindow('second');
		appWindows = [primary, second];
		vi.mocked(checkFeedbackDraftsForRestart).mockResolvedValue('changed');

		const result = await registeredHandlers.get('feedback:drafts:checkOpenForRestart')!(
			senderOf(primary),
			{ second: 4, bogus: 'x', nan: Number.NaN },
			'own-draft'
		);

		expect(result).toBe('changed');
		expect(checkFeedbackDraftsForRestart).toHaveBeenCalledWith(
			[second],
			{ second: 4 },
			{
				ownDraftId: 'own-draft',
				storedDraftIds: expect.any(Function),
			}
		);
	});

	it('asks every app window when the caller is not one of them', async () => {
		const primary = appWindow('primary');
		const second = appWindow('second');
		appWindows = [primary, second];
		vi.mocked(checkFeedbackDraftsForRestart).mockResolvedValue('unchanged');

		await registeredHandlers.get('feedback:drafts:checkOpenForRestart')!(undefined, null, 42);

		expect(checkFeedbackDraftsForRestart).toHaveBeenCalledWith(
			[primary, second],
			{},
			{
				ownDraftId: null,
				storedDraftIds: expect.any(Function),
			}
		);
	});

	it('confirms held drafts against the drafts file, after a save still queued lands', async () => {
		appWindows = [];
		let file = JSON.stringify({ drafts: [{ id: 'kept', updatedAt: 1 }] });
		vi.mocked(fs.readFile).mockImplementation(async () => file as any);
		vi.mocked(fs.writeFile).mockImplementation(async (p, data) => {
			if (String(p).includes('feedback-drafts.json')) file = String(data);
		});
		vi.mocked(fs.rename).mockResolvedValue(undefined);
		vi.mocked(checkFeedbackDraftsForRestart).mockResolvedValue('unchanged');

		await registeredHandlers.get('feedback:drafts:checkOpenForRestart')!(undefined, {}, 'kept');
		const { storedDraftIds } = vi.mocked(checkFeedbackDraftsForRestart).mock.calls[0][2];

		// A save queued first is on disk by the time the ids are read.
		const save = registeredHandlers.get('feedback:drafts:save')!({}, { id: 'added', summary: 'x' });
		const ids = await storedDraftIds();
		await save;
		expect([...ids].sort()).toEqual(['added', 'kept']);
	});
});
