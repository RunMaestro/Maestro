/**
 * useSessionCrud - extracted from App.tsx
 *
 * Handles session create/read/update/delete operations:
 *   - addNewSession (opens modal)
 *   - createNewSession (core creation logic)
 *   - deleteSession (opens confirmation modal)
 *   - deleteWorktreeGroup (removes group + all agents)
 *   - startRenamingSession / finishRenamingSession
 *   - toggleBookmark
 *   - handleDragStart / handleDragOver
 *   - handleCreateGroupAndMove / handleGroupCreated
 *
 * Reads from: sessionStore, settingsStore, uiStore, modalStore
 */

import { useCallback, useState } from 'react';
import type { AdditionalDirectory, ToolType, Session, AITab } from '../../types';
import { useSessionStore, selectSessionById } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { useModalStore } from '../../stores/modalStore';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { notifyToast } from '../../stores/notificationStore';
import { generateId } from '../../utils/ids';
import { validateNewSession } from '../../utils/sessionValidation';
import { getTerminalSessionId } from '../../utils/terminalTabHelpers';
import { gitService } from '../../services/git';
import {
	requestQuickAgentAutoNaming,
	type QuickWorkspaceAutoNameOptions,
} from '../../services/quickAgentAutoNaming';
import { PLAYBOOKS_DIR } from '../../../shared/maestro-paths';
import { logger } from '../../utils/logger';
import { removeGroupAndPromoteChildren } from '../../../shared/groupHierarchy';
import {
	isCodexCyberAccessProgram,
	type CodexCyberAccessProgram,
} from '../../../shared/codexCyberAccess';

// ============================================================================
// Dependencies interface
// ============================================================================

export interface UseSessionCrudDeps {
	/** Flush session persistence immediately (from useDebouncedPersistence) */
	flushSessionPersistence: () => void;
	/** Track removed worktree paths to prevent re-discovery */
	setRemovedWorktreePaths: React.Dispatch<React.SetStateAction<Set<string>>>;
	/** Show confirmation dialog before destructive operations (from useSessionLifecycle) */
	showConfirmation: (message: string, onConfirm: () => void) => void;
	/** Ref to main input element (for auto-focus after session creation) */
	inputRef: React.RefObject<HTMLTextAreaElement | null>;
	/** Open the create-group modal (from group modal state) */
	setCreateGroupModalOpen: (open: boolean) => void;
	/** Ref to processInput for dispatching an initial prompt on a newly created session */
	processInputRef?: React.MutableRefObject<
		| ((
				overrideInputValue?: string,
				options?: { sessionId?: string; tabId?: string; images?: string[] }
		  ) => void | Promise<void>)
		| null
	>;
}

// ============================================================================
// Return type
// ============================================================================

export interface UseSessionCrudReturn {
	/** Opens the new instance modal */
	addNewSession: () => void;
	/** Core session creation logic */
	createNewSession: (
		agentId: string,
		workingDir: string,
		name: string,
		nudgeMessage?: string,
		newSessionMessage?: string,
		customPath?: string,
		customArgs?: string,
		customEnvVars?: Record<string, string>,
		customModel?: string,
		customContextWindow?: number,
		customProviderPath?: string,
		sessionSshRemoteConfig?: {
			enabled: boolean;
			remoteId: string | null;
			workingDirOverride?: string;
		},
		customEffort?: string,
		groupId?: string,
		enableMaestroP?: boolean,
		maestroPPath?: string,
		maestroPMode?: 'interactive' | 'dynamic',
		retryOnAvailabilityErrors?: boolean,
		retryOnTokenExhaustion?: boolean,
		additionalDirectories?: AdditionalDirectory[],
		/** Codex only: spend a reset credit automatically on quota exhaustion. Defaults off. */
		codexAutoResetOnExhaustion?: boolean,
		/** Codex only: the Daybreak program every turn requests. `undefined` is Off. */
		cyberAccessProgram?: CodexCyberAccessProgram,
		/** Optional initial prompt dispatched immediately after the agent is created. */
		initialPrompt?: string,
		/** Optional background AI workspace naming/folder-rename instructions for quick start. */
		quickWorkspaceAutoName?: QuickWorkspaceAutoNameOptions,
		/** Optional initial images (data URLs) attached to the initial prompt. */
		initialImages?: string[]
	) => Promise<void>;
	/** Opens the delete agent confirmation modal */
	deleteSession: (id: string) => void;
	/** Deletes entire worktree group and all its agents */
	deleteWorktreeGroup: (groupId: string) => void;
	/** Opens rename UI for a session */
	startRenamingSession: (editKey: string) => void;
	/** Completes session rename */
	finishRenamingSession: (sessId: string, newName: string) => void;
	/** Toggles bookmarked state on a session */
	toggleBookmark: (sessionId: string) => void;
	/** Initiates drag for a session */
	handleDragStart: (sessionId: string) => void;
	/** Allows drop */
	handleDragOver: (e: React.DragEvent) => void;
	/** Opens create group modal with pending session to move */
	handleCreateGroupAndMove: (sessionId: string) => void;
	/** Clears a pending move when the create-group modal is cancelled. */
	clearPendingMoveToGroup: () => void;
	/** Callback when a group is created - moves pending session to it */
	handleGroupCreated: (groupId: string) => void;
	/** The session ID pending move to a newly created group */
	pendingMoveToGroupSessionId: string | null;
}

