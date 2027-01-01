import {
	requestProviderTranslation,
	switchProviderWithoutConversion,
} from '../../services/providerTranslation';
/**
 * useSessionLifecycle - extracted from App.tsx (Phase 2H)
 *
 * Owns session operation callbacks and session-level effects:
 *   - handleSaveEditAgent: persist agent config changes
 *   - handleRenameTab: rename tab with multi-agent persistence
 *   - performDeleteSession: multi-step session deletion with cleanup
 *   - showConfirmation: modal coordination helper
 *   - toggleTabStar / toggleTabUnread / toggleUnreadFilter: tab state toggles
 *
 * Effects:
 *   - Groups persistence (sync groups to electron-store)
 *   - Navigation history tracking (push on session/tab change)
 *
 * Reads from: sessionStore, modalStore
 */

import { renameHostedTabSettled } from '../../services/hostedTurns';
import { useCallback, useEffect } from 'react';
import type { AdditionalDirectory, ModalSaveOutcome, Session } from '../../types';
import type { ToolType } from '../../../shared/types';
import { acpPresetIdFor, type AcpPresetId } from '../../../shared/acp/presets';
import {
	useSessionStore,
	selectActiveSession,
	selectSessionById,
	updateSessionWith,
	updateAiTab,
} from '../../stores/sessionStore';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { useModalStore } from '../../stores/modalStore';
import { notifyToast } from '../../stores/notificationStore';
import { getActiveTab } from '../../utils/tabHelpers';
import { collectNamingPrompt, requestTabAutoName } from '../../services/tabAutoNaming';
import { renameTerminalTab as renameTerminalTabHelper } from '../../utils/terminalTabHelpers';
import { useTabStore } from '../../stores/tabStore';
import { collectLeafTabRefs, generateGroupName, resolveTabRefTitle } from '../../utils/panelLayout';
import { resolveActiveNavTab } from './useNavigationHistory';
import type { NavHistoryEntry } from './useNavigationHistory';
import { captureException } from '../../utils/sentry';
import { isCodexTransport, type CodexTransport } from '../../../shared/codexTransport';
import type { HarnessControlMode } from '../../../shared/maestro-lib/providers/native-control';
import { setTabStarred } from '../../services/tabStar';
import { flushGroupsToDisk } from '../../services/groupPersistence';
import { resolveTurnProvider } from '../../../shared/maestro-lib/agents/providerSwap';
import { isStationPointer, readLiftedTo } from '../../../shared/maestro-lib/agents/lift-pointer';
import { isWebDesktop } from '../../utils/runtimeContext';
import {
	markTabUnreadThroughDesktop,
	renameTabThroughDesktop,
} from '../../services/desktopTabEdit';
import { toggleTabUnreadFilter } from '../../services/unreadFilters';
import {
	cleanupLocalAgent,
	refuseStationAgentRemoval,
	removeLocalAgentRows,
} from '../../services/localAgentRemoval';
import {
	withWorkingDirectory,
	workingDirectoryChangeBlocker,
} from '../../utils/agentWorkingDirectory';
import {
	isCodexCyberAccessProgram,
	type CodexCyberAccessProgram,
} from '../../../shared/codexCyberAccess';

/** What a rename that nothing can refuse answers the Rename Tab modal. */
const RENAME_SAVED: ModalSaveOutcome = { saved: true };

// ============================================================================
// Dependencies interface
// ============================================================================

export interface SessionLifecycleDeps {
	/** Flush debounced session persistence immediately (from useDebouncedPersistence) */
	flushSessionPersistence: () => void;
	/** Track removed worktree paths to prevent re-discovery (from useWorktreeHandlers) */
	setRemovedWorktreePaths: React.Dispatch<React.SetStateAction<Set<string>>>;
	/** Push a navigation entry to the shared history stack */
	pushNavigation: (entry: NavHistoryEntry) => void;
}

// ============================================================================
// Return type
// ============================================================================

