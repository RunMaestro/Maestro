import {
	requestProviderTranslation,
	switchProviderWithoutConversion,
	translationReviewDestination,
} from '../../services/providerTranslation';
/**
 * useAppRemoteEventListeners.ts
 *
 * Extracted from App.tsx - handles all CustomEvent-based remote event listeners
 * dispatched by useRemoteIntegration (maestro:openFileTab, maestro:remoteCreateSession, etc.).
 *
 * These listeners bridge remote/web/CLI commands to the renderer's state and actions.
 */

import React from 'react';
import { useEventListener } from '../utils/useEventListener';
import { generateId } from '../../utils/ids';
import { withFileTreeRoot } from '../../utils/fileTreeRoot';
import { useSessionStore, selectSessionById } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../../shared/newAgentRecord';
import { asThinkingMode } from '../../../shared/types';
import { parseTierTargetsEdit } from '../../../shared/modelTiers';
import {
	applyPeerAgentEdits,
	parsePeerAgentEdits,
	parsePeerAgentRows,
	parsePeerGrantValue,
	peerAgentEditsProblem,
} from '../../../shared/peerAgents';
import { applyAgentConfigExtras } from '../../../shared/agentConfigExtras';
import { AUTO_MODEL, isAutoModel } from '../../../shared/autoModel';
import { autoModelProblem } from '../../../shared/autoTurn';
import { parseBackgroundRequests } from '../../../shared/local-models/background-requests';
import { parseGatewayUrlEdit } from '../../../shared/local-models/gateway';
import { parseSystemOneOptOutEdit } from '../../../shared/local-models/system-one-agent';
import {
	asTokenProxyMode,
	TOKEN_PROXY_MODES,
	TOKEN_PROXY_RETRIEVAL_NEEDS_COMPRESSION,
} from '../../../shared/local-models/token-proxy';
import {
	parseRunOnEdit,
	runOnGatewayEditProblem,
	type RunOnSourceTarget,
} from '../../../shared/local-models/run-on';
import { resolveAutoRunDocumentNames } from '../../../shared/autoRunDocumentPaths';
import {
	getRemoteMediaKind,
	getRemoteMediaName,
	isRemoteMediaUrl,
	type MediaOpenMode,
} from '../../../shared/mediaTypes';
import { useMediaPlaybackStore } from '../../stores/mediaPlaybackStore';
import { getBrowserTabPartition } from '../../utils/browserTabPersistence';
import { insertAfterActiveInUnifiedTabOrder } from '../../utils/unifiedTabOrderUtils';
import {
	createTerminalTab as createTerminalTabHelper,
	addTerminalTab as addTerminalTabHelper,
	resolveTerminalTab,
	getTerminalTabDisplayName,
	getTerminalSessionId,
} from '../../utils/terminalTabHelpers';
import type { AdditionalDirectory, Session, ToolType, Group, BatchRunConfig } from '../../types';
import type { BrowserTab } from '../../../shared/browserPage';
import { logger } from '../../utils/logger';
import { FILE_TREE_REFRESH_EVENT } from '../../utils/fileTreeRefresh';
import {
	withWorkingDirectory,
	workingDirectoryChangeBlocker,
} from '../../utils/agentWorkingDirectory';
import { startGroupOnboarding, offboardBeforeRemoval } from '../../services/groupLifecycle';
import { spawnPtyForTab } from '../../services/terminalSpawn';
import { applySeededTokenProxy } from '../../services/groupDefaultsPublish';
import { applyDefaultAgentTokenProxy } from '../../services/agentGateway';
import { seedRemoteCreate } from '../../services/groupSeededCreate';
import type { GroupDefaultsCreateFields } from '../../../shared/groupAgentDefaults';
import { flushSessionPersistenceNow } from '../../services/sessionPersistenceFlush';
import { readPathForOpen, revealPathInFileTree } from '../../services/fileTreeReveal';
import { requestDocumentChatPanel } from '../../services/documentChatPanel';
import { useTabStore } from '../../stores/tabStore';
import {
	createTabPidChangeHandler,
	createTabStateChangeHandler,
} from '../../components/TerminalView';
import { captureException, captureMessage } from '../../utils/sentry';
import { DEFAULT_BATCH_PROMPT } from '../batch/batchUtils';
import { gitService } from '../../services/git';
import {
	OFF_TOKEN_PROXY_FIELDS,
	setAgentBackgroundRequests,
	setAgentTokenProxyMode,
	setAgentTokenProxyRetrieval,
} from '../../services/agentGateway';
import { spawnWorktreeAgentAndDispatch } from '../../utils/worktreeSpawn';
import { resolveAutoRunDispatchTarget } from '../../services/autoRunDispatchTarget';
import { notifyToast } from '../../stores/notificationStore';
import { reserveGoalRunLaunch, releaseGoalRunLaunch, waitForGoalRunStart } from './goalRunLaunch';
import { killAgentAiProcesses } from '../../services/process';
import {
	canCreateGroupInside,
	canSetGroupParent,
	removeGroupAndPromoteChildren,
	setGroupCollapsed,
	setGroupHidden,
	setGroupParent,
} from '../../../shared/groupHierarchy';
import {
	validateGroupAppearance,
	validateGroupUpdate,
	type GroupUpdateRequest,
} from '../../../shared/groupAppearance';
import { isCodexTransport } from '../../../shared/codexTransport';
import { flushGroupsToDisk } from '../../services/groupPersistence';
import { applyRemoteGroupSettings } from '../../services/groupSettingsRemote';
import { isHarnessControlMode } from '../../../shared/maestro-lib/providers/native-control';
import { TAB_EDITABLE_KEYS, withAgentInGroup } from '../../../shared/maestro-lib/agents/rules';
import { setTabThinkingMode } from '../../services/tabThinkingMode';
import { starHostedTab, updateHostedTab } from '../../services/hostedTurns';
import { liftBusyReason, readLiftedTo } from '../../../shared/maestro-lib/agents/lift-pointer';
import {
	readReturnedFromHost,
	returnRestoreRefusal,
	withReturnedFromHost,
} from '../../../shared/maestro-lib/agents/lift-return-record';
import {
	TAB_CONTEXT_OP_EVENT,
	runRemoteTabContextOp,
	type TabContextOpEventDetail,
	type TabContextOpHandlers,
} from '../../services/tabContextOps';

/**
 * True when `autorun:listDocs` failed because the folder itself is missing,
 * not a folder, or not readable. The IPC wrapper flattens the error to a
 * string (`Error: ENOENT: no such file or directory, stat '...'`), so match on
 * the errno code and the handler's own "Path is not a directory".
 */
export function isUnreadableFolderError(error: string | undefined): boolean {
	return (
		typeof error === 'string' &&
		/\b(?:ENOENT|ENOTDIR|EACCES|EPERM)\b|Path is not a directory/.test(error)
	);
}

// ============================================================================
// Group update helpers
// ============================================================================

/**
 * Apply a validated update to one group. Pure so the ordering rules are
 * testable: the parent move runs first (it can reject on its own terms and
 * returns the list unchanged when it does), then the field-level sets and
 * clears are applied to the moved list.
 */
function applyGroupUpdate(
	groups: Group[],
	groupId: string,
	request: GroupUpdateRequest,
	clear: Set<string>
): Group[] {
	let next = groups;
	if (request.parentGroupId) {
		next = setGroupParent(next, groupId, request.parentGroupId);
	} else if (clear.has('parent')) {
		next = setGroupParent(next, groupId, undefined);
	}
	if (request.hidden !== undefined) {
		next = setGroupHidden(next, groupId, request.hidden);
	}
	if (request.collapsed !== undefined) {
		next = setGroupCollapsed(next, groupId, request.collapsed);
	}

	return next.map((group) => {
		if (group.id !== groupId) return group;
		const updated: Group = { ...group };
		if (request.name) updated.name = request.name.toUpperCase();
		// An icon and an emoji are alternative presentations of the same group,
		// and the Groups+ gate falls back to the emoji, so setting one never
		// discards the other - clearing is always explicit.
		if (request.emoji) updated.emoji = request.emoji;
		if (request.icon) updated.icon = request.icon;
		if (request.color) updated.color = request.color;
		// The emoji is non-optional on Group and the Left Bar renders it when
		// Groups+ is off, so clearing it restores the default folder rather
		// than leaving a group with no glyph at all.
		if (clear.has('emoji')) updated.emoji = '\u{1F4C2}';
		if (clear.has('icon')) delete updated.icon;
		if (clear.has('color')) delete updated.color;
		return updated;
	});
}

// ============================================================================
// Dependencies interface
// ============================================================================

export interface UseAppRemoteEventListenersDeps {
	/** Ref-like getter for current sessions array */
	sessionsRef: React.MutableRefObject<Session[]>;
	/** Switch active session (wrapper that also dismisses group chat) */
	setActiveSessionId: (id: string) => void;
	/** Update sessions array in store */
	setSessions: (sessions: Session[] | ((prev: Session[]) => Session[])) => void;
	/** Update groups array in store */
	setGroups: (groups: Group[] | ((prev: Group[]) => Group[])) => void;
	/** Open a file in a preview tab */
	handleOpenFileTab: (
		file: {
			path: string;
			name: string;
			content: string;
			sshRemoteId?: string;
			lastModified?: number;
			/** Optional 1-based line to jump to once the editor mounts (deep links). */
			pendingScrollToLine?: number;
		},
		options?: { targetSessionId?: string; activate?: boolean; mediaMode?: MediaOpenMode }
	) => void;
	/** Refresh the file tree for a session */
	refreshFileTree: (sessionId: string) => void;
	/** Refresh the Auto Run document list for the active session */
	handleAutoRunRefresh: (options?: { silent?: boolean }) => void;
	/** Start a batch (Auto Run) for a session */
	startBatchRun: (sessionId: string, config: BatchRunConfig, folderPath: string) => Promise<void>;
	/** Stop a batch run directly (no confirmation dialog) */
	stopBatchRun: (sessionId: string) => void;
	/** Resume a batch run that was paused on agent error */
	resumeAfterError: (sessionId: string) => void;
	/** Skip the failing document and continue with the next one */
	skipCurrentDocument: (sessionId: string) => void;
	/** Abort a paused-on-error batch run entirely */
	abortBatchOnError: (sessionId: string) => void;
	/** The AI tab overlay menu's Context handlers (Compact, Merge Into, Send to Agent). */
	tabContextOps: TabContextOpHandlers;
}

// ============================================================================
// Hook
// ============================================================================

