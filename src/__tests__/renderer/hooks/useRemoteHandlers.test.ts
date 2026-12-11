/**
 * Tests for useRemoteHandlers hook (Phase 2K extraction from App.tsx)
 *
 * Tests cover:
 * - Hook initialization and return shape
 * - sessionSshRemoteNames memo (SSH name mapping)
 * - handleQuickActionsToggleRemoteControl (live mode toggle)
 * - handleRemoteCommand event listener (terminal + AI dispatching)
 * - Remote slash command handling
 * - Error handling in remote commands
 * - Return value stability
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import type { Session, CustomAICommand } from '../../../renderer/types';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import { AGENT_CAPABILITIES } from '../../../shared/maestro-lib/providers/capabilities';

// ============================================================================
// Mock modules BEFORE importing the hook
// ============================================================================

const captureExceptionMock = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/utils/sentry', () => ({
	captureException: captureExceptionMock,
	captureMessage: vi.fn(),
}));

// Cross-agent mention planning is exercised through its seam: the planner
// decides, the hook must act on the decision (consult, and skip the spawn for
// a leading mention).
vi.mock('../../../renderer/services/crossAgentMentions', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/crossAgentMentions')>()),
	planCrossAgentMentions: vi.fn(() => null),
	dispatchCrossAgentMentions: vi.fn(),
	previewMentionDispatch: vi.fn(() => ({ consultTargets: [], handoffTargets: [] })),
	withMentionTurnNotes: vi.fn((prompt: string) => prompt),
	// The upstream queue (`enqueuePromptForTab`) stamps a queued command's
	// mention fields through this; with no plan there are none.
	queuedMentionFields: vi.fn(() => ({})),
}));

vi.mock('../../../renderer/utils/ids', () => ({
	generateId: vi.fn(() => 'mock-id-' + Math.random().toString(36).slice(2, 8)),
}));

// Agent Resilience records its retry snapshot through `noteDirectDispatch`. Only
// that one export is replaced - the rest of the store is real, because other
// modules this file pulls in read the live store.
const noteDirectDispatchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/stores/retryStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/retryStore')>()),
	noteDirectDispatch: noteDirectDispatchMock,
}));

vi.mock('../../../renderer/utils/templateVariables', () => ({
	substituteTemplateVariables: vi.fn((prompt: string) => prompt),
}));

vi.mock('../../../renderer/services/git', () => ({
	gitService: {
		getStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
		getDiff: vi.fn().mockResolvedValue({ diff: '' }),
	},
}));

vi.mock('../../../renderer/utils/tabHelpers', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../renderer/utils/tabHelpers')>();
	return {
		// Keep queue labels and failure transitions on their canonical implementations.
		...actual,
		getActiveTab: vi.fn((session: Session) => {
			if (!session?.aiTabs?.length) return null;
			return session.aiTabs.find((t: any) => t.id === session.activeTabId) || session.aiTabs[0];
		}),
	};
});

// Tab auto-naming is fire-and-forget and covered in services/tabAutoNaming.test.ts;
// here we only assert which entry points hand the message to it (issue #1531).
vi.mock('../../../renderer/services/tabAutoNaming', () => ({
	requestTabAutoNameForMessage: vi.fn(),
}));

// Agents with batch mode support. The real capability module is used (not
// mocked) so the miss-vs-cached-false distinction the hook now depends on is
// exercised for real; `seedCapabilitiesCache()` below stands in for the startup
// priming that fills this cache in the app.
const BATCH_MODE_AGENTS = ['claude-code', 'codex', 'opencode', 'factory-droid'];
const NON_BATCH_MODE_AGENTS = ['terminal', 'web'];

// ============================================================================
// Now import the hook and stores
// ============================================================================

import {
	useRemoteHandlers,
	type UseRemoteHandlersDeps,
} from '../../../renderer/hooks/remote/useRemoteHandlers';
import { agentAlreadyRunningMessage } from '../../../shared/processErrors';
import { enqueuePromptForTab } from '../../../renderer/services/queuedPrompt';
import { applyQueuedItemDispatch } from '../../../renderer/utils/executionQueue';
import { closeTab, restoreOrphanedTab } from '../../../renderer/utils/tabHelpers';
import {
	planCrossAgentMentions,
	dispatchCrossAgentMentions,
} from '../../../renderer/services/crossAgentMentions';
import { requestTabAutoNameForMessage } from '../../../renderer/services/tabAutoNaming';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { registerMaestroBuiltinCommandHandlers } from '../../../renderer/services/maestroBuiltinCommands';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { AGENT_MODES, agentModeFields, type AgentMode } from '../../helpers';
import {
	clearCapabilitiesCache,
	setCapabilitiesCache,
	getCachedCapabilities,
	DEFAULT_CAPABILITIES,
} from '../../../renderer/hooks/agent/useAgentCapabilities';

/** Stand-in for the startup priming: fills the capability cache so no lookup in
 *  these tests hits the on-demand fetch path unless the test wants it to. */
function seedCapabilitiesCache(): void {
	clearCapabilitiesCache();
	for (const agentId of BATCH_MODE_AGENTS) {
		setCapabilitiesCache(agentId, { ...DEFAULT_CAPABILITIES, supportsBatchMode: true });
	}
	for (const agentId of NON_BATCH_MODE_AGENTS) {
		setCapabilitiesCache(agentId, { ...DEFAULT_CAPABILITIES, supportsBatchMode: false });
	}
}

// ============================================================================
// Helpers
// ============================================================================

// Thin wrapper: populates an AI tab and terminal draft so remote command
// dispatching code has state to operate on.
function createMockSession(overrides: Partial<Session> = {}): Session {
	return baseCreateMockSession({
		name: 'Test Agent',
		cwd: '/test',
		fullPath: '/test',
		projectRoot: '/test',
		aiTabs: [
			{
				id: 'tab-1',
				name: 'Tab 1',
				inputValue: '',
				data: [],
				logs: [],
				stagedImages: [],
			},
		] as any,
		activeTabId: 'tab-1',
		shellCwd: '/test',
		terminalDraftInput: '',
		...overrides,
	});
}

/** An agent whose target tab (`tab-1`) is itself mid-turn. */
function createBusyTabSession(overrides: Partial<Session> = {}): Session {
	const base = createMockSession();
	return createMockSession({
		inputMode: 'ai',
		state: 'busy',
		aiTabs: base.aiTabs.map((tab) => ({ ...tab, state: 'busy' as const })),
		...overrides,
	});
}

function createMockDeps(overrides: Partial<UseRemoteHandlersDeps> = {}): UseRemoteHandlersDeps {
	return {
		sessionsRef: { current: [createMockSession()] },
		customAICommandsRef: { current: [] },
		speckitCommandsRef: { current: [] },
		openspecCommandsRef: { current: [] },
		toggleGlobalLive: vi.fn().mockResolvedValue(undefined),
		isLiveMode: false,
		sshRemoteConfigs: [],
		...overrides,
	};
}

/** Extract the maestro:remoteCommand event handler from the addEventListener mock */
function getRemoteCommandHandler() {
	const call = (window.addEventListener as any).mock.calls.find(
		(c: any[]) => c[0] === 'maestro:remoteCommand'
	);
	return call[1] as (event: Event) => Promise<void>;
}

// ============================================================================
// Setup / Teardown
// ============================================================================

beforeEach(() => {
	vi.clearAllMocks();
	seedCapabilitiesCache();

	// Reset stores
	const session = createMockSession();
	useSessionStore.setState({
		sessions: [session],
		activeSessionId: 'session-1',
	} as any);

	useSettingsStore.setState({
		conductorProfile: 'default',
	} as any);

	useUIStore.setState({
		setSuccessFlashNotification: vi.fn(),
	} as any);

	// Mock window.maestro APIs
	(window as any).maestro = {
		process: {
			spawn: vi.fn().mockResolvedValue(undefined),
			runCommand: vi.fn().mockResolvedValue(undefined),
			sendRemoteCommandReceipt: vi.fn(),
		},
		agents: {
			get: vi.fn().mockResolvedValue({
				command: 'claude',
				path: '/usr/local/bin/claude',
				args: [],
			}),
			// On-demand capability resolution for the cache-miss path. Tests that
			// care override this per case; by default the cache is pre-seeded so
			// this is never reached.
			getCapabilities: vi
				.fn()
				.mockResolvedValue({ ...DEFAULT_CAPABILITIES, supportsBatchMode: true }),
		},
		prompts: {
			get: vi.fn().mockResolvedValue({
				success: true,
				content: 'Maestro System Context: {{AGENT_NAME}}',
			}),
		},
	};

	// Spy on addEventListener/removeEventListener for event listener tests
	vi.spyOn(window, 'addEventListener');
	vi.spyOn(window, 'removeEventListener');
});

afterEach(() => {
	cleanup();
});

// ============================================================================
// Tests
// ============================================================================

