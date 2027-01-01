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

import { parseAutoDriveSettings, type AutoDriveSettings } from '../../../shared/autoDrive';
import { useCallback, useState } from 'react';
import { projectTabProvider, resolveTabNativeProvider } from '../../utils/providerTabSessions';
import type { AdditionalDirectory, AITab, ToolType, Session } from '../../types';
import { useSessionStore, selectSessionById } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { useModalStore } from '../../stores/modalStore';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { refuseStationAgentRemoval } from '../../services/localAgentRemoval';
import { notifyToast } from '../../stores/notificationStore';
import { generateId } from '../../utils/ids';
import { validateNewSession } from '../../utils/sessionValidation';
import { getTerminalSessionId } from '../../utils/terminalTabHelpers';
import { startGroupOnboarding } from '../../services/groupLifecycle';
import { gitService } from '../../services/git';
import { applySeededTokenProxy } from '../../services/groupDefaultsPublish';
import { applyDefaultAgentTokenProxy } from '../../services/agentGateway';
import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../../shared/newAgentRecord';
import { isCodexTransport, type CodexTransport } from '../../../shared/codexTransport';
import type { RunOnSourceTarget } from '../../../shared/local-models/run-on';
import {
	peerGrantAccessMap,
	writtenPeerGrantFields,
	type PeerGrants,
} from '../../../shared/peerAgents';
import type { GroupDefaultsCreateExtras } from '../../../shared/groupAgentDefaults';
import type { HarnessControlMode } from '../../../shared/maestro-lib/providers/native-control';
import { logger } from '../../utils/logger';
import { killAgentAiProcesses } from '../../services/process';
import { removeGroupAndPromoteChildren } from '../../../shared/groupHierarchy';
import { withAgentInGroup } from '../../../shared/maestro-lib/agents/rules';
import { getAgentDisplayName, getPermissionModeLabel } from '../../../shared/agentMetadata';
import { permissionModeFields } from '../../utils/tabHelpers/focusFields';
import { isArchivedConversation, isConversationSession } from '../../utils/studioThreads';
import { archiveConversation, deleteConversationRecord } from '../../services/studioProviderSwitch';
import {
	isCodexCyberAccessProgram,
	type CodexCyberAccessProgram,
} from '../../../shared/codexCyberAccess';
import { refuseAgentOutsideHost } from '../../services/attachedHost';
import {
	requestQuickAgentAutoNaming,
	type QuickWorkspaceAutoNameOptions,
} from '../../services/quickAgentAutoNaming';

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
		/** Codex only: which transport chat turns use. `undefined` means `exec`. */
		codexTransport?: CodexTransport,
		/** Local Models gateway URL, already validated; `undefined` sets none. */
		gatewayUrl?: string,
		/** model source, already validated; `undefined` means the provider's model. */
		runOn?: RunOnSourceTarget,
		/** Peer Agents: the explicit rows and the two grants. An absent field means that source is off. */
		peerGrants?: PeerGrants,
		/** Group defaults the create form has no control for; stamped onto the new agent. */
		seedExtras?: GroupDefaultsCreateExtras,
		harnessControlMode?: HarnessControlMode,
		/** Permission mode for the fresh initial tab; omitted for ordinary new agents. */
		permissionMode?: AITab['permissionMode'],
		/** Codex only: the Daybreak program every turn requests. `undefined` is Codex default. */
		cyberAccessProgram?: CodexCyberAccessProgram,
		/** What Auto Drive answers when a turn ends. `undefined` is off. */
		autoDrive?: AutoDriveSettings,
		/** Codex only: `false` stops renewing this agent's idle login. `undefined` is on. */
		codexKeepAlive?: boolean,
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
	// PERF: Read modal actions inside callbacks via useModalStore.getState()
	// rather than subscribing at render time so SessionList memo stays intact.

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
			/** Codex only: which transport chat turns use. `undefined` means `exec`. */
			codexTransport?: CodexTransport,
			/** Local Models gateway URL, already validated; `undefined` sets none. */
			gatewayUrl?: string,
			/** model source, already validated; `undefined` means the provider's model. */
			runOn?: RunOnSourceTarget,
			/** Peer Agents: the explicit rows and the two grants. An absent field means that source is off. */
			peerGrants?: PeerGrants,
			/** Group defaults the create form has no control for; stamped onto the new agent. */
			seedExtras?: GroupDefaultsCreateExtras,
			harnessControlMode?: HarnessControlMode,
			permissionMode?: AITab['permissionMode'],
			/** Codex only: the Daybreak program every turn requests. `undefined` is Codex default. */
			cyberAccessProgram?: CodexCyberAccessProgram,
			/** What Auto Drive answers when a turn ends. `undefined` is off. */
			autoDrive?: AutoDriveSettings,
			/** Codex only: `false` stops renewing this agent's idle login. `undefined` is on. */
			codexKeepAlive?: boolean,
			/** Optional initial prompt dispatched immediately after the agent is created. */
			initialPrompt?: string,
			/** Optional background AI workspace naming/folder-rename instructions for quick start. */
			quickWorkspaceAutoName?: QuickWorkspaceAutoNameOptions,
			/** Optional initial images (data URLs) attached to the initial prompt. */
			initialImages?: string[]
		) => {
			if (refuseAgentOutsideHost()) return;
			try {
				// Get agent definition to get correct command
				const agent = await (window as any).maestro.agents.get(agentId);
				if (!agent) {
					logger.error(`Agent not found: ${agentId}`);
					return;
				}
				// Duplication must not turn an unsupported restricted mode into full access.
				if (
					(permissionMode === 'standard' && !agent.capabilities?.supportsStandardPermissionMode) ||
					(permissionMode === 'readonly' && !agent.capabilities?.supportsReadOnlyMode)
				) {
					notifyToast({
						type: 'error',
						title: 'Agent Creation Failed',
						message: `${getAgentDisplayName(agentId)} does not support ${getPermissionModeLabel(permissionMode, agentId)} permissions in Maestro. Choose a supported permission mode before creating this agent.`,
					});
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
				const newSession: Session = {
					...buildNewAgentRecord(
						{
							id: newId,
							name,
							toolType: agentId,
							cwd: workingDir,
							groupId,
							saveToHistory: currentDefaults.defaultSaveToHistory,
							showThinking: currentDefaults.defaultShowThinking,
						},
						{ generateId }
					),
					toolType: agentId as ToolType,
					additionalDirectories,
					isGitRepo,
					gitBranches,
					gitTags,
					gitRefsCacheTime,
					aiPid,
					nudgeMessage,
					autoDrive: parseAutoDriveSettings(autoDrive),
					newSessionMessage,
					customPath,
					customArgs,
					customEnvVars,
					customModel,
					customContextWindow,
					customProviderPath,
					customEffort: customEffort?.trim() || undefined,
					sessionSshRemoteConfig,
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
					// The opposite default: absent means on, so only the opt-out is stored.
					codexKeepAlive: codexKeepAlive === false ? false : undefined,
					// An explicit choice is stored as given, exec included: an absent value now
					// means the default (app-server), so `exec` must not be dropped here.
					codexTransport: isCodexTransport(codexTransport) ? codexTransport : undefined,
					// Set from the New Agent Models tab. The token proxy mode is not set
					// here: absent reads as `passthrough` when this URL is the proxy's.
					gatewayUrl: gatewayUrl || undefined,
					// Set from the New Agent Models tab. Absent means the provider's
					// own model. A target takes the gateway's place at launch.
					runOn,
					// Set from the New Agent Peers tab. Each source is stored only when
					// it is on: an absent field is what the roster reads as off.
					peerAgents: peerGrants?.peerAgents,
					peerDescription: peerGrants?.peerDescription,
					...writtenPeerGrantFields(peerGrantAccessMap(peerGrants)),
					// Group defaults the New Agent form has no control for, copied from
					// the group the agent was created in. The token proxy mode and its
					// background requests target are not among them: they are applied
					// below, through the writers that work out the proxy's address.
					customEnvVarsDisabled: seedExtras?.customEnvVarsDisabled,
					tierTargets: seedExtras?.tierTargets,
					systemOneOptOut: seedExtras?.systemOneOptOut,
					harnessControlMode: harnessControlMode === 'native' ? 'native' : undefined,
					// Codex only, and only a real program: anything else is Off.
					cyberAccessProgram:
						agentId === 'codex' && isCodexCyberAccessProgram(cyberAccessProgram)
							? cyberAccessProgram
							: undefined,
					claudeInteractive: newAgentClaudeInteractive(agentId),
				};
				if (permissionMode !== undefined) {
					newSession.aiTabs = newSession.aiTabs.map((tab) => ({
						...tab,
						...permissionModeFields(permissionMode),
					}));
				}

				setSessions((prev) => [...prev, newSession]);
				// Claim this window's agent before routing setup yields to IPC.
				void registerNewSession?.(newId);
				if (seedExtras?.tokenProxyMode) {
					await applySeededTokenProxy(newId, seedExtras);
				} else {
					await applyDefaultAgentTokenProxy(newId);
				}
				setActiveSessionId(newId);
				// The first spawn reads its routing (Codex transport, Claude token mode)
				// from the persisted record, so do not leave the new agent sitting in a
				// debounce that any streaming agent keeps re-arming.
				setTimeout(() => flushSessionPersistence(), 0);
				// Publish membership immediately: output from another agent can keep
				// resetting the debounce, leaving this agent without a host owner.
				flushSessionPersistence();
				(window as any).maestro.stats.recordSessionCreated({
					sessionId: newId,
					agentType: agentId,
					projectPath: workingDir,
					createdAt: Date.now(),
					isRemote: !!isRemoteSession,
					isWorktree: false,
				});
				// The group's Onboarding prompt, when it has one. Queued after the
				// routing above so the first turn launches on the agent's real settings.
				startGroupOnboarding(newId);

				setActiveFocus('main');
				const trimmedInitialPrompt = initialPrompt?.trim() ?? '';
				const validInitialImages =
					Array.isArray(initialImages) && initialImages.length > 0 ? initialImages : undefined;
				if ((trimmedInitialPrompt || validInitialImages) && processInputRef) {
					setTimeout(() => {
						void processInputRef.current?.(trimmedInitialPrompt, {
							sessionId: newId,
							tabId: newSession.activeTabId,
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
		[
			setSessions,
			setActiveSessionId,
			setActiveFocus,
			inputRef,
			registerNewSession,
			flushSessionPersistence,
			processInputRef,
		]
	);

	// ========================================================================
	// deleteSession - archives threads or opens the delete agent confirmation modal
	// ========================================================================
	const deleteSession = useCallback(
		(id: string) => {
			const session = selectSessionById(id)(useSessionStore.getState());
			if (!session || session.isQuickChat || refuseStationAgentRemoval(session)) return;
			// Studio threads are lightweight conversations, not long-lasting agents
			// whose working directories should ever be offered for deletion. Archive
			// active threads in one click; only offer permanent thread-record removal
			// once a thread is already archived.
			if (isConversationSession(session)) {
				if (!isArchivedConversation(session)) {
					void archiveConversation(session.id);
					return;
				}
				showConfirmation(
					`Permanently delete archived thread "${session.name}"? Your project folder and files will not be touched. This action cannot be undone.`,
					() => {
						void deleteConversationRecord(session.id);
					}
				);
				return;
			}
			// Event-time modal open - stable callback identity for SessionList memo.
			useModalStore.getState().openModal('deleteAgent', { session });
		},
		[showConfirmation]
	);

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
							await killAgentAiProcesses(session.id);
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
				const activeTab = session?.aiTabs?.find((t) => t.id === session.activeTabId);
				const fallback =
					session &&
					[activeTab, session.aiTabs?.[0]]
						.filter((tab) => tab !== undefined)
						.map((tab) => projectTabProvider(session, tab, resolveTabNativeProvider(tab, session)))
						.find((native) => native.tab?.agentSessionId);
				// The legacy ID belongs to the agent default; a tab fallback carries its own owner.
				const providerSessionId = session?.agentSessionId || fallback?.tab?.agentSessionId;
				if (providerSessionId && session?.projectRoot) {
					const agentId = session.agentSessionId ? session.toolType : fallback!.agent.toolType;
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
				setSessions((prev) => withAgentInGroup(prev, pendingMoveToGroupSessionId, groupId));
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
