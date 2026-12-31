import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRun } from '../../../shared/agent-run/types';

const ipc = await vi.hoisted(async () =>
	(await import('../../helpers/mockElectron')).createIpcMainHarness()
);

const { handlers, native } = vi.hoisted(() => {
	const sender = { id: 100, mainFrame: {}, isDestroyed: () => false, getType: () => 'window' };
	const window = { webContents: sender, isDestroyed: () => false };
	return { handlers: ipc.handlers, native: { sender, window } };
});

const mergeMocks = vi.hoisted(() => ({
	mergeReviewedRun: vi.fn(),
	resolveMergeRepoLockKey: vi.fn(async () => '/repo/.git'),
}));

const storeMocks = vi.hoisted(() => ({
	getAgentRun: vi.fn(),
	updateAgentRun: vi.fn(),
	upsertAgentRun: vi.fn(),
	readAgentRuns: vi.fn(() => []),
}));

const sentryMock = vi.hoisted(() => ({
	captureException: vi.fn(),
}));

vi.mock('electron', async () =>
	(await import('../../helpers/mockElectron')).createMockElectron({
		BrowserWindow: {
			fromWebContents: (sender: unknown) => (sender === native.sender ? native.window : null),
		},
		webContents: { fromId: (id: number) => (id === native.sender.id ? native.sender : undefined) },
		ipcMain: ipc.ipcMain,
	})
);

vi.mock('../../../shared/pianola/pianola-merge-reviewed', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../shared/pianola/pianola-merge-reviewed')>();
	return {
		...actual,
		mergeReviewedRun: mergeMocks.mergeReviewedRun,
		resolveMergeRepoLockKey: mergeMocks.resolveMergeRepoLockKey,
	};
});

vi.mock('../../../cli/services/agent-run-store', () => storeMocks);
vi.mock('../../../main/utils/sentry', () => sentryMock);

import { registerPianolaHandlers } from '../../../main/ipc/handlers/pianola';

describe('pianola:merge-reviewed IPC handler', () => {
	const reviewedSha = 'a'.repeat(40);
	const mergedSha = 'b'.repeat(40);
	const eligibleRun: AgentRun = {
		id: 'pianola:plan-1:task-1',
		createdAt: 1000,
		updatedAt: 1000,
		provider: 'claude-code',
		status: 'completed',
		cwd: '/repo',
		repo: '/repo',
		branch: 'feat/work',
		baseBranch: 'main',
		artifacts: [],
		touchedFiles: ['a.ts'],
		checks: [{ name: 'independent-validation', status: 'passed' }],
		reviews: [],
		metadata: { reviewedCommit: reviewedSha, reviewRequired: true, reviewStatus: 'accepted' },
	};

	beforeEach(() => {
		handlers.clear();
		vi.clearAllMocks();
	});

	it('returns the completed merge result with a recordingWarning when post-merge store save fails', async () => {
		storeMocks.getAgentRun.mockReturnValue(eligibleRun);
		mergeMocks.mergeReviewedRun.mockResolvedValue({
			ok: true,
			status: 'merged',
			mergeCommit: mergedSha,
			reviewedCommit: reviewedSha,
			branch: 'feat/work',
			baseBranch: 'main',
		});
		storeMocks.updateAgentRun.mockImplementation(() => {
			throw new Error('store lock timed out');
		});

		registerPianolaHandlers({
			settingsStore: {
				get: (k: string) =>
					k === 'encoreFeatures'
						? { pianola: true }
						: k === 'pianolaLearningIdentity'
							? { desktopIsOwner: true }
							: {},
			},
			getAppWindows: () => [native.window],
		} as unknown as Parameters<typeof registerPianolaHandlers>[0]);

		const handler = handlers.get('pianola:merge-reviewed')!;
		const result = await handler(
			{ sender: native.sender, senderFrame: native.sender.mainFrame },
			eligibleRun.id
		);

		expect(result).toMatchObject({
			ok: true,
			status: 'merged',
			mergeCommit: mergedSha,
			reviewedCommit: reviewedSha,
			recordingWarning: expect.stringMatching(/could not be persisted.*store lock timed out/i),
		});
		expect(sentryMock.captureException).toHaveBeenCalledOnce();
	});
});