describe('useRemoteHandlers', () => {
	// ========================================================================
	// Initialization & return shape
	// ========================================================================

	describe('initialization', () => {
		it('returns all expected properties', () => {
			const { result } = renderHook(() => useRemoteHandlers(createMockDeps()));

			expect(result.current).toHaveProperty('handleQuickActionsToggleRemoteControl');
			expect(result.current).toHaveProperty('sessionSshRemoteNames');
		});

		it('handleQuickActionsToggleRemoteControl is a function', () => {
			const { result } = renderHook(() => useRemoteHandlers(createMockDeps()));
			expect(typeof result.current.handleQuickActionsToggleRemoteControl).toBe('function');
		});

		it('sessionSshRemoteNames is a Map', () => {
			const { result } = renderHook(() => useRemoteHandlers(createMockDeps()));
			expect(result.current.sessionSshRemoteNames).toBeInstanceOf(Map);
		});
	});

	// ========================================================================
	// sessionSshRemoteNames
	// ========================================================================

	describe('sessionSshRemoteNames', () => {
		it('returns empty map when no sessions have SSH config', () => {
			const { result } = renderHook(() => useRemoteHandlers(createMockDeps()));
			expect(result.current.sessionSshRemoteNames.size).toBe(0);
		});

		it('maps session names to SSH remote config names', () => {
			const session = createMockSession({
				name: 'My Agent',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'remote-1',
				},
			});

			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'session-1',
			} as any);

			const deps = createMockDeps({
				sshRemoteConfigs: [{ id: 'remote-1', name: 'Production Server' }],
			});

			const { result } = renderHook(() => useRemoteHandlers(deps));

			expect(result.current.sessionSshRemoteNames.size).toBe(1);
			expect(result.current.sessionSshRemoteNames.get('My Agent')).toBe('Production Server');
		});

		it('skips sessions without enabled SSH config', () => {
			const session = createMockSession({
				name: 'Local Agent',
				sessionSshRemoteConfig: {
					enabled: false,
					remoteId: 'remote-1',
				},
			});

			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'session-1',
			} as any);

			const deps = createMockDeps({
				sshRemoteConfigs: [{ id: 'remote-1', name: 'Server' }],
			});

			const { result } = renderHook(() => useRemoteHandlers(deps));
			expect(result.current.sessionSshRemoteNames.size).toBe(0);
		});

		it('skips sessions with no matching SSH config', () => {
			const session = createMockSession({
				name: 'My Agent',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'nonexistent',
				},
			});

			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'session-1',
			} as any);

			const deps = createMockDeps({
				sshRemoteConfigs: [{ id: 'remote-1', name: 'Server' }],
			});

			const { result } = renderHook(() => useRemoteHandlers(deps));
			expect(result.current.sessionSshRemoteNames.size).toBe(0);
		});

		it('maps multiple sessions to their SSH configs', () => {
			const sessions = [
				createMockSession({
					id: 's1',
					name: 'Agent A',
					sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
				}),
				createMockSession({
					id: 's2',
					name: 'Agent B',
					sessionSshRemoteConfig: { enabled: true, remoteId: 'r2' },
				}),
				createMockSession({
					id: 's3',
					name: 'Local Agent',
				}),
			];

			useSessionStore.setState({
				sessions,
				activeSessionId: 's1',
			} as any);

			const deps = createMockDeps({
				sshRemoteConfigs: [
					{ id: 'r1', name: 'Prod' },
					{ id: 'r2', name: 'Staging' },
				],
			});

			const { result } = renderHook(() => useRemoteHandlers(deps));

			expect(result.current.sessionSshRemoteNames.size).toBe(2);
			expect(result.current.sessionSshRemoteNames.get('Agent A')).toBe('Prod');
			expect(result.current.sessionSshRemoteNames.get('Agent B')).toBe('Staging');
		});
	});

	// ========================================================================
	// handleQuickActionsToggleRemoteControl
	// ========================================================================

	describe('handleQuickActionsToggleRemoteControl', () => {
		it('calls toggleGlobalLive', async () => {
			const mockToggle = vi.fn().mockResolvedValue(undefined);
			const deps = createMockDeps({ toggleGlobalLive: mockToggle });

			const { result } = renderHook(() => useRemoteHandlers(deps));

			await act(async () => {
				await result.current.handleQuickActionsToggleRemoteControl();
			});

			expect(mockToggle).toHaveBeenCalledOnce();
		});

		it('shows LIVE notification when enabling', async () => {
			const mockSetFlash = vi.fn();
			useUIStore.setState({ setSuccessFlashNotification: mockSetFlash } as any);

			const deps = createMockDeps({ isLiveMode: false });
			const { result } = renderHook(() => useRemoteHandlers(deps));

			await act(async () => {
				await result.current.handleQuickActionsToggleRemoteControl();
			});

			expect(mockSetFlash).toHaveBeenCalledWith(expect.stringContaining('LIVE'));
		});

		it('shows OFFLINE notification when disabling', async () => {
			const mockSetFlash = vi.fn();
			useUIStore.setState({ setSuccessFlashNotification: mockSetFlash } as any);

			const deps = createMockDeps({ isLiveMode: true });
			const { result } = renderHook(() => useRemoteHandlers(deps));

			await act(async () => {
				await result.current.handleQuickActionsToggleRemoteControl();
			});

			expect(mockSetFlash).toHaveBeenCalledWith(expect.stringContaining('OFFLINE'));
		});
	});

	// ========================================================================
	// handleRemoteCommand event listener
	// ========================================================================

	describe('handleRemoteCommand event listener', () => {
		it('registers event listener on mount and removes on unmount', () => {
			const { unmount } = renderHook(() => useRemoteHandlers(createMockDeps()));

			expect(window.addEventListener).toHaveBeenCalledWith(
				'maestro:remoteCommand',
				expect.any(Function)
			);

			unmount();

			expect(window.removeEventListener).toHaveBeenCalledWith(
				'maestro:remoteCommand',
				expect.any(Function)
			);
		});

		it('dispatches terminal commands via runCommand', async () => {
			const session = createMockSession({ inputMode: 'terminal' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});

			renderHook(() => useRemoteHandlers(deps));

			// Get the registered event handler
			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			// Dispatch a terminal command
			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'ls -la',
							inputMode: 'terminal',
						},
					})
				);
			});

			expect(window.maestro.process.runCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'session-1',
					command: 'ls -la',
				})
			);
		});

		it('resolves the requested pinned tab before provider lookup and spawn', async () => {
			const session = createMockSession({
				inputMode: 'ai',
				customModel: 'opus',
				providerOverrides: { codex: { customPath: '/bin/codex', customModel: 'gpt-selected' } },
			});
			const tab = session.aiTabs[0];
			tab.tabProvider = 'codex';
			tab.agentSessionId = 'codex-native';
			useSessionStore.setState({ sessions: [session] });
			vi.mocked(window.maestro.agents.get).mockResolvedValue({
				id: 'codex',
				command: 'codex',
				args: ['exec'],
			} as any);
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } })));
			await act(async () => {
				await getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: session.id, tabId: tab.id, command: 'use this harness' },
					})
				);
			});
			expect(window.maestro.agents.get).toHaveBeenCalledWith('codex');
			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					toolType: 'codex',
					agentSessionId: 'codex-native',
					sessionCustomModel: 'gpt-selected',
					runOnOverride: { type: 'provider' },
				})
			);
		});

		it('carries the existing-tab admission ID to native spawn', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			const tabId = session.aiTabs[0].id;
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } })));
			const handler = (window.addEventListener as any).mock.calls.find(
				(c: any[]) => c[0] === 'maestro:remoteCommand'
			)[1];
			await act(async () =>
				handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: session.id,
							tabId,
							command: 'work',
							inputMode: 'ai',
							pianolaDispatchId: 'dispatch-id',
						},
					})
				)
			);
			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: `${session.id}-ai-${tabId}`,
					pianolaDispatchId: 'dispatch-id',
				})
			);
		});

		it('routes a pending tab through the translation queue with its settings and images', async () => {
			const session = createMockSession({
				inputMode: 'ai',
				customModel: 'opus',
				customEffort: 'high',
			});
			session.aiTabs[0].providerSessions = { codex: { agentSessionId: 'parked-source' } };
			useSessionStore.setState({ sessions: [session] });
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } })));
			await act(async () => {
				await getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: session.id,
							command: 'keep context',
							images: ['data:image/png;base64,eA=='],
							receiptChannel: 'receipt',
						},
					})
				);
			});
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([
				expect.objectContaining({
					text: 'keep context',
					tabId: 'tab-1',
					images: ['data:image/png;base64,eA=='],
					turnSettings: expect.objectContaining({
						provider: 'claude-code',
						model: 'opus',
						effort: 'high',
						runOn: { type: 'provider' },
					}),
				}),
			]);
			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
				'receipt',
				true,
				undefined
			);
		});

		describe('an agent coming home from a host (F11)', () => {
			const liftedTo = { peer: 'build-box', agentId: 'host-1', at: 1 };

			async function sendTo(session: Session, extra: Record<string, unknown> = {}) {
				useSessionStore.setState({ sessions: [session], activeSessionId: session.id } as any);
				renderHook(() =>
					useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } }))
				);
				const handler = (window.addEventListener as any).mock.calls.find(
					(call: any[]) => call[0] === 'maestro:remoteCommand'
				)[1];
				await act(async () => {
					await handler(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								tabId: session.aiTabs[0].id,
								command: 'run the tests',
								inputMode: 'ai',
								receiptChannel: 'receipt-1',
								...extra,
							},
						})
					);
				});
			}

			it('queues a dispatch while hosting is off, never spawns, and reports delivery', async () => {
				useSettingsStore.setState({ federationHostedAgents: false } as any);
				const session = createMockSession({ inputMode: 'ai', liftedTo } as any);

				await sendTo(session);

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				const queue = useSessionStore.getState().sessions[0].executionQueue ?? [];
				expect(queue).toHaveLength(1);
				expect(queue[0]).toMatchObject({ tabId: session.aiTabs[0].id, text: 'run the tests' });
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
					'receipt-1',
					true,
					undefined,
					{ itemId: queue[0].id, position: 1 }
				);
			});

			it.each(['stable', 'restored'] as const)(
				'checks %s tab lifetime before queueing a return-home prompt',
				async (lifetime) => {
					useSettingsStore.setState({ federationHostedAgents: false });
					clearCapabilitiesCache();
					const capabilities =
						Promise.withResolvers<
							Awaited<ReturnType<typeof window.maestro.agents.getCapabilities>>
						>();
					vi.mocked(window.maestro.agents.getCapabilities).mockReturnValueOnce(
						capabilities.promise
					);
					const session = createBusyTabSession({ liftedTo });
					const target = session.aiTabs[0];
					session.aiTabs.push({ ...target, id: 'sibling', state: 'idle' });
					useSessionStore.setState({ sessions: [session] });
					renderHook(() =>
						useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } }))
					);

					await act(async () => {
						const pending = getRemoteCommandHandler()(
							new CustomEvent('maestro:remoteCommand', {
								detail: {
									sessionId: session.id,
									tabId: target.id,
									command: 'Queue while coming home',
									inputMode: 'ai',
									receiptChannel: 'come-home',
									force: true,
								},
							})
						);
						expect(window.maestro.agents.getCapabilities).toHaveBeenCalledOnce();
						if (lifetime === 'restored') {
							const closed = closeTab(session, target.id)!.session;
							useSessionStore.setState({ sessions: [closed] });
							const restored = restoreOrphanedTab(closed, target.id)!;
							expect(restored.tab).toBe(target);
							useSessionStore.setState({ sessions: [restored.session] });
						}
						capabilities.resolve(AGENT_CAPABILITIES['claude-code']);
						await pending;
					});

					const queue = useSessionStore.getState().sessions[0].executionQueue;
					const receipt = window.maestro.process.sendRemoteCommandReceipt;
					expect(window.maestro.process.spawn).not.toHaveBeenCalled();
					if (lifetime === 'restored') {
						expect(queue).toEqual([]);
						expect(receipt).toHaveBeenCalledExactlyOnceWith(
							'come-home',
							false,
							'command-target-unavailable'
						);
					} else {
						expect(queue).toEqual([
							expect.objectContaining({ tabId: target.id, text: 'Queue while coming home' }),
						]);
						expect(receipt).toHaveBeenCalledExactlyOnceWith('come-home', true, undefined, {
							itemId: queue[0].id,
							position: 1,
						});
					}
				}
			);

			it('refuses a managed dispatch: its admission identity is not dropped into a plain queue item', async () => {
				useSettingsStore.setState({ federationHostedAgents: false } as any);
				const session = createMockSession({ inputMode: 'ai', liftedTo } as any);

				await sendTo(session, { pianolaDispatchId: 'dispatch-1' });

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions[0].executionQueue ?? []).toHaveLength(0);
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
					'receipt-1',
					false,
					'DispatchTargetUnavailable'
				);
			});

			it('refuses a managed dispatch when hosting turns off while capabilities resolve', async () => {
				// Hosting is on when the guard runs, so the agent is not coming home yet; it
				// turns off during the awaited capability read, and the agent is coming home
				// by the time the hold is reached.
				useSettingsStore.setState({ federationHostedAgents: true } as any);
				clearCapabilitiesCache();
				(window as any).maestro.agents.getCapabilities = vi.fn(async () => {
					useSettingsStore.setState({ federationHostedAgents: false } as any);
					return { ...DEFAULT_CAPABILITIES, supportsBatchMode: true };
				});
				const session = createMockSession({ inputMode: 'ai', liftedTo } as any);

				await sendTo(session, { pianolaDispatchId: 'dispatch-1' });

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions[0].executionQueue ?? []).toHaveLength(0);
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
					'receipt-1',
					false,
					'DispatchTargetUnavailable'
				);
			});

			it('queues a forced dispatch too: force lifts a busy tab, not the host owning the session', async () => {
				useSettingsStore.setState({ federationHostedAgents: false } as any);
				const session = createMockSession({ inputMode: 'ai', liftedTo } as any);

				await sendTo(session, { force: true });

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions[0].executionQueue ?? []).toHaveLength(1);
			});

			it('queues a saved slash command as that command, not as plain text', async () => {
				useSettingsStore.setState({ federationHostedAgents: false } as any);
				const session = createMockSession({ inputMode: 'ai', liftedTo } as any);
				useSessionStore.setState({ sessions: [session], activeSessionId: session.id } as any);
				renderHook(() =>
					useRemoteHandlers(
						createMockDeps({
							sessionsRef: { current: [session] },
							customAICommandsRef: {
								current: [{ command: '/deploy', description: 'Deploy', prompt: 'Deploy it' }],
							},
						} as any)
					)
				);
				const handler = (window.addEventListener as any).mock.calls.find(
					(call: any[]) => call[0] === 'maestro:remoteCommand'
				)[1];
				await act(async () => {
					await handler(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								tabId: session.aiTabs[0].id,
								command: '/deploy now',
								inputMode: 'ai',
								receiptChannel: 'receipt-1',
							},
						})
					);
				});

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				const queue = useSessionStore.getState().sessions[0].executionQueue ?? [];
				expect(queue).toHaveLength(1);
				expect(queue[0]).toMatchObject({ type: 'command' });
			});

			it('refuses when its pinned tab is gone, never queues into another tab', async () => {
				useSettingsStore.setState({ federationHostedAgents: false } as any);
				const session = createMockSession({ inputMode: 'ai', liftedTo } as any);
				// The store no longer has the tab the sender pinned (it closed meanwhile).
				useSessionStore.setState({
					sessions: [{ ...session, aiTabs: [{ ...session.aiTabs[0], id: 'other-tab' }] }],
					activeSessionId: session.id,
				} as any);
				renderHook(() =>
					useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } }))
				);
				const handler = (window.addEventListener as any).mock.calls.find(
					(call: any[]) => call[0] === 'maestro:remoteCommand'
				)[1];
				await act(async () => {
					await handler(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								tabId: session.aiTabs[0].id,
								command: 'run the tests',
								inputMode: 'ai',
								receiptChannel: 'receipt-1',
							},
						})
					);
				});

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions[0].executionQueue ?? []).toHaveLength(0);
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
					'receipt-1',
					false,
					'command-target-unavailable'
				);
			});

			it('leaves an agent that was never moved alone: it spawns at once', async () => {
				useSettingsStore.setState({ federationHostedAgents: false } as any);
				const session = createMockSession({ inputMode: 'ai' });

				await sendTo(session);

				expect(window.maestro.process.spawn).toHaveBeenCalled();
				expect(useSessionStore.getState().sessions[0].executionQueue ?? []).toHaveLength(0);
			});
		});

		it('dispatches AI commands via spawn', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'explain this code',
							inputMode: 'ai',
						},
					})
				);
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					prompt: 'explain this code',
				})
			);
		});

		// A prompt another agent's `maestro-cli dispatch` sent carries the place in
		// the consult chain its turn takes. It has to reach the spawn, and the
		// retry snapshot, or the delegated turn would root a fresh budget.
		it('hands the spawn and the retry snapshot the consult chain of a dispatched command', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});
			noteDirectDispatchMock.mockClear();

			renderHook(() => useRemoteHandlers(deps));

			const handler = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			)[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'take this over',
							inputMode: 'ai',
							consultChain: { chainId: 'chain-a', depth: 2 },
						},
					})
				);
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					prompt: 'take this over',
					consultChain: { chainId: 'chain-a', depth: 2 },
				})
			);
			for (const [, item] of noteDirectDispatchMock.mock.calls) {
				expect(item.consultChain).toEqual({ chainId: 'chain-a', depth: 2 });
			}
		});

		it('adds no consult chain to the spawn of a command that carries none', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const handler = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			)[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'explain this code', inputMode: 'ai' },
					})
				);
			});

			expect((window.maestro.process.spawn as any).mock.calls[0][0]).not.toHaveProperty(
				'consultChain'
			);
		});

		// A command that lands on an agent set to the Auto model: the tab takes
		// the turn, the model router is asked, and the spawn launches on what it
		// answers, exactly as a message typed in the composer does.
		describe('an agent on the Auto model', () => {
			const routeTurn = vi.fn();
			const send = async (session: Session, command: string) => {
				useSessionStore.setState({ sessions: [session], activeSessionId: session.id } as any);
				(window as any).maestro.localModels = { routeTurn };
				const deps = createMockDeps({ sessionsRef: { current: [session] } });
				renderHook(() => useRemoteHandlers(deps));
				const handler = (window.addEventListener as any).mock.calls.find(
					(call: any[]) => call[0] === 'maestro:remoteCommand'
				)[1];
				await act(async () => {
					await handler(
						new CustomEvent('maestro:remoteCommand', {
							detail: { sessionId: session.id, command, inputMode: 'ai' },
						})
					);
				});
				return (window.maestro.process.spawn as any).mock.calls[0]?.[0];
			};

			beforeEach(() => {
				routeTurn.mockReset();
				routeTurn.mockResolvedValue({
					tier: 'high',
					effort: 'medium',
					engine: { id: 'embedding-router', label: 'Embedding router', calibrated: false },
					latencyMs: 25,
				});
			});

			it('spawns on the tier and effort the router chose', async () => {
				const spawned = await send(
					createMockSession({ inputMode: 'ai', customModel: 'auto' }),
					'design the migration'
				);

				expect(routeTurn).toHaveBeenCalledWith(
					expect.objectContaining({
						prompt: 'design the migration',
						agentId: 'session-1',
						tabId: 'tab-1',
					})
				);
				expect(spawned.sessionCustomModel).toBe('opus');
				expect(spawned.sessionCustomEffort).toBe('high');
				expect(useSessionStore.getState().sessions[0].aiTabs[0].turnAuto?.status).toBe('routed');
			});

			it('runs on the agent default when the router gives no decision', async () => {
				routeTurn.mockResolvedValue({ skipped: 'timeout', detail: 'slow', latencyMs: 400 });

				const spawned = await send(
					createMockSession({ inputMode: 'ai', customModel: 'auto', customEffort: 'low' }),
					'design the migration'
				);

				expect(spawned.sessionCustomModel).toBeUndefined();
				expect(spawned.sessionCustomEffort).toBe('low');
				expect(useSessionStore.getState().sessions[0].aiTabs[0].turnAuto?.status).toBe(
					'no-decision'
				);
			});

			it('asks the router nothing, and passes what it always passed, on a named model', async () => {
				const spawned = await send(
					createMockSession({ inputMode: 'ai', customModel: 'sonnet', customEffort: 'low' }),
					'design the migration'
				);

				expect(routeTurn).not.toHaveBeenCalled();
				expect(spawned.sessionCustomModel).toBe('sonnet');
				expect(spawned.sessionCustomEffort).toBe('low');
			});
		});

		it('consults the mentioned agent instead of spawning when the prompt leads with @mention', async () => {
			// A CLI-dispatched "@Reviewer look at this" is addressed at Reviewer
			// only: no local turn, but the consult MUST fire (it used to be inert -
			// the remote path never planned mentions, so the target was never asked).
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({ sessionsRef: { current: [session] } });
			const plan = { targetSessionIds: ['reviewer-1'], suppressLocal: true };
			vi.mocked(planCrossAgentMentions).mockReturnValueOnce(plan as any);

			renderHook(() => useRemoteHandlers(deps));
			const handler = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			)[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: '@Reviewer look at this',
							inputMode: 'ai',
							receiptChannel: 'receipt-1',
						},
					})
				);
			});

			expect(planCrossAgentMentions).toHaveBeenCalledWith(
				'@Reviewer look at this',
				'session-1',
				undefined
			);
			expect(dispatchCrossAgentMentions).toHaveBeenCalledWith(
				plan,
				'@Reviewer look at this',
				expect.objectContaining({ id: 'session-1' }),
				'tab-1',
				undefined,
				// No consult chain on the command, so none for its mentions.
				{ consultChain: undefined }
			);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			// Delivery is acked: the consult IS the dispatch.
			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
				'receipt-1',
				true,
				undefined
			);
			// The user's bubble still lands in the tab so the consult reply has context.
			const tab = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(tab.logs).toEqual([
				expect.objectContaining({ source: 'user', text: '@Reviewer look at this' }),
			]);
		});

		it('plans the mention with a dispatch --routing, which wins over the wording', async () => {
			// "fix it, @Reviewer too" reads as parallel; `--routing consult-first`
			// must plan it as consult-first, the way the composer strip's pick does.
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({ sessionsRef: { current: [session] } });
			const plan = {
				targetSessionIds: ['reviewer-1'],
				routing: 'consult-first',
				inferredRouting: 'parallel',
				routingSource: 'explicit',
				suppressLocal: true,
			};
			vi.mocked(planCrossAgentMentions).mockReturnValueOnce(plan as any);

			renderHook(() => useRemoteHandlers(deps));
			const handler = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			)[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'fix it, @Reviewer too',
							inputMode: 'ai',
							mentionRouting: 'consult-first',
						},
					})
				);
			});

			expect(planCrossAgentMentions).toHaveBeenCalledWith(
				'fix it, @Reviewer too',
				'session-1',
				'consult-first'
			);
			expect(dispatchCrossAgentMentions).toHaveBeenCalledWith(
				plan,
				'fix it, @Reviewer too',
				expect.objectContaining({ id: 'session-1' }),
				'tab-1',
				undefined,
				{ consultChain: undefined }
			);
			// Consult first: this agent answers when the hold releases, not now.
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('drops a leading @mention when the agent has no AI tab to anchor the reply', async () => {
			// `suppressLocal` means "this agent must not be sent to". With no tab
			// there is nowhere to stream the consult's reply, so the dispatch is
			// dropped and reported as undelivered. Falling through to the spawn
			// would hand the local agent a message addressed to someone else.
			const session = createMockSession({ inputMode: 'ai', aiTabs: [], activeTabId: '' });
			const deps = createMockDeps({ sessionsRef: { current: [session] } });
			const plan = { targetSessionIds: ['reviewer-1'], suppressLocal: true };
			vi.mocked(planCrossAgentMentions).mockReturnValueOnce(plan as any);

			renderHook(() => useRemoteHandlers(deps));
			const handler = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			)[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: '@Reviewer look at this',
							inputMode: 'ai',
							receiptChannel: 'receipt-1',
						},
					})
				);
			});

			expect(dispatchCrossAgentMentions).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
				'receipt-1',
				false,
				'no-target-tab-for-mention'
			);
		});

		it('spawns AND consults when the @mention is not leading', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({ sessionsRef: { current: [session] } });
			const plan = { targetSessionIds: ['reviewer-1'], suppressLocal: false };
			vi.mocked(planCrossAgentMentions).mockReturnValueOnce(plan as any);

			renderHook(() => useRemoteHandlers(deps));
			const handler = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			)[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'fix it, then ask @Reviewer',
							inputMode: 'ai',
						},
					})
				);
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ prompt: 'fix it, then ask @Reviewer' })
			);
			expect(dispatchCrossAgentMentions).toHaveBeenCalledWith(
				plan,
				'fix it, then ask @Reviewer',
				expect.objectContaining({ id: 'session-1' }),
				'tab-1',
				undefined,
				{ consultChain: undefined }
			);
		});

		// A command another agent's `maestro-cli dispatch` sent arrives in that
		// agent's consult chain. A mention in it is that agent's consult, so the
		// chain goes with it and main spends from it.
		it.each([
			['a leading @mention', '@Reviewer look at this', true],
			['a trailing @mention', 'fix it, then ask @Reviewer', false],
		])('hands the chain of a dispatched command to %s', async (_what, command, suppressLocal) => {
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({ sessionsRef: { current: [session] } });
			const plan = { targetSessionIds: ['reviewer-1'], suppressLocal };
			vi.mocked(planCrossAgentMentions).mockReturnValueOnce(plan as any);

			renderHook(() => useRemoteHandlers(deps));
			const handler = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			)[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command,
							inputMode: 'ai',
							consultChain: { chainId: 'chain-a', depth: 1 },
						},
					})
				);
			});

			expect(dispatchCrossAgentMentions).toHaveBeenCalledWith(
				plan,
				command,
				expect.objectContaining({ id: 'session-1' }),
				'tab-1',
				undefined,
				{ consultChain: { chainId: 'chain-a', depth: 1 } }
			);
		});

		describe('tab auto-naming (issue #1531)', () => {
			const dispatch = async (deps: UseRemoteHandlersDeps, command: string) => {
				renderHook(() => useRemoteHandlers(deps));
				const handler = (window.addEventListener as any).mock.calls.find(
					(call: any[]) => call[0] === 'maestro:remoteCommand'
				)[1];
				await act(async () => {
					await handler(
						new CustomEvent('maestro:remoteCommand', {
							detail: { sessionId: 'session-1', command, inputMode: 'ai' },
						})
					);
				});
			};

			beforeEach(() => {
				vi.mocked(requestTabAutoNameForMessage).mockClear();
			});

			it('names the target tab from a dispatched AI message', async () => {
				const session = createMockSession({ inputMode: 'ai' });
				await dispatch(
					createMockDeps({ sessionsRef: { current: [session] } }),
					'explain this code'
				);

				expect(requestTabAutoNameForMessage).toHaveBeenCalledTimes(1);
				expect(requestTabAutoNameForMessage).toHaveBeenCalledWith(
					expect.objectContaining({ id: 'session-1' }),
					'tab-1',
					'explain this code',
					'remote'
				);
			});

			it('names the tab a leading @mention lands its bubble in, without spawning', async () => {
				const session = createMockSession({ inputMode: 'ai' });
				vi.mocked(planCrossAgentMentions).mockReturnValueOnce({
					targetSessionIds: ['reviewer-1'],
					suppressLocal: true,
				} as any);
				await dispatch(
					createMockDeps({ sessionsRef: { current: [session] } }),
					'@Reviewer look at this'
				);

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(requestTabAutoNameForMessage).toHaveBeenCalledTimes(1);
				expect(requestTabAutoNameForMessage).toHaveBeenCalledWith(
					expect.objectContaining({ id: 'session-1' }),
					'tab-1',
					'@Reviewer look at this',
					'remote'
				);
			});

			it('does not name a tab from a matched slash command, as the composer does not', async () => {
				const session = createMockSession({ inputMode: 'ai' });
				await dispatch(
					createMockDeps({
						sessionsRef: { current: [session] },
						customAICommandsRef: {
							current: [{ command: '/deploy', description: 'Deploy', prompt: 'Deploy it' }],
						},
					}),
					'/deploy'
				);

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([
					expect.objectContaining({ type: 'command', command: '/deploy', tabId: 'tab-1' }),
				]);
				expect(requestTabAutoNameForMessage).not.toHaveBeenCalled();
			});

			it('does not name a tab for a dispatch that is dropped before it runs', async () => {
				const session = createBusyTabSession();
				await dispatch(createMockDeps({ sessionsRef: { current: [session] } }), 'explain this');

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(requestTabAutoNameForMessage).not.toHaveBeenCalled();
			});
		});

		it('includes appendSystemPrompt for new sessions (no agentSessionId)', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'hello',
							inputMode: 'ai',
						},
					})
				);
			});

			expect(window.maestro.prompts.get).toHaveBeenCalledWith('maestro-system-prompt');
			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					appendSystemPrompt: expect.any(String),
				})
			);
		});

		it('still passes appendSystemPrompt for resumed sessions (Claude Code does not persist --append-system-prompt across resume)', async () => {
			const session = createMockSession({
				inputMode: 'ai',
				aiTabs: [
					{
						id: 'tab-1',
						name: 'Tab 1',
						inputValue: '',
						logs: [],
						stagedImages: [],
						agentSessionId: 'existing-session-123',
					} as any,
				],
			});
			useSessionStore.setState({ sessions: [session] });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'hello',
							inputMode: 'ai',
						},
					})
				);
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					appendSystemPrompt: expect.any(String),
				})
			);
		});

		describe('New Session Message', () => {
			async function dispatchHello(agentSessionId?: string) {
				const session = createMockSession({
					inputMode: 'ai',
					newSessionMessage: 'Always check linting',
					aiTabs: [
						{
							id: 'tab-1',
							name: 'Tab 1',
							inputValue: '',
							logs: [],
							stagedImages: [],
							agentSessionId,
						} as any,
					],
				});
				useSessionStore.setState({ sessions: [session] });
				const deps = createMockDeps({ sessionsRef: { current: [session] } });

				renderHook(() => useRemoteHandlers(deps));

				const handler = (window.addEventListener as any).mock.calls.find(
					(call: any[]) => call[0] === 'maestro:remoteCommand'
				)[1];

				await act(async () => {
					await handler(
						new CustomEvent('maestro:remoteCommand', {
							detail: { sessionId: 'session-1', command: 'hello', inputMode: 'ai' },
						})
					);
				});
			}

			it('prefixes a dispatch that opens the tab (no provider session yet)', async () => {
				await dispatchHello();

				expect(window.maestro.process.spawn).toHaveBeenCalledWith(
					expect.objectContaining({ prompt: 'Always check linting\n\n---\n\nhello' })
				);
			});

			it('leaves a dispatch into an existing conversation alone', async () => {
				await dispatchHello('existing-session-123');

				expect(window.maestro.process.spawn).toHaveBeenCalledWith(
					expect.objectContaining({ prompt: 'hello' })
				);
			});
		});

		it('ignores command when session not found', async () => {
			const deps = createMockDeps({
				sessionsRef: { current: [] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'nonexistent',
							command: 'test',
						},
					})
				);
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(window.maestro.process.runCommand).not.toHaveBeenCalled();
		});

		it('skips AI commands when the target tab is mid-turn', async () => {
			const session = createBusyTabSession();
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'test',
							inputMode: 'ai',
						},
					})
				);
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('skips unsupported agent types for AI mode', async () => {
			const session = createMockSession({
				inputMode: 'ai',
				toolType: 'terminal' as any,
			});
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'test',
							inputMode: 'ai',
						},
					})
				);
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('handles slash commands by looking up custom commands', async () => {
			const customCommand: CustomAICommand = {
				command: '/deploy',
				description: 'Deploy the app',
				prompt: 'Deploy the application to production',
			};

			const session = createMockSession({ inputMode: 'ai' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				customAICommandsRef: { current: [customCommand] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: '/deploy',
							inputMode: 'ai',
						},
					})
				);
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([
				expect.objectContaining({
					type: 'command',
					command: '/deploy',
					commandArgs: '',
					tabId: 'tab-1',
				}),
			]);
		});

		it('uses SSH remote CWD for terminal commands on remote sessions', async () => {
			const session = createMockSession({
				inputMode: 'terminal',
				sshRemoteId: 'remote-1',
				remoteCwd: '/remote/path',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'remote-1',
				},
			});
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'pwd',
							inputMode: 'terminal',
						},
					})
				);
			});

			expect(window.maestro.process.runCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					cwd: '/remote/path',
				})
			);
		});

		it('sets session state to busy when dispatching terminal command', async () => {
			const session = createMockSession({ inputMode: 'terminal' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'ls',
							inputMode: 'terminal',
						},
					})
				);
			});

			const sessions = useSessionStore.getState().sessions;
			const updatedSession = sessions.find((s) => s.id === 'session-1');
			expect(updatedSession?.state).toBe('busy');
			expect(updatedSession?.busySource).toBe('terminal');
		});

		it('handles terminal command errors gracefully', async () => {
			(window.maestro.process.runCommand as any).mockRejectedValue(new Error('Connection refused'));

			const session = createMockSession({ inputMode: 'terminal' });
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
			});

			renderHook(() => useRemoteHandlers(deps));

			const addListenerCall = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			);
			const handler = addListenerCall[1];

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'ls',
							inputMode: 'terminal',
						},
					})
				);
			});

			// Session should be reset to idle
			const sessions = useSessionStore.getState().sessions;
			const updatedSession = sessions.find((s) => s.id === 'session-1');
			expect(updatedSession?.state).toBe('idle');
			// Error should be in shell logs
			const lastLog = updatedSession?.shellLogs[updatedSession.shellLogs.length - 1];
			expect(lastLog?.text).toContain('Connection refused');
		});
	});

	// ========================================================================
	// Return stability
	// ========================================================================

	describe('return stability', () => {
		it('maintains stable handler references when deps are stable', () => {
			const deps = createMockDeps();
			const { result, rerender } = renderHook(() => useRemoteHandlers(deps));

			const first = result.current.handleQuickActionsToggleRemoteControl;
			rerender();
			expect(result.current.handleQuickActionsToggleRemoteControl).toBe(first);
		});
	});

	// ========================================================================
	// handleRemoteCommand - Terminal mode edge cases
	// ========================================================================

	describe('handleRemoteCommand - terminal mode edge cases', () => {
		it('appends user command text to shellLogs', async () => {
			const session = createMockSession({ inputMode: 'terminal', shellLogs: [] });
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'echo hello', inputMode: 'terminal' },
					})
				);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			// First shellLog entry should be the user command
			expect(updated?.shellLogs.length).toBeGreaterThanOrEqual(1);
			expect(updated?.shellLogs[0].text).toBe('echo hello');
			expect(updated?.shellLogs[0].source).toBe('user');
		});

		it('falls back to workingDirOverride when remoteCwd is undefined on SSH session', async () => {
			const session = createMockSession({
				inputMode: 'terminal',
				sshRemoteId: 'remote-1',
				remoteCwd: undefined,
				cwd: '/local/path',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'remote-1',
					workingDirOverride: '/override/path',
				},
			});
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'pwd', inputMode: 'terminal' },
					})
				);
			});

			expect(window.maestro.process.runCommand).toHaveBeenCalledWith(
				expect.objectContaining({ cwd: '/override/path' })
			);
		});

		it('falls back to session.cwd when no SSH config and no shellCwd', async () => {
			const session = createMockSession({
				inputMode: 'terminal',
				cwd: '/my/project',
				shellCwd: undefined,
			} as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'ls', inputMode: 'terminal' },
					})
				);
			});

			expect(window.maestro.process.runCommand).toHaveBeenCalledWith(
				expect.objectContaining({ cwd: '/my/project' })
			);
		});

		it('handles non-Error thrown value in terminal command error path', async () => {
			(window.maestro.process.runCommand as any).mockRejectedValue('string error value');

			const session = createMockSession({ inputMode: 'terminal' });
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'bad-cmd', inputMode: 'terminal' },
					})
				);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.state).toBe('idle');
			// The error message should use "Unknown error" because it's not an Error instance
			const errorLog = updated?.shellLogs.find((l) => l.source === 'system');
			expect(errorLog?.text).toContain('Unknown error');
		});

		it('passes sessionSshRemoteConfig to runCommand', async () => {
			const sshConfig = { enabled: true, remoteId: 'remote-1' };
			const session = createMockSession({
				inputMode: 'terminal',
				sshRemoteId: 'remote-1',
				remoteCwd: '/remote',
				sessionSshRemoteConfig: sshConfig,
			});
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'ls', inputMode: 'terminal' },
					})
				);
			});

			expect(window.maestro.process.runCommand).toHaveBeenCalledWith(
				expect.objectContaining({ sessionSshRemoteConfig: sshConfig })
			);
		});
	});

	// ========================================================================
	// handleRemoteCommand - AI mode edge cases
	// ========================================================================

	describe('handleRemoteCommand - AI mode edge cases', () => {
		it.each(['exec', 'app-server', undefined] as const)(
			'passes the Codex transport preference %s to the bound native spawn',
			async (codexTransport) => {
				const session = createMockSession({ inputMode: 'ai', toolType: 'codex', codexTransport });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
				const deps = createMockDeps({ sessionsRef: { current: [session] } });

				renderHook(() => useRemoteHandlers(deps));
				const handler = getRemoteCommandHandler();

				await act(async () => {
					await handler(
						new CustomEvent('maestro:remoteCommand', {
							detail: { sessionId: 'session-1', command: 'help me', inputMode: 'ai' },
						})
					);
				});

				expect(window.maestro.process.spawn).toHaveBeenCalledWith(
					expect.objectContaining({ prompt: 'help me', toolType: 'codex', codexTransport })
				);
			}
		);

		it('supports opencode agent type for AI mode', async () => {
			const session = createMockSession({ inputMode: 'ai', toolType: 'opencode' as any });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'explain', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ prompt: 'explain', toolType: 'opencode' })
			);
		});

		it('accepts factory-droid agent type (has supportsBatchMode capability)', async () => {
			const session = createMockSession({ inputMode: 'ai', toolType: 'factory-droid' as any });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'test', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
		});

		it('rejects terminal agent type (no supportsBatchMode capability)', async () => {
			const session = createMockSession({ inputMode: 'ai', toolType: 'terminal' as any });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'test', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		// V1 regression: a cache MISS used to read as "unsupported" (the
		// conservative DEFAULT_CAPABILITIES fallback), so any dispatch to an agent
		// type the user had not opened this renderer session was silently dropped.
		it('resolves capabilities on a cache miss instead of dropping the command', async () => {
			clearCapabilitiesCache();
			(window.maestro.agents.getCapabilities as any).mockResolvedValue({
				...DEFAULT_CAPABILITIES,
				supportsBatchMode: true,
			});

			const session = createMockSession({ inputMode: 'ai', toolType: 'opencode' as any });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'explain', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.agents.getCapabilities).toHaveBeenCalledWith('opencode');
			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ prompt: 'explain', toolType: 'opencode' })
			);
			// The resolved value is seeded into the cache, so the next dispatch is free.
			expect(getCachedCapabilities('opencode')?.supportsBatchMode).toBe(true);
		});

		it('still drops the command when resolved capabilities say supportsBatchMode is false', async () => {
			clearCapabilitiesCache();
			(window.maestro.agents.getCapabilities as any).mockResolvedValue({
				...DEFAULT_CAPABILITIES,
				supportsBatchMode: false,
			});

			const session = createMockSession({ inputMode: 'ai', toolType: 'terminal' as any });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'test', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.agents.getCapabilities).toHaveBeenCalledWith('terminal');
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('does not re-fetch when the cache already holds a false answer', async () => {
			const session = createMockSession({ inputMode: 'ai', toolType: 'terminal' as any });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'test', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.agents.getCapabilities).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('drops the command when capability resolution fails', async () => {
			clearCapabilitiesCache();
			(window.maestro.agents.getCapabilities as any).mockRejectedValue(new Error('IPC down'));

			const session = createMockSession({ inputMode: 'ai', toolType: 'opencode' as any });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'test', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('forwards a literal provider slash command from new-tab dispatch unchanged', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } })));

			await act(async () => {
				await getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: '/compact',
							inputMode: 'ai',
							literalPrompt: true,
						},
					})
				);
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ prompt: '/compact' })
			);
		});

		it('logs error and returns early for unknown slash commands', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				customAICommandsRef: { current: [] },
				speckitCommandsRef: { current: [] },
				openspecCommandsRef: { current: [] },
			});

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: '/nonexistent', inputMode: 'ai' },
					})
				);
			});

			// Should NOT spawn - unknown slash command is early-returned
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();

			// addLogToTab should have been called with an error log about the unknown command
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			const activeTab = updated?.aiTabs.find((t) => t.id === updated.activeTabId);
			const errorLog = activeTab?.logs.find(
				(l) => l.source === 'error' && l.text.includes('/nonexistent')
			);
			expect(errorLog).toBeTruthy();
		});

		it('uses speckitCommandsRef for slash command matching', async () => {
			const speckitCommand: CustomAICommand = {
				command: '/speckit-test',
				description: 'Speckit command',
				prompt: 'Speckit prompt text',
			};

			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				customAICommandsRef: { current: [] },
				speckitCommandsRef: { current: [speckitCommand] },
				openspecCommandsRef: { current: [] },
			});

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: '/speckit-test', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([
				expect.objectContaining({
					type: 'command',
					command: '/speckit-test',
					commandArgs: '',
					tabId: 'tab-1',
				}),
			]);
		});

		it('uses openspecCommandsRef for slash command matching', async () => {
			const openspecCommand: CustomAICommand = {
				command: '/openspec-run',
				description: 'OpenSpec command',
				prompt: 'OpenSpec prompt text',
			};

			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({
				sessionsRef: { current: [session] },
				customAICommandsRef: { current: [] },
				speckitCommandsRef: { current: [] },
				openspecCommandsRef: { current: [openspecCommand] },
			});

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: '/openspec-run', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([
				expect.objectContaining({
					type: 'command',
					command: '/openspec-run',
					commandArgs: '',
					tabId: 'tab-1',
				}),
			]);
		});

		it('returns early when agent config is not found', async () => {
			(window.maestro.agents.get as any).mockResolvedValue(null);

			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'test', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it.each(['managed', 'normal', 'force'] as const)(
			'rechecks only managed session-wide availability after an unrelated tab starts (%s)',
			async (mode) => {
				const session = createMockSession();
				session.aiTabs.push({ ...session.aiTabs[0], id: 'tab-2', state: 'idle', logs: [] });
				useSessionStore.setState({ sessions: [session] });
				const sessionsRef = { current: [session] };
				renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef })));
				const config =
					Promise.withResolvers<Awaited<ReturnType<typeof window.maestro.agents.get>>>();
				vi.mocked(window.maestro.agents.get).mockReturnValueOnce(config.promise);

				await act(async () => {
					const pending = getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								tabId: 'tab-1',
								command: 'First target',
								inputMode: 'ai',
								receiptChannel: 'receipt',
								...(mode === 'managed' && { pianolaDispatchId: 'admission' }),
								...(mode === 'force' && { force: true }),
							},
						})
					);
					expect(window.maestro.agents.get).toHaveBeenCalledTimes(1);
					const updated: Session = {
						...session,
						state: 'busy',
						busySource: 'ai',
						aiTabs: [
							session.aiTabs[0],
							{ ...session.aiTabs[1], state: 'busy', thinkingStartTime: 42 },
						],
					};
					useSessionStore.setState({ sessions: [updated] });
					sessionsRef.current = [updated];
					config.resolve({ command: 'claude', args: [] } as Awaited<
						ReturnType<typeof window.maestro.agents.get>
					>);
					await pending;
				});

				const live = useSessionStore.getState().sessions[0];
				expect(live.aiTabs[1]).toMatchObject({ state: 'busy', thinkingStartTime: 42, logs: [] });
				if (mode === 'managed') {
					expect(window.maestro.process.spawn).not.toHaveBeenCalled();
					expect(requestTabAutoNameForMessage).not.toHaveBeenCalled();
					expect(live.aiTabs[0].logs).toEqual([]);
					expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
						'receipt',
						false,
						'DispatchTargetUnavailable'
					);
					return;
				}
				expect(window.maestro.process.spawn).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						sessionId: 'session-1-ai-tab-1',
					})
				);
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
					'receipt',
					true,
					undefined
				);
			}
		);

		it.each([false, true])(
			'checks live busy state before a leading mention after capability lookup (force=%s)',
			async (force) => {
				clearCapabilitiesCache();
				const capabilities =
					Promise.withResolvers<
						Awaited<ReturnType<typeof window.maestro.agents.getCapabilities>>
					>();
				vi.mocked(window.maestro.agents.getCapabilities).mockReturnValueOnce(capabilities.promise);
				const session = createMockSession();
				const target = session.aiTabs[0];
				useSessionStore.setState({ sessions: [session] });
				renderHook(() =>
					useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } }))
				);
				vi.mocked(planCrossAgentMentions).mockReturnValueOnce({
					targetSessionIds: ['reviewer'],
					routing: 'only',
					inferredRouting: 'only',
					routingSource: 'wording',
					suppressLocal: true,
				});
				const command = '@Reviewer check this';
				await act(async () => {
					const pending = getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								tabId: target.id,
								command,
								inputMode: 'ai',
								force,
								receiptChannel: 'mention',
							},
						})
					);
					expect(window.maestro.agents.getCapabilities).toHaveBeenCalledOnce();
					updateAiTab(session.id, target.id, (tab) => ({
						...tab,
						state: 'busy',
						thinkingStartTime: 42,
					}));
					capabilities.resolve(AGENT_CAPABILITIES['claude-code']);
					await pending;
				});

				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(dispatchCrossAgentMentions).toHaveBeenCalledTimes(force ? 1 : 0);
				expect(useSessionStore.getState().sessions[0].aiTabs[0]).toMatchObject({
					state: 'busy',
					thinkingStartTime: 42,
					logs: force ? [expect.objectContaining({ text: command })] : [],
				});
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
					'mention',
					force,
					force ? undefined : 'tab-busy'
				);
			}
		);

		it.each([false, true])(
			'lets a forced leading mention append only after the pending remote spawn is confirmed (%s)',
			async (started) => {
				const session = createMockSession();
				useSessionStore.setState({ sessions: [session] });
				const sessionsRef = { current: [session] };
				renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef })));
				const start =
					Promise.withResolvers<Awaited<ReturnType<typeof window.maestro.process.spawn>>>();
				const spawn = vi.mocked(window.maestro.process.spawn);
				spawn.mockReturnValueOnce(start.promise);
				const send = (command: string, force = false) =>
					getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								tabId: 'tab-1',
								inputMode: 'ai',
								command,
								force,
								receiptChannel: command,
							},
						})
					);
				const mention = '@Reviewer check this';
				await act(async () => {
					const first = send('First');
					await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
					if (started) {
						start.resolve({ pid: 123, success: true });
						await first;
					}
					sessionsRef.current = useSessionStore.getState().sessions;
					vi.mocked(planCrossAgentMentions).mockReturnValueOnce({
						targetSessionIds: ['reviewer'],
						routing: 'only',
						inferredRouting: 'only',
						routingSource: 'wording',
						suppressLocal: true,
					});
					await send(mention, true);
					if (!started) {
						start.reject(new Error('First spawn refused'));
						await first;
					}
				});

				const tab = useSessionStore.getState().sessions[0].aiTabs[0];
				expect(spawn).toHaveBeenCalledTimes(1);
				expect(tab.logs.filter((log) => log.source === 'user').map((log) => log.text)).toEqual(
					started ? ['First', mention] : ['First']
				);
				expect(tab.state).toBe(started ? 'busy' : 'idle');
				expect(dispatchCrossAgentMentions).toHaveBeenCalledTimes(started ? 1 : 0);
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
					mention,
					started,
					started ? undefined : 'tab-busy'
				);
			}
		);

		it.each([
			{ scenario: 'the first spawn fails', starts: false, force: false },
			{ scenario: 'the first spawn succeeds', starts: true, force: false },
			{
				scenario: 'force arrives while the first spawn is pending and fails',
				starts: false,
				force: true,
			},
			{ scenario: 'force arrives after the first spawn succeeds', starts: true, force: true },
			{
				scenario: 'an independent tab sends while the first spawn is pending',
				starts: false,
				force: false,
				otherTab: true,
			},
		])(
			'atomically acquires the live target after overlapping config lookups when $scenario',
			async ({ starts, force, otherTab }) => {
				const session = createMockSession({ inputMode: 'ai', activeTabId: 'tab-2' });
				session.aiTabs.push({ ...session.aiTabs[0], id: 'tab-2', logs: [] });
				useSessionStore.setState({ sessions: [session] });
				const sessionsRef = { current: [session] };
				renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef })));
				const handler = getRemoteCommandHandler();

				type AgentConfig = Awaited<ReturnType<typeof window.maestro.agents.get>>;
				const config = {
					command: 'claude',
					args: [],
				} as AgentConfig;
				const firstConfig = Promise.withResolvers<AgentConfig>();
				const secondConfig = Promise.withResolvers<AgentConfig>();
				vi.mocked(window.maestro.agents.get)
					.mockReturnValueOnce(firstConfig.promise)
					.mockReturnValueOnce(secondConfig.promise);
				const firstSpawn =
					Promise.withResolvers<Awaited<ReturnType<typeof window.maestro.process.spawn>>>();
				const started = { pid: 123, success: true };
				const spawn = vi.mocked(window.maestro.process.spawn);
				spawn
					.mockRejectedValue(new Error('Second spawn refused'))
					.mockReturnValueOnce(firstSpawn.promise);
				const send = (command: string, force = false, tabId = 'tab-1') =>
					handler(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: 'session-1',
								tabId,
								command,
								inputMode: 'ai',
								receiptChannel: command,
								force,
							},
						})
					);
				const getTab = () => useSessionStore.getState().sessions[0].aiTabs[0];
				const userRows = () =>
					getTab()
						.logs.filter((entry) => entry.source === 'user')
						.map((entry) => entry.text);
				const receipt = window.maestro.process.sendRemoteCommandReceipt;

				await act(async () => {
					const first = send('First');
					const second = send('Second', force, otherTab ? 'tab-2' : 'tab-1');
					expect(window.maestro.agents.get).toHaveBeenCalledTimes(2);
					firstConfig.resolve(config);
					await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
					expect(userRows()).toEqual(['First']);
					expect(spawn).toHaveBeenCalledWith(
						expect.objectContaining({ sessionId: 'session-1-ai-tab-1' })
					);
					expect(useSessionStore.getState().sessions[0].aiTabs[1].logs).toEqual([]);

					if (starts) {
						firstSpawn.resolve(started);
						await first;
					}
					const firstStartTime = getTab().thinkingStartTime;
					secondConfig.resolve(config);
					await second;

					if (!starts) {
						firstSpawn.reject(new Error('First spawn refused'));
						await first;
					}
					if (otherTab) {
						expect(spawn).toHaveBeenCalledTimes(2);
						expect(spawn).toHaveBeenLastCalledWith(
							expect.objectContaining({ sessionId: 'session-1-ai-tab-2' })
						);
						const updated = useSessionStore.getState().sessions[0];
						expect(updated.state).toBe('idle');
						expect(updated.aiTabs[1].logs).toContainEqual(
							expect.objectContaining({ source: 'user', text: 'Second' })
						);
						expect(userRows()).toEqual(['First']);
						return;
					}
					if (force && starts) {
						expect(spawn).toHaveBeenCalledTimes(2);
						expect(userRows()).toEqual(['First', 'Second']);
						expect(getTab()).toMatchObject({ state: 'busy', thinkingStartTime: firstStartTime });
						expect(receipt).toHaveBeenCalledWith(
							'Second',
							false,
							'remote-spawn-error:Second spawn refused'
						);
						return;
					}
					expect(spawn).toHaveBeenCalledTimes(1);
					expect(userRows()).toEqual(['First']);
					expect(receipt).toHaveBeenCalledWith('Second', false, 'tab-busy');
					expect(requestTabAutoNameForMessage).toHaveBeenCalledTimes(1);
					if (starts) {
						expect(getTab()).toMatchObject({ state: 'busy', thinkingStartTime: firstStartTime });
						expect(receipt).toHaveBeenCalledWith('First', true, undefined);
						return;
					}
					expect(getTab().state).toBe('idle');
					expect(useSessionStore.getState().sessions[0].state).toBe('idle');
					expect(receipt).toHaveBeenCalledWith(
						'First',
						false,
						'remote-spawn-error:First spawn refused'
					);

					spawn.mockResolvedValue(started);
					sessionsRef.current = useSessionStore.getState().sessions;
					await send('Retry');
					expect(spawn).toHaveBeenCalledTimes(2);
					expect(userRows()).toEqual(['First', 'Retry']);
					expect(receipt).toHaveBeenCalledWith('Retry', true, undefined);
				});
			}
		);

		it.each(['image prompt', 'agent config'])(
			'keeps the tab busy when a concurrent turn starts before the %s lookup fails',
			async (lookup) => {
				const error = new Error('Preparation failed');
				const isImage = lookup === 'image prompt';
				const session = createMockSession({ inputMode: 'ai' });
				useSessionStore.setState({ sessions: [session] });
				const mock = isImage
					? vi.mocked(window.maestro.prompts.get)
					: vi.mocked(window.maestro.agents.get);
				mock.mockImplementationOnce(async () => {
					// A different turn acquires busy while this handler is still preparing.
					updateAiTab('session-1', 'tab-1', (tab) => ({
						...tab,
						state: 'busy',
						thinkingStartTime: 42,
					}));
					useSessionStore
						.getState()
						.setSessions((prev) => prev.map((s) => ({ ...s, state: 'busy', busySource: 'ai' })));
					throw error;
				});
				renderHook(() =>
					useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } }))
				);

				await act(async () => {
					await getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: 'session-1',
								tabId: 'tab-1',
								inputMode: 'ai',
								receiptChannel: 'receipt',
								command: isImage ? '' : 'Send a prompt',
								...(isImage && {
									images: ['data:image/png;base64,fixture'],
									pianolaDispatchId: 'managed-image',
								}),
							},
						})
					);
				});

				const updated = useSessionStore.getState().sessions[0];
				expect(updated).toMatchObject({ state: 'busy', busySource: 'ai' });
				expect(updated.aiTabs[0]).toMatchObject({ state: 'busy', thinkingStartTime: 42 });
				expect(updated.aiTabs[0].logs).toContainEqual(
					expect.objectContaining({
						source: 'system',
						text: expect.stringContaining(error.message),
					})
				);
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
					'receipt',
					false,
					'remote-spawn-error:Preparation failed'
				);
			}
		);

		it('leaves a newer same-tab turn busy when the previous dispatch fails late', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session] });
			vi.mocked(window.maestro.process.spawn).mockImplementationOnce(async () => {
				updateAiTab('session-1', 'tab-1', (tab) => ({
					...tab,
					thinkingStartTime: 42,
					logs: [
						...tab.logs,
						{ source: 'user', id: 'next-turn', text: 'Next turn', timestamp: 42 },
					],
				}));
				throw new Error('Delayed spawn failure');
			});
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } })));

			await act(async () => {
				await getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'First turn', inputMode: 'ai' },
					})
				);
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated).toMatchObject({ state: 'busy', busySource: 'ai' });
			expect(updated.aiTabs[0]).toMatchObject({ state: 'busy', thinkingStartTime: 42 });
			expect(updated.aiTabs[0].logs).toContainEqual(
				expect.objectContaining({
					source: 'system',
					text: expect.stringContaining('Delayed spawn failure'),
				})
			);
		});

		it('leaves the spawned turn busy when trailing mention delivery fails', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session] });
			vi.mocked(planCrossAgentMentions).mockReturnValueOnce({
				targetSessionIds: ['reviewer-1'],
				routing: 'parallel',
				inferredRouting: 'parallel',
				routingSource: 'wording',
				suppressLocal: false,
			});
			vi.mocked(dispatchCrossAgentMentions).mockImplementationOnce(() => {
				throw new Error('Mention delivery failed');
			});
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } })));

			await act(async () => {
				await getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: 'session-1',
							command: 'First turn, ask @Reviewer too',
							inputMode: 'ai',
							receiptChannel: 'receipt',
						},
					})
				);
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(window.maestro.process.spawn).toHaveBeenCalledOnce();
			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
				'receipt',
				true,
				undefined
			);
			expect(updated.state).toBe('busy');
			expect(updated.aiTabs[0]).toMatchObject({
				state: 'busy',
				thinkingStartTime: expect.any(Number),
			});
			expect(updated.aiTabs[0].logs).toContainEqual(
				expect.objectContaining({
					source: 'system',
					text: expect.stringContaining('Mention delivery failed'),
				})
			);
		});

		it.each(['original', 'newer', 'unmounted', 'terminal'] as const)(
			'cleans up only the %s reservation after restore or unmount',
			async (owner) => {
				const session = createMockSession();
				useSessionStore.setState({ sessions: [session] });
				const view = renderHook(() =>
					useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } }))
				);
				const start =
					Promise.withResolvers<Awaited<ReturnType<typeof window.maestro.process.spawn>>>();
				const spawn = vi.mocked(window.maestro.process.spawn);
				spawn.mockReturnValueOnce(start.promise);
				await act(async () => {
					const pending = getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								tabId: 'tab-1',
								command: 'Pending turn',
								inputMode: 'ai',
							},
						})
					);
					await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
					if (owner === 'unmounted') {
						view.unmount();
					} else {
						const latest = useSessionStore.getState().sessions[0];
						const closed = { ...latest, aiTabs: [], orphanedThinkingTabs: latest.aiTabs };
						useSessionStore.setState({ sessions: [closed] });
						const restored = restoreOrphanedTab(closed, 'tab-1')!.session;
						if (owner === 'newer')
							restored.aiTabs = [{ ...restored.aiTabs[0], thinkingStartTime: 42 }];
						if (owner === 'terminal') restored.busySource = 'terminal';
						useSessionStore.setState({ sessions: [restored] });
					}
					start.resolve({ success: false, pid: 0 });
					await pending;
				});
				const latest = useSessionStore.getState().sessions[0];
				expect(latest.state).toBe(owner === 'newer' || owner === 'terminal' ? 'busy' : 'idle');
				if (owner === 'terminal') expect(latest.busySource).toBe('terminal');
				expect(latest.aiTabs[0]).toMatchObject({
					state: owner !== 'newer' ? 'idle' : 'busy',
					thinkingStartTime: owner !== 'newer' ? undefined : 42,
				});
			}
		);

		it('preserves a queued message for a closed tab after its pending remote start fails', async () => {
			const session = createMockSession();
			session.aiTabs.push({ ...session.aiTabs[0], id: 'sibling', logs: [], state: 'idle' });
			useSessionStore.setState({ sessions: [session] });
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } })));
			const start =
				Promise.withResolvers<Awaited<ReturnType<typeof window.maestro.process.spawn>>>();
			const spawn = vi.mocked(window.maestro.process.spawn);
			spawn.mockReturnValueOnce(start.promise);
			await act(async () => {
				const pending = getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: session.id, tabId: 'tab-1', command: 'Pending', inputMode: 'ai' },
					})
				);
				await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
				const item = enqueuePromptForTab({ sessionId: session.id, tabId: 'tab-1', text: 'Queued' });
				expect(item?.tabId).toBe('tab-1');
				const queued = useSessionStore.getState().sessions[0];
				const closed = closeTab(queued, 'tab-1')!.session;
				expect(closed.orphanedThinkingTabs?.[0].state).toBe('busy');
				useSessionStore.setState({ sessions: [closed] });
				start.resolve({ success: false, pid: 0 });
				await pending;
				const settled = useSessionStore.getState().sessions[0];
				expect(settled.state).toBe('idle');
				expect(settled.orphanedThinkingTabs).toMatchObject([{ id: 'tab-1', state: 'idle' }]);
				expect(settled.executionQueue).toEqual([item]);
				const draining = applyQueuedItemDispatch(settled, settled.executionQueue[0]);
				expect(draining.aiTabs[0]).toMatchObject({ id: 'sibling', state: 'idle', logs: [] });
				expect(draining.orphanedThinkingTabs).toMatchObject([{ id: 'tab-1', state: 'busy' }]);
			});
		});

		it('disposes pending target subscriptions and invalidates preparation on unmount', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session] });
			const view = renderHook(() =>
				useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } }))
			);
			const originalSubscribe = useSessionStore.subscribe;
			const dispose = vi.fn();
			const subscribe = vi.spyOn(useSessionStore, 'subscribe').mockImplementation((listener) => {
				const unsubscribe = originalSubscribe(listener);
				return () => {
					dispose();
					unsubscribe();
				};
			});
			const config = Promise.withResolvers<Awaited<ReturnType<typeof window.maestro.agents.get>>>();
			vi.mocked(window.maestro.agents.get).mockReturnValueOnce(config.promise);
			try {
				await act(async () => {
					const pending = getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								tabId: 'tab-1',
								command: 'Unmounted',
								inputMode: 'ai',
								receiptChannel: 'receipt',
							},
						})
					);
					expect(subscribe).toHaveBeenCalledTimes(1);
					view.unmount();
					expect(dispose).toHaveBeenCalledTimes(1);
					config.resolve({ command: 'claude', args: [] } as Awaited<
						ReturnType<typeof window.maestro.agents.get>
					>);
					await pending;
				});
				expect(dispose).toHaveBeenCalledTimes(1);
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([]);
			} finally {
				subscribe.mockRestore();
			}
		});

		it.each([undefined, 'Host refused the native start'])(
			'clears only its own busy reservation after a resolved nonstart (%s)',
			async (error) => {
				const session = createMockSession({ inputMode: 'ai' });
				useSessionStore.setState({ sessions: [session] });
				const sessionsRef = { current: [session] };
				renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef })));
				const spawn = vi.mocked(window.maestro.process.spawn);
				spawn.mockResolvedValueOnce({ success: false, pid: 0, error });
				const dispatch = (command: string) =>
					getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: { sessionId: session.id, command, inputMode: 'ai', receiptChannel: command },
						})
					);

				await act(async () => dispatch('Refused'));
				const updated = useSessionStore.getState().sessions[0];
				const reason = error ?? 'Agent spawn was refused';
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
					'Refused',
					false,
					`remote-spawn-error:${reason}`
				);
				expect(updated.state).toBe('idle');
				expect(updated.aiTabs[0]).toMatchObject({ state: 'idle', thinkingStartTime: undefined });
				expect(updated.aiTabs[0].logs).toContainEqual(
					expect.objectContaining({ source: 'system', text: expect.stringContaining(reason) })
				);

				sessionsRef.current = [updated];
				spawn.mockResolvedValueOnce({ success: true, pid: 123 });
				await act(async () => dispatch('Retry'));
				expect(spawn).toHaveBeenCalledTimes(2);
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenLastCalledWith(
					'Retry',
					true,
					undefined
				);
			}
		);

		it.each(['success', 'false', 'throw'] as const)(
			'holds overlapping force during a pending start on a busy tab and releases on %s',
			async (outcome) => {
				const session = createBusyTabSession();
				session.aiTabs[0].thinkingStartTime = 42;
				useSessionStore.setState({ sessions: [session] });
				renderHook(() =>
					useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } }))
				);
				const start =
					Promise.withResolvers<Awaited<ReturnType<typeof window.maestro.process.spawn>>>();
				const spawn = vi.mocked(window.maestro.process.spawn);
				spawn.mockResolvedValue({ success: true, pid: 123 }).mockReturnValueOnce(start.promise);
				const send = (command: string) =>
					getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								tabId: 'tab-1',
								command,
								inputMode: 'ai',
								force: true,
								receiptChannel: command,
							},
						})
					);
				const refusal = 'Host refused the forced start';
				await act(async () => {
					const first = send('First');
					await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
					await send('Overlapping force');
					if (outcome === 'throw') start.reject(new Error(refusal));
					else if (outcome === 'false') start.resolve({ success: false, pid: 0, error: refusal });
					else start.resolve({ success: true, pid: 123 });
					await first;
				});
				const receipts = window.maestro.process.sendRemoteCommandReceipt;
				expect(spawn).toHaveBeenCalledOnce();
				expect(receipts).toHaveBeenCalledWith('Overlapping force', false, 'tab-busy');
				expect(receipts).toHaveBeenCalledWith(
					'First',
					outcome === 'success',
					outcome === 'success' ? undefined : `remote-spawn-error:${refusal}`
				);
				const settled = useSessionStore.getState().sessions[0];
				expect(settled.state).toBe('busy');
				expect(settled.aiTabs[0]).toMatchObject({ state: 'busy', thinkingStartTime: 42 });
				expect(
					settled.aiTabs[0].logs.filter((row) => row.source === 'user').map((row) => row.text)
				).toEqual(['First']);

				await act(async () => send('Next force'));
				expect(spawn).toHaveBeenCalledTimes(2);
				expect(receipts).toHaveBeenCalledWith('Next force', true, undefined);
			}
		);

		it('refuses an unaddressed send before preparation if only a later read-only tab could receive it', async () => {
			const base = createMockSession();
			const session = createMockSession({ aiTabs: [], activeTabId: '' });
			const restored: Session = {
				...session,
				activeTabId: 'tab-1',
				aiTabs: [
					{
						...base.aiTabs[0],
						createdAt: 42,
						permissionMode: 'readonly',
						agentSessionId: 'restored-provider-session',
					},
				],
			};
			useSessionStore.setState({ sessions: [session] });
			const sessionsRef = { current: [session] };
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef })));

			await act(async () => {
				const pending = getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: session.id,
							command: 'Do not reroute',
							inputMode: 'ai',
							receiptChannel: 'missing',
						},
					})
				);
				useSessionStore.setState({ sessions: [restored] });
				sessionsRef.current = [restored];
				await pending;
			});

			expect(window.maestro.agents.get).not.toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([]);
			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
				'missing',
				false,
				'no-target-tab'
			);
		});

		it.each([
			{ tabId: undefined, expected: 'tab-1' },
			{ tabId: 'tab-2', expected: 'tab-2' },
			{ tabId: 'missing', expected: undefined },
		])('keeps the original live target for tab option $tabId', async ({ tabId, expected }) => {
			const session = createMockSession();
			session.aiTabs[0].agentSessionId = 'native-first';
			session.aiTabs.push({
				...session.aiTabs[0],
				id: 'tab-2',
				agentSessionId: 'native-second',
				permissionMode: 'readonly',
			});
			useSessionStore.setState({ sessions: [session] });
			const sessionsRef = { current: [session] };
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef })));
			const config = Promise.withResolvers<Awaited<ReturnType<typeof window.maestro.agents.get>>>();
			vi.mocked(window.maestro.agents.get).mockReturnValueOnce(config.promise);

			await act(async () => {
				const pending = getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: session.id,
							tabId,
							command: 'Keep the target',
							inputMode: 'ai',
							receiptChannel: 'target',
						},
					})
				);
				const switched = { ...session, activeTabId: 'tab-2' };
				useSessionStore.setState({ sessions: [switched] });
				sessionsRef.current = [switched];
				config.resolve({ command: 'claude', args: [] } as Awaited<
					ReturnType<typeof window.maestro.agents.get>
				>);
				await pending;
			});

			if (!expected) {
				expect(window.maestro.agents.get).not.toHaveBeenCalled();
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
					'target',
					false,
					'tab-not-found:missing'
				);
				return;
			}
			const explicit = expected === 'tab-2';
			expect(window.maestro.process.spawn).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					sessionId: `session-1-ai-${expected}`,
					agentSessionId: explicit ? 'native-second' : 'native-first',
					permissionMode: explicit ? 'readonly' : 'full',
				})
			);
			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
				'target',
				true,
				undefined
			);
		});

		it.each([
			['removed', 'tab-closed-before-spawn:tab-1'],
			['replaced with the same ID', 'dispatch-target-changed'],
			['closed and restored under the same ID', 'dispatch-target-changed'],
			['provider session changed', 'dispatch-target-changed'],
			['provider changed', 'dispatch-target-changed'],
			['permission changed', 'dispatch-target-changed'],
			['additional directories revoked', 'dispatch-target-changed'],
			['custom executable changed', 'dispatch-target-changed'],
			['custom arguments changed', 'dispatch-target-changed'],
			['Codex transport changed', 'dispatch-target-changed'],
		])('refuses an initially selected tab %s during preparation', async (change, reason) => {
			const session =
				change === 'Codex transport changed'
					? createMockSession({ toolType: 'codex', codexTransport: 'exec' })
					: createMockSession();
			session.additionalDirectories = [{ path: 'fixture-directory', read: true, write: true }];
			session.customPath = 'fixture-provider';
			session.customArgs = '--fixture-flag';
			session.aiTabs[0].createdAt = 1;
			session.aiTabs[0].agentSessionId = 'original-provider-session';
			useSessionStore.setState({ sessions: [session] });
			const sessionsRef = { current: [session] };
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef })));
			const config = Promise.withResolvers<Awaited<ReturnType<typeof window.maestro.agents.get>>>();
			vi.mocked(window.maestro.agents.get).mockReturnValueOnce(config.promise);
			const latest = { ...session, aiTabs: [{ ...session.aiTabs[0] }] };
			if (change === 'removed') latest.aiTabs = [];
			if (change === 'replaced with the same ID') latest.aiTabs[0].createdAt = 2;
			if (change === 'provider session changed')
				latest.aiTabs[0].agentSessionId = 'new-provider-session';
			if (change === 'provider changed') latest.toolType = 'codex';
			if (change === 'permission changed') latest.aiTabs[0].permissionMode = 'readonly';
			if (change === 'additional directories revoked') latest.additionalDirectories = [];
			if (change === 'custom executable changed') latest.customPath = 'new-provider';
			if (change === 'custom arguments changed') latest.customArgs = '';
			if (change === 'Codex transport changed') latest.codexTransport = 'app-server';

			await act(async () => {
				const pending = getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: session.id,
							tabId: 'tab-1',
							command: 'Do not reuse',
							inputMode: 'ai',
							force: true,
							receiptChannel: 'changed',
						},
					})
				);
				if (change === 'closed and restored under the same ID')
					useSessionStore.setState({ sessions: [{ ...session, aiTabs: [] }] });
				useSessionStore.setState({ sessions: [latest] });
				sessionsRef.current = [latest];
				config.resolve({ command: 'claude', args: [] } as Awaited<
					ReturnType<typeof window.maestro.agents.get>
				>);
				await pending;
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0]).toEqual(latest);
			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
				'changed',
				false,
				reason
			);
		});

		it('resets session to idle and adds error log on spawn failure', async () => {
			(window.maestro.process.spawn as any).mockRejectedValue(new Error('Spawn failed'));

			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'do something', inputMode: 'ai' },
					})
				);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.state).toBe('idle');
			expect(updated?.busySource).toBeUndefined();
			const activeTab = updated?.aiTabs.find((t) => t.id === updated.activeTabId);
			const errorLog = activeTab?.logs.find(
				(l) => l.source === 'system' && l.text.includes('Spawn failed')
			);
			expect(errorLog).toBeTruthy();
		});

		// "Agent process already running": another turn is live on this tab, so it
		// stays busy - the composer and the queue follow the same rule. Idling it
		// painted a live process "Ready" and told the queue the tab was free.
		it('leaves a tab busy when the spawn collides with a turn already running on it', async () => {
			(window.maestro.process.spawn as any).mockRejectedValue(
				new Error(agentAlreadyRunningMessage('session-1-ai-tab-1'))
			);
			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();
			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'do something', inputMode: 'ai' },
					})
				);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			const tab = updated?.aiTabs.find((t) => t.id === updated.activeTabId);
			expect(tab?.state).toBe('busy');
			expect(updated?.state).toBe('busy');
		});

		it('filters --dangerously-skip-permissions from args in readOnly mode', async () => {
			(window.maestro.agents.get as any).mockResolvedValue({
				command: 'claude',
				path: '/usr/local/bin/claude',
				args: ['--dangerously-skip-permissions', '--verbose'],
			});

			const session = createMockSession({
				inputMode: 'ai',
				aiTabs: [
					{
						id: 'tab-1',
						name: 'Tab 1',
						inputValue: '',
						data: [],
						logs: [],
						stagedImages: [],
						readOnlyMode: true,
					},
				],
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'explain code', inputMode: 'ai' },
					})
				);
			});

			const spawnCall = (window.maestro.process.spawn as any).mock.calls[0][0];
			expect(spawnCall.args).toContain('--verbose');
			expect(spawnCall.args).not.toContain('--dangerously-skip-permissions');
		});

		it('filters --dangerously-bypass-approvals-and-sandbox from args in readOnly mode', async () => {
			(window.maestro.agents.get as any).mockResolvedValue({
				command: 'claude',
				path: '/usr/local/bin/claude',
				args: ['--dangerously-bypass-approvals-and-sandbox', '--json'],
			});

			const session = createMockSession({
				inputMode: 'ai',
				aiTabs: [
					{
						id: 'tab-1',
						name: 'Tab 1',
						inputValue: '',
						data: [],
						logs: [],
						stagedImages: [],
						readOnlyMode: true,
					},
				],
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'read file', inputMode: 'ai' },
					})
				);
			});

			const spawnCall = (window.maestro.process.spawn as any).mock.calls[0][0];
			expect(spawnCall.args).toContain('--json');
			expect(spawnCall.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
		});

		it('sends permissionMode "readonly" when tab.readOnlyMode forces read-only despite tab.permissionMode "full"', async () => {
			const session = createMockSession({
				inputMode: 'ai',
				aiTabs: [
					{
						id: 'tab-1',
						name: 'Tab 1',
						inputValue: '',
						data: [],
						logs: [],
						stagedImages: [],
						readOnlyMode: true,
						permissionMode: 'full',
					},
				],
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'explain code', inputMode: 'ai' },
					})
				);
			});

			const spawnCall = (window.maestro.process.spawn as any).mock.calls[0][0];
			expect(spawnCall.readOnlyMode).toBe(true);
			expect(spawnCall.permissionMode).toBe('readonly');
		});

		it('sends permissionMode "full" for a remote AI command on a tab with no permissionMode set', async () => {
			// Same queued/non-interactive drift as the input path: a fresh tab shows
			// Full Access in the toolbar, so the remote spawn must resolve to 'full'
			// too or Claude Code loses --dangerously-skip-permissions and deadlocks.
			const session = createMockSession({
				inputMode: 'ai',
				aiTabs: [
					{
						id: 'tab-1',
						name: 'Tab 1',
						inputValue: '',
						data: [],
						logs: [],
						stagedImages: [],
					},
				],
				activeTabId: 'tab-1',
			});
			useSessionStore.getState().setSessions([session]);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'explain code', inputMode: 'ai' },
					})
				);
			});

			const spawnCall = vi.mocked(window.maestro.process.spawn).mock.calls[0][0];
			expect(spawnCall.readOnlyMode).toBe(false);
			expect(spawnCall.permissionMode).toBe('full');
		});

		it('sets session state to busy with busySource=ai for AI commands', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'analyze code', inputMode: 'ai' },
					})
				);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.state).toBe('busy');
			expect(updated?.busySource).toBe('ai');
		});

		it('stamps the target tab with its own start time, not just the agent', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();
			const before = Date.now();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'analyze code', inputMode: 'ai' },
					})
				);
			});

			// Quick Chat's "Working for" timer reads the tab: without this it sat at 0s.
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			const tab = updated?.aiTabs.find((t) => t.id === updated.activeTabId);
			expect(tab?.state).toBe('busy');
			expect(tab?.thinkingStartTime).toBeGreaterThanOrEqual(before);
		});

		it('adds user log entry to the active tab for AI commands', async () => {
			const session = createMockSession({ inputMode: 'ai' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'explain this', inputMode: 'ai' },
					})
				);
			});

			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			const activeTab = updated?.aiTabs.find((t) => t.id === updated.activeTabId);
			const userLog = activeTab?.logs.find((l) => l.source === 'user');
			expect(userLog).toBeTruthy();
			expect(userLog?.text).toBe('explain this');
		});

		it('uses web-provided inputMode over session inputMode', async () => {
			// Session is in terminal mode, but web sends AI mode
			const session = createMockSession({ inputMode: 'terminal' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'explain this', inputMode: 'ai' },
					})
				);
			});

			// Should spawn (AI mode) instead of runCommand (terminal mode)
			expect(window.maestro.process.spawn).toHaveBeenCalled();
			expect(window.maestro.process.runCommand).not.toHaveBeenCalled();
		});

		it('falls back to session.inputMode when web inputMode is not provided', async () => {
			const session = createMockSession({ inputMode: 'terminal' });
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'ls' },
					})
				);
			});

			// Should use terminal mode (session's inputMode)
			expect(window.maestro.process.runCommand).toHaveBeenCalled();
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('passes sessionSshRemoteConfig to spawn for AI commands', async () => {
			const sshConfig = { enabled: true, remoteId: 'remote-1' };
			const session = createMockSession({
				inputMode: 'ai',
				sessionSshRemoteConfig: sshConfig,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'help', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({ sessionSshRemoteConfig: sshConfig })
			);
		});

		it('passes custom session configuration to spawn', async () => {
			const session = createMockSession({
				inputMode: 'ai',
				customPath: '/custom/claude',
				customArgs: ['--custom-flag'],
				customEnvVars: { MY_VAR: 'value' },
				customModel: 'opus',
				customContextWindow: 200000,
			} as any);
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'test', inputMode: 'ai' },
					})
				);
			});

			expect(window.maestro.process.spawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionCustomPath: '/custom/claude',
					sessionCustomArgs: ['--custom-flag'],
					sessionCustomEnvVars: { MY_VAR: 'value' },
					sessionCustomModel: 'opus',
					sessionCustomContextWindow: 200000,
				})
			);
		});
	});

	// ========================================================================
	// handleQuickActionsToggleRemoteControl - edge cases
	// ========================================================================

	describe('handleQuickActionsToggleRemoteControl - edge cases', () => {
		it('clears notification after 4 seconds', async () => {
			vi.useFakeTimers();

			const mockSetFlash = vi.fn();
			useUIStore.setState({ setSuccessFlashNotification: mockSetFlash } as any);

			const deps = createMockDeps({ isLiveMode: false });
			const { result } = renderHook(() => useRemoteHandlers(deps));

			await act(async () => {
				await result.current.handleQuickActionsToggleRemoteControl();
			});

			// Should have been called once with the notification message
			expect(mockSetFlash).toHaveBeenCalledTimes(1);

			// Advance timer by 4 seconds
			act(() => {
				vi.advanceTimersByTime(4000);
			});

			// Should now have been called a second time with null to clear
			expect(mockSetFlash).toHaveBeenCalledTimes(2);
			expect(mockSetFlash).toHaveBeenLastCalledWith(null);

			vi.useRealTimers();
		});

		it('shows LIVE notification with QR code mention when enabling', async () => {
			const mockSetFlash = vi.fn();
			useUIStore.setState({ setSuccessFlashNotification: mockSetFlash } as any);

			const deps = createMockDeps({ isLiveMode: false });
			const { result } = renderHook(() => useRemoteHandlers(deps));

			await act(async () => {
				await result.current.handleQuickActionsToggleRemoteControl();
			});

			expect(mockSetFlash).toHaveBeenCalledWith(expect.stringContaining('QR code'));
		});

		it('shows OFFLINE notification with left panel mention when disabling', async () => {
			const mockSetFlash = vi.fn();
			useUIStore.setState({ setSuccessFlashNotification: mockSetFlash } as any);

			const deps = createMockDeps({ isLiveMode: true });
			const { result } = renderHook(() => useRemoteHandlers(deps));

			await act(async () => {
				await result.current.handleQuickActionsToggleRemoteControl();
			});

			expect(mockSetFlash).toHaveBeenCalledWith(expect.stringContaining('left panel'));
		});
	});

	// ========================================================================
	// sessionSshRemoteNames - edge cases
	// ========================================================================

	describe('sessionSshRemoteNames - edge cases', () => {
		it('skips session with null remoteId', () => {
			const session = createMockSession({
				name: 'Agent X',
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: null as any,
				},
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);

			const deps = createMockDeps({
				sshRemoteConfigs: [{ id: 'remote-1', name: 'Server' }],
			});

			const { result } = renderHook(() => useRemoteHandlers(deps));
			// null remoteId fails the truthy check, should be skipped
			expect(result.current.sessionSshRemoteNames.size).toBe(0);
		});

		it('skips session without sessionSshRemoteConfig', () => {
			const session = createMockSession({
				name: 'Agent Y',
				// sessionSshRemoteConfig not provided (undefined)
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' } as any);

			const deps = createMockDeps({
				sshRemoteConfigs: [{ id: 'remote-1', name: 'Server' }],
			});

			const { result } = renderHook(() => useRemoteHandlers(deps));
			expect(result.current.sessionSshRemoteNames.size).toBe(0);
		});

		it('recalculates when sessions change', () => {
			const session1 = createMockSession({
				id: 's1',
				name: 'Agent 1',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
			});

			useSessionStore.setState({ sessions: [session1], activeSessionId: 's1' } as any);

			const deps = createMockDeps({
				sshRemoteConfigs: [
					{ id: 'r1', name: 'Server 1' },
					{ id: 'r2', name: 'Server 2' },
				],
			});

			const { result } = renderHook(() => useRemoteHandlers(deps));
			expect(result.current.sessionSshRemoteNames.size).toBe(1);
			expect(result.current.sessionSshRemoteNames.get('Agent 1')).toBe('Server 1');

			// Add another session with SSH config
			const session2 = createMockSession({
				id: 's2',
				name: 'Agent 2',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r2' },
			});

			act(() => {
				useSessionStore.setState({
					sessions: [session1, session2],
					activeSessionId: 's1',
				} as any);
			});

			expect(result.current.sessionSshRemoteNames.size).toBe(2);
			expect(result.current.sessionSshRemoteNames.get('Agent 2')).toBe('Server 2');
		});
	});

	// ========================================================================
	// Delivery receipts - what `maestro-cli dispatch` reports as success
	// ========================================================================

	describe('delivery receipts', () => {
		const RECEIPT_CHANNEL = 'remote:executeCommand:response:test';

		const dispatchWithReceipt = async (
			session: Session,
			detail: Record<string, unknown>
		): Promise<void> => {
			const deps = createMockDeps({ sessionsRef: { current: [session] } });
			renderHook(() => useRemoteHandlers(deps));
			const handler = (window.addEventListener as any).mock.calls.find(
				(call: any[]) => call[0] === 'maestro:remoteCommand'
			)[1];
			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { receiptChannel: RECEIPT_CHANNEL, ...detail },
					})
				);
			});
		};

		const receipts = () =>
			(window.maestro.process.sendRemoteCommandReceipt as any).mock.calls as unknown[][];

		it('acks acceptance once the AI prompt reaches the spawn path', async () => {
			await dispatchWithReceipt(createMockSession({ inputMode: 'ai' }), {
				sessionId: 'session-1',
				command: 'explain this code',
				inputMode: 'ai',
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			expect(receipts()).toEqual([[RECEIPT_CHANNEL, true, undefined]]);
		});

		// The V1 secondary defect in renderer form: this branch used to drop the
		// command with the caller told `success: true`.
		it('reports the capability drop as a rejection naming the toolType', async () => {
			await dispatchWithReceipt(
				createMockSession({ inputMode: 'ai', toolType: 'terminal' as any }),
				{ sessionId: 'session-1', command: 'test', inputMode: 'ai' }
			);

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(receipts()).toHaveLength(1);
			expect(receipts()[0][1]).toBe(false);
			expect(String(receipts()[0][2])).toContain('terminal');
		});

		it('reports a requested tab that does not exist as a rejection', async () => {
			await dispatchWithReceipt(createMockSession({ inputMode: 'ai' }), {
				sessionId: 'session-1',
				command: 'test',
				inputMode: 'ai',
				tabId: 'no-such-tab',
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(receipts()[0][1]).toBe(false);
			expect(String(receipts()[0][2])).toContain('no-such-tab');
		});

		it('reports an unknown session as a rejection', async () => {
			await dispatchWithReceipt(createMockSession({ inputMode: 'ai' }), {
				sessionId: 'ghost-session',
				command: 'test',
				inputMode: 'ai',
			});

			expect(receipts()).toEqual([[RECEIPT_CHANNEL, false, 'session-not-found']]);
		});

		it.each(['claude-code', 'grok'] as const)(
			'reports a mid-turn %s target tab as a rejection',
			async (toolType) => {
				await dispatchWithReceipt(
					{ ...createBusyTabSession(), toolType },
					{
						sessionId: 'session-1',
						command: 'test',
						inputMode: 'ai',
					}
				);

				expect(receipts()).toEqual([[RECEIPT_CHANNEL, false, 'tab-busy']]);
			}
		);

		it('lets force write into a mid-turn tab (allowConcurrentSend / Cadenza)', async () => {
			await dispatchWithReceipt(createBusyTabSession(), {
				sessionId: 'session-1',
				command: 'test',
				inputMode: 'ai',
				force: true,
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			expect(receipts()).toEqual([[RECEIPT_CHANNEL, true, undefined]]);
		});

		it('runs in an idle tab while another tab of the agent is mid-turn, with no force', async () => {
			// A busy AGENT only means some tab is working. The idle target tab takes
			// its own turn in parallel, the same as a desktop tab.
			const base = createMockSession();
			const session = createMockSession({
				inputMode: 'ai',
				state: 'busy',
				aiTabs: [
					{ ...base.aiTabs[0], id: 'tab-busy', state: 'busy' as const },
					{ ...base.aiTabs[0], id: 'tab-1' },
				],
			});
			await dispatchWithReceipt(session, {
				sessionId: 'session-1',
				command: 'parallel turn',
				inputMode: 'ai',
				tabId: 'tab-1',
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			expect(receipts()).toEqual([[RECEIPT_CHANNEL, true, undefined]]);
		});

		it('acks a terminal command when it is handed to runCommand', async () => {
			await dispatchWithReceipt(createMockSession({ inputMode: 'terminal' }), {
				sessionId: 'session-1',
				command: 'ls -la',
				inputMode: 'terminal',
			});

			expect(window.maestro.process.runCommand).toHaveBeenCalled();
			expect(receipts()).toEqual([[RECEIPT_CHANNEL, true, undefined]]);
		});

		// Review of PR #1357 (Greptile P1): the ack used to be sent
		// unconditionally BEFORE awaiting the spawn, which made the catch block's
		// corrective `reportDelivery(false, ...)` dead code - `receiptSent` was
		// already true. A spawn that rejects immediately, the usual shape of a
		// missing or misconfigured agent binary, therefore still reported
		// `accepted: true`: the exact "accepted but never runs" defect this PR
		// exists to remove.
		it('reports a spawn that rejects immediately as a rejection', async () => {
			(window.maestro.process.spawn as any).mockRejectedValueOnce(
				new Error('spawn ENOENT: claude')
			);

			await dispatchWithReceipt(createMockSession({ inputMode: 'ai' }), {
				sessionId: 'session-1',
				command: 'explain this code',
				inputMode: 'ai',
			});

			expect(receipts()).toHaveLength(1);
			expect(receipts()[0][1]).toBe(false);
			expect(String(receipts()[0][2])).toContain('remote-spawn-error');
		});

		it('reports a rejecting spawn to Sentry', async () => {
			captureExceptionMock.mockClear();
			(window.maestro.process.spawn as any).mockRejectedValueOnce(
				new Error('spawn ENOENT: claude')
			);

			await dispatchWithReceipt(createMockSession({ inputMode: 'ai' }), {
				sessionId: 'session-1',
				command: 'explain this code',
				inputMode: 'ai',
			});

			expect(captureExceptionMock).toHaveBeenCalledTimes(1);
		});

		// MAESTRO-ZS: a remote command that lands while the agent is mid-turn is
		// refused by ProcessManager on purpose. The caller still gets an honest
		// rejection - it just isn't a fault worth paging Sentry over, and the
		// remote sender can retry on any cadence it likes, so it repeated.
		it('does not report a busy-agent refusal to Sentry but still rejects', async () => {
			captureExceptionMock.mockClear();
			(window.maestro.process.spawn as any).mockRejectedValueOnce(
				new Error(
					"Error invoking remote method 'process:spawn': Error: " +
						agentAlreadyRunningMessage('session-1-ai-tab-1')
				)
			);

			await dispatchWithReceipt(createMockSession({ inputMode: 'ai' }), {
				sessionId: 'session-1',
				command: 'explain this code',
				inputMode: 'ai',
			});

			expect(captureExceptionMock).not.toHaveBeenCalled();
			expect(receipts()).toHaveLength(1);
			expect(receipts()[0][1]).toBe(false);
			expect(String(receipts()[0][2])).toContain('remote-spawn-error');
		});

		// The receipt is the command's outcome, and no timer answers for a slow
		// step. Main knows this renderer has the command (it claimed it), so how
		// long to wait is the sender's decision, not a guess made here.
		it('reports a slow spawn when it settles, not on a timer', async () => {
			vi.useFakeTimers();
			try {
				let releaseSpawn: (() => void) | undefined;
				(window.maestro.process.spawn as any).mockReturnValueOnce(
					new Promise<void>((resolve) => {
						releaseSpawn = resolve;
					})
				);

				const deps = createMockDeps({
					sessionsRef: { current: [createMockSession({ inputMode: 'ai' })] },
				});
				renderHook(() => useRemoteHandlers(deps));
				const handler = (window.addEventListener as any).mock.calls.find(
					(call: any[]) => call[0] === 'maestro:remoteCommand'
				)[1];

				const pending = handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							receiptChannel: RECEIPT_CHANNEL,
							sessionId: 'session-1',
							command: 'explain this code',
							inputMode: 'ai',
						},
					})
				);

				// However long the spawn takes, nothing is reported until it settles.
				await act(async () => {
					vi.advanceTimersByTime(60_000);
				});
				expect(receipts()).toHaveLength(0);

				releaseSpawn?.();
				await act(async () => {
					await pending;
				});
				expect(receipts()).toEqual([[RECEIPT_CHANNEL, true, undefined]]);
			} finally {
				vi.useRealTimers();
			}
		});

		// A spawn that is slow and THEN fails used to be acked as accepted by the
		// grace timer before the failure was known.
		it('reports a slow spawn that then rejects as a rejection', async () => {
			vi.useFakeTimers();
			try {
				let failSpawn: ((error: Error) => void) | undefined;
				(window.maestro.process.spawn as any).mockReturnValueOnce(
					new Promise<void>((_resolve, reject) => {
						failSpawn = reject;
					})
				);

				const deps = createMockDeps({
					sessionsRef: { current: [createMockSession({ inputMode: 'ai' })] },
				});
				renderHook(() => useRemoteHandlers(deps));
				const handler = (window.addEventListener as any).mock.calls.find(
					(call: any[]) => call[0] === 'maestro:remoteCommand'
				)[1];

				const pending = handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							receiptChannel: RECEIPT_CHANNEL,
							sessionId: 'session-1',
							command: 'explain this code',
							inputMode: 'ai',
						},
					})
				);

				await act(async () => {
					vi.advanceTimersByTime(60_000);
				});
				failSpawn?.(new Error('spawn ENOENT: claude'));
				await act(async () => {
					await pending;
				});

				expect(receipts()).toHaveLength(1);
				expect(receipts()[0][1]).toBe(false);
				expect(String(receipts()[0][2])).toContain('remote-spawn-error');
			} finally {
				vi.useRealTimers();
			}
		});

		// The steps before the spawn are slow too. Building the system prompt
		// runs `git status` on the agent's checkout; on a large worktree that
		// outlasted the sender's 3s window, and a voice dispatch whose prompt
		// went on to run normally failed as "not delivered (renderer-timeout)".
		it('reports a slow pre-spawn step once the turn starts', async () => {
			vi.useFakeTimers();
			try {
				let releasePrompt: (() => void) | undefined;
				(window.maestro.prompts.get as any).mockReturnValueOnce(
					new Promise((resolve) => {
						releasePrompt = () =>
							resolve({ success: true, content: 'Maestro System Context: {{AGENT_NAME}}' });
					})
				);

				const deps = createMockDeps({
					sessionsRef: { current: [createMockSession({ inputMode: 'ai' })] },
				});
				renderHook(() => useRemoteHandlers(deps));
				const handler = (window.addEventListener as any).mock.calls.find(
					(call: any[]) => call[0] === 'maestro:remoteCommand'
				)[1];

				const pending = handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							receiptChannel: RECEIPT_CHANNEL,
							sessionId: 'session-1',
							command: 'explain this code',
							inputMode: 'ai',
						},
					})
				);

				await act(async () => {
					vi.advanceTimersByTime(60_000);
				});
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(receipts()).toHaveLength(0);

				releasePrompt?.();
				await act(async () => {
					await pending;
				});
				expect(window.maestro.process.spawn).toHaveBeenCalledTimes(1);
				expect(receipts()).toEqual([[RECEIPT_CHANNEL, true, undefined]]);
			} finally {
				vi.useRealTimers();
			}
		});

		it.each([true, false])(
			'answers a slow native result with its outcome, not a handover (%s)',
			async (success) => {
				vi.useFakeTimers();
				try {
					const native =
						Promise.withResolvers<Awaited<ReturnType<typeof window.maestro.process.spawn>>>();
					vi.mocked(window.maestro.process.spawn).mockReturnValueOnce(native.promise);
					renderHook(() => useRemoteHandlers(createMockDeps()));
					const pending = getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								receiptChannel: RECEIPT_CHANNEL,
								sessionId: 'session-1',
								command: 'Delayed command',
								inputMode: 'ai',
							},
						})
					);
					await act(async () => vi.advanceTimersByTimeAsync(3400));
					expect(window.maestro.process.spawn).toHaveBeenCalledOnce();
					// No timer answers while the native start is pending.
					expect(receipts()).toHaveLength(0);
					native.resolve({ success, pid: success ? 123 : 0 });
					await act(async () => {
						await pending;
					});
					expect(receipts()).toHaveLength(1);
					expect(receipts()[0][1]).toBe(success);
					expect(useSessionStore.getState().sessions[0].aiTabs[0].state).toBe(
						success ? 'busy' : 'idle'
					);
				} finally {
					vi.useRealTimers();
				}
			}
		);

		// CodeRabbit on PR #1357: the reason string is logged at warn level in the
		// main process, so remote command text must not ride along in it.
		it('rejects an unknown slash command without echoing the command text', async () => {
			await dispatchWithReceipt(createMockSession({ inputMode: 'ai' }), {
				sessionId: 'session-1',
				command: '/nope sk-secret-token-value',
				inputMode: 'ai',
			});

			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(receipts()).toEqual([[RECEIPT_CHANNEL, false, 'unknown-command']]);
			expect(JSON.stringify(receipts())).not.toContain('sk-secret-token-value');
		});

		it('sends nothing when the command arrived without a receipt channel', async () => {
			await dispatchWithReceipt(createMockSession({ inputMode: 'ai' }), {
				sessionId: 'session-1',
				command: 'explain this code',
				inputMode: 'ai',
				receiptChannel: undefined,
			});

			expect(window.maestro.process.spawn).toHaveBeenCalled();
			expect(receipts()).toHaveLength(0);
		});
	});

	// ========================================================================
	// Event listener lifecycle
	// ========================================================================

	describe('event listener lifecycle', () => {
		it('uses the same function reference for addEventListener and removeEventListener', () => {
			const { unmount } = renderHook(() => useRemoteHandlers(createMockDeps()));

			const addCall = (window.addEventListener as any).mock.calls.find(
				(c: any[]) => c[0] === 'maestro:remoteCommand'
			);
			const addedFn = addCall[1];

			unmount();

			const removeCall = (window.removeEventListener as any).mock.calls.find(
				(c: any[]) => c[0] === 'maestro:remoteCommand'
			);
			const removedFn = removeCall[1];

			expect(addedFn).toBe(removedFn);
		});
	});

	// ========================================================================
	// Agent Resilience prompt snapshot
	// ========================================================================

	// Prompts that arrive from `maestro-cli dispatch`, a Cue pipeline, or the
	// web/mobile composer come through THIS handler, which spawns directly
	// instead of going through `agentStore.processQueuedItem` (which snapshots
	// for itself). Without a snapshot here,
	// `scheduleRetryForError` logs "No prompt snapshot to resend" and falls back
	// to the error modal - so every unattended prompt lost auto-retry, which is
	// the case that needs it most.
	describe('Agent Resilience prompt snapshot', () => {
		it('records a retry snapshot so a remote prompt can be auto-resent', async () => {
			const session = createMockSession();
			const deps = createMockDeps({ sessionsRef: { current: [session] } });

			renderHook(() => useRemoteHandlers(deps));
			const handler = getRemoteCommandHandler();

			await act(async () => {
				await handler(
					new CustomEvent('maestro:remoteCommand', {
						detail: { sessionId: 'session-1', command: 'explain this code', inputMode: 'ai' },
					})
				);
			});

			expect(noteDirectDispatchMock).toHaveBeenCalled();
			const [snapSessionId, item] = noteDirectDispatchMock.mock.calls[0];
			expect(snapSessionId).toBe('session-1');
			// Pinned to the resolved target tab, so a replay lands on the tab this
			// spawn actually wrote to rather than the agent's current active tab.
			expect(item.tabId).toBe('tab-1');
			expect(item.type).toBe('message');
			expect(item.text).toBe('explain this code');
		});
	});

	describe('Grok remote command queue boundary', () => {
		let session: Session;
		let deps: UseRemoteHandlersDeps;
		const command = {
			command: '/deploy',
			description: 'Deploy',
			prompt: '{{AGENT_NAME}} $ARGUMENTS',
		};
		beforeEach(() => {
			session = createMockSession({
				toolType: 'grok',
				customEnvVars: { GROK_HOME: '/fixtures/account-a' },
				agentCommands: [{ ...command, prompt: 'stale native body' }],
			});
			session.aiTabs.push({
				...session.aiTabs[0],
				id: 'target',
				name: 'Target',
				customModel: 'grok-4.5',
				customEffort: 'high',
				permissionMode: 'readonly',
			});
			deps = createMockDeps({
				sessionsRef: { current: [session] },
				customAICommandsRef: { current: [command] },
				speckitCommandsRef: { current: [{ ...command, prompt: 'bundled collision' }] },
			});
			useSessionStore.setState({ sessions: [session] });
			setCapabilitiesCache('grok', AGENT_CAPABILITIES.grok);
			Object.assign(window.maestro.agents, {
				getConfig: vi.fn().mockResolvedValue({}),
				discoverSlashCommands: vi.fn().mockResolvedValue(null),
			});
			Object.assign(window.maestro, {
				settings: { get: vi.fn().mockResolvedValue({}) },
				sshRemote: {
					getConfigs: vi.fn().mockResolvedValue({
						success: true,
						configs: [{ id: 'remote-1', enabled: true, host: 'fixture.invalid' }],
					}),
				},
			});
		});

		it.each([false, true])(
			'queues raw arguments once for the pinned tab (SSH %s)',
			async (remote) => {
				if (remote)
					session.sessionSshRemoteConfig = {
						enabled: true,
						remoteId: 'remote-1',
						workingDirOverride: '/remote/work',
					};
				const text = '  /deploy\t  $& $$ {{AGENT_NAME}}\nnext  ';
				renderHook(() => useRemoteHandlers(deps));
				await act(async () => {
					await getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								tabId: 'target',
								command: text,
								inputMode: 'ai',
								receiptChannel: 'macro-receipt',
							},
						})
					);
				});
				const current = useSessionStore.getState().sessions[0];
				expect(current.executionQueue).toEqual([
					expect.objectContaining({
						type: 'command',
						command: '/deploy',
						commandArgs: '$& $$ {{AGENT_NAME}}\nnext',
						tabId: 'target',
						tabName: 'Target',
						readOnlyMode: true,
						// The queued item codifies the whole turn; the tab's model and effort lead it.
						turnSettings: expect.objectContaining({ model: 'grok-4.5', effort: 'high' }),
						commandScope: { provider: 'grok' },
					}),
				]);
				expect(current.executionQueue![0]).not.toHaveProperty('text');
				expect(current.customEnvVars).toEqual({ GROK_HOME: '/fixtures/account-a' });
				expect(current.sessionSshRemoteConfig).toEqual(session.sessionSshRemoteConfig);
				expect(current.activeTabId).toBe('tab-1');
				expect(current.aiCommandHistory).toEqual([text.trim()]);
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
					'macro-receipt',
					true,
					undefined
				);
				expect(window.maestro.agents.discoverSlashCommands).not.toHaveBeenCalled();
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
				expect(window.maestro.agents.get).not.toHaveBeenCalled();
				expect(window.maestro.prompts.get).not.toHaveBeenCalled();
			}
		);

		it.each([
			['missing requested tab', { tabId: 'missing' }, 'tab-not-found:missing'],
			['attachments', { images: ['data:image/png;base64,fixture'] }, 'command-images-unsupported'],
		] as const)('refuses %s before queue acceptance', async (_label, extra, reason) => {
			renderHook(() => useRemoteHandlers(deps));
			await act(async () => {
				await getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: session.id,
							tabId: 'target',
							command: '/deploy argument',
							inputMode: 'ai',
							receiptChannel: 'macro-receipt',
							...extra,
						},
					})
				);
			});
			expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
				'macro-receipt',
				false,
				reason
			);
		});

		it.each([
			['account', { customEnvVars: { GROK_HOME: '/fixtures/account-b' } }],
			['cwd', { cwd: '/other-project' }],
			['host', { sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-2' } }],
			['provider', { toolType: 'claude-code' }],
			['missing tab', { aiTabs: [] }],
		] as const)('rejects a %s change while capabilities resolve', async (label, change) => {
			clearCapabilitiesCache();
			let resolve!: (value: typeof AGENT_CAPABILITIES.grok) => void;
			vi.mocked(window.maestro.agents.getCapabilities).mockReturnValueOnce(
				new Promise((done) => {
					resolve = done;
				})
			);
			renderHook(() => useRemoteHandlers(deps));
			await act(async () => {
				const pending = getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: session.id,
							tabId: 'target',
							command: '/deploy argument',
							inputMode: 'ai',
							receiptChannel: 'macro-receipt',
						},
					})
				);
				useSessionStore.setState({ sessions: [{ ...session, ...change } as Session] });
				resolve(AGENT_CAPABILITIES.grok);
				await pending;
			});
			expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
				'macro-receipt',
				false,
				label === 'missing tab' ? 'command-target-unavailable' : 'command-target-changed'
			);
		});

		it.each([false, true])(
			'rejects native input immediately before discovery settles (literal %s)',
			async (literalPrompt) => {
				session.aiTabs[0].agentSessionId = 'fixture-native-session';
				if (!literalPrompt) {
					deps.customAICommandsRef.current = [];
					deps.speckitCommandsRef.current = [];
				}
				let resolve!: (value: null) => void;
				vi.mocked(window.maestro.agents.discoverSlashCommands).mockReturnValueOnce(
					new Promise((done) => {
						resolve = done;
					})
				);
				renderHook(() => useRemoteHandlers(deps));
				await act(async () => {
					const pending = getRemoteCommandHandler()(
						new CustomEvent('maestro:remoteCommand', {
							detail: {
								sessionId: session.id,
								command: '/deploy private-argument',
								inputMode: 'ai',
								literalPrompt,
								receiptChannel: 'macro-receipt',
							},
						})
					);
					expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
						'macro-receipt',
						false,
						'unsupported-grok-command'
					);
					expect(window.maestro.agents.discoverSlashCommands).toHaveBeenCalledOnce();
					resolve(null);
					await pending;
				});
				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledTimes(1);
				expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
				expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			}
		);
	});

	// A message a web or phone client sends to a tab reaches the machine that runs the agent's
	// turns, with the same delivery receipt in every mode: local and SSH spawn it here, a hosted
	// agent's goes to its host as typed (`sendHostedTurn()`), never to a spawn main would refuse.
	// Maestro's `/history` runs for the tab in every mode: here, or on the host for its own tab.
	describe('mode parity: a remote command reaches the machine that runs the turn', () => {
		const act$ = vi.fn();
		const hostSends = () => act$.mock.calls.filter(([, , action]) => action?.kind === 'send');

		beforeEach(() => {
			usePeerMirrorStore.setState(usePeerMirrorStore.getInitialState());
			useSettingsStore.setState({ federationHostedAgents: true } as any);
			act$.mockReset();
			act$.mockResolvedValue({
				ok: true,
				result: { kind: 'send', receipt: { status: 'started' } },
			});
			(window as any).maestro.federation = { act: act$ };
			const { peer } = replacePeerAgents(
				createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
				[{ id: 'h1', name: 'Docs', toolType: 'claude-code', aiTabs: [{ id: 'tab-1' }] }],
				[],
				1
			);
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
		});

		afterEach(() => {
			usePeerMirrorStore.setState(usePeerMirrorStore.getInitialState());
			useSettingsStore.setState({ federationHostedAgents: false } as any);
			registerMaestroBuiltinCommandHandlers(null);
		});

		const send = async (mode: AgentMode, command: string, overrides: Partial<Session> = {}) => {
			const session = createMockSession({
				...agentModeFields(mode),
				inputMode: 'ai',
				...overrides,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id } as any);
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } })));
			await act(async () =>
				getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: session.id,
							tabId: 'tab-1',
							command,
							inputMode: 'ai',
							receiptChannel: 'receipt',
						},
					})
				)
			);
			return session;
		};

		it.each(AGENT_MODES)(
			'%s: a message runs where the agent runs and is acked delivered',
			async (mode) => {
				const session = await send(mode, 'hello');

				expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
					'receipt',
					true,
					undefined
				);
				const spawned = vi.mocked(window.maestro.process.spawn).mock.calls.map(([config]) => ({
					sessionId: config.sessionId,
					prompt: config.prompt,
				}));
				const hosted = hostSends().map(([, , action]) => ({
					tabId: action.tabId,
					text: action.text,
				}));
				if (mode === 'hosted') {
					expect(spawned).toEqual([]);
					expect(hosted).toEqual([{ tabId: 'tab-1', text: 'hello' }]);
				} else {
					expect(spawned).toEqual([
						expect.objectContaining({ sessionId: `${session.id}-ai-tab-1` }),
					]);
					expect(hosted).toEqual([]);
				}
			}
		);

		it.each(AGENT_MODES)('%s: /history runs for the tab and nothing spawns here', async (mode) => {
			const history = vi.fn().mockResolvedValue(undefined);
			registerMaestroBuiltinCommandHandlers({ history, skills: vi.fn() });
			act$.mockResolvedValue({ ok: true, result: { kind: 'send', receipt: { status: 'ran' } } });

			const session = await send(mode, '/history');

			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
				'receipt',
				true,
				undefined
			);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
			if (mode === 'hosted') {
				expect(history).not.toHaveBeenCalled();
				expect(hostSends().map(([, , action]) => action.text)).toEqual(['/history']);
			} else {
				expect(history).toHaveBeenCalledExactlyOnceWith({ sessionId: session.id, tabId: 'tab-1' });
			}
		});

		// Parity round 3, N1: a dispatched message names the tab it lands in, in every mode, through
		// the same namer with the same text (a hosted send names it once the host took it).
		it.each(AGENT_MODES)('%s: a dispatched message names the tab it lands in', async (mode) => {
			vi.mocked(requestTabAutoNameForMessage).mockClear();
			const session = await send(mode, 'Fix the login bug');

			expect(vi.mocked(requestTabAutoNameForMessage).mock.calls).toEqual([
				[expect.objectContaining({ id: session.id }), 'tab-1', 'Fix the login bug', 'remote'],
			]);
		});

		it.each(AGENT_MODES)('%s: a dispatched slash command names no tab', async (mode) => {
			vi.mocked(requestTabAutoNameForMessage).mockClear();
			await send(mode, '/not-a-command');

			expect(requestTabAutoNameForMessage).not.toHaveBeenCalled();
		});

		// M19: a host has no `--force`, so a forced message for a busy host tab waits in its queue.
		// The ack says queued, with the host's item, so the CLI prints what happened.
		it('hosted: a --force message the host queues behind a busy tab is acked queued, never delivered (M19)', async () => {
			act$.mockResolvedValue({
				ok: true,
				result: {
					kind: 'send',
					receipt: { status: 'queued', itemId: 'q-7', position: 2, queueLength: 2 },
				},
			});
			const session = createBusyTabSession(agentModeFields('hosted'));
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id } as any);
			renderHook(() => useRemoteHandlers(createMockDeps({ sessionsRef: { current: [session] } })));
			await act(async () =>
				getRemoteCommandHandler()(
					new CustomEvent('maestro:remoteCommand', {
						detail: {
							sessionId: session.id,
							tabId: 'tab-1',
							command: 'hello',
							inputMode: 'ai',
							force: true,
							receiptChannel: 'receipt',
						},
					})
				)
			);

			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledExactlyOnceWith(
				'receipt',
				true,
				undefined,
				{ itemId: 'q-7', position: 2 }
			);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});

		it('hosted: a host that refuses the message acks it undelivered and spawns nothing', async () => {
			act$.mockResolvedValue(null);

			await send('hosted', 'hello');

			expect(window.maestro.process.sendRemoteCommandReceipt).toHaveBeenCalledWith(
				'receipt',
				false,
				'host-refused'
			);
			expect(window.maestro.process.spawn).not.toHaveBeenCalled();
		});
	});
});
