/**
 * Tests for useWizardHandlers hook
 *
 * Tests:
 *   - Slash command discovery effect
 *   - Wizard state sync effect (context → tab state)
 *   - sendWizardMessageWithThinking (thinking chunk routing)
 *   - handleHistoryCommand (/history slash command)
 *   - handleSkillsCommand (/skills slash command)
 *   - handleWizardCommand (/wizard slash command)
 *   - handleLaunchWizardTab (launch wizard in new tab)
 *   - isWizardActiveForCurrentTab (derived value)
 *   - handleWizardComplete (converts wizard tab to normal session)
 *   - handleWizardLetsGo (generates documents)
 *   - handleToggleWizardShowThinking (toggle thinking display)
 *   - handleWizardLaunchSession (onboarding wizard → session creation)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logger } from '../../../renderer/utils/logger';
import { renderHook, act, cleanup } from '@testing-library/react';

// ============================================================================
// Mocks
// ============================================================================

vi.mock('../../../renderer/services/git', () => ({
	gitService: {
		isRepo: vi.fn().mockResolvedValue(false),
		getBranches: vi.fn().mockResolvedValue(['main']),
		getTags: vi.fn().mockResolvedValue([]),
	},
}));

vi.mock('../../../renderer/stores/notificationStore', async () => {
	const actual = await vi.importActual('../../../renderer/stores/notificationStore');
	return { ...actual, notifyToast: vi.fn() };
});

let idCounter = 0;
vi.mock('../../../renderer/utils/ids', () => ({
	generateId: vi.fn(() => `mock-id-${++idCounter}`),
}));

vi.mock('../../../renderer/utils/sessionValidation', () => ({
	validateNewSession: vi.fn(() => ({ valid: true, error: null })),
}));

vi.mock('../../../renderer/constants/app', () => ({
	getSlashCommandDescription: vi.fn((cmd: string) => `Description for ${cmd}`),
}));

// autorunSynopsisPrompt is now loaded via IPC (window.maestro.prompts.get)
// and cached in the hook's module-level cache via loadWizardHandlersPrompts()

vi.mock('../../../shared/synopsis', () => ({
	parseSynopsis: vi.fn((response: string) => ({
		shortSummary: 'Short summary',
		fullSynopsis: response,
		nothingToReport: false,
	})),
}));

vi.mock('../../../shared/formatters', () => ({
	formatRelativeTime: vi.fn(() => '5 minutes ago'),
}));

vi.mock('../../../renderer/components/BatchRunnerModal', () => ({
	DEFAULT_BATCH_PROMPT: 'Run each task sequentially.',
}));

// A hosted tab's name and session reach its host through these; hostedTurns.test.ts covers the wire.
vi.mock('../../../renderer/services/hostedTurns', async () => {
	const actual = await vi.importActual('../../../renderer/services/hostedTurns');
	return {
		...actual,
		renameHostedTab: vi.fn(),
		settleHostedWizardTab: vi.fn(),
		startHostedConversation: vi.fn(),
	};
});
import {
	renameHostedTab,
	settleHostedWizardTab,
	startHostedConversation,
} from '../../../renderer/services/hostedTurns';
import { AGENT_MODES, agentModeFields } from '../../helpers';

import { useWizardHandlers } from '../../../renderer/hooks/wizard/useWizardHandlers';
import type { UseWizardHandlersDeps } from '../../../renderer/hooks/wizard/useWizardHandlers';
import { updateSessionWith, useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useModalStore, getModalActions } from '../../../renderer/stores/modalStore';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import { gitService } from '../../../renderer/services/git';
import { validateNewSession } from '../../../renderer/utils/sessionValidation';
import { parseSynopsis } from '../../../shared/synopsis';
import type { Session, AITab } from '../../../renderer/types';
import type { WizardState } from '../../../renderer/components/Wizard/WizardContext/types';
import { createMockAITab } from '../../helpers/mockTab';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import { resetStores } from '../../helpers/resetStores';
import { makeGrokCommandObservation } from '../../fixtures/grok-command-observation';
import type { GrokCommandDiscoveryResult } from '../../../main/agents/grok-skills';
import { resolve } from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRuntimeBuiltinCommands } from '../../../shared/maestro-lib/runtime/builtin-commands';
import { createProcessRegistry } from '../../../shared/maestro-lib/runtime/processes';
import { discoverClaudeSkills } from '../../../shared/maestro-lib/agents/claude-skills';
import {
	formatClaudeSkillsMessage,
	HISTORY_COMMAND_TEXT,
} from '../../../shared/maestroBuiltinCommandText';

// ============================================================================
// Test Helpers
// ============================================================================

const createMockTab = (overrides: Partial<AITab> = {}): AITab =>
	createMockAITab({
		agentSessionId: 'agent-session-1',
		name: 'Tab 1',
		createdAt: Date.now() - 60000,
		saveToHistory: true,
		showThinking: 'off',
		...overrides,
	});

// Thin wrapper: pre-populates an AI tab so wizard handlers have a tab
// target.
const createMockSession = (overrides: Partial<Session> = {}): Session =>
	baseCreateMockSession({
		name: 'Test Agent',
		cwd: '/projects/test',
		fullPath: '/projects/test',
		projectRoot: '/projects/test',
		port: 3000,
		fileTreeAutoRefreshInterval: 180,
		shellCwd: '/projects/test',
		aiCommandHistory: [],
		shellCommandHistory: [],
		aiTabs: [createMockTab()],
		activeTabId: 'tab-1',
		unifiedTabOrder: [{ type: 'ai' as const, id: 'tab-1' }],
		...overrides,
	});

const createMockDeps = (overrides: Partial<UseWizardHandlersDeps> = {}): UseWizardHandlersDeps => ({
	inlineWizardContext: {
		isWizardActive: false,
		isInitializing: false,
		isWaiting: false,
		wizardMode: 'new',
		wizardGoal: null,
		confidence: 0,
		ready: false,
		readyToGenerate: false,
		conversationHistory: [],
		isGeneratingDocs: false,
		generatedDocuments: [],
		existingDocuments: [],
		error: null,
		streamingContent: '',
		generationProgress: null,
		wizardTabId: null,
		agentSessionId: null,
		state: {} as any,
		getStateForTab: vi.fn(() => undefined),
		isWizardActiveForTab: vi.fn(() => false),
		selectWizardTab: vi.fn(),
		startWizard: vi.fn(),
		endWizard: vi.fn().mockResolvedValue(null),
		sendMessage: vi.fn().mockResolvedValue(undefined),
		setConfidence: vi.fn(),
		setMode: vi.fn(),
		setGoal: vi.fn(),
		setGeneratingDocs: vi.fn(),
		setGeneratedDocuments: vi.fn(),
		setExistingDocuments: vi.fn(),
		setError: vi.fn(),
		clearError: vi.fn(),
		retryLastMessage: vi.fn().mockResolvedValue(undefined),
		addAssistantMessage: vi.fn(),
		clearConversation: vi.fn(),
		reset: vi.fn(),
		generateDocuments: vi.fn().mockResolvedValue(undefined),
	} as any,
	wizardContext: {
		state: {
			currentStep: 'agent' as any,
			isOpen: false,
			selectedAgent: 'claude-code',
			availableAgents: [],
			agentName: 'Test Agent',
			directoryPath: '/projects/test',
			isGitRepo: false,
			detectedAgentPath: null,
			directoryError: null,
			hasExistingAutoRunDocs: false,
			existingDocsCount: 0,
			existingDocsChoice: null,
			conversationHistory: [],
			confidenceLevel: 0,
			isReadyToProceed: false,
			isConversationLoading: false,
			conversationError: null,
			generatedDocuments: [],
			currentDocumentIndex: 0,
			isGeneratingDocuments: false,
			generationError: null,
			editedPhase1Content: null,
			wantsTour: false,
			isComplete: false,
			createdSessionId: null,
		} as any,
		completeWizard: vi.fn().mockResolvedValue(undefined),
		clearResumeState: vi.fn().mockResolvedValue(undefined),
	},
	spawnBackgroundSynopsis: vi.fn().mockResolvedValue({
		success: true,
		response: 'Synopsis response text',
		usageStats: { inputTokens: 100, outputTokens: 50 },
	}),
	addHistoryEntry: vi.fn(),
	startBatchRun: vi.fn(),
	handleAutoRunRefreshRef: { current: vi.fn() },
	setInputValueRef: { current: vi.fn() },
	inputRef: { current: null },
	...overrides,
});

/**
 * Helper: create an inline wizard tab state matching a tab's wizardState.
 * The sync effect reads from getStateForTab and writes to tab.wizardState.
 * Without this, the sync effect clears wizardState on mount.
 */
const createMatchingInlineWizardTabState = (wizardState: any) => ({
	isActive: wizardState?.isActive ?? true,
	isWaiting: wizardState?.isWaiting ?? false,
	mode: wizardState?.mode ?? 'new',
	goal: wizardState?.goal ?? null,
	confidence: wizardState?.confidence ?? 0,
	ready: wizardState?.ready ?? false,
	conversationHistory: (wizardState?.conversationHistory ?? []).map((msg: any) => ({
		id: msg.id,
		role: msg.role,
		content: msg.content,
		timestamp: msg.timestamp,
		confidence: msg.confidence,
		ready: msg.ready,
		images: msg.images,
	})),
	previousUIState: wizardState?.previousUIState ?? null,
	error: wizardState?.error ?? null,
	isGeneratingDocs: wizardState?.isGeneratingDocs ?? false,
	generatedDocuments: (wizardState?.generatedDocuments ?? []).map((doc: any) => ({
		filename: doc.filename,
		content: doc.content,
		taskCount: doc.taskCount,
		savedPath: doc.savedPath,
	})),
	streamingContent: wizardState?.streamingContent ?? '',
	currentDocumentIndex: wizardState?.currentDocumentIndex ?? 0,
	generationProgress: null,
	projectPath: null,
	subfolderPath: wizardState?.subfolderPath,
	agentSessionId: wizardState?.agentSessionId,
	subfolderName: wizardState?.subfolderName,
});

const setupMaestroMocks = () => {
	(window as any).maestro = {
		claude: {
			getCommands: vi.fn().mockResolvedValue([]),
			getSkills: vi.fn().mockResolvedValue([]),
		},
		agents: {
			discoverSlashCommands: vi.fn().mockResolvedValue([]),
			// Provider-level env vars: none unless a test sets them.
			getCustomEnvVars: vi.fn().mockResolvedValue(null),
			get: vi.fn().mockResolvedValue({ id: 'claude-code', name: 'Claude Code' }),
		},
		stats: {
			recordSessionCreated: vi.fn(),
		},
		// `/wizard <input>` names the tab from the argument, which logs and spawns
		// the ephemeral namer through these two bridges.
		logger: {
			log: vi.fn().mockResolvedValue(undefined),
		},
		tabNaming: {
			generateTabName: vi.fn().mockResolvedValue(null),
		},
	};
};

// ============================================================================
// Test Suite
// ============================================================================

