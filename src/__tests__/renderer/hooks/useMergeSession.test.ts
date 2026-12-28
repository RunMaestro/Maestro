import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor, cleanup } from '@testing-library/react';
import {
	useMergeSession,
	useMergeSessionWithSessions,
	type MergeSessionRequest,
	__resetMergeInProgress,
} from '../../../renderer/hooks/agent/useMergeSession';
import type { Session, AITab, LogEntry, ToolType } from '../../../renderer/types';
import { createMockAITab } from '../../helpers/mockTab';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import type { MergeOptions } from '../../../renderer/components/MergeSessionModal';
import * as contextGroomer from '../../../renderer/services/contextGroomer';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useOperationStore } from '../../../renderer/stores/operationStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { SetStateAction } from 'react';
import type { MergeRequest } from '../../../renderer/types/contextMerge';

// Mock the context grooming service
vi.mock('../../../renderer/services/contextGroomer', async () => {
	const actual = await vi.importActual('../../../renderer/services/contextGroomer');
	return {
		...actual,
		contextGroomingService: {
			groomContexts: vi.fn(),
			cancelGrooming: vi.fn(),
			isGroomingActive: vi.fn(() => false),
		},
	};
});

// Mock extractTabContext; the injection formatter stays real so the merge-into-tab
// cases below exercise what actually reaches the target agent.
vi.mock('../../../renderer/utils/contextExtractor', async () => ({
	...(await vi.importActual<typeof import('../../../renderer/utils/contextExtractor')>(
		'../../../renderer/utils/contextExtractor'
	)),
	extractTabContext: vi.fn((tab, name, session) => ({
		type: 'tab',
		sessionId: session.id,
		tabId: tab.id,
		projectRoot: session.projectRoot,
		name: `${name} / ${tab.name || 'Tab'}`,
		logs: tab.logs,
		agentType: tab.pendingTranslation ?? tab.tabProvider ?? session.toolType,
	})),
}));

// Mock createMergedSession
vi.mock('../../../renderer/utils/tabHelpers', () => ({
	createMergedSession: vi.fn(({ name, projectRoot, toolType, mergedLogs }) => ({
		session: {
			id: 'new-merged-session-id',
			name,
			projectRoot,
			toolType,
			state: 'idle',
			cwd: projectRoot,
			fullPath: projectRoot,
			aiTabs: [
				{
					id: 'merged-tab-id',
					name: null,
					logs: mergedLogs,
					inputValue: '',
					stagedImages: [],
					createdAt: Date.now(),
					state: 'idle',
				},
			],
			activeTabId: 'merged-tab-id',
			shellLogs: [],
			workLog: [],
			contextUsage: 0,
			inputMode: 'ai',
			isGitRepo: false,
			aiLogs: [],
			aiPid: 0,
			terminalPid: 0,
			port: 0,
			isLive: false,
			changedFiles: [],
			fileTree: [],
			fileExplorerExpanded: [],
			fileExplorerScrollPos: 0,
			activeTimeMs: 0,
			executionQueue: [],
			closedTabHistory: [],
		},
		tabId: 'merged-tab-id',
	})),
	getActiveTab: vi.fn((session) => session.aiTabs?.[0] || null),
}));

// Create a mock tab with logs (positional signature thin wrapper over shared factory)
function createMockTab(id: string, logs: LogEntry[] = [], name?: string): AITab {
	return createMockAITab({
		id,
		name: name || `Tab ${id}`,
		agentSessionId: `session-${id}`,
		logs,
		saveToHistory: true,
	});
}

// Thin wrapper: positional signature is preserved for test readability.
// Pre-populates a tab with hello/hi logs so merge tests have content.
function createMockSession(
	id: string,
	toolType: ToolType = 'claude-code',
	state: 'idle' | 'busy' | 'error' | 'connecting' = 'idle',
	tabs?: AITab[]
): Session {
	const defaultTab = createMockTab('tab-1', [
		{ id: 'log-1', timestamp: Date.now(), source: 'user', text: 'Hello from source' },
		{ id: 'log-2', timestamp: Date.now() + 100, source: 'ai', text: 'Hi! How can I help you?' },
	]);
	const resolvedTabs = tabs || [defaultTab];
	return baseCreateMockSession({
		id,
		name: `Session ${id}`,
		toolType,
		state,
		aiTabs: resolvedTabs,
		activeTabId: resolvedTabs[0].id,
	});
}

