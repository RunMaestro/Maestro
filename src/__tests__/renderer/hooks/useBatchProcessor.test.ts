/**
 * Tests for useBatchProcessor hook - Pure Functions and Hook Behavior
 *
 * This file tests the pure utility functions exported from useBatchProcessor
 * and the hook behavior with mocked IPC.
 *
 * Note: The hook itself (useBatchProcessor) has complex async state management
 * that requires careful mocking of the window.maestro IPC bridge.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type {
	Session,
	Group,
	HistoryEntry,
	UsageStats,
	BatchRunConfig,
	BatchRunState,
	AgentError,
} from '../../../renderer/types';

// Import the exported functions directly
import { countUnfinishedTasks, uncheckAllTasks } from '../../../renderer/hooks/batch/batchUtils';
import { useBatchProcessor } from '../../../renderer/hooks/batch/useBatchProcessor';
import {
	buildRestartEntries,
	buildResumedConfig,
	resetAutoRunRestartTrackingForTests,
} from '../../../renderer/services/autoRunRestartResume';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { estimateAutoRunEta } from '../../../shared/autorunProgress';
import {
	parseRestartEntries,
	type AutoRunRestartEntry,
} from '../../../shared/autorunRestartResume';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import { createMockGroup as baseCreateMockGroup } from '../../helpers/mockTab';

// Mock notifyToast so we can verify toast notifications
const { mockNotifyToast } = vi.hoisted(() => ({
	mockNotifyToast: vi.fn(),
}));
vi.mock('../../../renderer/stores/notificationStore', () => ({
	notifyToast: (...args: unknown[]) => mockNotifyToast(...args),
}));

// ============================================================================
// Tests for countUnfinishedTasks
// ============================================================================

describe('countUnfinishedTasks', () => {
	it.each<[string, string, number]>([
		['empty string', '', 0],
		['whitespace only', '   \n\t\n   ', 0],
		[
			'no checkboxes',
			'# My Document\n\nThis is some text without any checkboxes.\n- Regular list item\n- Another item',
			0,
		],
		[
			'only regular markdown',
			'# Heading\n## Subheading\nSome **bold** and *italic* text.\n- Item 1\n- Item 2\n1. Numbered item\n2. Another numbered item',
			0,
		],
		['single unchecked task', '- [ ] Task one', 1],
		['multiple unchecked tasks', '# Tasks\n- [ ] Task one\n- [ ] Task two\n- [ ] Task three', 3],
		[
			'unchecked tasks at various positions',
			'- [ ] First task at start\n\nSome content in between\n\n- [ ] Middle task\n\nMore content\n\n- [ ] Last task at end',
			3,
		],
		['ignores lowercase x checked tasks', '- [x] Completed task\n- [ ] Pending task', 1],
		['ignores uppercase X checked tasks', '- [X] Completed task\n- [ ] Pending task', 1],
		[
			'ignores all checked task variants',
			'- [x] Done lowercase\n- [X] Done uppercase\n- [✓] Done checkmark\n- [✔] Done heavy checkmark',
			0,
		],
		[
			'mixed checked and unchecked tasks',
			'# Project Tasks\n- [x] Setup project\n- [ ] Write tests\n- [X] Configure CI\n- [ ] Deploy\n- [ ] Document',
			3,
		],
		[
			'alternating checked/unchecked pattern',
			'- [x] Done 1\n- [ ] Todo 1\n- [x] Done 2\n- [ ] Todo 2\n- [x] Done 3\n- [ ] Todo 3',
			3,
		],
		[
			'indented checkboxes',
			'# Nested Tasks\n- [ ] Parent task\n  - [ ] Child task 1\n    - [ ] Grandchild task\n  - [ ] Child task 2',
			4,
		],
		[
			'deeply nested checkboxes',
			'- [ ] Level 0\n    - [ ] Level 1\n        - [ ] Level 2\n            - [ ] Level 3\n                - [ ] Level 4',
			5,
		],
		['tabs as indentation', '\t- [ ] Tabbed task\n\t\t- [ ] Double tabbed task', 2],
		[
			'mixed tabs and spaces',
			'  - [ ] Space indented\n\t- [ ] Tab indented\n  \t- [ ] Mixed indented',
			3,
		],
		[
			'extra spaces in checkbox (matches \\s*)',
			'- [  ] Task with extra space\n- [ ] Normal task',
			2,
		],
		['no space in checkbox (matches \\s*)', '- [] Task with no space', 1],
		[
			'various markdown content after checkbox',
			'- [ ] Simple task\n- [ ] Task with **bold** text\n- [ ] Task with `code`\n- [ ] Task with [link](url)\n- [ ] Task with emoji 🎉',
			5,
		],
		['checkbox followed by trailing space', '- [ ] ', 1],
		['checkbox with single character content', '- [ ] x', 1],
		['very long task descriptions', `- [ ] ${'a'.repeat(1000)}`, 1],
		[
			'checkboxes at start of lines only',
			'Some text - [ ] not a task\n- [ ] Real task\nText - [ ] also not a task',
			1,
		],
		['does not match embedded checkbox', 'This is some text with - [ ] embedded checkbox', 0],
		['Windows line endings (CRLF)', '- [ ] Task one\r\n- [ ] Task two\r\n- [ ] Task three', 3],
		['Unix line endings (LF)', '- [ ] Task one\n- [ ] Task two\n- [ ] Task three', 3],
		['mixed line endings', '- [ ] Task one\r\n- [ ] Task two\n- [ ] Task three', 3],
		['task at end of file without newline', '- [ ] Only task', 1],
		[
			'special regex characters',
			'- [ ] Task with (parentheses)\n- [ ] Task with [brackets]\n- [ ] Task with {braces}\n- [ ] Task with $dollar and ^caret',
			4,
		],
		['unicode content', '- [ ] タスク (Japanese)\n- [ ] 任务 (Chinese)\n- [ ] задача (Russian)', 3],
	])('counts %s', (_label, content, expected) => {
		expect(countUnfinishedTasks(content)).toBe(expected);
	});
});

// ============================================================================
// Tests for uncheckAllTasks
// ============================================================================

describe('uncheckAllTasks', () => {
	it.each<[string, string, string]>([
		['empty string', '', ''],
		[
			'content without checkboxes',
			'# My Document\nJust some text here.',
			'# My Document\nJust some text here.',
		],
		['unchecked checkboxes unchanged', '- [ ] Unchecked task', '- [ ] Unchecked task'],
		[
			'regular markdown preserved',
			'# Heading\nSome **bold** and *italic* text.\n- Regular item\n1. Numbered item',
			'# Heading\nSome **bold** and *italic* text.\n- Regular item\n1. Numbered item',
		],
		['lowercase x to unchecked', '- [x] Completed task', '- [ ] Completed task'],
		['uppercase X to unchecked', '- [X] Completed task', '- [ ] Completed task'],
		['checkmark to unchecked', '- [✓] Completed task', '- [ ] Completed task'],
		['heavy checkmark to unchecked', '- [✔] Completed task', '- [ ] Completed task'],
		[
			'multiple checked tasks',
			'- [x] Task one\n- [X] Task two\n- [✓] Task three\n- [✔] Task four',
			'- [ ] Task one\n- [ ] Task two\n- [ ] Task three\n- [ ] Task four',
		],
		[
			'preserves unchecked while converting checked',
			'- [x] Completed\n- [ ] Pending\n- [X] Also completed\n- [ ] Also pending',
			'- [ ] Completed\n- [ ] Pending\n- [ ] Also completed\n- [ ] Also pending',
		],
		[
			'alternating checked/unchecked',
			'- [x] Done\n- [ ] Not done\n- [x] Done\n- [ ] Not done',
			'- [ ] Done\n- [ ] Not done\n- [ ] Done\n- [ ] Not done',
		],
		[
			'preserves indentation',
			'- [x] Parent task\n  - [x] Child task\n    - [x] Grandchild task',
			'- [ ] Parent task\n  - [ ] Child task\n    - [ ] Grandchild task',
		],
		[
			'preserves deep indentation',
			'- [x] Level 0\n    - [x] Level 1\n        - [x] Level 2\n            - [x] Level 3',
			'- [ ] Level 0\n    - [ ] Level 1\n        - [ ] Level 2\n            - [ ] Level 3',
		],
		[
			'preserves tabbed indentation',
			'\t- [x] Tabbed task\n\t\t- [X] Double tabbed task',
			'\t- [ ] Tabbed task\n\t\t- [ ] Double tabbed task',
		],
		[
			'preserves mixed indentation styles',
			'  - [x] Space indented\n\t- [x] Tab indented',
			'  - [ ] Space indented\n\t- [ ] Tab indented',
		],
		[
			'preserves surrounding content',
			'# Tasks\n\n## Phase 1\n- [x] Setup project\n\n## Phase 2\n- [x] Write code\n\nSome other text here.',
			'# Tasks\n\n## Phase 1\n- [ ] Setup project\n\n## Phase 2\n- [ ] Write code\n\nSome other text here.',
		],
		[
			'preserves markdown in descriptions',
			'- [x] This is a **very** important task with `code` and [links](url)',
			'- [ ] This is a **very** important task with `code` and [links](url)',
		],
		['preserves emoji in descriptions', '- [x] Task with emoji 🎉', '- [ ] Task with emoji 🎉'],
		[
			'Windows line endings',
			'- [x] Task one\r\n- [x] Task two',
			'- [ ] Task one\r\n- [ ] Task two',
		],
		['Unix line endings', '- [x] Task one\n- [x] Task two', '- [ ] Task one\n- [ ] Task two'],
		[
			'mixed line endings',
			'- [x] Task one\r\n- [x] Task two\n- [x] Task three',
			'- [ ] Task one\r\n- [ ] Task two\n- [ ] Task three',
		],
		['single checked task', '- [x] Only task', '- [ ] Only task'],
		['task at end of file without newline', '- [x] Last task', '- [ ] Last task'],
		[
			'inline patterns at non-line-start unchanged',
			'This text has [x] in the middle but - [x] also in middle',
			'This text has [x] in the middle but - [x] also in middle',
		],
		[
			'unicode task descriptions',
			'- [x] タスク完了 (Japanese)\n- [x] 任务完成 (Chinese)',
			'- [ ] タスク完了 (Japanese)\n- [ ] 任务完成 (Chinese)',
		],
		[
			'already unchecked content unchanged',
			'- [ ] Task 1\n- [ ] Task 2\n- [ ] Task 3',
			'- [ ] Task 1\n- [ ] Task 2\n- [ ] Task 3',
		],
	])('handles %s', (_label, content, expected) => {
		expect(uncheckAllTasks(content)).toBe(expected);
	});

	it('should be idempotent - running twice produces same result', () => {
		const content = '- [x] Task 1\n- [X] Task 2\n- [ ] Task 3';
		const firstPass = uncheckAllTasks(content);
		expect(uncheckAllTasks(firstPass)).toBe(firstPass);
	});
});

// ============================================================================
// Integration: countUnfinishedTasks + uncheckAllTasks
// ============================================================================

describe('countUnfinishedTasks + uncheckAllTasks integration', () => {
	it('should count same number of tasks after unchecking', () => {
		const content = `- [x] Task 1
- [X] Task 2
- [✓] Task 3`;

		// Initially no unchecked tasks
		expect(countUnfinishedTasks(content)).toBe(0);

		// After unchecking, should have 3 unchecked tasks
		const unchecked = uncheckAllTasks(content);
		expect(countUnfinishedTasks(unchecked)).toBe(3);
	});

	it('should preserve count of already unchecked tasks', () => {
		const content = `- [x] Completed
- [ ] Pending 1
- [x] Also completed
- [ ] Pending 2`;

		const originalCount = countUnfinishedTasks(content);
		expect(originalCount).toBe(2);

		const unchecked = uncheckAllTasks(content);
		const newCount = countUnfinishedTasks(unchecked);
		expect(newCount).toBe(4);
	});

	it('should handle complex document', () => {
		const content = `# Project Status

## Phase 1 - Setup
- [x] Initialize repository
- [x] Configure CI/CD
- [ ] Write documentation

## Phase 2 - Development
- [x] Implement feature A
- [ ] Implement feature B
- [ ] Add tests

## Phase 3 - Launch
- [ ] Review code
- [ ] Deploy to staging
- [ ] Deploy to production`;

		// Check initial state
		const initialUnchecked = countUnfinishedTasks(content);
		expect(initialUnchecked).toBe(6);

		// After unchecking all
		const unchecked = uncheckAllTasks(content);
		const finalUnchecked = countUnfinishedTasks(unchecked);
		expect(finalUnchecked).toBe(9);
	});
});

// ============================================================================
// Tests for useBatchProcessor hook
// ============================================================================

describe('useBatchProcessor hook', () => {
	// Mock sessions and groups
	const createMockSession = (overrides?: Partial<Session>): Session =>
		baseCreateMockSession({
			id: 'test-session-id',
			cwd: '/test/path',
			fullPath: '/test/path',
			projectRoot: '/test/path',
			isGitRepo: true,
			...overrides,
		});

	const createMockGroup = (overrides?: Partial<Group>): Group =>
		baseCreateMockGroup({ id: 'test-group-id', ...overrides });

	// Mock callbacks
	let mockOnUpdateSession: ReturnType<typeof vi.fn>;
	let mockOnSpawnAgent: ReturnType<typeof vi.fn>;
	let mockOnAddHistoryEntry: ReturnType<typeof vi.fn>;
	let mockOnComplete: ReturnType<typeof vi.fn>;
	let mockOnPRResult: ReturnType<typeof vi.fn>;

	// Mock window.maestro methods
	let mockReadDoc: ReturnType<typeof vi.fn>;
	let mockWriteDoc: ReturnType<typeof vi.fn>;
	let mockCreateWorkingCopy: ReturnType<typeof vi.fn>;
	let mockStatus: ReturnType<typeof vi.fn>;
	let mockBranch: ReturnType<typeof vi.fn>;
	let mockBroadcastAutoRunState: ReturnType<typeof vi.fn>;
	let mockRegisterSessionOrigin: ReturnType<typeof vi.fn>;
	let mockWorktreeSetup: ReturnType<typeof vi.fn>;
	let mockWorktreeCheckout: ReturnType<typeof vi.fn>;
	let mockGetDefaultBranch: ReturnType<typeof vi.fn>;
	let mockCreatePR: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		useSettingsStore.setState({ notificationHistoryAutoRunTasks: false });
		// Reset mocks
		mockOnUpdateSession = vi.fn();
		mockOnSpawnAgent = vi.fn().mockResolvedValue({
			success: true,
			agentSessionId: 'mock-claude-session',
			usageStats: {
				inputTokens: 100,
				outputTokens: 200,
				totalCostUsd: 0.01,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				contextWindow: 0,
			},
			response: '**Summary:** Test task completed\n\n**Details:** Some details here.',
		});
		mockOnAddHistoryEntry = vi.fn();
		mockOnComplete = vi.fn();
		mockOnPRResult = vi.fn();

		// Configure targeted mocks on global window.maestro
		mockReadDoc = vi.mocked(window.maestro.autorun.readDoc);
		mockWriteDoc = vi.mocked(window.maestro.autorun.writeDoc);
		mockCreateWorkingCopy = vi.mocked(window.maestro.autorun.createWorkingCopy);
		mockStatus = vi.mocked(window.maestro.git.status);
		mockBranch = vi.mocked(window.maestro.git.branch);
		mockBroadcastAutoRunState = vi.mocked(window.maestro.web.broadcastAutoRunState);
		mockRegisterSessionOrigin = vi.mocked(window.maestro.agentSessions.registerSessionOrigin);
		mockWorktreeSetup = vi.mocked(window.maestro.git.worktreeSetup);
		mockWorktreeCheckout = vi.mocked(window.maestro.git.worktreeCheckout);
		mockGetDefaultBranch = vi.mocked(window.maestro.git.getDefaultBranch);
		mockCreatePR = vi.mocked(window.maestro.git.createPR);

		mockReadDoc
			.mockReset()
			.mockResolvedValue({ success: true, content: '# Tasks\n- [ ] Task 1\n- [ ] Task 2' });
		mockWriteDoc.mockReset().mockResolvedValue({ success: true });
		mockCreateWorkingCopy.mockReset().mockResolvedValue({ workingCopyPath: 'runs/tasks-run-1.md' });
		mockStatus.mockReset().mockResolvedValue({ stdout: '' });
		mockBranch.mockReset().mockResolvedValue({ stdout: 'main' });
		mockBroadcastAutoRunState.mockReset();
		mockRegisterSessionOrigin.mockReset().mockResolvedValue(undefined);
		mockWorktreeSetup.mockReset().mockResolvedValue({ success: true });
		mockWorktreeCheckout.mockReset().mockResolvedValue({ success: true });
		mockGetDefaultBranch.mockReset().mockResolvedValue({ success: true, branch: 'main' });
		mockCreatePR
			.mockReset()
			.mockResolvedValue({ success: true, prUrl: 'https://github.com/test/test/pull/1' });
		vi.mocked(window.maestro.autorun.watchFolder).mockReset();
		vi.mocked(window.maestro.autorun.unwatchFolder).mockReset();
		vi.mocked(window.maestro.autorun.readFolder).mockReset();
		vi.mocked(window.maestro.power.addReason).mockReset();
		vi.mocked(window.maestro.power.removeReason).mockReset();
		vi.mocked(window.maestro.power.setEnabled).mockReset();
		vi.mocked(window.maestro.power.isEnabled)
			.mockReset()
			.mockResolvedValue(true as never);
		vi.mocked(window.maestro.power.getStatus)
			.mockReset()
			.mockResolvedValue({
				enabled: true,
				blocking: false,
				reasons: [],
				platform: 'darwin',
			} as never);
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	const DEFAULT_USAGE_STATS: UsageStats = {
		inputTokens: 100,
		outputTokens: 200,
		totalCostUsd: 0.01,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		contextWindow: 0,
	};

	const makeSpawnResult = (overrides: Record<string, unknown> = {}) => ({
		success: true,
		agentSessionId: 'mock-claude-session',
		usageStats: DEFAULT_USAGE_STATS,
		response: '**Summary:** Test task completed\n\n**Details:** Some details here.',
		...overrides,
	});

	type DocStep = string | { success: boolean; content?: string; error?: string };

	const toDocResult = (step: DocStep) =>
		typeof step === 'string' ? { success: true, content: step } : step;

	const mockDocSequence = (steps: DocStep[], fallback?: DocStep) => {
		const queue = [...steps];
		const last = fallback ?? steps[steps.length - 1] ?? '';
		mockReadDoc.mockImplementation(async () =>
			toDocResult(queue.length > 0 ? queue.shift()! : last)
		);
	};

	const mockSingleTaskDoc = (
		uncheckedCalls = 3,
		unchecked = '- [ ] Task',
		checked = '- [x] Task'
	) => {
		let callCount = 0;
		mockReadDoc.mockImplementation(async () => {
			callCount++;
			return { success: true, content: callCount <= uncheckedCalls ? unchecked : checked };
		});
	};

	interface SetupProcessorOptions {
		sessions?: Session[];
		session?: Partial<Session>;
		groups?: Group[];
		skipStoreSync?: boolean;
		hookProps?: Partial<Parameters<typeof useBatchProcessor>[0]>;
	}

	const setupProcessor = (opts: SetupProcessorOptions = {}) => {
		const sessions = opts.sessions ?? [createMockSession(opts.session)];
		const groups = opts.groups ?? [createMockGroup()];
		if (!opts.skipStoreSync) {
			useSessionStore.setState({ sessions, activeSessionId: sessions[0]?.id ?? '' });
		}
		const hook = renderHook(() =>
			useBatchProcessor({
				groups,
				onUpdateSession: mockOnUpdateSession,
				onSpawnAgent: mockOnSpawnAgent,
				onAddHistoryEntry: mockOnAddHistoryEntry,
				onComplete: mockOnComplete,
				onPRResult: mockOnPRResult,
				...opts.hookProps,
			})
		);
		return { ...hook, sessions, groups };
	};

	const defaultBatchConfig = (overrides: Partial<BatchRunConfig> = {}): BatchRunConfig => ({
		documents: [{ filename: 'tasks', resetOnCompletion: false }],
		prompt: 'Test',
		loopEnabled: false,
		...overrides,
	});

	interface RunBatchOptions extends SetupProcessorOptions {
		sessionId?: string;
		config?: Partial<BatchRunConfig>;
		folder?: string;
		docs?: DocStep[];
		singleTask?: boolean | number;
		response?: string;
	}

	const runBatch = async (opts: RunBatchOptions = {}) => {
		if (opts.docs) {
			mockDocSequence(opts.docs);
		} else if (opts.singleTask !== undefined && opts.singleTask !== false) {
			mockSingleTaskDoc(typeof opts.singleTask === 'number' ? opts.singleTask : 3);
		}
		if (opts.response !== undefined) {
			mockOnSpawnAgent.mockResolvedValue(makeSpawnResult({ response: opts.response }));
		}
		const setup = setupProcessor(opts);
		const sessionId = opts.sessionId ?? setup.sessions[0]?.id ?? 'test-session-id';
		await act(async () => {
			await setup.result.current.startBatchRun(
				sessionId,
				defaultBatchConfig(opts.config),
				opts.folder ?? '/test/folder'
			);
		});
		return setup;
	};

	describe('an error between tasks', () => {
		// One case leaves a run going on purpose, and the store outlives the hook.
		afterEach(() => useBatchStore.setState({ batchRunStates: {}, customPrompts: {} }));

		let unwatchStatus: ReturnType<typeof vi.fn>;
		beforeEach(() => {
			unwatchStatus = vi.fn().mockResolvedValue(undefined);
			Object.assign(window.maestro.autorun, { unwatchStatus });
		});

		it.each<[string, () => void]>([
			[
				'reading the next document',
				() => {
					// The first read counts the tasks before the run starts; the second is the run's own.
					mockReadDoc.mockReset();
					mockReadDoc
						.mockResolvedValueOnce({ success: true, content: '- [ ] Task' })
						.mockRejectedValue(new Error('disk went away'));
				},
			],
			[
				'reporting the finished run',
				() => {
					mockSingleTaskDoc();
					mockOnComplete.mockImplementation(() => {
						throw new Error('disk went away');
					});
				},
			],
		])('ends the run when %s throws, so the next one can start', async (_step, arrange) => {
			arrange();
			const { result, sessions } = setupProcessor();
			const agentId = sessions[0].id;

			await act(async () => {
				await expect(
					result.current.startBatchRun(agentId, defaultBatchConfig(), '/test/folder')
				).rejects.toThrow('disk went away');
			});

			expect(result.current.getBatchState(agentId).isRunning).toBe(false);
			expect(mockBroadcastAutoRunState).toHaveBeenLastCalledWith(agentId, null);
			expect(window.maestro.power.removeReason).toHaveBeenCalledWith(`autorun:${agentId}`);
			expect(unwatchStatus).toHaveBeenCalledWith(sessions[0].cwd, agentId);
			expect(mockOnComplete).toHaveBeenCalledTimes(1);
		});

		it('reports the run as failed, with the reason, in History and to its launcher', async () => {
			mockReadDoc.mockReset();
			mockReadDoc
				.mockResolvedValueOnce({ success: true, content: '- [ ] Task' })
				.mockRejectedValue(new Error('disk went away'));
			const { result, sessions } = setupProcessor();

			await act(async () => {
				await result.current
					.startBatchRun(sessions[0].id, defaultBatchConfig(), '/test/folder')
					.catch(() => undefined);
			});

			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({
					failed: true,
					wasStopped: true,
					result: expect.stringContaining('disk went away'),
				})
			);
			expect(mockOnAddHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					success: false,
					fullResponse: expect.stringContaining('disk went away'),
				})
			);
		});

		it('leaves the run already going alone when a second start fails', async () => {
			mockSingleTaskDoc();
			mockOnSpawnAgent.mockReturnValue(new Promise(() => undefined));
			const { result, sessions } = setupProcessor();
			const agentId = sessions[0].id;
			act(() => {
				void result.current.startBatchRun(agentId, defaultBatchConfig(), '/test/folder');
			});
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalled());

			vi.mocked(window.maestro.web.claimAutoRunStart).mockResolvedValueOnce(true);
			mockReadDoc.mockRejectedValue(new Error('disk went away'));
			await act(async () => {
				await result.current
					.startBatchRun(agentId, defaultBatchConfig(), '/test/folder')
					.catch(() => undefined);
			});

			expect(result.current.getBatchState(agentId).isRunning).toBe(true);
			expect(window.maestro.power.removeReason).not.toHaveBeenCalled();
		});
	});

	describe('hook initialization', () => {
		it('should initialize with empty batch states', () => {
			const { result } = setupProcessor();

			expect(result.current.batchRunStates).toEqual({});
			expect(result.current.hasAnyActiveBatch).toBe(false);
			expect(result.current.activeBatchSessionIds).toEqual([]);
			expect(result.current.customPrompts).toEqual({});
		});

		it('should provide getBatchState that returns default state for unknown sessions', () => {
			const sessions = [createMockSession()];

			const { result } = setupProcessor({ sessions });

			const state = result.current.getBatchState('unknown-session');
			expect(state.isRunning).toBe(false);
			expect(state.isStopping).toBe(false);
			expect(state.totalTasks).toBe(0);
			expect(state.completedTasks).toBe(0);
		});
	});

	describe('state synchronization', () => {
		/**
		 * Regression test for bug where progress bar was stuck at "0 of N tasks completed"
		 * even after all tasks finished.
		 *
		 * Root cause: batchRunStatesRef was only updated on React re-render, but the
		 * debounce callback read this ref to compare state changes. When dispatches
		 * happened faster than React re-renders, the ref contained stale state.
		 *
		 * Fix: The dispatch wrapper now synchronously updates batchRunStatesRef
		 * immediately after each dispatch, ensuring debounced callbacks always
		 * see the current state.
		 *
		 * These tests verify the fix at the unit level by checking that getBatchState
		 * returns correct values immediately after state-changing operations.
		 */
		it('should provide correct initial state via getBatchState', () => {
			const { result } = setupProcessor();

			// Initial state should have 0 completed tasks
			const state = result.current.getBatchState('test-session-id');
			expect(state.completedTasksAcrossAllDocs).toBe(0);
			expect(state.totalTasksAcrossAllDocs).toBe(0);
			expect(state.isRunning).toBe(false);
		});

		it('should track hasAnyActiveBatch correctly', () => {
			const { result } = setupProcessor();

			// Initially no active batches
			expect(result.current.hasAnyActiveBatch).toBe(false);
			expect(result.current.activeBatchSessionIds).toEqual([]);
		});

		it('should return default state for sessions that have not started batch processing', () => {
			const sessions = [
				createMockSession({ id: 'session-1' }),
				createMockSession({ id: 'session-2' }),
			];

			const { result } = setupProcessor({ sessions });

			// Both sessions should return default state with 0 progress
			const state1 = result.current.getBatchState('session-1');
			const state2 = result.current.getBatchState('session-2');

			expect(state1.completedTasksAcrossAllDocs).toBe(0);
			expect(state1.totalTasksAcrossAllDocs).toBe(0);
			expect(state2.completedTasksAcrossAllDocs).toBe(0);
			expect(state2.totalTasksAcrossAllDocs).toBe(0);
		});
	});

	describe('setCustomPrompt', () => {
		it('should set custom prompt for a session', () => {
			const { result } = setupProcessor();

			act(() => {
				result.current.setCustomPrompt('test-session-id', 'Custom prompt here');
			});

			expect(result.current.customPrompts['test-session-id']).toBe('Custom prompt here');
		});

		it('should update custom prompt for a session', () => {
			const { result } = setupProcessor();

			act(() => {
				result.current.setCustomPrompt('test-session-id', 'First prompt');
			});

			expect(result.current.customPrompts['test-session-id']).toBe('First prompt');

			act(() => {
				result.current.setCustomPrompt('test-session-id', 'Updated prompt');
			});

			expect(result.current.customPrompts['test-session-id']).toBe('Updated prompt');
		});

		it('should handle multiple session prompts', () => {
			const sessions = [
				createMockSession({ id: 'session-1' }),
				createMockSession({ id: 'session-2' }),
			];

			const { result } = setupProcessor({ sessions });

			act(() => {
				result.current.setCustomPrompt('session-1', 'Prompt for session 1');
				result.current.setCustomPrompt('session-2', 'Prompt for session 2');
			});

			expect(result.current.customPrompts['session-1']).toBe('Prompt for session 1');
			expect(result.current.customPrompts['session-2']).toBe('Prompt for session 2');
		});
	});

	describe('startBatchRun', () => {
		it('should not start when autoRunDisabled is true', async () => {
			useSettingsStore.setState({ autoRunDisabled: true });

			await runBatch({
				config: {
					documents: [{ filename: 'test', resetOnCompletion: false }],
					prompt: 'Test prompt',
				},
			});

			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
			expect(mockNotifyToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));

			// Reset for other tests
			useSettingsStore.setState({ autoRunDisabled: false });
		});

		it('starts a hosted agent run on its host, never here', async () => {
			useSettingsStore.setState({ federationHostedAgents: true });
			const maestro = window.maestro as unknown as Record<string, unknown>;
			const actOnHost = vi.fn().mockResolvedValue({ ok: true, result: { kind: 'auto-run' } });
			maestro.federation = { act: actOnHost };
			try {
				const sessions = [createMockSession({ liftedTo: { peer: 'box', agentId: 'h1', at: 1 } })];

				const { result } = setupProcessor({ sessions });

				await act(async () => {
					await result.current.startBatchRun(
						sessions[0].id,
						{
							documents: [{ filename: 'test', resetOnCompletion: false }],
							prompt: 'Test prompt',
							loopEnabled: false,
						},
						'/test/folder'
					);
				});

				expect(mockOnSpawnAgent).not.toHaveBeenCalled();
				expect(actOnHost).toHaveBeenCalledWith('box', 'h1', {
					kind: 'auto-run',
					launch: { documents: [{ file: '/test/folder/test.md' }], prompt: 'Test prompt' },
				});
				// The host's frames draw the run; nothing runs here.
				expect(result.current.batchRunStates[sessions[0].id]?.isRunning ?? false).toBe(false);
			} finally {
				delete maestro.federation;
				useSettingsStore.setState({ federationHostedAgents: false });
			}
		});

		it('should not start if session is not found', async () => {
			const sessions: Session[] = [];
			const groups: Group[] = [];

			await runBatch({
				sessions,
				groups,
				sessionId: 'non-existent-session',
				config: {
					documents: [{ filename: 'test', resetOnCompletion: false }],
					prompt: 'Test prompt',
				},
			});

			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		});

		it('should not start if no documents provided', async () => {
			await runBatch({ config: { documents: [], prompt: 'Test prompt' } });

			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		});

		it('should not start if no tasks found in documents', async () => {
			// Mock empty document with no tasks
			mockReadDoc.mockResolvedValue({ success: true, content: '# Empty document\nNo tasks here.' });

			await runBatch({
				config: {
					documents: [{ filename: 'empty', resetOnCompletion: false }],
					prompt: 'Test prompt',
				},
			});

			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
			expect(window.maestro.web.releaseAutoRunStartClaim).toHaveBeenCalledWith('test-session-id');
		});

		it('should not start over a halt marker an earlier run left in a document', async () => {
			// Checkboxes were reset for a fresh launch, but the previous run's halt
			// marker is still in the document (#1588).
			mockReadDoc.mockResolvedValue({
				success: true,
				content: '# Review\n- [ ] Review the queue\n\n<!-- maestro:halt: queue already empty -->',
			});

			await runBatch({
				config: {
					documents: [{ filename: 'review', resetOnCompletion: false }],
					prompt: 'Test prompt',
					loopEnabled: true,
					maxLoops: 12,
				},
			});

			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
			expect(mockBroadcastAutoRunState).not.toHaveBeenCalled();
			expect(mockOnAddHistoryEntry).not.toHaveBeenCalled();
			expect(window.maestro.web.releaseAutoRunStartClaim).toHaveBeenCalledWith('test-session-id');
			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					title: 'Auto Run Not Started',
					message: expect.stringContaining(
						'Document "review" contains an unresolved halt marker on line 4: queue already empty'
					),
				})
			);
		});

		it('should not start when another client wins the main-process claim', async () => {
			const sessions = [createMockSession()];
			useSessionStore.setState({ sessions, activeSessionId: sessions[0]?.id ?? '' });
			vi.mocked(window.maestro.web.claimAutoRunStart).mockResolvedValueOnce(false);
			await runBatch({
				skipStoreSync: true,
				config: {
					prompt: 'Test prompt',
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature/test',
					},
				},
			});

			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
			expect(mockWorktreeSetup).not.toHaveBeenCalled();
			expect(mockBroadcastAutoRunState).not.toHaveBeenCalled();
			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ title: 'Auto Run Already Active' })
			);
		});

		it('should start batch run and process tasks', async () => {
			// Mock document with 2 tasks initially, then 1 task, then 0 tasks
			let callCount = 0;
			mockReadDoc.mockImplementation(async () => {
				callCount++;
				if (callCount <= 2) {
					return { success: true, content: '# Tasks\n- [ ] Task 1\n- [ ] Task 2' };
				} else if (callCount <= 4) {
					return { success: true, content: '# Tasks\n- [x] Task 1\n- [ ] Task 2' };
				} else {
					return { success: true, content: '# Tasks\n- [x] Task 1\n- [x] Task 2' };
				}
			});

			await runBatch({ config: { prompt: 'Complete the next task' } });

			// Should have spawned agent
			expect(mockOnSpawnAgent).toHaveBeenCalled();

			// Should have called completion callback
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'test-session-id',
					sessionName: 'Test Session',
					kind: 'spec-driven',
					// A run that never crossed a quit carries nothing.
					carriedElapsedMs: 0,
					failed: false,
				})
			);
		});

		it('reports the time a resumed run carried across a quit on completion', async () => {
			// The pre-quit time already reached the leaderboard through the
			// uncommitted-credit recovery; the completion must name it so the
			// handler ships only the time added after the relaunch.

			let callCount = 0;
			mockReadDoc.mockImplementation(async () => {
				callCount++;
				return callCount <= 2
					? { success: true, content: '# Tasks\n- [ ] Task 1' }
					: { success: true, content: '# Tasks\n- [x] Task 1' };
			});

			await runBatch({
				config: { prompt: 'Complete the next task', carryOver: { elapsedMs: 36_000_000 } },
			});

			const info = mockOnComplete.mock.calls[0][0];
			expect(info.carriedElapsedMs).toBe(36_000_000);
			// The clock itself still continues from the carried time.
			expect(info.elapsedTimeMs).toBeGreaterThanOrEqual(36_000_000);
		});

		describe('the REMAINING estimate of a run resumed after a restart', () => {
			const HOUR = 3_600_000;
			const PRE_CHECKED = 4;
			const TOTAL = 40;
			const docWith = (checked: number) =>
				Array.from({ length: TOTAL }, (_, i) => `- [${i < checked ? 'x' : ' '}] Task ${i}`).join(
					'\n'
				);
			let checked = PRE_CHECKED;

			beforeEach(() => {
				checked = PRE_CHECKED;
				mockReadDoc.mockImplementation(async () => ({ success: true, content: docWith(checked) }));
			});
			afterEach(() => {
				useBatchStore.setState({ batchRunStates: {}, customPrompts: {} });
				resetAutoRunRestartTrackingForTests();
			});

			/**
			 * Run until `quitAt` boxes are checked, save the run as a restart does, and read the
			 * entry back as the next launch does. The launch then ends, and the documents are left as
			 * they were at the quit.
			 */
			const runUntilQuit = async (config: Partial<BatchRunConfig>, quitAt: number) => {
				let entry: AutoRunRestartEntry<BatchRunConfig> | undefined;
				let live: BatchRunState | undefined;
				mockOnSpawnAgent.mockImplementation(async (agentId: string) => {
					if (checked === quitAt) {
						// The last task's progress reaches the store through a debounce.
						await vi.waitFor(() =>
							expect(
								useBatchStore.getState().batchRunStates[agentId].completedTasksAcrossAllDocs
							).toBe(quitAt)
						);
						live = useBatchStore.getState().batchRunStates[agentId];
						const [saved] = buildRestartEntries('update');
						// An hour per task, whatever the mocked tasks really took.
						const written = { ...saved, elapsedMs: (quitAt - PRE_CHECKED) * HOUR };
						[entry] = parseRestartEntries(
							JSON.parse(JSON.stringify([written]))
						) as AutoRunRestartEntry<BatchRunConfig>[];
						checked = TOTAL;
					} else {
						checked++;
					}
					return makeSpawnResult();
				});
				mockBroadcastAutoRunState.mockClear();
				const { unmount } = await runBatch({ config });
				const firstFrame = mockBroadcastAutoRunState.mock.calls[0][1]!;
				unmount();
				checked = quitAt;
				return { entry: entry!, live: live!, firstFrame };
			};

			const etaOf = (state: BatchRunState, activeElapsedMs: number) =>
				estimateAutoRunEta({ ...state, activeElapsedMs });

			it('matches a run that never stopped, also after a second restart', async () => {
				const unbroken = await runUntilQuit({}, 14);

				checked = PRE_CHECKED;
				const first = await runUntilQuit({}, 7);
				const second = await runUntilQuit(buildResumedConfig(first.entry), 10);
				const third = await runUntilQuit(buildResumedConfig(second.entry), 14);

				const expected = {
					available: true,
					msPerTask: HOUR,
					remainingTasks: 26,
					remainingMs: 26 * HOUR,
				};
				expect(etaOf(unbroken.live, 10 * HOUR)).toEqual(expected);
				expect(etaOf(third.live, 10 * HOUR)).toEqual(expected);
				// Other clients draw the same estimate from the broadcast.
				expect(second.firstFrame.initialCompletedTasks).toBe(PRE_CHECKED);
				expect(third.firstFrame.initialCompletedTasks).toBe(PRE_CHECKED);
			});

			it('gives no estimate for an entry saved before the baseline was', async () => {
				const first = await runUntilQuit({}, 9);
				const { initialCompletedTasks: _dropped, ...oldEntry } = first.entry;
				const second = await runUntilQuit(buildResumedConfig(oldEntry), 14);

				expect(etaOf(second.live, 10 * HOUR)).toEqual({ available: false, reason: 'no-baseline' });
				expect(second.firstFrame.initialCompletedTasks).toBeUndefined();
				// The next restart must not invent a baseline either.
				expect(second.entry).not.toHaveProperty('initialCompletedTasks');
			});
		});

		it('should handle agent failure gracefully', async () => {
			// Mock single task - readDoc is called multiple times:
			// 1. Initial count (line 425)
			// 2. Document processing start (line 531)
			// 3. Template variable expansion (line 596)
			// 4. After agent runs to count remaining (line 626)
			// First 3 calls need unchecked tasks, call 4+ returns checked
			let callCount = 0;
			mockReadDoc.mockImplementation(async () => {
				callCount++;
				if (callCount <= 3) {
					return { success: true, content: '# Tasks\n- [ ] Task 1' };
				} else {
					return { success: true, content: '# Tasks\n- [x] Task 1' };
				}
			});

			// Mock agent failure
			mockOnSpawnAgent.mockResolvedValue({ success: false });

			await runBatch({ config: { prompt: 'Complete the task' } });

			// Should have tried to spawn agent
			expect(mockOnSpawnAgent).toHaveBeenCalled();

			// Should have added history entry with failure
			expect(mockOnAddHistoryEntry).toHaveBeenCalled();
		});

		it('prefixes the agent New Session Message onto the task spawn prompt', async () => {
			const sessions = [createMockSession({ newSessionMessage: 'Always check linting first.' })];

			mockSingleTaskDoc(3, '# Tasks\n- [ ] Task 1', '# Tasks\n- [x] Task 1');

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: { prompt: 'Complete the task' },
			});

			const prompt = mockOnSpawnAgent.mock.calls[0][1] as string;
			expect(prompt.startsWith('Always check linting first.\n\n---\n\n')).toBe(true);
		});
	});

	describe('stopBatchRun', () => {
		it('should set isStopping flag', async () => {
			// Create a deferred promise we can control
			let resolveAgent: (value: { success: boolean; agentSessionId?: string }) => void;
			const agentPromise = new Promise<{ success: boolean; agentSessionId?: string }>((resolve) => {
				resolveAgent = resolve;
			});
			mockOnSpawnAgent.mockReturnValue(agentPromise);

			const { result } = setupProcessor();

			// Start batch (don't await - we want it to be running)
			let batchFinished = false;
			act(() => {
				result.current
					.startBatchRun(
						'test-session-id',
						{
							documents: [{ filename: 'tasks', resetOnCompletion: false }],
							prompt: 'Test',
							loopEnabled: false,
						},
						'/test/folder'
					)
					.then(() => {
						batchFinished = true;
					});
			});

			// Wait for batch to actually be running (agent called)
			await waitFor(() => {
				expect(mockOnSpawnAgent).toHaveBeenCalled();
			});

			// Stop the batch while agent is "running"
			act(() => {
				result.current.stopBatchRun('test-session-id');
			});

			// Check state - isStopping should be true
			expect(result.current.getBatchState('test-session-id').isStopping).toBe(true);

			// Clean up: resolve the agent promise to let the batch finish
			await act(async () => {
				resolveAgent!({ success: true, agentSessionId: 'test-session' });
			});

			// Wait for batch to finish
			await waitFor(() => {
				expect(batchFinished).toBe(true);
			});
		});
	});

	describe('killBatchRun', () => {
		it('should flush stats and history with non-zero elapsed time when force-killed', async () => {
			// Hold the agent response so the batch stays "running" until we kill it
			let resolveAgent: (value: { success: boolean; agentSessionId?: string }) => void;
			const agentPromise = new Promise<{ success: boolean; agentSessionId?: string }>((resolve) => {
				resolveAgent = resolve;
			});
			mockOnSpawnAgent.mockReturnValue(agentPromise);

			const { result } = setupProcessor();

			// Start batch (don't await)
			act(() => {
				void result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			// Wait for startAutoRun to fire (flush state ref is populated right after)
			await waitFor(() => {
				expect(window.maestro.stats.startAutoRun).toHaveBeenCalled();
			});
			// Wait for the agent to be spawned (batch is mid-task)
			await waitFor(() => {
				expect(mockOnSpawnAgent).toHaveBeenCalled();
			});

			// Give the tracker a visible chunk of elapsed time before killing
			await new Promise((r) => setTimeout(r, 25));

			// Force-kill the batch
			await act(async () => {
				await result.current.killBatchRun('test-session-id');
			});

			// endAutoRun must have been called with a non-zero duration so the recorded Auto Run
			// time isn't lost. Previously this was called after timeTracking.stopTracking() had
			// already zeroed the tracker, producing a 0ms duration.
			expect(window.maestro.stats.endAutoRun).toHaveBeenCalledTimes(1);
			const endCall = (window.maestro.stats.endAutoRun as ReturnType<typeof vi.fn>).mock.calls[0];
			expect(endCall[0]).toBe('auto-run-id'); // statsAutoRunId from setup mock
			expect(endCall[1]).toBeGreaterThan(0); // elapsed duration in ms
			expect(endCall[2]).toBe(0); // completedTasks - nothing finished before kill

			// A history entry tagged as AUTO must be written with the elapsed time
			const historyEntry = mockOnAddHistoryEntry.mock.calls.find(
				(call) => call[0]?.type === 'AUTO'
			)?.[0];
			expect(historyEntry).toBeDefined();
			expect(historyEntry.elapsedTimeMs).toBeGreaterThan(0);
			expect(historyEntry.success).toBe(false);

			// Let the held agent promise resolve so the hung batch loop can unwind
			resolveAgent!({ success: true, agentSessionId: 'test-session' });
		});

		it('should stop the processing loop after kill instead of dispatching another task', async () => {
			// Regression: killBatchRun used to set stopRequestedRefs[sessionId] = true and
			// then synchronously delete it before the async loop's next iteration could
			// observe it. The loop's in-flight processTask would resolve (or reject from
			// the killed agent), the catch/continue would fall through to the next inner
			// while iteration, see the stop flag as undefined (falsy), and dispatch a
			// fresh spawnAgent for the next task - keeping notifications and the agent
			// process alive after the user clicked Kill.

			// Doc with two unchecked tasks so the inner while loop has more work queued
			// after the first task completes.
			mockReadDoc.mockResolvedValue({
				success: true,
				content: '# Tasks\n- [ ] Task 1\n- [ ] Task 2',
			});

			// Hold the first agent spawn so the batch is mid-task when we kill.
			let resolveAgent: (value: { success: boolean; agentSessionId?: string }) => void;
			const agentPromise = new Promise<{ success: boolean; agentSessionId?: string }>((resolve) => {
				resolveAgent = resolve;
			});
			mockOnSpawnAgent.mockReturnValue(agentPromise);

			const { result } = setupProcessor();

			act(() => {
				void result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			// Wait until the loop has spawned the first task.
			await waitFor(() => {
				expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
			});

			// User clicks Kill.
			await act(async () => {
				await result.current.killBatchRun('test-session-id');
			});

			// Simulate the killed agent's processTask completing (the held promise
			// resolves once the process exits or the IPC kill succeeds). The loop
			// must NOT dispatch another spawn for the second unchecked task.
			await act(async () => {
				resolveAgent!({ success: true, agentSessionId: 'test-session' });
				// Yield twice so any queued microtasks/state updates inside the loop
				// have a chance to run before we assert.
				await Promise.resolve();
				await Promise.resolve();
			});

			// Give the loop additional ticks to (incorrectly) re-enter the inner while.
			await new Promise((r) => setTimeout(r, 50));

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
		});

		it('ends a stopping document run whose turn never settles on a second stop', async () => {
			// The same sequence a goal run hung on: stop (waits for the turn), the turn never
			// settles, then stop again. The second stop is the CLI's way to Force Kill.
			mockReadDoc.mockResolvedValue({ success: true, content: '# Tasks\n- [ ] Task 1' });
			mockOnSpawnAgent.mockReturnValue(new Promise(() => {}));
			const { result } = setupProcessor();
			let finished = false;
			act(() => {
				void result.current
					.startBatchRun(
						'test-session-id',
						{
							documents: [{ filename: 'tasks', resetOnCompletion: false }],
							prompt: 'Test',
							loopEnabled: false,
						},
						'/test/folder'
					)
					.then(() => {
						finished = true;
					});
			});
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));

			act(() => result.current.stopBatchRun('test-session-id'));
			await waitFor(() =>
				expect(result.current.getBatchState('test-session-id').isStopping).toBe(true)
			);
			expect(finished).toBe(false);

			await act(async () => {
				result.current.stopBatchRun('test-session-id');
			});

			await waitFor(() => expect(finished).toBe(true));
			expect(result.current.getBatchState('test-session-id').isRunning).toBe(false);
			expect(mockOnSpawnAgent.mock.calls[0][3].abortSignal.aborted).toBe(true);
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
		});

		it('should fire onComplete with non-zero elapsed time on kill so the leaderboard receives it', async () => {
			// Regression: killBatchRun used to call timeTracking.stopTracking() before the
			// loop's natural cleanup ran. The natural cleanup then read getElapsedTime() as 0
			// and invoked onComplete with elapsedTimeMs:0. The handler in useBatchHandlers
			// gates leaderboard submission on `elapsedTimeMs > 0`, so kill events were silently
			// dropped from the leaderboard tally. The fix moves the onComplete call into
			// killBatchRun itself (where the elapsed time is still readable).

			let resolveAgent: (value: { success: boolean; agentSessionId?: string }) => void;
			const agentPromise = new Promise<{ success: boolean; agentSessionId?: string }>((resolve) => {
				resolveAgent = resolve;
			});
			mockOnSpawnAgent.mockReturnValue(agentPromise);

			const { result } = setupProcessor();

			act(() => {
				void result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			await waitFor(() => {
				expect(window.maestro.stats.startAutoRun).toHaveBeenCalled();
			});
			expect(window.maestro.stats.startAutoRun).toHaveBeenCalledWith(
				expect.objectContaining({ kind: 'spec-driven' })
			);
			await waitFor(() => {
				expect(mockOnSpawnAgent).toHaveBeenCalled();
			});

			// Let the tracker accumulate a measurable chunk of elapsed time
			await new Promise((r) => setTimeout(r, 25));

			await act(async () => {
				await result.current.killBatchRun('test-session-id');
			});

			expect(mockOnComplete).toHaveBeenCalled();
			const completeArg = mockOnComplete.mock.calls[0][0];
			expect(completeArg.wasStopped).toBe(true);
			expect(completeArg.elapsedTimeMs).toBeGreaterThan(0);
			expect(completeArg.sessionId).toBe('test-session-id');
			// The kill path reads the kind from the runner's flush-state registration.
			expect(completeArg.kind).toBe('spec-driven');
			expect(completeArg.carriedElapsedMs).toBe(0);

			// Let the held processTask resolve so the loop's natural cleanup can run.
			resolveAgent!({ success: true, agentSessionId: 'test-session' });
			await new Promise((r) => setTimeout(r, 25));

			// Crucially, the natural cleanup must NOT fire a second onComplete with 0ms
			// (which would otherwise be silently dropped by the leaderboard gate but is still
			// a state-leak symptom that we want to lock down).
			expect(mockOnComplete).toHaveBeenCalledTimes(1);
		});
	});

	describe('worktree handling', () => {
		it('should set up worktree when enabled', async () => {
			const sessions = [createMockSession()];

			// Single task - need unchecked for first 3 calls (initial count, doc start, template expansion)
			mockSingleTaskDoc();

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: {
					documents: [{ filename: 'task', resetOnCompletion: false }],
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature/test',
					},
				},
			});

			expect(mockWorktreeSetup).toHaveBeenCalledWith(
				'/test/path',
				'/test/worktree',
				'feature/test',
				undefined, // sshRemoteId (undefined for local sessions)
				undefined // baseBranch not specified in this test
			);
		});

		it('should handle worktree setup failure', async () => {
			// Mock worktree setup failure
			mockWorktreeSetup.mockResolvedValue({ success: false, error: 'Worktree setup failed' });

			await runBatch({
				config: {
					documents: [{ filename: 'task', resetOnCompletion: false }],
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature/test',
					},
				},
			});

			// Should not have spawned agent due to worktree failure
			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
			expect(window.maestro.web.claimAutoRunStart).toHaveBeenCalledWith(
				'test-session-id',
				expect.objectContaining({
					instanceId: expect.any(String),
					folderPath: '/test/folder',
					config: expect.objectContaining({ prompt: expect.any(String) }),
				})
			);
			expect(window.maestro.web.releaseAutoRunStartClaim).toHaveBeenCalledWith('test-session-id');
		});

		it('should checkout different branch when worktree exists with branch mismatch', async () => {
			const sessions = [createMockSession()];

			// Mock worktree exists with different branch
			mockWorktreeSetup.mockResolvedValue({ success: true, branchMismatch: true });

			// Single task - need unchecked for first 3 calls
			mockSingleTaskDoc();

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: {
					documents: [{ filename: 'task', resetOnCompletion: false }],
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature/test',
					},
				},
			});

			expect(mockWorktreeCheckout).toHaveBeenCalledWith(
				'/test/worktree',
				'feature/test',
				true,
				undefined // sshRemoteId (undefined for local sessions)
			);
		});
	});

	describe('PR creation', () => {
		it('should create PR when worktree is used and PR creation enabled', async () => {
			// Single task - need unchecked for first 3 calls
			mockSingleTaskDoc();

			await runBatch({
				config: {
					documents: [{ filename: 'task', resetOnCompletion: false }],
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature/test',
						createPROnCompletion: true,
					},
				},
			});

			expect(mockCreatePR).toHaveBeenCalled();
			expect(mockOnPRResult).toHaveBeenCalledWith(
				expect.objectContaining({
					success: true,
					prUrl: 'https://github.com/test/test/pull/1',
				})
			);
		});

		it('should handle PR creation failure', async () => {
			// Mock PR creation failure
			mockCreatePR.mockResolvedValue({ success: false, error: 'PR creation failed' });

			// Single task - need unchecked for first 3 calls
			mockSingleTaskDoc();

			await runBatch({
				config: {
					documents: [{ filename: 'task', resetOnCompletion: false }],
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature/test',
						createPROnCompletion: true,
					},
				},
			});

			expect(mockOnPRResult).toHaveBeenCalledWith(
				expect.objectContaining({
					success: false,
					error: 'PR creation failed',
				})
			);
		});

		it('should use custom target branch for PR', async () => {
			const sessions = [createMockSession()];
			const groups = [createMockGroup()];

			// Single task - need unchecked for first 3 calls
			mockSingleTaskDoc();

			const { result } = await runBatch({
				sessions,
				groups,
				sessionId: 'test-session-id',
				config: {
					documents: [{ filename: 'task', resetOnCompletion: false }],
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature/test',
						createPROnCompletion: true,
						prTargetBranch: 'develop',
					},
				},
			});

			expect(mockCreatePR).toHaveBeenCalledWith(
				'/test/worktree',
				'develop',
				expect.any(String),
				expect.any(String),
				undefined,
				undefined
			);
		});
	});

	describe('loop mode', () => {
		it.each([false, true])(
			'should stop at max loops with per-task notification history enabled=%s',
			async (enabled) => {
				useSettingsStore.setState({ notificationHistoryAutoRunTasks: enabled });
				const sessions = [createMockSession()];
				const groups = [createMockGroup()];

				// Mock document that properly simulates task completion cycle
				// The batch processor calls readDoc at multiple points - we need to simulate
				// tasks being completed after the agent runs
				let callCount = 0;
				mockReadDoc.mockImplementation(async () => {
					callCount++;
					// Calls 1-3: initial count, doc start, template - show unchecked
					// Call 4: after agent runs - show checked (task completed)
					// The reset-on-completion will uncheck, but since we hit maxLoops=1, we exit
					if (callCount <= 3) {
						return { success: true, content: '- [ ] Task 1' };
					} else {
						return { success: true, content: '- [x] Task 1' };
					}
				});

				// Track agent calls
				let spawnCount = 0;
				mockOnSpawnAgent.mockImplementation(async () => {
					spawnCount++;
					return { success: true, agentSessionId: `session-${spawnCount}` };
				});

				const { result } = setupProcessor({ sessions, groups });

				await act(async () => {
					await result.current.startBatchRun(
						'test-session-id',
						{
							documents: [{ filename: 'tasks', resetOnCompletion: true }],
							prompt: 'Test',
							loopEnabled: true,
							maxLoops: 1,
						},
						'/test/folder'
					);
				});

				// Should complete after max loops reached
				expect(mockOnComplete).toHaveBeenCalled();
				// Should have spawned at least one agent
				expect(spawnCount).toBeGreaterThanOrEqual(1);
				const taskNotifications = mockNotifyToast.mock.calls.filter(
					([entry]) => entry.title === 'Auto Run task complete'
				);
				expect(taskNotifications).toHaveLength(enabled ? spawnCount : 0);
				for (const [entry] of taskNotifications) expect(entry.historyOnly).toBe(true);
			}
		);
	});

	describe('reset on completion', () => {
		it('should create working copy when resetOnCompletion is enabled', async () => {
			// Note: Reset-on-completion now uses working copies in /runs/ directory
			// instead of modifying the original document. This preserves the original
			// and allows the agent to work on a copy.
			const sessions = [createMockSession()];
			const groups = [createMockGroup()];

			// First 3 reads return unchecked task (initial count, doc start, template expansion)
			// After that, return checked task (agent completed it)
			mockSingleTaskDoc(3, '- [ ] Task 1', '- [x] Task 1');

			await runBatch({
				sessions,
				groups,
				sessionId: 'test-session-id',
				config: { documents: [{ filename: 'tasks', resetOnCompletion: true }] },
			});

			// Should have created a working copy for the reset-on-completion document
			expect(mockCreateWorkingCopy).toHaveBeenCalledWith('/test/folder', 'tasks', 1, undefined);
		});
	});

	describe('resume after an update restart (resumeFrom)', () => {
		const renderProcessor = () => {
			useSessionStore.setState({
				sessions: [createMockSession()],
				activeSessionId: 'test-session-id',
			});
			return renderHook(() =>
				useBatchProcessor({
					groups: [createMockGroup()],
					onUpdateSession: mockOnUpdateSession,
					onSpawnAgent: mockOnSpawnAgent,
					onAddHistoryEntry: mockOnAddHistoryEntry,
					onComplete: mockOnComplete,
				})
			);
		};

		it('starts the first pass at the saved document and skips the ones before it', async () => {
			// `setup` is a reset document whose original always has an unchecked
			// task, so starting from the top would run it again.
			let tasksDone = false;
			mockOnSpawnAgent.mockImplementation(async () => {
				tasksDone = true;
				return { success: true, agentSessionId: 'resumed', response: 'done' };
			});
			mockReadDoc.mockImplementation(async (_folder: string, filename: string) => {
				if (filename === 'setup.md') return { success: true, content: '- [ ] Setup' };
				if (filename === 'tasks.md') {
					return { success: true, content: tasksDone ? '- [x] Task' : '- [ ] Task' };
				}
				return { success: true, content: '' };
			});

			const { result } = renderProcessor();
			await act(async () => {
				await result.current.startBatchRun(
					'test-session-id',
					{
						documents: [
							{ filename: 'setup', resetOnCompletion: true },
							{ filename: 'tasks', resetOnCompletion: false },
						],
						prompt: 'Process',
						loopEnabled: false,
						resumeFrom: { documentIndex: 1, loopIteration: 0 },
					},
					'/test/folder'
				);
			});

			expect(mockCreateWorkingCopy).not.toHaveBeenCalled();
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
		});

		it('keeps working in the saved working copy instead of copying the original again', async () => {
			let copyDone = false;
			mockOnSpawnAgent.mockImplementation(async () => {
				copyDone = true;
				return { success: true, agentSessionId: 'resumed', response: 'done' };
			});
			mockReadDoc.mockImplementation(async (_folder: string, filename: string) => {
				if (filename === 'tasks.md') return { success: true, content: '- [ ] A\n- [ ] B' };
				if (filename === 'Runs/tasks-loop-1.md') {
					return {
						success: true,
						content: copyDone ? '- [x] A\n- [x] B' : '- [x] A\n- [ ] B',
					};
				}
				return { success: true, content: '' };
			});

			const { result } = renderProcessor();
			await act(async () => {
				await result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: true }],
						prompt: 'Process',
						loopEnabled: false,
						resumeFrom: {
							documentIndex: 0,
							loopIteration: 0,
							workingCopyPath: 'Runs/tasks-loop-1',
						},
					},
					'/test/folder'
				);
			});

			expect(mockCreateWorkingCopy).not.toHaveBeenCalled();
			expect(mockReadDoc).toHaveBeenCalledWith('/test/folder', 'Runs/tasks-loop-1.md', undefined);
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
		});

		it('falls back to a fresh working copy when the saved one is gone', async () => {
			mockReadDoc.mockImplementation(async (_folder: string, filename: string) => {
				if (filename === 'tasks.md') return { success: true, content: '- [ ] A' };
				if (filename === 'Runs/missing.md') return { success: false };
				return { success: true, content: '- [x] A' };
			});

			const { result } = renderProcessor();
			await act(async () => {
				await result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: true }],
						prompt: 'Process',
						loopEnabled: false,
						resumeFrom: { documentIndex: 0, loopIteration: 2, workingCopyPath: 'Runs/missing' },
					},
					'/test/folder'
				);
			});

			// Loop number is 1-based: the saved pass index 2 is loop 3.
			expect(mockCreateWorkingCopy).toHaveBeenCalledWith('/test/folder', 'tasks', 3, undefined);
		});
	});

	describe('audio feedback', () => {
		it('should speak synopsis when audio feedback is enabled', async () => {
			const mockSpeak = vi.fn().mockResolvedValue(undefined);
			window.maestro.notification = {
				...window.maestro.notification,
				speak: mockSpeak,
			};

			// Single task - need unchecked for first 3 calls
			mockSingleTaskDoc();

			await runBatch({
				hookProps: { audioFeedbackEnabled: true, audioFeedbackCommand: 'say' },
				config: { documents: [{ filename: 'task', resetOnCompletion: false }] },
			});

			expect(mockSpeak).toHaveBeenCalled();
		});
	});

	describe('state broadcasting', () => {
		it('should broadcast state to web interface', async () => {
			// Single task - need unchecked for first 3 calls
			mockSingleTaskDoc();

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			// Should have broadcast state updates
			expect(mockBroadcastAutoRunState).toHaveBeenCalled();
		});
	});

	describe('history entries', () => {
		it('should add history entry for each completed task', async () => {
			// Single task - need unchecked for first 3 calls
			mockSingleTaskDoc();

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			expect(mockOnAddHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'AUTO',
					sessionId: 'test-session-id',
				})
			);
		});

		it("records the document's heading and each finished task's summary on the programme", async () => {
			mockOnSpawnAgent.mockResolvedValue(
				makeSpawnResult({
					response: '**Summary:** Created the schema\n\n**Details:** Two tables.',
				})
			);
			mockSingleTaskDoc(2, '# Ship the Schema\n- [ ] Task', '# Ship the Schema\n- [x] Task');

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			const finalEntry = mockOnAddHistoryEntry.mock.calls
				.map((call) => call[0])
				.find((entry) => entry?.autoRunProgramme);
			expect(finalEntry?.autoRunProgramme.acts).toEqual([
				expect.objectContaining({
					name: 'task',
					heading: 'Ship the Schema',
					highlights: ['Created the schema'],
				}),
			]);
		});
	});

	describe('hasAnyActiveBatch and activeBatchSessionIds', () => {
		it('should update when batch starts and ends', async () => {
			// Single task - need unchecked for first 3 calls
			mockSingleTaskDoc();

			const { result } = setupProcessor();

			// Initially no active batches
			expect(result.current.hasAnyActiveBatch).toBe(false);
			expect(result.current.activeBatchSessionIds).toEqual([]);

			await act(async () => {
				await result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'task', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			// After batch completes, no active batches
			expect(result.current.hasAnyActiveBatch).toBe(false);
		});
	});

	describe('synopsis parsing', () => {
		it('should parse synopsis with proper Summary and Details format', async () => {
			// Mock agent response with synopsis format (synopsis is now extracted from agent response)
			mockOnSpawnAgent.mockResolvedValue(
				makeSpawnResult({
					response:
						'**Summary:** Created new component\n\n**Details:** Added a React component with hooks and tests.',
				})
			);

			// Single task that completes
			mockSingleTaskDoc(2);

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			// Should have added history entry with parsed synopsis
			expect(mockOnAddHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'AUTO',
					summary: 'Created new component',
				})
			);
		});

		it('should handle synopsis with ANSI codes and box characters', async () => {
			// Mock agent response with ANSI codes and box drawing chars (synopsis is now extracted from agent response)
			mockOnSpawnAgent.mockResolvedValue(
				makeSpawnResult({
					response: '\x1b[32m**Summary:**\x1b[0m ─── Task done │\n\n**Details:** Info here.',
				})
			);

			mockSingleTaskDoc(2);

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			// Should have cleaned up the synopsis
			expect(mockOnAddHistoryEntry).toHaveBeenCalled();
		});

		it('should handle synopsis without Details section', async () => {
			// Mock agent response with only Summary (synopsis is now extracted from agent response)
			mockOnSpawnAgent.mockResolvedValue(
				makeSpawnResult({ response: '**Summary:** No changes made.' })
			);

			mockSingleTaskDoc(2);

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			expect(mockOnAddHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					summary: 'No changes made.',
				})
			);
		});

		it('should handle synopsis without proper format (fallback to first line)', async () => {
			// Mock agent response without proper markdown format (synopsis is now extracted from agent response)
			mockOnSpawnAgent.mockResolvedValue(
				makeSpawnResult({ response: 'Just a plain text response\nWith multiple lines.' })
			);

			mockSingleTaskDoc(2);

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			// Should use first sentence as summary (full paragraph if no sentence break found within 150 chars)
			expect(mockOnAddHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					summary: 'Just a plain text response\nWith multiple lines.',
				})
			);
		});

		it('should handle empty synopsis response', async () => {
			// Mock agent response with empty text (synopsis is now extracted from agent response)
			mockOnSpawnAgent.mockResolvedValue(makeSpawnResult({ response: '' }));

			mockSingleTaskDoc(2);

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			// Should use default summary (includes document name prefix)
			expect(mockOnAddHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					summary: expect.stringContaining('Task completed'),
				})
			);
		});

		it('should handle synopsis failure gracefully', async () => {
			// Mock agent failure (synopsis is now extracted from agent response)
			mockOnSpawnAgent.mockResolvedValue({
				success: false,
				agentSessionId: 'mock-claude-session',
				usageStats: {
					inputTokens: 100,
					outputTokens: 200,
					totalCostUsd: 0.01,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					contextWindow: 0,
				},
				response: '',
			});

			mockSingleTaskDoc(2);

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			// Should use default summary
			expect(mockOnAddHistoryEntry).toHaveBeenCalled();
		});

		it('should handle synopsis generation error', async () => {
			// Mock agent throwing error (synopsis is now extracted from agent response)
			mockOnSpawnAgent.mockRejectedValue(new Error('Agent execution failed'));

			mockSingleTaskDoc(2);

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			// Should still complete and add history entry
			expect(mockOnAddHistoryEntry).toHaveBeenCalled();
			expect(mockOnComplete).toHaveBeenCalled();
		});
	});

	describe('document reading and template substitution', () => {
		it('should substitute template variables in document content', async () => {
			const sessions = [createMockSession({ name: 'MySession' })];
			const groups = [createMockGroup({ name: 'MyGroup' })];

			// Document with template variables - uses callCount to progress task completion
			mockSingleTaskDoc(2, '- [ ] Task for ${session_name}', '- [x] Task for MySession');

			await runBatch({
				sessions,
				groups,
				sessionId: 'test-session-id',
				config: {
					documents: [{ filename: 'task', resetOnCompletion: false }],
					prompt: 'Process: ${session_name}',
				},
			});

			expect(mockOnSpawnAgent).toHaveBeenCalled();
		});

		it('should handle document read failure gracefully (no expansion if read fails)', async () => {
			// First read for counting, then task progresses to completion
			let callCount = 0;
			mockReadDoc.mockImplementation(async () => {
				callCount++;
				// First read for initial count - has task
				if (callCount === 1) return { success: true, content: '- [ ] Task' };
				// Second read for document update - returns original (still has task)
				if (callCount === 2) return { success: true, content: '- [ ] Task' };
				// Reads for template expansion could fail but we still spawn
				// After spawn, task is marked complete
				return { success: true, content: '- [x] Task' };
			});

			await runBatch({ config: { documents: [{ filename: 'task', resetOnCompletion: false }] } });

			// Should have attempted to spawn agent and completed
			expect(mockOnSpawnAgent).toHaveBeenCalled();
			expect(mockOnComplete).toHaveBeenCalled();
		});
	});

	describe('git branch detection', () => {
		it('should get git branch for git repos', async () => {
			const sessions = [createMockSession({ isGitRepo: true })];

			mockBranch.mockResolvedValue({ stdout: 'feature/test' });

			mockSingleTaskDoc(2);

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: {
					documents: [{ filename: 'task', resetOnCompletion: false }],
					prompt: 'Test ${git_branch}',
				},
			});

			expect(mockStatus).toHaveBeenCalled();
			expect(mockBranch).toHaveBeenCalled();
		});

		it('should handle git status failure gracefully', async () => {
			const sessions = [createMockSession({ isGitRepo: true })];

			mockStatus.mockRejectedValue(new Error('Git error'));

			mockSingleTaskDoc(2);

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: { documents: [{ filename: 'task', resetOnCompletion: false }] },
			});

			// Should still proceed
			expect(mockOnSpawnAgent).toHaveBeenCalled();
		});

		it('should not fetch git status for non-git repos', async () => {
			const sessions = [createMockSession({ isGitRepo: false })];

			mockSingleTaskDoc(2);

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: { documents: [{ filename: 'task', resetOnCompletion: false }] },
			});

			expect(mockStatus).not.toHaveBeenCalled();
			expect(mockBranch).not.toHaveBeenCalled();
		});
	});

	describe('group name detection', () => {
		it('should find group name for session with groupId', async () => {
			const sessions = [createMockSession({ groupId: 'group-1' })];
			const groups = [createMockGroup({ id: 'group-1', name: 'My Group' })];

			mockSingleTaskDoc(2);

			await runBatch({
				sessions,
				groups,
				sessionId: 'test-session-id',
				config: {
					documents: [{ filename: 'task', resetOnCompletion: false }],
					prompt: 'Group: ${group_name}',
				},
			});

			expect(mockOnSpawnAgent).toHaveBeenCalled();
		});
	});

	describe('multiple documents', () => {
		it('should process multiple documents in order', async () => {
			// Track which document is being read
			const readOrder: string[] = [];
			let doc1Calls = 0;
			let doc2Calls = 0;

			// Mock readDoc with call-count thresholds that account for the per-task
			// "baseline read of other docs" plus the recount-all-documents pass after
			// each task. Per-doc read sequence (loopEnabled=false, single iteration):
			//   doc1: initial count, doc-loop entry, processTask pre-spawn, processTask
			//         post-spawn, recount-all (after doc1), baseline (during doc2),
			//         recount-all (after doc2)
			//   doc2: initial count, baseline (during doc1), recount-all (after doc1),
			//         doc-loop entry, processTask pre-spawn, processTask post-spawn,
			//         recount-all (after doc2)
			// The "agent completed" transition (unchecked → checked) is simulated by
			// flipping content on the first read after the doc's processTask is
			// entered: doc1 flips on call 3+, doc2 flips on call 5+.
			mockReadDoc.mockImplementation(async (_folder: string, filename: string) => {
				readOrder.push(filename);

				if (filename === 'doc1.md') {
					doc1Calls++;
					if (doc1Calls <= 2) return { success: true, content: '- [ ] Doc1 Task' };
					return { success: true, content: '- [x] Doc1 Task' };
				}
				if (filename === 'doc2.md') {
					doc2Calls++;
					if (doc2Calls <= 4) return { success: true, content: '- [ ] Doc2 Task' };
					return { success: true, content: '- [x] Doc2 Task' };
				}
				return { success: true, content: '' };
			});

			await runBatch({
				config: {
					documents: [
						{ filename: 'doc1', resetOnCompletion: false },
						{ filename: 'doc2', resetOnCompletion: false },
					],
					prompt: 'Process document',
				},
			});

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
			expect(mockOnComplete).toHaveBeenCalled();
		});

		it('should skip documents with no tasks', async () => {
			mockReadDoc.mockImplementation(async (_folder: string, filename: string) => {
				if (filename === 'empty.md') {
					return { success: true, content: '# No tasks here' };
				}
				if (filename === 'tasks.md') {
					return { success: true, content: '- [x] Already done' };
				}
				return { success: true, content: '' };
			});

			await runBatch({
				config: {
					documents: [
						{ filename: 'empty', resetOnCompletion: false },
						{ filename: 'tasks', resetOnCompletion: false },
					],
					prompt: 'Process',
				},
			});

			// Should not spawn agent for empty documents
			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		});
	});

	describe('task error handling', () => {
		it('should continue to next task on agent spawn error', async () => {
			// Multiple tasks
			let callCount = 0;
			mockReadDoc.mockImplementation(async () => {
				callCount++;
				if (callCount <= 2) return { success: true, content: '- [ ] Task 1\n- [ ] Task 2' };
				if (callCount <= 4) return { success: true, content: '- [x] Task 1\n- [ ] Task 2' };
				return { success: true, content: '- [x] Task 1\n- [x] Task 2' };
			});

			// First spawn fails, second succeeds
			let spawnCount = 0;
			mockOnSpawnAgent.mockImplementation(async () => {
				spawnCount++;
				if (spawnCount === 1) throw new Error('Spawn failed');
				return { success: true, agentSessionId: 'session-2' };
			});

			await runBatch();

			// Should have attempted both tasks
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
			expect(mockOnComplete).toHaveBeenCalled();
		});
	});

	describe('error pause handling', () => {
		it('should pause processing until resumeAfterError is called', async () => {
			const sessions = [createMockSession()];

			const contentInitial = '- [ ] Task 1\n- [ ] Task 2';
			const contentAfterFirst = '- [x] Task 1\n- [ ] Task 2';
			const contentAfterSecond = '- [x] Task 1\n- [x] Task 2';
			const docStates = [
				contentInitial,
				contentInitial,
				contentInitial,
				contentAfterFirst,
				contentAfterFirst,
				contentAfterSecond,
			];

			mockReadDoc.mockImplementation(async () => ({
				success: true,
				content: docStates.shift() ?? contentAfterSecond,
			}));

			let pauseHandler:
				| ((
						sessionId: string,
						error: AgentError,
						documentIndex: number,
						taskDescription?: string
				  ) => void)
				| null = null;

			mockOnSpawnAgent.mockImplementation(async () => {
				if (pauseHandler) {
					pauseHandler(
						'test-session-id',
						{
							type: 'auth',
							message: 'Auth error',
							recoverable: true,
							timestamp: Date.now(),
						},
						0,
						'Task 1'
					);
					pauseHandler = null;
				}
				return { success: true, agentSessionId: 'session-1' };
			});

			const { result } = setupProcessor({ sessions });

			pauseHandler = result.current.pauseBatchOnError;

			let startPromise: Promise<void>;
			act(() => {
				startPromise = result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
			await waitFor(() =>
				expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
			);
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);

			act(() => {
				result.current.resumeAfterError('test-session-id');
			});

			await startPromise;
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		});

		it("keeps the time parked on an error out of the act's time, as the run's running time does", async () => {
			// Bench-Lab: Act II recorded 13h 6m inside a 4h 4m run, because the act
			// counted the hours the run sat paused on a usage limit.
			const PARKED_MS = 10 * 60 * 60 * 1000;
			const realNow = Date.now.bind(Date);
			let skewMs = 0;
			const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skewMs);

			const contentInitial = '- [ ] Task 1\n- [ ] Task 2';
			const contentAfterFirst = '- [x] Task 1\n- [ ] Task 2';
			const contentAfterSecond = '- [x] Task 1\n- [x] Task 2';
			const docStates = [
				contentInitial,
				contentInitial,
				contentInitial,
				contentAfterFirst,
				contentAfterFirst,
				contentAfterSecond,
			];
			mockReadDoc.mockImplementation(async () => ({
				success: true,
				content: docStates.shift() ?? contentAfterSecond,
			}));

			let pauseHandler:
				| ((sessionId: string, error: AgentError, documentIndex: number, task?: string) => void)
				| null = null;
			mockOnSpawnAgent.mockImplementation(async () => {
				if (pauseHandler) {
					pauseHandler(
						'test-session-id',
						{
							type: 'auth_expired',
							message: 'Login required',
							recoverable: true,
							timestamp: Date.now(),
						},
						0,
						'Task 1'
					);
					pauseHandler = null;
				}
				return { success: true, agentSessionId: 'session-1' };
			});

			try {
				const { result } = setupProcessor();
				pauseHandler = result.current.pauseBatchOnError;

				let startPromise: Promise<void>;
				act(() => {
					startPromise = result.current.startBatchRun(
						'test-session-id',
						{
							documents: [{ filename: 'tasks', resetOnCompletion: false }],
							prompt: 'Test',
							loopEnabled: false,
						},
						'/test/folder'
					);
				});

				await waitFor(() =>
					expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
				);
				// The run sits parked for ten hours before the user (or auto-resume) resumes it.
				skewMs = PARKED_MS;
				act(() => {
					result.current.resumeAfterError('test-session-id');
				});
				await startPromise;

				const finalEntry = mockOnAddHistoryEntry.mock.calls
					.map((call) => call[0])
					.find((entry) => entry?.autoRunProgramme);
				const [act0] = finalEntry?.autoRunProgramme.acts ?? [];
				expect(finalEntry?.elapsedTimeMs).toBeLessThan(PARKED_MS);
				expect(act0?.elapsedMs).toBeLessThanOrEqual(finalEntry?.elapsedTimeMs);
			} finally {
				nowSpy.mockRestore();
			}
		});

		it("keeps the time parked on an error out of the loop summary's time, as the run's running time does", async () => {
			// Same leak as the act time: the loop summary measured wall clock minus
			// machine sleep, so it counted the hours the run sat paused on an error.
			const PARKED_MS = 10 * 60 * 60 * 1000;
			const realNow = Date.now.bind(Date);
			let skewMs = 0;
			const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skewMs);

			const contentInitial = '- [ ] Task 1\n- [ ] Task 2';
			const contentAfterFirst = '- [x] Task 1\n- [ ] Task 2';
			const contentAfterSecond = '- [x] Task 1\n- [x] Task 2';
			const docStates = [
				contentInitial,
				contentInitial,
				contentInitial,
				contentAfterFirst,
				contentAfterFirst,
				contentAfterSecond,
			];
			mockReadDoc.mockImplementation(async () => ({
				success: true,
				content: docStates.shift() ?? contentAfterSecond,
			}));

			let pauseHandler:
				| ((sessionId: string, error: AgentError, documentIndex: number, task?: string) => void)
				| null = null;
			mockOnSpawnAgent.mockImplementation(async () => {
				if (pauseHandler) {
					pauseHandler(
						'test-session-id',
						{
							type: 'auth_expired',
							message: 'Login required',
							recoverable: true,
							timestamp: Date.now(),
						},
						0,
						'Task 1'
					);
					pauseHandler = null;
				}
				return { success: true, agentSessionId: 'session-1' };
			});

			try {
				const { result } = setupProcessor();
				pauseHandler = result.current.pauseBatchOnError;

				let startPromise: Promise<void>;
				act(() => {
					startPromise = result.current.startBatchRun(
						'test-session-id',
						{
							documents: [{ filename: 'tasks', resetOnCompletion: false }],
							prompt: 'Test',
							loopEnabled: true,
							maxLoops: 1,
						},
						'/test/folder'
					);
				});

				await waitFor(() =>
					expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
				);
				// The run sits parked for ten hours before the user (or auto-resume) resumes it.
				skewMs = PARKED_MS;
				act(() => {
					result.current.resumeAfterError('test-session-id');
				});
				await startPromise;

				const entries = mockOnAddHistoryEntry.mock.calls.map((call) => call[0]);
				const loopSummary = entries.find((entry) => entry?.summary?.startsWith('Loop 1'));
				const finalEntry = entries.find((entry) => entry?.autoRunProgramme);
				expect(loopSummary).toBeDefined();
				expect(loopSummary?.elapsedTimeMs).toBeLessThan(PARKED_MS);
				expect(loopSummary?.elapsedTimeMs).toBeLessThanOrEqual(finalEntry?.elapsedTimeMs);
			} finally {
				nowSpy.mockRestore();
			}
		});
	});

	describe('error pause handling when processTask throws', () => {
		it('should await error resolution when processTask throws on last task and abort stops batch', async () => {
			// Single task document - processTask will throw on this task
			mockReadDoc.mockImplementation(async () => ({
				success: true,
				content: '- [ ] Task 1',
			}));

			let pauseHandler:
				| ((
						sessionId: string,
						error: AgentError,
						documentIndex: number,
						taskDescription?: string
				  ) => void)
				| null = null;

			// processTask calls pauseBatchOnError then throws (simulates agent error + processTask failure)
			mockOnSpawnAgent.mockImplementation(async () => {
				if (pauseHandler) {
					pauseHandler(
						'test-session-id',
						{
							type: 'token_exhaustion',
							message: 'Prompt is too long',
							recoverable: true,
							timestamp: Date.now(),
						},
						0,
						'Task 1'
					);
					pauseHandler = null;
				}
				throw new Error('Agent exited with error');
			});

			const { result } = setupProcessor();

			pauseHandler = result.current.pauseBatchOnError;

			let startPromise: Promise<void>;
			act(() => {
				startPromise = result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			// Wait for error pause state
			await waitFor(() =>
				expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
			);

			// Abort the batch
			act(() => {
				result.current.abortBatchOnError('test-session-id');
			});

			await startPromise;

			// Batch should have completed (stopped via abort)
			expect(result.current.getBatchState('test-session-id').isRunning).toBe(false);
			// Only one spawn attempt - didn't retry after abort
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
			// Ended from an agent error pause: stopped for the toast, failed for Cue.
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({ wasStopped: true, failed: true, documents: ['tasks'] })
			);
		});

		it('reports failed when the run is stopped from an agent error pause with its task still in flight', async () => {
			mockSingleTaskDoc(2, '- [ ] Task 1\n- [ ] Task 2', '- [x] Task 1\n- [ ] Task 2');

			let finishTask: () => void = () => {};
			let pauseHandler:
				| ((sessionId: string, error: AgentError, documentIndex: number) => void)
				| null = null;
			// The agent error pauses the run while the task that raised it is still running.
			mockOnSpawnAgent.mockImplementation(async () => {
				pauseHandler?.(
					'test-session-id',
					{
						type: 'agent_crashed',
						message: 'boom',
						recoverable: true,
						timestamp: Date.now(),
					},
					0
				);
				await new Promise<void>((resolve) => {
					finishTask = resolve;
				});
				return makeSpawnResult({});
			});

			const { result } = setupProcessor();
			pauseHandler = result.current.pauseBatchOnError;

			let startPromise: Promise<void> = Promise.resolve();
			act(() => {
				startPromise = result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});
			await waitFor(() =>
				expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
			);

			// Stop clears the pause now; the runner only gets to look once the task settles.
			act(() => {
				result.current.stopBatchRun('test-session-id');
			});
			expect(result.current.getBatchState('test-session-id').errorPaused).toBe(false);
			await act(async () => {
				finishTask();
				await startPromise;
			});

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({ wasStopped: true, failed: true })
			);
		});

		it('reports failed once, from the kill, when a stopped run is killed and its task settles while the kill is still closing it', async () => {
			mockSingleTaskDoc(2, '- [ ] Task 1\n- [ ] Task 2', '- [x] Task 1\n- [ ] Task 2');

			let finishTask: () => void = () => {};
			let pauseHandler:
				| ((sessionId: string, error: AgentError, documentIndex: number) => void)
				| null = null;
			mockOnSpawnAgent.mockImplementation(async () => {
				pauseHandler?.(
					'test-session-id',
					{
						type: 'agent_crashed',
						message: 'boom',
						recoverable: true,
						timestamp: Date.now(),
					},
					0
				);
				await new Promise<void>((resolve) => {
					finishTask = resolve;
				});
				return makeSpawnResult({});
			});

			const { result } = setupProcessor();
			pauseHandler = result.current.pauseBatchOnError;

			let startPromise: Promise<void> = Promise.resolve();
			act(() => {
				startPromise = result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});
			await waitFor(() =>
				expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
			);

			// Stop from the pause, then Kill. The kill claims the run's end and waits
			// on the history read; the read is held here so the task can settle first.
			act(() => {
				result.current.stopBatchRun('test-session-id');
			});
			let releaseKill: () => void = () => {};
			vi.mocked(window.maestro.history.getAll).mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						releaseKill = () => resolve([]);
					})
			);
			let killing: Promise<void> = Promise.resolve();
			act(() => {
				killing = result.current.killBatchRun('test-session-id');
			});

			// The loop finishes its own cleanup inside the kill's wait. It lost the
			// claim, so it reports nothing and must leave how the run ended alone.
			await act(async () => {
				finishTask();
				await startPromise;
			});
			expect(mockOnComplete).not.toHaveBeenCalled();

			await act(async () => {
				releaseKill();
				await killing;
			});

			expect(mockOnComplete).toHaveBeenCalledTimes(1);
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({ wasStopped: true, failed: true })
			);
		});

		it('reports the Cue run that launched the run at its end, and at its end by Kill', async () => {
			mockSingleTaskDoc();
			const { result } = setupProcessor();
			const config = {
				documents: [{ filename: 'tasks', resetOnCompletion: false }],
				prompt: 'Test',
				loopEnabled: false,
				cueRunId: 'cue-run-7',
			};

			await act(async () => {
				await result.current.startBatchRun('test-session-id', config, '/test/folder');
			});
			expect(mockOnComplete).toHaveBeenLastCalledWith(
				expect.objectContaining({ cueRunId: 'cue-run-7', wasStopped: false })
			);

			// The same launch, killed mid-task: the kill reports from the flush state.
			mockOnComplete.mockClear();
			mockSingleTaskDoc();
			mockOnSpawnAgent.mockImplementation(() => new Promise(() => {}));
			act(() => {
				void result.current.startBatchRun('test-session-id', config, '/test/folder');
			});
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalled());
			await act(async () => {
				await result.current.killBatchRun('test-session-id');
			});
			expect(mockOnComplete).toHaveBeenLastCalledWith(
				expect.objectContaining({ cueRunId: 'cue-run-7', wasStopped: true })
			);
		});

		const HOUR = 3_600_000;

		it.each([
			['', 5 * HOUR, 0],
			[', even when reading its document took longer than it ran', 3000, 10_000],
		])(
			'does not count a task cut short by a Kill in the next run%s',
			async (_case, ranMs, readMs) => {
				let now = 1_700_000_000_000;
				const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
				const getHistory = vi.mocked(window.maestro.history.getAll);
				const history: unknown[] = [];
				getHistory.mockImplementation(async () => [...history] as never);
				mockOnAddHistoryEntry.mockImplementation(async (entry: unknown) => {
					history.push(entry);
				});
				let content = '- [ ] Task';
				let nextReadMs = 0;
				mockReadDoc.mockImplementation(async () => {
					now += nextReadMs;
					nextReadMs = 0;
					return { success: true, content };
				});

				try {
					// A run is killed in the middle of its task. The process takes two seconds to
					// go and reports what it used on its way out.
					let endTurn: (result: unknown) => void = () => {};
					mockOnSpawnAgent.mockImplementationOnce(
						() =>
							new Promise((resolve) => {
								endTurn = resolve;
							})
					);
					vi.mocked(window.maestro.process.kill).mockImplementationOnce(async () => {
						now += 2000;
						nextReadMs = readMs;
						endTurn(makeSpawnResult({ success: false }));
						return true;
					});
					const { result } = setupProcessor();
					let killedRun: Promise<void> = Promise.resolve();
					act(() => {
						killedRun = result.current.startBatchRun(
							'test-session-id',
							defaultBatchConfig(),
							'/test/folder'
						);
					});
					await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1));
					now += ranMs;
					await act(async () => {
						await result.current.killBatchRun('test-session-id');
						await killedRun;
					});
					expect(mockOnComplete).toHaveBeenLastCalledWith(
						expect.objectContaining({ wasStopped: true, elapsedTimeMs: ranMs })
					);
					// The interrupted task writes its row behind the summary that closed its run.
					expect(history).toEqual([
						expect.objectContaining({
							summary: expect.stringMatching(/^Auto Run killed:/),
							elapsedTimeMs: ranMs,
						}),
						expect.objectContaining({
							completedTaskCount: 0,
							elapsedTimeMs: ranMs + 2000,
							usageStats: DEFAULT_USAGE_STATS,
						}),
					]);

					// The next run takes one hour.
					mockOnSpawnAgent.mockImplementationOnce(async () => {
						now += HOUR;
						content = '- [x] Task';
						return makeSpawnResult();
					});
					await act(async () => {
						await result.current.startBatchRun(
							'test-session-id',
							defaultBatchConfig(),
							'/test/folder'
						);
					});

					expect(mockOnComplete).toHaveBeenLastCalledWith(
						expect.objectContaining({
							wasStopped: false,
							elapsedTimeMs: HOUR,
							inputTokens: DEFAULT_USAGE_STATS.inputTokens,
							totalCostUsd: DEFAULT_USAGE_STATS.totalCostUsd,
						})
					);
					expect(history.at(-1)).toMatchObject({
						summary: expect.stringMatching(/^Auto Run completed: 1 task /),
						elapsedTimeMs: HOUR,
					});
				} finally {
					clock.mockRestore();
					getHistory.mockReset().mockResolvedValue([]);
				}
			}
		);

		it('keeps the stopping flag on every frame from a Kill to the end of the run', async () => {
			mockSingleTaskDoc();
			mockOnSpawnAgent.mockImplementation(() => new Promise(() => {}));
			const { result } = setupProcessor();
			act(() => {
				void result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});
			await waitFor(() => expect(mockOnSpawnAgent).toHaveBeenCalled());

			// Hold the kill on its history read, with the run still in the store.
			let releaseKill: () => void = () => {};
			vi.mocked(window.maestro.history.getAll).mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						releaseKill = () => resolve([]);
					})
			);
			mockBroadcastAutoRunState.mockClear();
			let killing: Promise<void> = Promise.resolve();
			act(() => {
				killing = result.current.killBatchRun('test-session-id');
			});

			// The store has the flag, so a frame the loop builds from it now does too.
			expect(result.current.getBatchState('test-session-id').isStopping).toBe(true);
			await act(async () => {
				releaseKill();
				await killing;
			});

			// What a mirroring client saw after the Kill. It reads how the run ended
			// off the last frame that still showed it, so every such frame has to
			// say stopping: the one the kill sends itself, and the one built from
			// the store when the kill flushes pending progress.
			const frames = mockBroadcastAutoRunState.mock.calls.map(([, state]) => state);
			const closing = frames.indexOf(null);
			const whileRunning = frames.slice(0, closing);
			expect(whileRunning.length).toBeGreaterThan(1);
			for (const frame of whileRunning) {
				expect(frame).toMatchObject({ isRunning: true, isStopping: true });
			}
			// Nothing after the closing frame shows the run again.
			expect(frames.slice(closing).some((frame) => frame?.isRunning)).toBe(false);
		});

		it("reports the agent's halt marker as halted, not as stopped or failed", async () => {
			mockSingleTaskDoc(
				2,
				'- [ ] Task 1\n- [ ] Task 2',
				'- [x] Task 1\n- [ ] Task 2\n\n<!-- maestro:halt: nothing left to do -->'
			);

			await runBatch({
				config: { documents: [{ filename: 'tasks', resetOnCompletion: false }] },
			});

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(1);
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({ halted: true, wasStopped: false, failed: false })
			);
		});

		it('should await error resolution when processTask throws on last task and resume re-reads document', async () => {
			const sessions = [createMockSession()];

			mockSingleTaskDoc(2, '- [ ] Task 1', '- [x] Task 1');

			let pauseHandler:
				| ((
						sessionId: string,
						error: AgentError,
						documentIndex: number,
						taskDescription?: string
				  ) => void)
				| null = null;

			let spawnCount = 0;
			mockOnSpawnAgent.mockImplementation(async () => {
				spawnCount++;
				if (spawnCount === 1 && pauseHandler) {
					pauseHandler(
						'test-session-id',
						{
							type: 'token_exhaustion',
							message: 'Prompt is too long',
							recoverable: true,
							timestamp: Date.now(),
						},
						0,
						'Task 1'
					);
					pauseHandler = null;
					throw new Error('Agent exited with error');
				}
				return { success: true, agentSessionId: 'session-1' };
			});

			const { result } = setupProcessor({ sessions });

			pauseHandler = result.current.pauseBatchOnError;

			let startPromise: Promise<void>;
			act(() => {
				startPromise = result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			// Wait for error pause state
			await waitFor(() =>
				expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
			);

			// Resume after error
			act(() => {
				result.current.resumeAfterError('test-session-id');
			});

			await startPromise;

			// Error should be cleared
			expect(result.current.getBatchState('test-session-id').errorPaused).toBe(false);
			// Batch should complete
			expect(result.current.getBatchState('test-session-id').isRunning).toBe(false);
		});
	});

	describe('skip-document across multi-doc boundary', () => {
		it('should skip errored document and continue processing next document', async () => {
			const sessions = [createMockSession()];

			// Two documents: doc1 has 1 task, doc2 has 1 task
			// Use filename-based logic: doc1 always has unchecked task (it errors before completing),
			// doc2 starts unchecked and becomes checked after the agent processes it.
			let doc2Completed = false;
			mockReadDoc.mockImplementation(async (_folder: string, filename: string) => {
				if (filename.includes('doc1')) {
					return { success: true, content: '- [ ] Task A' };
				}
				// doc2 - unchecked until agent succeeds, then checked
				if (doc2Completed) return { success: true, content: '- [x] Task B' };
				return { success: true, content: '- [ ] Task B' };
			});

			let pauseHandler:
				| ((
						sessionId: string,
						error: AgentError,
						documentIndex: number,
						taskDescription?: string
				  ) => void)
				| null = null;

			let spawnCount = 0;
			mockOnSpawnAgent.mockImplementation(async () => {
				spawnCount++;
				if (spawnCount === 1 && pauseHandler) {
					// First spawn (doc1) - triggers error pause and throws
					pauseHandler(
						'test-session-id',
						{
							type: 'token_exhaustion',
							message: 'Context limit',
							recoverable: true,
							timestamp: Date.now(),
						},
						0,
						'Task A'
					);
					pauseHandler = null;
					throw new Error('Agent exited with error');
				}
				// Second spawn (doc2) - succeeds, mark doc2 as completed
				// so the post-task re-read in processTask sees checked content
				doc2Completed = true;
				return { success: true, agentSessionId: 'session-2' };
			});

			const { result } = setupProcessor({ sessions });

			pauseHandler = result.current.pauseBatchOnError;

			let startPromise: Promise<void>;
			act(() => {
				startPromise = result.current.startBatchRun(
					'test-session-id',
					{
						documents: [
							{ filename: 'doc1', resetOnCompletion: false },
							{ filename: 'doc2', resetOnCompletion: false },
						],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			// Wait for error pause on doc1
			await waitFor(() =>
				expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
			);

			// Skip the errored document
			act(() => {
				result.current.skipCurrentDocument('test-session-id');
			});

			await startPromise;

			// Batch should have completed
			expect(result.current.getBatchState('test-session-id').isRunning).toBe(false);
			// Should have spawned agent for both documents (1 failed + 1 succeeded)
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
		});
	});

	describe('error state fully cleared after abort', () => {
		it('should have no lingering error fields after abort completes batch', async () => {
			mockReadDoc.mockImplementation(async () => ({
				success: true,
				content: '- [ ] Task 1\n- [ ] Task 2',
			}));

			let pauseHandler:
				| ((
						sessionId: string,
						error: AgentError,
						documentIndex: number,
						taskDescription?: string
				  ) => void)
				| null = null;

			mockOnSpawnAgent.mockImplementation(async () => {
				if (pauseHandler) {
					pauseHandler(
						'test-session-id',
						{
							type: 'auth_expired',
							message: 'Auth token expired',
							recoverable: false,
							timestamp: Date.now(),
						},
						0,
						'Task 1'
					);
					pauseHandler = null;
					throw new Error('Agent auth failure');
				}
				return { success: true, agentSessionId: 'session-1' };
			});

			const { result } = setupProcessor();

			pauseHandler = result.current.pauseBatchOnError;

			let startPromise: Promise<void>;
			act(() => {
				startPromise = result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			await waitFor(() =>
				expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
			);

			// Abort
			act(() => {
				result.current.abortBatchOnError('test-session-id');
			});

			await startPromise;

			// All error fields must be completely cleared
			const finalState = result.current.getBatchState('test-session-id');
			expect(finalState.isRunning).toBe(false);
			expect(finalState.errorPaused).toBe(false);
			expect(finalState.error).toBeUndefined();
			expect(finalState.errorDocumentIndex).toBeUndefined();
			expect(finalState.errorTaskDescription).toBeUndefined();
		});
	});

	describe('rapid error→resume→error cycle', () => {
		it('should handle sequential error-resume-error without corrupting refs', async () => {
			const sessions = [createMockSession()];

			// Document has 3 tasks
			let readCount = 0;
			mockReadDoc.mockImplementation(async () => {
				readCount++;
				// Initial reads: 3 tasks unchecked
				if (readCount <= 2)
					return { success: true, content: '- [ ] Task 1\n- [ ] Task 2\n- [ ] Task 3' };
				// After first resume: 1 done, 2 remaining
				if (readCount <= 4)
					return { success: true, content: '- [x] Task 1\n- [ ] Task 2\n- [ ] Task 3' };
				// After second resume: 2 done, 1 remaining
				if (readCount <= 6)
					return { success: true, content: '- [x] Task 1\n- [x] Task 2\n- [ ] Task 3' };
				// Final: all done
				return { success: true, content: '- [x] Task 1\n- [x] Task 2\n- [x] Task 3' };
			});

			let pauseHandler:
				| ((
						sessionId: string,
						error: AgentError,
						documentIndex: number,
						taskDescription?: string
				  ) => void)
				| null = null;

			let spawnCount = 0;
			mockOnSpawnAgent.mockImplementation(async () => {
				spawnCount++;
				// First spawn: error + throw
				if (spawnCount === 1 && pauseHandler) {
					pauseHandler(
						'test-session-id',
						{
							type: 'rate_limited',
							message: 'Rate limit hit',
							recoverable: true,
							timestamp: Date.now(),
						},
						0,
						'Task 1'
					);
					throw new Error('Rate limited');
				}
				// Second spawn: error again + throw
				if (spawnCount === 2 && pauseHandler) {
					pauseHandler(
						'test-session-id',
						{
							type: 'rate_limited',
							message: 'Rate limit hit again',
							recoverable: true,
							timestamp: Date.now(),
						},
						0,
						'Task 2'
					);
					throw new Error('Rate limited again');
				}
				// Third spawn: succeeds
				return { success: true, agentSessionId: 'session-3' };
			});

			const { result } = setupProcessor({ sessions });

			pauseHandler = result.current.pauseBatchOnError;

			let startPromise: Promise<void>;
			act(() => {
				startPromise = result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			// First error pause
			await waitFor(() =>
				expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
			);
			expect(result.current.getBatchState('test-session-id').error?.message).toBe('Rate limit hit');

			// Resume first error
			act(() => {
				result.current.resumeAfterError('test-session-id');
			});

			// Second error pause
			await waitFor(() =>
				expect(result.current.getBatchState('test-session-id').errorPaused).toBe(true)
			);
			expect(result.current.getBatchState('test-session-id').error?.message).toBe(
				'Rate limit hit again'
			);

			// Resume second error
			act(() => {
				result.current.resumeAfterError('test-session-id');
			});

			await startPromise;

			// Batch completed successfully after two error cycles
			const finalState = result.current.getBatchState('test-session-id');
			expect(finalState.isRunning).toBe(false);
			expect(finalState.errorPaused).toBe(false);
			expect(finalState.error).toBeUndefined();
			// All three spawns happened
			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(3);
		});
	});

	describe('session claude ID tracking', () => {
		it('should collect claude session IDs from successful spawns', async () => {
			// Multiple tasks
			let callCount = 0;
			mockReadDoc.mockImplementation(async () => {
				callCount++;
				if (callCount <= 2) return { success: true, content: '- [ ] Task 1\n- [ ] Task 2' };
				if (callCount <= 4) return { success: true, content: '- [x] Task 1\n- [ ] Task 2' };
				return { success: true, content: '- [x] Task 1\n- [x] Task 2' };
			});

			let spawnCount = 0;
			mockOnSpawnAgent.mockImplementation(async () => {
				spawnCount++;
				return { success: true, agentSessionId: `claude-session-${spawnCount}` };
			});

			await runBatch();

			// Should have registered session origins
			expect(mockRegisterSessionOrigin).toHaveBeenCalledWith(
				'/test/path',
				'claude-session-1',
				'auto'
			);
			expect(mockRegisterSessionOrigin).toHaveBeenCalledWith(
				'/test/path',
				'claude-session-2',
				'auto'
			);
		});

		it('should handle missing claude session ID', async () => {
			mockSingleTaskDoc(2);

			// Spawn succeeds but no claude session ID
			mockOnSpawnAgent.mockResolvedValue({ success: true });

			await runBatch();

			// Should not call synopsis since no claude session ID
			// But should still complete
			expect(mockOnComplete).toHaveBeenCalled();
		});
	});

	describe('usage stats tracking', () => {
		it('should track usage stats from agent spawns', async () => {
			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
				usageStats: {
					inputTokens: 500,
					outputTokens: 1000,
					totalCostUsd: 0.05,
					cacheReadInputTokens: 100,
					cacheCreationInputTokens: 50,
					contextWindow: 100000,
				},
			});

			await runBatch();

			// History entry should include usage stats
			expect(mockOnAddHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					usageStats: expect.objectContaining({
						inputTokens: 500,
						outputTokens: 1000,
						totalCostUsd: 0.05,
					}),
				})
			);
		});
	});

	describe('token totals of a run', () => {
		it('counts each turn as its own provider reported it when the agent switches mid-run', async () => {
			const usageStats = {
				inputTokens: 700,
				outputTokens: 50,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 300,
				totalCostUsd: 0,
				contextWindow: 0,
			};
			const claudeTurn = { success: true, agentSessionId: 'claude-session', usageStats };
			const codexTurn = {
				success: true,
				agentSessionId: 'codex-session',
				usageStats: { ...usageStats, inputCacheWriteTokens: 300 },
			};
			mockOnSpawnAgent.mockResolvedValueOnce(claudeTurn).mockResolvedValueOnce(codexTurn);
			// Each turn ticks one of the two tasks.
			mockReadDoc.mockImplementation(async () => {
				const done = mockOnSpawnAgent.mock.calls.length;
				const tasks = ['one', 'two'].map((task, i) => `- [${i < done ? 'x' : ' '}] ${task}`);
				return { success: true, content: tasks.join('\n') };
			});

			await runBatch({ session: { toolType: 'claude-code' } });

			expect(mockOnSpawnAgent).toHaveBeenCalledTimes(2);
			expect(mockOnComplete.mock.calls[0][0]).toMatchObject({ inputTokens: 1700 });
		});
	});

	describe('elapsed time tracking', () => {
		it('should track elapsed time for each task', async () => {
			mockSingleTaskDoc(2);

			// Delay agent spawn to create elapsed time
			mockOnSpawnAgent.mockImplementation(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
				return { success: true, agentSessionId: 'test' };
			});

			await runBatch();

			// History entry should have elapsed time
			expect(mockOnAddHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					elapsedTimeMs: expect.any(Number),
				})
			);
		});

		it('should track total elapsed time for batch completion', async () => {
			mockSingleTaskDoc(2);

			await runBatch();

			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({
					elapsedTimeMs: expect.any(Number),
				})
			);
		});
	});

	describe('task count handling', () => {
		it('should handle Claude adding tasks (negative completion count)', async () => {
			// Claude adds a task instead of completing one
			let callCount = 0;
			mockReadDoc.mockImplementation(async () => {
				callCount++;
				if (callCount <= 2) return { success: true, content: '- [ ] Task 1' };
				// After first run, there are MORE tasks
				if (callCount <= 4) return { success: true, content: '- [ ] Task 1\n- [ ] Task 2' };
				// Eventually complete
				if (callCount <= 6) return { success: true, content: '- [x] Task 1\n- [ ] Task 2' };
				return { success: true, content: '- [x] Task 1\n- [x] Task 2' };
			});

			await runBatch();

			expect(mockOnComplete).toHaveBeenCalled();
		});
	});

	describe('worktree with cwd override', () => {
		it('should pass worktree path as cwd override to agent', async () => {
			mockSingleTaskDoc(2);

			await runBatch({
				config: {
					documents: [{ filename: 'task', resetOnCompletion: false }],
					worktree: {
						enabled: true,
						path: '/custom/worktree',
						branchName: 'feature/test',
					},
				},
			});

			// Should have called spawn with cwd override
			expect(mockOnSpawnAgent).toHaveBeenCalledWith(
				'test-session-id',
				'Test',
				'/custom/worktree',
				expect.anything()
			);
		});
	});

	describe('session name in completion', () => {
		it('should use session name in completion callback', async () => {
			const sessions = [createMockSession({ name: 'My Custom Session' })];

			mockSingleTaskDoc(2);

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: { documents: [{ filename: 'task', resetOnCompletion: false }] },
			});

			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionName: 'My Custom Session',
				})
			);
		});

		it('should use cwd folder name as fallback for session name', async () => {
			const sessions = [createMockSession({ name: '', cwd: '/path/to/myproject' })];

			mockSingleTaskDoc(2);

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: { documents: [{ filename: 'task', resetOnCompletion: false }] },
			});

			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionName: 'myproject',
				})
			);
		});
	});

	describe('stopBatchRun', () => {
		it('should set isStopping flag when called', async () => {
			// Simple test: start batch, call stop immediately, verify isStopping is set
			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({ success: true, agentSessionId: 'test' });

			const { result } = setupProcessor();

			// Start batch and immediately stop
			act(() => {
				result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
				result.current.stopBatchRun('test-session-id');
			});

			// Verify stop flag is set
			expect(result.current.getBatchState('test-session-id').isStopping).toBe(true);
		});
	});

	describe('loop mode with max loops limit', () => {
		it('should stop after reaching maxLoops', async () => {
			// Simulate task completion: first 3 calls show unchecked, then checked
			mockSingleTaskDoc();

			mockOnSpawnAgent.mockResolvedValue({ success: true, agentSessionId: 'test' });

			await runBatch({ config: { loopEnabled: true, maxLoops: 2 } });

			expect(mockOnComplete).toHaveBeenCalled();
		});
	});

	describe('worktree setup', () => {
		it('should handle worktree setup failure', async () => {
			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Task' });

			// Mock worktree setup to fail
			mockWorktreeSetup.mockResolvedValue({
				success: false,
				error: 'Failed to create worktree',
			});

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: false,
					},
				},
			});

			// Should not have spawned agent due to worktree failure
			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		});

		it('should handle worktree branch mismatch and checkout', async () => {
			const sessions = [createMockSession()];

			mockSingleTaskDoc(2);

			// Mock worktree setup with branch mismatch
			mockWorktreeSetup.mockResolvedValue({
				success: true,
				branchMismatch: true,
			});

			mockWorktreeCheckout.mockResolvedValue({
				success: true,
			});

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: false,
					},
				},
			});

			// Should have called worktree checkout
			expect(mockWorktreeCheckout).toHaveBeenCalledWith(
				'/test/worktree',
				'feature-branch',
				true,
				undefined // sshRemoteId (undefined for local sessions)
			);

			// Should have spawned agent with worktree path
			expect(mockOnSpawnAgent).toHaveBeenCalledWith(
				'test-session-id',
				'Test',
				'/test/worktree',
				expect.anything()
			);
		});

		it('should handle worktree checkout failure with uncommitted changes', async () => {
			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Task' });

			// Mock worktree setup with branch mismatch
			mockWorktreeSetup.mockResolvedValue({
				success: true,
				branchMismatch: true,
			});

			// Mock checkout failure due to uncommitted changes
			mockWorktreeCheckout.mockResolvedValue({
				success: false,
				hasUncommittedChanges: true,
			});

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: false,
					},
				},
			});

			// Should not have spawned agent due to checkout failure
			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		});
	});

	describe('PR creation on completion', () => {
		it('should create PR when worktree completes with createPROnCompletion enabled', async () => {
			mockSingleTaskDoc(2);

			// Mock worktree setup
			mockWorktreeSetup.mockResolvedValue({ success: true });

			// Mock PR creation
			mockCreatePR.mockResolvedValue({
				success: true,
				prUrl: 'https://github.com/test/repo/pull/123',
			});

			// Mock default branch detection
			mockGetDefaultBranch.mockResolvedValue({
				success: true,
				branch: 'main',
			});

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: true,
					},
				},
			});

			// Should have created PR
			expect(mockCreatePR).toHaveBeenCalled();
			expect(mockOnPRResult).toHaveBeenCalledWith(
				expect.objectContaining({
					success: true,
					prUrl: 'https://github.com/test/repo/pull/123',
				})
			);
		});

		it('should handle PR creation failure gracefully', async () => {
			mockSingleTaskDoc(2);

			// Mock worktree setup
			mockWorktreeSetup.mockResolvedValue({ success: true });

			// Mock PR creation failure
			mockCreatePR.mockResolvedValue({
				success: false,
				error: 'No upstream configured',
			});

			mockGetDefaultBranch.mockResolvedValue({
				success: true,
				branch: 'main',
			});

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: true,
					},
				},
			});

			// Should report PR failure but still complete the batch
			expect(mockOnPRResult).toHaveBeenCalledWith(
				expect.objectContaining({
					success: false,
					error: 'No upstream configured',
				})
			);
			expect(mockOnComplete).toHaveBeenCalled();
		});

		it('should use custom PR target branch when specified', async () => {
			mockSingleTaskDoc(2);

			// Mock worktree setup
			mockWorktreeSetup.mockResolvedValue({ success: true });

			// Mock PR creation
			mockCreatePR.mockResolvedValue({
				success: true,
				prUrl: 'https://github.com/test/repo/pull/456',
			});

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: true,
						prTargetBranch: 'develop',
					},
				},
			});

			// Should have used custom target branch
			expect(mockCreatePR).toHaveBeenCalledWith(
				'/test/worktree',
				'develop',
				expect.any(String),
				expect.any(String),
				undefined,
				undefined
			);
		});
	});

	describe('audio feedback', () => {
		it('should speak synopsis when audio feedback is enabled', async () => {
			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
				usageStats: {
					inputTokens: 100,
					outputTokens: 200,
					totalCostUsd: 0.01,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					contextWindow: 0,
				},
				response: '**Summary:** Fixed the bug\n\n**Details:** Updated the function.',
			});

			const mockSpeak = vi.fn().mockResolvedValue(undefined);
			window.maestro.notification.speak = mockSpeak;

			await runBatch({ hookProps: { audioFeedbackEnabled: true, audioFeedbackCommand: 'say' } });

			// Should have called speak with the synopsis
			expect(mockSpeak).toHaveBeenCalledWith('Fixed the bug', 'say');
		});
	});

	describe('reset-on-completion in loop mode', () => {
		it('should create working copy when document has resetOnCompletion enabled', async () => {
			// Note: Reset-on-completion now uses working copies in /runs/ directory
			// instead of modifying the original document. This preserves the original
			// and allows the agent to work on a copy each loop iteration.

			// First 3 calls show unchecked, then checked after agent runs
			mockSingleTaskDoc(3, '- [ ] Repeating task', '- [x] Repeating task');

			mockOnSpawnAgent.mockResolvedValue({ success: true, agentSessionId: 'test' });

			await runBatch({
				config: {
					documents: [{ filename: 'tasks', resetOnCompletion: true }],
					loopEnabled: true,
					maxLoops: 1,
				},
			});

			// Should have created a working copy for the reset-on-completion document
			expect(mockCreateWorkingCopy).toHaveBeenCalledWith('/test/folder', 'tasks', 1, undefined);
		});
	});

	describe('PR creation exception handling', () => {
		it('should handle PR creation throwing an Error', async () => {
			// Mock worktree setup success
			mockWorktreeSetup.mockResolvedValue({ success: true });

			// Mock PR creation throws an Error
			mockCreatePR.mockRejectedValue(new Error('Network timeout'));

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: true,
					},
				},
			});

			// Should have notified of PR failure
			expect(mockOnPRResult).toHaveBeenCalledWith(
				expect.objectContaining({
					success: false,
					error: 'Network timeout',
				})
			);
		});

		it('should handle PR creation throwing a non-Error object', async () => {
			mockWorktreeSetup.mockResolvedValue({ success: true });
			mockCreatePR.mockRejectedValue('String error'); // Non-Error rejection

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: true,
					},
				},
			});

			// Should have notified with 'Unknown error' for non-Error objects
			expect(mockOnPRResult).toHaveBeenCalledWith(
				expect.objectContaining({
					success: false,
					error: 'Unknown error',
				})
			);
		});

		it('should handle PR creation exception without onPRResult callback', async () => {
			mockWorktreeSetup.mockResolvedValue({ success: true });
			mockCreatePR.mockRejectedValue(new Error('Git error'));

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			const { result } = setupProcessor();

			// Should not throw even without onPRResult callback
			await act(async () => {
				await result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
						worktree: {
							enabled: true,
							path: '/test/worktree',
							branchName: 'feature-branch',
							createPROnCompletion: true,
						},
					},
					'/test/folder'
				);
			});

			// Should still complete successfully
			expect(mockOnComplete).toHaveBeenCalled();
		});
	});

	describe('loop mode with multiple iterations', () => {
		it('should complete loop and add loop summary history entry', async () => {
			// Track document states: first 3 calls show unchecked, then checked
			mockSingleTaskDoc(3, '- [ ] Task 1', '- [x] Task 1');

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
				usageStats: {
					inputTokens: 500,
					outputTokens: 200,
					totalCostUsd: 0.05,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					contextWindow: 0,
				},
				response: '**Summary:** Fixed it\n\n**Details:** Done.',
			});

			await runBatch({
				config: {
					loopEnabled: true,
					maxLoops: 2, // Allow 2 loops
				},
			});

			// Verify completion was called
			expect(mockOnComplete).toHaveBeenCalled();
		});

		it('should exit loop when reaching max loops limit', async () => {
			// First 3 calls show unchecked, then checked
			mockSingleTaskDoc();

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({
				config: {
					loopEnabled: true,
					maxLoops: 1, // Limit to 1 loop
				},
			});

			// Should exit after max loops
			expect(mockOnComplete).toHaveBeenCalled();
		});

		it('should handle loop with reset-on-completion documents', async () => {
			// First 3 calls show unchecked, then checked
			mockSingleTaskDoc(3, '- [ ] Repeating task', '- [x] Repeating task');

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({
				config: {
					documents: [{ filename: 'tasks', resetOnCompletion: true }],
					loopEnabled: true,
					maxLoops: 1, // Limit iterations
				},
			});

			expect(mockOnComplete).toHaveBeenCalled();
		});

		it('should exit loop when no tasks were processed in an iteration', async () => {
			// First 3 calls show unchecked, then no tasks
			mockSingleTaskDoc(3, '- [ ] Task', '# Empty\nNo tasks here.');

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({
				config: {
					loopEnabled: true,
					maxLoops: 5, // High limit - should exit early due to no tasks processed
				},
			});

			expect(mockOnComplete).toHaveBeenCalled();
		});
	});

	describe('worktree checkout handling', () => {
		it('should handle worktree checkout failure due to uncommitted changes', async () => {
			// Worktree exists but on different branch
			mockWorktreeSetup.mockResolvedValue({ success: true, branchMismatch: true });

			// Checkout fails due to uncommitted changes
			mockWorktreeCheckout.mockResolvedValue({
				success: false,
				hasUncommittedChanges: true,
			});

			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Task' });

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
					},
				},
			});

			// Should not have spawned agent due to checkout failure
			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		});

		it('should handle worktree checkout failure without uncommitted changes', async () => {
			mockWorktreeSetup.mockResolvedValue({ success: true, branchMismatch: true });

			// Checkout fails for other reasons
			mockWorktreeCheckout.mockResolvedValue({
				success: false,
				error: 'Branch does not exist',
			});

			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Task' });

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
					},
				},
			});

			// Should not have spawned agent due to checkout failure
			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		});

		it('should handle worktree setup exception', async () => {
			// Worktree setup throws exception
			mockWorktreeSetup.mockRejectedValue(new Error('Git not found'));

			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Task' });

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
					},
				},
			});

			// Should not have spawned agent due to exception
			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		});
	});

	describe('PR creation with fallback to default branch', () => {
		it('should use default branch when prTargetBranch is not specified', async () => {
			mockWorktreeSetup.mockResolvedValue({ success: true });
			mockGetDefaultBranch.mockResolvedValue({ success: true, branch: 'develop' });
			mockCreatePR.mockResolvedValue({ success: true, prUrl: 'https://github.com/test/pr/1' });

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: true,
						// No prTargetBranch - should use default
					},
				},
			});

			// Should have called getDefaultBranch
			expect(mockGetDefaultBranch).toHaveBeenCalled();

			// Should have created PR with detected default branch
			expect(mockCreatePR).toHaveBeenCalledWith(
				expect.any(String),
				'develop', // The detected default branch
				expect.any(String),
				expect.any(String),
				undefined,
				undefined
			);
		});

		it('should fall back to main when getDefaultBranch fails', async () => {
			mockWorktreeSetup.mockResolvedValue({ success: true });
			mockGetDefaultBranch.mockResolvedValue({ success: false });
			mockCreatePR.mockResolvedValue({ success: true, prUrl: 'https://github.com/test/pr/1' });

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: true,
					},
				},
			});

			// Should have created PR with fallback to 'main'
			expect(mockCreatePR).toHaveBeenCalledWith(
				expect.any(String),
				'main', // Fallback
				expect.any(String),
				expect.any(String),
				undefined,
				undefined
			);
		});
	});

	describe('session name extraction', () => {
		it('should extract session name from cwd when name is not set', async () => {
			// Session without a name, only cwd
			const sessions = [createMockSession({ name: '', cwd: '/path/to/MyProject' })];

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({ sessions, sessionId: 'test-session-id' });

			// Should extract 'MyProject' from cwd
			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionName: 'MyProject',
				})
			);
		});

		it('should use Unknown when cwd has no path segments', async () => {
			const sessions = [createMockSession({ name: '', cwd: '' })];

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({ sessions, sessionId: 'test-session-id' });

			expect(mockOnComplete).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionName: 'Unknown',
				})
			);
		});
	});

	describe('Claude session registration', () => {
		it('should register session origin as auto-initiated', async () => {
			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'new-claude-session-123',
			});

			await runBatch();

			// Should have registered the Claude session as auto-initiated
			expect(mockRegisterSessionOrigin).toHaveBeenCalledWith(
				'/test/path', // session.cwd
				'new-claude-session-123',
				'auto'
			);
		});

		it('should handle session registration error gracefully', async () => {
			mockRegisterSessionOrigin.mockRejectedValue(new Error('Registration failed'));

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			const { result } = setupProcessor();

			// Should not throw even if registration fails
			await act(async () => {
				await result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			expect(mockOnComplete).toHaveBeenCalled();
		});
	});

	describe('document with failed read', () => {
		it('should handle document read returning empty content', async () => {
			// Document read fails (no content)
			mockReadDoc.mockResolvedValue({ success: true, content: '' });

			await runBatch({ config: { documents: [{ filename: 'empty', resetOnCompletion: false }] } });

			// Should not spawn agent for empty document
			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		});

		it('should handle document read failure', async () => {
			mockReadDoc.mockResolvedValue({ success: false });

			await runBatch({
				config: { documents: [{ filename: 'missing', resetOnCompletion: false }] },
			});

			// Should not spawn agent for failed read
			expect(mockOnSpawnAgent).not.toHaveBeenCalled();
		});
	});

	describe('audio feedback edge cases', () => {
		it('should not speak if audio feedback is disabled', async () => {
			const mockSpeak = vi.fn().mockResolvedValue(undefined);
			window.maestro.notification.speak = mockSpeak;

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({ hookProps: { audioFeedbackEnabled: false } });

			expect(mockSpeak).not.toHaveBeenCalled();
		});

		it('should handle speak error gracefully', async () => {
			const mockSpeak = vi.fn().mockRejectedValue(new Error('TTS not available'));
			window.maestro.notification.speak = mockSpeak;

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
				usageStats: {
					inputTokens: 100,
					outputTokens: 200,
					totalCostUsd: 0.01,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					contextWindow: 0,
				},
				response: '**Summary:** Done',
			});

			const { result } = setupProcessor({
				hookProps: { audioFeedbackEnabled: true, audioFeedbackCommand: 'say' },
			});

			// Should not throw even if speak fails
			await act(async () => {
				await result.current.startBatchRun(
					'test-session-id',
					{
						documents: [{ filename: 'tasks', resetOnCompletion: false }],
						prompt: 'Test',
						loopEnabled: false,
					},
					'/test/folder'
				);
			});

			expect(mockOnComplete).toHaveBeenCalled();
		});
	});

	describe('ghPath for PR creation', () => {
		it('should pass ghPath to createPR when specified', async () => {
			mockWorktreeSetup.mockResolvedValue({ success: true });
			mockCreatePR.mockResolvedValue({ success: true, prUrl: 'https://github.com/test/pr/1' });

			mockSingleTaskDoc(2);

			mockOnSpawnAgent.mockResolvedValue({
				success: true,
				agentSessionId: 'test-session',
			});

			await runBatch({
				config: {
					worktree: {
						enabled: true,
						path: '/test/worktree',
						branchName: 'feature-branch',
						createPROnCompletion: true,
						prTargetBranch: 'main',
						ghPath: '/usr/local/bin/gh', // Custom gh path
					},
				},
			});

			// Should have passed ghPath to createPR
			expect(mockCreatePR).toHaveBeenCalledWith(
				expect.any(String),
				'main',
				expect.any(String),
				expect.any(String),
				'/usr/local/bin/gh',
				undefined
			);
		});
	});

	describe('SSH remote session support', () => {
		it('should pass sshRemoteId to readDoc for SSH sessions', async () => {
			const sshSession = createMockSession({
				sshRemoteId: 'ssh-remote-123',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'ssh-remote-123',
				},
			});
			const sessions = [sshSession];

			mockReadDoc.mockResolvedValue({ success: true, content: '- [x] Completed' });

			await runBatch({ sessions, sessionId: 'test-session-id', folder: '/remote/path' });

			// Verify readDoc was called with sshRemoteId
			expect(mockReadDoc).toHaveBeenCalledWith(
				'/remote/path',
				'tasks.md',
				'ssh-remote-123' // sshRemoteId should be passed
			);
		});

		it('should pass sshRemoteId through multiple readDoc calls for SSH sessions', async () => {
			const sshSession = createMockSession({
				sshRemoteId: 'ssh-remote-456',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'ssh-remote-456',
				},
			});
			const sessions = [sshSession];

			// Start with one unchecked task, then return checked after agent run
			mockSingleTaskDoc(2);

			await runBatch({ sessions, sessionId: 'test-session-id', folder: '/remote/path' });

			// Verify all readDoc calls included sshRemoteId
			const readDocCalls = mockReadDoc.mock.calls;
			expect(readDocCalls.length).toBeGreaterThan(0);

			// Every call should have sshRemoteId as the third argument
			for (const call of readDocCalls) {
				expect(call[2]).toBe('ssh-remote-456');
			}
		});

		it('should use sessionSshRemoteConfig.remoteId when sshRemoteId is not set', async () => {
			// This tests the fallback: session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId
			const sshSession = createMockSession({
				sshRemoteId: undefined, // Not set (e.g., terminal-only SSH session)
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'fallback-remote-789',
				},
			});
			const sessions = [sshSession];

			mockReadDoc.mockResolvedValue({ success: true, content: '- [x] Completed' });

			await runBatch({ sessions, sessionId: 'test-session-id', folder: '/remote/path' });

			// Verify readDoc was called with the fallback sshRemoteId
			expect(mockReadDoc).toHaveBeenCalledWith(
				'/remote/path',
				'tasks.md',
				'fallback-remote-789' // Should use sessionSshRemoteConfig.remoteId as fallback
			);
		});

		it('should pass sshRemoteId to worktree operations for SSH sessions', async () => {
			const sshSession = createMockSession({
				sshRemoteId: 'ssh-worktree-remote',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'ssh-worktree-remote',
				},
			});
			const sessions = [sshSession];

			mockSingleTaskDoc();

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: {
					worktree: {
						enabled: true,
						path: '/remote/worktree',
						branchName: 'feature/ssh-test',
					},
				},
				folder: '/remote/folder',
			});

			// Verify worktreeSetup was called with sshRemoteId
			expect(mockWorktreeSetup).toHaveBeenCalledWith(
				'/test/path', // session.cwd
				'/remote/worktree',
				'feature/ssh-test',
				'ssh-worktree-remote', // sshRemoteId should be passed
				undefined // baseBranch not specified in this test
			);
		});

		it('should not pass sshRemoteId for local sessions', async () => {
			// Regular local session without SSH config
			const localSession = createMockSession({
				sshRemoteId: undefined,
				sessionSshRemoteConfig: undefined,
			});
			const sessions = [localSession];

			mockReadDoc.mockResolvedValue({ success: true, content: '- [x] Completed' });

			await runBatch({ sessions, sessionId: 'test-session-id', folder: '/local/path' });

			// Verify readDoc was called without sshRemoteId (undefined)
			expect(mockReadDoc).toHaveBeenCalledWith(
				'/local/path',
				'tasks.md',
				undefined // No sshRemoteId for local sessions
			);
		});

		it('should pass baseBranch through to worktreeSetup (regression: Auto Run silently used main)', async () => {
			// Regression for the bug where the user picked a base branch in
			// the Auto Run worktree picker but the new branch was created
			// from the main repo's HEAD instead. The fix makes baseBranch a
			// first-class arg threaded all the way through to the IPC layer.
			// This is the legacy `config.worktree` path (no worktreeTarget) -
			// covers the WorktreeManager.setupWorktree branch.
			const session = createMockSession({
				sshRemoteId: undefined,
				sessionSshRemoteConfig: undefined,
			});
			const sessions = [session];

			mockReadDoc.mockResolvedValue({ success: true, content: '- [x] Done' });

			await runBatch({
				sessions,
				sessionId: 'test-session-id',
				config: {
					worktree: {
						enabled: true,
						path: '/projects/worktrees/auto-run-rc-0514',
						branchName: 'auto-run-rc-0514',
						baseBranch: 'rc',
					},
				},
				folder: '/local/path',
			});

			expect(mockWorktreeSetup).toHaveBeenCalledWith(
				'/test/path',
				'/projects/worktrees/auto-run-rc-0514',
				'auto-run-rc-0514',
				undefined, // sshRemoteId
				'rc' // baseBranch - must reach IPC, not get dropped
			);
		});
	});

	describe('worktree-dispatched PR creation', () => {
		const runWorktreeDispatched = async (
			opts: {
				parent?: Partial<Session>;
				worktree?: Partial<Session>;
				branch?: string;
				wtPath?: string;
				createPROnCompletion?: boolean;
				includeWorktreeConfig?: boolean;
				config?: Partial<BatchRunConfig>;
				unchecked?: string;
				checked?: string;
			} = {}
		) => {
			const parentId = opts.parent?.id ?? 'parent-session-id';
			const wtId = opts.worktree?.id ?? 'wt-session-id';
			const branch = opts.branch ?? 'feature-branch';
			const wtPath = opts.wtPath ?? `/main/repo/worktrees/${branch}`;
			const createPR = opts.createPROnCompletion ?? true;
			const sessions = [
				createMockSession({
					id: parentId,
					name: 'Parent Agent',
					cwd: '/main/repo',
					...opts.parent,
				}),
				createMockSession({
					id: wtId,
					name: 'WT Agent',
					cwd: wtPath,
					parentSessionId: parentId,
					worktreeBranch: branch,
					...opts.worktree,
				}),
			];
			mockSingleTaskDoc(3, opts.unchecked ?? '- [ ] Task', opts.checked ?? '- [x] Task');
			await runBatch({
				sessions,
				sessionId: wtId,
				config: {
					worktreeTarget: {
						mode: 'create-new',
						newBranchName: branch,
						baseBranch: 'main',
						createPROnCompletion: createPR,
					},
					...(opts.includeWorktreeConfig === false
						? {}
						: {
								worktree: {
									enabled: true,
									path: wtPath,
									branchName: branch,
									createPROnCompletion: createPR,
									prTargetBranch: 'main',
								},
							}),
					...opts.config,
				},
			});
		};

		it('should create PR when worktreeTarget is set with createPROnCompletion', async () => {
			mockCreatePR.mockResolvedValue({
				success: true,
				prUrl: 'https://github.com/test/repo/pull/42',
			});
			await runWorktreeDispatched({
				worktree: { id: 'worktree-session-id', name: 'Worktree Agent' },
			});

			expect(mockCreatePR).toHaveBeenCalledWith(
				'/main/repo/worktrees/feature-branch',
				'main',
				expect.any(String),
				expect.any(String),
				undefined,
				undefined
			);
			expect(mockOnPRResult).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'worktree-session-id',
					success: true,
					prUrl: 'https://github.com/test/repo/pull/42',
				})
			);
		});

		it('should create the PR on the SSH remote for a worktree agent on that remote', async () => {
			const sshCfg = { sessionSshRemoteConfig: { enabled: true, remoteId: 'ssh-remote-123' } };
			mockCreatePR.mockResolvedValue({
				success: true,
				prUrl: 'https://github.com/test/repo/pull/43',
			});
			await runWorktreeDispatched({
				parent: { cwd: '/home/dev/repo', ...sshCfg },
				worktree: { id: 'worktree-session-id', name: 'Worktree Agent', ...sshCfg },
				wtPath: '/home/dev/worktrees/feature-branch',
			});

			expect(mockCreatePR).toHaveBeenCalledWith(
				'/home/dev/worktrees/feature-branch',
				'main',
				expect.any(String),
				expect.any(String),
				undefined,
				'ssh-remote-123'
			);
		});

		it('should resolve mainRepoCwd from parent session for worktree-dispatched runs', async () => {
			mockGetDefaultBranch.mockResolvedValue({ success: true, branch: 'main' });
			await runWorktreeDispatched({
				parent: { cwd: '/projects/main-repo' },
				branch: 'my-feature',
				wtPath: '/projects/main-repo/worktrees/my-feature',
				config: {
					worktreeTarget: {
						mode: 'existing-closed',
						worktreePath: '/projects/main-repo/worktrees/my-feature',
						createPROnCompletion: true,
					},
					worktree: {
						enabled: true,
						path: '/projects/main-repo/worktrees/my-feature',
						branchName: 'my-feature',
						createPROnCompletion: true,
					},
				},
			});

			expect(mockCreatePR).toHaveBeenCalled();
			expect(mockCreatePR.mock.calls[0][0]).toBe('/projects/main-repo/worktrees/my-feature');
		});

		it('should not create PR when worktreeTarget is set but createPROnCompletion is false', async () => {
			await runWorktreeDispatched({
				branch: 'feat',
				createPROnCompletion: false,
				includeWorktreeConfig: false,
			});
			expect(mockCreatePR).not.toHaveBeenCalled();
		});

		it('should use worktreeBranch from session when available', async () => {
			await runWorktreeDispatched({
				parent: { id: 'parent-id' },
				worktree: { id: 'wt-id', worktreeBranch: 'my-branch-from-session' },
				branch: 'config-branch-name',
				wtPath: '/main/repo/worktrees/my-branch',
			});
			expect(mockCreatePR).toHaveBeenCalled();
		});

		it('should skip setupWorktree when worktreeTarget is set (worktree already created)', async () => {
			await runWorktreeDispatched({
				branch: 'auto-run-branch',
				createPROnCompletion: false,
				config: {
					worktree: {
						enabled: true,
						path: '/main/repo/worktrees/auto-run-branch',
						branchName: 'auto-run-branch',
					},
				},
			});
			expect(mockWorktreeSetup).not.toHaveBeenCalled();
		});

		it('should fire "Auto Run Started" toast notification when batch starts with worktreeTarget', async () => {
			await runWorktreeDispatched({
				branch: 'feature',
				createPROnCompletion: false,
				includeWorktreeConfig: false,
				unchecked: '- [ ] Task 1\n- [ ] Task 2',
				checked: '- [x] Task 1\n- [x] Task 2',
			});

			expect(mockNotifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'info',
					title: 'Auto Run Started',
					sessionId: 'wt-session-id',
				})
			);
			const toastCall = mockNotifyToast.mock.calls.find(
				(call: unknown[]) => (call[0] as { title?: string })?.title === 'Auto Run Started'
			);
			expect(toastCall).toBeDefined();
			expect((toastCall![0] as { message: string }).message).toMatch(
				/\d+ tasks? across \d+ documents?/
			);
		});

		it('should add history entry with PR URL on successful PR creation', async () => {
			mockCreatePR.mockResolvedValue({
				success: true,
				prUrl: 'https://github.com/test/repo/pull/99',
			});
			await runWorktreeDispatched({ branch: 'pr-branch' });

			expect(mockOnAddHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'AUTO',
					summary: expect.stringContaining('https://github.com/test/repo/pull/99'),
					sessionId: 'wt-session-id',
					success: true,
				})
			);
			const prHistoryCall = mockOnAddHistoryEntry.mock.calls.find((call: unknown[]) =>
				(call[0] as { summary?: string }).summary?.includes('PR created')
			);
			expect(prHistoryCall).toBeDefined();
			const prEntry = prHistoryCall![0] as { fullResponse: string };
			expect(prEntry.fullResponse).toContain('Pull Request Created');
			expect(prEntry.fullResponse).toContain('pr-branch');
			expect(prEntry.fullResponse).toContain('https://github.com/test/repo/pull/99');
		});

		it('should add history entry with error on failed PR creation', async () => {
			// A failed push reports its whole pre-push log as the error. Only the
			// first line belongs in the summary; the rest stays in fullResponse.
			mockCreatePR.mockResolvedValue({
				success: false,
				error: 'gh: not authenticated\n$ prettier --check .\nChecking formatting...',
			});
			await runWorktreeDispatched({ branch: 'fail-branch' });

			expect(mockOnAddHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'AUTO',
					summary: expect.stringContaining('PR creation failed'),
					sessionId: 'wt-session-id',
					success: false,
				})
			);
			const prHistoryCall = mockOnAddHistoryEntry.mock.calls.find((call: unknown[]) =>
				(call[0] as { summary?: string }).summary?.includes('PR creation failed')
			);
			expect(prHistoryCall).toBeDefined();
			const prEntry = prHistoryCall![0] as { fullResponse: string; summary: string };
			expect(prEntry.fullResponse).toContain('Pull Request Creation Failed');
			expect(prEntry.fullResponse).toContain('gh: not authenticated');
			expect(prEntry.fullResponse).toContain('Checking formatting...');
			expect(prEntry.summary).toBe('PR creation failed: gh: not authenticated');
		});
	});

	describe('per-run model/effort override', () => {
		// The override lives on the BatchRunConfig and has to survive the
		// startBatchRun -> useBatchRunner -> useDocumentProcessor delegation chain
		// to reach onSpawnAgent as the 4th argument.
		const startRun = async (
			extraConfig: Partial<{ model: string; effort: string; ignoreModelHints: boolean }>,
			content = '- [ ] Task'
		): Promise<void> => {
			mockReadDoc.mockResolvedValue({ success: true, content });
			await runBatch({ session: { toolType: 'claude-code' }, config: extraConfig });
		};

		// Every task spawn carries its run's id so a dispatch it makes reports back.
		const AUTO_RUN_ID = expect.stringMatching(/^autorun-/);
		// And the signal a force-end aborts, so the run is never stuck on a turn that never settles.
		const ABORT_SIGNAL = expect.any(AbortSignal);

		it('forwards config.model and config.effort to onSpawnAgent', async () => {
			await startRun({ model: 'opus', effort: 'high' });

			expect(mockOnSpawnAgent).toHaveBeenCalledWith('test-session-id', 'Test', undefined, {
				autoRunId: AUTO_RUN_ID,
				abortSignal: ABORT_SIGNAL,
				modelOverride: 'opus',
				effortOverride: 'high',
			});
		});

		it('forwards only the field that was set', async () => {
			await startRun({ model: 'opus' });

			expect(mockOnSpawnAgent).toHaveBeenCalledWith('test-session-id', 'Test', undefined, {
				autoRunId: AUTO_RUN_ID,
				abortSignal: ABORT_SIGNAL,
				modelOverride: 'opus',
			});
		});

		it('lets a document marker win over the run model by default', async () => {
			await startRun({ model: 'sonnet' }, '<!-- MAESTRO:MODEL tier="high" -->\n\n- [ ] Task');

			expect(mockOnSpawnAgent).toHaveBeenCalledWith('test-session-id', 'Test', undefined, {
				autoRunId: AUTO_RUN_ID,
				abortSignal: ABORT_SIGNAL,
				modelOverride: 'opus',
				effortOverride: undefined,
			});
		});

		it('runs at the run model when ignoreModelHints is set, whatever the document asks', async () => {
			await startRun(
				{ model: 'sonnet', ignoreModelHints: true },
				'<!-- MAESTRO:MODEL tier="high" effort="high" -->\n\n- [ ] Task'
			);

			expect(mockOnSpawnAgent).toHaveBeenCalledWith('test-session-id', 'Test', undefined, {
				autoRunId: AUTO_RUN_ID,
				abortSignal: ABORT_SIGNAL,
				modelOverride: 'sonnet',
				effortOverride: undefined,
			});
		});

		it('falls back to the agent settings when hints are ignored and no model was picked', async () => {
			await startRun(
				{ ignoreModelHints: true },
				'<!-- MAESTRO:MODEL tier="high" -->\n\n- [ ] Task'
			);

			expect(mockOnSpawnAgent).toHaveBeenCalledWith('test-session-id', 'Test', undefined, {
				autoRunId: AUTO_RUN_ID,
				abortSignal: ABORT_SIGNAL,
				modelOverride: undefined,
				effortOverride: undefined,
			});
		});

		it('resolves both axes to undefined when the config omits them', async () => {
			await startRun({});

			// The document processor always resolves a turn-settings object now (it
			// has to, to carry a document's model hint), so the 4th argument is
			// present but empty on both axes. That is what "no override" looks like:
			// the spawn falls through to the agent's own configured values.
			expect(mockOnSpawnAgent).toHaveBeenCalledWith('test-session-id', 'Test', undefined, {
				autoRunId: AUTO_RUN_ID,
				abortSignal: ABORT_SIGNAL,
				modelOverride: undefined,
				effortOverride: undefined,
			});
		});
	});
});