export interface SessionLifecycleReturn {
	/** Save agent configuration changes (name, nudge, custom path/args/env, SSH config) */
	handleSaveEditAgent: (
		sessionId: string,
		name: string,
		toolType?: ToolType,
		nudgeMessage?: string,
		newSessionMessage?: string,
		customPath?: string,
		customArgs?: string,
		customEnvVars?: Record<string, string>,
		customModel?: string,
		customEffort?: string,
		customContextWindow?: number,
		sessionSshRemoteConfig?: {
			enabled: boolean;
			remoteId: string | null;
			workingDirOverride?: string;
			syncHistory?: boolean;
			shareHistoryToProjectDir?: boolean;
		},
		enableMaestroP?: boolean,
		maestroPPath?: string,
		maestroPMode?: 'interactive' | 'dynamic',
		retryOnAvailabilityErrors?: boolean,
		retryOnTokenExhaustion?: boolean,
		additionalDirectories?: AdditionalDirectory[],
		/** Provenance of `customContextWindow` (finding AD1). */
		contextWindowSource?: 'user-edited',
		/** Env vars parked with the eye button: kept, but never handed to a spawn. */
		customEnvVarsDisabled?: Record<string, string>,
		/** New working directory; `undefined` when the user left it unchanged. */
		workingDirectory?: string,
		/** Codex only: spend a reset credit automatically on quota exhaustion. Defaults off. */
		codexAutoResetOnExhaustion?: boolean,
		/** Codex only: which transport chat turns use. `undefined` means `exec`. */
		codexTransport?: CodexTransport,
		harnessControlMode?: HarnessControlMode,
		acceptTranslationLimitations?: boolean,
		selectedUserResources?: string[],
		migrationPlanId?: string,
		/** On a provider change: convert memory and session history (opt-in) or switch plainly. */
		convertProviderHistory?: boolean,
		/** Codex only: the Daybreak program every turn requests. `undefined` is Codex default. */
		cyberAccessProgram?: CodexCyberAccessProgram,
		remoteBrowserTunnel?: boolean,
		/** ACP only: the known agent this one was set up from. */
		acpPresetId?: AcpPresetId
	) => void | Promise<void>;
	/** Rename the currently-selected tab (persists to agent session storage + history) */
	handleRenameTab: (newName: string) => Promise<ModalSaveOutcome>;
	/** Auto-name the currently-selected tab: close modal, show spinner, generate name via agent */
	handleAutoNameTab: () => void;
	/** Delete a session: kill processes, clean up playbooks, optionally erase working dir */
	performDeleteSession: (session: Session, eraseWorkingDirectory: boolean) => Promise<void>;
	/** Show a confirmation modal with a message and callback */
	showConfirmation: (message: string, onConfirm: () => void) => void;
	/** Toggle star on the active tab */
	toggleTabStar: () => void;
	/** Toggle unread status on the active tab */
	toggleTabUnread: () => void;
	/** Toggle unread filter with active tab save/restore */
	toggleUnreadFilter: () => void;
}

// ============================================================================
// Selectors
// ============================================================================

const selectRenameTabId = (s: ReturnType<typeof useModalStore.getState>) =>
	s.getData('renameTab')?.tabId ?? null;
const selectGroups = (s: ReturnType<typeof useSessionStore.getState>) => s.groups;
const selectInitialLoadComplete = (s: ReturnType<typeof useSessionStore.getState>) =>
	s.initialLoadComplete;
const selectGroupsLoaded = (s: ReturnType<typeof useSessionStore.getState>) => s.groupsLoaded;
const selectResolvedActiveSessionId = (s: ReturnType<typeof useSessionStore.getState>) =>
	selectActiveSession(s)?.id;

// ============================================================================
// Hook
// ============================================================================