describe('useMergeSession', () => {
	it.each([false, true])(
		'grooms on the source agent, whatever the target tab runs (new agent: %s)',
		async (createNewSession) => {
			const sourceSession = createMockSession('source', 'claude-code');
			sourceSession.aiTabs[0].tabProvider = 'opencode';
			const targetSession = createMockSession('target', 'opencode');
			targetSession.aiTabs[0].tabProvider = 'codex';
			const { result } = renderHook(() => useMergeSession());
			await act(async () => {
				await result.current.startMerge({
					sourceSession,
					sourceTabId: 'tab-1',
					targetSession,
					targetTabId: 'tab-1',
					options: { groomContext: true, createNewSession, preserveTimestamps: true },
				});
			});
			expect(contextGroomer.contextGroomingService.groomContexts).toHaveBeenCalledWith(
				expect.objectContaining({ targetAgent: 'claude-code' }),
				expect.any(Function)
			);
			if (createNewSession) {
				const { createMergedSession } = await import('../../../renderer/utils/tabHelpers');
				expect(createMergedSession).toHaveBeenCalledWith(
					expect.objectContaining({ toolType: 'claude-code' })
				);
			}
		}
	);

	beforeEach(() => {
		vi.clearAllMocks();

		// Default mock for successful grooming
		vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockResolvedValue({
			groomedLogs: [
				{
					id: 'groomed-1',
					timestamp: Date.now(),
					source: 'ai',
					text: 'Consolidated context summary',
				},
			],
			tokensSaved: 100,
			success: true,
		});
	});

	afterEach(() => {
		cleanup();
		// Reset global merge flag between tests
		__resetMergeInProgress?.();
	});

	describe('initial state', () => {
		it('starts in idle state', () => {
			const { result } = renderHook(() => useMergeSession());

			expect(result.current.mergeState).toBe('idle');
			expect(result.current.progress).toBeNull();
			expect(result.current.error).toBeNull();
		});

		it('provides startMerge, cancelMerge, and reset functions', () => {
			const { result } = renderHook(() => useMergeSession());

			expect(typeof result.current.startMerge).toBe('function');
			expect(typeof result.current.cancelMerge).toBe('function');
			expect(typeof result.current.reset).toBe('function');
		});
	});

	describe('merging two tabs from same session', () => {
		it('successfully merges two tabs from the same session', async () => {
			// Pass activeTabId to track per-tab state
			const { result } = renderHook(() => useMergeSession('tab-1'));

			// Create a session with two tabs
			const tab1 = createMockTab('tab-1', [
				{ id: 'log-1', timestamp: Date.now(), source: 'user', text: 'First conversation' },
			]);
			const tab2 = createMockTab('tab-2', [
				{ id: 'log-2', timestamp: Date.now() + 1000, source: 'user', text: 'Second conversation' },
			]);
			const session = createMockSession('session-1', 'claude-code', 'idle', [tab1, tab2]);

			const request: MergeSessionRequest = {
				sourceSession: session,
				sourceTabId: 'tab-1',
				targetSession: session,
				targetTabId: 'tab-2',
				options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
			};

			let mergeResult;
			await act(async () => {
				mergeResult = await result.current.startMerge(request);
			});

			expect(mergeResult.success).toBe(true);
			expect(mergeResult.newSessionId).toBeDefined();
			expect(result.current.mergeState).toBe('complete');
		});

		it('generates correct name for same-session merge', async () => {
			const { result } = renderHook(() => useMergeSession());

			const tab1 = createMockTab('tab-1', [
				{ id: 'log-1', timestamp: Date.now(), source: 'user', text: 'Hello' },
			]);
			const tab2 = createMockTab('tab-2', [
				{ id: 'log-2', timestamp: Date.now(), source: 'ai', text: 'Hi' },
			]);
			const session = createMockSession('session-1', 'claude-code', 'idle', [tab1, tab2]);
			session.name = 'My Project';

			await act(async () => {
				await result.current.startMerge({
					sourceSession: session,
					sourceTabId: 'tab-1',
					targetSession: session,
					targetTabId: 'tab-2',
					options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
				});
			});

			const { createMergedSession } = await import('../../../renderer/utils/tabHelpers');
			expect(createMergedSession).toHaveBeenCalledWith(
				expect.objectContaining({
					name: expect.stringContaining('Merged'),
				})
			);
		});
	});

	describe('merging tabs from different sessions', () => {
		it('successfully merges tabs from different sessions', async () => {
			// Pass activeTabId to track per-tab state
			const { result } = renderHook(() => useMergeSession('tab-1'));

			const sourceSession = createMockSession('source-1', 'claude-code');
			sourceSession.name = 'Source Project';

			const targetSession = createMockSession('target-1', 'claude-code');
			targetSession.name = 'Target Project';

			const request: MergeSessionRequest = {
				sourceSession,
				sourceTabId: 'tab-1',
				targetSession,
				targetTabId: 'tab-1',
				options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
			};

			let mergeResult;
			await act(async () => {
				mergeResult = await result.current.startMerge(request);
			});

			expect(mergeResult.success).toBe(true);
			expect(result.current.mergeState).toBe('complete');
		});

		it('generates combined name for cross-session merge', async () => {
			const { result } = renderHook(() => useMergeSession());

			const sourceSession = createMockSession('source-1');
			sourceSession.name = 'Project A';
			const targetSession = createMockSession('target-1');
			targetSession.name = 'Project B';

			await act(async () => {
				await result.current.startMerge({
					sourceSession,
					sourceTabId: 'tab-1',
					targetSession,
					targetTabId: 'tab-1',
					options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
				});
			});

			const { createMergedSession } = await import('../../../renderer/utils/tabHelpers');
			expect(createMergedSession).toHaveBeenCalledWith(
				expect.objectContaining({
					name: expect.stringMatching(/Merged.*Project A.*Project B|Merged.*Project B.*Project A/),
				})
			);
		});
	});

	describe('merging very large contexts (10k+ tokens)', () => {
		it('completes merge successfully for large contexts', async () => {
			// Note: The actual warning check happens at the implementation level
			// with estimateTokensFromLogs which uses tab.logs directly
			// Since our mock abstracts this, we just verify the merge completes

			// Pass activeTabId to track per-tab state
			const { result } = renderHook(() => useMergeSession('tab-1'));

			// Create tabs with significant content
			const sourceTab = createMockTab('tab-1', [
				{ id: 'log-1', timestamp: Date.now(), source: 'user', text: 'A'.repeat(5000) },
				{ id: 'log-2', timestamp: Date.now() + 100, source: 'ai', text: 'B'.repeat(5000) },
			]);
			const targetTab = createMockTab('tab-2', [
				{ id: 'log-3', timestamp: Date.now() + 200, source: 'user', text: 'C'.repeat(5000) },
			]);

			const sourceSession = createMockSession('source', 'claude-code', 'idle', [sourceTab]);
			const targetSession = createMockSession('target', 'claude-code', 'idle', [targetTab]);

			await act(async () => {
				await result.current.startMerge({
					sourceSession,
					sourceTabId: 'tab-1',
					targetSession,
					targetTabId: 'tab-2',
					options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
				});
			});

			// Large context merges should still complete successfully
			expect(result.current.mergeState).toBe('complete');
		});
	});

	describe('edge cases', () => {
		describe('self-merge attempt', () => {
			it('rejects merging a tab with itself', async () => {
				// Pass activeTabId to track per-tab state
				const { result } = renderHook(() => useMergeSession('tab-1'));

				const session = createMockSession('session-1');

				let mergeResult;
				await act(async () => {
					mergeResult = await result.current.startMerge({
						sourceSession: session,
						sourceTabId: 'tab-1',
						targetSession: session,
						targetTabId: 'tab-1', // Same as source
						options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
					});
				});

				expect(mergeResult.success).toBe(false);
				expect(mergeResult.error).toBe('Cannot merge a tab with itself');
				expect(result.current.mergeState).toBe('error');
			});
		});

		describe('empty context source', () => {
			it('rejects merging when source tab has no logs', async () => {
				// Pass activeTabId to track per-tab state
				const { result } = renderHook(() => useMergeSession('empty-tab'));

				const emptyTab = createMockTab('empty-tab', []); // No logs
				const sourceSession = createMockSession('source', 'claude-code', 'idle', [emptyTab]);
				const targetSession = createMockSession('target');

				let mergeResult;
				await act(async () => {
					mergeResult = await result.current.startMerge({
						sourceSession,
						sourceTabId: 'empty-tab',
						targetSession,
						targetTabId: 'tab-1',
						options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
					});
				});

				expect(mergeResult.success).toBe(false);
				expect(mergeResult.error).toContain('Cannot merge empty context');
				expect(result.current.mergeState).toBe('error');
			});

			it('allows merging into empty target tab (copies source context)', async () => {
				const consoleSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

				const { result } = renderHook(() => useMergeSession());

				const emptyTab = createMockTab('empty-tab', []);
				const sourceSession = createMockSession('source');
				const targetSession = createMockSession('target', 'claude-code', 'idle', [emptyTab]);

				let mergeResult;
				await act(async () => {
					mergeResult = await result.current.startMerge({
						sourceSession,
						sourceTabId: 'tab-1',
						targetSession,
						targetTabId: 'empty-tab',
						options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
					});
				});

				expect(mergeResult.success).toBe(true);
				expect(consoleSpy).toHaveBeenCalledWith(
					expect.stringContaining('Merging into empty target tab')
				);

				consoleSpy.mockRestore();
			});
		});

		describe('source/target tab not found', () => {
			it('returns error when source tab is not found', async () => {
				const { result } = renderHook(() => useMergeSession());

				const session = createMockSession('session-1');

				let mergeResult;
				await act(async () => {
					mergeResult = await result.current.startMerge({
						sourceSession: session,
						sourceTabId: 'non-existent-tab',
						targetSession: session,
						targetTabId: 'tab-1',
						options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
					});
				});

				expect(mergeResult.success).toBe(false);
				expect(mergeResult.error).toBe('Source tab not found');
			});

			it('returns error when target tab is not found', async () => {
				const { result } = renderHook(() => useMergeSession());

				const sourceSession = createMockSession('source');
				const targetSession = createMockSession('target');

				let mergeResult;
				await act(async () => {
					mergeResult = await result.current.startMerge({
						sourceSession,
						sourceTabId: 'tab-1',
						targetSession,
						targetTabId: 'non-existent-tab',
						options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
					});
				});

				expect(mergeResult.success).toBe(false);
				expect(mergeResult.error).toBe('Target tab not found');
			});
		});

		describe('concurrent merge operations', () => {
			it('rejects concurrent merge requests', async () => {
				// Create a slow grooming operation
				vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockImplementation(
					() =>
						new Promise((resolve) =>
							setTimeout(
								() =>
									resolve({
										groomedLogs: [{ id: 'log', timestamp: Date.now(), source: 'ai', text: 'Done' }],
										tokensSaved: 10,
										success: true,
									}),
								200
							)
						)
				);

				const { result } = renderHook(() => useMergeSession());

				const sourceSession = createMockSession('source');
				const targetSession = createMockSession('target');

				// Start first merge without awaiting
				const firstMerge = result.current.startMerge({
					sourceSession,
					sourceTabId: 'tab-1',
					targetSession,
					targetTabId: 'tab-1',
					options: { groomContext: true, createNewSession: true, preserveTimestamps: true },
				});

				// Try to start second merge immediately
				let secondResult;
				await act(async () => {
					secondResult = await result.current.startMerge({
						sourceSession,
						sourceTabId: 'tab-1',
						targetSession,
						targetTabId: 'tab-1',
						options: { groomContext: true, createNewSession: true, preserveTimestamps: true },
					});
				});

				expect(secondResult.success).toBe(false);
				expect(secondResult.error).toContain('already in progress');

				// Wait for first merge to complete to clean up
				await act(async () => {
					await firstMerge;
				});
			});
		});
	});

	describe('grooming context', () => {
		it('uses AI grooming when groomContext is true', async () => {
			const { result } = renderHook(() => useMergeSession());

			const sourceSession = createMockSession('source');
			const targetSession = createMockSession('target');

			await act(async () => {
				await result.current.startMerge({
					sourceSession,
					sourceTabId: 'tab-1',
					targetSession,
					targetTabId: 'tab-1',
					options: { groomContext: true, createNewSession: true, preserveTimestamps: true },
				});
			});

			expect(contextGroomer.contextGroomingService.groomContexts).toHaveBeenCalled();
		});

		it('skips grooming when groomContext is false', async () => {
			const { result } = renderHook(() => useMergeSession());

			const sourceSession = createMockSession('source');
			const targetSession = createMockSession('target');

			await act(async () => {
				await result.current.startMerge({
					sourceSession,
					sourceTabId: 'tab-1',
					targetSession,
					targetTabId: 'tab-1',
					options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
				});
			});

			expect(contextGroomer.contextGroomingService.groomContexts).not.toHaveBeenCalled();
		});

		it('handles grooming failure gracefully', async () => {
			vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockResolvedValue({
				groomedLogs: [],
				tokensSaved: 0,
				success: false,
				error: 'Grooming timeout',
			});

			// Pass activeTabId to track per-tab state
			const { result } = renderHook(() => useMergeSession('tab-1'));

			const sourceSession = createMockSession('source');
			const targetSession = createMockSession('target');

			let mergeResult;
			await act(async () => {
				mergeResult = await result.current.startMerge({
					sourceSession,
					sourceTabId: 'tab-1',
					targetSession,
					targetTabId: 'tab-1',
					options: { groomContext: true, createNewSession: true, preserveTimestamps: true },
				});
			});

			expect(mergeResult.success).toBe(false);
			expect(mergeResult.error).toBe('Grooming timeout');
			expect(result.current.mergeState).toBe('error');
		});
	});

	describe('cancelMerge', () => {
		it('cancels an active merge operation', async () => {
			// Set up slow grooming
			vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockImplementation(
				() =>
					new Promise((resolve) =>
						setTimeout(
							() =>
								resolve({
									groomedLogs: [],
									tokensSaved: 0,
									success: true,
								}),
							1000
						)
					)
			);

			// Pass activeTabId to track per-tab state
			const { result } = renderHook(() => useMergeSession('tab-1'));

			const sourceSession = createMockSession('source');
			const targetSession = createMockSession('target');

			// Start merge without awaiting
			const mergePromise = result.current.startMerge({
				sourceSession,
				sourceTabId: 'tab-1',
				targetSession,
				targetTabId: 'tab-1',
				options: { groomContext: true, createNewSession: true, preserveTimestamps: true },
			});

			// Cancel immediately - clears all state back to idle
			act(() => {
				result.current.cancelMerge();
			});

			// Cancellation clears state entirely (no error shown - just returns to idle)
			expect(result.current.mergeState).toBe('idle');
			expect(result.current.error).toBeNull();
			expect(contextGroomer.contextGroomingService.cancelGrooming).toHaveBeenCalled();
		});
	});

	describe('reset', () => {
		it('resets state to idle', async () => {
			const { result } = renderHook(() => useMergeSession());

			const sourceSession = createMockSession('source');
			const targetSession = createMockSession('target');

			// First do a merge
			await act(async () => {
				await result.current.startMerge({
					sourceSession,
					sourceTabId: 'tab-1',
					targetSession,
					targetTabId: 'tab-1',
					options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
				});
			});

			// Reset
			act(() => {
				result.current.reset();
			});

			// Verify reset happened
			expect(result.current.mergeState).toBe('idle');
			expect(result.current.progress).toBeNull();
			expect(result.current.error).toBeNull();
		});
	});

	describe('progress updates', () => {
		it('calls grooming service with progress callback when grooming enabled', async () => {
			const { result } = renderHook(() => useMergeSession());

			const sourceSession = createMockSession('source');
			const targetSession = createMockSession('target');

			await act(async () => {
				await result.current.startMerge({
					sourceSession,
					sourceTabId: 'tab-1',
					targetSession,
					targetTabId: 'tab-1',
					options: { groomContext: true, createNewSession: true, preserveTimestamps: true },
				});
			});

			// Verify grooming service was called with a progress callback
			expect(contextGroomer.contextGroomingService.groomContexts).toHaveBeenCalledWith(
				expect.any(Object),
				expect.any(Function)
			);
		});
	});

	describe('preserveTimestamps option', () => {
		it('passes preserveTimestamps option to merge operation', async () => {
			const { result } = renderHook(() => useMergeSession());

			// Create tabs with specific timestamps
			const olderLog = { id: 'old', timestamp: 1000, source: 'user' as const, text: 'First' };
			const newerLog = { id: 'new', timestamp: 2000, source: 'ai' as const, text: 'Second' };

			const sourceTab = createMockTab('source-tab', [newerLog]); // Newer log
			const targetTab = createMockTab('target-tab', [olderLog]); // Older log

			const sourceSession = createMockSession('source', 'claude-code', 'idle', [sourceTab]);
			const targetSession = createMockSession('target', 'claude-code', 'idle', [targetTab]);

			let mergeResult;
			await act(async () => {
				mergeResult = await result.current.startMerge({
					sourceSession,
					sourceTabId: 'source-tab',
					targetSession,
					targetTabId: 'target-tab',
					options: { groomContext: false, createNewSession: true, preserveTimestamps: true },
				});
			});

			// Merge should succeed with preserveTimestamps option
			expect(mergeResult.success).toBe(true);
			// Note: Full timestamp sorting behavior is tested in integration tests
			// The hook correctly passes the option to the merge logic
		});
	});
});

