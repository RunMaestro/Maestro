import { agentCommandScope } from '../../../renderer/utils/agentCommands';
/**
 * Tests for agentStore - Agent lifecycle orchestration store
 *
 * Tests agent detection caching, error recovery actions, and agent lifecycle
 * (kill, interrupt). The store orchestrates sessionStore mutations + IPC calls.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { webcrypto } from 'node:crypto';
import { logger } from '../../../renderer/utils/logger';
import { renderHook, act } from '@testing-library/react';
import {
	AUTO_DRIVE_AGENT_NOTE,
	READ_ONLY_PLAN_INSTRUCTION,
	withTurnAgentText,
} from '../../../shared/maestro-lib/turns/prompt';
import { useAgentStore } from '../../../renderer/stores/agentStore';
import type { ProcessQueuedItemDeps } from '../../../renderer/stores/agentStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { Session, AgentConfig, AITab, QueuedItem } from '../../../renderer/types';
import { createMockSessionWithTab } from '../../helpers/mockSession';
import { dispatchCrossAgentMentionsForMessage } from '../../../renderer/services/crossAgentMentions';
import { agentModeFields, createMockAITab, resetStores } from '../../helpers';
import { useSessionTranscriptSync } from '../../../renderer/hooks/session/useSessionTranscriptSync';
import { requestTabAutoNameForMessage } from '../../../renderer/services/tabAutoNaming';
import { resetAutoTurnForTests } from '../../../renderer/services/autoTurn';
import { markTabRunningQueuedItem } from '../../../renderer/utils/tabHelpers';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	buildQueuedMessageItem,
	getQueuedCommandSpawnSelection,
} from '../../../renderer/services/queuedPrompt';
import { applyQueuedItemDispatch } from '../../../renderer/utils/executionQueue';
import { gitService } from '../../../renderer/services/git';
import { substituteTemplateVariables } from '../../../renderer/utils/templateVariables';
import {
	addAiTabToUnifiedHistory,
	closeTab,
	reopenClosedAiTabById,
} from '../../../renderer/utils/tabHelpers';

// ============================================================================
// Helpers
// ============================================================================

// Thin wrapper: pre-populates an AI tab so store actions can operate on a
// non-empty tabs array. Delegates to the shared factory for all other fields.
// Note: uses cwd '/test' (not '/test/project') because agentStore spawn
// assertions check against this literal value.
function createMockSession(overrides: Partial<Session> = {}): Session {
	return createMockSessionWithTab(
		{ cwd: '/test', fullPath: '/test', projectRoot: '/test', ...overrides },
		{ id: 'default-tab', createdAt: Date.now() }
	);
}

function seedSession(overrides: Partial<Session> = {}): Session {
	const session = createMockSession({ id: 'session-1', ...overrides });
	useSessionStore.getState().setSessions([session]);
	return session;
}

function seedSessions(sessions: Session[]): void {
	useSessionStore.getState().setSessions(sessions);
}

function getSession(index = 0): Session {
	return useSessionStore.getState().sessions[index];
}

function makeTab(overrides: Partial<AITab> = {}): AITab {
	return createMockAITab({ id: 'tab-1', ...overrides });
}

function seedTabSession(
	tabOverrides: Partial<AITab> = {},
	sessionOverrides: Partial<Session> = {}
): Session {
	const tab = makeTab(tabOverrides);
	return seedSession({
		toolType: 'claude-code',
		aiTabs: [tab],
		activeTabId: tab.id,
		...sessionOverrides,
	});
}

const AGENT_STORE_ACTIONS = [
	'refreshAgents',
	'getAgentConfig',
	'processQueuedItem',
	'clearAgentError',
	'startNewSessionAfterError',
	'retryAfterError',
	'restartAgentAfterError',
	'authenticateAfterError',
	'killAgent',
	'interruptAgent',
] as const;

function createMockAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		id: overrides.id ?? 'claude-code',
		name: overrides.name ?? 'Claude Code',
		available: overrides.available ?? true,
		command: overrides.command ?? 'claude',
		...overrides,
	} as AgentConfig;
}

// ============================================================================
// Setup
// ============================================================================

// Targeted mocks on the global window.maestro bridge
const mockSpawn = vi.mocked(window.maestro.process.spawn);
const mockKill = vi.mocked(window.maestro.process.kill);
const mockInterrupt = vi.mocked(window.maestro.process.interrupt);
const mockDetect = vi.mocked(window.maestro.agents.detect);
const mockGetAgent = vi.mocked(window.maestro.agents.get);
const mockClearError = vi.mocked(window.maestro.agentError.clearError);
// Model routing is off unless a test says otherwise, as it is in the app.
const ROUTER_OFF = { skipped: 'off', detail: 'Model routing is off.', latencyMs: 0 };
const mockRouteTurn = vi.mocked(window.maestro.localModels.routeTurn);
const mockDiscoverSlashCommands = vi.fn().mockResolvedValue(null);
const mockGetActiveProcesses = vi.fn().mockResolvedValue([]);

mockSpawn.mockResolvedValue({ pid: 123, success: true } as never);
mockKill.mockResolvedValue(true as never);
mockInterrupt.mockResolvedValue(true as never);
mockDetect.mockResolvedValue([] as never);
mockGetAgent.mockResolvedValue(null as never);
mockClearError.mockResolvedValue(undefined as never);
mockRouteTurn.mockResolvedValue(ROUTER_OFF as never);
vi.mocked(window.maestro.prompts.get).mockImplementation(((id: string) => {
	const prompts: Record<string, string> = {
		'maestro-system-prompt': 'Mock system prompt for {{CWD}}',
		'autorun-synopsis': '',
		'image-only-default': 'Describe this image',
		'commit-command': '',
	};
	if (id in prompts) {
		return Promise.resolve({ success: true, content: prompts[id] });
	}
	return Promise.resolve({ success: false, error: `Unknown prompt: ${id}` });
}) as never);

// Mock gitService
vi.mock('../../../renderer/services/git', () => ({
	gitService: {
		getStatus: vi.fn().mockResolvedValue({ branch: 'main', files: [] }),
	},
}));

// Prompt content is now loaded via window.maestro.prompts.get() and cached at module level.
// The window.maestro.prompts mock is set up below in the window.maestro block.

// Mock substituteTemplateVariables - pass through the template as-is for simplicity
vi.mock('../../../renderer/utils/templateVariables', () => ({
	substituteTemplateVariables: vi.fn((template: string) => template),
}));

// Mock the cross-agent consult so the deferred-mention dispatch is observable
// without standing up the whole @mention resolution + IPC pipeline.
vi.mock('../../../renderer/services/crossAgentMentions', () => ({
	dispatchCrossAgentMentionsForMessage: vi.fn(),
	withMentionTurnNotes: (prompt: string) => prompt,
	// The upstream `buildQueuedMessageItem` stamps mention fields through this;
	// the Grok queue cases build items with no mention plan.
	queuedMentionFields: () => ({}),
}));

// Tab auto-naming is fire-and-forget and covered in services/tabAutoNaming.test.ts;
// here we only assert which queued items the drain hands to it (issue #1531).
vi.mock('../../../renderer/services/tabAutoNaming', async (importOriginal) => ({
	// The real rule for which queued items name a tab; only the namer itself is mocked.
	queuedItemNamingText: (
		await importOriginal<typeof import('../../../renderer/services/tabAutoNaming')>()
	).queuedItemNamingText,
	requestTabAutoNameForMessage: vi.fn(),
}));

// A hosted agent's new tab is opened on its host; the real routing runs unless a case says so.
vi.mock('../../../renderer/services/hostedTurns', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../renderer/services/hostedTurns')>();
	return {
		...actual,
		hostedTargetOf: vi.fn(actual.hostedTargetOf),
		openHostedTab: vi.fn(async () => 'host-tab'),
	};
});

beforeEach(() => {
	resetStores(useAgentStore, useSessionStore);
	vi.clearAllMocks();
});

// ============================================================================
// Tests
// ============================================================================

describe('agentStore', () => {
	describe('initial state', () => {
		it('has empty available agents and agentsDetected false', () => {
			const state = useAgentStore.getState();
			expect(state.availableAgents).toEqual([]);
			expect(state.agentsDetected).toBe(false);
		});
	});

	describe('agent detection cache', () => {
		it('refreshAgents populates availableAgents from IPC', async () => {
			const agents = [
				createMockAgentConfig({ id: 'claude-code', name: 'Claude Code' }),
				createMockAgentConfig({ id: 'codex', name: 'Codex' }),
			];
			mockDetect.mockResolvedValueOnce(agents);

			await useAgentStore.getState().refreshAgents();

			expect(mockDetect).toHaveBeenCalledWith(undefined);
			expect(useAgentStore.getState().availableAgents).toEqual(agents);
			expect(useAgentStore.getState().agentsDetected).toBe(true);
		});

		it('refreshAgents passes sshRemoteId to IPC', async () => {
			mockDetect.mockResolvedValueOnce([]);

			await useAgentStore.getState().refreshAgents('remote-1');

			expect(mockDetect).toHaveBeenCalledWith('remote-1');
		});

		it('refreshAgents overwrites previous agents', async () => {
			const oldAgents = [createMockAgentConfig({ id: 'old-agent' })];
			const newAgents = [createMockAgentConfig({ id: 'new-agent' })];

			mockDetect.mockResolvedValueOnce(oldAgents);
			await useAgentStore.getState().refreshAgents();
			expect(useAgentStore.getState().availableAgents).toEqual(oldAgents);

			mockDetect.mockResolvedValueOnce(newAgents);
			await useAgentStore.getState().refreshAgents();
			expect(useAgentStore.getState().availableAgents).toEqual(newAgents);
			expect(useAgentStore.getState().availableAgents).not.toContainEqual(
				expect.objectContaining({ id: 'old-agent' })
			);
		});

		it('refreshAgents handles IPC rejection gracefully', async () => {
			mockDetect.mockRejectedValueOnce(new Error('IPC failed'));

			await expect(useAgentStore.getState().refreshAgents()).rejects.toThrow('IPC failed');

			// Agent list unchanged on failure...
			expect(useAgentStore.getState().availableAgents).toEqual([]);
			// ...but detection is marked done so the pickers fall out of "Loading agents..."
			// instead of spinning forever.
			expect(useAgentStore.getState().agentsDetected).toBe(true);
		});

		it('refreshAgents with empty result sets agentsDetected true', async () => {
			mockDetect.mockResolvedValueOnce([]);

			await useAgentStore.getState().refreshAgents();

			expect(useAgentStore.getState().availableAgents).toEqual([]);
			expect(useAgentStore.getState().agentsDetected).toBe(true);
		});

		it('getAgentConfig returns cached agent by ID', () => {
			const agents = [
				createMockAgentConfig({ id: 'claude-code' }),
				createMockAgentConfig({ id: 'codex' }),
			];
			useAgentStore.setState({ availableAgents: agents, agentsDetected: true });

			expect(useAgentStore.getState().getAgentConfig('claude-code')?.id).toBe('claude-code');
			expect(useAgentStore.getState().getAgentConfig('codex')?.id).toBe('codex');
		});

		it('getAgentConfig returns undefined for unknown agent', () => {
			expect(useAgentStore.getState().getAgentConfig('nonexistent')).toBeUndefined();
		});

		it('getAgentConfig returns undefined when cache is empty', () => {
			expect(useAgentStore.getState().getAgentConfig('claude-code')).toBeUndefined();
		});

		it('getAgentConfig reflects newly refreshed agents', async () => {
			expect(useAgentStore.getState().getAgentConfig('claude-code')).toBeUndefined();

			const agents = [createMockAgentConfig({ id: 'claude-code', name: 'Claude' })];
			mockDetect.mockResolvedValueOnce(agents);
			await useAgentStore.getState().refreshAgents();

			const config = useAgentStore.getState().getAgentConfig('claude-code');
			expect(config).toBeDefined();
			expect(config?.name).toBe('Claude');
		});
	});

	describe('clearAgentError', () => {
		it('keeps another provider tab paused when clearing one recovered tab', () => {
			const error = { type: 'auth_expired', agentId: 'codex', message: 'expired' } as any;
			const session = createMockSession({
				id: 'session-1',
				state: 'error',
				agentError: error,
				agentErrorTabId: 'codex-tab',
				agentErrorPaused: true,
			});
			session.aiTabs = [
				{
					...session.aiTabs[0],
					id: 'claude-tab',
					agentError: { ...error, agentId: 'claude-code' },
				},
				{ ...session.aiTabs[0], id: 'codex-tab', agentError: error },
			];
			useSessionStore.getState().setSessions([session]);
			useAgentStore.getState().clearAgentError(session.id, 'claude-tab');
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.aiTabs[0].agentError).toBeUndefined();
			expect(updated.agentError).toBe(error);
			expect(updated.agentErrorTabId).toBe('codex-tab');
			expect(updated.agentErrorPaused).toBe(true);
			expect(updated.state).toBe('error');
			expect(window.maestro.agentError.clearError).not.toHaveBeenCalled();
		});

		it('retains the remaining failed tab after the aggregate error is recovered', () => {
			const error = { type: 'auth_expired', agentId: 'codex', message: 'expired' } as any;
			const session = createMockSession({
				id: 'session-1',
				state: 'error',
				agentError: error,
				agentErrorTabId: 'codex-tab',
				agentErrorPaused: true,
			});
			session.aiTabs = [
				{
					...session.aiTabs[0],
					id: 'claude-tab',
					agentError: { ...error, agentId: 'claude-code' },
				},
				{ ...session.aiTabs[0], id: 'codex-tab', agentError: error },
			];
			useSessionStore.getState().setSessions([session]);
			useAgentStore.getState().clearAgentError(session.id, 'codex-tab');
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.aiTabs[1].agentError).toBeUndefined();
			expect(updated.agentError?.agentId).toBe('claude-code');
			expect(updated.agentErrorTabId).toBe('claude-tab');
			expect(updated.agentErrorPaused).toBe(true);
			expect(updated.state).toBe('error');
			expect(window.maestro.agentError.clearError).not.toHaveBeenCalled();
		});

		it('clears session-level error fields and sets state to idle', () => {
			seedSession({
				state: 'error',
				agentError: { type: 'agent_crashed', message: 'crash' } as any,
				agentErrorTabId: 'tab-1',
				agentErrorPaused: true,
			});

			useAgentStore.getState().clearAgentError('session-1');

			const updated = getSession();
			expect(updated.state).toBe('idle');
			expect(updated.agentError).toBeUndefined();
			expect(updated.agentErrorTabId).toBeUndefined();
			expect(updated.agentErrorPaused).toBe(false);
		});

		it.each([
			{
				label: 'clears tab-level agentError when tabId is provided',
				tabError: { type: 'auth_expired', message: 'expired' },
				agentErrorTabId: undefined as string | undefined,
				clearTabId: 'tab-1' as string | undefined,
			},
			{
				label: 'uses agentErrorTabId as default when tabId not provided',
				tabError: { type: 'network_error', message: 'timeout' },
				agentErrorTabId: 'tab-1' as string | undefined,
				clearTabId: undefined as string | undefined,
			},
		])('$label', ({ tabError, agentErrorTabId, clearTabId }) => {
			seedTabSession({ agentError: tabError as any }, { state: 'error', agentErrorTabId });

			useAgentStore.getState().clearAgentError('session-1', clearTabId);

			expect(getSession().aiTabs[0].agentError).toBeUndefined();
		});

		it('leaves the agent busy while a terminal command runs', () => {
			seedTabSession(
				{ agentError: { type: 'network_error', message: 'timeout' } as any },
				{ state: 'busy', busySource: 'terminal' }
			);

			useAgentStore.getState().clearAgentError('session-1', 'tab-1');

			expect(getSession().aiTabs[0].agentError).toBeUndefined();
			expect(getSession().state).toBe('busy');
			expect(getSession().busySource).toBe('terminal');
		});

		it('calls window.maestro.agentError.clearError IPC', () => {
			seedSession({ state: 'error' });

			useAgentStore.getState().clearAgentError('session-1');

			expect(mockClearError).toHaveBeenCalledWith('session-1');
		});

		it('does not affect other sessions', () => {
			seedSessions([
				createMockSession({ id: 'session-1', state: 'error' }),
				createMockSession({ id: 'session-2', state: 'busy' }),
			]);

			useAgentStore.getState().clearAgentError('session-1');

			expect(getSession(0).state).toBe('idle');
			expect(getSession(1).state).toBe('busy'); // Unchanged
		});

		it('no-ops on nonexistent session but still calls IPC', () => {
			seedSession({ state: 'error' });

			useAgentStore.getState().clearAgentError('nonexistent');

			// Session-1 untouched
			expect(getSession().state).toBe('error');
			// IPC still called (fire-and-forget)
			expect(mockClearError).toHaveBeenCalledWith('nonexistent');
		});

		it('leaves aiTabs untouched when no agentErrorTabId and no tabId', () => {
			seedTabSession(
				{
					name: 'Tab 1',
					logs: [{ type: 'user', content: 'test' } as any],
					inputValue: 'some input',
				},
				{ state: 'error', agentErrorTabId: undefined }
			);

			useAgentStore.getState().clearAgentError('session-1');

			const updated = getSession();
			expect(updated.state).toBe('idle');
			// Tab data preserved
			expect(updated.aiTabs[0].name).toBe('Tab 1');
			expect(updated.aiTabs[0].inputValue).toBe('some input');
		});

		it('only clears error on target tab in multi-tab session', () => {
			seedSession({
				state: 'error',
				agentErrorTabId: 'tab-2',
				aiTabs: [
					makeTab({ id: 'tab-1', agentError: { type: 'rate_limited', message: 'limit' } as any }),
					makeTab({ id: 'tab-2', agentError: { type: 'agent_crashed', message: 'crash' } as any }),
				],
				activeTabId: 'tab-2',
			});

			// Clear error on tab-2 (via agentErrorTabId default)
			useAgentStore.getState().clearAgentError('session-1');

			const updated = getSession();
			// tab-1 error untouched, tab-2 error cleared
			expect(updated.aiTabs[0].agentError).toBeDefined();
			expect(updated.aiTabs[1].agentError).toBeUndefined();
		});

		it('leaves a newer session-level error intact when clearing a different tab by tabId', () => {
			const tab1Error = { type: 'agent_not_installed', message: 'missing' } as any;
			const tab2Error = { type: 'rate_limited', message: 'limit' } as any;
			seedSession({
				state: 'error',
				agentError: tab2Error,
				agentErrorTabId: 'tab-2',
				agentErrorPaused: true,
				aiTabs: [
					makeTab({ id: 'tab-1', agentError: tab1Error }),
					makeTab({ id: 'tab-2', agentError: tab2Error }),
				],
				activeTabId: 'tab-2',
			});

			useAgentStore.getState().clearAgentError('session-1', 'tab-1');

			const updated = getSession();
			expect(updated.aiTabs[0].agentError).toBeUndefined();
			expect(updated.aiTabs[1].agentError).toEqual(tab2Error);
			expect(updated.agentError).toEqual(tab2Error);
			expect(updated.agentErrorTabId).toBe('tab-2');
			expect(updated.agentErrorPaused).toBe(true);
			expect(updated.state).toBe('error');
		});

		it('handles IPC clearError rejection without throwing', () => {
			mockClearError.mockRejectedValueOnce(new Error('IPC down'));
			const consoleSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
			seedSession({ state: 'error' });

			// Should not throw
			useAgentStore.getState().clearAgentError('session-1');

			// Session still cleared
			expect(getSession().state).toBe('idle');
			consoleSpy.mockRestore();
		});

		it('is idempotent on already-idle session', () => {
			seedSession({ state: 'idle', agentError: undefined });

			useAgentStore.getState().clearAgentError('session-1');

			const updated = getSession();
			expect(updated.state).toBe('idle');
			expect(updated.agentError).toBeUndefined();
		});
	});

	describe('startNewSessionAfterError', () => {
		it('clears error and creates a new tab', () => {
			seedSession({
				state: 'error',
				agentError: { type: 'agent_crashed', message: 'crash' } as any,
			});

			useAgentStore.getState().startNewSessionAfterError('session-1');

			const updated = getSession();
			expect(updated.state).toBe('idle');
			expect(updated.agentError).toBeUndefined();
			expect(updated.aiTabs.length).toBeGreaterThanOrEqual(2);
		});

		it('passes options to createTab', () => {
			seedSession({ state: 'error' });

			useAgentStore.getState().startNewSessionAfterError('session-1', {
				saveToHistory: true,
				showThinking: 'on',
			});

			const updated = getSession();
			const newTab = updated.aiTabs[updated.aiTabs.length - 1];
			expect(newTab.saveToHistory).toBe(true);
			expect(newTab.showThinking).toBe('on');
		});

		it.each([
			{
				label: "opens a hosted agent's new tab on its host, as New Tab does",
				options: undefined,
				expectedFields: {},
				assertClearedAndNoLocalTab: true,
			},
			{
				label: "gives a hosted agent's new tab the Save to History and thinking a local one gets",
				options: { saveToHistory: false, showThinking: 'on' as const },
				expectedFields: { saveToHistory: false, showThinking: 'on' },
				assertClearedAndNoLocalTab: false,
			},
		])('$label', async ({ options, expectedFields, assertClearedAndNoLocalTab }) => {
			const { hostedTargetOf, openHostedTab } =
				await import('../../../renderer/services/hostedTurns');
			const session = seedSession({
				state: 'error',
				agentError: { type: 'agent_crashed', message: 'crash' } as any,
				liftedTo: { peer: 'box', agentId: 'h1', at: 1 },
			});
			vi.mocked(hostedTargetOf).mockReturnValueOnce({ peerId: 'box', agentId: 'h1' });

			useAgentStore.getState().startNewSessionAfterError('session-1', options);

			if (assertClearedAndNoLocalTab) {
				const updated = getSession();
				expect(updated.agentError).toBeUndefined();
				// No local-only tab: the host makes it, and the host sync draws it here.
				expect(updated.aiTabs).toHaveLength(session.aiTabs.length);
			}
			expect(openHostedTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'session-1' }), {
				fields: expectedFields,
			});
		});

		it('does nothing if session not found', () => {
			useAgentStore.getState().startNewSessionAfterError('nonexistent');
			expect(mockClearError).not.toHaveBeenCalled();
		});

		it('new tab becomes the active tab', () => {
			seedSession({ state: 'error', activeTabId: 'default-tab' });

			useAgentStore.getState().startNewSessionAfterError('session-1');

			const updated = getSession();
			expect(updated.activeTabId).toBe(updated.aiTabs[updated.aiTabs.length - 1].id);
		});

		it('calls IPC clearError via clearAgentError delegation', () => {
			seedSession({ state: 'error' });

			useAgentStore.getState().startNewSessionAfterError('session-1');

			expect(mockClearError).toHaveBeenCalledWith('session-1');
		});

		it('works with default options (no options argument)', () => {
			seedSession({ state: 'error' });

			useAgentStore.getState().startNewSessionAfterError('session-1');

			const updated = getSession();
			expect(updated.aiTabs.length).toBeGreaterThanOrEqual(2);
			expect(updated.state).toBe('idle');
		});

		it('preserves existing tabs when adding new tab', () => {
			seedTabSession(
				{
					id: 'existing-tab',
					agentSessionId: 'conv-123',
					name: 'Important Work',
					starred: true,
					logs: [{ type: 'user', content: 'hello' } as any],
				},
				{ state: 'error' }
			);

			useAgentStore.getState().startNewSessionAfterError('session-1');

			const updated = getSession();
			expect(updated.aiTabs.length).toBe(2);
			expect(updated.aiTabs[0].id).toBe('existing-tab');
			expect(updated.aiTabs[0].name).toBe('Important Work');
			expect(updated.aiTabs[0].starred).toBe(true);
		});
	});

	describe('retryAfterError', () => {
		it('clears error state (delegates to clearAgentError)', () => {
			seedSession({
				state: 'error',
				agentError: { type: 'rate_limited', message: 'rate limit' } as any,
			});

			useAgentStore.getState().retryAfterError('session-1');

			const updated = getSession();
			expect(updated.state).toBe('idle');
			expect(updated.agentError).toBeUndefined();
		});

		it('calls IPC clearError via delegation', () => {
			seedSession({ state: 'error' });

			useAgentStore.getState().retryAfterError('session-1');

			expect(mockClearError).toHaveBeenCalledWith('session-1');
		});

		it('clears agentErrorPaused flag', () => {
			seedSession({ state: 'error', agentErrorPaused: true });

			useAgentStore.getState().retryAfterError('session-1');

			expect(getSession().agentErrorPaused).toBe(false);
		});

		it('does not create new tabs (unlike startNewSessionAfterError)', () => {
			seedSession({ state: 'error' });

			useAgentStore.getState().retryAfterError('session-1');

			expect(getSession().aiTabs.length).toBe(1);
		});
	});

	describe('restartAgentAfterError', () => {
		it('clears error and kills the AI process', async () => {
			seedSession({
				state: 'error',
				agentError: { type: 'agent_crashed', message: 'crash' } as any,
			});

			await useAgentStore.getState().restartAgentAfterError('session-1');

			const updated = getSession();
			expect(updated.state).toBe('idle');
			expect(updated.agentError).toBeUndefined();
			expect(mockKill).toHaveBeenCalledWith('session-1-ai');
		});

		// Turns run per tab, so the bare `-ai` id matched nothing and a hung turn
		// survived the restart. Only the tab that failed is restarted.
		it('kills the process of the tab that failed', async () => {
			seedSession({
				state: 'error',
				agentError: { type: 'agent_crashed', message: 'crash' } as any,
				agentErrorTabId: 'tab-7',
			});

			await useAgentStore.getState().restartAgentAfterError('session-1');

			expect(mockKill).toHaveBeenCalledWith('session-1-ai-tab-7');
			expect(mockKill).toHaveBeenCalledTimes(1);
		});

		it('does nothing if session not found', async () => {
			await useAgentStore.getState().restartAgentAfterError('nonexistent');
			expect(mockKill).not.toHaveBeenCalled();
		});

		it('handles kill failure gracefully', async () => {
			mockKill.mockRejectedValueOnce(new Error('Process not found'));
			seedSession({ state: 'error' });

			await useAgentStore.getState().restartAgentAfterError('session-1');

			expect(getSession().state).toBe('idle');
		});

		it('clears error before killing process (state is idle during kill)', async () => {
			let stateAtKillTime: string | undefined;
			mockKill.mockImplementationOnce(async () => {
				stateAtKillTime = getSession()?.state;
			});
			seedSession({ state: 'error' });

			await useAgentStore.getState().restartAgentAfterError('session-1');

			expect(stateAtKillTime).toBe('idle');
		});

		it('calls IPC clearError and process kill', async () => {
			seedSession({ state: 'error' });

			await useAgentStore.getState().restartAgentAfterError('session-1');

			expect(mockClearError).toHaveBeenCalledWith('session-1');
			expect(mockKill).toHaveBeenCalledWith('session-1-ai');
		});

		it('does not create new tabs', async () => {
			seedSession({ state: 'error' });

			await useAgentStore.getState().restartAgentAfterError('session-1');

			expect(getSession().aiTabs.length).toBe(1);
		});
	});

	describe('authenticateAfterError', () => {
		it('clears error and selects the agent without touching its input mode', () => {
			seedSession({
				state: 'error',
				inputMode: 'ai',
				agentError: { type: 'auth_expired', message: 'auth expired' } as any,
			});

			useAgentStore.getState().authenticateAfterError('session-1');

			const updated = getSession();
			expect(updated.state).toBe('idle');
			// The login now happens in the re-authentication modal, so the agent must
			// stay in AI mode - a forced terminal switch left the user in a shell they
			// never asked for once the modal closed.
			expect(updated.inputMode).toBe('ai');
			expect(updated.agentError).toBeUndefined();
			expect(useSessionStore.getState().activeSessionId).toBe('session-1');
		});

		it('does nothing if session not found', () => {
			useAgentStore.getState().authenticateAfterError('nonexistent');
			expect(mockClearError).not.toHaveBeenCalled();
		});

		it('leaves a session that is already in terminal mode alone', () => {
			seedSession({ state: 'error', inputMode: 'terminal' });

			useAgentStore.getState().authenticateAfterError('session-1');

			const updated = getSession();
			expect(updated.state).toBe('idle');
			expect(updated.inputMode).toBe('terminal');
		});

		it('switches active session even if it was already active', () => {
			seedSession({ state: 'error', inputMode: 'ai' });
			useSessionStore.getState().setActiveSessionId('session-1');

			useAgentStore.getState().authenticateAfterError('session-1');

			expect(useSessionStore.getState().activeSessionId).toBe('session-1');
			expect(getSession().inputMode).toBe('ai');
		});

		it('calls IPC clearError via delegation', () => {
			seedSession({ state: 'error' });

			useAgentStore.getState().authenticateAfterError('session-1');

			expect(mockClearError).toHaveBeenCalledWith('session-1');
		});

		it('does not create new tabs or modify existing tabs', () => {
			seedTabSession(
				{
					agentSessionId: 'conv-1',
					name: 'My Work',
					logs: [{ type: 'user', content: 'hello' } as any],
					inputValue: 'pending input',
				},
				{ state: 'error' }
			);

			useAgentStore.getState().authenticateAfterError('session-1');

			const updated = getSession();
			expect(updated.aiTabs.length).toBe(1);
			expect(updated.aiTabs[0].name).toBe('My Work');
			expect(updated.aiTabs[0].inputValue).toBe('pending input');
		});

		it('leaves the open file tab alone', () => {
			seedSession({ state: 'error', inputMode: 'ai', activeFileTabId: 'file-tab-1' });

			useAgentStore.getState().authenticateAfterError('session-1');

			// The old flow forced the agent into terminal mode, which orphaned the
			// file preview and made this clear necessary. The re-authentication modal
			// owns the login now, so the user's view must survive it intact.
			const updated = getSession();
			expect(updated.inputMode).toBe('ai');
			expect(updated.activeFileTabId).toBe('file-tab-1');
		});
	});

	describe('killAgent', () => {
		it.each([
			{ label: 'kills agent with default -ai suffix', suffix: undefined, expected: 'session-1-ai' },
			{
				label: 'kills agent with custom suffix',
				suffix: 'terminal',
				expected: 'session-1-terminal',
			},
		])('$label', async ({ suffix, expected }) => {
			await useAgentStore.getState().killAgent('session-1', suffix);
			expect(mockKill).toHaveBeenCalledWith(expected);
		});

		it('handles kill failure gracefully', async () => {
			mockKill.mockRejectedValueOnce(new Error('Process not found'));
			await useAgentStore.getState().killAgent('session-1');
		});

		it('does not modify sessionStore state', async () => {
			seedSession({ state: 'busy' });

			await useAgentStore.getState().killAgent('session-1');

			// killAgent is a low-level action - state management is caller's responsibility
			expect(getSession().state).toBe('busy');
		});

		it('constructs correct target with various suffixes', async () => {
			for (const suffix of ['ai', 'background']) {
				mockKill.mockClear();
				await useAgentStore.getState().killAgent('session-abc', suffix);
				expect(mockKill).toHaveBeenCalledWith(`session-abc-${suffix}`);
			}
		});
	});

	describe('interruptAgent', () => {
		it('sends interrupt signal via IPC', async () => {
			await useAgentStore.getState().interruptAgent('session-1');
			expect(mockInterrupt).toHaveBeenCalledWith('session-1');
		});

		it('handles interrupt failure gracefully', async () => {
			mockInterrupt.mockRejectedValueOnce(new Error('Process not found'));
			await useAgentStore.getState().interruptAgent('session-1');
		});
	});

	describe('store state access', () => {
		it('availableAgents reflects setState updates', () => {
			const agents = [createMockAgentConfig({ id: 'claude-code' })];
			useAgentStore.setState({ availableAgents: agents });
			expect(useAgentStore.getState().availableAgents).toEqual(agents);
		});

		it('agentsDetected reflects setState updates', () => {
			expect(useAgentStore.getState().agentsDetected).toBe(false);
			useAgentStore.setState({ agentsDetected: true });
			expect(useAgentStore.getState().agentsDetected).toBe(true);
		});
	});

	describe('non-React access', () => {
		it('getState returns current snapshot', () => {
			const agents = [createMockAgentConfig()];
			useAgentStore.setState({ availableAgents: agents, agentsDetected: true });

			const state = useAgentStore.getState();
			expect(state.availableAgents).toEqual(agents);
			expect(state.agentsDetected).toBe(true);
		});

		it('getState reflects latest mutations', () => {
			expect(useAgentStore.getState().agentsDetected).toBe(false);
			useAgentStore.setState({ agentsDetected: true });
			expect(useAgentStore.getState().agentsDetected).toBe(true);
		});

		it('getState exposes all 10 action functions', () => {
			const state = useAgentStore.getState();
			for (const name of AGENT_STORE_ACTIONS) {
				expect(typeof state[name]).toBe('function');
			}
		});

		it('clearAgentError works end-to-end', () => {
			seedSession({
				state: 'error',
				agentError: { type: 'agent_crashed', message: 'crash' } as any,
			});

			useAgentStore.getState().clearAgentError('session-1');

			expect(getSession().state).toBe('idle');
			expect(mockClearError).toHaveBeenCalledWith('session-1');
		});

		it('killAgent works end-to-end', async () => {
			await useAgentStore.getState().killAgent('session-1', 'terminal');
			expect(mockKill).toHaveBeenCalledWith('session-1-terminal');
		});
	});

	describe('React hook integration', () => {
		it('useAgentStore with selector re-renders on agent detection', async () => {
			const { result } = renderHook(() => useAgentStore((s) => s.agentsDetected));
			expect(result.current).toBe(false);

			mockDetect.mockResolvedValueOnce([createMockAgentConfig()]);
			await act(async () => {
				await useAgentStore.getState().refreshAgents();
			});

			expect(result.current).toBe(true);
		});

		it('useAgentStore with availableAgents selector updates on refresh', async () => {
			const { result } = renderHook(() => useAgentStore((s) => s.availableAgents));
			expect(result.current).toEqual([]);

			mockDetect.mockResolvedValueOnce([createMockAgentConfig({ id: 'claude-code' })]);
			await act(async () => {
				await useAgentStore.getState().refreshAgents();
			});

			expect(result.current).toHaveLength(1);
			expect(result.current[0].id).toBe('claude-code');
		});
	});

	describe('action stability', () => {
		it('all action references are stable across state changes', () => {
			const before = useAgentStore.getState();

			useAgentStore.setState({
				agentsDetected: true,
				availableAgents: [createMockAgentConfig()],
			});

			const after = useAgentStore.getState();
			for (const name of AGENT_STORE_ACTIONS) {
				expect(before[name]).toBe(after[name]);
			}
		});
	});

	describe('complex scenarios', () => {
		it('error recovery across multiple sessions only affects target', () => {
			seedSessions([
				createMockSession({
					id: 'session-1',
					state: 'error',
					agentError: { type: 'agent_crashed', message: 'crash' } as any,
				}),
				createMockSession({
					id: 'session-2',
					state: 'error',
					agentError: { type: 'auth_expired', message: 'auth' } as any,
				}),
				createMockSession({ id: 'session-3', state: 'busy' }),
			]);

			useAgentStore.getState().clearAgentError('session-1');

			expect(getSession(0).state).toBe('idle');
			expect(getSession(0).agentError).toBeUndefined();
			expect(getSession(1).state).toBe('error');
			expect(getSession(1).agentError).toBeDefined();
			expect(getSession(2).state).toBe('busy');
		});

		it('sequential error recovery: clear then start new session', () => {
			seedSession({
				state: 'error',
				agentError: { type: 'agent_crashed', message: 'crash' } as any,
			});

			useAgentStore.getState().startNewSessionAfterError('session-1');

			const updated = getSession();
			expect(updated.state).toBe('idle');
			expect(updated.aiTabs.length).toBeGreaterThanOrEqual(2);
		});

		it('authenticate switches active session to target', () => {
			seedSessions([
				createMockSession({ id: 'session-1', state: 'idle' }),
				createMockSession({
					id: 'session-2',
					state: 'error',
					agentError: { type: 'auth_expired', message: 'auth' } as any,
				}),
			]);
			useSessionStore.getState().setActiveSessionId('session-1');

			useAgentStore.getState().authenticateAfterError('session-2');

			expect(useSessionStore.getState().activeSessionId).toBe('session-2');
			expect(getSession(1).inputMode).toBe('ai');
		});

		it('double clear is idempotent', () => {
			seedSession({
				state: 'error',
				agentError: { type: 'agent_crashed', message: 'crash' } as any,
			});

			useAgentStore.getState().clearAgentError('session-1');
			useAgentStore.getState().clearAgentError('session-1');

			expect(getSession().state).toBe('idle');
			expect(mockClearError).toHaveBeenCalledTimes(2);
		});

		it('concurrent recovery on different sessions', () => {
			seedSessions([
				createMockSession({
					id: 'session-1',
					state: 'error',
					agentError: { type: 'agent_crashed', message: 'crash' } as any,
				}),
				createMockSession({
					id: 'session-2',
					state: 'error',
					agentError: { type: 'auth_expired', message: 'auth' } as any,
					inputMode: 'ai',
				}),
			]);

			useAgentStore.getState().retryAfterError('session-1');
			useAgentStore.getState().authenticateAfterError('session-2');

			expect(getSession(0).state).toBe('idle');
			expect(getSession(0).agentError).toBeUndefined();
			expect(getSession(1).state).toBe('idle');
			expect(getSession(1).inputMode).toBe('ai');
		});

		it('recovery after restart then new session', async () => {
			seedSession({
				state: 'error',
				agentError: { type: 'agent_crashed', message: 'crash' } as any,
			});

			await useAgentStore.getState().restartAgentAfterError('session-1');
			useAgentStore.getState().startNewSessionAfterError('session-1');

			const updated = getSession();
			expect(updated.state).toBe('idle');
			expect(updated.aiTabs.length).toBeGreaterThanOrEqual(2);
			expect(mockKill).toHaveBeenCalledWith('session-1-ai');
		});
	});

	describe('store reset', () => {
		it('resetStores clears agentStore state completely', async () => {
			mockDetect.mockResolvedValueOnce([createMockAgentConfig({ id: 'claude-code' })]);
			await useAgentStore.getState().refreshAgents();

			expect(useAgentStore.getState().availableAgents).toHaveLength(1);
			expect(useAgentStore.getState().agentsDetected).toBe(true);

			resetStores(useAgentStore, useSessionStore);

			expect(useAgentStore.getState().availableAgents).toEqual([]);
			expect(useAgentStore.getState().agentsDetected).toBe(false);
		});

		it('agentStore actions work correctly after reset', () => {
			seedSession({ state: 'error' });
			useAgentStore.getState().clearAgentError('session-1');

			resetStores(useAgentStore, useSessionStore);

			seedSession({ id: 'session-2', state: 'error' });
			useAgentStore.getState().clearAgentError('session-2');

			expect(getSession().state).toBe('idle');
		});
	});

	describe('interruptAgent edge cases', () => {
		it('does not modify sessionStore state', async () => {
			seedSession({ state: 'busy' });

			await useAgentStore.getState().interruptAgent('session-1');

			expect(getSession().state).toBe('busy');
		});

		it('sends interrupt to correct session ID', async () => {
			await useAgentStore.getState().interruptAgent('session-abc-123');
			expect(mockInterrupt).toHaveBeenCalledWith('session-abc-123');
		});
	});

	describe('processQueuedItem', () => {
		const mockAgent: AgentConfig = {
			id: 'claude-code',
			name: 'Claude Code',
			available: true,
			command: 'claude',
			args: ['--json'],
		} as AgentConfig;

		const defaultDeps: ProcessQueuedItemDeps = {
			conductorProfile: 'Test conductor profile',
			customAICommands: [],
			speckitCommands: [],
			openspecCommands: [],
		};

		function createQueuedItem(overrides: Partial<QueuedItem> = {}): QueuedItem {
			return {
				id: 'item-1',
				timestamp: Date.now(),
				tabId: 'default-tab',
				type: 'message',
				text: 'Hello agent',
				...overrides,
			};
		}

		function processItem(
			itemOverrides: Partial<QueuedItem> = {},
			deps: ProcessQueuedItemDeps = defaultDeps,
			sessionId = 'session-1'
		) {
			return useAgentStore
				.getState()
				.processQueuedItem(sessionId, createQueuedItem(itemOverrides), deps);
		}

		async function withSilencedLogger(
			level: 'error' | 'warn',
			fn: (spy: ReturnType<typeof vi.spyOn>) => Promise<void>
		) {
			const spy = vi.spyOn(logger, level).mockImplementation(() => {});
			try {
				await fn(spy);
			} finally {
				spy.mockRestore();
			}
		}

		beforeEach(() => {
			mockGetAgent.mockResolvedValue(mockAgent);
		});

		describe('a queued message on a tab whose provider changed', () => {
			const settings = { provider: 'codex' as const, model: 'frozen', effort: 'high' };
			const item: QueuedItem = {
				id: 'queued',
				tabId: 'default-tab',
				type: 'message',
				text: 'Do not lose this message',
				images: ['data:image/png;base64,AAAA'],
				timestamp: 1,
				turnSettings: settings,
			};
			async function switchedToCodex(plan: object | Error) {
				const { useNotificationStore } = await import('../../../renderer/stores/notificationStore');
				useNotificationStore.setState({ toasts: [] });
				const session = createMockSession({ id: 'session-1', toolType: 'codex' });
				session.aiTabs[0].providerSessions = { 'claude-code': { agentSessionId: 'source' } };
				session.aiTabs[0].state = 'busy';
				session.aiTabs[0].logs = [
					{ id: 'u', timestamp: 1, source: 'user', text: 'The codeword is PELICAN.' },
				];
				useSessionStore.setState({ sessions: [session] });
				window.maestro.process.getActiveProcesses = vi.fn().mockResolvedValue([]);
				window.maestro.sessions = {
					...window.maestro.sessions,
					setMany: vi.fn().mockResolvedValue(undefined),
					getAll: vi.fn().mockResolvedValue([session]),
				};
				window.maestro.agents.translateProvider = vi.fn(async () => {
					if (plan instanceof Error) throw plan;
					return { success: true, plan } as any;
				});
				return () => useNotificationStore.getState().toasts;
			}

			it.each([
				['a blocked plan', { status: 'blocked', limitations: [], source: {}, destination: {} }],
				['a preflight that throws', new Error('cannot read the source')],
			])('sends with its images and the conversation as text after %s', async (_name, plan) => {
				const toasts = await switchedToCodex(plan);
				await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps);
				expect(mockSpawn).toHaveBeenCalledTimes(1);
				const [spawned] = mockSpawn.mock.calls[0];
				expect(spawned.toolType).toBe('codex');
				expect(spawned.prompt).toContain('The codeword is PELICAN.');
				expect(spawned.prompt).toContain('Do not lose this message');
				expect(spawned.images).toEqual(item.images);
				const [after] = useSessionStore.getState().sessions;
				expect(after.executionQueue).toEqual([]);
				expect(after.aiTabs[0].providerSessions?.['claude-code']?.agentSessionId).toBe('source');
				expect(toasts()).toEqual([]);
			});

			it('keeps the message, with the reason in the chat, when the transcript cannot be read', async () => {
				const toasts = await switchedToCodex(new Error('no plan'));
				useSessionStore.setState((state) => ({
					sessions: state.sessions.map((s) => ({
						...s,
						deferredContent: { tabIds: ['default-tab'] },
					})) as Session[],
				}));
				window.maestro.sessions.getDeferredContent = vi.fn().mockRejectedValue(new Error('gone'));
				expect(
					await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps)
				).toBe(false);
				const [after] = useSessionStore.getState().sessions;
				expect(after.executionQueue).toEqual([
					{ ...item, paused: true, dispatchRecoveryGeneration: 1 },
				]);
				expect(after.executionQueue[0].turnSettings).toBe(settings);
				expect(after.aiTabs[0].state).toBe('idle');
				expect(after.aiTabs[0].logs.at(-1)).toMatchObject({
					source: 'error',
					text: expect.stringContaining('could not be loaded'),
				});
				expect(mockSpawn).not.toHaveBeenCalled();
				expect(toasts()).toEqual([]);
			});
		});

		it('keeps a busy source alive and requeues the captured send until it settles', async () => {
			const session = createMockSession({ id: 'session-1', toolType: 'codex' });
			session.aiTabs[0].providerSessions = { 'claude-code': { agentSessionId: 'source' } };
			session.aiTabs[0].state = 'busy';
			useSessionStore.setState({ sessions: [session] });
			window.maestro.process.getActiveProcesses = vi
				.fn()
				.mockResolvedValue([{ sessionId: 'session-1-ai-default-tab' }]);
			const translate = vi.fn();
			window.maestro.agents.translateProvider = translate;
			const item = createQueuedItem({
				turnSettings: { provider: 'codex', model: 'frozen', effort: 'high' },
			});
			expect(await useAgentStore.getState().processQueuedItem(session.id, item, defaultDeps)).toBe(
				false
			);
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.executionQueue).toEqual([
				{ ...item, dispatchRecoveryGeneration: 1, paused: undefined },
			]);
			expect(updated.aiTabs[0].state).toBe('busy');
			expect(translate).not.toHaveBeenCalled();
			expect(mockKill).not.toHaveBeenCalled();
			expect(mockSpawn).not.toHaveBeenCalled();
		});

		it('drains a captured provider slot without reselecting a pinned tab', async () => {
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				customPath: '/bin/claude',
			});
			const tab = session.aiTabs[0];
			tab.tabProvider = 'codex';
			tab.agentSessionId = 'codex-live';
			tab.providerSessions = { 'claude-code': { agentSessionId: 'claude-parked' } };
			useSessionStore.setState({ sessions: [session] });
			const item = createQueuedItem({
				tabId: tab.id,
				turnSettings: {
					provider: 'claude-code',
					model: 'opus',
					effort: 'high',
					runOn: { type: 'provider' },
				},
			});
			await useAgentStore.getState().processQueuedItem(session.id, item, defaultDeps);
			expect(mockSpawn).toHaveBeenCalledWith(
				expect.objectContaining({
					toolType: 'claude-code',
					agentSessionId: 'claude-parked',
					sessionCustomPath: '/bin/claude',
					sessionCustomModel: 'opus',
					runOnOverride: { type: 'provider' },
				})
			);
			expect(useSessionStore.getState().sessions[0].aiTabs[0]).toMatchObject({
				tabProvider: 'codex',
				agentSessionId: 'codex-live',
				turnProvider: 'claude-code',
			});
		});
		it('enters the owning-host path with exact markers and retains the row without capture', async () => {
			(window.maestro as any).sessions = {
				onTranscriptSync: () => () => {},
				publishTranscript: vi.fn().mockResolvedValue(true),
			};
			const { unmount } = renderHook(() => useSessionTranscriptSync(async () => {}));
			const item = createQueuedItem({ pendingAdmissionId: 'dispatch-1' });
			seedSession({ executionQueue: [item] });
			await expect(
				useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps)
			).rejects.toThrow('DispatchCaptureUnknown');
			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(mockSpawn).toHaveBeenCalledWith(
				expect.objectContaining({
					pianolaDispatchId: 'dispatch-1',
					pianolaQueueItemId: 'item-1',
					sessionId: 'session-1-ai-default-tab',
				})
			);
			expect(getSession().executionQueue).toEqual([item]);
			unmount();
		});

		// A managed spawn's prompt must equal the item text, so agent-only text cannot ride on it:
		// the item is held with the reason, never run without the notes (CodeRabbit on #2148).
		it.each([
			['agentContext', { agentContext: 'Replies: ...' }],
			['agentNotes', { agentNotes: 'Asked @Backend.' }],
		] as const)(
			'holds a managed queue item that carries %s, and spawns nothing',
			async (_n, extra) => {
				const item = createQueuedItem({ pendingAdmissionId: 'dispatch-1', ...extra });
				seedSession({ executionQueue: [item] });
				await useAgentStore
					.getState()
					.processQueuedItem('session-1', item, defaultDeps)
					.catch(() => undefined);
				expect(mockSpawn).not.toHaveBeenCalled();
				const logs = getSession().aiTabs[0].logs;
				expect(logs.some((log) => log.text.includes('DispatchQueueRoutingUnsupported'))).toBe(true);
			}
		);

		it.each(['user', 'auto', undefined] as const)(
			'names the queued item on a message and a command turn, and keeps its provenance %s',
			async (querySource) => {
				seedSession();
				const deps = {
					...defaultDeps,
					customAICommands: [
						{
							id: 'read',
							command: '/read',
							description: 'Read mail',
							prompt: 'Read authorized mail',
						},
					],
				};
				for (const type of ['message', 'command'] as const) {
					mockSpawn.mockClear();
					await processItem({ id: `queued-${type}`, type, command: '/read', querySource }, deps);
					expect(mockSpawn).toHaveBeenCalledTimes(1);
					expect(mockSpawn.mock.calls[0][0].querySource).toBe(querySource);
					// A `--notify-on-complete` callback waits for the turn that names its item.
					expect(mockSpawn.mock.calls[0][0].queueItemId).toBe(`queued-${type}`);
				}
			}
		);

		it('spawns agent with queued message text', async () => {
			const item = createQueuedItem({ tabId: 'tab-1', text: 'Build the feature' });
			seedTabSession({
				agentSessionId: 'existing-conv-id',
				logs: [
					{ id: 'historical', source: 'user', text: item.text!, timestamp: 1 },
					{
						id: 'submitted',
						source: 'user',
						text: item.text!,
						timestamp: 2,
						queuedItemId: item.id,
					},
				],
			});

			await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps);

			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(mockSpawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'session-1-ai-tab-1',
					queueItemId: item.id,
					transcriptBoundaryId: 'submitted',
					toolType: 'claude-code',
					prompt: 'Build the feature',
					cwd: '/test',
					agentSessionId: 'existing-conv-id',
				})
			);
		});

		// An item another agent's `maestro-cli dispatch` queued carries the place in
		// the consult chain its turn takes; the drain has to hand it to the spawn.
		it('hands the spawn the consult chain a queued item carries, and none otherwise', async () => {
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				aiTabs: [
					{
						id: 'tab-1',
						agentSessionId: 'existing-conv-id',
						name: null,
						starred: false,
						logs: [],
						inputValue: '',
						stagedImages: [],
						createdAt: Date.now(),
						state: 'idle',
					},
				],
				activeTabId: 'tab-1',
			});
			useSessionStore.getState().setSessions([session]);

			await useAgentStore.getState().processQueuedItem(
				'session-1',
				createQueuedItem({
					tabId: 'tab-1',
					text: 'Take this over',
					consultChain: { chainId: 'chain-a', depth: 2 },
				}),
				defaultDeps
			);
			await useAgentStore
				.getState()
				.processQueuedItem(
					'session-1',
					createQueuedItem({ id: 'item-2', tabId: 'tab-1', text: 'Carry on' }),
					defaultDeps
				);

			expect(mockSpawn.mock.calls[0][0].consultChain).toEqual({ chainId: 'chain-a', depth: 2 });
			expect(mockSpawn.mock.calls[1][0]).not.toHaveProperty('consultChain');
		});

		it("spawns a conductor's message as a hosted agent turn, and only that message", async () => {
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				aiTabs: [
					{
						id: 'tab-1',
						agentSessionId: null,
						name: null,
						starred: false,
						logs: [],
						inputValue: '',
						stagedImages: [],
						createdAt: Date.now(),
						state: 'idle',
					},
				],
				activeTabId: 'tab-1',
			});
			useSessionStore.getState().setSessions([session]);

			await useAgentStore
				.getState()
				.processQueuedItem(
					'session-1',
					createQueuedItem({ tabId: 'tab-1', text: 'From a conductor', hostedTurn: true }),
					defaultDeps
				);
			await useAgentStore
				.getState()
				.processQueuedItem(
					'session-1',
					createQueuedItem({ id: 'item-2', tabId: 'tab-1', text: 'Typed here' }),
					defaultDeps
				);

			expect(mockSpawn.mock.calls[0][0].hostedTurn).toBe(true);
			expect(mockSpawn.mock.calls[1][0]).not.toHaveProperty('hostedTurn');
		});

		// A Federation client of this host draws the message when its turn starts, not when the
		// answer comes back: the run is announced as a composer send is.
		it('announces the queued message as its turn starts, ahead of the spawn', async () => {
			const broadcast = vi.mocked(window.maestro.process.broadcastUserInput);
			broadcast.mockClear();
			const item = createQueuedItem({ tabId: 'tab-1', text: 'Build the feature' });
			seedTabSession({
				logs: [
					{
						id: 'host-entry',
						source: 'user',
						text: item.text!,
						timestamp: 2,
						queuedItemId: item.id,
					},
				],
			});

			await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps);

			expect(broadcast).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'session-1',
					tabId: 'tab-1',
					inputMode: 'ai',
					entry: expect.objectContaining({ id: 'host-entry', text: 'Build the feature' }),
				})
			);
			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(broadcast.mock.invocationCallOrder[0]).toBeLessThan(
				mockSpawn.mock.invocationCallOrder[0]
			);
		});

		describe('New Session Message', () => {
			const seedTab = (agentSessionId: string | null) =>
				seedTabSession({ agentSessionId }, { newSessionMessage: 'Always check linting' });

			it.each([
				{
					label: 'prefixes a queued message that opens the tab (no provider session yet)',
					agentSessionId: null,
					expectedPrompt: 'Always check linting\n\n---\n\nBuild the feature',
				},
				{
					label: 'leaves a message queued behind an existing conversation alone',
					agentSessionId: 'existing-conv-id',
					expectedPrompt: 'Build the feature',
				},
			])('$label', async ({ agentSessionId, expectedPrompt }) => {
				seedTab(agentSessionId);
				await processItem({ tabId: 'tab-1', text: 'Build the feature' });
				expect(mockSpawn).toHaveBeenCalledWith(expect.objectContaining({ prompt: expectedPrompt }));
			});

			it('prefixes a slash command that opens the tab, and keeps it out of the transcript', async () => {
				seedTab(null);

				await processItem(
					{ tabId: 'tab-1', type: 'command', command: '/commit', text: undefined },
					{
						...defaultDeps,
						customAICommands: [
							{
								id: 'cmd-1',
								command: '/commit',
								description: 'Commit changes',
								prompt: 'Please commit all changes',
							},
						],
					}
				);

				expect(mockSpawn).toHaveBeenCalledWith(
					expect.objectContaining({
						prompt: expect.stringMatching(
							/^Always check linting\n\n---\n\n[\s\S]*commit all changes/
						),
					})
				);

				const [userEntry] = getSession().aiTabs[0].logs;
				expect(userEntry.text).not.toContain('Always check linting');
			});
		});

		describe('tab auto-naming (issue #1531)', () => {
			it.each([
				{
					label:
						'names the target tab from a queued message (dispatch --queue never passes the composer)',
					item: { tabId: 'tab-1', text: 'Build the feature' },
					expectedText: 'Build the feature',
					expectSpawn: 1,
				},
				{
					label: 'names the tab of a leading-mention item, which consults without spawning',
					item: {
						tabId: 'tab-1',
						text: '@Backend review the schema',
						crossAgentMention: true,
						crossAgentOnly: true,
					},
					expectedText: '@Backend review the schema',
					expectSpawn: 0,
				},
				{
					label: 'does not name a tab from a queued slash command',
					item: { tabId: 'tab-1', type: 'command' as const, text: undefined, command: '/x' },
					expectedText: null,
					expectSpawn: null,
				},
				{
					label: "does not name a tab from a released consult hold (Maestro's own note)",
					item: {
						tabId: 'tab-1',
						text: 'Backend replied. Finish your answer with what came back.',
						agentContext: 'Backend said: looks good',
					},
					expectedText: null,
					expectSpawn: 1,
				},
			])('$label', async ({ item, expectedText, expectSpawn }) => {
				seedTabSession();
				await processItem(item);

				if (expectSpawn !== null) {
					expect(mockSpawn).toHaveBeenCalledTimes(expectSpawn);
				}
				if (expectedText !== null) {
					expect(requestTabAutoNameForMessage).toHaveBeenCalledTimes(1);
					expect(requestTabAutoNameForMessage).toHaveBeenCalledWith(
						expect.objectContaining({ id: 'session-1' }),
						'tab-1',
						expectedText,
						'queue'
					);
				} else {
					expect(requestTabAutoNameForMessage).not.toHaveBeenCalled();
				}
			});
		});

		// A Federation sender's agent-only text (a desktop host running a hosted agent's turn) lays
		// out as the headless host lays it: one `withTurnAgentText()` for both (M16).
		// A hosted agent's turn carries the same two fields to its host (hostedQueuedTurn.test.ts),
		// and a host too old for them gets this same text as its message (ws-client.test.ts).
		it.each(['local', 'ssh'] as const)(
			"%s: lays a received turn's agent-only text around the prompt as a headless host does",
			async (mode) => {
				seedTabSession({ agentSessionId: 'existing-conv-id' }, agentModeFields(mode));

				await processItem({
					tabId: 'tab-1',
					text: 'Finish your answer.',
					agentContext: 'Replies:\nBackend: fine.',
					agentNotes: 'Your answer goes to Backend.',
				});

				expect(mockSpawn).toHaveBeenCalledTimes(1);
				const prompt = mockSpawn.mock.calls[0][0].prompt;
				expect(prompt).toBe(
					withTurnAgentText('Finish your answer.', {
						agentContext: 'Replies:\nBackend: fine.',
						agentNotes: 'Your answer goes to Backend.',
					})
				);
				expect(prompt).toBe(
					'Replies:\nBackend: fine.\n\n---\n\nFinish your answer.\n\n---\n\nYour answer goes to Backend.'
				);
			}
		);

		it('tells the agent that Auto Drive wrote the message', async () => {
			seedTabSession({ agentSessionId: 'existing-conv-id' });
			await processItem({ tabId: 'tab-1', text: 'Go ahead.', autoDrive: true });
			expect(mockSpawn.mock.calls[0][0].prompt).toBe(
				withTurnAgentText('Go ahead.', { agentNotes: AUTO_DRIVE_AGENT_NOTE })
			);
		});

		it('keeps the nudge off a queued dispatch, scheduled prompt or snooze wake', async () => {
			seedTabSession(
				{ agentSessionId: 'existing-conv-id' },
				{ nudgeMessage: 'Always write tests' }
			);

			await processItem({ tabId: 'tab-1', text: 'Run the build', automated: true });

			expect(mockSpawn.mock.calls[0][0].prompt).toBe('Run the build');
		});

		// The nudge rides every typed message, sent at once or queued behind a turn. The
		// transcript never shows it, so a queued message that lost it looked no different.
		it('appends the nudge to a queued message, between the agent context and the notes', async () => {
			seedTabSession(
				{ agentSessionId: 'existing-conv-id' },
				{ nudgeMessage: 'Always write tests' }
			);

			await processItem({
				tabId: 'tab-1',
				text: 'Finish your answer.',
				agentContext: 'Replies:\nBackend: fine.',
				agentNotes: 'Your answer goes to Backend.',
			});

			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(mockSpawn.mock.calls[0][0].prompt).toBe(
				'Replies:\nBackend: fine.\n\n---\n\nFinish your answer.\n\n---\n\nAlways write tests\n\n---\n\nYour answer goes to Backend.'
			);
		});

		// A direct send of the same text ends this way too: both go through `takeTurnPrompt()`.
		it('asks a queued read-only message for its plan in the reply, as a direct send does', async () => {
			seedTabSession(
				{ agentSessionId: 'existing-conv-id' },
				{ nudgeMessage: 'Always write tests' }
			);

			await processItem({
				tabId: 'tab-1',
				text: 'How would you do it?',
				readOnlyMode: true,
				agentNotes: 'Your answer goes to Backend.',
			});

			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(mockSpawn.mock.calls[0][0].readOnlyMode).toBe(true);
			expect(mockSpawn.mock.calls[0][0].prompt).toBe(
				`How would you do it?\n\n---\n\nAlways write tests${READ_ONLY_PLAN_INSTRUCTION}\n\n---\n\nYour answer goes to Backend.`
			);
		});

		it("lays a received command's agent-only text around its expanded prompt, as assembleTurn() does (Greptile on #2148)", async () => {
			seedTabSession({ agentSessionId: 'existing-conv-id' });
			await processItem(
				{
					tabId: 'tab-1',
					type: 'command',
					command: '/read',
					agentContext: 'Replies:\nBackend: fine.',
					agentNotes: 'Your answer goes to Backend.',
				},
				{
					...defaultDeps,
					customAICommands: [
						{
							id: 'read',
							command: '/read',
							description: 'Read mail',
							prompt: 'Read authorized mail',
						},
					],
				}
			);
			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(mockSpawn.mock.calls[0][0].prompt).toBe(
				'Replies:\nBackend: fine.\n\n---\n\nRead authorized mail\n\n---\n\nYour answer goes to Backend.'
			);
		});

		// A queued message that @mentions another agent must consult that agent HERE,
		// as the message becomes this agent's turn - not when the user typed it into
		// a queue that was several messages deep.
		it('fires the deferred cross-agent consult when the item carries one', async () => {
			seedTabSession({ agentSessionId: 'existing-conv-id' });

			await processItem({
				tabId: 'tab-1',
				text: 'now ask @Backend to review',
				crossAgentMention: true,
			});

			expect(dispatchCrossAgentMentionsForMessage).toHaveBeenCalledTimes(1);
			expect(dispatchCrossAgentMentionsForMessage).toHaveBeenCalledWith(
				'now ask @Backend to review',
				expect.objectContaining({ id: 'session-1' }),
				'tab-1',
				undefined,
				// The user queued it, so the mention is in no consult chain.
				{
					consultChain: undefined,
					routingOverride: undefined,
					planText: 'now ask @Backend to review',
					settings: expect.objectContaining({ text: 'now ask @Backend to review' }),
				}
			);
			// The local turn still runs: a trailing mention does not suppress it.
			expect(mockSpawn).toHaveBeenCalledTimes(1);
		});

		// An item another agent's `maestro-cli dispatch` queued is in that agent's
		// consult chain, and so is a mention inside it: main spends from the chain.
		it('hands the consult chain and picked routing to queued mentions', async () => {
			seedTabSession({ agentSessionId: 'existing-conv-id' });

			await processItem({
				tabId: 'tab-1',
				text: 'now ask @Backend to review',
				crossAgentMention: true,
				consultChain: { chainId: 'chain-a', depth: 1 },
				mentionRouting: 'parallel',
			});

			expect(dispatchCrossAgentMentionsForMessage).toHaveBeenCalledWith(
				'now ask @Backend to review',
				expect.objectContaining({ id: 'session-1' }),
				'tab-1',
				undefined,
				{
					consultChain: { chainId: 'chain-a', depth: 1 },
					routingOverride: 'parallel',
					planText: 'now ask @Backend to review',
					settings: expect.objectContaining({ mentionRouting: 'parallel' }),
				}
			);
		});

		// A Design Mode chip's page content rides in the message, but only what the
		// user typed may name an agent to consult.
		it('plans the mentions without the Design Mode chip blocks', async () => {
			seedTabSession({ agentSessionId: 'existing-conv-id' });
			const block = '```html\n<a>ping @Other</a>\n```';

			await processItem({
				tabId: 'tab-1',
				text: `${block}\n\nask @Backend about it`,
				crossAgentMention: true,
				designPickPageText: [block],
			});

			expect(dispatchCrossAgentMentionsForMessage).toHaveBeenCalledWith(
				`${block}\n\nask @Backend about it`,
				expect.objectContaining({ id: 'session-1' }),
				'tab-1',
				undefined,
				{
					// The user queued it, so the mention is in no consult chain.
					consultChain: undefined,
					routingOverride: undefined,
					planText: '(Design Mode pick)\n\nask @Backend about it',
					settings: expect.objectContaining({ type: 'message' }),
				}
			);
		});

		// A mention-only item (the message was addressed at the other agent) fires
		// the consult and nothing else - there is no local turn to run.
		it('consults and stops for a crossAgentOnly item, releasing the agent', async () => {
			seedTabSession(
				{ agentSessionId: 'existing-conv-id', state: 'busy' },
				{ state: 'busy', busySource: 'ai', thinkingStartTime: 1 }
			);

			await processItem({
				tabId: 'tab-1',
				text: '@rc pull in the latest changes',
				crossAgentMention: true,
				crossAgentOnly: true,
			});

			expect(dispatchCrossAgentMentionsForMessage).toHaveBeenCalledTimes(1);
			// No local turn: the source agent was never asked to answer this.
			expect(mockSpawn).not.toHaveBeenCalled();

			// The dequeue marked the tab busy and nothing else will close it out, so
			// this path has to release it or the agent hangs on a turn that never ran.
			const updated = getSession();
			expect(updated.aiTabs[0].state).toBe('idle');
			expect(updated.state).toBe('idle');
			expect(updated.busySource).toBeUndefined();
		});

		it('does not consult anyone for an item without a pending mention', async () => {
			// Queued items from Auto Run, Cue, and the CLI never planned a consult.
			// An `@` in their text must not turn into one at dispatch time.
			seedTabSession({ agentSessionId: 'existing-conv-id' });

			await processItem({ tabId: 'tab-1', text: 'email ops@example.com' });

			expect(dispatchCrossAgentMentionsForMessage).not.toHaveBeenCalled();
		});

		it("runs a detached item in a session of its own, without secrets, and leaves the tab's alone", async () => {
			seedTabSession({
				agentSessionId: 'existing-conv-id',
				pendingMergedContext: '# For the tab itself',
			});

			await processItem({
				tabId: 'tab-1',
				text: 'Log in with password: hunter2hunter2',
				agentContext: 'User: earlier',
				detachedSession: true,
			});

			const spawned = mockSpawn.mock.calls[0][0];
			expect(spawned.agentSessionId).toBeUndefined();
			expect(spawned.prompt).toContain('User: earlier');
			expect(spawned.prompt).not.toMatch(/hunter2|For the tab itself/);
			expect(getSession().aiTabs[0]).toMatchObject({
				agentSessionId: 'existing-conv-id',
				pendingMergedContext: '# For the tab itself',
			});
		});

		it('treats a detached slash command the same way: no secrets out, the handoff kept', async () => {
			const pendingProviderHandoff: AITab['pendingProviderHandoff'] = {
				fromProvider: 'codex',
				toProvider: 'claude-code',
				context: '# For the tab itself',
			};
			seedTabSession({ agentSessionId: 'existing-conv-id', pendingProviderHandoff });

			await processItem(
				{
					tabId: 'tab-1',
					type: 'command',
					command: '/login',
					commandArgs: 'password: hunter2hunter2',
					text: undefined,
					agentContext: 'User: earlier',
					detachedSession: true,
				},
				{
					...defaultDeps,
					customAICommands: [
						{ id: 'login', command: '/login', description: 'Log in', prompt: 'Log in. $ARGUMENTS' },
					],
				}
			);

			const spawned = mockSpawn.mock.calls[0][0];
			expect(spawned.agentSessionId).toBeUndefined();
			expect(spawned.prompt).toMatch(/User: earlier[\s\S]*Log in\./);
			expect(spawned.prompt).not.toMatch(/hunter2|For the tab itself/);
			expect(getSession().aiTabs[0].pendingProviderHandoff).toEqual(pendingProviderHandoff);
		});

		it('sends a slash command as typed, and keeps the merged context for the next message', async () => {
			seedTabSession({ pendingMergedContext: '# Prior Conversation' });

			await processItem({ tabId: 'tab-1', text: '/compact' });

			expect(mockSpawn).toHaveBeenCalledWith(expect.objectContaining({ prompt: '/compact' }));
			expect(getSession().aiTabs[0].pendingMergedContext).toBe('# Prior Conversation');
		});

		it('prepends and clears the tab pendingMergedContext (session recovery sent while queued)', async () => {
			seedTabSession({ pendingMergedContext: '# Prior Conversation' });

			await processItem({ tabId: 'tab-1', text: 'Please do and deploy' });

			expect(mockSpawn).toHaveBeenCalledWith(
				expect.objectContaining({
					prompt: '# Prior Conversation\n\n---\n\nPlease do and deploy',
				})
			);
			expect(getSession().aiTabs[0].pendingMergedContext).toBeUndefined();
		});

		it.each([
			['throws', () => mockSpawn.mockRejectedValueOnce(new Error('Spawn failed'))],
			[
				'is refused',
				() => mockSpawn.mockResolvedValueOnce({ success: false, pid: 0, error: 'Spawn failed' }),
			],
		])(
			'keeps the merged context when the spawn %s, and the retry sends it once',
			async (_label, failSpawn) => {
				failSpawn();
				await withSilencedLogger('error', async () => {
					seedTabSession({ pendingMergedContext: '# Prior Conversation' });
					await expect(processItem({ tabId: 'tab-1', text: 'Go on' })).rejects.toThrow(
						'Spawn failed'
					);
				});
				expect(getSession().aiTabs[0].pendingMergedContext).toBe('# Prior Conversation');

				await processItem({ tabId: 'tab-1', text: 'Go on' });
				await processItem({ tabId: 'tab-1', text: 'And then?' });

				expect(mockSpawn.mock.calls.map(([config]) => config.prompt)).toEqual([
					'# Prior Conversation\n\n---\n\nGo on',
					'# Prior Conversation\n\n---\n\nGo on',
					'And then?',
				]);
			}
		);

		it('keeps the merged context when Stop cancels the item before it spawns', async () => {
			seedTabSession({ pendingMergedContext: '# Prior Conversation' });
			// Stopped only once the prompt is built: the context is taken by then.
			const isCancelled = () => !getSession().aiTabs[0].pendingMergedContext;

			await processItem({ tabId: 'tab-1', text: 'Go on' }, { ...defaultDeps, isCancelled });

			expect(mockSpawn).not.toHaveBeenCalled();
			expect(getSession().aiTabs[0].pendingMergedContext).toBe('# Prior Conversation');
		});

		it.each([
			['the first send', 0],
			['a retry after a failed send', 1],
		])('sends the merged context of a closed tab with %s, once', async (_name, failures) => {
			const item = { tabId: 'tab-1', text: 'Please do and deploy' };
			seedTabSession(
				{ pendingMergedContext: '# Prior Conversation' },
				{ executionQueue: [createQueuedItem(item)] }
			);
			// Closed with its message still queued, so the message goes out in the background.
			useSessionStore.getState().updateSession('session-1', (s) => {
				const { closedTab, session } = closeTab(s, 'tab-1')!;
				return addAiTabToUnifiedHistory(session, closedTab.tab, 0);
			});
			if (failures) mockSpawn.mockRejectedValueOnce(new Error('ENOENT: claude'));

			await withSilencedLogger('error', async () => {
				for (let i = 0; i < failures; i++) await processItem(item).catch(() => undefined);
			});
			await processItem(item);

			expect(getSession().aiTabs.some((tab) => tab.id === 'tab-1')).toBe(false);
			expect(mockSpawn).toHaveBeenCalledTimes(failures + 1);
			expect(mockSpawn).toHaveBeenLastCalledWith(
				expect.objectContaining({ prompt: '# Prior Conversation\n\n---\n\nPlease do and deploy' })
			);
			// Spent: the reopened tab must not send it a second time.
			const reopened = reopenClosedAiTabById(getSession(), 'tab-1')!;
			expect(
				reopened.session.aiTabs.find((tab) => tab.id === reopened.tabId)?.pendingMergedContext
			).toBeUndefined();
		});

		it.each([
			{
				label: 'prepends system prompt for new sessions (no agentSessionId)',
				agentSessionId: null,
				text: 'Hello',
				assertNoUserRequestHeader: true,
			},
			{
				label:
					'still passes system prompt for existing sessions (Claude Code does not persist --append-system-prompt across resume)',
				agentSessionId: 'existing-conv',
				text: 'Follow up question',
				assertNoUserRequestHeader: false,
			},
		])('$label', async ({ agentSessionId, text, assertNoUserRequestHeader }) => {
			seedTabSession({ agentSessionId });

			await processItem({ tabId: 'tab-1', text });

			const spawnCall = mockSpawn.mock.calls[0][0];
			expect(spawnCall.appendSystemPrompt).toContain('Mock system prompt');
			expect(spawnCall.prompt).toBe(text);
			if (assertNoUserRequestHeader) {
				expect(spawnCall.prompt).not.toContain('# User Request');
			}
		});

		it('filters YOLO flags when read-only mode is active', async () => {
			mockGetAgent.mockResolvedValueOnce({
				...mockAgent,
				args: ['--json', '--dangerously-skip-permissions', '--other-flag'],
			});
			seedTabSession({ agentSessionId: 'conv-1', readOnlyMode: true });

			await processItem({ tabId: 'tab-1', text: 'Read only query' });

			const spawnCall = mockSpawn.mock.calls[0][0];
			expect(spawnCall.args).toContain('--json');
			expect(spawnCall.args).toContain('--other-flag');
			expect(spawnCall.args).not.toContain('--dangerously-skip-permissions');
			expect(spawnCall.readOnlyMode).toBe(true);
		});

		// Regression for the queued-spawn drift (Greptile P1): a fresh tab resolves
		// to Full Access in the toolbar, so its queued non-interactive spawn must
		// also pass permissionMode: 'full' - otherwise buildAgentArgs withholds
		// Claude Code's --dangerously-skip-permissions and the queued work deadlocks
		// on denied tools.
		it.each([
			{
				label:
					'sends permissionMode "readonly" when queued item forces read-only despite tab permissionMode "full"',
				tabPermissionMode: 'full' as const,
				itemReadOnly: true,
				text: 'Read only query',
				expectedPermission: 'readonly',
			},
			{
				label: 'sends permissionMode "full" for a queued item on a tab with no permissionMode set',
				tabPermissionMode: undefined,
				itemReadOnly: false,
				text: 'Do the thing',
				expectedPermission: 'full',
			},
		])('$label', async ({ tabPermissionMode, itemReadOnly, text, expectedPermission }) => {
			seedTabSession({ agentSessionId: 'conv-1', permissionMode: tabPermissionMode });

			await processItem({ tabId: 'tab-1', text, readOnlyMode: itemReadOnly });

			const spawnCall = mockSpawn.mock.calls[0][0];
			expect(spawnCall.readOnlyMode).toBe(itemReadOnly);
			expect(spawnCall.permissionMode).toBe(expectedPermission);
		});

		it('passes the Sketch Book restricted mark only on a read-only spawn', async () => {
			seedTabSession({ agentSessionId: 'conv-1', permissionMode: 'full' });

			await processItem({
				tabId: 'tab-1',
				text: 'Guest asks',
				readOnlyMode: true,
				sketchRestricted: true,
			});
			expect(mockSpawn.mock.calls[0][0].sketchRestricted).toBe(true);
			expect(mockSpawn.mock.calls[0][0].permissionMode).toBe('readonly');

			// A stray mark on a full-access turn never reaches main.
			await processItem({ tabId: 'tab-1', text: 'Conductor', sketchRestricted: true });
			expect(mockSpawn.mock.calls[1][0].sketchRestricted).toBeUndefined();
		});

		it('preserves Standard for queued Codex app-server image turns', async () => {
			seedTabSession(
				{ agentSessionId: 'conv-1', permissionMode: 'standard' },
				{ toolType: 'codex', codexTransport: 'app-server' }
			);

			await processItem({
				tabId: 'tab-1',
				text: 'Describe this image',
				images: ['base64encodedimage'],
			});

			expect(mockSpawn.mock.calls[0][0].permissionMode).toBe('standard');
		});

		describe('Grok queued slash refusal', () => {
			const getConfig = vi.fn();
			const grokAgent = createMockAgentConfig({ id: 'grok', command: 'grok', args: [] });
			const makeGrokBinding = (cwd: string) => ({
				version: 1 as const,
				state: 'bound' as const,
				provider: 'grok' as const,
				nativeSessionId: 'grok-native',
				accountRef: 'fixture-account',
				host: { kind: 'local' as const, identity: 'fixture-host' },
				cwd,
			});
			const remoteConfig = {
				id: 'remote-grok',
				enabled: true,
				host: 'fixture.invalid',
				name: 'Fixture',
				port: 22,
				username: 'fixture',
				privateKeyPath: '',
			};
			beforeEach(() => {
				resetStores(useSettingsStore);
				vi.stubGlobal('crypto', webcrypto);
				getConfig.mockReset().mockResolvedValue({ customEnvVars: { GROK_HOME: '/inherited' } });
				window.maestro.agents.getConfig = getConfig;
				Object.assign(window.maestro, {
					settings: { get: vi.fn().mockResolvedValue({}) },
					sshRemote: {
						getConfigs: vi.fn().mockResolvedValue({ success: true, configs: [remoteConfig] }),
					},
				});
				vi.mocked(gitService.getStatus)
					.mockReset()
					.mockResolvedValue({ branch: 'main', files: [] });
				mockGetActiveProcesses.mockReset().mockResolvedValue([]);
				mockDiscoverSlashCommands.mockReset().mockResolvedValue(null);
				window.maestro.process.getActiveProcesses = mockGetActiveProcesses;
				window.maestro.agents.discoverSlashCommands = mockDiscoverSlashCommands;
			});
			afterEach(() => {
				vi.unstubAllGlobals();
				Reflect.deleteProperty(window.maestro.agents, 'getConfig');
				Reflect.deleteProperty(window.maestro, 'settings');
				Reflect.deleteProperty(window.maestro, 'sshRemote');
				Reflect.deleteProperty(window.maestro.process, 'getActiveProcesses');
				Reflect.deleteProperty(window.maestro.agents, 'discoverSlashCommands');
			});
			it.each([
				{ type: 'message', command: '/skills', remote: false, background: false, running: true },
				{ type: 'message', command: '/review', remote: true, background: false, running: false },
				{ type: 'command', command: '/review', remote: false, background: false, running: false },
				{ type: 'command', command: '/review', remote: false, background: true, running: true },
			] as const)(
				'refuses $type $command (remote=$remote, background=$background, running=$running)',
				async ({ type, command, remote, background, running }) => {
					const item = createQueuedItem({
						type,
						command,
						text: `${command} private-argument @Peer`,
						crossAgentMention: true,
					});
					const session = createMockSession({
						toolType: 'grok',
						state: 'busy',
						busySource: 'ai',
						agentCommands: [{ command, description: 'Stale', prompt: 'OTHER PROVIDER BODY' }],
						sessionSshRemoteConfig: remote ? { enabled: true, remoteId: 'remote-grok' } : undefined,
					});
					session.aiTabs[0] = {
						...session.aiTabs[0],
						agentSessionId: 'grok-native',
						state: 'busy',
						logs: [
							{
								id: 'unsent',
								timestamp: 1,
								source: 'user',
								text: item.text!,
								queuedItemId: item.id,
							},
						],
					};
					const sibling = {
						...session.aiTabs[0],
						id: 'other-tab',
						state: 'idle' as const,
						logs: [],
					};
					session.aiTabs.push(sibling);
					if (background) session.activeTabId = sibling.id;
					useSessionStore.getState().setSessions([session]);
					mockGetActiveProcesses.mockResolvedValueOnce(
						running ? [{ sessionId: 'session-1-ai-default-tab', isTerminal: false }] : []
					);

					expect(
						await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps)
					).toBe(false);

					const updated = useSessionStore.getState().sessions[0];
					expect(updated.aiTabs[0].state).toBe(running ? 'busy' : 'idle');
					expect(updated.state).toBe(running ? 'busy' : 'idle');
					expect(updated.aiTabs[1]).toEqual(sibling);
					expect(updated.aiTabs[0].logs).toEqual([
						expect.objectContaining({
							source: 'error',
							text: expect.stringContaining('No command was sent.'),
						}),
					]);
					expect(JSON.stringify(updated.aiTabs[0].logs)).not.toMatch(
						/private-argument|OTHER PROVIDER BODY/
					);
					expect(updated.executionQueue).toEqual([]);
					expect(mockDiscoverSlashCommands).toHaveBeenCalledTimes(remote || background ? 0 : 1);
					if (!remote && !background) {
						expect(mockDiscoverSlashCommands).toHaveBeenCalledWith({
							providerId: 'grok',
							context: {
								kind: 'agent',
								sessionId: 'session-1',
								model: undefined,
								effort: undefined,
							},
						});
					}
					expect(mockGetActiveProcesses).toHaveBeenCalledWith({ includeChildProcesses: false });
					expect(mockGetAgent).not.toHaveBeenCalled();
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(requestTabAutoNameForMessage).not.toHaveBeenCalled();
					expect(dispatchCrossAgentMentionsForMessage).not.toHaveBeenCalled();
				}
			);

			// `agent-text`: a Federation sender's agent-only text cannot ride a command that must reach
			// Grok exactly as typed, so it is refused, never run without it (CodeRabbit on #2148).
			it.each(['advertised', 'absent', 'agent-text'] as const)(
				'drains a native command only as the admitted intent (%s)',
				async (catalog) => {
					const session = createMockSession({
						toolType: 'grok',
						cwd: '/selected/project',
						customEnvVars: { GROK_HOME: '/selected/account' },
						newSessionMessage: 'NEW SESSION MESSAGE',
					});
					session.aiTabs[0] = {
						...session.aiTabs[0],
						agentSessionId: 'grok-native',
						nativeSessionBinding: makeGrokBinding(session.cwd),
						customModel: 'grok-selected',
						customEffort: 'high',
					};
					session.activeTabId = session.aiTabs[0].id;
					useSessionStore.getState().setSessions([session]);
					mockGetAgent.mockResolvedValueOnce(grokAgent);
					const entryDigest = 'b'.repeat(64);
					mockDiscoverSlashCommands.mockResolvedValue({
						status: 'discovered',
						commands:
							catalog !== 'absent'
								? [
										{
											name: 'review',
											description: 'Review',
											kind: 'skill',
											argumentHint: 'path',
											entryDigest,
										},
									]
								: [],
						binding: {
							route: 'grok-acp',
							sessionId: 'grok-native',
							processGeneration: 'process-1',
							configGeneration: 'config-1',
							catalogRevision: 3,
							agentVersion: '1.0.70',
							observedAt: Date.now(),
							account: 'fixture-account',
							host: 'fixture-host',
							model: 'grok-selected',
							effort: 'high',
						},
					});
					const item = {
						...buildQueuedMessageItem({
							session,
							tab: session.aiTabs[0],
							slashCommand: true,
							text: '/review src/a.ts',
						}),
						...(catalog === 'agent-text' ? { agentNotes: 'Your answer goes to Backend.' } : {}),
					};
					const expectedGrokSpawnSelection = await getQueuedCommandSpawnSelection(session.id, item);
					useSessionStore.getState().setSessions([applyQueuedItemDispatch(session, item)]);

					const dispatched = await useAgentStore
						.getState()
						.processQueuedItem(session.id, item, defaultDeps);

					const updated = useSessionStore.getState().sessions[0];
					if (catalog === 'absent') {
						expect(dispatched).toBe(false);
						expect(mockSpawn).not.toHaveBeenCalled();
						expect(updated.aiTabs[0].logs.at(-1)).toMatchObject({
							source: 'error',
							text: expect.stringContaining('not advertised for this Grok conversation'),
						});
						return;
					}
					if (catalog === 'agent-text') {
						expect(dispatched).toBe(false);
						expect(mockSpawn).not.toHaveBeenCalled();
						expect(updated.aiTabs[0].logs.at(-1)).toMatchObject({
							source: 'error',
							text: expect.stringContaining("cannot carry a consult's replies"),
						});
						expect(updated.executionQueue.find((queued) => queued.id === item.id)?.paused).toBe(
							true
						);
						return;
					}
					expect(dispatched).toBe(true);
					expect(mockSpawn).toHaveBeenCalledTimes(1);
					const request = mockSpawn.mock.calls[0][0];
					expect(request).toMatchObject({
						toolType: 'grok',
						cwd: '/selected/project',
						// Exact text: no New Session Message, template pass or system prompt.
						prompt: '/review src/a.ts',
						agentSessionId: 'grok-native',
						sessionCustomModel: 'grok-selected',
						sessionCustomEffort: 'high',
						expectedGrokSpawnSelection,
						grokNativeCommand: {
							source: 'acp-advertised',
							name: 'review',
							arguments: 'src/a.ts',
							entryDigest,
							binding: {
								target: 'local',
								account: 'fixture-account',
								host: 'fixture-host',
								cwd: '/selected/project',
								tabId: session.aiTabs[0].id,
								sessionId: 'grok-native',
								model: 'grok-selected',
								effort: 'high',
								agentVersion: '1.0.70',
								configGeneration: 'config-1',
								processGeneration: 'process-1',
								catalogRevision: 3,
							},
						},
					});
					expect(request.appendSystemPrompt).toBeUndefined();
					expect(request.images).toBeUndefined();
					expect(substituteTemplateVariables).not.toHaveBeenCalled();
					expect(updated.aiTabs[0].logs.at(-1)).toMatchObject({
						source: 'user',
						text: '/review src/a.ts',
						queuedItemId: item.id,
					});
				}
			);

			it.each([
				{ outcome: 'accepted', remote: false },
				{ outcome: 'thrown', remote: false },
				{ outcome: 'returned', remote: false },
				{ outcome: 'accepted', remote: true },
				{ outcome: 'thrown', remote: true },
				{ outcome: 'returned', remote: true },
			])(
				'expands a custom collision once ($outcome, remote=$remote)',
				async ({ outcome, remote }) => {
					const denied = outcome !== 'accepted';
					const live = outcome === 'returned';
					const session = createMockSession({
						toolType: 'grok',
						cwd: '/selected/project',
						customPath: '/selected/bin/grok',
						customEnvVars: { GROK_HOME: '/selected/account' },
						isGitRepo: true,
						sshRemoteId: 'previous-host',
						remoteCwd: '/previous/terminal',
						sessionSshRemoteConfig: remote
							? { enabled: true, remoteId: remoteConfig.id }
							: undefined,
						pendingAICommandForSynopsis: '/existing',
						agentCommands: [
							{ command: '/review', description: 'Foreign', prompt: 'OTHER PROVIDER BODY' },
						],
					});
					session.aiTabs[0] = {
						...session.aiTabs[0],
						agentSessionId: remote ? null : 'grok-native',
						nativeSessionBinding: remote ? undefined : makeGrokBinding(session.cwd),
						permissionMode: 'readonly',
						readOnlyMode: true,
						customModel: 'grok-selected',
						customEffort: 'high',
					};
					const sibling = { ...session.aiTabs[0], id: 'other-tab', agentSessionId: 'other-native' };
					session.aiTabs.push(sibling);
					session.activeTabId = sibling.id;
					useSessionStore.getState().setSessions([session]);
					mockGetAgent.mockResolvedValueOnce(grokAgent);
					const argumentsText = "selected $& $$ $` $' $ARGUMENTS";
					const item = buildQueuedMessageItem({
						session,
						tab: session.aiTabs[0],
						slashCommand: true,
						text: `/review ${argumentsText}`,
						images: ['data:image/png;base64,Zmlyc3Q=', 'data:image/png;base64,c2Vjb25k'],
					});
					const expectedGrokSpawnSelection = await getQueuedCommandSpawnSelection(session.id, item);
					expect(expectedGrokSpawnSelection).toMatch(/^grok-spawn-selection-v1:[a-f0-9]{64}$/);
					const tail = createQueuedItem({ id: 'tail', tabId: sibling.id });
					session.executionQueue = [item, tail];
					useSessionStore.getState().setSessions([applyQueuedItemDispatch(session, item)]);
					// A later picker change must not rewrite the settings frozen by the real builder.
					useSessionStore.getState().sessions[0].aiTabs[0].customModel = 'later-model';
					useSessionStore.getState().sessions[0].aiTabs[0].customEffort = 'low';
					const deps = {
						...defaultDeps,
						customAICommands: [
							{
								id: 'custom-review',
								command: '/review',
								description: 'Custom review',
								prompt: 'Review $ARGUMENTS',
							},
						],
					};
					mockGetActiveProcesses.mockResolvedValue(
						live ? [{ sessionId: 'session-1-ai-default-tab', isTerminal: false }] : []
					);
					if (outcome === 'thrown')
						mockSpawn.mockRejectedValueOnce(new Error('Managed policy denied this turn'));
					if (outcome === 'returned')
						mockSpawn.mockResolvedValueOnce({
							success: false,
							error: 'Managed policy denied this turn',
						});

					const dispatched = useAgentStore.getState().processQueuedItem(session.id, item, deps);
					if (denied) await expect(dispatched).rejects.toThrow('Managed policy denied this turn');
					else expect(await dispatched).toBe(true);

					expect(mockSpawn).toHaveBeenCalledTimes(1);
					expect(mockSpawn).toHaveBeenCalledWith(
						expect.objectContaining({
							sessionId: 'session-1-ai-default-tab',
							toolType: 'grok',
							command: 'grok',
							prompt: `Review ${argumentsText}`,
							images: item.images,
							cwd: '/selected/project',
							agentSessionId: remote ? undefined : 'grok-native',
							sessionCustomPath: '/selected/bin/grok',
							sessionCustomEnvVars: { GROK_HOME: '/selected/account' },
							sessionCustomModel: 'grok-selected',
							sessionCustomEffort: 'high',
							permissionMode: 'readonly',
							readOnlyMode: true,
							sessionSshRemoteConfig: session.sessionSshRemoteConfig,
							expectedGrokSpawnSelection,
						})
					);
					expect(gitService.getStatus).toHaveBeenNthCalledWith(
						1,
						session.cwd,
						remote ? remoteConfig.id : undefined
					);
					expect(
						vi
							.mocked(substituteTemplateVariables)
							.mock.calls.filter(([text]) => text.startsWith('Review '))
					).toHaveLength(1);
					expect(mockGetAgent).toHaveBeenCalledWith('grok');
					expect(mockDiscoverSlashCommands).not.toHaveBeenCalled();
					const updated = useSessionStore.getState().sessions[0];
					expect(updated.aiTabs[1]).toEqual(sibling);
					expect(updated.customEnvVars).toEqual(session.customEnvVars);
					expect(updated.aiTabs[0].logs).toEqual([
						expect.objectContaining({
							source: denied ? 'error' : 'user',
							text: denied
								? expect.stringContaining('Managed policy denied this turn')
								: `Review ${argumentsText}`,
							...(!denied && { images: item.images }),
						}),
					]);
					expect(updated.aiTabs[0].state).toBe(denied && !live ? 'idle' : 'busy');
					expect(updated.pendingAICommandForSynopsis).toBe(denied ? '/existing' : '/review');
					expect(updated.executionQueue).toEqual(
						denied ? [{ ...item, paused: true, dispatchRecoveryGeneration: 1 }, tail] : [tail]
					);
				}
			);

			it.each(
				(['before drain', 'during preparation'] as const).flatMap((stage) =>
					(
						[
							'account',
							'cwd',
							'host',
							'native',
							'provider',
							'inherited',
							'global env',
							'endpoint',
							'cancel',
						] as const
					).flatMap((change) => [false, true].map((live) => ({ stage, change, live })))
				)
			)(
				'handles $change $stage without substituting ownership (live=$live)',
				async ({ stage, change, live }) => {
					mockGetAgent.mockResolvedValue(grokAgent);
					const session = createMockSession({
						toolType: 'grok',
						isGitRepo: true,
						pendingAICommandForSynopsis: '/previous',
						sessionSshRemoteConfig: { enabled: true, remoteId: remoteConfig.id },
					});
					const sibling = { ...session.aiTabs[0], id: 'other-tab' };
					session.aiTabs.push(sibling);
					session.activeTabId = sibling.id;
					useSessionStore.getState().setSessions([session]);
					const item = buildQueuedMessageItem({
						session,
						tab: session.aiTabs[0],
						slashCommand: true,
						text: '/review raw $&',
						images: ['data:image/png;base64,aW1hZ2U='],
					});
					expect(await getQueuedCommandSpawnSelection(session.id, item)).not.toBeNull();
					const tail = createQueuedItem({ id: 'tail', tabId: sibling.id });
					session.executionQueue = [item, tail];
					useSessionStore.getState().setSessions([applyQueuedItemDispatch(session, item)]);
					mockGetActiveProcesses.mockResolvedValue(
						live ? [{ sessionId: 'session-1-ai-default-tab', isTerminal: false }] : []
					);
					let cancelled = false;
					const changeSelection = () => {
						const current = useSessionStore.getState().sessions[0];
						if (change === 'account')
							useSessionStore
								.getState()
								.updateSession(session.id, { customEnvVars: { GROK_HOME: '/other/account' } });
						if (change === 'cwd')
							useSessionStore.getState().updateSession(session.id, { cwd: '/other/project' });
						if (change === 'host')
							useSessionStore.getState().updateSession(session.id, {
								sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-other' },
							});
						if (change === 'native')
							useSessionStore.getState().updateSession(session.id, {
								aiTabs: current.aiTabs.map((tab) =>
									tab.id === item.tabId ? { ...tab, agentSessionId: 'other-native' } : tab
								),
							});
						if (change === 'provider')
							useSessionStore.getState().updateSession(session.id, { toolType: 'codex' });
						if (change === 'inherited')
							getConfig.mockResolvedValue({ customEnvVars: { GROK_HOME: '/other/inherited' } });
						if (change === 'global env')
							vi.mocked(window.maestro.settings.get).mockResolvedValue({
								GROK_HOME: '/other/global',
							});
						if (change === 'endpoint')
							vi.mocked(window.maestro.sshRemote.getConfigs).mockResolvedValue({
								success: true,
								configs: [{ ...remoteConfig, host: 'other.invalid' }],
							});
						if (change === 'cancel') cancelled = true;
					};
					if (stage === 'before drain') changeSelection();
					else
						vi.mocked(gitService.getStatus).mockImplementationOnce(async () => {
							changeSelection();
							return { branch: 'main', files: [] };
						});
					expect(
						await useAgentStore.getState().processQueuedItem(session.id, item, {
							...defaultDeps,
							isCancelled: () => cancelled,
							customAICommands: [
								{
									id: 'review',
									command: '/review',
									description: 'Review',
									prompt: 'Review $ARGUMENTS',
								},
							],
						})
					).toBe(false);
					const updated = useSessionStore.getState().sessions[0];
					expect(mockSpawn).not.toHaveBeenCalled();
					expect(gitService.getStatus).toHaveBeenCalledTimes(
						stage === 'during preparation' ? 2 : 0
					);
					expect(updated.executionQueue).toEqual(
						cancelled ? [tail] : [{ ...item, paused: true, dispatchRecoveryGeneration: 1 }, tail]
					);
					expect(updated.aiTabs[0].state).toBe(live ? 'busy' : 'idle');
					expect(updated.aiTabs[1]).toEqual(sibling);
					expect(updated.pendingAICommandForSynopsis).toBe('/previous');
					expect(updated.aiTabs[0].logs).toEqual(
						cancelled
							? []
							: [
									expect.objectContaining({
										source: 'error',
										text: expect.stringContaining('Queued Grok command'),
									}),
								]
					);
					expect(mockDiscoverSlashCommands).not.toHaveBeenCalled();
					expect(dispatchCrossAgentMentionsForMessage).not.toHaveBeenCalled();
				}
			);
		});

		it('processes slash command and spawns agent', async () => {
			seedTabSession({ agentSessionId: 'conv-1' });

			await processItem(
				{ tabId: 'tab-1', type: 'command', command: '/commit', text: undefined },
				{
					...defaultDeps,
					customAICommands: [
						{
							id: 'cmd-1',
							command: '/commit',
							description: 'Commit changes',
							prompt: 'Please commit all changes with a descriptive message',
						},
					],
				}
			);

			expect(mockSpawn).toHaveBeenCalledTimes(1);
			expect(mockSpawn).toHaveBeenCalledWith(
				expect.objectContaining({ prompt: expect.stringContaining('commit all changes') })
			);

			const updated = getSession();
			expect(updated.aiTabs[0].logs).toHaveLength(1);
			expect(updated.aiTabs[0].logs[0].source).toBe('user');
			expect(updated.aiTabs[0].logs[0].aiCommand?.command).toBe('/commit');
		});

		it.each([
			{
				label: 'substitutes $ARGUMENTS in command prompt',
				deps: {
					...defaultDeps,
					speckitCommands: [
						{
							id: 'sk-1',
							command: '/speckit.plan',
							description: 'Plan feature',
							prompt: 'Create a plan for: $ARGUMENTS',
							isCustom: false,
							isModified: false,
						},
					],
				},
				command: '/speckit.plan',
				commandArgs: 'user authentication flow',
				expectedSubstrings: ['Create a plan for: user authentication flow'],
			},
			{
				label: 'appends arguments to prompt when no $ARGUMENTS placeholder exists',
				deps: {
					...defaultDeps,
					customAICommands: [
						{
							id: 'cmd-commit',
							command: '/commit',
							description: 'Commit changes',
							prompt: 'Please commit all changes with a descriptive message',
						},
					],
				},
				command: '/commit',
				commandArgs: 'fix the login bug',
				expectedSubstrings: [
					'Please commit all changes with a descriptive message',
					'fix the login bug',
				],
			},
		])('$label', async ({ deps, command, commandArgs, expectedSubstrings }) => {
			seedTabSession({ agentSessionId: 'conv-1' });

			await processItem(
				{ tabId: 'tab-1', type: 'command', command, commandArgs, text: undefined },
				deps
			);

			const prompt = mockSpawn.mock.calls[0][0].prompt;
			for (const expected of expectedSubstrings) {
				expect(prompt).toContain(expected);
			}
		});

		it('adds error log and resets to idle for unknown command', async () => {
			seedTabSession({ state: 'busy' }, { state: 'busy' });

			await processItem({
				tabId: 'tab-1',
				type: 'command',
				command: '/nonexistent',
				text: undefined,
			});

			expect(mockSpawn).not.toHaveBeenCalled();
			const updated = getSession();
			expect(updated.state).toBe('idle');
			expect(updated.busySource).toBeUndefined();
			expect(updated.aiTabs[0].logs).toHaveLength(1);
			expect(updated.aiTabs[0].logs[0].source).toBe('error');
			expect(updated.aiTabs[0].logs[0].text).toContain('Unknown command: /nonexistent');
		});

		it('targets the queued item tab, not whatever tab is currently active, for unknown command errors', async () => {
			seedSession({
				state: 'busy',
				aiTabs: [makeTab({ id: 'tab-1', state: 'busy' }), makeTab({ id: 'tab-2', state: 'busy' })],
				// Active tab is tab-2, but the queued item belongs to tab-1
				activeTabId: 'tab-2',
			});

			await processItem({
				tabId: 'tab-1',
				type: 'command',
				command: '/nonexistent',
				text: undefined,
			});

			const updated = getSession();
			const tab1 = updated.aiTabs.find((t) => t.id === 'tab-1')!;
			const tab2 = updated.aiTabs.find((t) => t.id === 'tab-2')!;
			expect(tab1.logs).toHaveLength(1);
			expect(tab1.logs[0].text).toContain('Unknown command: /nonexistent');
			expect(tab2.logs).toHaveLength(0);
		});

		it.each([
			{
				toolType: 'claude-code' as const,
				command: '/implement',
				prompt: 'Implement the approved plan now.',
			},
			{
				toolType: 'codex' as const,
				command: '/plugin:code-review',
				prompt: '$plugin:code-review\n\nUse the skill at "/skills/code-review/SKILL.md".',
			},
		])(
			'resolves and dispatches $command via session.agentCommands with trailing arguments',
			async ({ toolType, command, prompt }) => {
				const session = seedTabSession(
					{ agentSessionId: 'conv-1' },
					{
						toolType,
						agentCommands: [{ command, description: 'Implement the plan', prompt }],
					}
				);
				session.agentCommandsScope = agentCommandScope(session, session.aiTabs[0]);
				useSessionStore.getState().setSessions([session]);

				await processItem({
					tabId: 'tab-1',
					type: 'command',
					command,
					commandArgs: 'Focus on the current branch.',
					text: undefined,
				});

				expect(mockSpawn).toHaveBeenCalledTimes(1);
				expect(mockSpawn).toHaveBeenCalledWith(
					expect.objectContaining({
						prompt: expect.stringContaining(`${prompt}\n\nFocus on the current branch.`),
					})
				);

				const updated = getSession();
				expect(updated.aiTabs[0].logs).toHaveLength(1);
				expect(updated.aiTabs[0].logs[0].source).toBe('user');
				expect(updated.aiTabs[0].logs[0].aiCommand?.command).toBe(command);
			}
		);

		it('handles spawn error gracefully', async () => {
			mockSpawn.mockRejectedValueOnce(new Error('Spawn failed'));
			await withSilencedLogger('error', async () => {
				seedTabSession({ state: 'busy' }, { state: 'busy' });

				// The failure is recorded AND rethrown: callers wrap this in a `.catch()`
				// that re-queues the prompt, and swallowing it dropped the user's message.
				await expect(processItem({ tabId: 'tab-1', text: 'Will fail' })).rejects.toThrow(
					'Spawn failed'
				);

				const updated = getSession();
				expect(updated.state).toBe('idle');
				expect(updated.busySource).toBeUndefined();
			});
		});

		// An SSH remote that does not resolve: main refuses the spawn and returns
		// success:false with no process, so no exit ever settles the tab.
		it.each([
			{
				label:
					'settles the tab with the refusal as an error entry when the spawn is refused before it starts',
				error: 'SSH remote "durable" could not be resolved',
				expectedReject: 'could not be resolved',
				itemOverrides: { tabId: 'tab-1', text: 'Refused' },
				assertSessionIdleAndHeld: true,
			},
			{
				label: 'releases the active tab it dispatched to when an item with no tabId is refused',
				error: 'remote not found',
				expectedReject: 'remote not found',
				itemOverrides: { tabId: undefined, text: 'No tab' },
				assertSessionIdleAndHeld: false,
			},
		])('$label', async ({ error, expectedReject, itemOverrides, assertSessionIdleAndHeld }) => {
			mockSpawn.mockResolvedValueOnce({ success: false, pid: 0, error });
			await withSilencedLogger('error', async () => {
				seedTabSession({ state: 'busy' }, { state: 'busy' });
				const item = createQueuedItem(itemOverrides);

				await expect(
					useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps)
				).rejects.toThrow(expectedReject);

				const updated = getSession();
				expect(updated.aiTabs[0].state).toBe('idle');
				expect(updated.aiTabs[0].logs).toEqual([
					expect.objectContaining({
						source: 'error',
						text: expect.stringContaining(error),
					}),
				]);
				if (assertSessionIdleAndHeld) {
					expect(updated.state).toBe('idle');
					expect(updated.executionQueue).toEqual([
						expect.objectContaining({ id: item.id, paused: true }),
					]);
				}
			});
		});

		it('targets the queued item tab, not whatever tab is currently active, when spawn throws', async () => {
			mockSpawn.mockRejectedValueOnce(new Error('Spawn failed'));
			await withSilencedLogger('error', async () => {
				seedSession({
					state: 'busy',
					aiTabs: [
						makeTab({ id: 'tab-1', state: 'busy' }),
						makeTab({ id: 'tab-2', state: 'busy' }),
					],
					// Active tab is tab-2, but the queued item belongs to tab-1
					activeTabId: 'tab-2',
				});

				await expect(processItem({ tabId: 'tab-1', text: 'Will fail' })).rejects.toThrow(
					'Spawn failed'
				);

				const updated = getSession();
				const tab1 = updated.aiTabs.find((t) => t.id === 'tab-1')!;
				const tab2 = updated.aiTabs.find((t) => t.id === 'tab-2')!;
				expect(tab1.logs).toHaveLength(1);
				expect(tab1.logs[0].text).toContain('Failed to send queued');
				expect(tab1.logs[0].source).toBe('error');
				expect(tab2.logs).toHaveLength(0);
			});
		});

		it('keeps the error on a closed tab whose queued work dispatches from orphanedThinkingTabs', async () => {
			mockSpawn.mockRejectedValueOnce(new Error('Spawn failed'));
			await withSilencedLogger('error', async (consoleSpy) => {
				// tab-1 was closed while it had queued work, so it now lives in
				// orphanedThinkingTabs (not aiTabs) - it's still a valid spawn target,
				// and its record keeps the failure (CodeRabbit on #2204).
				seedSession({
					state: 'busy',
					aiTabs: [makeTab({ id: 'tab-2', state: 'idle' })],
					orphanedThinkingTabs: [makeTab({ id: 'tab-1', state: 'busy' })],
					activeTabId: 'tab-2',
				});

				await expect(processItem({ tabId: 'tab-1', text: 'Will fail' })).rejects.toThrow(
					'Spawn failed'
				);

				expect(consoleSpy).not.toHaveBeenCalledWith(
					'[processQueuedItem error] Target tab not found - error log dropped',
					undefined,
					expect.anything()
				);

				const updated = getSession();
				expect(updated.orphanedThinkingTabs?.[0].logs).toEqual([
					expect.objectContaining({
						source: 'error',
						text: expect.stringContaining('Spawn failed'),
					}),
				]);
				expect(updated.aiTabs.find((t) => t.id === 'tab-2')!.logs).toHaveLength(0);
			});
		});

		it('does nothing for nonexistent session', async () => {
			await withSilencedLogger('error', async (consoleSpy) => {
				await processItem({ text: 'Hello' }, defaultDeps, 'nonexistent');

				expect(mockSpawn).not.toHaveBeenCalled();
				expect(consoleSpy).toHaveBeenCalledWith(
					expect.stringContaining('[processQueuedItem] Session not found'),
					undefined,
					'nonexistent'
				);
			});
		});

		it('passes session custom config to spawn', async () => {
			seedTabSession(
				{ agentSessionId: 'conv-1' },
				{
					customPath: '/custom/claude',
					customArgs: ['--custom-flag'],
					customEnvVars: { MY_VAR: 'value' },
					customModel: 'claude-opus',
					customContextWindow: 200000,
				}
			);

			await processItem({ tabId: 'tab-1', text: 'Hello' });

			expect(mockSpawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionCustomPath: '/custom/claude',
					sessionCustomArgs: ['--custom-flag'],
					sessionCustomEnvVars: { MY_VAR: 'value' },
					sessionCustomModel: 'claude-opus',
					sessionCustomContextWindow: 200000,
				})
			);
		});

		// Model/effort precedence: frozen turnSettings (including empty `{}` for agent default)
		// beats tab-level overrides, which beat session-level defaults.
		it.each([
			{
				label: 'prefers tab-level customModel/customEffort over session values',
				tabOverrides: { customModel: 'tab-model', customEffort: 'tab-effort' },
				turnSettings: undefined,
				expectedModel: 'tab-model',
				expectedEffort: 'tab-effort',
			},
			{
				label: 'falls back to session customModel/customEffort when tab override is unset',
				tabOverrides: {},
				turnSettings: undefined,
				expectedModel: 'session-model',
				expectedEffort: 'session-effort',
			},
			{
				label: 'spawns a queued item under the settings frozen when it was queued',
				tabOverrides: { customModel: 'tab-model', customEffort: 'tab-effort' },
				turnSettings: { model: 'queued-model', effort: 'queued-effort' },
				expectedModel: 'queued-model',
				expectedEffort: 'queued-effort',
			},
			{
				label: 'keeps an item queued on the agent default off the live overrides',
				tabOverrides: { customModel: 'tab-model', customEffort: 'tab-effort' },
				turnSettings: {},
				expectedModel: undefined,
				expectedEffort: undefined,
			},
		])('$label', async ({ tabOverrides, turnSettings, expectedModel, expectedEffort }) => {
			seedTabSession(
				{ agentSessionId: 'conv-1', ...tabOverrides },
				{ customModel: 'session-model', customEffort: 'session-effort' }
			);

			await processItem({ tabId: 'tab-1', text: 'Hello', turnSettings });

			expect(mockSpawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionCustomModel: expectedModel,
					sessionCustomEffort: expectedEffort,
				})
			);
		});

		// A turn on the Auto model: the tab takes it with a stamp, and the
		// dispatch asks the router and launches on what it answers.
		describe('an item on the Auto model', () => {
			const ROUTED = {
				tier: 'medium',
				effort: 'low',
				engine: { id: 'embedding-router', label: 'Embedding router', calibrated: false },
				latencyMs: 20,
			};
			const STAMP = {
				tier: 'medium',
				effort: 'low',
				engine: 'Embedding router',
				calibrated: false,
			};

			/** Seed an agent, and mark its tab as running `item` the way every dispatch path does. */
			function seedRunning(item: QueuedItem, overrides: Partial<Session> = {}): void {
				const session = createMockSession({
					id: 'session-1',
					toolType: 'claude-code',
					customModel: 'auto',
					customEffort: 'high',
					...overrides,
				});
				const tabId = session.aiTabs[0].id;
				useSessionStore.getState().setSessions([
					{
						...session,
						aiTabs: session.aiTabs.map((tab) =>
							tab.id === tabId ? markTabRunningQueuedItem(tab, item, session) : tab
						),
					},
				]);
			}
			const liveTab = () => useSessionStore.getState().sessions[0].aiTabs[0];

			beforeEach(() => {
				resetAutoTurnForTests();
				mockSpawn.mockClear();
				mockRouteTurn.mockReset();
				mockRouteTurn.mockResolvedValue(ROUTED);
			});

			afterEach(() => {
				mockRouteTurn.mockReset();
				mockRouteTurn.mockResolvedValue(ROUTER_OFF);
			});

			it('asks the router about the message and launches on its tier and effort', async () => {
				const item = createQueuedItem({
					text: 'Rename the helper',
					turnSettings: { model: 'auto', effort: 'high' },
				});
				seedRunning(item);
				expect(liveTab().turnAuto).toEqual({ status: 'pending' });

				await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps);

				expect(mockRouteTurn).toHaveBeenCalledTimes(1);
				expect(mockRouteTurn.mock.calls[0][0]).toMatchObject({
					prompt: 'Rename the helper',
					agentId: 'session-1',
					tabId: 'default-tab',
				});
				const spawned = mockSpawn.mock.calls[0][0];
				expect(spawned.sessionCustomModel).toBe('sonnet');
				expect(spawned.sessionCustomEffort).toBe('low');
				expect(spawned.runOnOverride).toEqual({ type: 'provider' });
				expect(liveTab()).toMatchObject({
					turnModel: 'sonnet',
					turnEffort: 'low',
					turnAuto: { status: 'routed', route: STAMP },
				});
			});

			it('never hands the harness the word auto, whatever the router says', async () => {
				mockRouteTurn.mockResolvedValue(ROUTER_OFF);
				const item = createQueuedItem({ turnSettings: { model: 'auto', effort: 'high' } });
				seedRunning(item);

				await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps);

				const spawned = mockSpawn.mock.calls[0][0];
				expect(spawned.sessionCustomModel).toBeUndefined();
				expect(spawned.sessionCustomEffort).toBe('high');
				expect(liveTab().turnAuto?.status).toBe('router-off');
			});

			it('routed when it was queued: the drain asks nothing', async () => {
				const item = createQueuedItem({
					turnSettings: { model: 'auto', effort: 'high', route: STAMP },
				});
				seedRunning(item);
				expect(liveTab().turnAuto?.status).toBe('routed');

				await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps);

				expect(mockRouteTurn).not.toHaveBeenCalled();
				expect(mockSpawn.mock.calls[0][0]).toMatchObject({
					sessionCustomModel: 'sonnet',
					sessionCustomEffort: 'low',
				});
			});

			it('stays on Auto when the agent has moved to a named model since it was queued', async () => {
				const item = createQueuedItem({ turnSettings: { model: 'auto' } });
				seedRunning(item, { customModel: 'opus' });

				await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps);

				expect(mockRouteTurn).toHaveBeenCalledTimes(1);
				expect(mockSpawn.mock.calls[0][0].sessionCustomModel).toBe('sonnet');
			});

			it('an item queued on a named model is not routed by an agent now set to Auto', async () => {
				const item = createQueuedItem({ turnSettings: { model: 'haiku', effort: 'low' } });
				seedRunning(item);

				await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps);

				expect(mockRouteTurn).not.toHaveBeenCalled();
				expect(mockSpawn.mock.calls[0][0]).toMatchObject({
					sessionCustomModel: 'haiku',
					sessionCustomEffort: 'low',
				});
				expect(liveTab().turnAuto).toBeUndefined();
			});

			it('launches a tier the agent maps to a source on that source', async () => {
				const local = { type: 'source' as const, endpointId: 'ep-ollama', model: 'qwen3:latest' };
				const item = createQueuedItem({ turnSettings: { model: 'auto' } });
				seedRunning(item, { tierTargets: { medium: local } });

				await useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps);

				expect(mockSpawn.mock.calls[0][0]).toMatchObject({
					sessionCustomModel: 'qwen3:latest',
					runOnOverride: local,
				});
			});

			it('does not launch when the tier names a target that cannot be used: the item is held', async () => {
				const item = createQueuedItem({ turnSettings: { model: 'auto' } });
				seedRunning(item, {
					toolType: 'factory-droid',
					tierTargets: { medium: { type: 'source', endpointId: 'ep-x', model: 'qwen3' } },
				});
				mockGetAgent.mockResolvedValue({ ...mockAgent, id: 'factory-droid' });

				await expect(
					useAgentStore.getState().processQueuedItem('session-1', item, defaultDeps)
				).rejects.toThrow(/This agent's "medium" tier target/);

				expect(mockSpawn).not.toHaveBeenCalled();
				const session = useSessionStore.getState().sessions[0];
				expect(session.executionQueue.map((queued) => queued.id)).toContain(item.id);
				expect(session.executionQueue.find((queued) => queued.id === item.id)?.paused).toBe(true);
			});

			it('routes a command on the prompt it expands to', async () => {
				const item = createQueuedItem({
					type: 'command',
					text: undefined,
					command: '/review',
					commandArgs: 'the auth module',
					turnSettings: { model: 'auto' },
				});
				seedRunning(item);

				await useAgentStore.getState().processQueuedItem('session-1', item, {
					...defaultDeps,
					customAICommands: [
						{ id: 'c1', command: '/review', description: 'Review', prompt: 'Review $ARGUMENTS' },
					] as any,
				});

				expect(mockRouteTurn).toHaveBeenCalledTimes(1);
				expect(mockRouteTurn.mock.calls[0][0].prompt).toBe('Review the auth module');
				expect(mockSpawn.mock.calls[0][0].sessionCustomModel).toBe('sonnet');
			});
		});

		it('sends a queued Codex message under the Cyber Access Program it was queued with', async () => {
			seedTabSession(
				{ agentSessionId: 'conv-1' },
				{ toolType: 'codex', cyberAccessProgram: 'daybreak_blue' }
			);

			await processItem({
				tabId: 'tab-1',
				text: 'Hello',
				turnSettings: { model: 'gpt-6.3-astra', cyberAccessProgram: 'standard' },
			});

			expect(mockSpawn).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionCustomModel: 'gpt-6.3-astra',
					sessionCyberAccessProgram: 'standard',
				})
			);
		});

		it('tracks pendingAICommandForSynopsis for command items', async () => {
			seedTabSession({ agentSessionId: 'conv-1' });

			await processItem(
				{ tabId: 'tab-1', type: 'command', command: '/review', text: undefined },
				{
					...defaultDeps,
					customAICommands: [
						{
							id: 'cmd-1',
							command: '/review',
							description: 'Code review',
							prompt: 'Review the code changes',
						},
					],
				}
			);

			expect(getSession().pendingAICommandForSynopsis).toBe('/review');
		});

		it.each([
			{
				label: 'aborts without spawning when target tab was deleted after queueing',
				tabId: 'nonexistent-tab',
				logLevel: 'warn' as const,
				expectedLog: 'Target tab was deleted after queueing',
				assertIdle: true,
			},
			{
				label: 'aborts without spawning when session has no aiTabs and no tabId',
				tabId: '',
				logLevel: 'error' as const,
				expectedLog: 'No target tab found',
				assertIdle: false,
			},
		])('$label', async ({ tabId, logLevel, expectedLog, assertIdle }) => {
			seedSession({ aiTabs: [], activeTabId: '' });

			await withSilencedLogger(logLevel, async (consoleSpy) => {
				await processItem({ tabId, text: 'Hello' });

				expect(mockSpawn).not.toHaveBeenCalled();
				expect(consoleSpy).toHaveBeenCalledWith(
					expect.stringContaining(expectedLog),
					undefined,
					expect.objectContaining({ sessionId: 'session-1', itemTabId: tabId })
				);

				if (assertIdle) {
					const updated = getSession();
					expect(updated.state).toBe('idle');
					expect(updated.busySource).toBeUndefined();
				}
			});
		});

		it('passes images to spawn for message with images', async () => {
			seedTabSession({ agentSessionId: 'conv-1' });

			await processItem({
				tabId: 'tab-1',
				text: 'Describe this image',
				images: ['base64encodedimage'],
			});

			expect(mockSpawn).toHaveBeenCalledWith(
				expect.objectContaining({
					images: ['base64encodedimage'],
					prompt: 'Describe this image',
				})
			);
		});
	});
});