describe('useWizardHandlers', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		idCounter = 0;
		useSessionStore.setState({
			sessions: [],
			activeSessionId: null,
			groups: [],
			// The restart sweep is gated on this. Reset it so a test that flips it on
			// cannot make the sweep fire inside an unrelated test that follows.
			sessionsLoaded: false,
		} as any);
		useSettingsStore.setState({
			defaultSaveToHistory: true,
			defaultShowThinking: 'off',
			conductorProfile: 'default',
		} as any);
		useUIStore.setState({
			activeRightTab: 'files',
			activeFocus: 'main',
		} as any);
		useModalStore.setState({
			modals: new Map(),
		} as any);
		setupMaestroMocks();
	});

	afterEach(() => {
		cleanup();
		delete (window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__;
	});

	// ========================================================================
	// Slash command discovery effect
	// ========================================================================
	describe('ephemeral Grok command discovery', () => {
		let session: Session;
		let receipt: GrokCommandDiscoveryResult;
		const discover = vi.fn();
		const unsubscribe = vi.fn();
		let externalChange: () => void;
		const unavailable: GrokCommandDiscoveryResult = {
			status: 'unavailable',
			commands: [],
			reason: 'observation-unavailable',
		};

		const mountDiscovery = async () => {
			const hook = renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			return hook;
		};

		beforeEach(() => {
			resetStores(useSessionStore, useSettingsStore, useModalStore, useUIStore);
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-10-31T12:00:00Z'));
			session = createMockSession({
				toolType: 'grok',
				cwd: resolve('project-a'),
				projectRoot: resolve('project-a'),
				customEnvVars: { GROK_HOME: resolve('account-a') },
				customModel: 'grok-4.5',
				customEffort: 'high',
			});
			const observed = makeGrokCommandObservation({
				cwd: session.cwd,
				sessionId: session.aiTabs[0].agentSessionId!,
				environment: { surface: 'cli', sessionCustomEnvVars: session.customEnvVars },
			});
			receipt = {
				status: 'discovered',
				commands: [
					{
						...(observed.commands[0] as { name: string; description: string }),
						kind: 'skill',
						scope: 'repo',
						argumentHint: '<file>',
					},
				],
				binding: {
					route: 'grok-acp',
					sessionId: observed.sessionId,
					processGeneration: observed.processGeneration,
					configGeneration: observed.configGeneration,
					catalogRevision: observed.catalogRevision,
					agentVersion: observed.agentVersion,
					observedAt: observed.observedAt,
				},
			};
			discover.mockReset().mockResolvedValue(receipt);
			window.maestro.agents.discoverSlashCommands = discover;
			window.maestro.settings = {
				onExternalChange: vi.fn((callback: () => void) => {
					externalChange = callback;
					return unsubscribe;
				}),
			} as unknown as typeof window.maestro.settings;
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		});

		afterEach(() => {
			cleanup();
			vi.useRealTimers();
			resetStores(useSessionStore, useSettingsStore, useModalStore, useUIStore);
		});

		it.each(['claude-code', 'codex', 'opencode', 'copilot-cli', 'antigravity'] as const)(
			'clears Grok discovery on %s selection and preserves its legacy discovery behavior',
			async (toolType) => {
				const { result, unmount } = await mountDiscovery();
				expect(result.current.grokCommandDiscovery).toEqual(receipt);
				expect(window.maestro.settings.onExternalChange).toHaveBeenCalledOnce();
				const next = createMockSession({
					id: 'other-provider',
					toolType,
					cwd: resolve('other-project'),
					projectRoot: resolve('other-project'),
					customPath: resolve('bin', toolType),
					customEnvVars: { CODEX_HOME: resolve('other-account') },
				});
				const legacyCommand = {
					name: 'legacy-skill',
					description: 'Selected provider skill',
					prompt: 'Selected provider prompt body',
				};
				discover.mockClear().mockResolvedValue([legacyCommand]);
				await act(async () =>
					useSessionStore.setState({ sessions: [session, next], activeSessionId: next.id })
				);

				expect(result.current.grokCommandDiscovery).toBeNull();
				expect(unsubscribe).toHaveBeenCalledOnce();
				expect(window.maestro.settings.onExternalChange).toHaveBeenCalledOnce();
				const expectedCalls = [
					[
						toolType,
						next.cwd,
						next.customPath,
						undefined,
						// The agent's own vars pick its account for Codex and Claude, and agy's config.
						...(toolType === 'codex' || toolType === 'claude-code' || toolType === 'antigravity'
							? [next.customEnvVars]
							: []),
					],
				];
				expect(discover.mock.calls).toEqual(expectedCalls);
				expect(vi.mocked(window.maestro.claude.getCommands).mock.calls).toEqual(
					toolType === 'claude-code' ? [[next.projectRoot]] : []
				);
				expect(useSessionStore.getState().sessions).toEqual([
					session,
					{
						...next,
						agentCommands: [
							{
								command: '/legacy-skill',
								description: legacyCommand.description,
								prompt: legacyCommand.prompt,
							},
						],
					},
				]);
				await act(async () => window.dispatchEvent(new Event('focus')));
				expect(result.current.grokCommandDiscovery).toBeNull();
				expect(discover.mock.calls).toEqual(expectedCalls);
				expect(vi.getTimerCount()).toBe(0);
				unmount();
				expect(unsubscribe).toHaveBeenCalledOnce();
			}
		);

		it.each(['object', 'sparse', 'null catalog', 'null entry', 'missing description'])(
			'rejects a %s catalog received over IPC without changing stores',
			async (shape) => {
				const command = receipt.commands[0];
				const malformed: Record<string, unknown> = {
					object: { 0: command, length: 1 },
					sparse: new Array(1),
					'null catalog': null,
					'null entry': [null],
					'missing description': [{ name: command.name, kind: command.kind }],
				};
				discover.mockResolvedValue({ ...receipt, commands: malformed[shape] });
				const stores = [useSessionStore, useSettingsStore, useModalStore, useUIStore];
				const before = stores.map((store) => store.getState());
				const { result } = await mountDiscovery();

				expect(result.current.grokCommandDiscovery).toEqual({
					status: 'unavailable',
					commands: [],
					reason: 'invalid-catalog',
				});
				expect(discover.mock.calls).toEqual([
					[
						{
							providerId: 'grok',
							context: {
								kind: 'agent',
								sessionId: session.id,
								model: session.customModel,
								effort: session.customEffort,
							},
						},
					],
				]);
				stores.forEach((store, index) => expect(store.getState()).toBe(before[index]));
				expect(window.maestro.claude.getCommands).not.toHaveBeenCalled();
				expect(vi.getTimerCount()).toBe(0);
			}
		);

		it.each([
			'cwd',
			'account',
			'empty env',
			'inherited env',
			'executable',
			'arguments',
			'model',
			'effort',
			'shell env',
			'external change',
			'completion open',
			'focus',
		])('refreshes selected discovery on %s', async (trigger) => {
			const patches: Record<string, Partial<Session>> = {
				cwd: { cwd: resolve('project-b') },
				account: { customEnvVars: { GROK_HOME: resolve('account-b') } },
				'empty env': { customEnvVars: {} },
				'inherited env': { customEnvVars: undefined },
				executable: { customPath: resolve('bin-b', 'grok') },
				arguments: { customArgs: '--fixture' },
				model: { customModel: 'grok-composer-2.5-fast' },
				effort: { customEffort: 'low' },
			};
			const deps = createMockDeps({ slashCommandOpen: false });
			const { result, rerender } = renderHook((props) => useWizardHandlers(props), {
				initialProps: deps,
			});
			await act(async () => {});
			expect(result.current.grokCommandDiscovery).toEqual(receipt);
			let reply!: (value: GrokCommandDiscoveryResult) => void;
			discover.mockReturnValueOnce(
				new Promise((ok) => {
					reply = ok;
				})
			);
			act(() => {
				if (patches[trigger])
					useSessionStore.getState().updateSession(session.id, patches[trigger]);
				if (trigger === 'shell env')
					useSettingsStore.setState({ shellEnvVars: { GROK_HOME: resolve('account-b') } });
				if (trigger === 'external change') externalChange();
				if (trigger === 'completion open') rerender({ ...deps, slashCommandOpen: true });
				if (trigger === 'focus') window.dispatchEvent(new Event('focus'));
			});
			expect(result.current.grokCommandDiscovery).toBeNull();
			expect(discover).toHaveBeenLastCalledWith({
				providerId: 'grok',
				context: {
					kind: 'agent',
					sessionId: session.id,
					model: patches[trigger]?.customModel ?? session.customModel,
					effort: patches[trigger]?.customEffort ?? session.customEffort,
				},
			});
			await act(async () => reply(receipt));
			expect(result.current.grokCommandDiscovery).toEqual(receipt);
			expect(discover).toHaveBeenCalledTimes(2);
			expect(useSessionStore.getState().sessions).toEqual([{ ...session, ...patches[trigger] }]);
		});

		it.each(['agent', 'tab', 'native ID', 'tab model/effort'])(
			'discards out-of-order replies after changing %s',
			async (change) => {
				const replies: ((value: GrokCommandDiscoveryResult) => void)[] = [];
				discover.mockImplementation(() => new Promise((ok) => replies.push(ok)));
				const { result } = renderHook(() => useWizardHandlers(createMockDeps()));
				const tab = { ...session.aiTabs[0] };
				if (change === 'tab') tab.id = 'tab-b';
				if (change === 'native ID') tab.agentSessionId = 'native-b';
				if (change === 'tab model/effort') {
					tab.customModel = 'grok-composer-2.5-fast';
					tab.customEffort = 'low';
				}
				const next = {
					...session,
					id: change === 'agent' ? 'agent-b' : session.id,
					aiTabs: [tab],
					activeTabId: tab.id,
				};
				act(() =>
					useSessionStore.setState({
						sessions: [session, next].filter((s, i) => i === 1 || s.id !== next.id),
						activeSessionId: next.id,
					})
				);
				expect(result.current.grokCommandDiscovery).toBeNull();
				expect(discover).toHaveBeenLastCalledWith({
					providerId: 'grok',
					context: {
						kind: 'agent',
						sessionId: next.id,
						model: tab.customModel || next.customModel,
						effort: tab.customEffort || next.customEffort,
					},
				});
				const current = {
					...receipt,
					binding: { ...receipt.binding!, sessionId: tab.agentSessionId!, catalogRevision: 2 },
				};
				await act(async () => replies[1](current));
				await act(async () => replies[0](receipt));
				expect(result.current.grokCommandDiscovery).toEqual(current);
				expect(
					useSessionStore.getState().sessions.every((s) => s.agentCommands === undefined)
				).toBe(true);
			}
		);

		it.each(['settings', 'editAgent'] as const)(
			'withholds discovery while %s is open and refreshes on close',
			async (modal) => {
				const { result } = await mountDiscovery();
				act(() => useModalStore.getState().openModal(modal));
				expect(result.current.grokCommandDiscovery).toBeNull();
				await act(async () => externalChange());
				expect(discover).toHaveBeenCalledOnce();
				await act(async () => useModalStore.getState().closeModal(modal));
				expect(discover).toHaveBeenCalledTimes(2);
				expect(result.current.grokCommandDiscovery).toEqual(receipt);
			}
		);

		it('does not refresh for streamed logs and expires once without polling', async () => {
			const { result } = await mountDiscovery();
			await act(async () =>
				useSessionStore.getState().updateSession(session.id, {
					aiTabs: [
						{
							...session.aiTabs[0],
							logs: [{ id: 'delta', timestamp: Date.now(), source: 'ai', text: 'chunk' }],
						},
					],
				})
			);
			await act(async () => vi.advanceTimersByTimeAsync(29_999));
			expect(result.current.grokCommandDiscovery).toEqual(receipt);
			await act(async () => vi.advanceTimersByTimeAsync(1));
			expect(result.current.grokCommandDiscovery).toEqual(unavailable);
			expect(discover).toHaveBeenCalledOnce();
		});

		it.each(['resolve', 'reject'])(
			'bounds disconnected discovery at three seconds and ignores late %s',
			async (outcome) => {
				let reply!: (value: GrokCommandDiscoveryResult) => void;
				let reject!: (error: Error) => void;
				discover.mockReturnValue(
					new Promise((ok, fail) => {
						reply = ok;
						reject = fail;
					})
				);
				const { result } = renderHook(() => useWizardHandlers(createMockDeps()));
				await act(async () => vi.advanceTimersByTimeAsync(2_999));
				expect(result.current.grokCommandDiscovery).toBeNull();
				await act(async () => vi.advanceTimersByTimeAsync(1));
				const expired = result.current.grokCommandDiscovery;
				expect(expired).toEqual(unavailable);
				await act(async () =>
					outcome === 'resolve' ? reply(receipt) : reject(new Error('late disconnect'))
				);
				expect(result.current.grokCommandDiscovery).toBe(expired);
				expect(vi.getTimerCount()).toBe(0);
			}
		);

		it.each(['pending', 'published'])(
			'cancels %s discovery and removes subscriptions on unmount',
			async (state) => {
				let reply!: (value: GrokCommandDiscoveryResult) => void;
				if (state === 'pending')
					discover.mockReturnValue(
						new Promise((ok) => {
							reply = ok;
						})
					);
				const { result, unmount } = await mountDiscovery();
				const previous = result.current.grokCommandDiscovery;
				unmount();
				await act(async () => {
					if (state === 'pending') reply(receipt);
				});
				window.dispatchEvent(new Event('focus'));
				expect(unsubscribe).toHaveBeenCalledOnce();
				expect(vi.getTimerCount()).toBe(0);
				expect(discover).toHaveBeenCalledOnce();
				expect(result.current.grokCommandDiscovery).toBe(previous);
			}
		);

		it.each([
			'empty',
			'missing-context',
			'remote-unqualified',
			'managed-unqualified',
			'executable-unavailable',
			'observation-unavailable',
			'invalid-catalog',
			'canceled',
			'unbound',
			'foreign',
			'expired',
		])('preserves or rejects %s discovery without persistence', async (kind) => {
			let response: GrokCommandDiscoveryResult = {
				...unavailable,
				reason: kind as GrokCommandDiscoveryResult['reason'],
			};
			let expected = response;
			if (kind === 'empty') expected = response = { ...receipt, commands: [] };
			if (['unbound', 'foreign', 'expired'].includes(kind)) {
				const binding = { ...receipt.binding! };
				if (kind === 'foreign') binding.sessionId = 'foreign';
				if (kind === 'expired') binding.observedAt -= 30_000;
				response = { ...receipt, binding: kind === 'unbound' ? undefined : binding };
				expected = unavailable;
			}
			discover.mockResolvedValue(response);
			const { result } = await mountDiscovery();
			expect(result.current.grokCommandDiscovery).toEqual(expected);
			expect(useSessionStore.getState().sessions).toEqual([session]);
		});

		it.each(['sshRemoteId', 'sessionSshRemoteConfig', 'missing native ID'])(
			'withholds local discovery for %s and refreshes when local context returns',
			async (scope) => {
				const { result } = await mountDiscovery();
				const patch: Partial<Session> =
					scope === 'sshRemoteId'
						? { sshRemoteId: 'ssh-b' }
						: scope === 'sessionSshRemoteConfig'
							? { sessionSshRemoteConfig: { enabled: true, remoteId: 'ssh-b' } }
							: { aiTabs: [{ ...session.aiTabs[0], agentSessionId: null }] };
				await act(async () => useSessionStore.getState().updateSession(session.id, patch));
				expect(result.current.grokCommandDiscovery?.reason).toBe(
					scope === 'missing native ID' ? 'missing-context' : 'remote-unqualified'
				);
				expect(discover).toHaveBeenCalledOnce();
				await act(async () => useSessionStore.setState({ sessions: [session] }));
				expect(result.current.grokCommandDiscovery).toEqual(receipt);
				expect(discover).toHaveBeenCalledTimes(2);
			}
		);
	});

	describe('slash command discovery effect', () => {
		it('waits for host recovery before discovering commands and resumes without another edit', async () => {
			const state = window as unknown as Record<string, unknown>;
			state.__MAESTRO_BRIDGE_STATE__ = 'restoring';
			const session = createMockSession({ agentCommands: undefined });
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(window.maestro.agents.discoverSlashCommands).not.toHaveBeenCalled();
			expect(window.maestro.claude.getCommands).not.toHaveBeenCalled();
			await act(async () => {
				state.__MAESTRO_BRIDGE_STATE__ = 'connected';
				window.dispatchEvent(
					new CustomEvent('maestro:bridge-state', { detail: { state: 'connected' } })
				);
			});
			expect(window.maestro.agents.discoverSlashCommands).toHaveBeenCalledOnce();
			expect(window.maestro.claude.getCommands).toHaveBeenCalledOnce();
		});

		it('does not turn expected reconnect discovery failures into logger errors', async () => {
			const session = createMockSession({ agentCommands: undefined });
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const error = new Error(
				'Not submitted: reconnecting to the host. Your current work is retained.'
			);
			vi.mocked(window.maestro.claude.getCommands).mockRejectedValue(error);
			vi.mocked(window.maestro.agents.discoverSlashCommands).mockRejectedValue(error);
			const spy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(spy).not.toHaveBeenCalled();
			spy.mockRestore();
		});

		it('refreshes Codex commands when global environment settings change', async () => {
			const session = createMockSession({ toolType: 'codex' });
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			(window as any).maestro.agents.discoverSlashCommands.mockClear();

			await act(async () => {
				useSettingsStore.setState({ shellEnvVars: { CODEX_HOME: '/other/profile' } });
			});
			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledOnce();
		});

		it('keeps disabled SSH configuration on the local Codex discovery path', async () => {
			const session = createMockSession({
				toolType: 'codex',
				sessionSshRemoteConfig: { enabled: false, remoteId: 'remote-1' },
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
				'codex',
				session.cwd,
				undefined,
				undefined
			);
		});

		it('passes a persisted Codex SSH identity and removes stale local commands', async () => {
			const session = createMockSession({
				toolType: 'codex',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				agentCommands: [{ command: '/local-skill', description: 'Local skill' }],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue(null);
			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
				'codex',
				session.cwd,
				undefined,
				'remote-1'
			);
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
		});

		it('refreshes Codex commands when the active agent changes SSH identity', async () => {
			const session = createMockSession({ toolType: 'codex' });
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			(window as any).maestro.agents.discoverSlashCommands.mockClear();

			await act(async () => {
				useSessionStore.getState().updateSession(session.id, { sshRemoteId: 'remote-2' });
			});
			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledOnce();
			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
				'codex',
				session.cwd,
				undefined,
				'remote-2'
			);
		});

		it('refreshes persisted Codex commands without starting a discovery loop', async () => {
			const session = createMockSession({
				toolType: 'codex',
				customEnvVars: { CODEX_HOME: '/custom/codex' },
				agentCommands: [{ command: '/old-skill', description: 'Stale skill' }],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([
				{ name: 'plugin:code-review', description: 'Review code', prompt: '$plugin:code-review' },
			]);
			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledOnce();
			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
				'codex',
				session.cwd,
				undefined,
				undefined,
				{ CODEX_HOME: '/custom/codex' }
			);
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([
				{
					command: '/plugin:code-review',
					description: 'Review code',
					prompt: '$plugin:code-review',
				},
			]);
		});

		it('clears stale Codex commands when all skills have been disabled', async () => {
			const session = createMockSession({
				toolType: 'codex',
				agentCommands: [{ command: '/disabled', description: 'Disabled' }],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledOnce();
		});

		// The `/` menu lists the commands found on the machine the agent runs on:
		// this one for a local agent, the SSH remote (asked over SSH) for an SSH or
		// hosted one. This machine's command folders never fill a remote agent's menu.
		it.each(AGENT_MODES)('lists the commands found where a %s Claude agent runs', async (mode) => {
			const session = createMockSession({ agentCommands: undefined, ...agentModeFields(mode) });
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const discover = (window as any).maestro.agents.discoverSlashCommands;
			discover.mockResolvedValue([{ name: '/review' }, { name: 'deploy' }]);
			(window as any).maestro.claude.getCommands.mockResolvedValue([]);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			const remoteId = mode === 'local' ? undefined : 'r1';
			expect(discover).toHaveBeenCalledWith('claude-code', session.cwd, undefined, remoteId);
			expect((window as any).maestro.claude.getCommands).toHaveBeenCalledTimes(
				mode === 'local' ? 1 : 0
			);
			expect(useSessionStore.getState().sessions[0].agentCommands?.map((c) => c.command)).toEqual([
				'/review',
				'/deploy',
			]);
		});

		it.each(['ssh', 'hosted'] as const)(
			"replaces a %s Claude agent's stored list with the remote's, once per selection",
			async (mode) => {
				const session = createMockSession({
					...agentModeFields(mode),
					agentCommands: [{ command: '/this-machine-only', description: 'Stale' }],
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
				const discover = (window as any).maestro.agents.discoverSlashCommands;
				discover.mockResolvedValue([{ name: '/remote-only' }]);

				renderHook(() => useWizardHandlers(createMockDeps()));
				await act(async () => {});

				expect(useSessionStore.getState().sessions[0].agentCommands?.map((c) => c.command)).toEqual(
					['/remote-only']
				);
				// Its own write does not start another discovery.
				expect(discover).toHaveBeenCalledTimes(1);
			}
		);

		it("drops a remote Claude agent's stale list when its remote cannot be asked", async () => {
			const session = createMockSession({
				...agentModeFields('ssh'),
				agentCommands: [{ command: '/this-machine-only', description: 'Stale' }],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			(window as any).maestro.agents.discoverSlashCommands.mockRejectedValue(
				new Error('bridge closed')
			);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
		});

		it('finds the commands again here when a Claude agent moves off its remote', async () => {
			const session = createMockSession({ ...agentModeFields('ssh'), agentCommands: undefined });
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const discover = (window as any).maestro.agents.discoverSlashCommands;
			discover.mockResolvedValue([{ name: '/remote-only' }]);
			(window as any).maestro.claude.getCommands.mockResolvedValue([]);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(useSessionStore.getState().sessions[0].agentCommands?.map((c) => c.command)).toEqual([
				'/remote-only',
			]);

			discover.mockResolvedValue([{ name: '/local-only' }]);
			await act(async () => {
				useSessionStore.getState().updateSession(session.id, {
					sshRemoteId: undefined,
					sessionSshRemoteConfig: undefined,
				});
			});
			await act(async () => {});

			expect(discover).toHaveBeenLastCalledWith('claude-code', session.cwd, undefined, undefined);
			expect(useSessionStore.getState().sessions[0].agentCommands?.map((c) => c.command)).toEqual([
				'/local-only',
			]);
		});

		it("finds a local Claude agent's commands again when its account changes", async () => {
			const session = createMockSession({
				agentCommands: undefined,
				customEnvVars: { CLAUDE_CONFIG_DIR: '/cfg/work' },
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const discover = (window as any).maestro.agents.discoverSlashCommands;
			discover.mockResolvedValue([{ name: '/work-only' }]);
			(window as any).maestro.claude.getCommands.mockResolvedValue([]);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(useSessionStore.getState().sessions[0].agentCommands?.map((c) => c.command)).toEqual([
				'/work-only',
			]);
			const callsForWork = discover.mock.calls.length;

			discover.mockResolvedValue([{ name: '/home-only' }]);
			await act(async () => {
				useSessionStore.getState().updateSession(session.id, {
					customEnvVars: { CLAUDE_CONFIG_DIR: '/cfg/home' },
				});
			});
			await act(async () => {});

			expect(discover).toHaveBeenLastCalledWith('claude-code', session.cwd, undefined, undefined, {
				CLAUDE_CONFIG_DIR: '/cfg/home',
			});
			expect(discover.mock.calls.length).toBeGreaterThan(callsForWork);
			expect(useSessionStore.getState().sessions[0].agentCommands?.map((c) => c.command)).toEqual([
				'/home-only',
			]);
		});

		it("never reads this machine's command folders for a remote agent whose remote id is not set", async () => {
			const session = createMockSession({
				agentCommands: undefined,
				sessionSshRemoteConfig: { enabled: true, remoteId: null },
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([]);
			(window as any).maestro.claude.getCommands.mockResolvedValue([
				{ command: '/this-machine-only', description: 'Local' },
			]);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			expect((window as any).maestro.claude.getCommands).not.toHaveBeenCalled();
		});

		it('fetches custom commands and agent commands for claude-code sessions', async () => {
			const session = createMockSession({ agentCommands: undefined });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			(window as any).maestro.claude.getCommands.mockResolvedValue([
				{ command: '/custom-cmd', description: 'Custom command' },
			]);
			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([
				{ name: 'init' },
				{ name: 'review' },
			]);

			const deps = createMockDeps();
			renderHook(() => useWizardHandlers(deps));

			// Wait for async effects
			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect((window as any).maestro.claude.getCommands).toHaveBeenCalledWith('/projects/test');
			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
				'claude-code',
				'/projects/test',
				undefined,
				undefined
			);

			const updatedSession = useSessionStore.getState().sessions[0];
			expect(updatedSession.agentCommands).toEqual(
				expect.arrayContaining([
					{ command: '/custom-cmd', description: 'Custom command' },
					expect.objectContaining({ command: '/init' }),
					expect.objectContaining({ command: '/review' }),
				])
			);
		});

		it('preserves skill description returned from discoverSlashCommands', async () => {
			const session = createMockSession({ agentCommands: undefined });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([
				{ name: 'Research', description: 'Deep literature review' },
			]);

			const deps = createMockDeps();
			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			expect(updatedSession.agentCommands).toEqual(
				expect.arrayContaining([
					{ command: '/Research', description: 'Deep literature review', prompt: undefined },
				])
			);
		});

		it('skips discovery if agentCommands already populated', async () => {
			const session = createMockSession({
				agentCommands: [{ command: '/existing', description: 'Existing' }],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect((window as any).maestro.claude.getCommands).not.toHaveBeenCalled();
		});

		it('skips discovery for non-claude-code sessions', async () => {
			const session = createMockSession({ toolType: 'codex' as any });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect((window as any).maestro.claude.getCommands).not.toHaveBeenCalled();
		});

		it('handles fetch errors gracefully', async () => {
			const session = createMockSession({ agentCommands: undefined });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			(window as any).maestro.claude.getCommands.mockRejectedValue(new Error('Network error'));
			(window as any).maestro.agents.discoverSlashCommands.mockRejectedValue(
				new Error('Discovery failed')
			);

			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			const deps = createMockDeps();
			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			// Should not throw; errors are caught and logged
			expect(consoleSpy).toHaveBeenCalled();
			consoleSpy.mockRestore();
		});

		it('discovers agent slash commands for copilot sessions', async () => {
			const session = createMockSession({
				toolType: 'copilot-cli' as any,
				agentCommands: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([
				{ name: 'help' },
				{ name: 'model' },
			]);

			const deps = createMockDeps();
			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect((window as any).maestro.claude.getCommands).not.toHaveBeenCalled();
			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
				'copilot-cli',
				'/projects/test',
				undefined,
				undefined
			);

			const updatedSession = useSessionStore.getState().sessions[0];
			expect(updatedSession.agentCommands).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ command: '/help' }),
					expect.objectContaining({ command: '/model' }),
				])
			);
		});

		it('discovers skills for antigravity sessions and keeps their expansion', async () => {
			const session = createMockSession({
				toolType: 'antigravity' as any,
				agentCommands: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const prompt = '/release-notes $ARGUMENTS\n\nUse the skill at "/p/SKILL.md".';
			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([
				{ name: 'release-notes', description: 'Draft release notes', prompt },
			]);

			const deps = createMockDeps();
			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect((window as any).maestro.claude.getCommands).not.toHaveBeenCalled();
			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
				'antigravity',
				'/projects/test',
				undefined,
				undefined
			);
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([
				{ command: '/release-notes', description: 'Draft release notes', prompt },
			]);
		});

		// No turn reports agy's skills, so a stored list would never learn about a
		// skill added later: it is asked for again on selection and replaced whole.
		it('replaces a stored antigravity skill list on selection', async () => {
			const session = createMockSession({
				toolType: 'antigravity' as any,
				agentCommands: [{ command: '/removed-skill', description: 'Deleted since' }],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([
				{ name: 'added-skill', description: 'Added since', prompt: '/added-skill $ARGUMENTS' },
			]);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledOnce();
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([
				{ command: '/added-skill', description: 'Added since', prompt: '/added-skill $ARGUMENTS' },
			]);
		});

		it("asks for antigravity skills with the agent's own vars", async () => {
			const session = createMockSession({
				toolType: 'antigravity' as any,
				customEnvVars: { GEMINI_CLI_HOME: '/alt' },
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([]);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
				'antigravity',
				session.cwd,
				undefined,
				undefined,
				{ GEMINI_CLI_HOME: '/alt' }
			);
		});

		// SSH is on but no remote is picked: asking would run agy on this machine.
		it('never asks this machine for the skills of an agent whose remote is not picked', async () => {
			const session = createMockSession({
				toolType: 'antigravity' as any,
				sessionSshRemoteConfig: { enabled: true, remoteId: null },
				agentCommands: [{ command: '/old-skill', description: 'Found elsewhere' }],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			expect((window as any).maestro.agents.discoverSlashCommands).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
		});

		it('drops skills found here once SSH is turned on, before a remote is picked', async () => {
			const session = createMockSession({
				toolType: 'antigravity' as any,
				agentCommands: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			const discover = (window as any).maestro.agents.discoverSlashCommands;
			discover.mockResolvedValue([{ name: 'local-skill', prompt: '/local-skill $ARGUMENTS' }]);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(useSessionStore.getState().sessions[0].agentCommands).toHaveLength(1);

			discover.mockClear();
			await act(async () => {
				useSessionStore.setState((state) => ({
					sessions: state.sessions.map((s) => ({
						...s,
						sessionSshRemoteConfig: { enabled: true, remoteId: null },
					})),
				}));
			});

			expect(discover).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
		});

		it('drops skills found under other global shell vars, even if agy now gives none', async () => {
			useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-a' } });
			const session = createMockSession({
				toolType: 'antigravity' as any,
				agentCommands: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			const discover = (window as any).maestro.agents.discoverSlashCommands;
			discover.mockResolvedValue([{ name: 'a-skill', prompt: '/a-skill $ARGUMENTS' }]);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(useSessionStore.getState().sessions[0].agentCommands).toHaveLength(1);

			discover.mockClear().mockResolvedValue(null);
			await act(async () => {
				useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-b' } });
			});

			expect(discover).toHaveBeenCalledOnce();
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
		});

		it('drops a restored list once the global shell vars change, even if every lookup fails', async () => {
			useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-a' } });
			const restored = [{ command: '/a-skill', description: 'Account A skill' }];
			const session = createMockSession({
				toolType: 'antigravity' as any,
				agentCommands: restored,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			const discover = (window as any).maestro.agents.discoverSlashCommands;
			discover.mockResolvedValue(null);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			// A failed probe keeps the restored list.
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual(restored);

			discover.mockClear();
			await act(async () => {
				useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-b' } });
			});

			expect(discover).toHaveBeenCalledOnce();
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
		});

		// The agent has no vars of its own, so discovery runs with the provider's.
		it('drops a restored list once the provider-level vars change, even if every lookup fails', async () => {
			const agents = (window as any).maestro.agents;
			agents.getCustomEnvVars.mockResolvedValue({ GEMINI_CLI_HOME: '/account-a' });
			const restored = [{ command: '/a-skill', description: 'Account A skill' }];
			const session = createMockSession({
				toolType: 'antigravity' as any,
				agentCommands: restored,
			});
			const other = createMockSession({ id: 'session-2', toolType: 'terminal' as any });
			useSessionStore.setState({ sessions: [session, other], activeSessionId: 'session-1' });
			agents.discoverSlashCommands.mockResolvedValue(null);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(agents.getCustomEnvVars).toHaveBeenCalledWith('antigravity');
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual(restored);

			// The provider's vars change while another agent is selected; then come back.
			agents.getCustomEnvVars.mockResolvedValue({ GEMINI_CLI_HOME: '/account-b' });
			agents.discoverSlashCommands.mockClear();
			await act(async () => useSessionStore.setState({ activeSessionId: 'session-2' }));
			await act(async () => useSessionStore.setState({ activeSessionId: 'session-1' }));

			expect(agents.discoverSlashCommands).toHaveBeenCalledOnce();
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
		});

		it('waits for the provider-level vars before asking, and skips the read when the agent has its own', async () => {
			const agents = (window as any).maestro.agents;
			let finishRead!: (env: Record<string, string> | null) => void;
			agents.getCustomEnvVars.mockReturnValue(new Promise((resolve) => (finishRead = resolve)));
			const session = createMockSession({
				toolType: 'antigravity' as any,
				agentCommands: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			agents.discoverSlashCommands.mockResolvedValue([]);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(agents.discoverSlashCommands).not.toHaveBeenCalled();

			await act(async () => finishRead({ GEMINI_CLI_HOME: '/account-a' }));
			expect(agents.discoverSlashCommands).toHaveBeenCalledOnce();

			agents.getCustomEnvVars.mockClear();
			agents.discoverSlashCommands.mockClear();
			await act(async () =>
				useSessionStore.setState((state) => ({
					sessions: state.sessions.map((s) => ({
						...s,
						customEnvVars: { GEMINI_CLI_HOME: '/own' },
					})),
				}))
			);
			expect(agents.getCustomEnvVars).not.toHaveBeenCalled();
			expect(agents.discoverSlashCommands).toHaveBeenCalledOnce();
		});

		it('keeps its list when a lookup under the same vars fails', async () => {
			useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-a' } });
			const session = createMockSession({
				toolType: 'antigravity' as any,
				agentCommands: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			const discover = (window as any).maestro.agents.discoverSlashCommands;
			discover.mockResolvedValue([{ name: 'a-skill', prompt: '/a-skill $ARGUMENTS' }]);

			const { rerender } = renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			discover.mockClear().mockResolvedValue(null);
			await act(async () => {
				useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-a' } });
				rerender();
			});

			expect(useSessionStore.getState().sessions[0].agentCommands).toHaveLength(1);
		});

		it('clears the list of an agent with no remote picked without waiting for the provider vars', async () => {
			const agents = (window as any).maestro.agents;
			agents.getCustomEnvVars.mockReturnValue(new Promise(() => {}));
			const session = createMockSession({
				toolType: 'antigravity' as any,
				sessionSshRemoteConfig: { enabled: true, remoteId: null },
				agentCommands: [{ command: '/old-skill', description: 'Found elsewhere' }],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			expect(agents.discoverSlashCommands).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
		});

		it('ignores a lookup on this machine that finishes after SSH is turned on', async () => {
			const session = createMockSession({
				toolType: 'antigravity' as any,
				agentCommands: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			let finishLocal!: (skills: unknown) => void;
			const discover = (window as any).maestro.agents.discoverSlashCommands;
			discover.mockReturnValue(new Promise((resolve) => (finishLocal = resolve)));

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(discover).toHaveBeenCalledOnce();

			await act(async () => {
				useSessionStore.setState((state) => ({
					sessions: state.sessions.map((s) => ({
						...s,
						sessionSshRemoteConfig: { enabled: true, remoteId: null },
					})),
				}));
			});
			await act(async () => {
				finishLocal([{ name: 'local-skill', prompt: '/local-skill $ARGUMENTS' }]);
			});

			expect(discover).toHaveBeenCalledOnce();
			expect(useSessionStore.getState().sessions[0].agentCommands ?? []).toEqual([]);
		});

		it('drops skills found on a remote once the agent is back here, even if agy here gives none', async () => {
			const remoteSkill = {
				name: 'deploy',
				description: 'Remote skill',
				prompt: '/deploy $ARGUMENTS\n\nUse the skill at "/srv/SKILL.md".',
			};
			const session = createMockSession({
				toolType: 'antigravity' as any,
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				agentCommands: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			const discover = (window as any).maestro.agents.discoverSlashCommands;
			discover.mockResolvedValue([remoteSkill]);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});
			expect(useSessionStore.getState().sessions[0].agentCommands).toHaveLength(1);

			discover.mockClear().mockResolvedValue(null);
			await act(async () => {
				useSessionStore.setState((state) => ({
					sessions: state.sessions.map((s) => ({
						...s,
						sessionSshRemoteConfig: { enabled: false, remoteId: null },
					})),
				}));
			});

			expect(discover).toHaveBeenCalledWith('antigravity', session.cwd, undefined, undefined);
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
		});

		it('drops antigravity skills found on this machine once the agent runs on a remote', async () => {
			const session = createMockSession({
				toolType: 'antigravity' as any,
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
				agentCommands: [{ command: '/local-skill', description: 'Local skill' }],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue(null);

			renderHook(() => useWizardHandlers(createMockDeps()));
			await act(async () => {});

			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
				'antigravity',
				session.cwd,
				undefined,
				'remote-1'
			);
			expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
		});

		it('discovers agent slash commands for opencode sessions', async () => {
			const session = createMockSession({
				toolType: 'opencode' as any,
				agentCommands: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([
				{ name: 'deploy', prompt: 'Deploy the app' },
			]);

			const deps = createMockDeps();
			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect((window as any).maestro.claude.getCommands).not.toHaveBeenCalled();
			expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
				'opencode',
				'/projects/test',
				undefined,
				undefined
			);
		});
	});

	// ========================================================================
	// Wizard state sync effect
	// ========================================================================
	describe('wizard state sync effect', () => {
		it('syncs inline wizard state to tab wizard state', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const mockTabState = {
				isActive: true,
				isWaiting: false,
				mode: 'new',
				goal: 'Build a feature',
				confidence: 75,
				ready: false,
				conversationHistory: [
					{
						id: 'msg-1',
						role: 'user',
						content: 'Hello',
						timestamp: 1000,
					},
				],
				previousUIState: {
					readOnlyMode: false,
					saveToHistory: true,
					showThinking: 'off' as const,
				},
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [],
				streamingContent: '',
				currentDocumentIndex: 0,
				generationProgress: null,
				projectPath: '/projects/test',
				subfolderPath: undefined,
				agentSessionId: undefined,
				subfolderName: undefined,
			};

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn().mockReturnValue(mockTabState),
				} as any,
			});

			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs.find((t) => t.id === 'tab-1');
			expect(activeTab?.wizardState).toBeDefined();
			expect(activeTab?.wizardState?.isActive).toBe(true);
			expect(activeTab?.wizardState?.confidence).toBe(75);
			expect(activeTab?.wizardState?.goal).toBe('Build a feature');
			expect(activeTab?.wizardState?.conversationHistory).toHaveLength(1);
		});

		it('clears wizard state when wizard is no longer active on tab', async () => {
			const tab = createMockTab({
				wizardState: {
					isActive: true,
					isWaiting: false,
					mode: 'new',
					confidence: 50,
					ready: false,
					conversationHistory: [],
					previousUIState: {
						readOnlyMode: false,
						saveToHistory: true,
						showThinking: 'off' as const,
					},
					error: null,
					isGeneratingDocs: false,
					generatedDocuments: [],
					streamingContent: '',
					currentDocumentIndex: 0,
					showWizardThinking: false,
					thinkingContent: '',
				},
			});
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn().mockReturnValue(undefined),
				} as any,
			});

			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs.find((t) => t.id === 'tab-1');
			expect(activeTab?.wizardState).toBeUndefined();
		});

		// The wizard conversation lives only in wizardState. Clearing it without
		// flattening used to leave the user an empty tab.
		it('keeps the wizard conversation in the tab when it clears wizard state', async () => {
			const tab = createMockTab({
				logs: [],
				agentSessionId: null,
				wizardState: {
					isActive: true,
					mode: 'new',
					confidence: 50,
					agentSessionId: 'provider-abc',
					conversationHistory: [
						{ id: 'm1', role: 'user', content: 'make me a playbook', timestamp: 1000 },
						{ id: 'm2', role: 'assistant', content: 'what for?', timestamp: 2000 },
					],
					previousUIState: {
						readOnlyMode: false,
						saveToHistory: true,
						showThinking: 'off' as const,
					},
				} as any,
			});
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn().mockReturnValue(undefined),
				} as any,
			});

			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			const activeTab = useSessionStore.getState().sessions[0].aiTabs.find((t) => t.id === 'tab-1');
			expect(activeTab?.wizardState).toBeUndefined();
			expect(activeTab?.logs.map((l) => l.text)).toEqual([
				'make me a playbook',
				'what for?',
				expect.stringContaining('conversation above is preserved'),
			]);
			// Without this the tab cannot continue the provider conversation.
			expect(activeTab?.agentSessionId).toBe('provider-abc');
		});

		it('maps "ask" mode to "new" WizardMode', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const mockTabState = {
				isActive: true,
				isWaiting: false,
				mode: 'ask',
				goal: null,
				confidence: 0,
				ready: false,
				conversationHistory: [],
				previousUIState: null,
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [],
				streamingContent: '',
				currentDocumentIndex: 0,
				generationProgress: null,
				projectPath: null,
			};

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn().mockReturnValue(mockTabState),
				} as any,
			});

			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs.find((t) => t.id === 'tab-1');
			expect(activeTab?.wizardState?.mode).toBe('new');
		});
	});

	// ========================================================================
	// sendWizardMessageWithThinking
	// ========================================================================
	describe('sendWizardMessageWithThinking', () => {
		it('calls sendInlineWizardMessage with content and images', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const sendMessage = vi.fn().mockResolvedValue(undefined);
			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					sendMessage,
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.sendWizardMessageWithThinking('Hello wizard', ['img1.png']);
			});

			expect(sendMessage).toHaveBeenCalledWith(
				'Hello wizard',
				['img1.png'],
				expect.objectContaining({
					onThinkingChunk: expect.any(Function),
					onToolExecution: expect.any(Function),
				}),
				'tab-1'
			);
		});

		it('clears thinking content and tool executions before sending', async () => {
			const tab = createMockTab({
				wizardState: {
					isActive: true,
					isWaiting: false,
					mode: 'new',
					confidence: 50,
					ready: false,
					conversationHistory: [],
					previousUIState: {
						readOnlyMode: false,
						saveToHistory: true,
						showThinking: 'off' as const,
					},
					error: null,
					isGeneratingDocs: false,
					generatedDocuments: [],
					streamingContent: '',
					currentDocumentIndex: 0,
					showWizardThinking: true,
					thinkingContent: 'Old thinking...',
					toolExecutions: [{ toolName: 'old-tool', timestamp: 1 }],
				},
			});
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			// Capture store state at the moment sendMessage is called to verify clearing happened before send
			let stateAtSendTime: any = null;
			const sendMessage = vi.fn().mockImplementation(() => {
				const tab = useSessionStore.getState().sessions[0]?.aiTabs[0];
				stateAtSendTime = {
					thinkingContent: tab?.wizardState?.thinkingContent,
					toolExecutions: tab?.wizardState?.toolExecutions,
				};
				return Promise.resolve(undefined);
			});

			// getStateForTab must return a valid wizard state so the sync effect
			// preserves (rather than strips) the tab's wizardState before send
			const mockInlineState = {
				isActive: true,
				isWaiting: false,
				mode: 'new',
				goal: null,
				confidence: 50,
				ready: false,
				conversationHistory: [],
				previousUIState: {
					readOnlyMode: false,
					saveToHistory: true,
					showThinking: 'off',
				},
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [],
				streamingContent: '',
				currentDocumentIndex: 0,
				generationProgress: null,
				projectPath: null,
				subfolderPath: null,
				agentSessionId: null,
				subfolderName: null,
			};
			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					sendMessage,
					getStateForTab: vi.fn(() => mockInlineState),
					isWizardActiveForTab: vi.fn(() => true),
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.sendWizardMessageWithThinking('Test');
			});

			// Verify thinking content and tool executions were cleared before sendMessage was called
			expect(sendMessage).toHaveBeenCalled();
			expect(stateAtSendTime?.thinkingContent).toBe('');
			expect(stateAtSendTime?.toolExecutions).toEqual([]);
		});

		it('routes thinking chunks to tab wizard state when showWizardThinking is on', async () => {
			const wizState = {
				isActive: true,
				isWaiting: false,
				mode: 'new',
				confidence: 50,
				ready: false,
				conversationHistory: [],
				previousUIState: {
					readOnlyMode: false,
					saveToHistory: true,
					showThinking: 'off' as const,
				},
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [],
				streamingContent: '',
				currentDocumentIndex: 0,
				showWizardThinking: true,
				thinkingContent: '',
				toolExecutions: [],
			};
			const tab = createMockTab({ wizardState: wizState });
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			let capturedCallbacks: any;
			const sendMessage = vi.fn().mockImplementation((_content, _images, callbacks) => {
				capturedCallbacks = callbacks;
				return Promise.resolve();
			});

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					sendMessage,
					getStateForTab: vi.fn().mockReturnValue(createMatchingInlineWizardTabState(wizState)),
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.sendWizardMessageWithThinking('Test');
			});

			// Simulate a thinking chunk
			act(() => {
				capturedCallbacks.onThinkingChunk('Thinking about the problem...');
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const updatedTab = updatedSession.aiTabs.find((t) => t.id === 'tab-1');
			expect(updatedTab?.wizardState?.thinkingContent).toContain('Thinking about the problem...');
		});

		it('ignores JSON thinking chunks (confidence/message payloads)', async () => {
			const wizState = {
				isActive: true,
				isWaiting: false,
				mode: 'new',
				confidence: 50,
				ready: false,
				conversationHistory: [],
				previousUIState: {
					readOnlyMode: false,
					saveToHistory: true,
					showThinking: 'off' as const,
				},
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [],
				streamingContent: '',
				currentDocumentIndex: 0,
				showWizardThinking: true,
				thinkingContent: '',
				toolExecutions: [],
			};
			const tab = createMockTab({ wizardState: wizState });
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			let capturedCallbacks: any;
			const sendMessage = vi.fn().mockImplementation((_content, _images, callbacks) => {
				capturedCallbacks = callbacks;
				return Promise.resolve();
			});

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					sendMessage,
					getStateForTab: vi.fn().mockReturnValue(createMatchingInlineWizardTabState(wizState)),
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.sendWizardMessageWithThinking('Test');
			});

			// Simulate a JSON thinking chunk (should be filtered)
			act(() => {
				capturedCallbacks.onThinkingChunk('{"confidence": 80, "message": "Ready"}');
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const updatedTab = updatedSession.aiTabs.find((t) => t.id === 'tab-1');
			// Should not have added the JSON chunk
			expect(updatedTab?.wizardState?.thinkingContent).toBe('');
		});

		it('routes tool execution events to tab wizard state', async () => {
			const wizState = {
				isActive: true,
				isWaiting: false,
				mode: 'new',
				confidence: 50,
				ready: false,
				conversationHistory: [],
				previousUIState: {
					readOnlyMode: false,
					saveToHistory: true,
					showThinking: 'off' as const,
				},
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [],
				streamingContent: '',
				currentDocumentIndex: 0,
				showWizardThinking: true,
				thinkingContent: '',
				toolExecutions: [],
			};
			const tab = createMockTab({ wizardState: wizState });
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			let capturedCallbacks: any;
			const sendMessage = vi.fn().mockImplementation((_content, _images, callbacks) => {
				capturedCallbacks = callbacks;
				return Promise.resolve();
			});

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					sendMessage,
					getStateForTab: vi.fn().mockReturnValue(createMatchingInlineWizardTabState(wizState)),
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.sendWizardMessageWithThinking('Test');
			});

			const toolEvent = { toolName: 'Read', state: 'running', timestamp: Date.now() };
			act(() => {
				capturedCallbacks.onToolExecution(toolEvent);
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const updatedTab = updatedSession.aiTabs.find((t) => t.id === 'tab-1');
			expect(updatedTab?.wizardState?.toolExecutions).toContainEqual(toolEvent);
		});

		it('does not route chunks when showWizardThinking is off', async () => {
			const wizState = {
				isActive: true,
				isWaiting: false,
				mode: 'new',
				confidence: 50,
				ready: false,
				conversationHistory: [],
				previousUIState: {
					readOnlyMode: false,
					saveToHistory: true,
					showThinking: 'off' as const,
				},
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [],
				streamingContent: '',
				currentDocumentIndex: 0,
				showWizardThinking: false,
				thinkingContent: '',
				toolExecutions: [],
			};
			const tab = createMockTab({ wizardState: wizState });
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			let capturedCallbacks: any;
			const sendMessage = vi.fn().mockImplementation((_content, _images, callbacks) => {
				capturedCallbacks = callbacks;
				return Promise.resolve();
			});

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					sendMessage,
					getStateForTab: vi.fn().mockReturnValue(createMatchingInlineWizardTabState(wizState)),
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.sendWizardMessageWithThinking('Test');
			});

			act(() => {
				capturedCallbacks.onThinkingChunk('Some thinking text');
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const updatedTab = updatedSession.aiTabs.find((t) => t.id === 'tab-1');
			// Should remain empty since showWizardThinking is false
			expect(updatedTab?.wizardState?.thinkingContent).toBe('');
		});

		it('does nothing when no active session', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const sendMessage = vi.fn().mockResolvedValue(undefined);
			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					sendMessage,
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.sendWizardMessageWithThinking('Test');
			});

			expect(sendMessage).not.toHaveBeenCalled();
		});
	});

	// ========================================================================
	// handleHistoryCommand
	// ========================================================================
	describe('handleHistoryCommand', () => {
		it('spawns synopsis, parses result, and saves history entry', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand();
			});

			expect(deps.spawnBackgroundSynopsis).toHaveBeenCalledWith(
				'session-1',
				'/projects/test',
				'agent-session-1',
				expect.any(String),
				'claude-code',
				expect.objectContaining({})
			);

			expect(deps.addHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'AUTO',
					summary: 'Short summary',
					sessionId: 'session-1',
				})
			);
		});

		// A send that names its own tab (a hosted agent's `/history`, run by its host) synopsizes that
		// tab, never the active one.
		it('runs for the named tab, and writes its progress there', async () => {
			const active = createMockTab({ id: 'tab-1', agentSessionId: 'agent-session-1' });
			const named = createMockTab({ id: 'tab-2', agentSessionId: 'agent-session-2', logs: [] });
			const session = createMockSession({ aiTabs: [active, named], activeTabId: 'tab-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand({ sessionId: 'session-1', tabId: 'tab-2' });
			});

			expect((deps.spawnBackgroundSynopsis as any).mock.calls[0][2]).toBe('agent-session-2');
			expect(deps.addHistoryEntry).toHaveBeenCalledWith(
				expect.objectContaining({ agentSessionId: 'agent-session-2' })
			);
			const tabs = useSessionStore.getState().sessions[0].aiTabs;
			expect(tabs[1].logs.map((l) => l.text)).toEqual(['Synopsis saved to history: Short summary']);
			expect(tabs[0].logs.some((l) => l.text.includes('ynopsis'))).toBe(false);
		});

		it('writes nothing for a named tab that is gone', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			const before = useSessionStore.getState().sessions[0].aiTabs[0].logs;

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand({ sessionId: 'session-1', tabId: 'gone' });
			});

			expect(deps.spawnBackgroundSynopsis).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toBe(before);
		});

		it('shows error log when no agent session exists', async () => {
			const tab = createMockTab({ agentSessionId: null });
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			expect(activeTab.logs.some((l) => l.text.includes('No active agent session'))).toBe(true);
			expect(deps.spawnBackgroundSynopsis).not.toHaveBeenCalled();
		});

		it('adds time-scoped prompt when lastSynopsisTime exists', async () => {
			const tab = createMockTab({ lastSynopsisTime: Date.now() - 300000 });
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand();
			});

			const calledPrompt = (deps.spawnBackgroundSynopsis as any).mock.calls[0][3];
			expect(calledPrompt).toContain('Only synopsize work done since the last synopsis');
		});

		it('updates log and skips history entry when nothing to report', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			(parseSynopsis as any).mockReturnValueOnce({
				shortSummary: '',
				fullSynopsis: '',
				nothingToReport: true,
			});

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand();
			});

			expect(deps.addHistoryEntry).not.toHaveBeenCalled();
			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			expect(activeTab.logs.some((l) => l.text.includes('Nothing to report'))).toBe(true);
		});

		it('shows toast notification on success', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand();
			});

			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'success',
					title: 'History Entry Added',
				})
			);
		});

		it('handles synopsis failure gracefully', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps({
				spawnBackgroundSynopsis: vi.fn().mockResolvedValue({
					success: false,
					response: null,
				}),
			});
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand();
			});

			expect(deps.addHistoryEntry).not.toHaveBeenCalled();
			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			expect(
				activeTab.logs.some((l) => l.text.includes('Failed to generate history synopsis'))
			).toBe(true);
		});

		it('handles synopsis error exception', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			const deps = createMockDeps({
				spawnBackgroundSynopsis: vi.fn().mockRejectedValue(new Error('Spawn failed')),
			});
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			expect(activeTab.logs.some((l) => l.text.includes('Error generating synopsis'))).toBe(true);
			consoleSpy.mockRestore();
		});

		it('does nothing when no active session', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand();
			});

			expect(deps.spawnBackgroundSynopsis).not.toHaveBeenCalled();
			consoleSpy.mockRestore();
		});

		it('updates lastSynopsisTime on success', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleHistoryCommand();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			expect(activeTab.lastSynopsisTime).toBeDefined();
			expect(activeTab.lastSynopsisTime).toBeGreaterThan(0);
		});
	});

	// ========================================================================
	// handleSkillsCommand
	// ========================================================================
	// M5: a hosted agent's /skills and /history run on its host. A headless host runs them in its
	// runtime (`createRuntimeBuiltinCommands`) over the same shared pieces, so the tab reads the
	// same as a local or SSH agent's, whose commands run here.
	describe('/skills and /history read the same in every mode (M5)', () => {
		const skillsRoot = () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-skills-'));
			const dir = path.join(root, 'project', '.claude', 'skills', 'review');
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, 'SKILL.md'),
				'---\nname: review\ndescription: Reviews\n---\nBody'
			);
			fs.mkdirSync(path.join(root, 'home'));
			return root;
		};

		/** What a headless host's runtime writes to the tab for `command`. */
		async function hostLines(
			command: '/skills' | '/history',
			root: string,
			agentSessionId: string | null
		): Promise<Array<[string, string]>> {
			const entries: Array<{ source: string; text: string }> = [];
			const repository = {
				getAgent: () => ({
					id: 'session-1',
					toolType: 'claude-code',
					cwd: path.join(root, 'project'),
					projectRoot: path.join(root, 'project'),
				}),
				getTab: () => ({ id: 'tab-1', agentSessionId }),
				appendTranscript: async (_agent: string, _tab: string, list: typeof entries) => {
					entries.push(...list);
					return { ok: true, value: undefined };
				},
			};
			let id = 0;
			const builtins = createRuntimeBuiltinCommands({
				paths: {} as never,
				repository: repository as never,
				registry: createProcessRegistry(),
				historyWriter: {} as never,
				statsRecorder: { recordQuery: vi.fn() },
				host: {},
				deps: { runAgentTurn: vi.fn(), now: () => 1 },
				rules: { newId: () => `e${++id}` },
				reserveTabSession: async () => () => undefined,
				transcriptChanged: () => undefined,
				homeDir: () => path.join(root, 'home'),
			});
			await builtins.run('session-1', 'tab-1', { name: command });
			return entries.map((entry) => [entry.source, entry.text]);
		}

		it.each(AGENT_MODES)('%s: /skills writes the same two entries', async (mode) => {
			const root = skillsRoot();
			try {
				let lines: Array<[string, string]>;
				if (mode === 'hosted') {
					lines = await hostLines('/skills', root, null);
				} else {
					const session = createMockSession({
						...agentModeFields(mode),
						projectRoot: path.join(root, 'project'),
					});
					useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
					(window as any).maestro.claude.getSkills.mockResolvedValue(
						await discoverClaudeSkills(path.join(root, 'project'), path.join(root, 'home'))
					);
					const { result } = renderHook(() => useWizardHandlers(createMockDeps()));
					await act(async () => {
						await result.current.handleSkillsCommand();
					});
					lines = useSessionStore
						.getState()
						.sessions[0].aiTabs[0].logs.map((log) => [log.source, log.text]);
				}
				expect(lines).toEqual([
					['user', '/skills'],
					[
						'system',
						formatClaudeSkillsMessage([
							{ name: 'review', description: 'Reviews', tokenCount: 12, source: 'project' },
						]),
					],
				]);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});

		it.each(AGENT_MODES)('%s: /history with no session says so, and nothing else', async (mode) => {
			let lines: Array<[string, string]>;
			if (mode === 'hosted') {
				lines = await hostLines('/history', os.tmpdir(), null);
			} else {
				const session = createMockSession({
					...agentModeFields(mode),
					aiTabs: [createMockAITab({ id: 'tab-1', agentSessionId: null, logs: [] })],
					activeTabId: 'tab-1',
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
				const { result } = renderHook(() => useWizardHandlers(createMockDeps()));
				await act(async () => {
					await result.current.handleHistoryCommand();
				});
				lines = useSessionStore
					.getState()
					.sessions[0].aiTabs[0].logs.map((log) => [log.source, log.text]);
			}
			expect(lines).toEqual([['system', HISTORY_COMMAND_TEXT.noSession]]);
		});
	});

	describe('handleSkillsCommand', () => {
		it('fetches and displays skills in a table format', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			(window as any).maestro.claude.getSkills.mockResolvedValue([
				{
					name: 'code-review',
					source: 'project',
					tokenCount: 2500,
					description: 'Automated code review',
				},
				{
					name: 'test-gen',
					source: 'user',
					tokenCount: 800,
					description: 'Generate test files',
				},
			]);

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleSkillsCommand();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			const skillsLog = activeTab.logs.find((l) => l.text.includes('## Skills'));
			expect(skillsLog).toBeDefined();
			expect(skillsLog!.text).toContain('2 skills available');
			expect(skillsLog!.text).toContain('code-review');
			expect(skillsLog!.text).toContain('test-gen');
			expect(skillsLog!.text).toContain('Project Skills');
			expect(skillsLog!.text).toContain('User Skills');
		});

		it('lists the skills in the named tab, not the active one', async () => {
			const session = createMockSession({
				aiTabs: [
					createMockTab({ id: 'tab-1', logs: [] }),
					createMockTab({ id: 'tab-2', logs: [] }),
				],
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			(window as any).maestro.claude.getSkills.mockResolvedValue([]);

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleSkillsCommand({ sessionId: 'session-1', tabId: 'tab-2' });
			});

			const tabs = useSessionStore.getState().sessions[0].aiTabs;
			expect(tabs[0].logs).toEqual([]);
			expect(tabs[1].logs.map((l) => l.source)).toEqual(['user', 'system']);
			expect(tabs[1].logs[0].text).toBe('/skills');
		});

		it('displays "no skills found" message when empty', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			(window as any).maestro.claude.getSkills.mockResolvedValue([]);

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleSkillsCommand();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			const skillsLog = activeTab.logs.find((l) => l.text.includes('No Claude Code skills'));
			expect(skillsLog).toBeDefined();
		});

		it('skips for non-claude-code sessions', async () => {
			const session = createMockSession({ toolType: 'codex' as any });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleSkillsCommand();
			});

			expect((window as any).maestro.claude.getSkills).not.toHaveBeenCalled();
			consoleSpy.mockRestore();
		});

		it('adds a user log entry for the /skills command', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleSkillsCommand();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			const userLog = activeTab.logs.find((l) => l.source === 'user' && l.text === '/skills');
			expect(userLog).toBeDefined();
		});

		it('handles skill fetch errors gracefully', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			(window as any).maestro.claude.getSkills.mockRejectedValue(new Error('Skill fetch failed'));

			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleSkillsCommand();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			const errorLog = activeTab.logs.find((l) => l.text.includes('Error listing skills'));
			expect(errorLog).toBeDefined();
			consoleSpy.mockRestore();
		});

		it('formats token counts with k suffix for large values', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			(window as any).maestro.claude.getSkills.mockResolvedValue([
				{
					name: 'big-skill',
					source: 'project',
					tokenCount: 5000,
					description: 'Large skill',
				},
				{
					name: 'small-skill',
					source: 'project',
					tokenCount: 500,
					description: 'Small skill',
				},
			]);

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleSkillsCommand();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			const skillsLog = activeTab.logs.find((l) => l.text.includes('## Skills'));
			expect(skillsLog!.text).toContain('~5.0k');
			expect(skillsLog!.text).toContain('~500');
		});
	});

	// ========================================================================
	// handleWizardCommand
	// ========================================================================
	describe('Grok wizard configuration handoff', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			window.maestro.settings = {
				onExternalChange: vi.fn(() => vi.fn()),
			} as unknown as typeof window.maestro.settings;
		});
		afterEach(() => vi.useRealTimers());

		it.each([
			['current', 'tab', false, 'grok-4.5', 'low'],
			['current', 'tab-model', true, 'grok-4.5', 'high'],
			['current', 'tab-effort', false, 'grok-composer-2.5', 'low'],
			['current', 'agent', true, 'grok-composer-2.5', 'high'],
			['current', 'provider', false, undefined, undefined],
			['new', 'agent', false, 'grok-composer-2.5', 'high'],
			['new', 'provider', true, undefined, undefined],
		] as const)(
			'forwards %s tab / %s configuration (SSH: %s)',
			async (target, source, remote, model, effort) => {
				const selected = createMockTab({
					id: 'selected-tab',
					customModel:
						source === 'tab' || source === 'tab-model' || target === 'new' ? 'grok-4.5' : undefined,
					customEffort:
						source === 'tab' || source === 'tab-effort' || target === 'new' ? 'low' : undefined,
				});
				const neighbor = createMockTab({ id: 'neighbor-tab', customEffort: 'minimal' });
				const session = createMockSession({
					toolType: 'grok',
					aiTabs: [neighbor, selected],
					activeTabId: selected.id,
					projectRoot: remote ? '/remote/project' : '/local/project',
					autoRunFolderPath: '/playbooks',
					customPath: '/tools/grok',
					customArgs: '--verbose',
					customEnvVars: { GROK_HOME: remote ? '/accounts/b' : '/accounts/a' },
					customModel: source === 'provider' ? undefined : 'grok-composer-2.5',
					customEffort: source === 'provider' ? undefined : 'high',
					sessionSshRemoteConfig: remote ? { enabled: true, remoteId: 'remote-b' } : undefined,
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
				const deps = createMockDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				await act(async () => {
					if (target === 'new') result.current.handleLaunchWizardTab();
					else result.current.handleWizardCommand('');
					await vi.advanceTimersByTimeAsync(0);
				});

				const updated = useSessionStore.getState().sessions[0];
				const wizardTab = updated.aiTabs.find((tab) => tab.id === updated.activeTabId)!;
				expect(deps.inlineWizardContext.startWizard).toHaveBeenCalledExactlyOnceWith(
					undefined,
					expect.objectContaining({ readOnlyMode: false }),
					session.projectRoot,
					'grok',
					session.name,
					wizardTab.id,
					session.id,
					session.autoRunFolderPath,
					session.sessionSshRemoteConfig,
					'default',
					expect.objectContaining({
						customPath: session.customPath,
						customArgs: session.customArgs,
						customEnvVars: session.customEnvVars,
						customModel: model,
						customEffort: effort,
					})
				);
				expect(updated.aiTabs.find((tab) => tab.id === neighbor.id)).toEqual(neighbor);
				if (target === 'new') {
					expect(wizardTab.id).not.toBe(selected.id);
					expect(wizardTab.agentSessionId).toBeNull();
					expect(updated.aiTabs.find((tab) => tab.id === selected.id)).toEqual(selected);
				} else {
					expect(wizardTab.id).toBe(selected.id);
				}
			}
		);
	});

	describe('handleWizardCommand', () => {
		it('starts inline wizard with args on current tab', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleWizardCommand('build a REST API');
			});

			expect(deps.inlineWizardContext.startWizard).toHaveBeenCalledWith(
				'build a REST API',
				expect.objectContaining({ readOnlyMode: false }),
				'/projects/test',
				'claude-code',
				'Test Agent',
				'tab-1',
				'session-1',
				undefined, // autoRunFolderPath
				undefined, // sessionSshRemoteConfig
				expect.any(String), // conductorProfile
				expect.objectContaining({}) // custom config
			);
		});

		it('renames tab to "Wizard"', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleWizardCommand('');
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs.find((t) => t.id === 'tab-1');
			expect(activeTab?.name).toBe('Wizard');
		});

		it('starts the same wizard for local, SSH, and hosted agents, over the SSH remote they keep', () => {
			const ssh = { enabled: true, remoteId: 'build-box' };
			const modes = [
				['local', {}, undefined],
				['SSH', { sessionSshRemoteConfig: ssh }, ssh],
				[
					'hosted',
					{ sessionSshRemoteConfig: ssh, liftedTo: { peer: 'box', agentId: 'h1', at: 1 } },
					ssh,
				],
			] as const;
			for (const [mode, fields, sshArg] of modes) {
				const session = createMockSession(fields);
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				vi.mocked(renameHostedTab).mockReset();
				const deps = createMockDeps();
				const { result, unmount } = renderHook(() => useWizardHandlers(deps));
				act(() => {
					result.current.handleWizardCommand('plan it');
				});
				unmount();

				expect(deps.inlineWizardContext.startWizard, mode).toHaveBeenCalledWith(
					'plan it',
					expect.objectContaining({ readOnlyMode: false }),
					'/projects/test',
					'claude-code',
					'Test Agent',
					'tab-1',
					'session-1',
					undefined,
					sshArg,
					expect.any(String),
					expect.objectContaining({})
				);
				// The placeholder name goes to a hosted tab's host too (a no-op otherwise).
				expect(renameHostedTab, mode).toHaveBeenCalledWith(
					expect.objectContaining({ id: 'session-1' }),
					'tab-1',
					'Wizard'
				);
				expect(useSessionStore.getState().sessions[0].aiTabs[0].name, mode).toBe('Wizard');
			}
		});

		it('adds a wizard log entry', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleWizardCommand('test args');
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs.find((t) => t.id === 'tab-1');
			const wizardLog = activeTab?.logs.find((l) =>
				l.text.includes('Starting wizard with: "test args"')
			);
			expect(wizardLog).toBeDefined();
		});

		it('shows generic log when no args provided', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleWizardCommand('');
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs.find((t) => t.id === 'tab-1');
			const wizardLog = activeTab?.logs.find((l) =>
				l.text.includes('Starting wizard for Auto Run documents...')
			);
			expect(wizardLog).toBeDefined();
		});

		it('does nothing when no active session', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleWizardCommand('test');
			});

			expect(deps.inlineWizardContext.startWizard).not.toHaveBeenCalled();
			consoleSpy.mockRestore();
		});
	});

	// ========================================================================
	// handleLaunchWizardTab
	// ========================================================================
	describe('handleLaunchWizardTab', () => {
		it('creates a new tab and starts wizard on it', async () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleLaunchWizardTab();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			// Should have created a new tab (original + new)
			expect(updatedSession.aiTabs.length).toBeGreaterThanOrEqual(2);

			// Wait for setTimeout wizard launch
			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect(deps.inlineWizardContext.startWizard).toHaveBeenCalled();
		});

		it('sets active tab to the new wizard tab', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleLaunchWizardTab();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			// Active tab should no longer be the original tab-1
			expect(updatedSession.activeTabId).not.toBe('tab-1');
		});

		it.each(AGENT_MODES)(
			'opens the wizard in a tab the %s agent holds, as /wizard does, over the SSH remote it keeps',
			async (mode) => {
				// An earlier test's deferred wizard start (mocked ids reuse a tab id) must not land here.
				await act(async () => {
					await new Promise((r) => setTimeout(r, 0));
				});
				useSettingsStore.setState({ federationHostedAgents: true } as any);
				// The host opens the tab and the record shows it, as `startHostedConversation()` does.
				vi.mocked(startHostedConversation).mockReset();
				vi.mocked(startHostedConversation).mockImplementation(async (record, start) => {
					updateSessionWith(record.id, (current) => ({
						...current,
						aiTabs: [
							...current.aiTabs,
							createMockTab({ id: 'host-tab', ...start.fields, name: start.name }),
						],
						activeTabId: 'host-tab',
					}));
					return 'host-tab';
				});
				const session = createMockSession(agentModeFields(mode));
				useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
				const deps = createMockDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				await act(async () => {
					result.current.handleLaunchWizardTab();
					await new Promise((r) => setTimeout(r, 0));
				});

				const updated = useSessionStore.getState().sessions[0];
				const wizardTab = updated.aiTabs.find((tab) => tab.id === updated.activeTabId)!;
				// The same tab, wizard, and note in every mode; only where the tab is opened differs.
				expect(updated.aiTabs).toHaveLength(2);
				expect(wizardTab.id).not.toBe('tab-1');
				expect(wizardTab.name).toBe('Wizard');
				expect(wizardTab.logs.map((log) => log.text)).toEqual([
					'Starting wizard for Auto Run documents...',
				]);
				expect(deps.inlineWizardContext.startWizard).toHaveBeenCalledExactlyOnceWith(
					undefined,
					expect.objectContaining({ readOnlyMode: false }),
					'/projects/test',
					'claude-code',
					'Test Agent',
					wizardTab.id,
					'session-1',
					undefined,
					session.sessionSshRemoteConfig,
					expect.any(String),
					expect.objectContaining({})
				);
				// A hosted agent's wizard tab is a host tab, so its end can hand the tab to the host.
				if (mode === 'hosted') {
					expect(startHostedConversation).toHaveBeenCalledExactlyOnceWith(
						expect.objectContaining({ id: 'session-1' }),
						expect.objectContaining({ name: 'Wizard', afterTabId: 'tab-1' })
					);
					expect(wizardTab.id).toBe('host-tab');
				} else {
					expect(startHostedConversation).not.toHaveBeenCalled();
				}
				useSettingsStore.setState({ federationHostedAgents: false } as any);
			}
		);

		it('starts no wizard when the host refuses the tab', async () => {
			useSettingsStore.setState({ federationHostedAgents: true } as any);
			vi.mocked(startHostedConversation).mockReset();
			vi.mocked(startHostedConversation).mockResolvedValue(null);
			const session = createMockSession(agentModeFields('hosted'));
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				result.current.handleLaunchWizardTab();
				await new Promise((r) => setTimeout(r, 0));
			});

			expect(useSessionStore.getState().sessions[0].aiTabs).toHaveLength(1);
			expect(deps.inlineWizardContext.startWizard).not.toHaveBeenCalled();
			useSettingsStore.setState({ federationHostedAgents: false } as any);
		});

		it('does nothing when no active session', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleLaunchWizardTab();
			});

			expect(deps.inlineWizardContext.startWizard).not.toHaveBeenCalled();
			consoleSpy.mockRestore();
		});
	});

	// ========================================================================
	// isWizardActiveForCurrentTab
	// ========================================================================
	describe('isWizardActiveForCurrentTab', () => {
		it('returns true when wizard is active on current tab', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					isWizardActiveForTab: vi.fn((id: string) => id === 'tab-1'),
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			expect(result.current.isWizardActiveForCurrentTab).toBe(true);
		});

		it('returns false when wizard is active on a different tab', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					isWizardActiveForTab: vi.fn((id: string) => id === 'other-tab'),
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			expect(result.current.isWizardActiveForCurrentTab).toBe(false);
		});

		it('returns false when wizard is not active', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			expect(result.current.isWizardActiveForCurrentTab).toBe(false);
		});

		it('returns false when no active session', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					isWizardActiveForTab: vi.fn(() => true),
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			expect(result.current.isWizardActiveForCurrentTab).toBe(false);
		});
	});

	// ========================================================================
	// Restart reconciliation sweep
	// ========================================================================
	describe('restart reconciliation', () => {
		const staleWizardTab = (id: string) =>
			createMockTab({
				id,
				logs: [],
				agentSessionId: null,
				wizardState: {
					isActive: true,
					mode: 'new',
					confidence: 40,
					agentSessionId: `provider-${id}`,
					conversationHistory: [
						{ id: `${id}-m1`, role: 'user', content: `hello from ${id}`, timestamp: 1000 },
					],
					previousUIState: {
						readOnlyMode: false,
						saveToHistory: true,
						showThinking: 'off' as const,
					},
				} as any,
			});

		// tab.wizardState persists to disk but the in-memory wizard does not, so every
		// wizard tab present at load is stale. Sweeping only the ACTIVE tab left the
		// others showing a dead wizard until clicked, then blanked them.
		it('flattens every stale wizard tab once sessions load, not just the active one', async () => {
			const sessionA = createMockSession({
				id: 'session-1',
				aiTabs: [staleWizardTab('tab-1'), staleWizardTab('tab-2')],
				activeTabId: 'tab-1',
			});
			const sessionB = createMockSession({
				id: 'session-2',
				aiTabs: [staleWizardTab('tab-3')],
				activeTabId: 'tab-3',
			});
			useSessionStore.setState({
				sessions: [sessionA, sessionB],
				activeSessionId: 'session-1',
				sessionsLoaded: true,
			} as any);

			renderHook(() => useWizardHandlers(createMockDeps()));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			const allTabs = useSessionStore.getState().sessions.flatMap((s) => s.aiTabs);
			expect(allTabs).toHaveLength(3);
			for (const tab of allTabs) {
				expect(tab.wizardState).toBeUndefined();
				expect(tab.logs[0]?.text).toBe(`hello from ${tab.id}`);
				expect(tab.agentSessionId).toBe(`provider-${tab.id}`);
			}
		});

		it('leaves sessions alone while they are still loading', async () => {
			const session = createMockSession({ aiTabs: [staleWizardTab('tab-1')] });
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'session-1',
				sessionsLoaded: false,
			} as any);

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					// Keep the sync effect from clearing it, so we only observe the sweep.
					getStateForTab: vi.fn((tabId: string) =>
						tabId === 'tab-1'
							? createMatchingInlineWizardTabState(session.aiTabs[0].wizardState)
							: undefined
					),
				} as any,
			});

			renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect(useSessionStore.getState().sessions[0].aiTabs[0].wizardState).toBeDefined();
		});
	});

	// ========================================================================
	// handleExitWizard
	// ========================================================================
	describe('handleExitWizard', () => {
		const buildWizardSession = () => {
			const tab = createMockTab({
				id: 'tab-1',
				logs: [
					{
						id: 'pre-wizard',
						timestamp: 1,
						source: 'user' as const,
						text: 'a conversation from before /wizard',
					},
				],
				agentSessionId: null,
				wizardState: {
					isActive: true,
					mode: 'new',
					confidence: 30,
					agentSessionId: 'provider-abc',
					conversationHistory: [
						{ id: 'm1', role: 'user', content: 'build a playbook', timestamp: 1000 },
						{ id: 'm2', role: 'assistant', content: 'about what?', timestamp: 2000 },
					],
					previousUIState: {
						readOnlyMode: false,
						saveToHistory: true,
						showThinking: 'off' as const,
					},
				} as any,
			});
			return createMockSession({ aiTabs: [tab], activeTabId: 'tab-1' });
		};

		// The Exit Wizard button used to call endWizard straight through, which drops
		// wizardState and with it the whole wizard conversation.
		it('preserves the wizard conversation and provider session on exit', () => {
			const session = buildWizardSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const endWizard = vi.fn().mockResolvedValue(null);
			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn((tabId: string) =>
						tabId === 'tab-1'
							? createMatchingInlineWizardTabState(session.aiTabs[0].wizardState)
							: undefined
					),
					endWizard,
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleExitWizard('tab-1');
			});

			const tab = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(tab.wizardState).toBeUndefined();
			expect(tab.logs.map((l) => l.text)).toEqual([
				'a conversation from before /wizard',
				'build a playbook',
				'about what?',
				expect.stringContaining('conversation above is preserved'),
			]);
			expect(tab.agentSessionId).toBe('provider-abc');
			// Naming the tab matters: the hook's fallback is the last-touched wizard.
			expect(endWizard).toHaveBeenCalledWith('tab-1');
		});

		it('hands the flattened tab to its host for local, SSH, and hosted agents alike', () => {
			const ssh = { enabled: true, remoteId: 'build-box' };
			const modes = [
				['local', {}],
				['SSH', { sessionSshRemoteConfig: ssh }],
				[
					'hosted',
					{ sessionSshRemoteConfig: ssh, liftedTo: { peer: 'box', agentId: 'h1', at: 1 } },
				],
			] as const;
			for (const [mode, fields] of modes) {
				const session = { ...buildWizardSession(), ...fields };
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				let tabWhenSettled: unknown;
				vi.mocked(settleHostedWizardTab).mockReset();
				vi.mocked(settleHostedWizardTab).mockImplementation(() => {
					tabWhenSettled = useSessionStore.getState().sessions[0].aiTabs[0];
				});
				const deps = createMockDeps({
					inlineWizardContext: {
						...createMockDeps().inlineWizardContext,
						getStateForTab: vi.fn(() =>
							createMatchingInlineWizardTabState(session.aiTabs[0].wizardState)
						),
					} as any,
				});
				const { result, unmount } = renderHook(() => useWizardHandlers(deps));
				act(() => {
					result.current.handleExitWizard('tab-1');
				});
				unmount();

				// One call for every mode; it does nothing for an agent that is not hosted.
				expect(settleHostedWizardTab, mode).toHaveBeenCalledWith('session-1', 'tab-1');
				expect(tabWhenSettled, mode).toMatchObject({
					agentSessionId: 'provider-abc',
					wizardState: undefined,
				});
			}
		});

		it('adds no closing note when the wizard was never talked to', () => {
			const session = buildWizardSession();
			session.aiTabs[0].wizardState!.conversationHistory = [];
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn((tabId: string) =>
						tabId === 'tab-1'
							? createMatchingInlineWizardTabState(session.aiTabs[0].wizardState)
							: undefined
					),
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleExitWizard('tab-1');
			});

			const tab = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(tab.wizardState).toBeUndefined();
			expect(tab.logs).toHaveLength(1);
		});

		it('falls back to the active tab when given no tab id', () => {
			const session = buildWizardSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const endWizard = vi.fn().mockResolvedValue(null);
			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn((tabId: string) =>
						tabId === 'tab-1'
							? createMatchingInlineWizardTabState(session.aiTabs[0].wizardState)
							: undefined
					),
					endWizard,
				} as any,
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleExitWizard();
			});

			expect(endWizard).toHaveBeenCalledWith('tab-1');
			expect(useSessionStore.getState().sessions[0].aiTabs[0].wizardState).toBeUndefined();
		});
	});

	// ========================================================================
	// handleWizardComplete
	// ========================================================================
	describe('handleWizardComplete', () => {
		it('converts wizard tab to normal session with conversation logs', () => {
			const wizState = {
				isActive: true,
				isWaiting: false,
				mode: 'new',
				confidence: 90,
				ready: true,
				conversationHistory: [
					{
						id: 'msg-1',
						role: 'user' as const,
						content: 'Build a REST API',
						timestamp: 1000,
					},
					{
						id: 'msg-2',
						role: 'assistant' as const,
						content: 'I will create...',
						timestamp: 2000,
					},
				],
				previousUIState: {
					readOnlyMode: false,
					saveToHistory: true,
					showThinking: 'off' as const,
				},
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [
					{
						filename: 'phase-1.md',
						content: '# Phase 1\n- Task A\n- Task B',
						taskCount: 2,
					},
				],
				streamingContent: '',
				currentDocumentIndex: 0,
				showWizardThinking: false,
				thinkingContent: '',
				subfolderName: 'api-project',
			};
			const tab = createMockTab({ wizardState: wizState });
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn().mockReturnValue(createMatchingInlineWizardTabState(wizState)),
				} as any,
			});
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleWizardComplete();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];

			// Wizard state should be cleared
			expect(activeTab.wizardState).toBeUndefined();

			// Tab should be renamed to subfolder name
			expect(activeTab.name).toBe('api-project');

			// Should have wizard conversation logs + summary
			expect(activeTab.logs.length).toBeGreaterThanOrEqual(3); // 2 messages + summary
			const summaryLog = activeTab.logs.find((l) => l.text.includes('Wizard Complete'));
			expect(summaryLog).toBeDefined();
			expect(summaryLog!.text).toContain('1 document');
			expect(summaryLog!.text).toContain('2 tasks');

			// endInlineWizard must name the tab it completed. Falling back to the hook's
			// last-touched wizard ends someone else's, leaving this one registered on a
			// tab that no longer shows a wizard - a permanent wand in the Left Bar.
			expect(deps.inlineWizardContext.endWizard).toHaveBeenCalledWith(tab.id);
			// The finished name and session go to a hosted tab's host (a no-op otherwise).
			expect(settleHostedWizardTab).toHaveBeenCalledWith('session-1', tab.id);

			// Should refresh auto run and clear input
			expect(deps.handleAutoRunRefreshRef.current).toHaveBeenCalled();
			expect(deps.setInputValueRef.current).toHaveBeenCalledWith('');
		});

		it('preserves agentSessionId from wizard state', () => {
			const wizState = {
				isActive: true,
				isWaiting: false,
				mode: 'new',
				confidence: 90,
				ready: true,
				conversationHistory: [],
				previousUIState: {
					readOnlyMode: false,
					saveToHistory: true,
					showThinking: 'off' as const,
				},
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [],
				streamingContent: '',
				currentDocumentIndex: 0,
				showWizardThinking: false,
				thinkingContent: '',
				agentSessionId: 'wizard-agent-session-123',
			};
			const tab = createMockTab({ wizardState: wizState });
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn().mockReturnValue(createMatchingInlineWizardTabState(wizState)),
				} as any,
			});
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleWizardComplete();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			expect(activeTab.agentSessionId).toBe('wizard-agent-session-123');
		});

		it('does nothing when no wizard state on active tab', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleWizardComplete();
			});

			expect(deps.inlineWizardContext.endWizard).not.toHaveBeenCalled();
		});
	});

	// ========================================================================
	// handleWizardLetsGo
	// ========================================================================
	describe('handleWizardLetsGo', () => {
		it('calls generateInlineWizardDocuments with active tab id', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleWizardLetsGo();
			});

			expect(deps.inlineWizardContext.generateDocuments).toHaveBeenCalledWith(undefined, 'tab-1');
		});

		it('does nothing when no active session', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleWizardLetsGo();
			});

			expect(deps.inlineWizardContext.generateDocuments).not.toHaveBeenCalled();
		});
	});

	// ========================================================================
	// handleToggleWizardShowThinking
	// ========================================================================
	describe('handleToggleWizardShowThinking', () => {
		it('toggles showWizardThinking from false to true and clears thinking content', () => {
			const wizState = {
				isActive: true,
				isWaiting: false,
				mode: 'new',
				confidence: 50,
				ready: false,
				conversationHistory: [],
				previousUIState: {
					readOnlyMode: false,
					saveToHistory: true,
					showThinking: 'off' as const,
				},
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [],
				streamingContent: '',
				currentDocumentIndex: 0,
				showWizardThinking: false,
				thinkingContent: 'old content',
			};
			const tab = createMockTab({ wizardState: wizState });
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn().mockReturnValue(createMatchingInlineWizardTabState(wizState)),
				} as any,
			});
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleToggleWizardShowThinking();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			expect(activeTab.wizardState?.showWizardThinking).toBe(true);
			// When toggling ON, thinking content should be cleared (fresh start)
			expect(activeTab.wizardState?.thinkingContent).toBe('');
		});

		it('toggles showWizardThinking from true to false and preserves content', () => {
			const wizState = {
				isActive: true,
				isWaiting: false,
				mode: 'new',
				confidence: 50,
				ready: false,
				conversationHistory: [],
				previousUIState: {
					readOnlyMode: false,
					saveToHistory: true,
					showThinking: 'off' as const,
				},
				error: null,
				isGeneratingDocs: false,
				generatedDocuments: [],
				streamingContent: '',
				currentDocumentIndex: 0,
				showWizardThinking: true,
				thinkingContent: 'existing thinking',
			};
			const tab = createMockTab({ wizardState: wizState });
			const session = createMockSession({ aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps({
				inlineWizardContext: {
					...createMockDeps().inlineWizardContext,
					getStateForTab: vi.fn().mockReturnValue(createMatchingInlineWizardTabState(wizState)),
				} as any,
			});
			const { result } = renderHook(() => useWizardHandlers(deps));

			act(() => {
				result.current.handleToggleWizardShowThinking();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			expect(activeTab.wizardState?.showWizardThinking).toBe(false);
			// When toggling OFF, content is preserved
			expect(activeTab.wizardState?.thinkingContent).toBe('existing thinking');
		});

		it('does nothing when no wizard state on active tab', () => {
			const session = createMockSession();
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const deps = createMockDeps();
			const { result } = renderHook(() => useWizardHandlers(deps));

			// Should not throw
			act(() => {
				result.current.handleToggleWizardShowThinking();
			});

			const updatedSession = useSessionStore.getState().sessions[0];
			const activeTab = updatedSession.aiTabs[0];
			expect(activeTab.wizardState).toBeUndefined();
		});
	});

	// ========================================================================
	// handleWizardLaunchSession
	// ========================================================================
	describe('handleWizardLaunchSession', () => {
		it('creates a new session from onboarding wizard data', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'My Project',
						directoryPath: '/projects/my-app',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [{ filename: 'phase-1.md', content: '# Phase 1', taskCount: 3 }],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(false);
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions).toHaveLength(1);

			const newSession = sessions[0];
			expect(newSession.name).toBe('My Project');
			expect(newSession.toolType).toBe('claude-code');
			expect(newSession.cwd).toBe('/projects/my-app');
			expect(newSession.autoRunFolderPath).toBe('/projects/my-app/.maestro/playbooks');
			expect(newSession.autoRunSelectedFile).toBe('phase-1');

			// Should have been set as active
			expect(useSessionStore.getState().activeSessionId).toBe(newSession.id);

			// Wizard should be completed
			expect(deps.wizardContext.completeWizard).toHaveBeenCalledWith(newSession.id);
			expect(deps.wizardContext.clearResumeState).toHaveBeenCalled();

			// Stats should be recorded
			expect((window as any).maestro.stats.recordSessionCreated).toHaveBeenCalledWith(
				expect.objectContaining({
					agentType: 'claude-code',
					projectPath: '/projects/my-app',
				})
			);
		});

		it('drops a stale native selection when the provider does not support it', async () => {
			for (const [selectedAgent, expected] of [
				['copilot-cli', 'native'],
				['codex', undefined],
			] as const) {
				useSessionStore.setState({ sessions: [], activeSessionId: null });
				const deps = createMockDeps({
					wizardContext: {
						state: {
							currentStep: 'review',
							isOpen: true,
							selectedAgent,
							availableAgents: [],
							agentName: 'Native Project',
							directoryPath: '/projects/native-app',
							isGitRepo: false,
							detectedAgentPath: null,
							directoryError: null,
							hasExistingAutoRunDocs: false,
							existingDocsCount: 0,
							existingDocsChoice: null,
							conversationHistory: [],
							confidenceLevel: 90,
							isReadyToProceed: true,
							isConversationLoading: false,
							conversationError: null,
							generatedDocuments: [],
							currentDocumentIndex: 0,
							isGeneratingDocuments: false,
							generationError: null,
							editedPhase1Content: null,
							wantsTour: false,
							isComplete: false,
							createdSessionId: null,
							harnessControlMode: 'native',
							// Launch-focused fixture; unrelated wizard fields are intentionally omitted.
						} as unknown as WizardState,
						completeWizard: vi.fn().mockResolvedValue(undefined),
						clearResumeState: vi.fn().mockResolvedValue(undefined),
					},
				});
				const { result } = renderHook(() => useWizardHandlers(deps));
				await act(async () => {
					await result.current.handleWizardLaunchSession(false);
				});
				expect(useSessionStore.getState().sessions[0].harnessControlMode).toBe(expected);
			}
		});

		it('inherits the wizard Claude Token Source pick (TUI) on the new session', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'TUI Project',
						directoryPath: '/projects/tui-app',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
						// User picked "TUI" in the wizard config panel.
						enableMaestroP: true,
						maestroPMode: 'interactive',
						maestroPPath: '  /custom/maestro-p  ',
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(false);
			});

			const newSession = useSessionStore.getState().sessions[0];
			expect(newSession.enableMaestroP).toBe(true);
			expect(newSession.maestroPMode).toBe('interactive');
			// Path is trimmed before it lands on the session.
			expect(newSession.maestroPPath).toBe('/custom/maestro-p');
		});

		it('honors an explicit API pick and clears mode/path on the new session', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'API Project',
						directoryPath: '/projects/api-app',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
						// User picked "API": enableMaestroP false collapses mode/path away.
						enableMaestroP: false,
						maestroPMode: 'dynamic',
						maestroPPath: '/custom/maestro-p',
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(false);
			});

			const newSession = useSessionStore.getState().sessions[0];
			expect(newSession.enableMaestroP).toBe(false);
			expect(newSession.maestroPMode).toBeUndefined();
			expect(newSession.maestroPPath).toBeUndefined();
		});

		it('auto-starts batch run with first document that has tasks', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'Test',
						directoryPath: '/projects/test',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [{ filename: 'phase-1.md', content: '# Phase 1', taskCount: 2 }],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(false);
			});

			// Wait for the setTimeout batch run
			await act(async () => {
				await new Promise((r) => setTimeout(r, 600));
			});

			expect(deps.startBatchRun).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					documents: expect.arrayContaining([expect.objectContaining({ filename: 'phase-1' })]),
				}),
				expect.stringContaining('.maestro/playbooks')
			);
		});

		it("auto-starts batch run with all documents when autoRunMode is 'all'", async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'Test',
						directoryPath: '/projects/test',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [
							{ filename: 'phase-1.md', content: '# Phase 1', taskCount: 3 },
							{ filename: 'phase-2.md', content: '# Phase 2', taskCount: 5 },
							{ filename: 'phase-3.md', content: '# Phase 3', taskCount: 2 },
						],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						autoRunMode: 'all',
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(false);
			});

			// Wait for the setTimeout batch run
			await act(async () => {
				await new Promise((r) => setTimeout(r, 600));
			});

			expect(deps.startBatchRun).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					documents: expect.arrayContaining([
						expect.objectContaining({ filename: 'phase-1' }),
						expect.objectContaining({ filename: 'phase-2' }),
						expect.objectContaining({ filename: 'phase-3' }),
					]),
				}),
				expect.stringContaining('.maestro/playbooks')
			);

			// Should have exactly 3 documents in the batch
			const batchConfig = deps.startBatchRun.mock.calls[0][1];
			expect(batchConfig.documents).toHaveLength(3);
		});

		it("does not start a batch run when autoRunMode is 'none'", async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'Test',
						directoryPath: '/projects/test',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [
							{ filename: 'phase-1.md', content: '# Phase 1', taskCount: 3 },
							{ filename: 'phase-2.md', content: '# Phase 2', taskCount: 5 },
						],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						autoRunMode: 'none',
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(false);
			});

			// Wait long enough for the deferred batch run that should NOT happen
			await act(async () => {
				await new Promise((r) => setTimeout(r, 600));
			});

			expect(deps.startBatchRun).not.toHaveBeenCalled();
			// Right panel should not be flipped to autorun when skipping
			expect(useUIStore.getState().activeRightTab).toBe('files');
		});

		it('leaves the Right Bar alone when the wizard produced no documents', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });
			useUIStore.setState({ activeRightTab: 'files' });

			// The "skip the playbook" path: the mode is still its default because
			// the dispatch that sets it to 'none' lands after this closure was
			// captured. Only the document count can be trusted here.
			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'directory-selection' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'Test',
						directoryPath: '/projects/test',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 0,
						isReadyToProceed: false,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						autoRunMode: 'all',
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(false);
			});

			await act(async () => {
				await new Promise((r) => setTimeout(r, 600));
			});

			expect(deps.startBatchRun).not.toHaveBeenCalled();
			expect(useUIStore.getState().activeRightTab).toBe('files');
			expect(useSessionStore.getState().sessions).toHaveLength(1);
		});

		it('starts tour when wantsTour is true', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'Test',
						directoryPath: '/projects/test',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: true,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(true);
			});

			// Wait for the setTimeout tour launch
			await act(async () => {
				await new Promise((r) => setTimeout(r, 400));
			});

			// Tour should be opened (stored in modals Map)
			const tourModal = useModalStore.getState().modals.get('tour');
			expect(tourModal?.open).toBe(true);
		});

		it('throws when missing agent or directory', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps({
				wizardContext: {
					state: {
						selectedAgent: null,
						directoryPath: '',
						agentName: '',
						generatedDocuments: [],
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			const { result } = renderHook(() => useWizardHandlers(deps));

			await expect(
				act(async () => {
					await result.current.handleWizardLaunchSession(false);
				})
			).rejects.toThrow('Missing required wizard data');
			consoleSpy.mockRestore();
		});

		it('throws when session validation fails', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			(validateNewSession as any).mockReturnValueOnce({
				valid: false,
				error: 'Duplicate session',
			});

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'Test',
						directoryPath: '/projects/test',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			const { result } = renderHook(() => useWizardHandlers(deps));

			await expect(
				act(async () => {
					await result.current.handleWizardLaunchSession(false);
				})
			).rejects.toThrow('Duplicate session');

			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'error',
					title: 'Agent Creation Failed',
				})
			);
			consoleSpy.mockRestore();
		});

		it('throws when agent is not found', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			(window as any).maestro.agents.get.mockResolvedValue(null);

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'nonexistent',
						availableAgents: [],
						agentName: 'Test',
						directoryPath: '/projects/test',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await expect(
				act(async () => {
					await result.current.handleWizardLaunchSession(false);
				})
			).rejects.toThrow('Agent not found: nonexistent');
		});

		it('fetches git info for git repos', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			(gitService.isRepo as any).mockResolvedValue(true);
			(gitService.getBranches as any).mockResolvedValue(['main', 'dev']);
			(gitService.getTags as any).mockResolvedValue(['v1.0', 'v2.0']);

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'Git Project',
						directoryPath: '/projects/git-app',
						isGitRepo: true,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(false);
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].isGitRepo).toBe(true);
			expect(sessions[0].gitBranches).toEqual(['main', 'dev']);
			expect(sessions[0].gitTags).toEqual(['v1.0', 'v2.0']);
		});

		it('sets right tab to autorun when a playbook was generated', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'Test',
						directoryPath: '/projects/test',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [{ filename: 'phase-1.md', content: '# Phase 1', taskCount: 2 }],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(false);
			});

			expect(useUIStore.getState().activeRightTab).toBe('autorun');
		});

		it('passes custom path, args, envVars and SSH config to new session', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });

			const sshConfig = {
				enabled: true,
				remoteId: 'ssh-remote-1',
				workingDirOverride: '/remote/path',
			};

			const deps = createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'review' as any,
						isOpen: true,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'Remote Test',
						directoryPath: '/projects/remote',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 90,
						isReadyToProceed: true,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
						customPath: '/custom/claude',
						customArgs: '--verbose',
						customEnvVars: { API_KEY: '123' },
						sessionSshRemoteConfig: sshConfig,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
				},
			});

			const { result } = renderHook(() => useWizardHandlers(deps));

			await act(async () => {
				await result.current.handleWizardLaunchSession(false);
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].customPath).toBe('/custom/claude');
			expect(sessions[0].customArgs).toBe('--verbose');
			expect(sessions[0].customEnvVars).toEqual({ API_KEY: '123' });
			expect(sessions[0].sessionSshRemoteConfig).toEqual(sshConfig);
		});
	});

	// ======================================================================
	// Tier 3D: Wizard Resume Handlers
	// ======================================================================

	describe('Wizard Resume Handlers (Tier 3D)', () => {
		const createResumeDeps = (overrides: Partial<UseWizardHandlersDeps> = {}) =>
			createMockDeps({
				wizardContext: {
					state: {
						currentStep: 'conversation' as any,
						isOpen: false,
						selectedAgent: 'claude-code',
						availableAgents: [],
						agentName: 'Test Agent',
						directoryPath: '/projects/test',
						isGitRepo: false,
						detectedAgentPath: null,
						directoryError: null,
						hasExistingAutoRunDocs: false,
						existingDocsCount: 0,
						existingDocsChoice: null,
						conversationHistory: [],
						confidenceLevel: 50,
						isReadyToProceed: false,
						isConversationLoading: false,
						conversationError: null,
						generatedDocuments: [],
						currentDocumentIndex: 0,
						isGeneratingDocuments: false,
						generationError: null,
						editedPhase1Content: null,
						wantsTour: false,
						isComplete: false,
						createdSessionId: null,
					} as any,
					completeWizard: vi.fn().mockResolvedValue(undefined),
					clearResumeState: vi.fn().mockResolvedValue(undefined),
					openWizard: vi.fn(),
					resetWizard: vi.fn(),
					restoreState: vi.fn(),
				},
				...overrides,
			});

		describe('handleWizardResume', () => {
			it('no-ops when no resume state exists in modal store', () => {
				const deps = createResumeDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				act(() => {
					result.current.handleWizardResume();
				});

				// restoreState should NOT have been called - no state to restore
				expect(deps.wizardContext.restoreState).not.toHaveBeenCalled();
				expect(deps.wizardContext.openWizard).not.toHaveBeenCalled();
			});

			it('restores wizard state normally when no invalid flags', () => {
				const savedState = {
					currentStep: 'conversation',
					selectedAgent: 'claude-code',
					directoryPath: '/projects/test',
				};
				getModalActions().setWizardResumeState(savedState as any);

				const deps = createResumeDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				act(() => {
					result.current.handleWizardResume();
				});

				expect(deps.wizardContext.restoreState).toHaveBeenCalledWith(savedState);
				expect(deps.wizardContext.openWizard).toHaveBeenCalled();
			});

			it('redirects to agent-selection when agentInvalid is true', () => {
				const savedState = {
					currentStep: 'conversation',
					selectedAgent: 'claude-code',
					directoryPath: '/projects/test',
				};
				getModalActions().setWizardResumeState(savedState as any);

				const deps = createResumeDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				act(() => {
					result.current.handleWizardResume({ agentInvalid: true });
				});

				expect(deps.wizardContext.restoreState).toHaveBeenCalledWith({
					...savedState,
					currentStep: 'agent-selection',
					selectedAgent: null,
				});
			});

			it('redirects to directory-selection when directoryInvalid is true', () => {
				const savedState = {
					currentStep: 'conversation',
					selectedAgent: 'claude-code',
					directoryPath: '/old/path',
					isGitRepo: true,
				};
				getModalActions().setWizardResumeState(savedState as any);

				const deps = createResumeDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				act(() => {
					result.current.handleWizardResume({ directoryInvalid: true });
				});

				expect(deps.wizardContext.restoreState).toHaveBeenCalledWith({
					...savedState,
					currentStep: 'directory-selection',
					directoryError:
						'The previously selected directory no longer exists. Please choose a new location.',
					directoryPath: '',
					isGitRepo: false,
				});
			});

			it('opens wizard and clears resume state after restoring', () => {
				const savedState = {
					currentStep: 'conversation',
					selectedAgent: 'claude-code',
					directoryPath: '/projects/test',
				};
				getModalActions().setWizardResumeState(savedState as any);

				const deps = createResumeDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				act(() => {
					result.current.handleWizardResume();
				});

				expect(deps.wizardContext.openWizard).toHaveBeenCalled();
				// Resume state should be cleared in the modal store
				expect(useModalStore.getState().getData('wizardResume')).toBeUndefined();
			});
		});

		describe('handleWizardStartFresh', () => {
			it('clears resume state and opens a fresh wizard', async () => {
				getModalActions().setWizardResumeModalOpen(true);

				const deps = createResumeDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				await act(async () => {
					await result.current.handleWizardStartFresh();
				});

				expect(useModalStore.getState().isOpen('wizardResume')).toBe(false);
				expect(deps.wizardContext.openWizard).toHaveBeenCalled();
			});

			it('calls clearResumeState on wizard context', async () => {
				const deps = createResumeDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				await act(async () => {
					await result.current.handleWizardStartFresh();
				});

				expect(deps.wizardContext.clearResumeState).toHaveBeenCalled();
			});

			it('resets the in-memory wizard state before opening (#2038)', async () => {
				const deps = createResumeDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				await act(async () => {
					await result.current.handleWizardStartFresh();
				});

				const reset = vi.mocked(deps.wizardContext.resetWizard);
				const open = vi.mocked(deps.wizardContext.openWizard);
				expect(reset).toHaveBeenCalledTimes(1);
				expect(reset.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0]);
			});
		});

		describe('handleWizardResumeClose', () => {
			it('closes modal and clears resume state without further action', () => {
				const savedState = {
					currentStep: 'conversation',
					selectedAgent: 'claude-code',
				};
				getModalActions().setWizardResumeState(savedState as any);

				const deps = createResumeDeps();
				const { result } = renderHook(() => useWizardHandlers(deps));

				act(() => {
					result.current.handleWizardResumeClose();
				});

				expect(useModalStore.getState().isOpen('wizardResume')).toBe(false);
				expect(useModalStore.getState().getData('wizardResume')).toBeUndefined();
				// Should NOT have opened wizard or restored state
				expect(deps.wizardContext.restoreState).not.toHaveBeenCalled();
				expect(deps.wizardContext.openWizard).not.toHaveBeenCalled();
			});
		});
	});
});