// useMergeSessionWithSessions is where merged context reaches another agent:
// the merge-into-tab injection and the new merged agent. These cases cover it
// for Grok sources with the REAL injection formatter (only extractTabContext
// is mocked above), so content loss, duplicate context, account confusion and
// window overflow are visible here rather than only in the formatter's suite.
describe('useMergeSessionWithSessions: Grok carry-over', () => {
	let sessions: Session[];
	const setSessions = vi.fn((update: SetStateAction<Session[]>) => {
		sessions = typeof update === 'function' ? update(sessions) : update;
	});

	function grokSource(logs: LogEntry[]): Session {
		const tab = createMockTab('grok-tab', logs, 'Grok work');
		return {
			...createMockSession('grok-source', 'grok', 'idle', [tab]),
			name: 'Grok Source',
			cwd: '/work/source',
			projectRoot: '/work/source',
			customEnvVars: { GROK_HOME: '/accounts/source-home' },
			customModel: 'grok-source-model',
			sshRemoteId: 'remote-source',
		};
	}

	function target(
		toolType: ToolType,
		tab: Partial<AITab> = {},
		session: Partial<Session> = {}
	): Session {
		const targetTab = {
			...createMockTab('target-tab', [
				{ id: 't-1', timestamp: 1, source: 'user', text: 'TARGET_OWN_HISTORY' },
			]),
			...tab,
		};
		return {
			...createMockSession('target', toolType, 'idle', [targetTab]),
			name: 'Target',
			cwd: '/work/target',
			projectRoot: '/work/target',
			...session,
		};
	}

	function render() {
		return renderHook(() => useMergeSessionWithSessions({ setSessions, activeTabId: 'grok-tab' }));
	}

	function injectedTab(): AITab {
		return sessions.find((s) => s.id === 'target')!.aiTabs.find((t) => t.id === 'target-tab')!;
	}

	const intoTab: MergeOptions = {
		groomContext: false,
		createNewSession: false,
		preserveTimestamps: false,
	};

	beforeEach(() => {
		vi.clearAllMocks();
		sessions = [];
	});

	afterEach(() => {
		cleanup();
		__resetMergeInProgress?.();
		useSessionStore.setState({ sessions: [] });
	});

	function seed(...all: Session[]) {
		sessions = all;
		useSessionStore.setState({ sessions: all });
	}

	it.each(['local', 'ssh', 'hosted'] as const)(
		'merges into an existing tab of a %s agent the same way: one note, the context for its next turn',
		async (mode) => {
			useSettingsStore.setState({ federationHostedAgents: mode === 'hosted' });
			try {
				const source = grokSource([
					{ id: 's-1', timestamp: 1, source: 'user', text: 'SOURCE_QUESTION' },
				]);
				seed(
					source,
					target(
						'claude-code',
						{},
						{
							...(mode === 'local'
								? {}
								: { sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } }),
							...(mode === 'hosted' ? { liftedTo: { peer: 'box', agentId: 'h1', at: 1 } } : {}),
						}
					)
				);
				const { result } = render();
				let merge;
				await act(async () => {
					merge = await result.current.executeMerge(
						source,
						'grok-tab',
						'target',
						'target-tab',
						intoTab
					);
				});
				expect(merge).toMatchObject({ success: true });
				// The send that follows routes it: spawn here or over SSH, or hand it to the host
				// ahead of the message (`sendHostedTurn()`).
				const tab = injectedTab();
				expect(tab.pendingMergedContext).toContain('User: SOURCE_QUESTION');
				expect(tab.autoSendOnActivate).toBe(true);
				expect(tab.inputValue).toContain('merging context from another session ("Grok Source")');
				expect(tab.logs.map((log) => log.text)).toEqual([
					'TARGET_OWN_HISTORY',
					'Context merged from "Grok Source".',
				]);
			} finally {
				useSettingsStore.setState({ federationHostedAgents: false });
			}
		}
	);

	it('injects only the ordered Grok source, labelled by provider and cwd, without account identity', async () => {
		const source = grokSource([
			{ id: 's-1', timestamp: Number.NaN, source: 'user', text: 'SOURCE_QUESTION' },
			{ id: 's-2', timestamp: Number.NaN, source: 'system', text: 'MAESTRO_NOTICE resumed' },
			{ id: 's-3', timestamp: Number.NaN, source: 'thinking', text: 'HIDDEN_REASONING' },
			{
				id: 's-4',
				timestamp: Number.NaN,
				source: 'tool',
				text: 'read_file a.ts',
				metadata: { toolState: { status: 'completed', output: 'TOOL_EVIDENCE' } },
			},
			{ id: 's-5', timestamp: Number.NaN, source: 'ai', text: 'SOURCE_ANSWER' },
		]);
		seed(source, target('claude-code'));
		const { result } = render();
		let merge;
		await act(async () => {
			merge = await result.current.executeMerge(
				source,
				'grok-tab',
				'target',
				'target-tab',
				intoTab
			);
		});
		expect(merge).toMatchObject({ success: true });
		const pending = injectedTab().pendingMergedContext!;
		expect(pending.split('\n\n')[0]).toBe(
			'Additional context from another agent (Grok Source; Grok CLI; working directory /work/source):'
		);
		// Order and roles survive; tools stay tool evidence.
		const order = [
			'User: SOURCE_QUESTION',
			'Tool call, completed',
			'Result: TOOL_EVIDENCE',
			'Assistant: SOURCE_ANSWER',
		];
		const positions = order.map((needle) => pending.indexOf(needle));
		expect(positions.every((p) => p >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		// No duplicate context: the target's own history is not pasted back into it.
		expect(pending).not.toContain('TARGET_OWN_HISTORY');
		expect(pending.split('SOURCE_QUESTION')).toHaveLength(2);
		// Notices and hidden reasoning stay out; so does the source account.
		for (const leaked of [
			'MAESTRO_NOTICE',
			'HIDDEN_REASONING',
			'/accounts/source-home',
			'GROK_HOME',
			'remote-source',
		])
			expect(pending).not.toContain(leaked);
		// The target keeps its own history and gets one visible merge note.
		expect(injectedTab().logs.map((log) => log.text)).toEqual([
			'TARGET_OWN_HISTORY',
			'Context merged from "Grok Source".',
		]);
	});

	describe('bounds the injection by the target model window', () => {
		// ~150k tokens of Grok history (600 entries of 1,000 characters).
		const longHistory = Array.from({ length: 600 }, (_, i) => ({
			id: `long-${i}`,
			timestamp: Number.NaN,
			source: (i % 2 ? 'ai' : 'user') as LogEntry['source'],
			text: `entry-${String(i).padStart(3, '0')} ${'h'.repeat(990)}`,
		}));

		it.each([
			{
				label: 'Claude with a provider-reported 200k window',
				target: () =>
					target('claude-code', {
						usageStats: {
							contextWindow: 200_000,
							contextWindowResolved: true,
						} as AITab['usageStats'],
					}),
				budget: 100_000,
				disclosure: "Earlier entries were left out to fit this agent's context window.",
			},
			{
				label: 'Grok with a user-edited 16k window',
				target: () =>
					target('grok', {}, { customContextWindow: 16_000, contextWindowSource: 'user-edited' }),
				budget: 8_000,
				disclosure: "Earlier entries were left out to fit this agent's context window.",
			},
			{
				label: 'Grok with no known window',
				target: () => target('grok'),
				budget: 100_000,
				disclosure:
					"Earlier entries were left out to fit a conservative bound; this agent's context window is unknown.",
			},
		])('$label', async ({ target: makeTarget, budget, disclosure }) => {
			const source = grokSource(longHistory);
			seed(source, makeTarget());
			const { result } = render();
			await act(async () => {
				await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', intoTab);
			});
			const pending = injectedTab().pendingMergedContext!;
			expect(pending).toContain(disclosure);
			// Within the budget plus the fixed header, never the whole 150k history.
			expect(Math.ceil(pending.length / 4)).toBeLessThanOrEqual(budget + 200);
			// The newest entry always survives; the oldest is the one dropped.
			expect(pending).toContain('entry-599');
			expect(pending).not.toContain('entry-000 ');
		});
	});

	it('gives a new merged agent the source account, host and model, not the target', async () => {
		const source = grokSource([{ id: 's-1', timestamp: 10, source: 'user', text: 'From Grok' }]);
		seed(
			source,
			target(
				'grok',
				{},
				{ customEnvVars: { GROK_HOME: '/accounts/target-home' }, sshRemoteId: 'remote-target' }
			)
		);
		const { result } = render();
		await act(async () => {
			await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
				groomContext: false,
				createNewSession: true,
				preserveTimestamps: false,
			});
		});
		const created = sessions.find((s) => s.id === 'new-merged-session-id')!;
		expect(created).toMatchObject({
			toolType: 'grok',
			cwd: '/work/source',
			customEnvVars: { GROK_HOME: '/accounts/source-home' },
			customModel: 'grok-source-model',
			sshRemoteId: 'remote-source',
		});
		expect(JSON.stringify(created)).not.toContain('/accounts/target-home');
		expect(JSON.stringify(created)).not.toContain('remote-target');
	});

	it.each([
		{
			timestamps: 'unknown (NaN) on the Grok side',
			sourceTs: Number.NaN,
			expected: ['g-1', 'g-2', 't-1'],
		},
		{ timestamps: 'all known', sourceTs: 2, expected: ['t-1', 'g-1', 'g-2'] },
	])(
		'orders merged logs safely when timestamps are $timestamps',
		async ({ sourceTs, expected }) => {
			const source = grokSource([
				{ id: 'g-1', timestamp: sourceTs, source: 'user', text: 'grok first' },
				{ id: 'g-2', timestamp: sourceTs, source: 'ai', text: 'grok second' },
			]);
			seed(source, target('claude-code'));
			const { result } = render();
			await act(async () => {
				await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
					groomContext: false,
					createNewSession: true,
					preserveTimestamps: true,
				});
			});
			const created = sessions.find((s) => s.id === 'new-merged-session-id')!;
			expect(created.aiTabs[0].logs.map((log) => log.id)).toEqual(expected);
		}
	);

	describe('a new merged agent', () => {
		const intoNewAgent: MergeOptions = {
			groomContext: false,
			createNewSession: true,
			preserveTimestamps: false,
		};
		const onSessionCreated = vi.fn();

		async function mergeIntoNewAgent(source: Session, options = intoNewAgent) {
			const { result } = renderHook(() =>
				useMergeSessionWithSessions({ setSessions, activeTabId: 'other-tab', onSessionCreated })
			);
			let merge: Awaited<ReturnType<typeof result.current.executeMerge>> | undefined;
			await act(async () => {
				merge = await result.current.executeMerge(
					source,
					'grok-tab',
					'target',
					'target-tab',
					options
				);
			});
			return { merge, created: sessions.find((s) => s.id === 'new-merged-session-id') };
		}
		const question = (text: string): LogEntry[] => [
			{ id: 's-1', timestamp: 5, source: 'user', text },
		];

		it('hands both conversations to its provider with the first message, source first', async () => {
			const source = grokSource(question('SOURCE_QUESTION'));
			seed(source, target('claude-code'));
			const { merge, created } = await mergeIntoNewAgent(source);

			expect(merge).toMatchObject({
				success: true,
				newSessionId: 'new-merged-session-id',
				newTabId: 'merged-tab-id',
			});
			expect(created!.aiTabs[0].pendingMergedContext!.split('\n\n')).toEqual([
				'Additional context from another agent (Grok Source; Grok CLI; working directory /work/source):',
				'User: SOURCE_QUESTION',
				'Additional context from another agent (Target; Claude Code; working directory /work/target):',
				'User: TARGET_OWN_HISTORY',
			]);
			// Nothing is sent until the user or the CLI writes to the new agent.
			expect(created!.aiTabs[0].autoSendOnActivate).toBeUndefined();
			// Neither of the merged tabs changes.
			expect(injectedTab().pendingMergedContext).toBeUndefined();
			expect(injectedTab().logs.map((log) => log.text)).toEqual(['TARGET_OWN_HISTORY']);
		});

		describe('context still waiting on a merged tab', () => {
			const NOTICE = 'Context merged from "Other".';
			const staged = 'STAGED_CONTEXT';
			const intoTarget = { ...intoNewAgent, createNewSession: false };
			const texts = (tab: AITab) => tab.logs.map((log) => log.text);
			const times = (tab: AITab, text: string) => tab.pendingMergedContext!.split(text).length - 1;
			/** An agent whose only tab is `grok-tab`, so every merge below can start from it. */
			const agent = (id: string, name: string, tab: Partial<AITab>): Session => {
				const base = createMockTab('grok-tab', question('OWN_HISTORY'));
				return {
					...createMockSession(id, 'claude-code', 'idle', [{ ...base, ...tab }]),
					name,
					cwd: '/work/other',
				};
			};
			async function merge(source: Session, options: MergeOptions) {
				const { result } = renderHook(() =>
					useMergeSessionWithSessions({ setSessions, activeTabId: 'other-tab' })
				);
				await act(async () => {
					await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', options);
				});
				useSessionStore.setState({ sessions });
			}

			it('goes with its own side after a background merge, and the tab keeps it', async () => {
				const source = grokSource(question('SOURCE_QUESTION'));
				const other = agent('other', 'Other', { logs: question('OTHER_HISTORY') });
				seed(source, target('claude-code'), other);
				await merge(other, intoTarget);
				const before = injectedTab();
				expect(texts(before)).toEqual(['TARGET_OWN_HISTORY', NOTICE]);

				const { created } = await mergeIntoNewAgent(source);

				const [tab] = created!.aiTabs;
				expect(tab.pendingMergedContext!.split('\n\n')).toEqual([
					'Additional context from another agent (Grok Source; Grok CLI; working directory /work/source):',
					'User: SOURCE_QUESTION',
					'Additional context from another agent (Target; Claude Code; working directory /work/target):',
					'User: TARGET_OWN_HISTORY',
					'User: Additional context from another agent (Other; Claude Code; working directory /work/other):',
					'User: OTHER_HISTORY',
				]);
				// The new tab shows what its provider is told.
				expect(texts(tab)).toEqual([
					'SOURCE_QUESTION',
					'TARGET_OWN_HISTORY',
					NOTICE,
					before.pendingMergedContext,
				]);
				expect(injectedTab()).toEqual(before);
			});

			it.each(['source', 'target'] as const)(
				'is the whole conversation of a %s tab opened by a background Send to Agent',
				async (side) => {
					const sent = {
						logs: [
							{ id: 'n', timestamp: 1, source: 'system' as const, text: 'Context transferred.' },
						],
						pendingMergedContext: staged,
					};
					const plain = { logs: question('PLAIN_SIDE') };
					const source = agent('source', 'Source', side === 'source' ? sent : plain);
					seed(source, target('claude-code', side === 'target' ? sent : plain));
					const { created } = await mergeIntoNewAgent(source);

					expect(times(created!.aiTabs[0], staged)).toBe(1);
					expect(times(created!.aiTabs[0], 'PLAIN_SIDE')).toBe(1);
				}
			);

			it('is read once from a new merged agent that has sent nothing, merged twice over', async () => {
				const source = grokSource(question('SOURCE_QUESTION'));
				seed(source, target('claude-code', { pendingMergedContext: staged }));
				const first = (await mergeIntoNewAgent(source)).created!;
				const again = agent('first-merge', 'First', first.aiTabs[0]);
				again.aiTabs[0].id = 'grok-tab';
				seed(again, target('claude-code', { logs: question('THIRD_CONVERSATION') }));
				const [tab] = (await mergeIntoNewAgent(again)).created!.aiTabs;

				for (const text of ['SOURCE_QUESTION', 'TARGET_OWN_HISTORY', staged, 'THIRD_CONVERSATION'])
					expect([text, times(tab, text)]).toEqual([text, 1]);
			});

			it('is read again once a later merge replaced context the logs already showed', async () => {
				const source = grokSource(question('SOURCE_QUESTION'));
				const other = agent('other', 'Other', { logs: question('OTHER_HISTORY') });
				seed(
					source,
					target('claude-code', {
						pendingMergedContext: 'User: TARGET_OWN_HISTORY',
						pendingContextInLogs: true,
					}),
					other
				);
				await merge(other, intoTarget);
				const [tab] = (await mergeIntoNewAgent(source)).created!.aiTabs;

				expect(times(tab, 'OTHER_HISTORY')).toBe(1);
				expect(times(tab, 'TARGET_OWN_HISTORY')).toBe(1);
			});

			it('also goes with a merge into an existing tab', async () => {
				const source = agent('source', 'Source', { pendingMergedContext: staged });
				seed(source, target('claude-code'));
				await merge(source, intoTarget);

				expect(times(injectedTab(), staged)).toBe(1);
				expect(times(injectedTab(), 'OWN_HISTORY')).toBe(1);
			});

			it.each([
				['the waiting context is long', true, false],
				['its own conversation is long', false, true],
				['both are long', true, true],
			])("shares the tab's side of the budget when %s", async (_name, longWaiting, longOwn) => {
				const own = Array.from({ length: 600 }, (_, i) => ({
					id: `own-${i}`,
					timestamp: i,
					source: 'user' as const,
					text: `OWN-${i} ${'h'.repeat(990)}`,
				}));
				const source = grokSource(question('SOURCE_QUESTION'));
				seed(
					source,
					target('claude-code', {
						logs: longOwn ? own : own.slice(-1),
						pendingMergedContext: `${staged} ${longWaiting ? 'h'.repeat(1_200_000) : ''}`,
					})
				);
				const [tab] = (await mergeIntoNewAgent(source)).created!.aiTabs;

				for (const text of ['SOURCE_QUESTION', 'OWN-599 ', staged])
					expect([text, times(tab, text)]).toEqual([text, 1]);
				const tokens = tab.pendingMergedContext!.length / 4;
				expect(tokens).toBeLessThanOrEqual(100_000 + 200);
				expect(tokens).toBeGreaterThan(95_000);
			});
		});

		it.each(['source', 'target'] as const)(
			'a long %s conversation does not push the other one out',
			async (longSide) => {
				const long = Array.from({ length: 600 }, (_, i) => ({
					id: `long-${i}`,
					timestamp: i,
					source: 'user' as const,
					text: `entry-${String(i).padStart(3, '0')} ${'h'.repeat(990)}`,
				}));
				const source = grokSource(longSide === 'source' ? long : question('SHORT_SIDE'));
				seed(
					source,
					target(
						'claude-code',
						longSide === 'target' ? { logs: long } : { logs: question('SHORT_SIDE') }
					)
				);
				const { created } = await mergeIntoNewAgent(source);
				const pending = created!.aiTabs[0].pendingMergedContext!;

				expect(pending).toContain('User: SHORT_SIDE');
				expect(pending).toContain('entry-599');
				expect(pending).not.toContain('entry-000 ');
				// One budget for both sides (100k tokens when the window is unknown), and the
				// long side may use what the short side leaves.
				expect(pending.length / 4).toBeLessThanOrEqual(100_000 + 200);
				expect(pending.length / 4).toBeGreaterThan(95_000);
			}
		);

		it('two long conversations share the budget evenly', async () => {
			const long = (name: string) =>
				Array.from({ length: 600 }, (_, i) => ({
					id: `${name}-${i}`,
					timestamp: i,
					source: 'user' as const,
					text: `${name}-${i} ${'h'.repeat(990)}`,
				}));
			const source = grokSource(long('SRC'));
			seed(source, target('claude-code', { logs: long('TGT') }));
			const { created } = await mergeIntoNewAgent(source);
			const pending = created!.aiTabs[0].pendingMergedContext!;

			const count = (name: string) => pending.split(`User: ${name}-`).length - 1;
			expect(count('SRC')).toBeGreaterThan(180);
			expect(count('SRC')).toBe(count('TGT'));
			expect(pending.length / 4).toBeLessThanOrEqual(100_000 + 200);
		});

		it('hands over only the groomed summary when grooming ran, redacted like all Grok text', async () => {
			const secret = `ghp_${'a1B2'.repeat(9)}`;
			vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockResolvedValue({
				groomedLogs: [{ id: 'g', timestamp: 5, source: 'ai', text: `GROOMED_SUMMARY ${secret}` }],
				tokensSaved: 10,
				success: true,
			});
			const source = grokSource(question('RAW_SOURCE'));
			seed(source, target('claude-code'));
			const { created } = await mergeIntoNewAgent(source, { ...intoNewAgent, groomContext: true });

			const pending = created!.aiTabs[0].pendingMergedContext!;
			expect(pending).toContain(
				'Additional context merged from Grok Source and Target:\n\nAssistant: GROOMED_SUMMARY'
			);
			expect(pending).not.toContain(secret);
			expect(pending).not.toContain('RAW_SOURCE');
		});

		it('runs with the settings a duplicate of the source gets', async () => {
			const source: Session = {
				...grokSource(question('q')),
				toolType: 'claude-code',
				enableMaestroP: false,
				harnessControlMode: 'native',
				nudgeMessage: 'nudge',
				newSessionMessage: 'first',
				customProviderPath: '/provider',
				retryOnTokenExhaustion: false,
				isGitRepo: true,
				gitBranches: ['main'],
			};
			seed(source, target('claude-code', {}, { nudgeMessage: 'target nudge' }));
			const { created } = await mergeIntoNewAgent(source);

			expect(created).toMatchObject({
				enableMaestroP: false,
				harnessControlMode: 'native',
				nudgeMessage: 'nudge',
				newSessionMessage: 'first',
				customProviderPath: '/provider',
				retryOnTokenExhaustion: false,
				isGitRepo: true,
				gitBranches: ['main'],
			});
		});

		it("keeps a Codex source's model, effort and Cyber Access together", async () => {
			const settings = {
				customModel: 'gpt-source',
				customEffort: 'high',
				cyberAccessProgram: 'daybreak_blue',
			} as const;
			const source: Session = { ...grokSource(question('q')), toolType: 'codex', ...settings };
			seed(source, target('codex', {}, { cyberAccessProgram: 'standard' }));
			const { created } = await mergeIntoNewAgent(source);

			expect(created).toMatchObject(settings);
		});

		describe('a tab whose messages the browser app has unloaded', () => {
			const getDeferredContent = vi.fn();
			const original = window.maestro.sessions.getDeferredContent;
			beforeEach(() => {
				getDeferredContent.mockReset();
				window.maestro.sessions.getDeferredContent = getDeferredContent;
			});
			afterEach(() => {
				window.maestro.sessions.getDeferredContent = original;
			});
			const unloaded = (session: Session): Session => ({
				...session,
				aiTabs: session.aiTabs.map((tab) => ({ ...tab, logs: [] })),
				deferredContent: { tabIds: session.aiTabs.map((tab) => tab.id) },
			});
			const waitingInLogs = {
				pendingMergedContext: 'User: UNLOADED_MESSAGE',
				pendingContextInLogs: true,
			};

			it.each([
				['source', 'grok-source', 'grok-tab'],
				['target', 'target', 'target-tab'],
			])('is loaded before the merge reads the %s', async (side, sessionId, tabId) => {
				const source = grokSource(question('SOURCE_QUESTION'));
				const other = target('claude-code', waitingInLogs);
				const from = side === 'source' ? unloaded(source) : source;
				seed(from, side === 'target' ? unloaded(other) : other);
				getDeferredContent.mockResolvedValue({ logs: question('UNLOADED_MESSAGE') });
				const { merge, created } = await mergeIntoNewAgent(from);

				expect(merge?.success).toBe(true);
				expect(getDeferredContent.mock.calls).toEqual([[sessionId, tabId, false]]);
				const [tab] = created!.aiTabs;
				const kept = side === 'source' ? 'TARGET_OWN_HISTORY' : 'SOURCE_QUESTION';
				for (const text of ['UNLOADED_MESSAGE', kept]) {
					expect([text, tab.pendingMergedContext!.split(text).length - 1]).toEqual([text, 1]);
					expect(tab.logs.filter((log) => log.text === text)).toHaveLength(1);
				}
				// Loaded for the merge only: the unloaded agent stays as it was.
				const stored = sessions.find((session) => session.id === sessionId)!;
				expect(stored.aiTabs.find((item) => item.id === tabId)!.logs).toEqual([]);
			});

			it.each([
				['the read fails', () => getDeferredContent.mockRejectedValue(new Error('disk'))],
				['nothing comes back', () => getDeferredContent.mockResolvedValue({})],
			])('stops the merge when %s', async (_name, answer) => {
				const source = grokSource(question('SOURCE_QUESTION'));
				seed(source, unloaded(target('claude-code', waitingInLogs)));
				answer();
				const { merge, created } = await mergeIntoNewAgent(source);

				expect(merge).toEqual({
					success: false,
					error:
						'The messages of Target could not be loaded, so nothing was merged. Open that agent and try again.',
				});
				expect(created).toBeUndefined();
				expect(sessions).toHaveLength(2);
			});

			it('is loaded for a merge into an existing tab only when it is the source', async () => {
				const source = unloaded(grokSource(question('SOURCE_QUESTION')));
				seed(source, unloaded(target('claude-code')));
				getDeferredContent.mockResolvedValue({ logs: question('UNLOADED_MESSAGE') });
				await mergeIntoNewAgent(source, { ...intoNewAgent, createNewSession: false });

				expect(getDeferredContent.mock.calls).toEqual([['grok-source', 'grok-tab', false]]);
				expect(injectedTab().pendingMergedContext).toContain('UNLOADED_MESSAGE');
			});

			it('keeps a message that arrived after the older ones were unloaded', async () => {
				const source = unloaded(grokSource(question('SOURCE_QUESTION')));
				source.aiTabs[0].logs = [{ id: 's-2', timestamp: 6, source: 'ai', text: 'LIVE_MESSAGE' }];
				seed(source, target('claude-code'));
				getDeferredContent.mockResolvedValue({ logs: question('UNLOADED_MESSAGE') });
				await mergeIntoNewAgent(source, { ...intoNewAgent, createNewSession: false });

				expect(injectedTab().pendingMergedContext).toMatch(/UNLOADED_MESSAGE[^]*LIVE_MESSAGE/);
			});
		});

		const withMode = (session: Session, mode: Partial<AITab>): Session => ({
			...session,
			aiTabs: session.aiTabs.map((tab) => ({ ...tab, ...mode })),
		});

		it.each<[string, Partial<AITab>, Partial<AITab>, AITab['permissionMode']]>([
			[
				'a read-only source',
				{ permissionMode: 'readonly' },
				{ permissionMode: 'full' },
				'readonly',
			],
			[
				'a read-only target',
				{ permissionMode: 'full' },
				{ permissionMode: 'readonly' },
				'readonly',
			],
			[
				'read-only over standard',
				{ permissionMode: 'standard' },
				{ readOnlyMode: true },
				'readonly',
			],
			// `tab read-only` sets only the older flag, and a turn obeys it over the mode.
			[
				'a full access source put into read-only',
				{ permissionMode: 'full', readOnlyMode: true },
				{ permissionMode: 'full' },
				'readonly',
			],
			[
				'a standard target put into read-only',
				{ permissionMode: 'full' },
				{ permissionMode: 'standard', readOnlyMode: true },
				'readonly',
			],
			['a standard source', { permissionMode: 'standard' }, {}, 'standard'],
			['a standard target', {}, { permissionMode: 'standard' }, 'standard'],
			['two tabs that never set a mode', {}, {}, 'full'],
		])(
			'takes the stricter permission mode: %s',
			async (_name, sourceMode, targetMode, expected) => {
				const source = withMode(
					{ ...grokSource(question('q')), toolType: 'claude-code' },
					sourceMode
				);
				seed(source, target('claude-code', targetMode));
				const { created } = await mergeIntoNewAgent(source);

				expect(created!.aiTabs[0]).toMatchObject({
					permissionMode: expected,
					readOnlyMode: expected === 'readonly',
				});
			}
		);

		it.each(['grok-source', 'target'])(
			'takes a permission mode set on the %s tab while the context was being groomed',
			async (changed) => {
				const source = grokSource(question('q'));
				vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockImplementationOnce(
					async () => {
						useSessionStore.setState((state) => ({
							sessions: state.sessions.map((session) =>
								session.id === changed
									? withMode(session, { permissionMode: 'readonly', readOnlyMode: true })
									: session
							),
						}));
						return { groomedLogs: question('groomed'), tokensSaved: 1, success: true };
					}
				);
				seed(source, target('claude-code'));
				const { created } = await mergeIntoNewAgent(source, {
					...intoNewAgent,
					groomContext: true,
				});

				expect(created!.aiTabs[0].permissionMode).toBe('readonly');
			}
		);

		it('gets a free name, because agent names are unique', async () => {
			const source = grokSource(question('q'));
			seed(source, target('claude-code'), {
				...createMockSession('earlier'),
				name: 'Merged: Grok Source + Target',
			});
			const { created } = await mergeIntoNewAgent(source);

			expect(created!.name).toBe('Merged: Grok Source + Target 2');
		});

		it('names the source tab when it reports the new agent, whichever tab is on screen', async () => {
			const source = grokSource(question('q'));
			seed(source, target('claude-code'));
			await mergeIntoNewAgent(source);

			expect(onSessionCreated).toHaveBeenCalledWith(
				expect.objectContaining({ sourceTabId: 'grok-tab', sessionId: 'new-merged-session-id' }),
				{}
			);
		});

		describe('when its provider cannot run in the stricter mode', () => {
			const sourceOn = (toolType: ToolType, over: Partial<Session> = {}): Session => ({
				...grokSource(question('q')),
				toolType,
				...over,
			});

			it.each<[ToolType, AITab['permissionMode'], string]>([
				['hermes', 'readonly', 'Hermes has no Read Only mode'],
				['pi', 'standard', 'Pi has no Standard mode'],
				['qwen3-coder', 'standard', 'Qwen3 Coder has no Standard mode'],
			])('refuses %s and %s before any grooming', async (toolType, permissionMode, reason) => {
				const source = sourceOn(toolType);
				seed(source, target('claude-code', { permissionMode }));
				const groom = vi.mocked(contextGroomer.contextGroomingService.groomContexts);
				groom.mockClear();
				const { merge, created } = await mergeIntoNewAgent(source, {
					...intoNewAgent,
					groomContext: true,
				});

				expect(merge).toEqual({ success: false, error: expect.stringContaining(reason) });
				expect(created).toBeUndefined();
				expect(groom).not.toHaveBeenCalled();
			});

			it('allows Standard once the source has the approval channel it needs', async () => {
				const source = sourceOn('qwen3-coder', { harnessControlMode: 'native' });
				seed(source, target('claude-code', { permissionMode: 'standard' }));
				const { created } = await mergeIntoNewAgent(source);

				expect(created!.aiTabs[0].permissionMode).toBe('standard');
			});

			it.each<[string, ToolType, Partial<Session>, AITab['permissionMode'], boolean]>([
				['Claude Code in Standard', 'claude-code', {}, 'standard', false],
				['Claude Code in Read Only', 'claude-code', {}, 'readonly', true],
				['Claude Code in Full Access', 'claude-code', {}, 'full', true],
				[
					'native control in Standard',
					'qwen3-coder',
					{ harnessControlMode: 'native' },
					'standard',
					false,
				],
				['Codex in Standard', 'codex', { codexTransport: 'app-server' }, 'standard', true],
			])('over SSH: %s', async (_name, toolType, over, permissionMode, runs) => {
				const source = sourceOn(toolType, {
					...over,
					sessionSshRemoteConfig: { enabled: true, remoteId: 'box' },
				});
				seed(source, target('claude-code', { permissionMode }));
				const { merge, created } = await mergeIntoNewAgent(source);

				expect(merge!.success).toBe(runs);
				expect(created?.aiTabs[0].permissionMode).toBe(runs ? permissionMode : undefined);
				if (!runs) expect(merge!.error).toContain('has no Standard mode for this agent');
			});

			describe('while the context is being groomed', () => {
				const mergeWhile = async (source: Session, change: () => void) => {
					seed(source, target('claude-code'));
					vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockImplementationOnce(
						async () => {
							change();
							return { groomedLogs: question('groomed'), tokensSaved: 1, success: true };
						}
					);
					return mergeIntoNewAgent(source, { ...intoNewAgent, groomContext: true });
				};
				const edit = (id: string, change: (session: Session) => Session) =>
					useSessionStore.setState((state) => ({
						sessions: state.sessions.map((session) =>
							session.id === id ? change(session) : session
						),
					}));

				it.each(['grok-source', 'target'])(
					'refuses when the %s tab turned read-only and was then closed',
					async (closed) => {
						const { merge, created } = await mergeWhile(sourceOn('claude-code'), () => {
							edit(closed, (session) => withMode(session, { permissionMode: 'readonly' }));
							edit(closed, (session) => ({ ...session, aiTabs: [] }));
						});

						expect(merge).toEqual({
							success: false,
							error: expect.stringContaining('no longer open'),
						});
						expect(created).toBeUndefined();
					}
				);

				it.each<[string, ToolType, (session: Session) => Session]>([
					[
						'turned read-only',
						'hermes',
						(session) => withMode(session, { permissionMode: 'readonly' }),
					],
					['was closed', 'claude-code', (session) => ({ ...session, aiTabs: [] })],
				])(
					'records the refusal as the merge result when a tab %s',
					async (_name, toolType, change) => {
						const source = sourceOn(toolType);
						const { merge } = await mergeWhile(source, () => edit('target', change));

						expect(merge!.success).toBe(false);
						expect(useOperationStore.getState().mergeStates.get(source.aiTabs[0].id)).toMatchObject(
							{
								state: 'error',
								progress: null,
								result: { success: false, error: merge!.error },
								error: merge!.error,
							}
						);
					}
				);
			});

			it('refuses when a tab turned read-only while the context was being groomed', async () => {
				const source = sourceOn('hermes');
				seed(source, target('claude-code'));
				vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockImplementationOnce(
					async () => {
						seed(source, target('claude-code', { permissionMode: 'readonly' }));
						return { groomedLogs: question('groomed'), tokensSaved: 1, success: true };
					}
				);
				const { merge, created } = await mergeIntoNewAgent(source, {
					...intoNewAgent,
					groomContext: true,
				});

				expect(merge).toEqual({
					success: false,
					error: expect.stringContaining('Hermes has no Read Only mode'),
				});
				expect(created).toBeUndefined();
			});
		});

		it('is refused for an agent on a paired host, which has no remote to run it on', async () => {
			const liftedTo = { peer: 'box', agentId: 'h1', at: 1 };
			const paired = { ...grokSource(question('q')), sshRemoteId: undefined, liftedTo };
			seed(paired, target('claude-code'));
			const refused = await mergeIntoNewAgent(paired);
			expect(refused.merge).toEqual({
				success: false,
				error: expect.stringContaining('Grok Source runs on a paired host'),
			});
			expect(refused.created).toBeUndefined();

			// Hosted over SSH: the new agent runs on the same remote.
			const sshConfig = { enabled: true, remoteId: 'r1' };
			const overSsh = { ...paired, sessionSshRemoteConfig: sshConfig };
			seed(overSsh, target('claude-code'));
			const { created } = await mergeIntoNewAgent(overSsh);
			expect(created).toMatchObject({ sessionSshRemoteConfig: sshConfig });
			expect(created!.liftedTo).toBeUndefined();
		});
	});

	it('cancels a Grok merge during grooming without touching either agent', async () => {
		let finishGrooming!: (
			value: Awaited<ReturnType<typeof contextGroomer.contextGroomingService.groomContexts>>
		) => void;
		vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockImplementation(
			() => new Promise((resolve) => (finishGrooming = resolve))
		);
		const source = grokSource([{ id: 's-1', timestamp: 1, source: 'user', text: 'cancel me' }]);
		seed(source, target('claude-code'));
		const before = sessions;
		const { result } = render();
		let pending!: Promise<unknown>;
		act(() => {
			pending = result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
				...intoTab,
				groomContext: true,
			});
		});
		await waitFor(() =>
			expect(contextGroomer.contextGroomingService.groomContexts).toHaveBeenCalledTimes(1)
		);
		act(() => result.current.cancelMerge());
		expect(contextGroomer.contextGroomingService.cancelGrooming).toHaveBeenCalled();
		// A late grooming answer after the cancel must not be applied.
		finishGrooming({
			groomedLogs: [{ id: 'late', timestamp: 2, source: 'ai', text: 'LATE_GROOMED' }],
			tokensSaved: 1,
			success: true,
		});
		await act(async () => {
			expect(await pending).toEqual({ success: false, error: 'Merge cancelled' });
		});
		expect(setSessions).not.toHaveBeenCalled();
		expect(sessions).toBe(before);
	});

	// The new agent's tab shows the merged history, but its provider session is
	// empty: only `pendingMergedContext` reaches the model, with the next message.
	it('a new merged agent hands both conversations to the model, not only to the transcript', async () => {
		const source = grokSource([
			{ id: 's-1', timestamp: 1, source: 'user', text: 'SOURCE_QUESTION' },
			{ id: 's-2', timestamp: 2, source: 'system', text: 'MAESTRO_NOTICE' },
		]);
		seed(source, target('claude-code'));
		const { result } = render();
		await act(async () => {
			await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
				groomContext: false,
				createNewSession: true,
				preserveTimestamps: false,
			});
		});

		const [tab] = sessions.find((s) => s.id === 'new-merged-session-id')!.aiTabs;
		expect(tab.logs.map((log) => log.text)).toContain('SOURCE_QUESTION');
		expect(tab.pendingMergedContext).toContain('User: SOURCE_QUESTION');
		expect(tab.pendingMergedContext).toContain('TARGET_OWN_HISTORY');
		expect(tab.pendingMergedContext).not.toContain('MAESTRO_NOTICE');
		// The next message carries it. Nothing is sent on the person's behalf.
		expect(tab.autoSendOnActivate).toBeFalsy();
	});

	// The groomed output is
	// what a merge carries, and only groomed context is called cleaned.
	describe('grooming results', () => {
		const groomed = [
			{ id: 'groomed-1', timestamp: 5, source: 'ai' as const, text: 'GROOMED_SUMMARY' },
		];

		beforeEach(() => {
			vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockResolvedValue({
				groomedLogs: groomed,
				tokensSaved: 10,
				success: true,
			});
		});

		it('a groomed new merged agent carries the groomed logs, not both raw sides', async () => {
			const source = grokSource([{ id: 's-1', timestamp: 1, source: 'user', text: 'RAW_SOURCE' }]);
			seed(source, target('claude-code'));
			const { result } = render();
			await act(async () => {
				await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
					groomContext: true,
					createNewSession: true,
					preserveTimestamps: false,
				});
			});
			const created = sessions.find((s) => s.id === 'new-merged-session-id')!;
			expect(created.aiTabs[0].logs.map((log) => log.text)).toEqual(['GROOMED_SUMMARY']);
			expect(created.aiTabs[0].pendingMergedContext).toContain('GROOMED_SUMMARY');
			expect(created.aiTabs[0].pendingMergedContext).not.toContain('RAW_SOURCE');
		});

		it('a merge into a tab never labels raw injected context as cleaned', async () => {
			const source = grokSource([{ id: 's-1', timestamp: 1, source: 'user', text: 'RAW_SOURCE' }]);
			seed(source, target('claude-code'));
			const { result } = render();
			await act(async () => {
				await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
					...intoTab,
					groomContext: true,
				});
			});
			const tab = injectedTab();
			const claimsCleaned = tab.logs.some((log) => log.text.includes('cleaned to reduce size'));
			const injectedRaw = tab.pendingMergedContext?.includes('RAW_SOURCE') ?? false;
			expect(claimsCleaned && injectedRaw).toBe(false);
		});

		// The grooming turn is the source agent's own turn (its
		// account, binary and host), and a merge into a tab grooms the source
		// alone so the target's history is never pasted back.
		function groomedSource(): Session {
			return {
				...grokSource([{ id: 's-1', timestamp: 1, source: 'user', text: 'RAW_SOURCE' }]),
				customPath: '/bin/grok-source',
				customArgs: '--source-arg',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'remote-source',
					workingDirOverride: '/remote/source',
				},
			};
		}

		function otherAccountTarget(): Session {
			return target(
				'grok',
				{},
				{
					customEnvVars: { GROK_HOME: '/accounts/target-home' },
					customPath: '/bin/grok-target',
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-target' },
				}
			);
		}

		function groomingRequest(): MergeRequest {
			const groom = vi.mocked(contextGroomer.contextGroomingService.groomContexts);
			expect(groom).toHaveBeenCalledTimes(1);
			return groom.mock.calls[0][0];
		}

		it('grooms on the source agent identity, never the target account or host', async () => {
			const source = groomedSource();
			seed(source, otherAccountTarget());
			const { result } = render();
			await act(async () => {
				await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
					groomContext: true,
					createNewSession: true,
					preserveTimestamps: false,
				});
			});
			const request = groomingRequest();
			expect(request.targetAgent).toBe('grok');
			expect(request.targetProjectRoot).toBe('/work/source');
			expect(request.customEnvVars).toEqual({ GROK_HOME: '/accounts/source-home' });
			expect(request.customPath).toBe('/bin/grok-source');
			expect(request.customArgs).toBe('--source-arg');
			expect(request.sshRemoteConfig).toEqual({
				enabled: true,
				remoteId: 'remote-source',
				workingDirOverride: '/remote/source',
			});
			expect(JSON.stringify(request)).not.toContain('target-home');
			expect(JSON.stringify(request)).not.toContain('remote-target');
		});

		it('a merge into a tab grooms the source alone and injects only the groomed result as cleaned', async () => {
			const source = groomedSource();
			seed(source, otherAccountTarget());
			const { result } = render();
			await act(async () => {
				await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
					...intoTab,
					groomContext: true,
				});
			});
			const request = groomingRequest();
			expect(request.sources.map((s) => s.sessionId)).toEqual(['grok-source']);
			expect(JSON.stringify(request.sources)).not.toContain('TARGET_OWN_HISTORY');
			expect(request.customEnvVars).toEqual({ GROK_HOME: '/accounts/source-home' });

			const tab = injectedTab();
			expect(tab.pendingMergedContext).toContain('GROOMED_SUMMARY');
			expect(tab.pendingMergedContext).not.toContain('RAW_SOURCE');
			expect(tab.pendingMergedContext).not.toContain('TARGET_OWN_HISTORY');
			expect(tab.logs.some((log) => log.text.includes('cleaned to reduce size'))).toBe(true);
		});

		it('a new merged agent grooms both sides once, source first', async () => {
			const source = groomedSource();
			seed(source, otherAccountTarget());
			const { result } = render();
			await act(async () => {
				await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
					groomContext: true,
					createNewSession: true,
					preserveTimestamps: false,
				});
			});
			expect(groomingRequest().sources.map((s) => s.sessionId)).toEqual(['grok-source', 'target']);
		});

		it.each([
			['a new merged agent', true, ['grok-source', 'target']],
			['a merge into a tab', false, ['grok-source']],
		])('%s grooms the context still waiting on each tab it reads', async (_name, isNew, read) => {
			const waiting = { pendingMergedContext: 'STAGED_CONTEXT' };
			const source = groomedSource();
			source.aiTabs = source.aiTabs.map((tab) => ({ ...tab, ...waiting }));
			const other = otherAccountTarget();
			other.aiTabs = other.aiTabs.map((tab) => ({ ...tab, ...waiting }));
			seed(source, other);
			const { result } = render();
			await act(async () => {
				await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
					groomContext: true,
					createNewSession: isNew,
					preserveTimestamps: false,
				});
			});
			expect(groomingRequest().sources.map((s) => [s.sessionId, s.logs.at(-1)?.text])).toEqual(
				read.map((id) => [id, 'STAGED_CONTEXT'])
			);
		});

		it('a refused grooming turn fails the merge instead of falling back to raw context', async () => {
			vi.mocked(contextGroomer.contextGroomingService.groomContexts).mockResolvedValue({
				groomedLogs: [],
				tokensSaved: 0,
				success: false,
				error: 'grok cannot enforce read-only for this route',
			});
			const source = groomedSource();
			seed(source, otherAccountTarget());
			const { result } = render();
			let merge: Awaited<ReturnType<typeof result.current.executeMerge>> | undefined;
			await act(async () => {
				merge = await result.current.executeMerge(source, 'grok-tab', 'target', 'target-tab', {
					...intoTab,
					groomContext: true,
				});
			});
			expect(merge?.success).toBe(false);
			const tab = injectedTab();
			expect(tab.pendingMergedContext ?? '').not.toContain('RAW_SOURCE');
			expect(sessions.some((s) => s.id === 'new-merged-session-id')).toBe(false);
		});
	});
});
