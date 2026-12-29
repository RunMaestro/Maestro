// Load first, on purpose: the notificationStore mock below runs importOriginal, and that
// original graph reaches localAgentRemoval (sessionStore -> ... -> federationStations). A
// module first loaded inside the factory binds the ORIGINAL notifyToast, so the station
// removal refusal toast would bypass the mock. Loaded here, it requests the mock itself.
import '../../../renderer/services/localAgentRemoval';
import { requestProviderTranslation } from '../../../renderer/services/providerTranslation';
import { commitTranslationSession } from '../../../shared/maestro-lib/translation/session';
vi.mock('../../../renderer/services/providerTranslation', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/providerTranslation')>()),
	requestProviderTranslation: vi.fn(),
}));
/**
 * Tests for useSessionLifecycle hook (Phase 2H)
 *
 * Tests session operation callbacks and session-level effects:
 *   - handleSaveEditAgent: persist agent config changes
 *   - handleRenameTab: rename tab with multi-agent persistence
 *   - performDeleteSession: multi-step session deletion with cleanup
 *   - showConfirmation: modal coordination helper
 *   - toggleTabStar / toggleTabUnread / toggleUnreadFilter: tab state toggles
 *   - Groups persistence effect
 *   - Navigation history tracking effect
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

const mockPushNavigation = vi.fn();

import {
	useSessionLifecycle,
	type SessionLifecycleDeps,
} from '../../../renderer/hooks/session/useSessionLifecycle';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import type { Session } from '../../../renderer/types';
import { createMockFileTab, createMockAITab } from '../../helpers/mockTab';
import { resetStores } from '../../helpers/resetStores';
import {
	AGENT_MODES,
	createMockSessionWithTab,
	createModeSession,
} from '../../helpers/mockSession';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { prepareSessionForPersistence } from '../../../renderer/hooks/utils/useDebouncedPersistence';
import { useSessionRestoration } from '../../../renderer/hooks/session/useSessionRestoration';
import { captureException } from '../../../renderer/utils/sentry';
import { createGroupFromTabRefs } from '../../../renderer/utils/panelLayout';
import { notifyToast } from '../../../renderer/stores/notificationStore';

vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast: vi.fn(),
}));

const runtimeMocks = vi.hoisted(() => ({ isWebDesktop: vi.fn(() => false) }));
vi.mock('../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<object>()),
	...runtimeMocks,
}));

// ============================================================================
// Test Helpers
// ============================================================================

// Thin wrapper: lifecycle tests need a session with a pre-populated AI tab
// and a group membership so deletion/rename code paths execute.
function createMockSession(overrides: Partial<Session> = {}): Session {
	return createMockSessionWithTab({
		name: 'Test Agent',
		cwd: '/projects/myapp',
		fullPath: '/projects/myapp',
		projectRoot: '/projects/myapp',
		groupId: 'group-1',
		port: 3000,
		...overrides,
	});
}

// ============================================================================
// Default deps
// ============================================================================

const mockFlushSessionPersistence = vi.fn();
const mockSetRemovedWorktreePaths = vi.fn();

function createDeps(overrides: Partial<SessionLifecycleDeps> = {}): SessionLifecycleDeps {
	return {
		flushSessionPersistence: mockFlushSessionPersistence,
		setRemovedWorktreePaths: mockSetRemovedWorktreePaths,
		pushNavigation: mockPushNavigation,
		...overrides,
	};
}

// ============================================================================
// Setup & Teardown
// ============================================================================

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(requestProviderTranslation).mockReset();
	runtimeMocks.isWebDesktop.mockReturnValue(false);
	vi.mocked(requestProviderTranslation).mockImplementation(async (request) => {
		const sessions = useSessionStore.getState().sessions;
		useSessionStore.setState({
			sessions: sessions.map((session) =>
				session.id === request.agentId
					? commitTranslationSession(
							session,
							request.destination!,
							'test-migration',
							session.aiTabs.map((tab) => ({
								tabId: tab.id,
								sourceSessionId: tab.agentSessionId,
								destinationSessionId: `translated-${tab.id}`,
								artifacts: [],
								lineage: {},
							}))
						)
					: session
			),
		});
		return { success: true };
	});
	vi.useFakeTimers();

	// Reset stores
	resetStores(useSessionStore, useModalStore, useUIStore, useGroupChatStore);

	vi.mocked(window.maestro.process.kill)
		.mockReset()
		.mockResolvedValue(undefined as never);
	// A gateway edit flushes the agent to main (see agentGateway.ts).
	vi.mocked(window.maestro.sessions.setMany)
		.mockReset()
		.mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.sessions.setActiveSessionId)
		.mockReset()
		.mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.stats.recordSessionClosed)
		.mockReset()
		.mockResolvedValue(true as never);
	vi.mocked(window.maestro.playbooks.deleteAll)
		.mockReset()
		.mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.shell.trashItem)
		.mockReset()
		.mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.logger.log).mockReset();
	vi.mocked(window.maestro.claude.updateSessionName)
		.mockReset()
		.mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.claude.updateSessionStarred)
		.mockReset()
		.mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.agentSessions.setSessionName)
		.mockReset()
		.mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.agentSessions.setSessionStarred)
		.mockReset()
		.mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.history.updateSessionName)
		.mockReset()
		.mockResolvedValue(undefined as never);
	vi.mocked(window.maestro.groups.setAll).mockReset();
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// ============================================================================
// Tests
// ============================================================================

describe('useSessionLifecycle', () => {
	// ======================================================================
	// handleSaveEditAgent
	// ======================================================================

	describe('handleSaveEditAgent', () => {
		it('updates session with all agent configuration fields', () => {
			const session = createMockSession({ id: 'session-1', name: 'Old Name' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleSaveEditAgent(
					'session-1',
					'New Name',
					undefined, // toolType unchanged
					'nudge msg',
					'init msg',
					'/custom/path',
					'--arg1',
					{ MY_VAR: 'value' },
					'gpt-4',
					'high',
					8000,
					{ enabled: true, remoteId: 'remote-1', workingDirOverride: '/remote' }
				);
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.name).toBe('New Name');
			expect(updated.nudgeMessage).toBe('nudge msg');
			expect(updated.newSessionMessage).toBe('init msg');
			expect(updated.customPath).toBe('/custom/path');
			expect(updated.customArgs).toBe('--arg1');
			expect(updated.customEnvVars).toEqual({ MY_VAR: 'value' });
			expect(updated.customModel).toBe('gpt-4');
			expect(updated.customEffort).toBe('high');
			expect(updated.customContextWindow).toBe(8000);
			expect(updated.sessionSshRemoteConfig).toEqual({
				enabled: true,
				remoteId: 'remote-1',
				workingDirOverride: '/remote',
			});
		});

		it('persists parked env vars alongside the live ones', () => {
			// The editor keeps switched-off vars OUT of customEnvVars so no spawn
			// path has to filter. If this argument were dropped here, the parked
			// rows would vanish the moment the user saved.
			const session = createMockSession({ id: 'session-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleSaveEditAgent(
					'session-1',
					'Agent',
					undefined, // toolType unchanged
					undefined, // nudgeMessage
					undefined, // newSessionMessage
					undefined, // customPath
					undefined, // customArgs
					{ LIVE: 'a' },
					undefined, // customModel
					undefined, // customEffort
					undefined, // customContextWindow
					undefined, // sessionSshRemoteConfig
					undefined, // enableMaestroP
					undefined, // maestroPPath
					undefined, // maestroPMode
					undefined, // retryOnAvailabilityErrors
					undefined, // retryOnTokenExhaustion
					undefined, // additionalDirectories
					undefined, // contextWindowSource
					{ PARKED: 'b' }
				);
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.customEnvVars).toEqual({ LIVE: 'a' });
			expect(updated.customEnvVarsDisabled).toEqual({ PARKED: 'b' });
		});

		// Both valid transports are stored so an explicit `exec` opt-out is never
		// collapsed to unset (which resolves to the `app-server` default).
		it.each([
			[undefined, 'app-server', 'app-server'],
			['app-server', 'exec', 'exec'],
			['exec', 'exec', 'exec'],
			[undefined, undefined, undefined],
		] as const)('saves codexTransport (stored %s, chosen %s) as %s', (before, chosen, after) => {
			const session = createMockSession({
				id: 'session-1',
				toolType: 'codex',
				codexTransport: before,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleSaveEditAgent(
					'session-1',
					'Agent',
					undefined, // toolType unchanged
					undefined, // nudgeMessage
					undefined, // newSessionMessage
					undefined, // customPath
					undefined, // customArgs
					undefined, // customEnvVars
					undefined, // customModel
					undefined, // customEffort
					undefined, // customContextWindow
					undefined, // sessionSshRemoteConfig
					undefined, // enableMaestroP
					undefined, // maestroPPath
					undefined, // maestroPMode
					undefined, // retryOnAvailabilityErrors
					undefined, // retryOnTokenExhaustion
					undefined, // additionalDirectories
					undefined, // contextWindowSource
					undefined, // customEnvVarsDisabled
					undefined, // workingDirectory
					undefined, // codexAutoResetOnExhaustion
					chosen
				);
			});

			expect(useSessionStore.getState().sessions[0].codexTransport).toBe(after);
		});

		it('only modifies the targeted session', () => {
			const session1 = createMockSession({ id: 'session-1', name: 'Session 1' });
			const session2 = createMockSession({ id: 'session-2', name: 'Session 2' });
			useSessionStore.setState({
				sessions: [session1, session2],
				activeSessionId: 'session-1',
			});

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleSaveEditAgent('session-2', 'Updated Session 2');
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].name).toBe('Session 1');
			expect(sessions[1].name).toBe('Updated Session 2');
		});

		it('writes the save to disk right away, since the next spawn routes from it', () => {
			// Persistence is debounced and re-armed by every store change; a streaming
			// agent would otherwise hold a transport change past the next turn.
			useSessionStore.setState({
				sessions: [createMockSession({ id: 'session-1', toolType: 'codex' })],
				activeSessionId: 'session-1',
			});
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));
			mockFlushSessionPersistence.mockClear();

			act(() => {
				result.current.handleSaveEditAgent('session-1', 'Renamed');
			});
			vi.runAllTimers();

			expect(mockFlushSessionPersistence).toHaveBeenCalledTimes(1);
		});

		it('sets optional fields to undefined when not provided', () => {
			const session = createMockSession({
				id: 'session-1',
				nudgeMessage: 'old nudge',
				newSessionMessage: 'old init',
				customPath: '/old/path',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleSaveEditAgent('session-1', 'Name Only');
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.name).toBe('Name Only');
			expect(updated.nudgeMessage).toBeUndefined();
			expect(updated.newSessionMessage).toBeUndefined();
			expect(updated.customPath).toBeUndefined();
		});

		describe('Local Models gateway', () => {
			const saveWithGateway = (
				save: ReturnType<typeof useSessionLifecycle>['handleSaveEditAgent'],
				gatewayUrl: string | undefined,
				toolType?: Parameters<typeof save>[2]
			) => {
				// `gatewayUrl` is the 24th argument, after `codexTransport`; everything
				// between is left unset.
				const args = new Array(24).fill(undefined);
				args[0] = 'session-1';
				args[1] = 'Agent';
				args[2] = toolType;
				args[23] = gatewayUrl;
				return (save as (...all: unknown[]) => Promise<void>)(...args);
			};

			it('stores the gateway and flushes the agent to main at once', async () => {
				// The desktop spawn reads the gateway from main's store, which the
				// debounced persistence would leave stale for two seconds.
				const session = createMockSession({ id: 'session-1' });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithGateway(result.current.handleSaveEditAgent, 'http://127.0.0.1:8787');
				});

				expect(useSessionStore.getState().sessions[0].gatewayUrl).toBe('http://127.0.0.1:8787');
				expect(window.maestro.sessions.setMany).toHaveBeenCalledWith(
					[expect.objectContaining({ id: 'session-1', gatewayUrl: 'http://127.0.0.1:8787' })],
					[]
				);
			});

			it('clears the gateway and flushes that too', async () => {
				const session = createMockSession({ id: 'session-1', gatewayUrl: 'http://127.0.0.1:8787' });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithGateway(result.current.handleSaveEditAgent, undefined);
				});

				expect(useSessionStore.getState().sessions[0].gatewayUrl).toBeUndefined();
				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			});

			it('drops the token proxy mode when the save changes the gateway', async () => {
				// A mode belongs to the gateway it was chosen for.
				const session = createMockSession({
					id: 'session-1',
					gatewayUrl: 'http://127.0.0.1:48123/anthropic',
					tokenProxyMode: 'compress',
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithGateway(result.current.handleSaveEditAgent, 'http://127.0.0.1:8787');
				});

				expect(useSessionStore.getState().sessions[0].tokenProxyMode).toBeUndefined();
			});

			it('keeps the token proxy mode when the save leaves the gateway alone', async () => {
				const session = createMockSession({
					id: 'session-1',
					gatewayUrl: 'http://127.0.0.1:48123/anthropic',
					tokenProxyMode: 'compress',
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithGateway(result.current.handleSaveEditAgent, 'http://127.0.0.1:48123/anthropic');
				});

				expect(useSessionStore.getState().sessions[0].tokenProxyMode).toBe('compress');
			});

			it('does not flush a save that left the gateway alone', async () => {
				const session = createMockSession({ id: 'session-1', gatewayUrl: 'http://127.0.0.1:8787' });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithGateway(result.current.handleSaveEditAgent, 'http://127.0.0.1:8787');
				});

				expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
			});

			it('keeps a gateway entered for the NEW provider across a provider switch', async () => {
				// The dialog empties its gateway field on a switch and validates what
				// is typed afterwards against the new provider, so the switch must
				// not clear it the way it clears the old provider's overrides.
				const session = createMockSession({
					id: 'session-1',
					toolType: 'claude-code',
					customPath: '/old/claude',
					gatewayUrl: 'http://127.0.0.1:8787/anthropic',
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					await saveWithGateway(
						result.current.handleSaveEditAgent,
						'http://127.0.0.1:8787/openai',
						'codex'
					);
				});

				const updated = useSessionStore.getState().sessions[0];
				expect(updated.toolType).toBe('codex');
				expect(updated.customPath).toBeUndefined();
				expect(updated.gatewayUrl).toBe('http://127.0.0.1:8787/openai');
			});
		});

		describe('Tier targets', () => {
			const LOCAL = { type: 'source' as const, endpointId: 'ep-ollama', model: 'qwen3:latest' };
			const OPUS = { type: 'provider-model' as const, model: 'opus' };

			const saveWithTiers = (
				save: ReturnType<typeof useSessionLifecycle>['handleSaveEditAgent'],
				tierTargets: Record<string, unknown> | undefined,
				gatewayUrl?: string
			) => {
				// `tierTargets` is the 26th argument, after `runOn`; everything between
				// is left unset, bar the gateway a case wants kept.
				const args = new Array(26).fill(undefined);
				args[0] = 'session-1';
				args[1] = 'Agent';
				args[23] = gatewayUrl;
				args[25] = tierTargets;
				return (save as (...all: unknown[]) => Promise<void>)(...args);
			};

			it('stores the tiers and flushes the agent to main at once', async () => {
				// The CLI's Auto Run resolves a tier from main's store. Left to the
				// debounced persistence, a run started straight after the save would
				// launch a tier on the model the user just moved it off.
				const session = createMockSession({ id: 'session-1' });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithTiers(result.current.handleSaveEditAgent, { low: LOCAL, high: OPUS });
				});

				expect(useSessionStore.getState().sessions[0].tierTargets).toEqual({
					low: LOCAL,
					high: OPUS,
				});
				expect(window.maestro.sessions.setMany).toHaveBeenCalledWith(
					[expect.objectContaining({ id: 'session-1', tierTargets: { low: LOCAL, high: OPUS } })],
					[]
				);
			});

			it('clears the tiers and flushes that too', async () => {
				const session = createMockSession({ id: 'session-1', tierTargets: { low: LOCAL } });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithTiers(result.current.handleSaveEditAgent, undefined);
				});

				expect(useSessionStore.getState().sessions[0].tierTargets).toBeUndefined();
				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			});

			it('does not flush a save that left the tiers alone', async () => {
				const session = createMockSession({ id: 'session-1', tierTargets: { low: LOCAL } });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					// An equal record in another object, as the dialog hands it back.
					saveWithTiers(result.current.handleSaveEditAgent, { low: { ...LOCAL } });
				});

				expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
			});
		});

		describe('Peer grants', () => {
			const ROWS = [
				{ sessionId: 'peer-1', read: true, write: false, description: 'Owns the docs' },
				// Neither bit: an exclusion, which the save must keep.
				{ sessionId: 'peer-2', read: false, write: false },
			];

			const saveWithPeers = (
				save: ReturnType<typeof useSessionLifecycle>['handleSaveEditAgent'],
				peerGrants: Record<string, unknown> | undefined,
				toolType?: string
			) => {
				// `peerGrants` is the 27th argument, after `tierTargets`; everything
				// between is left unset, bar the provider a case wants switched.
				const args = new Array(27).fill(undefined);
				args[0] = 'session-1';
				args[1] = 'Agent';
				args[2] = toolType;
				args[26] = peerGrants;
				return (save as (...all: unknown[]) => Promise<void>)(...args);
			};

			it('stores the rows and both grants on the agent', () => {
				const session = createMockSession({ id: 'session-1' });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				act(() => {
					saveWithPeers(result.current.handleSaveEditAgent, {
						peerAgents: ROWS,
						peerDescription: 'Builds labs',
						groupPeerAccess: { read: true, write: false },
						worktreePeerAccess: { read: true, write: true },
					});
				});

				const updated = useSessionStore.getState().sessions[0];
				expect(updated.peerAgents).toEqual(ROWS);
				expect(updated.peerDescription).toBe('Builds labs');
				expect(updated.groupPeerAccess).toEqual({ read: true, write: false });
				expect(updated.worktreePeerAccess).toEqual({ read: true, write: true });
			});

			it('removes a source the form switched off', () => {
				const session = createMockSession({
					id: 'session-1',
					peerAgents: ROWS,
					peerDescription: 'Builds labs',
					groupPeerAccess: { read: true, write: false },
					worktreePeerAccess: { read: true, write: true },
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				act(() => {
					// The form hands back absent fields for an empty list and two
					// unchecked grants.
					saveWithPeers(result.current.handleSaveEditAgent, {
						worktreePeerAccess: { read: false, write: true },
					});
				});

				const updated = useSessionStore.getState().sessions[0];
				expect(updated.peerAgents).toBeUndefined();
				expect(updated.peerDescription).toBeUndefined();
				expect(updated.groupPeerAccess).toBeUndefined();
				expect(updated.worktreePeerAccess).toEqual({ read: false, write: true });
			});

			it('keeps the grants across a provider switch', async () => {
				// A peer names another agent, not a provider.
				const session = createMockSession({ id: 'session-1', toolType: 'claude-code' });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					await saveWithPeers(
						result.current.handleSaveEditAgent,
						{ peerAgents: ROWS, groupPeerAccess: { read: true, write: false } },
						'codex'
					);
				});

				const updated = useSessionStore.getState().sessions[0];
				expect(updated.toolType).toBe('codex');
				expect(updated.peerAgents).toEqual(ROWS);
				expect(updated.groupPeerAccess).toEqual({ read: true, write: false });
			});
		});

		describe('Background requests', () => {
			const QWEN = { type: 'source' as const, endpointId: 'ep-ollama', model: 'qwen3:4b' };
			const onProxy = 'http://127.0.0.1:48123/anthropic';

			const saveWithGateway = (
				save: ReturnType<typeof useSessionLifecycle>['handleSaveEditAgent'],
				gatewayUrl: string | undefined
			) => {
				const args = new Array(24).fill(undefined);
				args[0] = 'session-1';
				args[1] = 'Agent';
				args[23] = gatewayUrl;
				return (save as (...all: unknown[]) => Promise<void>)(...args);
			};

			it('keeps the target when the save leaves the gateway alone: Save is not its writer', async () => {
				const session = createMockSession({
					id: 'session-1',
					gatewayUrl: onProxy,
					tokenProxyMode: 'passthrough',
					backgroundRequests: { target: QWEN },
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithGateway(result.current.handleSaveEditAgent, onProxy);
				});

				expect(useSessionStore.getState().sessions[0].backgroundRequests).toEqual({
					target: QWEN,
				});
			});

			it('drops the target with the proxy mode when the save changes the gateway', async () => {
				const session = createMockSession({
					id: 'session-1',
					gatewayUrl: onProxy,
					tokenProxyMode: 'passthrough',
					backgroundRequests: { target: QWEN },
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithGateway(result.current.handleSaveEditAgent, undefined);
				});

				const saved = useSessionStore.getState().sessions[0];
				expect(saved.tokenProxyMode).toBeUndefined();
				expect(saved.backgroundRequests).toBeUndefined();
			});
		});

		describe('Run on', () => {
			const QWEN = {
				type: 'source' as const,
				endpointId: 'ep-ollama',
				model: 'qwen3:latest',
				contextTokens: 65_536,
			};

			const saveWithRunOn = (
				save: ReturnType<typeof useSessionLifecycle>['handleSaveEditAgent'],
				runOn: typeof QWEN | undefined,
				toolType?: Parameters<typeof save>[2]
			) => {
				// `runOn` is the 25th argument, after `gatewayUrl`; everything between
				// is left unset.
				const args = new Array(25).fill(undefined);
				args[0] = 'session-1';
				args[1] = 'Agent';
				args[2] = toolType;
				args[24] = runOn;
				return (save as (...all: unknown[]) => Promise<void>)(...args);
			};

			it('stores the target and flushes the agent to main at once', async () => {
				// The launch reads the target from main's store. Left to the debounced
				// persistence, a message sent straight after the save would run on the
				// provider's cloud model the user just turned away from.
				const session = createMockSession({ id: 'session-1' });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithRunOn(result.current.handleSaveEditAgent, QWEN);
				});

				expect(useSessionStore.getState().sessions[0].runOn).toEqual(QWEN);
				expect(window.maestro.sessions.setMany).toHaveBeenCalledWith(
					[expect.objectContaining({ id: 'session-1', runOn: QWEN })],
					[]
				);
			});

			it('clears the target and flushes that too', async () => {
				const session = createMockSession({ id: 'session-1', runOn: QWEN });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithRunOn(result.current.handleSaveEditAgent, undefined);
				});

				expect(useSessionStore.getState().sessions[0].runOn).toBeUndefined();
				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			});

			it('flushes a change of context size alone', async () => {
				const session = createMockSession({ id: 'session-1', runOn: QWEN });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					saveWithRunOn(result.current.handleSaveEditAgent, { ...QWEN, contextTokens: 131_072 });
				});

				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			});

			it('does not flush a save that left the target alone', async () => {
				const session = createMockSession({ id: 'session-1', runOn: QWEN });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					// An equal target in another object, as the dialog hands it back.
					saveWithRunOn(result.current.handleSaveEditAgent, { ...QWEN });
				});

				expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
			});

			it('keeps the target across a provider switch, unlike the old provider overrides', async () => {
				const session = createMockSession({
					id: 'session-1',
					toolType: 'claude-code',
					customPath: '/old/claude',
					runOn: QWEN,
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					await saveWithRunOn(result.current.handleSaveEditAgent, QWEN, 'codex');
				});

				const updated = useSessionStore.getState().sessions[0];
				expect(updated.toolType).toBe('codex');
				expect(updated.customPath).toBeUndefined();
				expect(updated.runOn).toEqual(QWEN);
			});
		});

		const saveWithWorkingDirectory = (
			save: ReturnType<typeof useSessionLifecycle>['handleSaveEditAgent'],
			workingDirectory: string
		) =>
			save(
				'session-1',
				'Agent',
				undefined, // toolType
				undefined, // nudgeMessage
				undefined, // newSessionMessage
				undefined, // customPath
				undefined, // customArgs
				undefined, // customEnvVars
				undefined, // customModel
				undefined, // customEffort
				undefined, // customContextWindow
				undefined, // sessionSshRemoteConfig
				undefined, // enableMaestroP
				undefined, // maestroPPath
				undefined, // maestroPMode
				undefined, // retryOnAvailabilityErrors
				undefined, // retryOnTokenExhaustion
				undefined, // additionalDirectories
				undefined, // contextWindowSource
				undefined, // customEnvVarsDisabled
				workingDirectory
			);

		it('moves every path field when the working directory changes', () => {
			const session = createMockSession({
				id: 'session-1',
				shellCwd: '/projects/myapp',
				autoRunFolderPath: '/projects/myapp/.maestro/playbooks',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				saveWithWorkingDirectory(result.current.handleSaveEditAgent, '/projects/moved');
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.cwd).toBe('/projects/moved');
			expect(updated.fullPath).toBe('/projects/moved');
			expect(updated.shellCwd).toBe('/projects/moved');
			expect(updated.projectRoot).toBe('/projects/moved');
			expect(updated.autoRunFolderPath).toBe('/projects/moved/.maestro/playbooks');
		});

		it('keeps the working directory and SSH configuration of a station-owned agent', async () => {
			const session = createMockSession({
				id: 'session-1',
				liftedTo: { peer: 'station', agentId: 'host-agent', at: 1, stationRemoteId: 'remote-1' },
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'remote-1',
					workingDirOverride: '/projects/myapp',
				},
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await saveWithWorkingDirectory(result.current.handleSaveEditAgent, '/projects/moved');
			});

			expect(useSessionStore.getState().sessions[0]).toMatchObject({
				name: 'Agent',
				cwd: session.cwd,
				projectRoot: session.projectRoot,
				sessionSshRemoteConfig: session.sessionSshRemoteConfig,
			});
			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ message: expect.stringContaining('Federation station') })
			);
		});

		it('does not refuse a busy agent when the directory differs only by a trailing slash', () => {
			const session = createMockSession({ id: 'session-1', state: 'busy' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				saveWithWorkingDirectory(result.current.handleSaveEditAgent, '/projects/myapp/');
			});

			expect(notifyToast).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].projectRoot).toBe('/projects/myapp');
		});

		it('keeps the directory when the agent started running before save', () => {
			const session = createMockSession({ id: 'session-1', state: 'busy' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				saveWithWorkingDirectory(result.current.handleSaveEditAgent, '/projects/moved');
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.name).toBe('Agent');
			expect(updated.cwd).toBe('/projects/myapp');
			expect(updated.projectRoot).toBe('/projects/myapp');
		});

		/** Save a provider change with the opt-in conversion (the last positional argument). */
		const saveConverting = (
			save: ReturnType<typeof useSessionLifecycle>['handleSaveEditAgent'],
			sessionId: string,
			name: string,
			toolType: Session['toolType']
		) =>
			(save as (...args: unknown[]) => void | Promise<void>)(
				sessionId,
				name,
				toolType,
				...Array(28).fill(undefined),
				true
			);

		it('switches without converting by default and parks every tab session', async () => {
			const open = createMockAITab({ id: 'open-tab', agentSessionId: 'claude-open' });
			const closed = createMockAITab({ id: 'closed-tab', agentSessionId: 'claude-closed' });
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				aiTabs: [open],
				closedTabHistory: [{ tab: closed, index: 0, closedAt: 1 }] as any,
				customPath: '/opt/claude',
				providerOverrides: { codex: { customPath: '/opt/codex' } },
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));
			await act(async () => {
				await result.current.handleSaveEditAgent(
					session.id,
					'My Agent',
					'codex',
					undefined,
					undefined,
					'/opt/codex'
				);
			});
			expect(requestProviderTranslation).not.toHaveBeenCalled();
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.toolType).toBe('codex');
			expect(updated.customPath).toBe('/opt/codex');
			expect(updated.providerOverrides?.['claude-code']).toMatchObject({
				customPath: '/opt/claude',
			});
			expect(updated.providerOverrides?.codex).toBeUndefined();
			expect(updated.aiTabs[0]).toMatchObject({
				id: 'open-tab',
				agentSessionId: null,
				providerSessions: { 'claude-code': { agentSessionId: 'claude-open' } },
			});
			// A closed tab is parked too, so reopening it never resumes a Claude ID on Codex.
			expect(updated.closedTabHistory?.[0].tab).toMatchObject({
				agentSessionId: null,
				providerSessions: { 'claude-code': { agentSessionId: 'claude-closed' } },
			});
		});

		it('refuses a plain switch while a conversion holds the agent', async () => {
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				providerMigration: {
					operationId: 'op',
					destination: 'codex',
					state: 'deferred',
					verification: 'unverified',
				},
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));
			await expect(
				result.current.handleSaveEditAgent(session.id, 'My Agent', 'codex')
			).rejects.toThrow('conversion is in progress');
			expect(useSessionStore.getState().sessions[0]).toBe(session);
		});

		it('switches open tabs while preserving an unreadable closed native session for later', async () => {
			const closed = createMockAITab({
				id: 'closed',
				agentSessionId: 'missing-native',
				inputValue: 'kept draft',
			});
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				closedTabHistory: [{ tab: closed, index: 1, closedAt: 1 }],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));
			await act(async () => {
				await saveConverting(result.current.handleSaveEditAgent, session.id, 'Agent', 'codex');
			});
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.toolType).toBe('codex');
			expect(updated.closedTabHistory[0].tab).toMatchObject({
				agentSessionId: null,
				inputValue: 'kept draft',
				providerSessions: { 'claude-code': { agentSessionId: 'missing-native' } },
			});
			expect(requestProviderTranslation).toHaveBeenCalledTimes(1);
		});
		it('keeps the source and every tab intact when the shared migration refuses', async () => {
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				aiTabs: [createMockAITab({ id: 'old-tab', agentSessionId: 'claude-session' })],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			vi.mocked(requestProviderTranslation).mockResolvedValue({
				success: false,
				error: 'missing attachment',
			});
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));
			const args: Parameters<typeof result.current.handleSaveEditAgent> = [
				session.id,
				'My Agent',
				'codex',
			];
			args[30] = true;
			args[31] = true;
			await expect(result.current.handleSaveEditAgent(...args)).rejects.toThrow(
				'missing attachment'
			);
			expect(useSessionStore.getState().sessions[0]).toBe(session);
			expect(requestProviderTranslation).toHaveBeenCalledWith(
				expect.objectContaining({
					agentId: session.id,
					destination: 'codex',
					action: 'apply',
					projectResourcesIntoRepo: true,
				}),
				{ waitForDeferred: true }
			);
		});

		it('waits for shared mapping commit, then applies normal edits without resetting state', async () => {
			const tab = createMockAITab({
				id: 'old-tab',
				agentSessionId: 'claude-session',
				inputValue: 'draft',
			});
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code',
				aiTabs: [tab],
				filePreviewTabs: [createMockFileTab({ id: 'file' })],
				executionQueue: [{ id: 'queued', tabId: tab.id }] as any,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			vi.mocked(requestProviderTranslation).mockImplementation(async () => {
				useSessionStore.setState({
					sessions: [
						commitTranslationSession(session, 'codex', 'operation', [
							{
								tabId: tab.id,
								sourceSessionId: tab.agentSessionId,
								destinationSessionId: 'codex-imported',
								artifacts: [],
								lineage: {},
							},
						]),
					],
				});
				return { success: true };
			});
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));
			await act(async () => {
				await saveConverting(
					result.current.handleSaveEditAgent,
					session.id,
					'Changed Name',
					'codex'
				);
			});
			const updated = useSessionStore.getState().sessions[0];
			expect(updated).toMatchObject({
				id: session.id,
				toolType: 'codex',
				name: 'Changed Name',
				projectRoot: session.projectRoot,
				cwd: session.cwd,
			});
			expect(updated.aiTabs[0]).toMatchObject({
				id: tab.id,
				agentSessionId: 'codex-imported',
				inputValue: 'draft',
			});
			expect(updated.filePreviewTabs).toEqual(session.filePreviewTabs);
			expect(updated.executionQueue).toBe(session.executionQueue);
		});

		it('does not reset tabs when toolType is same as current', () => {
			const tab = createMockAITab({ id: 'my-tab', agentSessionId: 'my-session' });
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code' as any,
				aiTabs: [tab],
				activeTabId: 'my-tab',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleSaveEditAgent(
					'session-1',
					'Same Provider',
					'claude-code' as any // Same provider
				);
			});

			const updated = useSessionStore.getState().sessions[0];
			// Tabs should NOT be reset
			expect(updated.aiTabs).toHaveLength(1);
			expect(updated.aiTabs[0].id).toBe('my-tab');
			expect(updated.activeTabId).toBe('my-tab');
			// Process should NOT be killed
			expect((window as any).maestro.process.kill).not.toHaveBeenCalled();
		});
	});

	// ======================================================================
	// handleRenameTab
	// ======================================================================

	describe('handleRenameTab', () => {
		it.each([false, true])(
			'renames the native owner with pending translation %s',
			async (pending) => {
				const tab = createMockAITab({
					id: 'tab-1',
					tabProvider: pending ? 'claude-code' : 'codex',
					agentSessionId: pending ? 'stale-claude' : 'codex-native',
					...(pending
						? {
								pendingTranslation: 'codex' as const,
								providerSessions: { codex: { agentSessionId: 'codex-native' } },
							}
						: {}),
				});
				const session = createMockSession({
					id: 'session-1',
					toolType: 'claude-code',
					aiTabs: [tab],
					activeTabId: tab.id,
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
				useModalStore.getState().openModal('renameTab', { tabId: tab.id, initialName: '' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));
				await act(async () => {
					await result.current.handleRenameTab('Owned name');
				});
				expect(window.maestro.agentSessions.setSessionName).toHaveBeenCalledWith(
					'codex',
					session.projectRoot,
					'codex-native',
					'Owned name'
				);
				expect(window.maestro.claude.updateSessionName).not.toHaveBeenCalled();
				expect(window.maestro.history.updateSessionName).toHaveBeenCalledWith(
					'codex-native',
					'Owned name',
					'codex',
					session.id
				);
				expect(useSessionStore.getState().sessions[0].aiTabs[0].agentSessionId).toBe(
					tab.agentSessionId
				);
			}
		);

		it('renames the tab the same way for a local, an SSH, and a hosted agent (mode parity)', async () => {
			// docs/parity/agent-ux-parity.md, Tab bar: only the transport differs. A hosted
			// agent's rename also reaches its host (`federation.act`).
			const federationAct = vi.fn().mockResolvedValue({ ok: true, result: { kind: 'rename-tab' } });
			(window as any).maestro.federation = { act: federationAct };
			useSettingsStore.setState({ federationHostedAgents: true } as any);
			const { peer } = replacePeerAgents(
				createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
				[{ id: 'h1', name: 'Docs', toolType: 'claude-code', aiTabs: [{ id: 'tab-1' }] }],
				[],
				1
			);
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
			try {
				const outcomes = [];
				for (const mode of AGENT_MODES) {
					const session = createModeSession(mode, {
						id: 'session-1',
						name: 'Test Agent',
						cwd: '/projects/myapp',
						toolType: 'claude-code' as any,
						aiTabs: [createMockAITab({ id: 'tab-1', agentSessionId: 'agent-123', name: 'Old' })],
						activeTabId: 'tab-1',
					});
					useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
					useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: 'Old' });
					const { result, unmount } = renderHook(() => useSessionLifecycle(createDeps()));
					let saved;
					await act(async () => {
						saved = await result.current.handleRenameTab('New Tab Name');
					});
					const tab = useSessionStore.getState().sessions[0].aiTabs[0];
					unmount();
					outcomes.push({ name: tab.name, isGeneratingName: tab.isGeneratingName, saved });
				}
				expect(outcomes[0]).toEqual({
					name: 'New Tab Name',
					isGeneratingName: false,
					saved: { saved: true },
				});
				expect(outcomes[1]).toEqual(outcomes[0]);
				expect(outcomes[2]).toEqual(outcomes[0]);
				expect(federationAct.mock.calls.map((call) => call[2])).toEqual([
					{ kind: 'rename-tab', tabId: 'tab-1', name: 'New Tab Name' },
				]);
			} finally {
				useSettingsStore.setState({ federationHostedAgents: false } as any);
				usePeerMirrorStore.setState({ peers: {} } as any);
			}
		});

		it('keeps the old name and answers the host reason when a hosted rename is refused (P6)', async () => {
			// The Rename Tab modal stays open on this answer, with what the person typed.
			const federationAct = vi
				.fn()
				.mockResolvedValue({ ok: false, error: 'The host could not rename the tab.' });
			(window as any).maestro.federation = { act: federationAct };
			useSettingsStore.setState({ federationHostedAgents: true } as any);
			const { peer } = replacePeerAgents(
				createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
				[{ id: 'h1', name: 'Docs', toolType: 'claude-code', aiTabs: [{ id: 'tab-1' }] }],
				[],
				1
			);
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
			try {
				useSessionStore.setState({
					sessions: [
						createModeSession('hosted', {
							id: 'session-1',
							aiTabs: [createMockAITab({ id: 'tab-1', agentSessionId: 'agent-123', name: 'Old' })],
							activeTabId: 'tab-1',
						}),
					],
					activeSessionId: 'session-1',
				});
				useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: 'Old' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));
				let saved;
				await act(async () => {
					saved = await result.current.handleRenameTab('New Tab Name');
				});
				expect(saved).toEqual({ saved: false, reason: 'The host could not rename the tab.' });
				expect(useSessionStore.getState().sessions[0].aiTabs[0].name).toBe('Old');
				expect(notifyToast).not.toHaveBeenCalled();
				expect(window.maestro.history.updateSessionName).not.toHaveBeenCalled();
			} finally {
				useSettingsStore.setState({ federationHostedAgents: false } as any);
				usePeerMirrorStore.setState({ peers: {} } as any);
			}
		});

		it('renames tab and persists to claude session storage', () => {
			const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'agent-123', name: 'Old' });
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code' as any,
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: 'Old' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('New Tab Name');
			});

			const updated = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(updated.name).toBe('New Tab Name');
			expect(updated.isGeneratingName).toBe(false);
			expect(window.maestro.claude.updateSessionName).toHaveBeenCalledWith(
				'/projects/myapp',
				'agent-123',
				'New Tab Name'
			);
			expect(window.maestro.history.updateSessionName).toHaveBeenCalledWith(
				'agent-123',
				'New Tab Name',
				'claude-code',
				'session-1'
			);
		});

		it.each([
			['grok', undefined],
			['grok', 'claude-code'],
			['codex', 'grok'],
			['claude-code', 'grok'],
		] as const)(
			'keeps %s labels local with retained owner %s through reload',
			async (toolType, turnProvider) => {
				const binding = {
					version: 1,
					state: 'bound',
					provider: 'grok',
					nativeSessionId: 'shared-native',
					accountRef: 'account-a',
					host: { kind: 'local', identity: 'machine-a' },
					cwd: '/projects/myapp',
				} as const;
				const tab = createMockAITab({
					id: 'tab-1',
					name: 'Before',
					agentSessionId: binding.nativeSessionId,
					nativeSessionBinding: { ...binding, provider: toolType },
					turnProvider,
					isGeneratingName: true,
					providerSessions:
						toolType === 'grok'
							? undefined
							: {
									grok: { agentSessionId: binding.nativeSessionId, nativeSessionBinding: binding },
								},
				});
				const sibling = createMockAITab({ ...tab, id: 'tab-2', name: 'Sibling' });
				const session = createMockSession({ id: 'session-1', toolType, aiTabs: [tab, sibling] });
				const others = [
					{ ...binding, accountRef: 'account-b' },
					{ ...binding, host: { kind: 'ssh' as const, identity: 'endpoint-b' } },
				].map((nativeSessionBinding, index) =>
					createMockSession({
						id: `other-${index}`,
						toolType: 'grok',
						aiTabs: [
							createMockAITab({
								...tab,
								name: `Other ${index}`,
								nativeSessionBinding,
								providerSessions: undefined,
								turnProvider: undefined,
							}),
						],
					})
				);
				useSessionStore.setState({ sessions: [session, ...others], activeSessionId: session.id });
				useModalStore.getState().openModal('renameTab', { tabId: tab.id, initialName: tab.name! });

				for (const label of ['Maestro label', '']) {
					const view = renderHook(() => useSessionLifecycle(createDeps()));
					await act(async () => {
						await view.result.current.handleRenameTab(label);
					});
					const [updated, ...untouched] = useSessionStore.getState().sessions;
					expect(updated.aiTabs[0]).toEqual({
						...tab,
						name: label || null,
						isGeneratingName: false,
					});
					expect(updated.aiTabs[1]).toBe(sibling);
					expect(untouched).toEqual(others);
					expect(window.maestro.agentSessions.setSessionName).not.toHaveBeenCalled();
					expect(window.maestro.claude.updateSessionName).not.toHaveBeenCalled();
					expect(window.maestro.history.updateSessionName).not.toHaveBeenCalled();

					// Exercise the production serializer and startup restoration, with IPC in memory.
					const saved = JSON.parse(JSON.stringify(prepareSessionForPersistence(updated)));
					view.unmount();
					vi.mocked(window.maestro.sessions.getAll).mockResolvedValueOnce([saved] as never);
					vi.mocked(window.maestro.sessions.getActiveSessionId).mockResolvedValueOnce(
						session.id as never
					);
					vi.mocked(window.maestro.groups.getAll).mockResolvedValueOnce([] as never);
					vi.mocked(window.maestro.groupChat.list).mockResolvedValueOnce([] as never);
					vi.mocked(window.maestro.agents.get).mockResolvedValue({ id: toolType } as never);
					vi.mocked(window.maestro.terminalScrollback.prune).mockResolvedValueOnce(0 as never);
					vi.mocked(window.maestro.git.isRepo).mockResolvedValue(false as never);
					vi.mocked(window.maestro.process.getActiveProcesses).mockResolvedValueOnce([] as never);
					act(() => useSessionStore.setState({ sessions: [], sessionsLoaded: false }));
					const restoration = renderHook(() => useSessionRestoration());
					await act(async () => {});
					expect(useSessionStore.getState().sessionsReadOk).toBe(true);
					expect(useSessionStore.getState().sessionsLoaded).toBe(true);
					const reloaded = useSessionStore.getState().sessions[0];
					expect(reloaded.aiPid).toBe(0);
					expect(reloaded.aiTabs[0]).toMatchObject({
						name: label || null,
						agentSessionId: binding.nativeSessionId,
						nativeSessionBinding: tab.nativeSessionBinding,
						isGeneratingName: false,
					});
					expect(reloaded.aiTabs[0].providerSessions).toEqual(tab.providerSessions);
					expect(reloaded.aiTabs[1].name).toBe('Sibling');
					expect(window.maestro.agentSessions.setSessionName).not.toHaveBeenCalled();
					expect(window.maestro.history.updateSessionName).not.toHaveBeenCalled();
					restoration.unmount();
					// Re-seed for the clearing case without retaining restored runtime fields.
					act(() => useSessionStore.setState({ sessions: [session, ...others] }));
				}
				expect(captureException).not.toHaveBeenCalled();
			}
		);

		it.each(['claude-code', 'codex'] as const)(
			'reports unexpected %s naming failures while preserving the local label',
			async (toolType) => {
				const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'native' });
				useSessionStore.setState({
					sessions: [createMockSession({ id: 'session-1', toolType, aiTabs: [tab] })],
					activeSessionId: 'session-1',
				});
				useModalStore.getState().openModal('renameTab', { tabId: tab.id, initialName: '' });
				const failure = new Error('metadata unavailable');
				const write =
					toolType === 'claude-code'
						? window.maestro.claude.updateSessionName
						: window.maestro.agentSessions.setSessionName;
				vi.mocked(write).mockRejectedValueOnce(failure);
				const historyFailure = new Error('History unavailable');
				vi.mocked(window.maestro.history.updateSessionName).mockRejectedValueOnce(historyFailure);
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));
				await act(async () => result.current.handleRenameTab('Local name'));
				expect(useSessionStore.getState().sessions[0].aiTabs[0].name).toBe('Local name');
				expect(captureException).toHaveBeenCalledWith(
					failure,
					expect.objectContaining({
						extra: expect.objectContaining({
							operation:
								toolType === 'claude-code' ? 'persist-tab-name-claude' : 'persist-tab-name-agent',
						}),
					})
				);
				expect(captureException).toHaveBeenCalledWith(historyFailure, {
					extra: { agentSessionId: 'native', operation: 'update-history-session-name' },
				});
			}
		);

		it('sends a rename made in the browser to the desktop, which writes the records', async () => {
			runtimeMocks.isWebDesktop.mockReturnValue(true);
			const requestRenameTab = vi.fn().mockResolvedValue({ success: true });
			(window as any).maestro.web = { requestRenameTab };
			const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'agent-123', name: 'Old' });
			const session = createMockSession({ id: 'session-1', aiTabs: [tab], activeTabId: 'tab-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: 'Old' });
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				result.current.handleRenameTab('New Tab Name');
			});

			expect(requestRenameTab).toHaveBeenCalledWith('session-1', 'tab-1', 'New Tab Name');
			expect(useSessionStore.getState().sessions[0].aiTabs[0].name).toBe('New Tab Name');
			expect(window.maestro.claude.updateSessionName).not.toHaveBeenCalled();
			expect(window.maestro.history.updateSessionName).not.toHaveBeenCalled();
		});

		it('keeps the Rename Tab modal open when the desktop refuses a browser rename', async () => {
			runtimeMocks.isWebDesktop.mockReturnValue(true);
			const requestRenameTab = vi.fn().mockResolvedValue({ success: false, error: 'Host said no' });
			(window as any).maestro.web = { requestRenameTab };
			const tab = createMockAITab({ id: 'tab-1', name: 'Old' });
			const session = createMockSession({ id: 'session-1', aiTabs: [tab], activeTabId: 'tab-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: 'Old' });
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			let outcome: unknown;
			await act(async () => {
				outcome = await result.current.handleRenameTab('New Tab Name');
			});

			expect(outcome).toEqual({ saved: false, reason: 'The desktop did not rename the tab.' });
			expect(useSessionStore.getState().sessions[0].aiTabs[0].name).toBe('Old');
		});

		// A terminal tile inside a tiled group renames through this same modal, so the
		// commit must land on terminalTabs[].name (the tile title reads it back).
		it('renames a terminal tab that lives in a tiled group', () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [createMockAITab({ id: 'tab-1' })],
				activeTabId: 'tab-1',
				terminalTabs: [{ id: 'term-1', name: null } as any],
				activeGroupId: 'group-1',
				tabGroups: [
					{
						id: 'group-1',
						name: 'Group: Terminal 1',
						focusedPaneId: 'leaf-term',
						createdAt: 0,
						layout: {
							kind: 'split',
							id: 'split-1',
							direction: 'row',
							sizes: [0.5, 0.5],
							children: [
								{ kind: 'leaf', id: 'leaf-ai', tab: { type: 'ai', id: 'tab-1' } },
								{ kind: 'leaf', id: 'leaf-term', tab: { type: 'terminal', id: 'term-1' } },
							],
						},
					} as any,
				],
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'term-1', initialName: '' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('Build Logs');
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.terminalTabs[0].name).toBe('Build Logs');
			// The group itself is untouched - only the tile was renamed.
			expect(updated.tabGroups?.[0].name).toBe('Group: Terminal 1');
		});

		it('persists to agentSessions for non-claude agents', () => {
			const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'agent-456' });
			const session = createMockSession({
				id: 'session-1',
				toolType: 'codex' as any,
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: '' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('Codex Tab');
			});

			expect(window.maestro.agentSessions.setSessionName).toHaveBeenCalledWith(
				'codex',
				'/projects/myapp',
				'agent-456',
				'Codex Tab'
			);
			expect(window.maestro.claude.updateSessionName).not.toHaveBeenCalled();
		});

		it('logs rename with context via logger', () => {
			const tab = createMockAITab({ id: 'tab-1', name: 'Old Name', agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: 'Old Name' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('New Name');
			});

			expect(window.maestro.logger.log).toHaveBeenCalledWith(
				'info',
				expect.stringContaining('Old Name'),
				'TabNaming',
				expect.objectContaining({
					tabId: 'tab-1',
					sessionId: 'session-1',
					oldName: 'Old Name',
					newName: 'New Name',
				})
			);
		});

		it('logs skip-persistence message when tab has no agentSessionId', () => {
			const tab = createMockAITab({ id: 'tab-1', agentSessionId: null });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: '' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('Named');
			});

			expect(window.maestro.logger.log).toHaveBeenCalledWith(
				'info',
				expect.stringContaining('skipping persistence'),
				'TabNaming',
				expect.objectContaining({ tabId: 'tab-1' })
			);
			expect(window.maestro.claude.updateSessionName).not.toHaveBeenCalled();
		});

		it('sets name to null when empty string is provided', () => {
			const tab = createMockAITab({ id: 'tab-1', name: 'Some Name', agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: 'Some Name' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('');
			});

			const updated = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(updated.name).toBeNull();
		});

		it('locks a browser tab name via customTitle without touching title', () => {
			const browserTab = {
				id: 'browser-1',
				url: 'https://example.com/page',
				title: 'Example Domain',
				createdAt: 0,
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			};
			const session = createMockSession({ id: 'session-1', browserTabs: [browserTab] });

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'browser-1', initialName: '' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('  My Tab  ');
			});

			const updated = useSessionStore.getState().sessions[0].browserTabs![0];
			expect(updated.customTitle).toBe('My Tab');
			// Underlying page title is preserved so it reappears once the name is cleared
			expect(updated.title).toBe('Example Domain');
		});

		it('clears a browser tab custom name when renamed to empty', () => {
			const browserTab = {
				id: 'browser-1',
				url: 'https://example.com/page',
				title: 'Example Domain',
				customTitle: 'My Tab',
				createdAt: 0,
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			};
			const session = createMockSession({ id: 'session-1', browserTabs: [browserTab] });

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore
				.getState()
				.openModal('renameTab', { tabId: 'browser-1', initialName: 'My Tab' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('   ');
			});

			const updated = useSessionStore.getState().sessions[0].browserTabs![0];
			expect(updated.customTitle).toBeUndefined();
			expect(updated.title).toBe('Example Domain');
		});

		it('locks a file tab name via customName without touching name', () => {
			const fileTab = createMockFileTab({ id: 'file-1', name: 'service' });
			const session = createMockSession({ id: 'session-1', filePreviewTabs: [fileTab] });

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'file-1', initialName: '' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('  My File  ');
			});

			const updated = useSessionStore.getState().sessions[0].filePreviewTabs[0];
			expect(updated.customName).toBe('My File');
			// Underlying filename is preserved so it reappears once the name is cleared
			expect(updated.name).toBe('service');
		});

		it('clears a file tab custom name when renamed to empty', () => {
			const fileTab = createMockFileTab({
				id: 'file-1',
				name: 'service',
				customName: 'My File',
			});
			const session = createMockSession({ id: 'session-1', filePreviewTabs: [fileTab] });

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'file-1', initialName: 'My File' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('   ');
			});

			const updated = useSessionStore.getState().sessions[0].filePreviewTabs[0];
			expect(updated.customName).toBeUndefined();
			expect(updated.name).toBe('service');
		});

		it('returns early if no active session', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: '' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('Test');
			});

			expect(window.maestro.logger.log).not.toHaveBeenCalled();
		});

		it('returns early if no renameTabId', () => {
			const session = createMockSession({ id: 'session-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			// Don't set renameTab modal data

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('Test');
			});

			expect(window.maestro.logger.log).not.toHaveBeenCalled();
		});

		it('renames a tiled tab group when renameTabId is a group id', () => {
			const tabA = createMockAITab({ id: 'tab-a', name: 'Alpha' });
			const tabB = createMockAITab({ id: 'tab-b', name: 'Beta' });
			const group = createGroupFromTabRefs(
				[
					{ type: 'ai', id: 'tab-a' },
					{ type: 'ai', id: 'tab-b' },
				],
				'Old Group'
			);
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tabA, tabB],
				tabGroups: [group],
				activeGroupId: group.id,
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore
				.getState()
				.openModal('renameTab', { tabId: group.id, initialName: 'Old Group' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('New Group');
			});

			const renamed = useSessionStore
				.getState()
				.sessions[0].tabGroups.find((g) => g.id === group.id);
			expect(renamed?.name).toBe('New Group');
			// Group renames don't touch agent session storage.
			expect(window.maestro.claude.updateSessionName).not.toHaveBeenCalled();
		});

		it('falls back to an auto name when a group is renamed to blank', () => {
			const tabA = createMockAITab({ id: 'tab-a', name: 'Alpha' });
			const tabB = createMockAITab({ id: 'tab-b', name: 'Beta' });
			const group = createGroupFromTabRefs(
				[
					{ type: 'ai', id: 'tab-a' },
					{ type: 'ai', id: 'tab-b' },
				],
				'Old Group'
			);
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tabA, tabB],
				tabGroups: [group],
				activeGroupId: group.id,
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore
				.getState()
				.openModal('renameTab', { tabId: group.id, initialName: 'Old Group' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('   ');
			});

			const renamed = useSessionStore
				.getState()
				.sessions[0].tabGroups.find((g) => g.id === group.id);
			expect(renamed?.name.trim().length).toBeGreaterThan(0);
			expect(renamed?.name).not.toBe('Old Group');
		});
	});

	// ======================================================================
	// performDeleteSession
	// ======================================================================

	describe('performDeleteSession', () => {
		it('records session closure in stats before cleanup', async () => {
			const session = createMockSession({ id: 'session-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			expect(window.maestro.stats.recordSessionClosed).toHaveBeenCalledWith(
				'session-1',
				expect.any(Number)
			);
		});

		it('kills AI, legacy terminal, and terminal tab PTY processes', async () => {
			const session = createMockSession({
				id: 'session-1',
				terminalTabs: [
					{
						id: 'tab-t1',
						name: null,
						shellType: 'zsh',
						pid: 111,
						cwd: '/tmp',
						createdAt: Date.now(),
						state: 'idle',
					},
					{
						id: 'tab-t2',
						name: null,
						shellType: 'zsh',
						pid: 222,
						cwd: '/tmp',
						createdAt: Date.now(),
						state: 'idle',
					},
				],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			expect(window.maestro.process.kill).toHaveBeenCalledWith('session-1-ai');
			expect(window.maestro.process.kill).toHaveBeenCalledWith('session-1-terminal');
			expect(window.maestro.process.kill).toHaveBeenCalledWith('session-1-terminal-tab-t1');
			expect(window.maestro.process.kill).toHaveBeenCalledWith('session-1-terminal-tab-t2');
		});

		it('deletes all associated playbooks', async () => {
			const session = createMockSession({ id: 'session-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			expect(window.maestro.playbooks.deleteAll).toHaveBeenCalledWith('session-1');
		});

		it('removes session from store and activates next session', async () => {
			const session1 = createMockSession({ id: 'session-1' });
			const session2 = createMockSession({ id: 'session-2' });
			useSessionStore.setState({
				sessions: [session1, session2],
				activeSessionId: 'session-1',
			});

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session1, false);
			});

			const state = useSessionStore.getState();
			expect(state.sessions).toHaveLength(1);
			expect(state.sessions[0].id).toBe('session-2');
			expect(state.activeSessionId).toBe('session-2');
		});

		it('clears activeSessionId when last session is deleted', async () => {
			const session = createMockSession({ id: 'session-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			const state = useSessionStore.getState();
			expect(state.sessions).toHaveLength(0);
			expect(state.activeSessionId).toBe('');
		});

		it('flushes session persistence immediately via setTimeout', async () => {
			const session = createMockSession({ id: 'session-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			expect(mockFlushSessionPersistence).not.toHaveBeenCalled();

			act(() => {
				vi.runAllTimers();
			});

			expect(mockFlushSessionPersistence).toHaveBeenCalledOnce();
		});

		it('tracks worktree path to prevent re-discovery', async () => {
			const session = createMockSession({
				id: 'session-1',
				cwd: '/worktrees/my-branch',
				worktreeParentPath: '/repo/.git/worktrees',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			expect(mockSetRemovedWorktreePaths).toHaveBeenCalled();
			// Verify the setter is called with a function that adds the cwd
			const setterFn = mockSetRemovedWorktreePaths.mock.calls[0][0];
			const result2 = setterFn(new Set());
			expect(result2.has('/worktrees/my-branch')).toBe(true);
		});

		it('does not track worktree path when session is not a worktree', async () => {
			const session = createMockSession({ id: 'session-1', cwd: '/normal/path' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			expect(mockSetRemovedWorktreePaths).not.toHaveBeenCalled();
		});

		it('trashes working directory when eraseWorkingDirectory is true', async () => {
			const session = createMockSession({ id: 'session-1', cwd: '/projects/myapp' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, true);
			});

			expect(window.maestro.shell.trashItem).toHaveBeenCalledWith('/projects/myapp');
		});

		it.each([true, false])(
			'keeps station rows and their resources when individual removal requests erase=%s',
			async (erase) => {
				const session = createMockSession({
					id: 'station-row',
					cwd: '/projects/myapp',
					liftedTo: { peer: 'station', agentId: 'host-agent', at: 1, stationRemoteId: 'remote-1' },
				});
				const local = createMockSession({ id: 'local-row', cwd: session.cwd });
				useSessionStore.setState({ sessions: [session, local], activeSessionId: session.id });

				const { result } = renderHook(() => useSessionLifecycle(createDeps()));
				await act(async () => {
					await result.current.performDeleteSession(session, erase);
				});

				expect(window.maestro.shell.trashItem).not.toHaveBeenCalled();
				expect(window.maestro.playbooks.deleteAll).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions).toEqual([session, local]);
				expect(useSessionStore.getState().activeSessionId).toBe(session.id);
				expect(notifyToast).toHaveBeenCalledWith(
					expect.objectContaining({ message: expect.stringContaining('Unlink Station') })
				);
			}
		);

		it('removes an independently managed hosted row without trashing its checkout', async () => {
			const session = createMockSession({
				id: 'hosted-row',
				cwd: '/projects/myapp',
				liftedTo: { peer: 'station', agentId: 'host-agent', at: 1 },
			});
			const local = createMockSession({ id: 'local-row', cwd: session.cwd });
			useSessionStore.setState({ sessions: [session, local], activeSessionId: session.id });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));
			await act(async () => {
				await result.current.performDeleteSession(session, true);
			});

			expect(window.maestro.shell.trashItem).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions).toEqual([local]);
		});

		it('does not trash working directory when eraseWorkingDirectory is false', async () => {
			const session = createMockSession({ id: 'session-1', cwd: '/projects/myapp' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			expect(window.maestro.shell.trashItem).not.toHaveBeenCalled();
		});

		it('continues cleanup even if process kill fails', async () => {
			(window.maestro.process.kill as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Process not found')
			);
			const session = createMockSession({ id: 'session-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			// Should still have removed the session
			expect(useSessionStore.getState().sessions).toHaveLength(0);
			expect(window.maestro.playbooks.deleteAll).toHaveBeenCalled();
		});

		it('shows error toast if trashItem fails', async () => {
			(window.maestro.shell.trashItem as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Permission denied')
			);
			const session = createMockSession({ id: 'session-1', cwd: '/projects/myapp' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, true);
			});

			// Session should still be removed even though trash failed
			expect(useSessionStore.getState().sessions).toHaveLength(0);
		});
	});

	// ======================================================================
	// showConfirmation
	// ======================================================================

	describe('showConfirmation', () => {
		it('opens confirm modal with message and callback', () => {
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));
			const onConfirm = vi.fn();

			act(() => {
				result.current.showConfirmation('Delete session?', onConfirm);
			});

			expect(useModalStore.getState().isOpen('confirm')).toBe(true);
			const data = useModalStore.getState().getData('confirm');
			expect(data?.message).toBe('Delete session?');
			expect(data?.onConfirm).toBe(onConfirm);
		});
	});

	// ======================================================================
	// toggleTabStar
	// ======================================================================

	describe('toggleTabStar', () => {
		it('toggles starred from false to true and persists for claude-code', () => {
			const tab = createMockAITab({ id: 'tab-1', starred: false, agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code' as any,
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			const updated = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(updated.starred).toBe(true);
			expect(window.maestro.claude.updateSessionStarred).toHaveBeenCalledWith(
				'/projects/myapp',
				'ag-1',
				true
			);
		});

		it('sends a star made in the browser to the desktop, which writes the record', async () => {
			runtimeMocks.isWebDesktop.mockReturnValue(true);
			const requestStarTab = vi.fn().mockResolvedValue({ success: true });
			(window as any).maestro.web = { requestStarTab };
			const tab = createMockAITab({ id: 'tab-1', starred: false, agentSessionId: 'ag-1' });
			const session = createMockSession({ id: 'session-1', aiTabs: [tab], activeTabId: 'tab-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				result.current.toggleTabStar();
			});

			expect(requestStarTab).toHaveBeenCalledWith('session-1', 'tab-1', true);
			expect(useSessionStore.getState().sessions[0].aiTabs[0].starred).toBe(true);
			expect(window.maestro.claude.updateSessionStarred).not.toHaveBeenCalled();
		});

		it('toggles starred from true to false', () => {
			const tab = createMockAITab({ id: 'tab-1', starred: true, agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			const updated = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(updated.starred).toBe(false);
			expect(window.maestro.claude.updateSessionStarred).toHaveBeenCalledWith(
				'/projects/myapp',
				'ag-1',
				false
			);
		});

		it('persists via agentSessions for non-claude agents', () => {
			const tab = createMockAITab({ id: 'tab-1', starred: false, agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				toolType: 'codex' as any,
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			expect(window.maestro.agentSessions.setSessionStarred).toHaveBeenCalledWith(
				'codex',
				'/projects/myapp',
				'ag-1',
				true
			);
			expect(window.maestro.claude.updateSessionStarred).not.toHaveBeenCalled();
		});

		it('skips persistence when tab has no agentSessionId', () => {
			const tab = createMockAITab({ id: 'tab-1', starred: false, agentSessionId: null });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			const updated = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(updated.starred).toBe(true);
			expect(window.maestro.claude.updateSessionStarred).not.toHaveBeenCalled();
			expect(window.maestro.agentSessions.setSessionStarred).not.toHaveBeenCalled();
		});

		it('returns early if no active session', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: '' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			expect(window.maestro.claude.updateSessionStarred).not.toHaveBeenCalled();
		});

		it('returns early if no active tab', () => {
			const session = createMockSession({ id: 'session-1', aiTabs: [], activeTabId: '' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			expect(window.maestro.claude.updateSessionStarred).not.toHaveBeenCalled();
		});

		it('is a no-op when the active view is a terminal tab', () => {
			const tab = createMockAITab({ id: 'tab-1', starred: false, agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				inputMode: 'terminal',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			expect(useSessionStore.getState().sessions[0].aiTabs[0].starred).toBe(false);
			expect(window.maestro.claude.updateSessionStarred).not.toHaveBeenCalled();
		});

		it('is a no-op when a file preview tab is focused', () => {
			const tab = createMockAITab({ id: 'tab-1', starred: false, agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				activeFileTabId: 'file-tab-1',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			expect(useSessionStore.getState().sessions[0].aiTabs[0].starred).toBe(false);
			expect(window.maestro.claude.updateSessionStarred).not.toHaveBeenCalled();
		});

		it('is a no-op when a browser tab is focused', () => {
			const tab = createMockAITab({ id: 'tab-1', starred: false, agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				activeBrowserTabId: 'browser-tab-1',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			expect(useSessionStore.getState().sessions[0].aiTabs[0].starred).toBe(false);
			expect(window.maestro.claude.updateSessionStarred).not.toHaveBeenCalled();
		});

		it('is a no-op when a group chat room is open', () => {
			const tab = createMockAITab({ id: 'tab-1', starred: false, agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				toolType: 'claude-code' as any,
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useGroupChatStore.setState({ activeGroupChatId: 'chat-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			expect(useSessionStore.getState().sessions[0].aiTabs[0].starred).toBe(false);
			expect(window.maestro.claude.updateSessionStarred).not.toHaveBeenCalled();
		});
	});

	// ======================================================================
	// toggleTabUnread
	// ======================================================================

	describe('toggleTabUnread', () => {
		it.each([true, false])(
			'sends the choice made in the browser to the desktop: %s',
			async (to) => {
				runtimeMocks.isWebDesktop.mockReturnValue(true);
				const requestMarkTabUnread = vi.fn().mockResolvedValue({ success: true });
				(window as any).maestro.web = { requestMarkTabUnread };
				const session = createMockSession({
					id: 'session-1',
					aiTabs: [createMockAITab({ id: 'tab-1', hasUnread: !to })],
					activeTabId: 'tab-1',
				});
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { result } = renderHook(() => useSessionLifecycle(createDeps()));

				await act(async () => {
					result.current.toggleTabUnread();
				});

				expect(requestMarkTabUnread).toHaveBeenCalledWith('session-1', 'tab-1', to);
				expect(useSessionStore.getState().sessions[0].aiTabs[0].hasUnread).toBe(to);
			}
		);

		it('toggles hasUnread from false to true', () => {
			const tab = createMockAITab({ id: 'tab-1', hasUnread: false });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabUnread();
			});

			const updated = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(updated.hasUnread).toBe(true);
		});

		it('toggles hasUnread from true to false', () => {
			const tab = createMockAITab({ id: 'tab-1', hasUnread: true });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabUnread();
			});

			const updated = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(updated.hasUnread).toBe(false);
		});

		it('returns early if no active session', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: '' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			const sessionsBefore = useSessionStore.getState().sessions;

			act(() => {
				result.current.toggleTabUnread();
			});

			expect(useSessionStore.getState().sessions).toEqual(sessionsBefore);
		});

		it('only affects the targeted tab, leaves others unchanged', () => {
			const tab1 = createMockAITab({ id: 'tab-1', hasUnread: false });
			const tab2 = createMockAITab({ id: 'tab-2', hasUnread: true });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab1, tab2],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabUnread();
			});

			const tabs = useSessionStore.getState().sessions[0].aiTabs;
			expect(tabs[0].hasUnread).toBe(true); // toggled
			expect(tabs[1].hasUnread).toBe(true); // unchanged
		});
	});

	// ======================================================================
	// toggleUnreadFilter
	// ======================================================================

	describe('toggleUnreadFilter', () => {
		it('saves active tab and enables filter when entering filter mode', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useUIStore.setState({ showUnreadOnly: false, preFilterActiveTabId: null });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleUnreadFilter();
			});

			expect(useUIStore.getState().showUnreadOnly).toBe(true);
			expect(useUIStore.getState().preFilterActiveTabId).toBe('tab-1');
		});

		it('restores previous active tab when exiting filter mode', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab1, tab2],
				activeTabId: 'tab-2', // currently on tab-2
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useUIStore.setState({ showUnreadOnly: true, preFilterActiveTabId: 'tab-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleUnreadFilter();
			});

			expect(useUIStore.getState().showUnreadOnly).toBe(false);
			expect(useUIStore.getState().preFilterActiveTabId).toBeNull();
			// Should restore to tab-1 (the pre-filter tab)
			expect(useSessionStore.getState().sessions[0].activeTabId).toBe('tab-1');
		});

		it('does not restore tab if pre-filter tab no longer exists', () => {
			const tab2 = createMockAITab({ id: 'tab-2' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab2], // tab-1 no longer exists
				activeTabId: 'tab-2',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useUIStore.setState({ showUnreadOnly: true, preFilterActiveTabId: 'tab-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleUnreadFilter();
			});

			expect(useUIStore.getState().showUnreadOnly).toBe(false);
			// activeTabId should remain tab-2 (not restored to missing tab-1)
			expect(useSessionStore.getState().sessions[0].activeTabId).toBe('tab-2');
		});

		it('handles toggling when no active session', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: '' });
			useUIStore.setState({ showUnreadOnly: false, preFilterActiveTabId: null });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleUnreadFilter();
			});

			// Should still toggle the filter even without a session
			expect(useUIStore.getState().showUnreadOnly).toBe(true);
		});
	});

	// ======================================================================
	// Effects: Groups persistence
	// ======================================================================

	describe('groups persistence effect', () => {
		it('persists loaded groups after a group change', async () => {
			const groups = [{ id: 'g1', name: 'Group 1', emoji: '', collapsed: false }];
			useSessionStore.setState({ groups, initialLoadComplete: true, groupsLoaded: true });
			renderHook(() => useSessionLifecycle(createDeps()));
			expect(window.maestro.groups.setAll).not.toHaveBeenCalled();
			act(() => {
				useSessionStore.setState({
					groups: [...groups, { id: 'g2', name: 'Group 2', emoji: '', collapsed: false }],
				});
			});
			await vi.waitFor(() =>
				expect(window.maestro.groups.setAll).toHaveBeenCalledWith(
					[
						{ id: 'g1', name: 'Group 1', emoji: '', collapsed: false },
						{ id: 'g2', name: 'Group 2', emoji: '', collapsed: false },
					],
					expect.anything()
				)
			);
		});

		it('persists a successfully loaded empty registry when it first changes', async () => {
			useSessionStore.setState({ groups: [], initialLoadComplete: true, groupsLoaded: true });
			renderHook(() => useSessionLifecycle(createDeps()));
			expect(window.maestro.groups.setAll).not.toHaveBeenCalled();
			act(() => {
				useSessionStore.setState({
					groups: [{ id: 'g1', name: 'Group 1', emoji: '', collapsed: false }],
				});
			});
			await vi.waitFor(() =>
				expect(window.maestro.groups.setAll).toHaveBeenCalledWith(
					[{ id: 'g1', name: 'Group 1', emoji: '', collapsed: false }],
					expect.anything()
				)
			);
		});
		it('does not persist groups before initialLoadComplete', () => {
			const groups = [{ id: 'g1', name: 'Group 1', emoji: '', collapsed: false }];
			useSessionStore.setState({
				sessions: [],
				activeSessionId: '',
				groups,
				initialLoadComplete: false,
				groupsLoaded: true,
			});

			renderHook(() => useSessionLifecycle(createDeps()));

			expect(window.maestro.groups.setAll).not.toHaveBeenCalled();
		});

		// Regression: a group registry that was never successfully READ must never
		// be written back. `initialLoadComplete` is set in a `finally` and so is
		// true even when the groups read failed, which let an empty in-memory
		// registry overwrite a good one on disk and cost the user every group.
		it('does not persist groups when the registry was never loaded', () => {
			useSessionStore.setState({
				sessions: [],
				activeSessionId: '',
				groups: [],
				initialLoadComplete: true,
				groupsLoaded: false,
			});

			renderHook(() => useSessionLifecycle(createDeps()));

			expect(window.maestro.groups.setAll).not.toHaveBeenCalled();
		});

		it('does not persist a group change while the registry is unloaded', () => {
			useSessionStore.setState({
				sessions: [],
				activeSessionId: '',
				groups: [],
				initialLoadComplete: true,
				groupsLoaded: false,
			});

			renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				useSessionStore.setState({ groups: [] });
			});

			expect(window.maestro.groups.setAll).not.toHaveBeenCalled();
		});
	});

	// ======================================================================
	// Effects: Navigation history tracking
	// ======================================================================

	describe('navigation history tracking effect', () => {
		it('pushes navigation entry when active session exists', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'session-1',
				inputMode: 'ai' as any,
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useSessionLifecycle(createDeps()));

			expect(mockPushNavigation).toHaveBeenCalledWith({
				sessionId: 'session-1',
				tabId: 'tab-1',
				tabKind: 'ai',
			});
		});

		it('does not include tabId when session is in terminal mode', () => {
			const session = createMockSession({
				id: 'session-1',
				inputMode: 'terminal' as any,
				aiTabs: [],
				activeTabId: '',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useSessionLifecycle(createDeps()));

			expect(mockPushNavigation).toHaveBeenCalledWith({
				sessionId: 'session-1',
				tabId: undefined,
			});
		});

		it('does not push navigation when no active session', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: '' });

			renderHook(() => useSessionLifecycle(createDeps()));

			expect(mockPushNavigation).not.toHaveBeenCalled();
		});

		it('pushes new entry when active tab changes', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			const session = createMockSession({
				id: 'session-1',
				inputMode: 'ai' as any,
				aiTabs: [tab1, tab2],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { rerender } = renderHook(() => useSessionLifecycle(createDeps()));

			mockPushNavigation.mockClear();

			act(() => {
				useSessionStore
					.getState()
					.setSessions((prev) =>
						prev.map((s) => (s.id === 'session-1' ? { ...s, activeTabId: 'tab-2' } : s))
					);
			});

			rerender();

			expect(mockPushNavigation).toHaveBeenCalledWith({
				sessionId: 'session-1',
				tabId: 'tab-2',
				tabKind: 'ai',
			});
		});
	});

	// ======================================================================
	// Return value stability
	// ======================================================================

	describe('return value', () => {
		it('returns all expected callbacks', () => {
			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			expect(result.current.handleSaveEditAgent).toBeTypeOf('function');
			expect(result.current.handleRenameTab).toBeTypeOf('function');
			expect(result.current.performDeleteSession).toBeTypeOf('function');
			expect(result.current.showConfirmation).toBeTypeOf('function');
			expect(result.current.toggleTabStar).toBeTypeOf('function');
			expect(result.current.toggleTabUnread).toBeTypeOf('function');
			expect(result.current.toggleUnreadFilter).toBeTypeOf('function');
		});
	});

	// ======================================================================
	// handleSaveEditAgent edge cases
	// ======================================================================

	describe('handleSaveEditAgent edge cases', () => {
		it('does not modify sessions when sessionId does not match any session', () => {
			const session = createMockSession({ id: 'session-1', name: 'Original' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleSaveEditAgent('non-existent-id', 'New Name');
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions).toHaveLength(1);
			expect(sessions[0].name).toBe('Original');
		});

		it('updates session name to empty string when provided', () => {
			const session = createMockSession({ id: 'session-1', name: 'Old Name' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleSaveEditAgent('session-1', '');
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.name).toBe('');
		});
	});

	// ======================================================================
	// handleRenameTab edge cases
	// ======================================================================

	describe('handleRenameTab edge cases', () => {
		it('still updates session when renameTabId does not match any tab in aiTabs', () => {
			const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'ag-1', name: 'Tab 1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			// Set renameTabId to a tab that doesn't exist in the session
			useModalStore.getState().openModal('renameTab', { tabId: 'tab-999', initialName: '' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('New Name');
			});

			// The tab with id tab-1 should remain unchanged (renameTabId=tab-999 doesn't match)
			const updatedTab = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(updatedTab.name).toBe('Tab 1');
			// Logger should still be called with undefined tab fields
			expect(window.maestro.logger.log).toHaveBeenCalledWith(
				'info',
				expect.any(String),
				'TabNaming',
				expect.objectContaining({
					tabId: 'tab-999',
					sessionId: 'session-1',
				})
			);
		});

		it('clears isGeneratingName when renaming a tab that has isGeneratingName=true', () => {
			const tab = createMockAITab({
				id: 'tab-1',
				agentSessionId: 'ag-1',
				name: 'Auto Name',
				isGeneratingName: true,
			} as any);
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: 'Auto Name' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('Manual Name');
			});

			const updated = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(updated.name).toBe('Manual Name');
			expect(updated.isGeneratingName).toBe(false);
		});

		it('uses claude-code persistence path when toolType is undefined', () => {
			const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				toolType: undefined as any,
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useModalStore.getState().openModal('renameTab', { tabId: 'tab-1', initialName: '' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.handleRenameTab('Renamed');
			});

			// Should fall back to claude-code path when toolType is falsy
			expect(window.maestro.claude.updateSessionName).toHaveBeenCalledWith(
				'/projects/myapp',
				'ag-1',
				'Renamed'
			);
			expect(window.maestro.agentSessions.setSessionName).not.toHaveBeenCalled();
		});
	});

	// ======================================================================
	// performDeleteSession edge cases
	// ======================================================================

	describe('performDeleteSession edge cases', () => {
		it('continues cleanup when playbooks.deleteAll throws an error', async () => {
			(window.maestro.playbooks.deleteAll as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Storage error')
			);
			const session = createMockSession({ id: 'session-1', cwd: '/projects/myapp' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			// Session should still be removed despite playbook deletion failure
			expect(useSessionStore.getState().sessions).toHaveLength(0);
			expect(useSessionStore.getState().activeSessionId).toBe('');
		});

		it('does not trash when session has no cwd', async () => {
			const session = createMockSession({
				id: 'session-1',
				cwd: '' as any,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, true);
			});

			// eraseWorkingDirectory is true but cwd is empty, so trashItem should not be called
			expect(window.maestro.shell.trashItem).not.toHaveBeenCalled();
			// Session should still be removed
			expect(useSessionStore.getState().sessions).toHaveLength(0);
		});

		it('activates first session when deleting the middle session from three sessions', async () => {
			const session1 = createMockSession({ id: 'session-1', name: 'First' });
			const session2 = createMockSession({ id: 'session-2', name: 'Middle' });
			const session3 = createMockSession({ id: 'session-3', name: 'Last' });
			useSessionStore.setState({
				sessions: [session1, session2, session3],
				activeSessionId: 'session-2',
			});

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session2, false);
			});

			const state = useSessionStore.getState();
			expect(state.sessions).toHaveLength(2);
			expect(state.sessions[0].id).toBe('session-1');
			expect(state.sessions[1].id).toBe('session-3');
			// First remaining session becomes active
			expect(state.activeSessionId).toBe('session-1');
		});

		it('still deletes playbooks and removes session when both process kills fail', async () => {
			(window.maestro.process.kill as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Process not found')
			);
			const session = createMockSession({ id: 'session-1' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			await act(async () => {
				await result.current.performDeleteSession(session, false);
			});

			// Both kills failed, but cleanup should continue
			expect(window.maestro.process.kill).toHaveBeenCalledTimes(2);
			expect(window.maestro.playbooks.deleteAll).toHaveBeenCalledWith('session-1');
			expect(useSessionStore.getState().sessions).toHaveLength(0);
		});
	});

	// ======================================================================
	// toggleTabStar edge cases
	// ======================================================================

	describe('toggleTabStar edge cases', () => {
		it('only toggles the active tab when session has multiple tabs', () => {
			const tab1 = createMockAITab({ id: 'tab-1', starred: false, agentSessionId: 'ag-1' });
			const tab2 = createMockAITab({ id: 'tab-2', starred: false, agentSessionId: 'ag-2' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab1, tab2],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			const tabs = useSessionStore.getState().sessions[0].aiTabs;
			expect(tabs[0].starred).toBe(true); // active tab toggled
			expect(tabs[1].starred).toBe(false); // other tab unchanged
		});

		it('uses claude-code persistence fallback when toolType is undefined', () => {
			const tab = createMockAITab({ id: 'tab-1', starred: false, agentSessionId: 'ag-1' });
			const session = createMockSession({
				id: 'session-1',
				toolType: undefined as any,
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleTabStar();
			});

			// Should fall back to claude-code path when toolType is falsy
			expect(window.maestro.claude.updateSessionStarred).toHaveBeenCalledWith(
				'/projects/myapp',
				'ag-1',
				true
			);
			expect(window.maestro.agentSessions.setSessionStarred).not.toHaveBeenCalled();
		});
	});

	// ======================================================================
	// toggleTabUnread edge cases
	// ======================================================================

	describe('toggleTabUnread edge cases', () => {
		it('returns early if session has no tabs (no active tab)', () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [],
				activeTabId: '',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			const sessionsBefore = useSessionStore.getState().sessions;

			act(() => {
				result.current.toggleTabUnread();
			});

			// Sessions should be unchanged (no update applied)
			expect(useSessionStore.getState().sessions[0].aiTabs).toEqual(sessionsBefore[0].aiTabs);
		});
	});

	// ======================================================================
	// toggleUnreadFilter edge cases
	// ======================================================================

	describe('toggleUnreadFilter edge cases', () => {
		it('saves null as preFilterActiveTabId when entering filter mode with no activeTabId', () => {
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [],
				activeTabId: '',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useUIStore.setState({ showUnreadOnly: false, preFilterActiveTabId: null });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleUnreadFilter();
			});

			expect(useUIStore.getState().showUnreadOnly).toBe(true);
			// Empty string activeTabId is falsy, so `session?.activeTabId || null` resolves to null
			expect(useUIStore.getState().preFilterActiveTabId).toBeNull();
		});

		it('clears filter and does not restore tab when preFilterActiveTabId is null on exit', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'session-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			useUIStore.setState({ showUnreadOnly: true, preFilterActiveTabId: null });

			const { result } = renderHook(() => useSessionLifecycle(createDeps()));

			act(() => {
				result.current.toggleUnreadFilter();
			});

			expect(useUIStore.getState().showUnreadOnly).toBe(false);
			// activeTabId should remain unchanged since preFilterActiveTabId was null
			expect(useSessionStore.getState().sessions[0].activeTabId).toBe('tab-1');
		});
	});

	// ======================================================================
	// Navigation history edge cases
	// ======================================================================

	describe('navigation history edge cases', () => {
		it('resolves the AI tab when aiTabs exist and no other tab kind is active (field-based, ignores inputMode)', () => {
			// The breadcrumb resolves the visible tab from the active*TabId fields
			// (terminal > file > browser > ai), the same priority findActiveUnifiedTabIndex
			// uses - not from inputMode. With no activeTerminalTabId set, it falls through
			// to the active AI tab even though inputMode is 'terminal'.
			const tab = createMockAITab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'session-1',
				inputMode: 'terminal' as any,
				aiTabs: [tab],
				activeTabId: 'tab-1',
			});

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useSessionLifecycle(createDeps()));

			expect(mockPushNavigation).toHaveBeenCalledWith({
				sessionId: 'session-1',
				tabId: 'tab-1',
				tabKind: 'ai',
			});
		});
	});
});