// ============================================================================
// Hook implementation
// ============================================================================

export function useSessionCrud(deps: UseSessionCrudDeps): UseSessionCrudReturn {
	const {
		flushSessionPersistence,
		setRemovedWorktreePaths,
		showConfirmation,
		inputRef,
		setCreateGroupModalOpen,
		processInputRef,
	} = deps;

	// --- Store actions (stable via getState) ---
	const { setSessions, setActiveSessionId, setGroups } = useSessionStore.getState();
	const { setEditingSessionId, setDraggingSessionId, setActiveFocus } = useUIStore.getState();
	// PERF: Do not call getModalActions() at render time for deleteSession deps -
	// it returns fresh wrapper functions every call and would bust SessionList memo.

	// Multi-window: claim a newly-created agent for the window that created it so
	// it never momentarily surfaces in the primary's catch-all (spawn flicker).
	// Optional - undefined outside a WindowProvider (web build / isolation tests),
	// where creation is unscoped and this is a no-op. Pulled out as a stable ref
	// (memoized on isMainWindow inside the context) so it can sit in createNewSession's
	// deps without re-creating the callback on every window-scope change.
	const registerNewSession = useWindowContextOptional()?.registerNewSession;

	// --- Local state ---
	const [pendingMoveToGroupSessionId, setPendingMoveToGroupSessionId] = useState<string | null>(
		null
	);

	// ========================================================================
	// addNewSession - opens the streamlined Create New Agent modal directly
	// ========================================================================
	const addNewSession = useCallback(() => {
		useModalStore.getState().openModal('newInstance');
	}, []);

	// ========================================================================
	// createNewSession - core session creation logic
	// ========================================================================
	const createNewSession = useCallback(
		async (
			agentId: string,
			workingDir: string,
			name: string,
			nudgeMessage?: string,
			newSessionMessage?: string,
			customPath?: string,
			customArgs?: string,
			customEnvVars?: Record<string, string>,
			customModel?: string,
			customContextWindow?: number,
			customProviderPath?: string,
			sessionSshRemoteConfig?: {
				enabled: boolean;
				remoteId: string | null;
				workingDirOverride?: string;
			},
			customEffort?: string,
			groupId?: string,
			enableMaestroP?: boolean,
			maestroPPath?: string,
			maestroPMode?: 'interactive' | 'dynamic',
			retryOnAvailabilityErrors?: boolean,
			retryOnTokenExhaustion?: boolean,
			additionalDirectories?: AdditionalDirectory[],
			/** Codex only: spend a reset credit automatically on quota exhaustion. Defaults off. */
			codexAutoResetOnExhaustion?: boolean,
			/** Codex only: the Daybreak program every turn requests. `undefined` is Off. */
			cyberAccessProgram?: CodexCyberAccessProgram,
			/** Optional initial prompt dispatched immediately after the agent is created. */
			initialPrompt?: string,
			/** Optional background AI workspace naming/folder-rename instructions for quick start. */
			quickWorkspaceAutoName?: QuickWorkspaceAutoNameOptions,
			/** Optional initial images (data URLs) attached to the initial prompt. */
			initialImages?: string[]
		) => {
			try {
				// Get agent definition to get correct command
				const agent = await (window as any).maestro.agents.get(agentId);
				if (!agent) {
					logger.error(`Agent not found: ${agentId}`);
					return;
				}
				const currentSessions = useSessionStore.getState().sessions;
				const validation = validateNewSession(
					name,
					workingDir,
					agentId as ToolType,
					currentSessions,
					sessionSshRemoteConfig?.enabled ? sessionSshRemoteConfig.remoteId : null
				);
				if (!validation.valid) {
					logger.error(`Session validation failed: ${validation.error}`);
					notifyToast({
						type: 'error',
						title: 'Agent Creation Failed',
						message: validation.error || 'Cannot create duplicate agent',
					});
					return;
				}

				const newId = generateId();
				const aiPid = 0;

				// For SSH sessions, defer git check until onSshRemote fires
				const isRemoteSession = sessionSshRemoteConfig?.enabled && sessionSshRemoteConfig.remoteId;
				let isGitRepo = false;
				let gitBranches: string[] | undefined;
				let gitTags: string[] | undefined;
				let gitRefsCacheTime: number | undefined;

				if (!isRemoteSession) {
					// Ensure auto-created local working directories exist on disk before
					// probing git state or launching the agent.
					if (workingDir && (window as any).maestro?.fs?.mkdir) {
						try {
							await (window as any).maestro.fs.mkdir(workingDir);
						} catch (mkdirErr) {
							logger.warn(
								`Failed to auto-create working directory ${workingDir}:`,
								undefined,
								mkdirErr
							);
						}
					}
					isGitRepo = await gitService.isRepo(workingDir);
					if (isGitRepo) {
						[gitBranches, gitTags] = await Promise.all([
							gitService.getBranches(workingDir),
							gitService.getTags(workingDir),
						]);
						gitRefsCacheTime = Date.now();
					}
				}

				const currentDefaults = useSettingsStore.getState();
				const initialTabId = generateId();
				const initialTab: AITab = {
					id: initialTabId,
					agentSessionId: null,
					name: null,
					starred: false,
					logs: [],
					inputValue: '',
					stagedImages: [],
					createdAt: Date.now(),
					state: 'idle',
					saveToHistory: currentDefaults.defaultSaveToHistory,
					showThinking: currentDefaults.defaultShowThinking,
				};

				const newSession: Session = {
					id: newId,
					name,
					toolType: agentId as ToolType,
					state: 'idle',
					cwd: workingDir,
					fullPath: workingDir,
					projectRoot: workingDir,
					additionalDirectories,
					createdAt: Date.now(),
					isGitRepo,
					gitBranches,
					gitTags,
					gitRefsCacheTime,
					aiLogs: [],
					shellLogs: [
						{
							id: generateId(),
							timestamp: Date.now(),
							source: 'system',
							text: 'Shell Session Ready.',
						},
					],
					workLog: [],
					contextUsage: 0,
					inputMode: agentId === 'terminal' ? 'terminal' : 'ai',
					aiPid,
					terminalPid: 0,
					port: 3000 + Math.floor(Math.random() * 100),
					isLive: false,
					changedFiles: [],
					fileTree: [],
					fileExplorerExpanded: [],
					fileExplorerScrollPos: 0,
					fileTreeAutoRefreshInterval: 180,
					shellCwd: workingDir,
					aiCommandHistory: [],
					shellCommandHistory: [],
					executionQueue: [],
					activeTimeMs: 0,
					aiTabs: [initialTab],
					activeTabId: initialTabId,
					closedTabHistory: [],
					filePreviewTabs: [],
					activeFileTabId: null,
					browserTabs: [],
					activeBrowserTabId: null,
					terminalTabs: [],
					activeTerminalTabId: null,
					unifiedTabOrder: [{ type: 'ai' as const, id: initialTabId }],
					unifiedClosedTabHistory: [],
					tabGroups: [],
					activeGroupId: null,
					nudgeMessage,
					newSessionMessage,
					customPath,
					customArgs,
					customEnvVars,
					customModel,
					customContextWindow,
					customProviderPath,
					customEffort: customEffort?.trim() || undefined,
					sessionSshRemoteConfig,
					groupId,
					autoRunFolderPath: `${workingDir}/${PLAYBOOKS_DIR}`,
					enableMaestroP,
					maestroPPath,
					maestroPMode,
					// Agent Resilience: only persist an explicit OFF; leaving these
					// undefined reads as ON via `resilienceEnabled`, so the default
					// behavior needs no stored value.
					retryOnAvailabilityErrors,
					retryOnTokenExhaustion,
					// Only persist an explicit opt-IN. The default is off, so an absent
					// value already means off and storing `false` on every non-Codex
					// agent would be noise in every session record.
					codexAutoResetOnExhaustion: codexAutoResetOnExhaustion === true ? true : undefined,
					// Codex only, and only a real program: anything else is Off.
					cyberAccessProgram:
						agentId === 'codex' && isCodexCyberAccessProgram(cyberAccessProgram)
							? cyberAccessProgram
							: undefined,
					claudeInteractive:
						agentId === 'claude-code' ? { mode: 'api', modeReason: 'auto' } : undefined,
				};

				setSessions((prev) => [...prev, newSession]);
				setActiveSessionId(newId);
				// Claim the agent for THIS window before any process spawns, so a
				// secondary window surfaces it immediately and the primary's catch-all
				// never flashes it. No-op in the primary window / outside a WindowProvider.
				void registerNewSession?.(newId);
				(window as any).maestro.stats.recordSessionCreated({
					sessionId: newId,
					agentType: agentId,
					projectPath: workingDir,
					createdAt: Date.now(),
					isRemote: !!isRemoteSession,
					isWorktree: false,
				});

				setActiveFocus('main');
				const trimmedInitialPrompt = initialPrompt?.trim() ?? '';
				const validInitialImages =
					Array.isArray(initialImages) && initialImages.length > 0 ? initialImages : undefined;
				if ((trimmedInitialPrompt || validInitialImages) && processInputRef) {
					setTimeout(() => {
						void processInputRef.current?.(trimmedInitialPrompt, {
							sessionId: newId,
							tabId: initialTabId,
							...(validInitialImages ? { images: validInitialImages } : {}),
						});
					}, 60);
				} else {
					setTimeout(() => inputRef.current?.focus(), 50);
				}

				// Fire-and-forget background AI naming & safe folder rename so the
				// agent starts running immediately without blocking the modal.
				if (
					!isRemoteSession &&
					trimmedInitialPrompt &&
					quickWorkspaceAutoName &&
					(quickWorkspaceAutoName.autoName || quickWorkspaceAutoName.autoFolder)
				) {
					requestQuickAgentAutoNaming({
						sessionId: newId,
						initialName: name,
						initialWorkingDir: workingDir,
						prompt: trimmedInitialPrompt,
						agentType: agentId,
						baseWorkingFolder: quickWorkspaceAutoName.baseWorkingFolder,
						autoName: quickWorkspaceAutoName.autoName,
						autoFolder: quickWorkspaceAutoName.autoFolder,
					});
				}
			} catch (error) {
				logger.error('Failed to create session:', undefined, error);
			}
		},
		[setSessions, setActiveSessionId, setActiveFocus, inputRef, registerNewSession, processInputRef]
	);

	// ========================================================================
	// deleteSession - opens the delete agent confirmation modal
	// ========================================================================
	const deleteSession = useCallback((id: string) => {
		const session = selectSessionById(id)(useSessionStore.getState());
		if (!session || session.isQuickChat) return;
		// Event-time modal open - stable callback identity for SessionList memo.
		useModalStore.getState().openModal('deleteAgent', { session });
	}, []);

	// ========================================================================
	// deleteWorktreeGroup - removes group + all agents
	// ========================================================================
	const deleteWorktreeGroup = useCallback(
		(groupId: string) => {
			const currentGroups = useSessionStore.getState().groups;
			const currentSessions = useSessionStore.getState().sessions;
			const group = currentGroups.find((g) => g.id === groupId);
			if (!group) return;

			const groupSessions = currentSessions.filter((s) => s.groupId === groupId);
			const sessionCount = groupSessions.length;

			showConfirmation(
				`Are you sure you want to remove the group "${group.name}" and all ${sessionCount} agent${
					sessionCount !== 1 ? 's' : ''
				} in it? This action cannot be undone.`,
				async () => {
					for (const session of groupSessions) {
						try {
							await (window as any).maestro.process.kill(`${session.id}-ai`);
						} catch (error) {
							logger.error('Failed to kill AI process:', undefined, error);
						}
						try {
							await (window as any).maestro.process.kill(`${session.id}-terminal`);
						} catch (error) {
							logger.error('Failed to kill terminal process:', undefined, error);
						}
						// Kill terminal tab PTYs - each tab has its own PTY
						for (const tab of session.terminalTabs || []) {
							try {
								await (window as any).maestro.process.kill(
									getTerminalSessionId(session.id, tab.id)
								);
							} catch (error) {
								logger.error('Failed to kill terminal tab process:', undefined, error);
							}
						}
						try {
							await (window as any).maestro.playbooks.deleteAll(session.id);
						} catch (error) {
							logger.error('Failed to delete playbooks:', undefined, error);
						}
					}

					const pathsToTrack = groupSessions
						.filter((s) => s.worktreeParentPath && s.cwd)
						.map((s) => s.cwd);

					if (pathsToTrack.length > 0) {
						setRemovedWorktreePaths((prev) => new Set([...prev, ...pathsToTrack]));
					}

					const sessionIdsToRemove = new Set(groupSessions.map((s) => s.id));
					const latestSessions = useSessionStore.getState().sessions;
					const newSessions = latestSessions.filter((s) => !sessionIdsToRemove.has(s.id));
					setSessions(newSessions);
					setGroups((prev) => removeGroupAndPromoteChildren(prev, groupId));

					setTimeout(() => flushSessionPersistence(), 0);

					const latestActiveId = useSessionStore.getState().activeSessionId;
					if (sessionIdsToRemove.has(latestActiveId) && newSessions.length > 0) {
						setActiveSessionId(newSessions[0].id);
					} else if (newSessions.length === 0) {
						setActiveSessionId('');
					}

					notifyToast({
						type: 'success',
						title: 'Group Removed',
						message: `Removed "${group.name}" and ${sessionCount} agent${
							sessionCount !== 1 ? 's' : ''
						}`,
					});
				}
			);
		},
		[
			showConfirmation,
			setSessions,
			setGroups,
			setActiveSessionId,
			setRemovedWorktreePaths,
			flushSessionPersistence,
		]
	);

	// ========================================================================
	// startRenamingSession / finishRenamingSession
	// ========================================================================
	const startRenamingSession = useCallback(
		(editKey: string) => {
			setEditingSessionId(editKey);
		},
		[setEditingSessionId]
	);

	const finishRenamingSession = useCallback(
		(sessId: string, newName: string) => {
			setSessions((prev) => {
				const updated = prev.map((s) => (s.id === sessId ? { ...s, name: newName } : s));
				const session = updated.find((s) => s.id === sessId);
				// Derive provider session ID: prefer session-level (legacy), fall back to active/first aiTab
				const providerSessionId =
					session?.agentSessionId ||
					session?.aiTabs?.find((t) => t.id === session.activeTabId)?.agentSessionId ||
					session?.aiTabs?.[0]?.agentSessionId;
				if (providerSessionId && session?.projectRoot) {
					const agentId = session.toolType || 'claude-code';
					if (agentId === 'claude-code') {
						(window as any).maestro.claude
							.updateSessionName(session.projectRoot, providerSessionId, newName)
							.catch((err: Error) =>
								logger.warn('[finishRenamingSession] Failed to sync session name:', undefined, err)
							);
					} else {
						(window as any).maestro.agentSessions
							.setSessionName(agentId, session.projectRoot, providerSessionId, newName)
							.catch((err: Error) =>
								logger.warn('[finishRenamingSession] Failed to sync session name:', undefined, err)
							);
					}
				}
				return updated;
			});
			setEditingSessionId(null);
		},
		[setSessions, setEditingSessionId]
	);

	// ========================================================================
	// toggleBookmark
	// ========================================================================
	const toggleBookmark = useCallback((sessionId: string) => {
		useSessionStore
			.getState()
			.setSessions((prev) =>
				prev.map((s) => (s.id === sessionId ? { ...s, bookmarked: !s.bookmarked } : s))
			);
	}, []);

	// ========================================================================
	// Drag and drop handlers
	// ========================================================================
	const handleDragStart = useCallback(
		(sessionId: string) => {
			setDraggingSessionId(sessionId);
		},
		[setDraggingSessionId]
	);

	const handleDragOver = useCallback((e: React.DragEvent) => {
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
	}, []);

	// ========================================================================
	// Group + move handlers
	// ========================================================================
	const handleCreateGroupAndMove = useCallback(
		(sessionId: string) => {
			setPendingMoveToGroupSessionId(sessionId);
			setCreateGroupModalOpen(true);
		},
		[setCreateGroupModalOpen]
	);

	const clearPendingMoveToGroup = useCallback(() => {
		setPendingMoveToGroupSessionId(null);
	}, []);

	const handleGroupCreated = useCallback(
		(groupId: string) => {
			if (pendingMoveToGroupSessionId) {
				setSessions((prev) =>
					prev.map((s) => {
						if (s.id === pendingMoveToGroupSessionId) return { ...s, groupId };
						// Also update worktree children to keep groupId in sync
						if (s.parentSessionId === pendingMoveToGroupSessionId) return { ...s, groupId };
						return s;
					})
				);
				setPendingMoveToGroupSessionId(null);
			}
		},
		[pendingMoveToGroupSessionId, setSessions]
	);

	return {
		addNewSession,
		createNewSession,
		deleteSession,
		deleteWorktreeGroup,
		startRenamingSession,
		finishRenamingSession,
		toggleBookmark,
		handleDragStart,
		handleDragOver,
		handleCreateGroupAndMove,
		clearPendingMoveToGroup,
		handleGroupCreated,
		pendingMoveToGroupSessionId,
	};
}