export function useSessionLifecycle(deps: SessionLifecycleDeps): SessionLifecycleReturn {
	const { flushSessionPersistence, setRemovedWorktreePaths, pushNavigation } = deps;

	// --- Store subscriptions ---
	// PERF: Never useSessionStore(selectActiveSession). Streamed logs/tokens would
	// wake App via this hook. Rename handlers resolve via getState(); nav tracking
	// uses narrow focus fields only.
	const renameTabId = useModalStore(selectRenameTabId);
	const groups = useSessionStore(selectGroups);
	const initialLoadComplete = useSessionStore(selectInitialLoadComplete);
	const groupsLoaded = useSessionStore(selectGroupsLoaded);
	const activeSessionId = useSessionStore(selectResolvedActiveSessionId);
	const activeTabId = useSessionStore((s) => selectActiveSession(s)?.activeTabId);
	const activeFileTabId = useSessionStore((s) => selectActiveSession(s)?.activeFileTabId);
	const activeBrowserTabId = useSessionStore((s) => selectActiveSession(s)?.activeBrowserTabId);
	const activeTerminalTabId = useSessionStore((s) => selectActiveSession(s)?.activeTerminalTabId);
	const activeInputMode = useSessionStore((s) => selectActiveSession(s)?.inputMode);
	const activeAiTabCount = useSessionStore((s) => selectActiveSession(s)?.aiTabs?.length);

	// ====================================================================
	// Callbacks
	// ====================================================================

	const handleSaveEditAgent = useCallback(
		async (
			sessionId: string,
			name: string,
			toolType?: ToolType,
			nudgeMessage?: string,
			newSessionMessage?: string,
			customPath?: string,
			customArgs?: string,
			customEnvVars?: Record<string, string>,
			customModel?: string,
			customEffort?: string,
			customContextWindow?: number,
			sessionSshRemoteConfig?: {
				enabled: boolean;
				remoteId: string | null;
				workingDirOverride?: string;
				syncHistory?: boolean;
				shareHistoryToProjectDir?: boolean;
			},
			enableMaestroP?: boolean,
			maestroPPath?: string,
			maestroPMode?: 'interactive' | 'dynamic',
			retryOnAvailabilityErrors?: boolean,
			retryOnTokenExhaustion?: boolean,
			additionalDirectories?: AdditionalDirectory[],
			/** Provenance of `customContextWindow` (finding AD1). */
			contextWindowSource?: 'user-edited',
			/** Env vars parked with the eye button: kept, but never handed to a spawn. */
			customEnvVarsDisabled?: Record<string, string>,
			/** New working directory; `undefined` when the user left it unchanged. */
			workingDirectory?: string,
			/** Codex only: spend a reset credit automatically on quota exhaustion. Defaults off. */
			codexAutoResetOnExhaustion?: boolean,
			/** Codex only: which transport chat turns use. `undefined` means `exec`. */
			codexTransport?: CodexTransport,
			harnessControlMode?: HarnessControlMode,
			acceptTranslationLimitations?: boolean,
			selectedUserResources?: string[],
			migrationPlanId?: string,
			/** On a provider change: convert memory and session history (opt-in) or switch plainly. */
			convertProviderHistory?: boolean,
			/** Codex only: the Daybreak program every turn requests. `undefined` is Codex default. */
			cyberAccessProgram?: CodexCyberAccessProgram,
			remoteBrowserTunnel?: boolean,
			/** ACP only: the known agent this one was set up from. */
			acpPresetId?: AcpPresetId
		) => {
			const before = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
			const switchingProvider = !!toolType && !!before && toolType !== before.toolType;
			const converting = switchingProvider && convertProviderHistory === true;
			if (switchingProvider && !converting) {
				// The overrides passed in were seeded from what the new provider had
				// parked, so applying them below keeps that provider's configuration.
				const notices = switchProviderWithoutConversion(sessionId, toolType!);
				for (const message of notices)
					notifyToast({ color: 'yellow', title: 'Queued message settings cleared', message });
			}
			if (converting) {
				if (customPath || customArgs || Object.keys(customEnvVars ?? {}).length)
					throw new Error(
						'Save provider migration separately from binary, arguments or account environment edits'
					);
				if (workingDirectory && withWorkingDirectory(before, workingDirectory) !== before)
					throw new Error('Change the working directory separately from provider migration');
				const report = await requestProviderTranslation(
					{
						agentId: sessionId,
						destination: toolType,
						action: 'apply',
						acceptLimitations: acceptTranslationLimitations,
						selectedUserResources,
						planId: migrationPlanId,
					},
					{ waitForDeferred: true }
				);
				if (!report.success)
					throw new Error(report.error ?? report.result?.error ?? 'Provider migration refused');
			}
			// The dialog disables the field while the agent runs, but the agent can
			// start between opening the dialog and saving. Say so rather than
			// silently keeping the old directory.
			let relocateTo = workingDirectory;
			const current = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
			// Only a directory the helper would actually move to is gated: a value
			// that differs by a trailing slash is not a move, and must not be
			// reported as a refused one.
			const wouldMove =
				!!relocateTo && !!current && withWorkingDirectory(current, relocateTo) !== current;
			const blocker = wouldMove ? workingDirectoryChangeBlocker(current!) : null;
			if (blocker) {
				relocateTo = undefined;
				notifyToast({ color: 'yellow', title: 'Working directory not changed', message: blocker });
			}

			updateSessionWith(sessionId, (s) => {
				const updatedFields: Partial<Session> = {
					name,
					nudgeMessage,
					newSessionMessage,
					// Directory grants are provider-agnostic, so (like resilience) they
					// survive a provider switch below.
					additionalDirectories,
					customPath,
					customArgs,
					// A conversion leaves the host-resolved account variables on the
					// agent, so the form's edits merge over them rather than replace them.
					customEnvVars: converting
						? { ...(s.customEnvVars ?? {}), ...(customEnvVars ?? {}) }
						: customEnvVars,
					customEnvVarsDisabled,
					customModel,
					customEffort,
					customContextWindow,
					contextWindowSource,
					sessionSshRemoteConfig: isStationPointer(s.liftedTo)
						? s.sessionSshRemoteConfig
						: sessionSshRemoteConfig,
					enableMaestroP,
					maestroPPath,
					maestroPMode,
					// Agent Resilience: resilience is provider-agnostic, so it is NOT
					// cleared on a provider switch below (unlike maestroP fields).
					retryOnAvailabilityErrors,
					retryOnTokenExhaustion,
					// Codex automatic usage resets. Like resilience above, this is left
					// alone by the provider switch below: an agent moved off Codex keeps
					// the preference so moving back does not silently lose it, and the
					// flag is inert for any provider without reset credits.
					codexAutoResetOnExhaustion,
					// Same provider-switch rule as the reset flag: kept, and inert off
					// Codex because `resolveCodexTransport` ignores it there. Store both
					// valid values so an explicit `exec` opt-out is never collapsed to
					// unset (which resolves to the `app-server` default).
					codexTransport: isCodexTransport(codexTransport) ? codexTransport : undefined,
					harnessControlMode: harnessControlMode === 'native' ? 'native' : undefined,
					// Daybreak is a Codex flag, so it is cleared with the other
					// provider-specific overrides when the agent leaves Codex.
					cyberAccessProgram:
						(toolType ?? s.toolType) === 'codex' && isCodexCyberAccessProgram(cyberAccessProgram)
							? cyberAccessProgram
							: undefined,
					acpPresetId: acpPresetIdFor(toolType ?? s.toolType, acpPresetId),
					// On is the default and is stored as unset.
					remoteBrowserTunnel: remoteBrowserTunnel === false ? false : undefined,
				};

				const next = { ...s, ...updatedFields };
				return relocateTo ? withWorkingDirectory(next, relocateTo) : next;
			});
			// The spawn path routes from the PERSISTED record (Codex transport, Claude
			// token mode), so a stale renderer cannot send a turn somewhere other than
			// what is saved. Persistence is debounced and re-arms on every store
			// change, so while any agent streams this save could still be unwritten
			// when the next turn spawns. Write it now.
			setTimeout(() => flushSessionPersistence(), 0);
		},
		[flushSessionPersistence]
	);

	const handleRenameTab = useCallback(
		async (newName: string): Promise<ModalSaveOutcome> => {
			const activeSession = selectActiveSession(useSessionStore.getState());
			if (!activeSession || !renameTabId) return RENAME_SAVED;

			// If this is a tiled tab group, rename the group. Resolve the auto-name
			// fallback from the group's first pane title (matching the chip rename), so
			// clearing the field never leaves an unnamed group.
			const group = activeSession.tabGroups?.find((g) => g.id === renameTabId);
			if (group) {
				const firstRef = collectLeafTabRefs(group.layout)[0];
				const fallback = firstRef
					? generateGroupName(resolveTabRefTitle(activeSession, firstRef))
					: group.name || 'Group';
				useTabStore.getState().renameGroup(renameTabId, newName, fallback);
				return RENAME_SAVED;
			}

			// If this is a terminal tab, delegate to terminal tab rename helper
			if (activeSession.terminalTabs?.some((t) => t.id === renameTabId)) {
				updateSessionWith(activeSession.id, (s) =>
					renameTerminalTabHelper(s, renameTabId, newName)
				);
				return RENAME_SAVED;
			}

			// If this is a file preview tab, set a user-assigned name that locks the
			// displayed label. An empty value clears it, falling back to the filename
			// (and the ambiguity-disambiguated label) again.
			if (activeSession.filePreviewTabs?.some((t) => t.id === renameTabId)) {
				const nextCustomName = newName.trim() || undefined;
				updateSessionWith(activeSession.id, (s) => {
					return {
						...s,
						filePreviewTabs: (s.filePreviewTabs || []).map((t) =>
							t.id === renameTabId ? { ...t, customName: nextCustomName } : t
						),
					};
				});
				return RENAME_SAVED;
			}

			// If this is a browser tab, set a user-assigned name that locks the
			// displayed label. An empty value clears it, letting the website set the
			// tab title again. We never touch `title` so the live page title stays
			// tracked underneath and reappears once the custom name is cleared.
			if (activeSession.browserTabs?.some((t) => t.id === renameTabId)) {
				const nextCustomTitle = newName.trim() || undefined;
				updateSessionWith(activeSession.id, (s) => {
					return {
						...s,
						browserTabs: (s.browserTabs || []).map((t) =>
							t.id === renameTabId ? { ...t, customTitle: nextCustomTitle } : t
						),
					};
				});
				return RENAME_SAVED;
			}

			// In the browser the desktop renames the tab, on its host too for a hosted agent, and
			// writes the records. A refused name stays in the modal, as below; the toast has the cause.
			if (isWebDesktop()) {
				const saved = await renameTabThroughDesktop(activeSession.id, renameTabId, newName);
				return saved
					? RENAME_SAVED
					: { saved: false, reason: 'The desktop did not rename the tab.' };
			}

			// A hosted agent's tab is renamed on its host first, and here once the host took it: a
			// name the host refuses stays in the Rename Tab modal with the reason, as nothing here
			// changed. A local or SSH tab's rename cannot be refused.
			const onHost = renameHostedTabSettled(activeSession, renameTabId, newName);
			if (onHost) {
				const outcome = await onHost;
				if (!outcome.saved) return outcome;
			}

			updateSessionWith(activeSession.id, (s) => {
				// Find the tab to get its agentSessionId for persistence
				const tab = s.aiTabs.find((t) => t.id === renameTabId);
				const oldName = tab?.name;
				const isGrokTab = s.toolType === 'grok' || resolveTurnProvider(tab, s) === 'grok';

				window.maestro.logger.log(
					'info',
					`Tab renamed: "${oldName || '(auto)'}" → "${newName || '(cleared)'}"`,
					'TabNaming',
					{
						tabId: renameTabId,
						sessionId: activeSession.id,
						agentSessionId: tab?.agentSessionId,
						oldName,
						newName: newName || null,
					}
				);

				// Grok labels persist with the Maestro tab below. Origins and History
				// naming lack account/host scope and cannot change a native title.
				if (tab?.agentSessionId && !isGrokTab) {
					// Persist name to agent session metadata (async, fire and forget)
					// Use projectRoot (not cwd) for consistent session storage access
					const agentId = s.toolType || 'claude-code';
					if (agentId === 'claude-code') {
						window.maestro.claude
							.updateSessionName(s.projectRoot, tab.agentSessionId, newName || '')
							.catch((err) => {
								captureException(err, {
									extra: {
										tabId: renameTabId,
										agentSessionId: tab.agentSessionId,
										operation: 'persist-tab-name-claude',
									},
								});
							});
					} else {
						window.maestro.agentSessions
							.setSessionName(agentId, s.projectRoot, tab.agentSessionId, newName || null)
							.catch((err) => {
								captureException(err, {
									extra: {
										tabId: renameTabId,
										agentSessionId: tab.agentSessionId,
										agentType: agentId,
										operation: 'persist-tab-name-agent',
									},
								});
							});
					}
					// Also update past history entries with this agentSessionId
					window.maestro.history
						.updateSessionName(tab.agentSessionId, newName || '')
						.catch((err) => {
							captureException(err, {
								extra: {
									agentSessionId: tab.agentSessionId,
									operation: 'update-history-session-name',
								},
							});
						});
				} else if (!tab?.agentSessionId) {
					window.maestro.logger.log(
						'info',
						'Tab renamed (no agentSessionId, skipping persistence)',
						'TabNaming',
						{
							tabId: renameTabId,
						}
					);
				}
				return {
					...s,
					aiTabs: s.aiTabs.map((t) =>
						// Clear isGeneratingName to cancel any in-progress automatic naming
						t.id === renameTabId ? { ...t, name: newName || null, isGeneratingName: false } : t
					),
				};
			});
			return RENAME_SAVED;
		},
		[renameTabId]
	);

	const handleAutoNameTab = useCallback(() => {
		const activeSession = selectActiveSession(useSessionStore.getState());
		if (!activeSession || !renameTabId) return;

		const tab = activeSession.aiTabs.find((t) => t.id === renameTabId);
		if (!tab || !tab.logs.length) return;

		const prompt = collectNamingPrompt(
			tab.logs.filter((entry) => entry.source === 'user').map((entry) => entry.text)
		);
		if (!prompt) return;

		// Close the modal immediately
		useModalStore.getState().closeModal('renameTab');

		// The user pressed "Auto" - honor it even with automatic naming switched off,
		// and overwrite whatever the tab is called now.
		requestTabAutoName({
			session: activeSession,
			tabId: renameTabId,
			prompt,
			canApply: () => true,
			force: true,
			label: 'manual',
		});
	}, [renameTabId]);

	const performDeleteSession = useCallback(
		async ({ id }: Session, eraseWorkingDirectory: boolean) => {
			const session = selectSessionById(id)(useSessionStore.getState());
			if (!session || refuseStationAgentRemoval(session)) return;

			await cleanupLocalAgent(session);

			// If this is a worktree session, track its path to prevent re-discovery
			if (session.worktreeParentPath && session.cwd) {
				setRemovedWorktreePaths((prev) => new Set([...prev, session.cwd]));
			}

			// A hosted checkout belongs to its host, even if the same path exists here.
			if (eraseWorkingDirectory && session.cwd && !readLiftedTo(session.liftedTo)) {
				try {
					await window.maestro.shell.trashItem(session.cwd);
				} catch (error) {
					captureException(error, {
						extra: { sessionId: id, cwd: session.cwd, operation: 'trash-working-directory' },
					});
					notifyToast({
						title: 'Failed to Erase Directory',
						message: error instanceof Error ? error.message : 'Unknown error',
						type: 'error',
					});
				}
			}

			removeLocalAgentRows(new Set([id]), true);
			// Flush immediately for critical operation (session deletion)
			setTimeout(() => flushSessionPersistence(), 0);
		},
		[flushSessionPersistence, setRemovedWorktreePaths]
	);

	const showConfirmation = useCallback((message: string, onConfirm: () => void) => {
		// Use openModal with data in a single call to avoid race condition where
		// updateModalData fails because the modal hasn't been opened yet (no existing data)
		useModalStore.getState().openModal('confirm', { message, onConfirm });
	}, []);

	const toggleTabStar = useCallback(() => {
		if (useGroupChatStore.getState().activeGroupChatId) {
			return;
		}
		const session = selectActiveSession(useSessionStore.getState());
		if (!session) return;
		// Star toggle only applies when an AI tab is the visible view - not when a
		// terminal, file preview, or browser tab is focused.
		if (session.inputMode !== 'ai' || session.activeFileTabId || session.activeBrowserTabId) {
			return;
		}
		const tab = getActiveTab(session);
		if (!tab) return;

		// The one star write: provider session, a hosted agent's host, and the tab here.
		setTabStarred(session.id, tab.id, !tab.starred);
	}, []);

	const toggleTabUnread = useCallback(() => {
		const session = selectActiveSession(useSessionStore.getState());
		if (!session) return;
		const tab = getActiveTab(session);
		if (!tab) return;

		if (isWebDesktop()) {
			void markTabUnreadThroughDesktop(session.id, tab.id, !tab.hasUnread);
			return;
		}
		updateAiTab(session.id, tab.id, (t) => ({ ...t, hasUnread: !t.hasUnread }));
	}, []);

	const toggleUnreadFilter = useCallback(() => {
		toggleTabUnreadFilter();
	}, []);

	// ====================================================================
	// Effects
	// ====================================================================

	// Persist groups directly (groups change infrequently, no need to debounce).
	//
	// Gated on `groupsLoaded`, NOT on `initialLoadComplete`. The latter is set in
	// a `finally` and so is true even when the group read failed, which made this
	// effect write an empty registry over a good one and then rewrite it on every
	// launch after. `groupsLoaded` is true only when `groups:getAll` actually came
	// back, so a registry we never read is never persisted.
	useEffect(() => {
		if (initialLoadComplete && groupsLoaded) {
			void flushGroupsToDisk();
		}
	}, [groups, initialLoadComplete, groupsLoaded]);

	// Track navigation history when session or AI tab changes
	const activeGroupChatId = useGroupChatStore((s) => s.activeGroupChatId);

	useEffect(() => {
		// Group chat navigation takes precedence when a group chat is open
		if (activeGroupChatId) {
			pushNavigation({ groupChatId: activeGroupChatId });
		} else {
			const activeSession = selectActiveSession(useSessionStore.getState());
			if (!activeSession) return;
			// Resolve the active tab across all kinds using the same priority as
			// findActiveUnifiedTabIndex (terminal > file > browser > ai) so the
			// breadcrumb tracks whichever tab the user actually sees.
			const { tabId, tabKind } = resolveActiveNavTab(activeSession);
			pushNavigation({ sessionId: activeSession.id, tabId, tabKind });
		}
	}, [
		activeSessionId,
		activeTabId,
		activeFileTabId,
		activeBrowserTabId,
		activeTerminalTabId,
		activeInputMode,
		activeAiTabCount,
		activeGroupChatId,
	]);

	return {
		handleSaveEditAgent,
		handleRenameTab,
		handleAutoNameTab,
		performDeleteSession,
		showConfirmation,
		toggleTabStar,
		toggleTabUnread,
		toggleUnreadFilter,
	};
}