export function useAppRemoteEventListeners(deps: UseAppRemoteEventListenersDeps): void {
	const {
		sessionsRef,
		setActiveSessionId,
		setSessions,
		setGroups,
		handleOpenFileTab,
		refreshFileTree,
		handleAutoRunRefresh,
		startBatchRun,
		stopBatchRun,
		resumeAfterError,
		skipCurrentDocument,
		abortBatchOnError,
		tabContextOps,
	} = deps;

	/**
	 * Switch the active agent and say who asked.
	 *
	 * A remote verb moving the Left Bar selection is indistinguishable, once it
	 * has happened, from the human clicking an agent: the state looks identical
	 * and nothing records which verb arrived. That is the evidence gap that made
	 * the last reported focus jump untraceable, so every agent-level switch this
	 * file performs goes through here and names its origin.
	 *
	 * Logged at `info` deliberately. The main-process logger defaults to
	 * `minLevel: 'info'` and drops `debug`, and file logging is Windows-only, so
	 * a `debug` line would be invisible to the macOS users who hit this.
	 */
	const switchActiveSession = (sessionId: string, origin: string) => {
		logger.info('[Remote] active agent switched', undefined, { origin, sessionId });
		setActiveSessionId(sessionId);
	};

	// --- Context: Compact / Merge Into / Send to Agent ---

	// `maestro-cli tab compact|merge|transfer`, forwarded by useRemoteIntegration.
	// Runs the overlay menu's own handlers and answers every path, a thrown
	// handler included, so the CLI never waits out its timeout.
	useEventListener(TAB_CONTEXT_OP_EVENT, (e: Event) => {
		const { request, reply } = (e as CustomEvent<TabContextOpEventDetail>).detail;
		runRemoteTabContextOp(request, tabContextOps)
			.then(reply)
			.catch((error: unknown) => {
				captureException(error, {
					extra: { event: TAB_CONTEXT_OP_EVENT, op: request.op, sessionId: request.sessionId },
				});
				reply({
					success: false,
					error: error instanceof Error ? error.message : String(error),
					sessionId: request.sessionId,
				});
			});
	});

	// --- File Operations ---

	// Handle remote open file tab events from CLI/web interface
	useEventListener('maestro:openFileTab', async (e: Event) => {
		const { sessionId, filePath, background, switchToAgent, mediaMode, line, documentChat } = (
			e as CustomEvent
		).detail as {
			sessionId: string;
			filePath: string;
			/**
			 * true = create the preview tab without moving the human at all: neither
			 * the active agent nor the active tab inside any agent changes. Absent
			 * means an in-app open (a toast click, a file-tree click, a deep link),
			 * which is a human asking to be taken there.
			 */
			background?: boolean;
			/**
			 * false = the older, weaker `--no-switch` ask: stay on the current agent,
			 * but still activate the tab inside the target one. Absent means switch.
			 */
			switchToAgent?: boolean;
			/**
			 * 'queue' = audio/video goes into the player's queue without starting
			 * (`maestro-cli open-file --queue`). Absent means open-and-play.
			 */
			mediaMode?: MediaOpenMode;
			/** Optional 1-based line to jump to once the file is open. Set by
			 *  maestro://file/...#L<n> deep links. */
			line?: number;
			/** Open the document's embedded chat after the preview is ready. */
			documentChat?: 'voice';
		};
		const session = sessionsRef.current.find((s) => s.id === sessionId);
		if (!session) {
			logger.error('[Remote] Session not found for openFileTab:', undefined, sessionId);
			return;
		}
		// An http(s) URL is remote media (`maestro-cli open-file <url>`). There is
		// no file to read and no preview tab to make, so it goes straight to the
		// player. No agent switch either: the player is app-wide, so the agent the
		// URL was filed under is not somewhere the user needs to be.
		if (isRemoteMediaUrl(filePath)) {
			const request = {
				path: filePath,
				name: getRemoteMediaName(filePath),
				kind: getRemoteMediaKind(filePath),
				sessionId: session.id,
				sessionName: session.name,
			};
			const store = useMediaPlaybackStore.getState();
			if (mediaMode === 'queue') store.enqueueMedia([request]);
			else store.openMedia(request);
			return;
		}
		const sshRemoteId =
			session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
		// Three distinct outcomes, because `--no-switch` and `--background` are
		// different asks and both have to keep working:
		//
		//   neither          -> switch agent, activate the tab (today's default)
		//   --no-switch      -> stay on this agent, still activate the tab there
		//   --background     -> touch nothing that is currently rendered, anywhere
		//
		// Suppressing only the agent switch was never enough for the strong case:
		// a file tab outranks the AI tab in the render precedence, so activating
		// one changes the view even when the caller stayed on the same agent.
		// That is exactly why `--no-switch` reads like `--background` and is not.
		//
		// Queueing media never switches agents either: the player is app-wide, so
		// the agent the file belongs to is not somewhere the user needs to be.
		if (!background && switchToAgent !== false && mediaMode !== 'queue') {
			switchActiveSession(sessionId, 'open-file');
		}
		try {
			const target = await readPathForOpen(filePath, sshRemoteId);
			if (target?.kind === 'directory') {
				// `maestro-cli open-file <folder>` reveals it in the Files panel, the
				// same thing clicking a folder link in the chat does. Focus follows
				// the agent switch: a background or --no-switch open stays put.
				const focus = !background && switchToAgent !== false;
				if (!revealPathInFileTree(sessionId, filePath, { focus })) {
					logger.error('[Remote] Folder is outside the agent file tree:', undefined, filePath);
				}
				return;
			}
			if (target) {
				const { content, lastModified } = target;
				const filename = filePath.split(/[\\/]/).pop() || filePath;
				handleOpenFileTab(
					{
						path: filePath,
						name: filename,
						content,
						lastModified,
						sshRemoteId,
						pendingScrollToLine: line,
					},
					{ targetSessionId: sessionId, activate: !background, mediaMode }
				);
				if (documentChat === 'voice' && !background) {
					requestDocumentChatPanel({ path: filePath, sessionId, voice: true });
				}
			}
		} catch (error) {
			logger.error('[Remote] Failed to open file tab:', undefined, error);
		}
	});

	// Handle remote refresh file tree events from CLI/web interface
	useEventListener(FILE_TREE_REFRESH_EVENT, (e: Event) => {
		const { sessionId } = (e as CustomEvent).detail;
		refreshFileTree(sessionId);
	});

	// Handle remote open browser tab events from CLI/web interface.
	// Acks success to responseChannel so the CLI only reports success after
	// the tab is actually created.
	useEventListener('maestro:openBrowserTab', (e: Event) => {
		const { sessionId, url, responseChannel, background } = (e as CustomEvent).detail as {
			sessionId: string;
			url: string;
			responseChannel?: string;
			background?: boolean;
		};
		const ack = (success: boolean, tabId?: string) => {
			if (responseChannel) {
				window.maestro.process.sendRemoteOpenBrowserTabResponse(responseChannel, success, tabId);
			}
		};
		const session = sessionsRef.current.find((s) => s.id === sessionId);
		if (!session) {
			logger.error('[Remote] Session not found for openBrowserTab:', undefined, sessionId);
			ack(false);
			return;
		}
		// A background tab must not move the user: leave the active agent alone
		// and leave whatever tab they were on visible. Agents doing research
		// open tabs this way so the window doesn't jump mid-keystroke.
		if (!background) {
			switchActiveSession(sessionId, 'open-browser');
		}
		const newBrowserTab: BrowserTab = {
			id: generateId(),
			url,
			title: url,
			createdAt: Date.now(),
			partition: getBrowserTabPartition(sessionId),
			canGoBack: false,
			canGoForward: false,
			isLoading: true,
			favicon: null,
		};
		setSessions((prev) =>
			prev.map((s) => {
				if (s.id !== sessionId) return s;
				const withTab = {
					...s,
					browserTabs: [...(s.browserTabs || []), newBrowserTab],
					unifiedTabOrder: insertAfterActiveInUnifiedTabOrder(s, {
						type: 'browser',
						id: newBrowserTab.id,
					}),
				};
				if (background) return withTab;
				return {
					...withTab,
					activeFileTabId: null,
					activeBrowserTabId: newBrowserTab.id,
					activeTerminalTabId: null,
					inputMode: 'ai' as const,
				};
			})
		);
		ack(true, newBrowserTab.id);
	});

	// Handle remote close browser tab events from CLI/web interface. Resolves
	// the owning agent from the tab id so callers only need what open-browser
	// handed back. Acks false when no such tab exists, so an agent cleaning up
	// after itself can tell a no-op from a real close.
	useEventListener('maestro:closeBrowserTab', (e: Event) => {
		const { tabId, responseChannel } = (e as CustomEvent).detail as {
			tabId: string;
			responseChannel?: string;
		};
		const ack = (success: boolean) => {
			if (responseChannel) {
				window.maestro.process.sendRemoteCloseBrowserTabResponse(responseChannel, success);
			}
		};
		const owner = sessionsRef.current.find((s) =>
			(s.browserTabs || []).some((t) => t.id === tabId)
		);
		if (!owner) {
			ack(false);
			return;
		}
		setSessions((prev) =>
			prev.map((s) => {
				if (s.id !== owner.id) return s;
				return {
					...s,
					browserTabs: (s.browserTabs || []).filter((t) => t.id !== tabId),
					// Only clear the active pointer when the closed tab was the
					// visible one; a background tab closing must not change the view.
					activeBrowserTabId: s.activeBrowserTabId === tabId ? null : s.activeBrowserTabId,
					unifiedTabOrder: (s.unifiedTabOrder || []).filter(
						(ref) => !(ref.type === 'browser' && ref.id === tabId)
					),
				};
			})
		);
		ack(true);
	});

	// Handle remote open terminal tab events from CLI/web interface.
	// Acks success to responseChannel so the CLI only reports success after
	// the tab is actually created.
	useEventListener('maestro:openTerminalTab', (e: Event) => {
		const { sessionId, config, responseChannel, background } = (e as CustomEvent).detail as {
			sessionId: string;
			config: {
				cwd?: string;
				shell?: string;
				name?: string | null;
				command?: string;
				inputRequired?: boolean;
			};
			responseChannel?: string;
			background?: boolean;
		};
		const ack = (success: boolean, tabId?: string) => {
			if (responseChannel) {
				window.maestro.process.sendRemoteOpenTerminalTabResponse(responseChannel, success, tabId);
			}
		};
		const session = sessionsRef.current.find((s) => s.id === sessionId);
		if (!session) {
			logger.error('[Remote] Session not found for openTerminalTab:', undefined, sessionId);
			ack(false);
			return;
		}
		if (!background) {
			switchActiveSession(sessionId, 'open-terminal');
		}
		const baseTab = createTerminalTabHelper(
			config?.shell,
			config?.cwd ?? session.cwd,
			config?.name ?? null
		);
		// A requested command becomes the tab's startup command rather than a
		// one-shot write: TerminalView already runs that once the PTY is up, and
		// storing it means a `npm run dev` terminal comes back after a restart or
		// a manual restart of the tab instead of reopening to an empty shell.
		const command = config?.command?.trim();
		const tab = command ? { ...baseTab, startupCommand: command } : baseTab;
		setSessions((prev) =>
			prev.map((s) => {
				if (s.id !== sessionId) return s;
				// A background terminal is added to the tab bar and nothing else:
				// `activate: false` leaves every active-* id alone, and the mode is
				// left as-is because flipping the agent into terminal mode is itself
				// a view change for anyone looking at that agent.
				if (background) return addTerminalTabHelper(s, tab, { activate: false });
				return { ...addTerminalTabHelper(s, tab), inputMode: 'terminal' as const };
			})
		);

		// Start the shell here rather than leaving it to TerminalView. That component
		// only renders the agent the user is looking at, and only spawns for the ACTIVE
		// tab (or a non-active one carrying a startup command), so a backgrounded
		// terminal never got a PTY at all: the tab existed, `send-terminal` reported
		// "has no running shell yet", and the only fix was to click it - which is the
		// one thing `--background` exists to avoid. Spawning at creation makes the tab
		// usable immediately no matter which agent is on screen.
		//
		// Safe to call unconditionally: the spawn dedupes in-flight calls by process
		// id, and the runtime initialization marker stops TerminalView spawning
		// a second one when it later mounts, including ConPTY with PID 0.
		const sessionForSpawn = selectSessionById(sessionId)(useSessionStore.getState());
		if (sessionForSpawn) {
			void spawnPtyForTab({
				session: sessionForSpawn,
				tab,
				onPid: (tabId, pid) => {
					createTabPidChangeHandler(sessionId)(tabId, pid);
					if (config?.inputRequired) {
						const currentSession = selectSessionById(sessionId)(useSessionStore.getState());
						const currentIndex =
							currentSession?.terminalTabs?.findIndex((item) => item.id === tabId) ?? -1;
						if (!currentSession || currentIndex < 0) return;
						const currentTab = currentSession.terminalTabs![currentIndex];
						const tabName = getTerminalTabDisplayName(currentTab, currentIndex);
						notifyToast({
							color: 'yellow',
							title: 'Terminal needs your input',
							message: 'Your input is needed.',
							project: currentSession.name,
							tabName,
							sessionId,
							clickAction: { kind: 'open-terminal', sessionId, tabRef: tab.id },
						});
					}
				},
				onSpawnFailure: (tabId, message) => {
					// No xterm to write into from here, so report through the store and a
					// toast. The tab stays as a restartable exited tab in every mode, exactly
					// as it does on the view path.
					logger.warn('Background terminal PTY spawn failed', 'RemoteEvents', {
						sessionId,
						tabId,
						message,
					});
					createTabStateChangeHandler(sessionId)(tabId, 'exited');
					notifyToast({ type: 'error', title: 'Failed to start terminal', message });
				},
			});
		}

		ack(true, tab.id);
	});

	// Handle remote writes into an existing terminal tab from CLI/web interface.
	// This is the "type into the terminal the user is looking at" path, as
	// opposed to openTerminalTab which makes a new one.
	useEventListener('maestro:writeTerminalTab', async (e: Event) => {
		const { sessionId, tabRef, data, responseChannel } = (e as CustomEvent).detail as {
			sessionId: string;
			tabRef?: string;
			data: string;
			responseChannel?: string;
		};
		const ack = (
			success: boolean,
			result?: { error?: string; tabId?: string; tabName?: string }
		) => {
			if (responseChannel) {
				window.maestro.process.sendRemoteWriteTerminalTabResponse(responseChannel, success, result);
			}
		};

		const resolved = resolveTerminalTab(sessionsRef.current, sessionId, tabRef);
		if (!resolved) {
			const session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session) {
				ack(false, { error: 'Agent not found' });
			} else if (tabRef) {
				ack(false, { error: `No terminal tab matching "${tabRef}"` });
			} else if ((session.terminalTabs || []).length === 0) {
				ack(false, {
					error: 'No terminal tab is open for this agent. Use open-terminal first.',
				});
			} else {
				ack(false, {
					error: 'Several terminal tabs are open and none is active. Pass --tab to pick one.',
				});
			}
			return;
		}

		const { session: owner, tab } = resolved;
		const index = (owner.terminalTabs || []).findIndex((t) => t.id === tab.id);
		const tabName = getTerminalTabDisplayName(tab, index);

		// The PTY lives in the main process and outlives its React view, so a
		// write lands even when the owning agent is not on screen. A tab that was
		// never initialized has no PTY at all, and only the ACTIVE
		// session has a live TerminalView that would spawn one. Waiting for a
		// background agent would stall until the timeout for a shell that is
		// never coming, so wait only when it can actually arrive - and never
		// switch agents to force it, since that would yank the screen away to
		// service a background command.
		let initialized = tab.ptyInitialized || tab.pid !== 0;
		if (!initialized && tab.state !== 'exited') {
			const isActiveSession = useSessionStore.getState().activeSessionId === owner.id;
			if (isActiveSession) {
				const deadline = Date.now() + 4000;
				while (!initialized && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 100));
					const current = (
						sessionsRef.current.find((s) => s.id === owner.id)?.terminalTabs || []
					).find((t) => t.id === tab.id);
					initialized = !!current && (current.ptyInitialized || current.pid !== 0);
					if (current?.state === 'exited') break;
				}
			}
		}
		if (!initialized || tab.state === 'exited') {
			ack(false, {
				error:
					tab.state === 'exited'
						? `Terminal "${tabName}" has exited. Restart it from the tab menu, or open a new one.`
						: `Terminal "${tabName}" has no running shell yet. Select the tab in Maestro, or use open-terminal --command.`,
				tabId: tab.id,
				tabName,
			});
			return;
		}

		const success = await window.maestro.process.write(
			getTerminalSessionId(owner.id, tab.id),
			data
		);
		ack(success, {
			error: success ? undefined : `Failed to write to terminal "${tabName}"`,
			tabId: tab.id,
			tabName,
		});
	});

	// Handle remote terminal tab listing from CLI/web interface. Terminal tabs
	// live only in renderer state, so this is the only way a caller can discover
	// what is open before writing to it.
	useEventListener('maestro:listTerminalTabs', (e: Event) => {
		const { sessionId, responseChannel } = (e as CustomEvent).detail as {
			sessionId?: string;
			responseChannel?: string;
		};
		if (!responseChannel) return;
		const sessions = sessionId
			? sessionsRef.current.filter((s) => s.id === sessionId)
			: sessionsRef.current;
		const tabs = sessions.flatMap((session) =>
			(session.terminalTabs || []).map((tab, index) => ({
				tabId: tab.id,
				agentId: session.id,
				agentName: session.name,
				name: getTerminalTabDisplayName(tab, index),
				cwd: tab.cwd || session.cwd || '',
				pid: tab.pid,
				state: tab.state,
				active: session.activeTerminalTabId === tab.id,
				startupCommand: tab.startupCommand ?? null,
			}))
		);
		window.maestro.process.sendRemoteListTerminalTabsResponse(responseChannel, tabs);
	});

	// --- Auto Run Operations ---

	// Handle remote refresh auto-run docs events from CLI/web interface
	useEventListener('maestro:refreshAutoRunDocs', (e: Event) => {
		const { sessionId, background } = (e as CustomEvent).detail as {
			sessionId: string;
			background?: boolean;
		};
		const currentActiveId = useSessionStore.getState().activeSessionId;
		if (sessionId === currentActiveId) {
			// Already the active session - refresh immediately. A background caller
			// still gets the refresh; what it opts out of is the flash, which is a
			// confirmation of an action the user took and not of one an agent took.
			handleAutoRunRefresh(background === true ? { silent: true } : undefined);
		} else if (background === true) {
			// Nothing on screen is showing this agent's Auto Run list, so there is
			// nothing to re-read into: the loader effect reads the folder fresh when
			// the user switches to it. Doing nothing here IS the refresh, and it is
			// the only reading of `--background` that leaves the view alone - the
			// switch below is how the non-background path gets the target refreshed
			// at all.
		} else {
			// Switch to the target session - the autoRunFolderPath useEffect
			// will trigger handleAutoRunRefresh for the newly active session
			switchActiveSession(sessionId, 'refresh-auto-run');
		}
	});

	// Handle remote set Auto Run folder events from web interface - repoints
	// a session at a different `.maestro/` folder, mirroring desktop's
	// `dialog.selectFolder` + `handleAutoRunFolderSelected` flow. Lists docs
	// from the new path via the autorun preload API and writes the new folder
	// + first doc + content into the session atomically; the session storage
	// layer persists `autoRunFolderPath` on the next save tick.
	useEventListener('maestro:setAutoRunFolder', async (e: Event) => {
		const { sessionId, folderPath, responseChannel } = (e as CustomEvent).detail as {
			sessionId: string;
			folderPath: string;
			responseChannel: string;
		};

		try {
			const session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session) {
				window.maestro.process.sendRemoteSetAutoRunFolderResponse(responseChannel, {
					success: false,
					error: `Session ${sessionId} not found`,
				});
				return;
			}

			const sshRemoteId =
				session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;

			let listResult: {
				success: boolean;
				files?: string[];
				tree?: unknown[];
				error?: string;
			} | null = null;
			try {
				listResult = await window.maestro.autorun.listDocs(folderPath, sshRemoteId);
			} catch (error) {
				captureException(error, {
					extra: { sessionId, folderPath, responseChannel, sshRemoteId },
				});
				listResult = {
					success: false,
					error: error instanceof Error ? error.message : String(error),
				};
			}

			// Treat a structured failure the same as a thrown one - otherwise we
			// silently repoint the session at an unreadable folder and the caller
			// gets a false-positive `{ success: true }`.
			if (!listResult?.success) {
				// A folder the caller named that is missing, not a folder, or not
				// readable is their input, and the error goes straight back to
				// them below. Only report a failure we cannot explain (MAESTRO-15D).
				if (!isUnreadableFolderError(listResult?.error)) {
					captureMessage('AutoRun listDocs returned failure', {
						level: 'error',
						extra: { sessionId, folderPath, responseChannel, sshRemoteId, listResult },
					});
				}
				window.maestro.process.sendRemoteSetAutoRunFolderResponse(responseChannel, {
					success: false,
					error: listResult?.error || `Could not read folder ${folderPath}`,
				});
				return;
			}

			const firstFile = listResult.files?.[0];
			let firstFileContent = '';
			if (firstFile) {
				try {
					const contentResult = await window.maestro.autorun.readDoc(
						folderPath,
						firstFile + '.md',
						sshRemoteId
					);
					if (contentResult.success) {
						firstFileContent = contentResult.content || '';
					}
				} catch {
					/* leave empty; the autoRunContent useEffect will retry on next select */
				}
			}

			setSessions((prev) =>
				prev.map((s) =>
					s.id === sessionId
						? {
								...s,
								autoRunFolderPath: folderPath,
								autoRunSelectedFile: firstFile,
								autoRunContent: firstFileContent,
								autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
							}
						: s
				)
			);

			window.maestro.process.sendRemoteSetAutoRunFolderResponse(responseChannel, {
				success: true,
			});
		} catch (error) {
			captureException(error, { extra: { sessionId, folderPath, responseChannel } });
			window.maestro.process.sendRemoteSetAutoRunFolderResponse(responseChannel, {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});

	// Handle remote configure auto-run events from CLI/web interface
	useEventListener('maestro:configureAutoRun', async (e: Event) => {
		const { sessionId, config, responseChannel } = (e as CustomEvent).detail;

		try {
			// Find the target session
			const session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session) {
				window.maestro.process.sendRemoteConfigureAutoRunResponse(responseChannel, {
					success: false,
					error: `Session ${sessionId} not found`,
				});
				return;
			}

			// Saved playbooks and launched runs both name documents relative to the
			// Auto Run folder without `.md`, which is what every runner joins back
			// to a path. The CLI and Cue send absolute `.md` paths, so both cases
			// convert them here and refuse a document outside the folder by name.
			let folderRelativeDocuments: Array<{ filename: string; resetOnCompletion?: boolean }> = [];
			if (config.saveAsPlaybook || config.launch) {
				const folderPath = session.autoRunFolderPath;
				if (!folderPath) {
					window.maestro.process.sendRemoteConfigureAutoRunResponse(responseChannel, {
						success: false,
						error: 'No Auto Run folder configured for this session',
					});
					return;
				}
				const resolved = resolveAutoRunDocumentNames(config.documents || [], folderPath);
				if ('error' in resolved) {
					window.maestro.process.sendRemoteConfigureAutoRunResponse(responseChannel, {
						success: false,
						error: resolved.error,
					});
					return;
				}
				folderRelativeDocuments = resolved.documents;
			}

			// Case 1: Save as playbook
			if (config.saveAsPlaybook) {
				const result = await window.maestro.playbooks.create(sessionId, {
					name: config.saveAsPlaybook,
					documents: folderRelativeDocuments.map((doc) => ({
						filename: doc.filename,
						resetOnCompletion: doc.resetOnCompletion || false,
					})),
					loopEnabled: config.loopEnabled || false,
					maxLoops: config.maxLoops,
					prompt: config.prompt || '',
				});
				window.maestro.process.sendRemoteConfigureAutoRunResponse(responseChannel, {
					success: result.success,
					playbookId: result.playbook?.id,
					error: result.error,
				});
				return;
			}

			// Case 2: Launch auto-run immediately
			if (config.launch) {
				const folderPath = session.autoRunFolderPath as string;
				const documents = folderRelativeDocuments.map((doc) => ({
					id: generateId(),
					filename: doc.filename,
					resetOnCompletion: doc.resetOnCompletion || false,
					isDuplicate: false,
				}));

				if (documents.length === 0) {
					window.maestro.process.sendRemoteConfigureAutoRunResponse(responseChannel, {
						success: false,
						error: 'No documents provided for auto-run',
					});
					return;
				}

				// CLI/web callers omit prompt → fall back to the default Auto Run prompt
				// template (autorun-default.md), matching what BatchRunnerModal does for
				// GUI launches. An empty string here propagates as undefined through
				// useBatchProcessor → useDocumentProcessor → spawn, causing claude
				// `--print` to exit 1 with "Input must be provided either through stdin
				// or as a prompt argument".
				//
				// Note: batchConfig.worktree is intentionally NOT pre-populated from the
				// raw config payload. The mobile client sends the user-typed branch
				// (e.g. "Cue Dashboard") and a path computed before sanitization, both
				// of which can drift from what spawnWorktreeAgentAndDispatch actually
				// resolves on disk (sanitized branch, or an existingPath returned by
				// `git worktree add` when the branch already had a worktree). The
				// resolver below writes the resolved values onto batchConfig.worktree
				// when a pull request was asked for, so PR creation downstream sees
				// the correct path/branch.
				// Per-run model/effort override (CLI `--model` / `--effort`). Spread
				// only when set so an omitted flag never serializes as an empty string,
				// which would pin the run to a nonexistent model instead of falling
				// through to the agent default.
				const batchConfig: BatchRunConfig = {
					documents,
					prompt: config.prompt || DEFAULT_BATCH_PROMPT,
					loopEnabled: config.loopEnabled || false,
					maxLoops: config.maxLoops,
					...(config.model && { model: config.model }),
					...(config.effort && { effort: config.effort }),
					// Checked by main (`parseRunOnTarget`) before it is sent here.
					...(config.runOn && { runOn: config.runOn }),
					...(config.ignoreModelHints && { ignoreModelHints: true }),
					// Only the non-default is forwarded; `task` is what the batch
					// processor does when the field is absent.
					...(config.taskSelectionMode === 'document' && {
						taskSelectionMode: 'document' as const,
					}),
					// Auto-resume: absent means the documented default, so each field
					// is forwarded only when the caller actually chose it.
					...(config.autoResumeOnError === false && { autoResumeOnError: false }),
					...(typeof config.autoResumeAfterMin === 'number' && {
						autoResumeAfterMin: config.autoResumeAfterMin,
					}),
					...(typeof config.maxAutoResumes === 'number' && {
						maxAutoResumes: config.maxAutoResumes,
					}),
				};

				// Where the run executes. A scheduled run (Cue) names its target the
				// way the Auto Run window does, as a `worktreeTarget` in any of the
				// three modes. The CLI and the web client send the older
				// `worktree` block, which only ever meant "create a new one".
				//
				// baseBranch resolution order for that older block: explicit
				// `worktree.baseBranch` from the caller (CLI `--base-branch`, mobile
				// picker) wins. Fall back to `prTargetBranch` only for older clients
				// that conflated the two, then to "main" as a final default.
				//
				// Setting worktreeTarget also tells startBatchRun to skip its own
				// setupWorktree call - the resolver below has already created the
				// directory and built the agent, bound to the launching parent.
				// Without that, startBatchRun creates the worktree on disk with no
				// agent bound to it, and chokidar attaches the new directory to
				// whichever sibling's worktreeConfig.basePath matches first (PR #946).
				if (config.worktreeTarget) {
					batchConfig.worktreeTarget = config.worktreeTarget;
				} else if (config.worktree?.enabled) {
					batchConfig.worktreeTarget = {
						mode: 'create-new',
						newBranchName: config.worktree.branchName,
						baseBranch: config.worktree.baseBranch || config.worktree.prTargetBranch || 'main',
						createPROnCompletion: Boolean(config.worktree.createPROnCompletion),
					};
				}

				// Resolves to the launching agent when there is no worktree target.
				// Any failure ends the launch: nobody is at the keyboard to redirect
				// a scheduled or scripted run, and quietly running it in the
				// launching agent's own checkout is the one outcome a worktree
				// target exists to prevent.
				const dispatch = await resolveAutoRunDispatchTarget(session, batchConfig);
				if (!dispatch.ok) {
					logger.error('[Remote] Auto Run worktree target unavailable:', undefined, dispatch);
					window.maestro.process.sendRemoteConfigureAutoRunResponse(responseChannel, {
						success: false,
						error: dispatch.message,
					});
					return;
				}
				const targetSessionId = dispatch.sessionId;

				// Send success response immediately - startBatchRun is long-running
				// and would exceed the IPC/CLI timeout if awaited.
				window.maestro.process.sendRemoteConfigureAutoRunResponse(responseChannel, {
					success: true,
				});
				startBatchRun(targetSessionId, batchConfig, folderPath).catch((err) => {
					logger.error('[Remote] Failed to start auto-run:', undefined, err);
				});
				return;
			}

			// Case 3: Just configure (no launch, no save)
			// Without --launch or --save-as, there is no persistent state to update.
			// Return an error guiding the user to use one of those flags.
			window.maestro.process.sendRemoteConfigureAutoRunResponse(responseChannel, {
				success: false,
				error: 'Use --launch to start auto-run immediately, or --save-as to save as a playbook',
			});
		} catch (error) {
			logger.error('[Remote] Failed to configure auto-run:', undefined, error);
			window.maestro.process.sendRemoteConfigureAutoRunResponse(responseChannel, {
				success: false,
				error: String(error),
			});
		}
	});

	// Handle a remote Goal-Driven Auto Run launch from the CLI
	// (`maestro-cli goal-run --visible`). Routes to the SAME
	// `startBatchRun({ goalConfig })` entry point the Auto Run modal's Go button
	// uses, so the run is desktop-owned: it appears in the Auto Run surface, is
	// stoppable via `stop-auto-run`, and shows up in `session list` for free.
	//
	// Unlike `maestro:configureAutoRun`, this does NOT ack success up front.
	// Every cheap failure is checked synchronously before the agent is claimed,
	// and the reply then waits for the run to actually reach a running state -
	// a CLI that is told "launched" needs that to be true.
	useEventListener('maestro:launchGoalRun', async (e: Event) => {
		const { sessionId, config, responseChannel } = (e as CustomEvent).detail as {
			sessionId: string;
			config: {
				goal: string;
				exitCriteria?: string;
				maxIterations?: number | null;
				model?: string;
				effort?: string;
				runOn?: import('../../../shared/local-models/run-on').RunOnTarget;
			};
			responseChannel: string;
		};

		const respond = (result: { success: boolean; tabId?: string; code?: string; error?: string }) =>
			window.maestro.process.sendRemoteLaunchGoalRunResponse(responseChannel, result);

		const session =
			sessionsRef.current.find((s) => s.id === sessionId) ||
			selectSessionById(sessionId)(useSessionStore.getState());
		if (!session) {
			respond({
				success: false,
				code: 'SESSION_NOT_FOUND',
				error: `Agent ${sessionId} not found`,
			});
			return;
		}

		const goal = config?.goal?.trim() ?? '';
		if (!goal) {
			respond({ success: false, code: 'EMPTY_GOAL', error: 'A non-empty goal is required' });
			return;
		}

		// The goal runner honors this too, but it bails with only a toast, which
		// would surface to the CLI as an opaque failed launch.
		if (useSettingsStore.getState().autoRunDisabled) {
			respond({
				success: false,
				code: 'AUTO_RUN_DISABLED',
				error: 'Auto Run is disabled in Settings',
			});
			return;
		}

		// Synchronous claim - see goalRunLaunch.ts for why this cannot be a plain
		// isRunning read.
		if (!reserveGoalRunLaunch(sessionId)) {
			respond({
				success: false,
				code: 'AGENT_BUSY',
				error: `Agent "${session.name}" already has an Auto Run in progress`,
			});
			return;
		}

		try {
			const batchConfig: BatchRunConfig = {
				documents: [],
				prompt: '',
				loopEnabled: false,
				maxLoops: null,
				goalConfig: {
					goal,
					exitCriteria: config.exitCriteria?.trim() ?? '',
					maxIterations: config.maxIterations ?? null,
				},
				...(config.model && { model: config.model }),
				...(config.effort && { effort: config.effort }),
				// Checked by main (`parseRunOnTarget`) before it is sent here.
				...(config.runOn && { runOn: config.runOn }),
			};

			// Goal mode is document-less, so folderPath is only used for history
			// bookkeeping; the agent runs in its own cwd.
			const runPromise = startBatchRun(sessionId, batchConfig, session.autoRunFolderPath || '');
			runPromise.catch((err) => {
				logger.error('[Remote] Visible goal run failed:', undefined, err);
			});

			const started = await waitForGoalRunStart(sessionId, runPromise);
			if (!started) {
				respond({
					success: false,
					code: 'LAUNCH_FAILED',
					error:
						'The desktop app did not start the goal run (check the Auto Run prompt template and Settings)',
				});
				return;
			}

			// Goal runs attach to the AGENT, not a tab, and surface on whichever AI
			// tab is active - that is the tab the returned deep link addresses.
			respond({ success: true, tabId: session.activeTabId });
		} catch (error) {
			captureException(error, { extra: { event: 'maestro:launchGoalRun', sessionId } });
			respond({
				success: false,
				code: 'LAUNCH_FAILED',
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			releaseGoalRunLaunch(sessionId);
		}
	});

	// Handle remote create-worktree-agent from the CLI. Creates a new agent in a
	// git worktree branched off a parent agent, without an Auto Run playbook.
	// Reuses spawnWorktreeAgentAndDispatch (the same helper the Auto Run launch
	// path uses) but skips the batch dispatch: the new agent is left idle, and
	// the CLI optionally follows up with `dispatch` to send an initial prompt.
	useEventListener('maestro:createWorktreeSession', async (e: Event) => {
		const { parentSessionId, config, responseChannel, background } = (e as CustomEvent).detail;

		try {
			const parent = sessionsRef.current.find((s) => s.id === parentSessionId);
			if (!parent) {
				window.maestro.process.sendRemoteCreateWorktreeSessionResponse(responseChannel, {
					success: false,
					error: `Parent agent ${parentSessionId} not found`,
				});
				return;
			}

			// If the addressed agent is itself a worktree child, resolve to its
			// parent so the new worktree branches off the main repo (mirrors the
			// desktop and remote Auto Run launch paths).
			let parentForSpawn = parent;
			if (parent.parentSessionId) {
				const grandparent = selectSessionById(parent.parentSessionId)(useSessionStore.getState());
				if (grandparent) parentForSpawn = grandparent;
			}

			const spawnConfig: BatchRunConfig = {
				documents: [],
				prompt: '',
				loopEnabled: false,
				worktreeTarget: {
					mode: 'create-new',
					newBranchName: config.branchName,
					baseBranch: config.baseBranch || undefined,
					createPROnCompletion: false,
				},
			};

			const newSessionId = await spawnWorktreeAgentAndDispatch(parentForSpawn, spawnConfig);
			if (!newSessionId) {
				// spawnWorktreeAgentAndDispatch already surfaced a toast describing why.
				window.maestro.process.sendRemoteCreateWorktreeSessionResponse(responseChannel, {
					success: false,
					error: 'Failed to create worktree agent',
				});
				return;
			}

			// Confirm the child is saved before its id is handed back, as `create-agent`
			// does: the caller's next command reads the saved roster. The helper is
			// shared with Auto Run, which starts its run in this window and leaves the
			// save to the debounce, so the save is made here.
			//
			// Every returned child is confirmed, not only one this request created: a
			// child whose first save was refused is in the store on the retry and
			// would otherwise pass for saved. The tracked flush goes first, then a
			// direct save with the child as its own baseline. That baseline says this
			// window changed nothing, so a child already stored keeps every stored
			// field (a rename another window saved a moment ago included), and only
			// a child with no stored record is written.
			//
			// The worktree and the agent exist either way, and a retry reuses them,
			// so a save that is refused, or that throws, answers with the id to check.
			// A throw is unexpected, so it is reported as well.
			let saved = false;
			try {
				await flushSessionPersistenceNow(useSessionStore.getState().sessions);
				const child = selectSessionById(newSessionId)(useSessionStore.getState());
				saved = !!child && (await window.maestro.sessions.setMany([child], [], [child])) !== false;
			} catch (saveError) {
				captureException(saveError, {
					extra: { event: 'maestro:createWorktreeSession', newSessionId },
				});
				logger.error('[Remote] Failed to save new worktree agent:', undefined, saveError);
			}
			if (!saved) {
				window.maestro.process.sendRemoteCreateWorktreeSessionResponse(responseChannel, {
					success: false,
					error: `Worktree agent ${newSessionId} was created but is not saved yet. Check that ID before retrying.`,
				});
				return;
			}

			// spawnWorktreeAgentAndDispatch does not select the child on its own
			// (unlike the desktop worktree flows, where a human clicked Create), so
			// background placement is already the behaviour here and `--focus` is
			// what has to be implemented rather than suppressed.
			if (!background) {
				switchActiveSession(newSessionId, 'create-worktree');
			}

			window.maestro.process.sendRemoteCreateWorktreeSessionResponse(responseChannel, {
				success: true,
				sessionId: newSessionId,
			});
		} catch (error) {
			captureException(error, { extra: { parentSessionId, responseChannel } });
			logger.error('[Remote] Failed to create worktree agent:', undefined, error);
			window.maestro.process.sendRemoteCreateWorktreeSessionResponse(responseChannel, {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});

	// Handle remote get auto-run docs from web interface
	useEventListener('maestro:getAutoRunDocs', async (e: Event) => {
		const { sessionId, responseChannel } = (e as CustomEvent).detail;
		try {
			const session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session?.autoRunFolderPath) {
				window.maestro.process.sendRemoteGetAutoRunDocsResponse(responseChannel, []);
				return;
			}
			const sshRemoteId =
				session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
			const listResult = await window.maestro.autorun.listDocs(
				session.autoRunFolderPath,
				sshRemoteId
			);
			const filePaths: string[] = listResult.success ? listResult.files || [] : [];

			// Transform file paths into AutoRunDocument objects with task counts.
			// `folder` is the directory portion of the relative path (empty for root)
			// so the mobile UI can group documents by subfolder. We normalize
			// backslash-separated paths (Windows sessions can return `subdir\\doc.md`)
			// to forward slashes before splitting so the tree view works cross-platform.
			const docs = await Promise.all(
				filePaths.map(async (filePath) => {
					const normalizedPath = filePath.replace(/\\/g, '/');
					const lastSlash = normalizedPath.lastIndexOf('/');
					const filename = lastSlash >= 0 ? normalizedPath.slice(lastSlash + 1) : normalizedPath;
					const folder = lastSlash >= 0 ? normalizedPath.slice(0, lastSlash) : '';
					let taskCount = 0;
					let completedCount = 0;
					try {
						const result = await window.maestro.autorun.readDoc(
							session.autoRunFolderPath!,
							filePath,
							sshRemoteId
						);
						if (result?.content) {
							const unchecked = result.content.match(/^[\s]*-\s*\[\s*\]\s*.+$/gm);
							const checked = result.content.match(/^[\s]*-\s*\[x\]\s*.+$/gim);
							taskCount = (unchecked?.length || 0) + (checked?.length || 0);
							completedCount = checked?.length || 0;
						}
					} catch {
						// If reading fails, leave counts at 0
					}
					return { filename, path: normalizedPath, taskCount, completedCount, folder };
				})
			);
			window.maestro.process.sendRemoteGetAutoRunDocsResponse(responseChannel, docs);
		} catch (error) {
			logger.error('[Remote] Failed to get auto-run docs:', undefined, error);
			window.maestro.process.sendRemoteGetAutoRunDocsResponse(responseChannel, []);
		}
	});

	// Handle remote get auto-run doc content from web interface
	useEventListener('maestro:getAutoRunDocContent', async (e: Event) => {
		const { sessionId, filename, responseChannel } = (e as CustomEvent).detail;
		try {
			const session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session?.autoRunFolderPath) {
				window.maestro.process.sendRemoteGetAutoRunDocContentResponse(responseChannel, '');
				return;
			}
			const sshRemoteId =
				session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
			const contentResult = await window.maestro.autorun.readDoc(
				session.autoRunFolderPath,
				filename,
				sshRemoteId
			);
			const content = contentResult.success ? contentResult.content || '' : '';
			window.maestro.process.sendRemoteGetAutoRunDocContentResponse(responseChannel, content);
		} catch (error) {
			logger.error('[Remote] Failed to get auto-run doc content:', undefined, error);
			window.maestro.process.sendRemoteGetAutoRunDocContentResponse(responseChannel, '');
		}
	});

	// Handle remote save auto-run doc from web interface
	useEventListener('maestro:saveAutoRunDoc', async (e: Event) => {
		const { sessionId, filename, content, responseChannel } = (e as CustomEvent).detail;
		try {
			const session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session?.autoRunFolderPath) {
				window.maestro.process.sendRemoteSaveAutoRunDocResponse(responseChannel, false);
				return;
			}
			const sshRemoteId =
				session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
			const writeResult = await window.maestro.autorun.writeDoc(
				session.autoRunFolderPath,
				filename,
				content,
				sshRemoteId
			);
			window.maestro.process.sendRemoteSaveAutoRunDocResponse(
				responseChannel,
				writeResult.success ?? false
			);
		} catch (error) {
			logger.error('[Remote] Failed to save auto-run doc:', undefined, error);
			window.maestro.process.sendRemoteSaveAutoRunDocResponse(responseChannel, false);
		}
	});

	// Handle remote stop auto-run from web interface (fire-and-forget, no confirmation dialog)
	useEventListener('maestro:stopAutoRun', (e: Event) => {
		const { sessionId } = (e as CustomEvent).detail;
		stopBatchRun(sessionId);
	});

	// Handle remote reset-tasks: rewrite all `[x]` checkboxes back to `[ ]` for a doc.
	// Uses the same autorun:readDoc / autorun:writeDoc IPC the desktop "Reset Tasks"
	// modal uses, so SSH remote sessions work transparently.
	useEventListener('maestro:resetAutoRunDocTasks', async (e: Event) => {
		const { sessionId, filename, responseChannel } = (e as CustomEvent).detail;
		try {
			const session = sessionsRef.current.find((s) => s.id === sessionId);
			if (!session?.autoRunFolderPath) {
				window.maestro.process.sendRemoteResetAutoRunDocTasksResponse(responseChannel, false);
				return;
			}
			const sshRemoteId =
				session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;

			const readResult = await window.maestro.autorun.readDoc(
				session.autoRunFolderPath,
				filename,
				sshRemoteId
			);
			if (!readResult?.success) {
				window.maestro.process.sendRemoteResetAutoRunDocTasksResponse(responseChannel, false);
				return;
			}
			const original: string = readResult.content ?? '';
			// Reset all completed task checkboxes (both `[x]` and `[X]`) back to `[ ]`
			// while preserving leading whitespace and the rest of the line. The
			// trailing whitespace group is `\s?` (not `\s`) so malformed lines like
			// `- [x]Task` (no space after the bracket) still get unchecked - the
			// desktop's uncheckAllTasks() behaves the same way.
			const reset = original.replace(/^(\s*[-*]\s*)\[[xX]\](\s?)/gm, '$1[ ]$2');
			if (reset === original) {
				// Nothing to reset - still report success so the UI doesn't show an error.
				window.maestro.process.sendRemoteResetAutoRunDocTasksResponse(responseChannel, true);
				return;
			}
			const writeResult = await window.maestro.autorun.writeDoc(
				session.autoRunFolderPath,
				filename,
				reset,
				sshRemoteId
			);
			// Mirror the reset back into session state so the renderer's right
			// panel reflects the new content immediately instead of waiting for
			// the next refresh - and the autoRunContent stays in sync with disk.
			if (writeResult?.success && session.autoRunSelectedFile + '.md' === filename) {
				setSessions((prev) =>
					prev.map((s) =>
						s.id === sessionId
							? {
									...s,
									autoRunContent: reset,
									autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
								}
							: s
					)
				);
			}
			window.maestro.process.sendRemoteResetAutoRunDocTasksResponse(
				responseChannel,
				Boolean(writeResult?.success)
			);
		} catch (error) {
			captureException(error, { extra: { sessionId, filename, responseChannel } });
			logger.error('[Remote] Failed to reset auto-run doc tasks:', undefined, error);
			window.maestro.process.sendRemoteResetAutoRunDocTasksResponse(responseChannel, false);
		}
	});

	// Auto Run error-recovery actions from web - mirror the desktop AutoRunErrorBanner buttons.
	useEventListener('maestro:resumeAutoRunError', (e: Event) => {
		const { sessionId, responseChannel } = (e as CustomEvent).detail;
		try {
			resumeAfterError(sessionId);
			window.maestro.process.sendRemoteResumeAutoRunErrorResponse(responseChannel, true);
		} catch (error) {
			captureException(error, {
				extra: { event: 'maestro:resumeAutoRunError', sessionId, responseChannel },
			});
			logger.error('[Remote] Failed to resume auto-run error:', undefined, error);
			window.maestro.process.sendRemoteResumeAutoRunErrorResponse(responseChannel, false);
		}
	});

	useEventListener('maestro:skipAutoRunDocument', (e: Event) => {
		const { sessionId, responseChannel } = (e as CustomEvent).detail;
		try {
			skipCurrentDocument(sessionId);
			window.maestro.process.sendRemoteSkipAutoRunDocumentResponse(responseChannel, true);
		} catch (error) {
			captureException(error, {
				extra: { event: 'maestro:skipAutoRunDocument', sessionId, responseChannel },
			});
			logger.error('[Remote] Failed to skip auto-run document:', undefined, error);
			window.maestro.process.sendRemoteSkipAutoRunDocumentResponse(responseChannel, false);
		}
	});

	useEventListener('maestro:abortAutoRunError', (e: Event) => {
		const { sessionId, responseChannel } = (e as CustomEvent).detail;
		try {
			abortBatchOnError(sessionId);
			window.maestro.process.sendRemoteAbortAutoRunErrorResponse(responseChannel, true);
		} catch (error) {
			captureException(error, {
				extra: { event: 'maestro:abortAutoRunError', sessionId, responseChannel },
			});
			logger.error('[Remote] Failed to abort auto-run error:', undefined, error);
			window.maestro.process.sendRemoteAbortAutoRunErrorResponse(responseChannel, false);
		}
	});

	// Playbook CRUD from web - forwards to window.maestro.playbooks.*
	useEventListener('maestro:listPlaybooks', async (e: Event) => {
		const { sessionId, responseChannel } = (e as CustomEvent).detail;
		try {
			const result = await window.maestro.playbooks.list(sessionId);
			window.maestro.process.sendRemoteListPlaybooksResponse(
				responseChannel,
				Array.isArray(result?.playbooks) ? result.playbooks : []
			);
		} catch (error) {
			captureException(error, {
				extra: { event: 'maestro:listPlaybooks', sessionId, responseChannel },
			});
			logger.error('[Remote] Failed to list playbooks:', undefined, error);
			window.maestro.process.sendRemoteListPlaybooksResponse(responseChannel, []);
		}
	});

	useEventListener('maestro:createPlaybook', async (e: Event) => {
		const { sessionId, playbook, responseChannel } = (e as CustomEvent).detail;
		try {
			const result = await window.maestro.playbooks.create(sessionId, playbook);
			window.maestro.process.sendRemoteCreatePlaybookResponse(
				responseChannel,
				result?.playbook ?? null
			);
		} catch (error) {
			captureException(error, {
				extra: { event: 'maestro:createPlaybook', sessionId, responseChannel },
			});
			logger.error('[Remote] Failed to create playbook:', undefined, error);
			window.maestro.process.sendRemoteCreatePlaybookResponse(responseChannel, null);
		}
	});

	useEventListener('maestro:updatePlaybook', async (e: Event) => {
		const { sessionId, playbookId, updates, responseChannel } = (e as CustomEvent).detail;
		try {
			const result = await window.maestro.playbooks.update(sessionId, playbookId, updates);
			window.maestro.process.sendRemoteUpdatePlaybookResponse(
				responseChannel,
				result?.playbook ?? null
			);
		} catch (error) {
			captureException(error, {
				extra: { event: 'maestro:updatePlaybook', sessionId, playbookId, responseChannel },
			});
			logger.error('[Remote] Failed to update playbook:', undefined, error);
			window.maestro.process.sendRemoteUpdatePlaybookResponse(responseChannel, null);
		}
	});

	useEventListener('maestro:deletePlaybook', async (e: Event) => {
		const { sessionId, playbookId, responseChannel } = (e as CustomEvent).detail;
		try {
			// `playbooks.delete` returns `{ success: boolean; error?: string }` - if the
			// IPC reports `success: false` (e.g. playbook not found) we must surface
			// that back to the web client instead of silently acking true, otherwise
			// the mobile UI optimistically drops the entry and the list goes stale.
			const result = await window.maestro.playbooks.delete(sessionId, playbookId);
			if (!result?.success) {
				captureMessage('playbooks.delete returned failure', {
					level: 'error',
					extra: {
						event: 'maestro:deletePlaybook',
						sessionId,
						playbookId,
						error: result?.error,
					},
				});
				logger.error('[Remote] Failed to delete playbook:', undefined, result?.error);
			}
			window.maestro.process.sendRemoteDeletePlaybookResponse(
				responseChannel,
				Boolean(result?.success)
			);
		} catch (error) {
			captureException(error, {
				extra: { event: 'maestro:deletePlaybook', sessionId, playbookId, responseChannel },
			});
			logger.error('[Remote] Failed to delete playbook:', undefined, error);
			window.maestro.process.sendRemoteDeletePlaybookResponse(responseChannel, false);
		}
	});

	// --- Session CRUD ---

	// Handle remote create session from web interface
	useEventListener('maestro:remoteCreateSession', async (e: Event) => {
		const { name, toolType, cwd, groupId, config, responseChannel, background } = (e as CustomEvent)
			.detail;
		try {
			// Get agent definition to validate
			const agent = await (window as any).maestro.agents.get(toolType);
			if (!agent) {
				window.maestro.process.sendRemoteCreateSessionResponse(responseChannel, null);
				return;
			}

			// The CLI already checked the gateway; checked again here, the way the
			// config patch is, so a direct WebSocket caller cannot store one the
			// launch would refuse. A refused gateway refuses the create: dropping it
			// would make an agent the caller did not ask for.
			let gatewayUrl: string | undefined;
			if (config?.gatewayUrl !== undefined) {
				const edit =
					typeof config.gatewayUrl === 'string'
						? parseGatewayUrlEdit(toolType, config.gatewayUrl)
						: ({ ok: false, error: 'gatewayUrl must be a URL.' } as const);
				if (!edit.ok) {
					logger.error(`[Remote] Refused create-agent gateway: ${edit.error}`);
					window.maestro.process.sendRemoteCreateSessionResponse(responseChannel, null);
					return;
				}
				gatewayUrl = edit.gatewayUrl ?? undefined;
			}

			// The model source (`create-agent --model-source`), checked the same way and
			// for the same reason: against this provider and the saved sources, so
			// the agent's first launch is not refused for a target nobody could
			// have picked. A gateway beside a source target is refused as the
			// dialog's disabled field refuses it.
			let runOn: RunOnSourceTarget | undefined;
			if (config?.runOn !== undefined) {
				const edit = parseRunOnEdit(
					toolType,
					config.runOn,
					useSettingsStore.getState().localModelEndpoints ?? []
				);
				const problem = edit.ok ? runOnGatewayEditProblem(edit.target, { gatewayUrl }) : edit.error;
				if (!edit.ok || problem) {
					logger.error(`[Remote] Refused create-agent model source: ${problem}`);
					window.maestro.process.sendRemoteCreateSessionResponse(responseChannel, null);
					return;
				}
				runOn = edit.target;
			}

			// The group's defaults, when the agent is created in a group that holds
			// some (`--no-group-defaults` turns that off). What the caller set on
			// purpose is laid over them, field by field, so a flag always wins.
			const explicitFields: GroupDefaultsCreateFields = {
				...(config?.nudgeMessage && { nudgeMessage: config.nudgeMessage as string }),
				...(config?.newSessionMessage && { newSessionMessage: config.newSessionMessage as string }),
				...(config?.customPath && { customPath: config.customPath as string }),
				...(config?.customArgs && { customArgs: config.customArgs as string }),
				...(config?.customEnvVars && {
					customEnvVars: config.customEnvVars as Record<string, string>,
				}),
				...(config?.customModel && { customModel: config.customModel as string }),
				...(config?.customEffort && { customEffort: config.customEffort as string }),
				...(config?.customContextWindow && {
					customContextWindow: config.customContextWindow as number,
				}),
				...(config?.sessionSshRemoteConfig && {
					sessionSshRemoteConfig:
						config.sessionSshRemoteConfig as GroupDefaultsCreateFields['sessionSshRemoteConfig'],
				}),
				...(gatewayUrl && { gatewayUrl }),
				...(runOn && { runOn }),
			};
			const seeded = await seedRemoteCreate({
				groupId: groupId || undefined,
				toolType: toolType as ToolType,
				explicit: explicitFields,
				seed: config?.seedFromGroup !== false,
			});
			if (seeded.skipped.length > 0) {
				logger.warn(`[Remote] Group defaults not applied: ${seeded.skipped.join('; ')}`);
			}

			const currentDefaults = useSettingsStore.getState();
			// The host names the agent before it asks (`sessionCrudCallbacks.ts`), so a
			// reply it never receives can still say which agent to look for.
			const newId =
				typeof config?.newAgentId === 'string' && config.newAgentId
					? config.newAgentId
					: generateId();

			// Probe git repo state for the cwd so the header badge shows the branch
			// instead of "LOCAL". Mirrors the GUI's useSessionCrud flow. For SSH
			// sessions, defer the check until onSshRemote fires (see useAgentListeners).
			// gitService methods route through createIpcMethod with a defaultValue,
			// so they swallow IPC errors (and report to Sentry) rather than throwing.
			const sshConfig = seeded.fields.sessionSshRemoteConfig;
			const isRemoteSession = !!(sshConfig?.enabled && sshConfig.remoteId);
			let isGitRepo = false;
			let gitBranches: string[] | undefined;
			let gitTags: string[] | undefined;
			let gitRefsCacheTime: number | undefined;
			if (!isRemoteSession) {
				isGitRepo = await gitService.isRepo(cwd);
				if (isGitRepo) {
					[gitBranches, gitTags] = await Promise.all([
						gitService.getBranches(cwd),
						gitService.getTags(cwd),
					]);
					gitRefsCacheTime = Date.now();
				}
			}

			const newSession: Session = {
				...buildNewAgentRecord(
					{
						id: newId,
						name,
						toolType,
						cwd,
						groupId: groupId || undefined,
						saveToHistory: currentDefaults.defaultSaveToHistory,
						showThinking: currentDefaults.defaultShowThinking,
					},
					{ generateId }
				),
				toolType: toolType as ToolType,
				isGitRepo,
				...(gitBranches !== undefined && { gitBranches }),
				...(gitTags !== undefined && { gitTags }),
				...(gitRefsCacheTime !== undefined && { gitRefsCacheTime }),
				// The seed under the caller's explicit fields (see `seedRemoteCreate`).
				...(seeded.fields as Partial<Session>),
				// Defaults the create has no field for. The token proxy is applied
				// below, through the writers that work out its address.
				...(seeded.extras.customEnvVarsDisabled && {
					customEnvVarsDisabled: seeded.extras.customEnvVarsDisabled,
				}),
				...(seeded.extras.tierTargets && { tierTargets: seeded.extras.tierTargets }),
				...(seeded.extras.systemOneOptOut && { systemOneOptOut: true }),
				...(config?.contextWindowSource === 'user-edited' && {
					contextWindowSource: 'user-edited' as const,
				}),
				...(config?.customProviderPath && {
					customProviderPath: config.customProviderPath as string,
				}),
				...(config?.autoRunFolderPath && {
					autoRunFolderPath: config.autoRunFolderPath as string,
				}),
				// The remaining New Agent modal fields (`duplicate-agent` sends them),
				// stored the way createNewSession() stores them.
				...(Array.isArray(config?.additionalDirectories) && {
					additionalDirectories: config.additionalDirectories as AdditionalDirectory[],
				}),
				...(typeof config?.enableMaestroP === 'boolean' && {
					enableMaestroP: config.enableMaestroP,
				}),
				...(config?.enableMaestroP === true &&
					(config.maestroPMode === 'interactive' || config.maestroPMode === 'dynamic') && {
						maestroPMode: config.maestroPMode,
					}),
				...(config?.enableMaestroP === true &&
					typeof config.maestroPPath === 'string' &&
					config.maestroPPath && { maestroPPath: config.maestroPPath }),
				...(typeof config?.retryOnAvailabilityErrors === 'boolean' && {
					retryOnAvailabilityErrors: config.retryOnAvailabilityErrors,
				}),
				...(typeof config?.retryOnTokenExhaustion === 'boolean' && {
					retryOnTokenExhaustion: config.retryOnTokenExhaustion,
				}),
				...(config?.codexAutoResetOnExhaustion === true && { codexAutoResetOnExhaustion: true }),
				...(isCodexTransport(config?.codexTransport) && {
					codexTransport: config.codexTransport,
				}),
				...(config?.harnessControlMode === 'native' && { harnessControlMode: 'native' as const }),
				claudeInteractive: newAgentClaudeInteractive(toolType),
			};

			// Save before the agent is shown or its id handed back. A CLI caller runs
			// `create-agent` and then `send` or `list agents` at once, and those read
			// the saved roster (issue #1013). A save that is refused or throws answers
			// as a failed create: an id handed back for an agent that was never saved
			// reads as AGENT_NOT_FOUND on the very next command.
			if ((await window.maestro.sessions.setMany([newSession], [])) === false) {
				window.maestro.process.sendRemoteCreateSessionResponse(responseChannel, null);
				return;
			}
			// The save's own lifecycle broadcast can deliver the agent first.
			setSessions((prev: Session[]) =>
				prev.some((session) => session.id === newId) ? prev : [...prev, newSession]
			);
			// Finish routing before the CLI can send the new agent its first turn.
			if (seeded.extras.tokenProxyMode) {
				await applySeededTokenProxy(newId, seeded.extras);
			} else {
				await applyDefaultAgentTokenProxy(newId);
			}
			// A background create leaves the Left Bar selection where it is. The
			// agent still exists, is listed, and is addressable by the id handed
			// back - it just does not take the window from whoever is working.
			if (!background) {
				switchActiveSession(newId, 'create-agent');
			}
			(window as any).maestro.stats.recordSessionCreated({
				sessionId: newId,
				agentType: toolType,
				projectPath: cwd,
				createdAt: Date.now(),
				isRemote: false,
			});

			// The agent is saved; the routing above may have changed its record since.
			// Save that row too, so a CLI caller that sends its first turn at once
			// reads the routed agent. `setMany` is incremental and idempotent.
			try {
				const currentSession = useSessionStore.getState().sessions.find((s) => s.id === newId);
				if (currentSession && currentSession !== newSession) {
					await window.maestro.sessions.setMany([currentSession], []);
				}
			} catch (persistErr) {
				logger.error('[Remote] Failed to persist new CLI-created session:', undefined, persistErr);
			}

			// The group's Onboarding prompt, when it has one, as for an agent the
			// New Agent form creates.
			startGroupOnboarding(newId);

			window.maestro.process.sendRemoteCreateSessionResponse(responseChannel, {
				sessionId: newId,
				seededFromGroup: seeded.seededFromGroup,
				skipped: seeded.skipped,
			});
		} catch (error) {
			captureException(error, { extra: { event: 'maestro:remoteCreateSession' } });
			logger.error('[Remote] Failed to create session:', undefined, error);
			window.maestro.process.sendRemoteCreateSessionResponse(responseChannel, null);
		}
	});

	// Handle remote delete session from web interface (skip confirmation dialog)
	useEventListener('maestro:remoteDeleteSession', async (e: Event) => {
		const { sessionId } = (e as CustomEvent).detail;
		if (!sessionsRef.current.some((s) => s.id === sessionId)) return;

		// The group's Offboarding prompt runs first, and removal waits for it.
		await offboardBeforeRemoval(sessionId);
		const session = sessionsRef.current.find((s) => s.id === sessionId);
		if (!session) return;

		// Kill processes
		try {
			await killAgentAiProcesses(sessionId);
		} catch {
			/* ignore */
		}
		try {
			await window.maestro.process.kill(`${sessionId}-terminal`);
		} catch {
			/* ignore */
		}
		for (const tab of session.terminalTabs || []) {
			try {
				await window.maestro.process.kill(`${sessionId}-terminal-${tab.id}`);
			} catch {
				/* ignore */
			}
		}

		// Its playbooks go with it, as the Left Bar's Remove Agent does (`performDeleteSession`).
		try {
			await window.maestro.playbooks.deleteAll(sessionId);
		} catch (error) {
			captureException(error, { extra: { sessionId, operation: 'remote-delete-playbooks' } });
		}

		// Remove session
		setSessions((prev: Session[]) => {
			const filtered = prev.filter((s) => s.id !== sessionId);
			if (filtered.length > 0 && useSessionStore.getState().activeSessionId === sessionId) {
				switchActiveSession(filtered[0].id, 'delete-agent-survivor');
			}
			return filtered;
		});

		// Flush the removal to disk synchronously: useDebouncedPersistence
		// runs on a 2s timer, so a CLI consumer that hits the disk-backed
		// session store between this event and the next debounce window
		// would otherwise read the pre-removal state. setMany is incremental
		// and idempotent with the subsequent debounced flush.
		try {
			await window.maestro.sessions.setMany([], [sessionId]);
		} catch (persistErr) {
			logger.error('[Remote] Failed to persist session removal:', undefined, persistErr);
		}
	});

	// Handle remote update session cwd from CLI/web. Every path field moves
	// together through withWorkingDirectory(): moving cwd alone left projectRoot
	// and autoRunFolderPath on the old directory, so the Files panel and the Edit
	// dialog kept describing a folder the agent no longer ran in (#1565). A
	// spawned process keeps the cwd it launched with, so the update is refused
	// while the agent is busy or its process is alive
	// (workingDirectoryChangeBlocker).
	useEventListener('maestro:remoteUpdateSessionCwd', (e: Event) => {
		const { sessionId, newCwd, responseChannel } = (e as CustomEvent).detail;
		const session = sessionsRef.current.find((s) => s.id === sessionId);
		if (!session) {
			window.maestro.process.sendRemoteUpdateSessionCwdResponse(responseChannel, {
				success: false,
				error: 'Agent not found',
			});
			return;
		}
		const blocker = workingDirectoryChangeBlocker(session);
		if (blocker) {
			window.maestro.process.sendRemoteUpdateSessionCwdResponse(responseChannel, {
				success: false,
				error: blocker,
			});
			return;
		}
		setSessions((prev: Session[]) =>
			prev.map((s) => (s.id === sessionId ? withWorkingDirectory(s, newCwd) : s))
		);
		window.maestro.process.sendRemoteUpdateSessionCwdResponse(responseChannel, { success: true });
	});

	// Handle remote update of an agent's SSH execution config. Merges the
	// partial patch onto the existing sessionSshRemoteConfig and flushes to disk
	// so a follow-up CLI read sees the new config (the renderer owns the
	// authoritative in-memory state; offline JSON edits get clobbered). Refused
	// while the agent process is alive because the spawn target is fixed at launch.
	useEventListener('maestro:remoteUpdateSessionSsh', async (e: Event) => {
		const { sessionId, sshPatch, responseChannel } = (e as CustomEvent).detail;
		const session = sessionsRef.current.find((s) => s.id === sessionId);
		if (!session) {
			window.maestro.process.sendRemoteUpdateSessionSshResponse(responseChannel, {
				success: false,
				error: 'Agent not found',
			});
			return;
		}
		if (session.aiPid && session.aiPid > 0) {
			window.maestro.process.sendRemoteUpdateSessionSshResponse(responseChannel, {
				success: false,
				error: 'Agent process is running; stop it before changing SSH config',
			});
			return;
		}

		// Merge the patch onto the existing config, then normalize the two
		// always-required fields so the persisted config is well-formed even when
		// the caller only touched an optional flag (e.g. syncHistory) on an agent
		// that never had SSH config.
		const existing = session.sessionSshRemoteConfig ?? {};
		const merged = { ...existing, ...sshPatch };
		const normalized = {
			...merged,
			enabled: merged.enabled ?? false,
			remoteId: merged.remoteId ?? null,
		};

		setSessions((prev: Session[]) =>
			prev.map((s) => (s.id === sessionId ? { ...s, sessionSshRemoteConfig: normalized } : s))
		);

		// Flush to disk before signaling success so a follow-up CLI read sees the
		// new config instead of the 2s-debounced stale value (mirrors rename).
		try {
			await window.maestro.sessions.setMany(
				[{ ...session, sessionSshRemoteConfig: normalized } as any],
				[]
			);
		} catch (persistErr) {
			logger.error('[Remote] Failed to persist session SSH config:', undefined, persistErr);
		}

		window.maestro.process.sendRemoteUpdateSessionSshResponse(responseChannel, { success: true });
	});

	// Handle remote update of an agent's editable per-session config from the CLI
	// (nudge / new-session message, custom path / args / env vars, model, effort,
	// context window, Claude token-source tri-state). Only the keys present in the
	// patch are applied; a key whose value is `null` clears that field to
	// undefined. These are spawn-time settings (they take effect on the next
	// launch), so unlike cwd/SSH they are applied even while the agent runs. The
	// new config is flushed to disk before signaling success so a follow-up CLI
	// read sees it rather than the 2s-debounced stale value.
	useEventListener('maestro:remoteUpdateSessionConfig', async (e: Event) => {
		const { sessionId, configPatch, responseChannel } = (e as CustomEvent).detail;
		const session = sessionsRef.current.find((s) => s.id === sessionId);
		if (!session) {
			window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
				success: false,
				error: 'Agent not found',
			});
			return;
		}

		const patchObj = configPatch as Record<string, unknown>;
		if ('tabProviderSelection' in patchObj) {
			window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
				success: false,
				error: 'Per-tab provider switching has been removed. Change the provider in Edit Agent.',
			});
			return;
		}

		const requestedToolType =
			typeof patchObj.toolType === 'string' ? (patchObj.toolType as ToolType) : undefined;
		const migrationAction =
			typeof patchObj.migrationAction === 'string' ? patchObj.migrationAction : undefined;
		if (migrationAction === 'switch') {
			// Edit Agent's default: change the provider without converting memory
			// or session history. Flushed before the ack so a follow-up read sees it.
			try {
				if (!requestedToolType) throw new Error('Switching provider requires a destination');
				const notices = switchProviderWithoutConversion(sessionId, requestedToolType);
				const switched = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
				if (switched) await window.maestro.sessions.setMany([switched as any], []);
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: true,
					notices,
				});
			} catch (error) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		if (requestedToolType || migrationAction) {
			const action = migrationAction ?? 'apply';
			if (!['plan', 'apply', 'status', 'recover', 'rollback'].includes(action)) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: 'Invalid migration action',
				});
				return;
			}
			const tabId = typeof patchObj.tabId === 'string' ? patchObj.tabId : undefined;
			// One tab's review (`maestro-cli tab translate`) targets what its held message runs on,
			// as the card's Review Translation button does; an agent-wide one, the agent's move.
			let destination: ToolType;
			try {
				destination =
					requestedToolType ??
					(tabId
						? translationReviewDestination(session, tabId)
						: (session.providerMigration?.destination ?? session.toolType));
			} catch (error) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: error instanceof Error ? error.message : String(error),
				});
				return;
			}
			const report = await requestProviderTranslation({
				agentId: sessionId,
				tabId,
				destination,
				action: action as 'plan' | 'apply' | 'status' | 'recover' | 'rollback',
				acceptLimitations: patchObj.acceptTranslationLimitations === true,
				projectResourcesIntoRepo: patchObj.projectResourcesIntoRepo === true,
				planId: typeof patchObj.migrationPlanId === 'string' ? patchObj.migrationPlanId : undefined,
				selectedUserResources: Array.isArray(patchObj.selectedUserResources)
					? (patchObj.selectedUserResources as string[])
					: undefined,
			});
			window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, report);
			return;
		}

		// Federation lift (`maestro-cli lift`): the host now owns the agent, so this
		// copy becomes a pointer. Every tab and transcript stays. The queued
		// messages that moved with the agent leave this queue, by id, so nothing
		// waits here for a turn that will never start. Refused while a turn runs:
		// the CLI then removes the host's copy, so the agent has one owner.
		if ('liftedTo' in patchObj) {
			const pointer = readLiftedTo(patchObj.liftedTo);
			const refusal = !pointer
				? "Invalid value for field 'liftedTo'"
				: readLiftedTo(session.liftedTo)
					? 'Agent was already lifted'
					: liftBusyReason(session);
			if (refusal || !pointer) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: refusal ?? "Invalid value for field 'liftedTo'",
				});
				return;
			}
			const moved = new Set(
				Array.isArray(patchObj.liftedQueueItemIds)
					? patchObj.liftedQueueItemIds.filter((id): id is string => typeof id === 'string')
					: []
			);
			const applyLift = (s: Session): Session => ({
				...s,
				liftedTo: pointer,
				// A manual Move to Host undoes an earlier Move Back's opt-out.
				hostedOptOut: undefined,
				executionQueue: (s.executionQueue ?? []).filter((item) => !moved.has(item.id)),
			});
			setSessions((prev: Session[]) => prev.map((s) => (s.id === sessionId ? applyLift(s) : s)));
			try {
				await window.maestro.sessions.setMany([applyLift(session) as any], []);
			} catch (persistErr) {
				logger.error('[Remote] Failed to persist lift pointer:', undefined, persistErr);
			}
			window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
				success: true,
			});
			return;
		}

		// Federation Move Back (`maestro-cli unlift`, Move Back from Host): the pointer goes,
		// the host's tabs merge in by id, and automatic moves leave the agent here. Flushed
		// before the ack, so the host's copy is removed only once this is on disk.
		if ('returnedFromHost' in patchObj) {
			const returned = readReturnedFromHost(patchObj.returnedFromHost);
			// Main stops waiting at `restoreBy` and may then release what the return held on the
			// host: a restore that reaches this window later is refused, never applied.
			const restoreBy = typeof patchObj.restoreBy === 'number' ? patchObj.restoreBy : undefined;
			const refusal = !returned
				? "Invalid value for field 'returnedFromHost'"
				: restoreBy !== undefined && Date.now() > restoreBy
					? 'The move back reached this window after Maestro stopped waiting for it'
					: returnRestoreRefusal(session);
			if (refusal || !returned) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: refusal ?? "Invalid value for field 'returnedFromHost'",
				});
				return;
			}
			const applyReturn = (s: Session): Session =>
				withReturnedFromHost(
					s as unknown as Record<string, unknown>,
					returned
				) as unknown as Session;
			const restored = applyReturn(session);
			// Saved first, shown second: a save that fails leaves nothing applied here, so the
			// return may let the host run what it held without it running here too.
			// `setMany` answers false for a write it could not make (a full disk): a refusal too.
			let saveError: string | undefined;
			try {
				if ((await window.maestro.sessions.setMany([restored as any], [])) === false) {
					saveError = 'the write did not reach the disk';
				}
			} catch (persistErr) {
				saveError = persistErr instanceof Error ? persistErr.message : String(persistErr);
			}
			if (saveError !== undefined) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: `Could not save the agent: ${saveError}`,
				});
				return;
			}
			setSessions((prev: Session[]) => prev.map((s) => (s.id === sessionId ? applyReturn(s) : s)));
			window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
				success: true,
			});
			return;
		}

		// Which directory the Files panel shows (`maestro-cli files-root`). Applied
		// with the same withFileTreeRoot() the panel's switcher calls, which clears
		// the old directory's tree and rejects a path that is not one of the
		// agent's Additional Directories. `null` returns to the working directory.
		if ('fileTreeRoot' in patchObj) {
			const requested = patchObj.fileTreeRoot;
			if (requested !== null && typeof requested !== 'string') {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: "Invalid value for 'fileTreeRoot'",
				});
				return;
			}
			let switched: Session;
			try {
				switched = withFileTreeRoot(session, requested);
			} catch (err) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: err instanceof Error ? err.message : String(err),
				});
				return;
			}
			// Re-applied to the live session rather than writing the snapshot back,
			// so a concurrent edit to the agent is not overwritten. A grant removed
			// in between leaves the session as it is instead of throwing mid-update.
			const applyRoot = (s: Session): Session => {
				try {
					return withFileTreeRoot(s, requested);
				} catch {
					return s;
				}
			};
			setSessions((prev: Session[]) => prev.map((s) => (s.id === sessionId ? applyRoot(s) : s)));
			try {
				await window.maestro.sessions.setMany([switched as any], []);
			} catch (persistErr) {
				logger.error('[Remote] Failed to persist Files panel root:', undefined, persistErr);
			}
			window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
				success: true,
			});
			return;
		}

		// A patch carrying a `tabId` targets one AI tab inside the agent rather
		// than the agent itself. It rides this message (instead of a new one)
		// because everything a scriptable write needs is already here: an
		// allowlist, a response channel the caller can await, and a setMany flush
		// so the value is on disk before the ack. Prefer extending this for new
		// persistent state over adding another fire-and-forget renderer channel.
		const targetTabId = typeof patchObj.tabId === 'string' ? patchObj.tabId : undefined;
		if (targetTabId !== undefined) {
			if (
				'tabProvider' in patchObj ||
				'providerSessions' in patchObj ||
				'pendingTranslation' in patchObj
			) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: 'Use tab provider to select a provider through the parking operation.',
				});
				return;
			}
			// Everything the composer chips toggle, plus the provider session a wizard
			// that ran elsewhere hands the tab, keyed by the value it accepts (the
			// same allowlist a headless host applies). The type is enforced here
			// rather than trusted from the wire: these land straight in the persisted
			// tab, so a bad value (a string in `readOnlyMode`, a typo'd thinking mode)
			// would be a permanently wrong chip rather than a rejected command.
			const tabPatch: Record<string, unknown> = {};
			for (const key of Object.keys(patchObj)) {
				const kind = TAB_EDITABLE_KEYS[key];
				if (!kind) continue;
				const value = patchObj[key];
				// `null` clears the field, which is how a tab drops an override and
				// goes back to inheriting the agent's model/effort or the global
				// enter-to-send setting. Distinct from `false`.
				if (value === null) {
					tabPatch[key] = undefined;
					continue;
				}
				const valid =
					kind === 'boolean'
						? typeof value === 'boolean'
						: kind === 'string'
							? typeof value === 'string'
							: asThinkingMode(value) !== undefined;
				if (!valid) {
					window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
						success: false,
						error: `Invalid value for tab field '${key}'`,
					});
					return;
				}
				tabPatch[key] = value;
			}

			// A tab's own model source (`maestro-cli tab model-source`, the composer's quick
			// picker): not a plain field, so it is not in the allowlist above. It goes
			// through the validated `setTabSettings()` below with the model and effort.
			// `null` drops it so the tab follows the agent's target again.
			const tabRunOn = 'runOn' in patchObj ? patchObj.runOn : undefined;
			const setsTabRunOn = 'runOn' in patchObj;

			if (Object.keys(tabPatch).length === 0 && !setsTabRunOn) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: 'No editable tab fields in patch',
				});
				return;
			}

			if (!session.aiTabs?.some((t) => t.id === targetTabId)) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: 'Tab not found',
				});
				return;
			}

			if ('customModel' in tabPatch || 'customEffort' in tabPatch || setsTabRunOn) {
				try {
					await useTabStore.getState().setTabSettings(sessionId, targetTabId, {
						...(setsTabRunOn ? { runOn: tabRunOn ?? null } : {}),
						...('customModel' in tabPatch
							? { model: (tabPatch.customModel as string | undefined) ?? null }
							: {}),
						...('customEffort' in tabPatch
							? { effort: (tabPatch.customEffort as string | undefined) ?? null }
							: {}),
					});
					// The validated action already wrote these into the captured slot.
					// Reapplying them after the await could overwrite a newly selected provider.
					delete tabPatch.customModel;
					delete tabPatch.customEffort;
				} catch (error) {
					window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
						success: false,
						error: error instanceof Error ? error.message : String(error),
					});
					return;
				}
			}
			// A Thinking change takes the one write every Thinking control takes
			// (`setTabThinkingMode()`): it drops the stored reasoning when the mode goes off and
			// tells a hosted agent's host, which runs the turn. `null` clears it to off.
			const thinking =
				'showThinking' in tabPatch ? (asThinkingMode(tabPatch.showThinking) ?? 'off') : undefined;
			delete tabPatch.showThinking;

			const applyTabPatch = (s: Session): Session => ({
				...s,
				aiTabs: s.aiTabs.map((t) => {
					if (t.id !== targetTabId) return t;
					const next = { ...t, ...tabPatch };
					// The binding proves where the old session came from; it says nothing
					// about a new one (the shared `applyTabPatch()` drops it the same way).
					if ('agentSessionId' in tabPatch && tabPatch.agentSessionId !== t.agentSessionId) {
						next.nativeSessionBinding = undefined;
					}
					return next;
				}),
			});

			if (Object.keys(tabPatch).length > 0) {
				setSessions((prev: Session[]) =>
					prev.map((s) => (s.id === sessionId ? applyTabPatch(s) : s))
				);
			}
			if (thinking !== undefined) setTabThinkingMode(sessionId, targetTabId, thinking);
			// The rest of what a hosted tab's host holds goes there as the UI control sends it: a
			// star through the tab strip's own call, a provider session as a finished wizard hands
			// it over. The composer settings (read-only, model, effort, history, enter-to-send) and
			// a merged context ride the next send, as they do from the composer.
			if (typeof tabPatch.starred === 'boolean') {
				starHostedTab(session, targetTabId, tabPatch.starred);
			}
			if (typeof tabPatch.agentSessionId === 'string') {
				updateHostedTab(session, targetTabId, { agentSessionId: tabPatch.agentSessionId });
			}

			try {
				// The store's record holds the settings and thinking writes above; the patch goes on
				// top of it (a no-op once `setSessions` applied it), and on the captured record when
				// the store has none.
				const stored = selectSessionById(sessionId)(useSessionStore.getState());
				await window.maestro.sessions.setMany([applyTabPatch(stored ?? session) as any], []);
			} catch (persistErr) {
				logger.error('[Remote] Failed to persist tab config:', undefined, persistErr);
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: 'Failed to persist tab config',
				});
				return;
			}

			window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
				success: true,
			});
			return;
		}

		// Allowlist of editable session config keys. Anything else in the patch is
		// ignored so the CLI can't write arbitrary Session internals.
		//
		// Two groups live here. The spawn-time settings (the Edit Agent modal
		// fields) take effect on the next launch. The UI-state fields below them
		// are what the user would otherwise toggle by clicking in the Left Bar;
		// they apply immediately and are flushed to disk by the setMany below, so
		// a CLI read straight after the write sees the new value rather than
		// waiting on the renderer's 2s debounce.
		const EDITABLE_KEYS = new Set([
			'nudgeMessage',
			'newSessionMessage',
			'customPath',
			'customArgs',
			'customEnvVars',
			// Local Models gateway. Validated below, never written as given.
			'gatewayUrl',
			// Model source (`update-agent --model-source`). Validated below as well.
			'runOn',
			// Tier targets (`update-agent --tier`): a PATCH, one target per tier
			// named, merged onto the agent's own below.
			'tierTargets',
			// Where the token proxy sends background requests
			// (`update-agent --background-requests`). Written by its service below.
			'backgroundRequests',
			// Retrieval (`update-agent --proxy-retrieval`). Written by its service below.
			'tokenProxyRetrieval',
			// System One opt-out (`update-agent --system-one`). Validated below.
			'systemOneOptOut',
			// The two derived peer grants (`update-agent --group-peers` and
			// `--worktree-peers`). Validated below. The explicit rows are not a key
			// here: `peerAgentEdits` is a patch, applied below.
			'groupPeerAccess',
			'worktreePeerAccess',
			// A Federation host taking a hosted agent's Peers tab: the rows replaced whole
			// (validated below) and the advertised specialty. `peerAgentEdits` stays the
			// CLI's row-by-row patch.
			'peerAgents',
			'peerDescription',
			'customModel',
			'customEffort',
			'customContextWindow',
			// Provenance for the key above (finding AD1). Must be allowlisted or
			// `maestro-cli update-agent --context-window` writes the number without
			// its provenance, and the value it just set stays outranked by the
			// provider's report - the deliberate edit would silently not apply.
			'contextWindowSource',
			'enableMaestroP',
			'maestroPMode',
			'maestroPPath',
			// Codex transport opt-in (`update-agent --codex-transport`). Validated
			// below, since an unknown value must never reach the spawner.
			'codexTransport',
			'harnessControlMode',
			// UI state
			'bookmarked',
		]);

		// Build the field patch. A `null` value clears the field (sets undefined);
		// any other provided value is written through as-is.
		const patch = patchObj;
		const updated: Partial<Session> = {};
		for (const key of Object.keys(patch)) {
			if (!EDITABLE_KEYS.has(key)) continue;
			const value = patch[key];
			if (key === 'codexTransport' && value !== null && !isCodexTransport(value)) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: `Invalid value for field '${key}'`,
				});
				return;
			}
			if (key === 'harnessControlMode' && value !== null && !isHarnessControlMode(value)) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: `Invalid value for field '${key}'`,
				});
				return;
			}
			if (key === 'harnessControlMode' && value === 'current') {
				updated.harnessControlMode = undefined;
				continue;
			}
			(updated as Record<string, unknown>)[key] = value === null ? undefined : value;
		}

		// A gateway is validated against THIS agent's provider before it is stored,
		// with the same function the Edit Agent field uses: the launch refuses a
		// gateway it cannot use, so storing one would leave the agent unable to
		// start. `null` (the CLI's `none`) clears it.
		if ('gatewayUrl' in patch && patch.gatewayUrl !== null) {
			const edit =
				typeof patch.gatewayUrl === 'string'
					? parseGatewayUrlEdit(session.toolType, patch.gatewayUrl)
					: ({ ok: false, error: 'gatewayUrl must be a URL or null.' } as const);
			if (!edit.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: edit.error,
				});
				return;
			}
			updated.gatewayUrl = edit.gatewayUrl ?? undefined;
		}
		// A proxy mode belongs to the gateway it was chosen for: a different
		// gateway starts from the default, the same rule `setAgentGatewayUrl` has.
		if ('gatewayUrl' in patch && (updated.gatewayUrl ?? undefined) !== session.gatewayUrl) {
			Object.assign(updated, OFF_TOKEN_PROXY_FIELDS);
		}

		// A model source goes through the check the Edit Agent dialog saves with,
		// plus the saved sources, since this caller typed the source's id: a target
		// for a provider with no recipe, or for a source that does not exist, would
		// refuse every launch. `null` (the CLI's `provider`) clears it. The write
		// below flushes to main, which is where the launch reads the target.
		if ('runOn' in patch) {
			const edit = parseRunOnEdit(
				session.toolType,
				patch.runOn,
				useSettingsStore.getState().localModelEndpoints ?? []
			);
			if (!edit.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: edit.error,
				});
				return;
			}
			updated.runOn = edit.target;
		}

		// Tier targets arrive as a patch: each tier named is checked with the
		// function the Edit Agent dialog saves with (plus the saved sources, since
		// this caller typed the source's id) and merged onto the agent's own. A
		// `null` tier clears it back to the harness default; `null` for the whole
		// field clears every tier.
		if ('tierTargets' in patch) {
			const edit = parseTierTargetsEdit(session.toolType, patch.tierTargets, {
				base: session.tierTargets,
				endpoints: useSettingsStore.getState().localModelEndpoints ?? [],
			});
			if (!edit.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: edit.error,
				});
				return;
			}
			updated.tierTargets = edit.tierTargets;
		}

		// `auto` as the model is stored as the word, and only for an agent Auto
		// can act on, judged against the tiers and the model source this same
		// patch leaves it with. An Auto that would change nothing is refused by
		// name, the way no picker offers it.
		if (isAutoModel(updated.customModel)) {
			const problem = autoModelProblem(
				{
					toolType: session.toolType,
					tierTargets: 'tierTargets' in updated ? updated.tierTargets : session.tierTargets,
					runOn: 'runOn' in patch ? patch.runOn : session.runOn,
				},
				useSettingsStore.getState().harnessTierDefaults
			);
			if (problem) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: problem,
				});
				return;
			}
			updated.customModel = AUTO_MODEL;
		}

		// A background requests target needs the proxy. Taking the agent off the
		// proxy (mode off, or a gateway of the caller's own) and naming a target in
		// one patch is refused before either is acted on, so the caller is not
		// left with half of what it asked for.
		if (
			'backgroundRequests' in patch &&
			(patch.tokenProxyMode === 'off' || 'gatewayUrl' in patch)
		) {
			const wanted = parseBackgroundRequests(patch.backgroundRequests);
			if (!wanted.ok || wanted.backgroundRequests) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error:
						'Background requests are routed by the token proxy, so a target cannot be set in the change that turns the proxy off or sets another gateway.',
				});
				return;
			}
		}

		// A gateway is not applied to an agent on a source, and the dialog disables
		// both gateway controls for one. Refused before the proxy mode below is
		// acted on, so the token proxy is never started for an agent that will not
		// use it. Clearing a gateway stays allowed.
		const gatewayProblem = runOnGatewayEditProblem(
			'runOn' in patch ? updated.runOn : session.runOn,
			{
				gatewayUrl: 'gatewayUrl' in patch ? updated.gatewayUrl : undefined,
				tokenProxyMode: patch.tokenProxyMode,
			}
		);
		if (gatewayProblem) {
			window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
				success: false,
				error: gatewayProblem,
			});
			return;
		}

		// The Maestro token proxy mode (`update-agent --proxy-mode`). It is not a
		// plain field: turning the proxy on points the gateway at it, and turning
		// it off clears that gateway, so it goes through the same service the
		// Gateway section's mode control calls. The result is folded into this
		// patch so the write below carries it rather than undoing it.
		if ('tokenProxyMode' in patch) {
			const mode = asTokenProxyMode(patch.tokenProxyMode);
			const modeResult =
				mode === undefined
					? ({
							ok: false,
							error: `tokenProxyMode must be one of: ${TOKEN_PROXY_MODES.join(', ')}.`,
						} as const)
					: 'gatewayUrl' in patch
						? ({
								ok: false,
								error:
									'Set the gateway URL or the proxy mode, not both: the proxy mode chooses the gateway URL.',
							} as const)
						: await setAgentTokenProxyMode(sessionId, mode);
			if (!modeResult.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: modeResult.error,
				});
				return;
			}
			updated.gatewayUrl = modeResult.gatewayUrl;
			updated.tokenProxyMode = modeResult.mode === 'off' ? undefined : modeResult.mode;
			// Off took the background requests target and retrieval with it; the
			// write below starts from the record as it was before, so it is told as well.
			if (modeResult.mode === 'off') Object.assign(updated, OFF_TOKEN_PROXY_FIELDS);
		}

		// Where the token proxy sends this agent's background requests. Like the
		// mode it is a proxy setting, so it goes through the service the Models
		// tab's picker calls: checked against the provider and the saved sources,
		// refused for an agent that is not on the proxy, and flushed to main. It
		// runs after the mode above, so one patch can turn the proxy on and name
		// the target. `null` (the CLI's `none`) turns it off.
		if ('backgroundRequests' in patch) {
			const result = await setAgentBackgroundRequests(sessionId, patch.backgroundRequests);
			if (!result.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: result.error,
				});
				return;
			}
			updated.backgroundRequests = result.backgroundRequests;
		}

		// Retrieval (the `retrieve_compressed_original` tool) is a proxy setting
		// too, so it goes through the service the Models tab switch calls: turning
		// it on is refused unless the proxy compresses for the agent. It runs after
		// the mode above, so one patch can choose a compress mode and turn it on;
		// a patch that turns the proxy off, or sets a gateway of the caller's own,
		// cannot also turn it on.
		if ('tokenProxyRetrieval' in patch) {
			const result =
				patch.tokenProxyRetrieval === true &&
				(patch.tokenProxyMode === 'off' || 'gatewayUrl' in patch)
					? ({ ok: false, error: TOKEN_PROXY_RETRIEVAL_NEEDS_COMPRESSION } as const)
					: await setAgentTokenProxyRetrieval(sessionId, patch.tokenProxyRetrieval);
			if (!result.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: result.error,
				});
				return;
			}
			updated.tokenProxyRetrieval = result.retrieval || undefined;
		}

		// The System One opt-out goes through the validator the Models tab switch
		// uses. On is the absence of the field, so `false` and `null` both clear
		// it. The write below flushes to main, which is where a `maestro-cli s1`
		// request and the system prompt builder read it.
		if ('systemOneOptOut' in patch) {
			const edit = parseSystemOneOptOutEdit(patch.systemOneOptOut);
			if (!edit.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: edit.error,
				});
				return;
			}
			updated.systemOneOptOut = edit.optOut;
		}

		// Peer grants (`update-agent --group-peers`, `--worktree-peers`) are `null`
		// (off) or a pair with a bit set, never an arbitrary object.
		for (const key of ['groupPeerAccess', 'worktreePeerAccess'] as const) {
			if (!(key in patch)) continue;
			const grant = parsePeerGrantValue(patch[key]);
			if (!grant.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: `${key}: ${grant.error}`,
				});
				return;
			}
			updated[key] = grant.access ?? undefined;
		}

		// The whole list of explicit rows, as a Federation conductor sends it: read the way
		// the Peers tab saves it, or the patch fails. Sent with `peerAgentEdits` too, the
		// edits apply to the list this patch leaves.
		if ('peerAgents' in patch) {
			const rows = parsePeerAgentRows(patch.peerAgents);
			if (!rows.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: rows.error,
				});
				return;
			}
			updated.peerAgents = rows.peerAgents ?? undefined;
		}
		// The advertised specialty (`peerDescription`) is read by
		// `applyAgentConfigExtras()` below, the one function that owns it.

		// Explicit peer rows (`update-agent --peer`, `--peer-note`, `--remove-peer`)
		// arrive as a patch and are applied to the rows this agent holds, with the
		// function the CLI used to check it, so a note on a peer with no row is
		// refused here as well. A peer must be a live agent other than this one:
		// a row for a name that matches nothing is inert, and the caller should
		// hear that instead.
		if ('peerAgentEdits' in patch) {
			const parsed = parsePeerAgentEdits(patch.peerAgentEdits);
			if (!parsed.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: parsed.error,
				});
				return;
			}
			const problem = peerAgentEditsProblem(
				parsed.edits,
				new Set(sessionsRef.current.map((s) => s.id)),
				sessionId
			);
			if (problem) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: problem,
				});
				return;
			}
			const applied = applyPeerAgentEdits(
				'peerAgents' in updated ? updated.peerAgents : session.peerAgents,
				parsed.edits
			);
			if (!applied.ok) {
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
					success: false,
					error: applied.error,
				});
				return;
			}
			updated.peerAgents = applied.peerAgents;
		}

		// The Agent Resilience switches, the Codex auto reset, the Additional
		// Directories list and parking an environment variable. Checked and
		// worked out by the shared function, against this agent's own records.
		const extras = applyAgentConfigExtras(session, patch);
		if (!extras.ok) {
			window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
				success: false,
				error: extras.error,
			});
			return;
		}
		Object.assign(updated, extras.updated);

		// Clearing the window clears its provenance too, even when the caller sent
		// only `customContextWindow: null`. Otherwise a stale 'user-edited' outlives
		// the value it described and the next window set without provenance
		// inherits precedence nobody asked for (finding AD1).
		if (patch.customContextWindow === null) {
			updated.contextWindowSource = undefined;
		}

		if (Object.keys(updated).length === 0) {
			window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
				success: false,
				error: 'No editable config fields in patch',
			});
			return;
		}

		setSessions((prev: Session[]) =>
			prev.map((s) => (s.id === sessionId ? { ...s, ...updated } : s))
		);

		try {
			await window.maestro.sessions.setMany([{ ...session, ...updated } as any], []);
		} catch (persistErr) {
			logger.error('[Remote] Failed to persist session config:', undefined, persistErr);
		}

		window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, {
			success: true,
		});
	});

	// Handle remote rename session from web interface
	useEventListener('maestro:remoteRenameSession', async (e: Event) => {
		const { sessionId, newName, responseChannel } = (e as CustomEvent).detail;
		const session = sessionsRef.current.find((s) => s.id === sessionId);
		if (!session) {
			window.maestro.process.sendRemoteRenameSessionResponse(responseChannel, false);
			return;
		}

		setSessions((prev: Session[]) => {
			const updated = prev.map((s) => (s.id === sessionId ? { ...s, name: newName } : s));
			const sess = updated.find((s) => s.id === sessionId);
			// Persist name to agent storage
			const providerSessionId =
				sess?.agentSessionId ||
				sess?.aiTabs?.find((t) => t.id === sess.activeTabId)?.agentSessionId ||
				sess?.aiTabs?.[0]?.agentSessionId;
			if (providerSessionId && sess?.projectRoot) {
				const agentId = sess.toolType || 'claude-code';
				if (agentId === 'claude-code') {
					(window as any).maestro.claude
						.updateSessionName(sess.projectRoot, providerSessionId, newName)
						.catch(() => {});
				} else {
					(window as any).maestro.agentSessions
						.setSessionName(agentId, sess.projectRoot, providerSessionId, newName)
						.catch(() => {});
				}
			}
			return updated;
		});

		// Flush the rename to disk before signaling success: the renderer's
		// 2s debounced persistence path would otherwise let a follow-up CLI
		// read see the stale name. setMany merges incrementally so the next
		// debounced flush is idempotent.
		try {
			// The record read above is the baseline, so only the name is written: a Move Back
			// restore saved meanwhile keeps its cleared host pointer (#2199).
			await window.maestro.sessions.setMany(
				[{ ...session, name: newName } as any],
				[],
				[session as any]
			);
		} catch (persistErr) {
			logger.error('[Remote] Failed to persist session rename:', undefined, persistErr);
		}

		window.maestro.process.sendRemoteRenameSessionResponse(responseChannel, true);
	});

	// --- Group CRUD ---

	// Handle remote create group from web interface
	useEventListener('maestro:remoteCreateGroup', async (e: Event) => {
		const {
			name,
			emoji,
			parentGroupId: requestedParentGroupId,
			appearance,
			responseChannel,
		} = (e as CustomEvent).detail;
		const trimmed = name.trim();
		if (!trimmed) {
			window.maestro.process.sendRemoteCreateGroupResponse(responseChannel, null);
			return;
		}
		const parentGroupId =
			typeof requestedParentGroupId === 'string' && requestedParentGroupId
				? requestedParentGroupId
				: undefined;
		if (!canCreateGroupInside(useSessionStore.getState().groups, parentGroupId)) {
			window.maestro.process.sendRemoteCreateGroupResponse(responseChannel, null);
			return;
		}
		// Re-validate here rather than trusting the sender: this listener is
		// reachable from any client on the WS bridge, and a bad icon id written
		// into the group list would survive every later read.
		const validated = validateGroupAppearance({
			emoji,
			icon: appearance?.icon,
			color: appearance?.color,
		});
		if (!validated.ok) {
			window.maestro.process.sendRemoteCreateGroupResponse(responseChannel, null);
			return;
		}
		const newGroupId = `group-${generateId()}`;
		const newGroup: Group = {
			id: newGroupId,
			name: trimmed.toUpperCase(),
			emoji: validated.value.emoji || '\u{1F4C2}',
			kind: 'user',
			...(validated.value.icon ? { icon: validated.value.icon } : {}),
			...(validated.value.color ? { color: validated.value.color } : {}),
			...(parentGroupId ? { parentGroupId } : {}),
			collapsed: false,
		};
		setGroups((prev: Group[]) => [...prev, newGroup]);
		const persisted = await flushGroupsToDisk();
		window.maestro.process.sendRemoteCreateGroupResponse(
			responseChannel,
			persisted ? { id: newGroupId } : null
		);
	});

	// Handle remote rename group from web interface
	useEventListener('maestro:remoteRenameGroup', (e: Event) => {
		const { groupId, name, responseChannel } = (e as CustomEvent).detail;
		const trimmed = name.trim();
		if (!trimmed) {
			window.maestro.process.sendRemoteRenameGroupResponse(responseChannel, false);
			return;
		}
		setGroups((prev: Group[]) =>
			prev.map((g) => (g.id === groupId ? { ...g, name: trimmed.toUpperCase() } : g))
		);
		window.maestro.process.sendRemoteRenameGroupResponse(responseChannel, true);
	});

	// Handle a remote group update (name / appearance / parent / hidden /
	// collapsed). The payload is already validated by the WS handler; what only
	// the renderer can decide is whether the group exists and whether the
	// requested reparent is legal, so both are checked before any state is
	// written.
	useEventListener('maestro:remoteUpdateGroup', async (e: Event) => {
		const { groupId, update, responseChannel } = (e as CustomEvent).detail as {
			groupId: string;
			update: GroupUpdateRequest;
			responseChannel: string;
		};
		const respond = (success: boolean) =>
			window.maestro.process.sendRemoteUpdateGroupResponse(responseChannel, success);

		const validated = validateGroupUpdate(update ?? {});
		if (!validated.ok) {
			respond(false);
			return;
		}
		const request = validated.value;
		const clear = new Set(request.clear ?? []);

		const currentGroups = useSessionStore.getState().groups;
		if (!currentGroups.some((g) => g.id === groupId)) {
			respond(false);
			return;
		}
		if (
			request.parentGroupId &&
			!canSetGroupParent(currentGroups, groupId, request.parentGroupId)
		) {
			respond(false);
			return;
		}

		const nextGroups = applyGroupUpdate(currentGroups, groupId, request, clear);
		setGroups(() => nextGroups);
		respond(await flushGroupsToDisk());
	});

	// Handle a remote write to a group's Group Settings profile and pill label
	// (`maestro-cli update-group-settings`). The service folds the typed patch
	// into the form the dialog would hold and builds the profile with the
	// dialog's own validator, so a flag and a click store the same thing; the
	// group list is flushed before answering, so the caller's readback is
	// deterministic.
	useEventListener('maestro:remoteUpdateGroupSettings', async (e: Event) => {
		const { groupId, request, responseChannel } = (e as CustomEvent).detail as {
			groupId: string;
			request: unknown;
			responseChannel: string;
		};
		const result = await applyRemoteGroupSettings(groupId, request);
		window.maestro.process.sendRemoteUpdateGroupSettingsResponse(responseChannel, result);
	});

	// Handle remote delete group from web interface (fire-and-forget)
	useEventListener('maestro:remoteDeleteGroup', (e: Event) => {
		const { groupId } = (e as CustomEvent).detail;
		// Ungroup sessions in this group
		setSessions((prev: Session[]) =>
			prev.map((s) => (s.groupId === groupId ? { ...s, groupId: undefined } : s))
		);
		// Remove the group
		setGroups((prev: Group[]) => removeGroupAndPromoteChildren(prev, groupId));
	});

	// Handle remote move session to group from web interface
	useEventListener('maestro:remoteMoveSessionToGroup', (e: Event) => {
		const { sessionId, groupId, responseChannel } = (e as CustomEvent).detail;
		const session = sessionsRef.current.find((s) => s.id === sessionId);
		if (!session) {
			window.maestro.process.sendRemoteMoveSessionToGroupResponse(responseChannel, false);
			return;
		}
		setSessions((prev: Session[]) => withAgentInGroup(prev, sessionId, groupId));
		window.maestro.process.sendRemoteMoveSessionToGroupResponse(responseChannel, true);
	});
}
