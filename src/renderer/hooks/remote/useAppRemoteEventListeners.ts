/**
 * useAppRemoteEventListeners.ts
 *
 * Handles all CustomEvent-based remote event listeners dispatched by
 * useRemoteIntegration (maestro:openFileTab, maestro:remoteCreateSession, etc.).
 * Bridges remote/web/CLI commands to renderer state and actions.
 */

import { parseAutoDriveEdit } from '../../../shared/autoDrive';
import React, { useEffect, useRef } from 'react';
import {
	requestProviderTranslation,
	continueWithoutTranslation,
	switchProviderWithoutConversion,
	translationReviewDestination,
} from '../../services/providerTranslation';
import { generateId } from '../../utils/ids';
import { withFileTreeRoot } from '../../utils/fileTreeRoot';
import {
	useSessionStore,
	selectSessionById,
	mapSessionTab,
	updateSessionWith,
} from '../../stores/sessionStore';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { getRetryEntry, settleRetryOnHost } from '../../stores/retryStore';
import {
	archiveConversation,
	switchSessionProviderInline,
	unarchiveConversation,
} from '../../services/studioProviderSwitch';
import {
	getSessionSshRemoteId,
	isPairedStationSession,
	isSessionRemote,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
} from '../../utils/sessionHelpers';
import { isTranslationFallback } from '../../../shared/maestro-lib/translation/types';
import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../../shared/newAgentRecord';
import { isEnvKeepList, withKeptEnvVars } from '../../../shared/agentEnvironment';
import { asThinkingMode } from '../../../shared/types';
import { parseTierTargetsEdit } from '../../../shared/modelTiers';
import {
	applyPeerAgentEdits,
	parsePeerAgentEdits,
	parsePeerAgentRows,
	parsePeerGrantValue,
	PEER_GRANT_FIELDS,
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
import { headingSlug } from '../../../shared/markdownHeadings';
import { uncheckAllTasks } from '../../../shared/markdownTaskScan';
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
	terminalTabComputer,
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
import { seedableGroup, seedRemoteCreate } from '../../services/groupSeededCreate';
import type { GroupDefaultsCreateFields } from '../../../shared/groupAgentDefaults';
import { stationTerminalRefusal } from '../../services/stationTerminal';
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
import { refuseStationAgentRemoval } from '../../services/localAgentRemoval';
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
import { isCodexCyberAccessProgram } from '../../../shared/codexCyberAccess';
import { isHarnessControlMode } from '../../../shared/maestro-lib/providers/native-control';
import {
	AGENT_RUN_SETTINGS,
	runSettingsProblem,
} from '../../../shared/maestro-lib/agents/run-settings';
import { TAB_EDITABLE_KEYS, withAgentInGroup } from '../../../shared/maestro-lib/agents/rules';
import { setTabThinkingMode } from '../../services/tabThinkingMode';
import { setTabPins } from '../../services/messagePins';
import { normalizeMessagePins } from '../../../shared/messagePins';
import { hostedTargetOf, starHostedTab, updateHostedTab } from '../../services/hostedTurns';
import {
	isStationPointer,
	liftBusyReason,
	queueAfterLift,
	readLiftedTo,
} from '../../../shared/maestro-lib/agents/lift-pointer';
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
import { isArchivedConversation, isConversationSession } from '../../utils/studioThreads';
import type { GoalRunLaunchInput } from '../../../shared/maestro-lib/autorun/launch';

// ============================================================================
// Pure & Shared Helpers
// ============================================================================

/**
 * True when `autorun:listDocs` failed because the folder itself is missing,
 * not a folder, or not readable.
 */
export function isUnreadableFolderError(error: string | undefined): boolean {
	return (
		typeof error === 'string' &&
		/\b(?:ENOENT|ENOTDIR|EACCES|EPERM)\b|Path is not a directory/.test(error)
	);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function getSshRemoteId(session: Session): string | undefined {
	if (isPairedStationSession(session)) return undefined;
	return getSessionSshRemoteId(session);
}

async function persistSessionBestEffort(
	session: Session,
	label: string,
	baseline?: Session
): Promise<void> {
	try {
		if (baseline) {
			await window.maestro.sessions.setMany([session as any], [], [baseline as any]);
		} else {
			await window.maestro.sessions.setMany([session as any], []);
		}
	} catch (persistErr) {
		logger.error(`[Remote] Failed to persist ${label}:`, undefined, persistErr);
	}
}

/**
 * Save an agent whose other copy is given up once this one is on disk (a move to a host, or back).
 * Answers why it did not reach the disk, or undefined when it did.
 */
async function saveAgentOrReason(session: Session): Promise<string | undefined> {
	try {
		const saved = await window.maestro.sessions.setMany([session as any], []);
		return saved === false ? 'the write did not reach the disk' : undefined;
	} catch (persistErr) {
		return errorMessage(persistErr);
	}
}

type ResultPayload = { success: boolean; error?: string };

function makeResultResponder<T extends ResultPayload>(
	send: (channel: string, result: T) => void,
	channel: string
) {
	return {
		send: (result: T) => send(channel, result),
		ok: (extra?: Omit<T, 'success'>) => send(channel, { success: true, ...extra } as T),
		fail: (error: string, extra?: Omit<T, 'success' | 'error'>) =>
			send(channel, { success: false, error, ...extra } as T),
	};
}

/**
 * Bind a map of `window` CustomEvent listeners in a single effect, forwarding
 * `(event as CustomEvent).detail` to the latest handler reference.
 */
function useWindowCustomEvents(handlers: Record<string, (detail: any) => void | Promise<void>>) {
	const handlersRef = useRef(handlers);
	handlersRef.current = handlers;
	const eventKey = Object.keys(handlers).join('\0');

	useEffect(() => {
		const bound = Object.keys(handlersRef.current).map((name) => {
			const listener = (event: Event) => {
				void handlersRef.current[name]?.((event as CustomEvent).detail);
			};
			window.addEventListener(name, listener);
			return [name, listener] as const;
		});
		return () => {
			for (const [name, listener] of bound) {
				window.removeEventListener(name, listener);
			}
		};
	}, [eventKey]);
}

/**
 * Apply a validated update to one group: parent move first, then field sets/clears.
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
		if (request.emoji) updated.emoji = request.emoji;
		if (request.icon) updated.icon = request.icon;
		if (request.color) updated.color = request.color;
		if (clear.has('emoji')) updated.emoji = '\u{1F4C2}';
		if (clear.has('icon')) delete updated.icon;
		if (clear.has('color')) delete updated.color;
		return updated;
	});
}

// Truthy-copied optional fields on remote session creation
const CREATE_SESSION_TRUTHY_KEYS = [
	'nudgeMessage',
	'newSessionMessage',
	'customPath',
	'customArgs',
	'customEnvVars',
	'customModel',
	'customEffort',
	'customContextWindow',
	'customProviderPath',
	'sessionSshRemoteConfig',
	'autoRunFolderPath',
] as const;

function pickCreateSessionExtras(
	config: Record<string, unknown> | undefined,
	toolType: string
): Partial<Session> {
	if (!config) return {};
	const extras: Record<string, unknown> = {};
	for (const key of CREATE_SESSION_TRUTHY_KEYS) {
		if (config[key]) extras[key] = config[key];
	}
	if (config.contextWindowSource === 'user-edited') {
		extras.contextWindowSource = 'user-edited';
	}
	if (Array.isArray(config.additionalDirectories)) {
		extras.additionalDirectories = config.additionalDirectories as AdditionalDirectory[];
	}
	if (typeof config.enableMaestroP === 'boolean') {
		extras.enableMaestroP = config.enableMaestroP;
	}
	if (config.enableMaestroP === true) {
		if (config.maestroPMode === 'interactive' || config.maestroPMode === 'dynamic') {
			extras.maestroPMode = config.maestroPMode;
		}
		if (typeof config.maestroPPath === 'string' && config.maestroPPath) {
			extras.maestroPPath = config.maestroPPath;
		}
	}
	if (typeof config.retryOnAvailabilityErrors === 'boolean') {
		extras.retryOnAvailabilityErrors = config.retryOnAvailabilityErrors;
	}
	if (typeof config.retryOnTokenExhaustion === 'boolean') {
		extras.retryOnTokenExhaustion = config.retryOnTokenExhaustion;
	}
	if (config.codexAutoResetOnExhaustion === true) {
		extras.codexAutoResetOnExhaustion = true;
	}
	if (config.codexKeepAlive === false) {
		extras.codexKeepAlive = false;
	}
	if (isCodexTransport(config.codexTransport)) {
		extras.codexTransport = config.codexTransport;
	}
	if (config.harnessControlMode === 'native') {
		extras.harnessControlMode = 'native';
	}
	// Codex only, and only a real program (the CLI validates, but this is the
	// write; anything else stays unset).
	if (toolType === 'codex' && isCodexCyberAccessProgram(config.cyberAccessProgram)) {
		extras.cyberAccessProgram = config.cyberAccessProgram;
	}
	return extras as Partial<Session>;
}

// Allowlist of editable per-session config keys for `maestro:remoteUpdateSessionConfig`
const EDITABLE_SESSION_CONFIG_KEYS: ReadonlySet<string> = new Set([
	'nudgeMessage',
	'autoDrive',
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
	// The derived peer grants (`update-agent --group-peers`,
	// `--worktree-peers` and `--all-peers`). Validated below. The explicit
	// rows are not a key here: `peerAgentEdits` is a patch, applied below.
	...PEER_GRANT_FIELDS,
	// A Federation host taking a hosted agent's Peers tab: the rows replaced whole
	// (validated below) and the advertised specialty. `peerAgentEdits` stays the
	// CLI's row-by-row patch.
	'peerAgents',
	'peerDescription',
	'customModel',
	'customEffort',
	'customContextWindow',
	'contextWindowSource',
	'enableMaestroP',
	'maestroPMode',
	'maestroPPath',
	'codexTransport',
	'harnessControlMode',
	'bookmarked',
	'sessionKind',
	// Values checked in the handler (`runSettingsProblem()`).
	...AGENT_RUN_SETTINGS,
]);

const VALID_MIGRATION_ACTIONS = new Set(['plan', 'apply', 'status', 'recover', 'rollback']);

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
			/** Optional slug of the heading to land on (`open-file --heading`). */
			pendingScrollToHeading?: string;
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

	const findSession = (sessionId: string) => sessionsRef.current.find((s) => s.id === sessionId);

	/** Switch active agent and log origin at info level for focus-jump tracing. */
	const switchActiveSession = (sessionId: string, origin: string) => {
		logger.info('[Remote] active agent switched', undefined, { origin, sessionId });
		setActiveSessionId(sessionId);
	};

	/** Shared builder for the 3 synchronous Auto Run error-recovery actions. */
	const makeAutoRunErrorAction =
		(
			event: string,
			action: (sessionId: string) => void,
			sendResponse: (channel: string, ok: boolean) => void,
			logLabel: string
		) =>
		({ sessionId, responseChannel }: { sessionId: string; responseChannel: string }) => {
			try {
				action(sessionId);
				sendResponse(responseChannel, true);
			} catch (error) {
				captureException(error, { extra: { event, sessionId, responseChannel } });
				logger.error(`[Remote] Failed to ${logLabel}:`, undefined, error);
				sendResponse(responseChannel, false);
			}
		};

	/** Shared builder for async Playbook CRUD listeners. */
	const makePlaybookHandler =
		<D extends { sessionId: string; playbookId?: string; responseChannel: string }, R>(
			event: string,
			logLabel: string,
			fallback: R,
			sendResponse: (channel: string, value: R) => void,
			run: (detail: D) => Promise<R>
		) =>
		async (detail: D) => {
			try {
				sendResponse(detail.responseChannel, await run(detail));
			} catch (error) {
				const extra: Record<string, unknown> = {
					event,
					sessionId: detail.sessionId,
					responseChannel: detail.responseChannel,
				};
				if (detail.playbookId !== undefined) extra.playbookId = detail.playbookId;
				captureException(error, { extra });
				logger.error(`[Remote] Failed to ${logLabel}:`, undefined, error);
				sendResponse(detail.responseChannel, fallback);
			}
		};

	/** Shared wrapper for Auto Run doc reads/writes that require an agent + autoRunFolderPath. */
	const withAutoRunFolder = async <
		D extends { sessionId: string; filename?: string; responseChannel: string },
		R,
	>(
		detail: D,
		fallback: R,
		sendResponse: (channel: string, value: R) => void,
		logLabel: string,
		run: (session: Session, folderPath: string, sshRemoteId: string | undefined) => Promise<R>,
		captureOnError = false
	) => {
		try {
			const session = findSession(detail.sessionId);
			if (!session?.autoRunFolderPath || isPairedStationSession(session)) {
				sendResponse(detail.responseChannel, fallback);
				return;
			}
			const result = await run(session, session.autoRunFolderPath, getSshRemoteId(session));
			sendResponse(detail.responseChannel, result);
		} catch (error) {
			if (captureOnError) {
				captureException(error, {
					extra: {
						sessionId: detail.sessionId,
						filename: detail.filename,
						responseChannel: detail.responseChannel,
					},
				});
			}
			logger.error(`[Remote] Failed to ${logLabel}:`, undefined, error);
			sendResponse(detail.responseChannel, fallback);
		}
	};

	useWindowCustomEvents({
		// --- Context: Compact / Merge Into / Send to Agent ---
		[TAB_CONTEXT_OP_EVENT]: ({ request, reply }: TabContextOpEventDetail) => {
			runRemoteTabContextOp(request, tabContextOps)
				.then(reply)
				.catch((error: unknown) => {
					captureException(error, {
						extra: { event: TAB_CONTEXT_OP_EVENT, op: request.op, sessionId: request.sessionId },
					});
					reply({
						success: false,
						error: errorMessage(error),
						sessionId: request.sessionId,
					});
				});
		},

		// --- File Operations ---
		'maestro:openFileTab': async ({
			sessionId,
			filePath,
			background,
			switchToAgent,
			mediaMode,
			line,
			documentChat,
			heading,
		}: {
			sessionId: string;
			filePath: string;
			background?: boolean;
			switchToAgent?: boolean;
			mediaMode?: MediaOpenMode;
			line?: number;
			/** Open the document's embedded chat after the preview is ready. */
			documentChat?: 'text' | 'voice';
			/** Heading to land on, as text or slug (`open-file --heading`). */
			heading?: string;
		}) => {
			const session = findSession(sessionId);
			if (!session) {
				logger.error('[Remote] Session not found for openFileTab:', undefined, sessionId);
				return;
			}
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
			if (isPairedStationSession(session)) {
				logger.warn('[Remote] Refusing openFileTab for paired station session:', undefined, {
					sessionId,
					filePath,
				});
				return;
			}
			const sshRemoteId = getSshRemoteId(session);
			// Neither flag -> switch + activate; --no-switch -> stay on agent, activate tab;
			// --background -> touch nothing rendered; --queue -> player is app-wide.
			if (!background && switchToAgent !== false && mediaMode !== 'queue') {
				switchActiveSession(sessionId, 'open-file');
			}
			try {
				const target = await readPathForOpen(filePath, sshRemoteId);
				if (target?.kind === 'directory') {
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
							pendingScrollToHeading: heading ? headingSlug(heading) : undefined,
						},
						{ targetSessionId: sessionId, activate: !background, mediaMode }
					);
					if (documentChat && !background) {
						requestDocumentChatPanel({
							path: filePath,
							sessionId,
							...(documentChat === 'voice' ? { voice: true } : {}),
						});
					}
				}
			} catch (error) {
				logger.error('[Remote] Failed to open file tab:', undefined, error);
			}
		},

		[FILE_TREE_REFRESH_EVENT]: ({ sessionId }: { sessionId: string }) => {
			refreshFileTree(sessionId);
		},

		'maestro:openBrowserTab': ({
			sessionId,
			url,
			responseChannel,
			background,
		}: {
			sessionId: string;
			url: string;
			responseChannel?: string;
			background?: boolean;
		}) => {
			const ack = (success: boolean, tabId?: string) => {
				if (responseChannel) {
					window.maestro.process.sendRemoteOpenBrowserTabResponse(responseChannel, success, tabId);
				}
			};
			if (!findSession(sessionId)) {
				logger.error('[Remote] Session not found for openBrowserTab:', undefined, sessionId);
				ack(false);
				return;
			}
			if (!background) switchActiveSession(sessionId, 'open-browser');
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
			updateSessionWith(sessionId, (s) => {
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
			});
			ack(true, newBrowserTab.id);
		},

		'maestro:closeBrowserTab': ({
			tabId,
			responseChannel,
		}: {
			tabId: string;
			responseChannel?: string;
		}) => {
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
			updateSessionWith(owner.id, (s) => ({
				...s,
				browserTabs: (s.browserTabs || []).filter((t) => t.id !== tabId),
				activeBrowserTabId: s.activeBrowserTabId === tabId ? null : s.activeBrowserTabId,
				unifiedTabOrder: (s.unifiedTabOrder || []).filter(
					(ref) => !(ref.type === 'browser' && ref.id === tabId)
				),
			}));
			ack(true);
		},

		'maestro:openTerminalTab': ({
			sessionId,
			config,
			responseChannel,
			background,
		}: {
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
		}) => {
			const session = findSession(sessionId);
			const refusal = session && stationTerminalRefusal(session);
			if (!session || refusal) {
				if (!session)
					logger.error('[Remote] Session not found for openTerminalTab:', undefined, sessionId);
				if (responseChannel) {
					window.maestro.process.sendRemoteOpenTerminalTabResponse(
						responseChannel,
						false,
						undefined,
						refusal || undefined
					);
				}
				return;
			}
			if (!background) switchActiveSession(sessionId, 'open-terminal');
			const baseTab = createTerminalTabHelper(
				config?.shell,
				config?.cwd ?? session.cwd,
				config?.name ?? null
			);
			const command = config?.command?.trim();
			const tab = command ? { ...baseTab, startupCommand: command } : baseTab;
			updateSessionWith(sessionId, (s) =>
				background
					? addTerminalTabHelper(s, tab, { activate: false })
					: { ...addTerminalTabHelper(s, tab), inputMode: 'terminal' as const }
			);

			// Spawn immediately so background terminals are usable by send-terminal
			// without requiring TerminalView to mount first.
			const sessionForSpawn = selectSessionById(sessionId)(useSessionStore.getState());
			if (sessionForSpawn) {
				void spawnPtyForTab({
					session: sessionForSpawn,
					tab,
					onPid: (tabId, pid, computer) => {
						createTabPidChangeHandler(sessionId)(tabId, pid, computer);
						if (config?.inputRequired) {
							const currentSession = selectSessionById(sessionId)(useSessionStore.getState());
							const currentIndex =
								currentSession?.terminalTabs?.findIndex((item) => item.id === tabId) ?? -1;
							if (!currentSession || currentIndex < 0) return;
							const currentTab = currentSession.terminalTabs![currentIndex];
							notifyToast({
								color: 'yellow',
								title: 'Terminal needs your input',
								message: 'Your input is needed.',
								project: currentSession.name,
								tabName: getTerminalTabDisplayName(currentTab, currentIndex),
								sessionId,
								clickAction: { kind: 'open-terminal', sessionId, tabRef: tab.id },
							});
						}
					},
					onSpawnFailure: (tabId, message) => {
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

			if (responseChannel) {
				window.maestro.process.sendRemoteOpenTerminalTabResponse(responseChannel, true, tab.id);
			}
		},

		'maestro:writeTerminalTab': async ({
			sessionId,
			tabRef,
			data,
			responseChannel,
		}: {
			sessionId: string;
			tabRef?: string;
			data: string;
			responseChannel?: string;
		}) => {
			const ack = (
				success: boolean,
				result?: { error?: string; tabId?: string; tabName?: string }
			) => {
				if (responseChannel) {
					window.maestro.process.sendRemoteWriteTerminalTabResponse(
						responseChannel,
						success,
						result
					);
				}
			};

			const resolved = resolveTerminalTab(sessionsRef.current, sessionId, tabRef);
			if (!resolved) {
				const session = findSession(sessionId);
				const error = !session
					? 'Agent not found'
					: tabRef
						? `No terminal tab matching "${tabRef}"`
						: (session.terminalTabs || []).length === 0
							? 'No terminal tab is open for this agent. Use open-terminal first.'
							: 'Several terminal tabs are open and none is active. Pass --tab to pick one.';
				ack(false, { error });
				return;
			}

			const { session: owner, tab } = resolved;
			const index = (owner.terminalTabs || []).findIndex((t) => t.id === tab.id);
			const tabName = getTerminalTabDisplayName(tab, index);

			let initialized = tab.ptyInitialized || tab.pid !== 0;
			if (
				!initialized &&
				tab.state !== 'exited' &&
				useSessionStore.getState().activeSessionId === owner.id
			) {
				const deadline = Date.now() + 4000;
				while (!initialized && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 100));
					const current = (findSession(owner.id)?.terminalTabs || []).find((t) => t.id === tab.id);
					initialized = !!current && (current.ptyInitialized || current.pid !== 0);
					if (current?.state === 'exited') break;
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
		},

		'maestro:listTerminalTabs': ({
			sessionId,
			responseChannel,
		}: {
			sessionId?: string;
			responseChannel?: string;
		}) => {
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
					computer: terminalTabComputer(tab) ?? null,
				}))
			);
			window.maestro.process.sendRemoteListTerminalTabsResponse(responseChannel, tabs);
		},

		// --- Auto Run Operations ---
		'maestro:refreshAutoRunDocs': ({
			sessionId,
			background,
		}: {
			sessionId: string;
			background?: boolean;
		}) => {
			if (sessionId === useSessionStore.getState().activeSessionId) {
				handleAutoRunRefresh(background === true ? { silent: true } : undefined);
			} else if (background !== true) {
				switchActiveSession(sessionId, 'refresh-auto-run');
			}
		},

		'maestro:setAutoRunFolder': async ({
			sessionId,
			folderPath,
			responseChannel,
		}: {
			sessionId: string;
			folderPath: string;
			responseChannel: string;
		}) => {
			const reply = makeResultResponder(
				(ch, res) => window.maestro.process.sendRemoteSetAutoRunFolderResponse(ch, res),
				responseChannel
			);
			try {
				const session = findSession(sessionId);
				if (!session) {
					reply.fail(`Session ${sessionId} not found`);
					return;
				}
				if (isPairedStationSession(session)) {
					reply.fail(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
					return;
				}
				const sshRemoteId = getSshRemoteId(session);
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
					listResult = { success: false, error: errorMessage(error) };
				}

				if (!listResult?.success) {
					if (!isUnreadableFolderError(listResult?.error)) {
						captureMessage('AutoRun listDocs returned failure', {
							level: 'error',
							extra: { sessionId, folderPath, responseChannel, sshRemoteId, listResult },
						});
					}
					reply.fail(listResult?.error || `Could not read folder ${folderPath}`);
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
						if (contentResult.success) firstFileContent = contentResult.content || '';
					} catch {
						/* leave empty; the autoRunContent useEffect will retry on next select */
					}
				}

				updateSessionWith(sessionId, (s) => ({
					...s,
					autoRunFolderPath: folderPath,
					autoRunSelectedFile: firstFile,
					autoRunContent: firstFileContent,
					autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
				}));
				reply.ok();
			} catch (error) {
				captureException(error, { extra: { sessionId, folderPath, responseChannel } });
				reply.fail(errorMessage(error));
			}
		},

		'maestro:configureAutoRun': async ({ sessionId, config, responseChannel }) => {
			const reply = makeResultResponder<{
				success: boolean;
				playbookId?: string;
				error?: string;
			}>(
				(ch, res) => window.maestro.process.sendRemoteConfigureAutoRunResponse(ch, res),
				responseChannel
			);
			try {
				const session = findSession(sessionId);
				if (!session) {
					reply.fail(`Session ${sessionId} not found`);
					return;
				}
				if (
					isPairedStationSession(session) &&
					(config.saveAsPlaybook || config.worktreeTarget || config.worktree?.enabled)
				) {
					reply.fail(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
					return;
				}

				let folderRelativeDocuments: Array<{ filename: string; resetOnCompletion?: boolean }> = [];
				if (config.saveAsPlaybook || config.launch) {
					const folderPath = session.autoRunFolderPath;
					if (!folderPath) {
						reply.fail('No Auto Run folder configured for this session');
						return;
					}
					const resolved = resolveAutoRunDocumentNames(config.documents || [], folderPath);
					if ('error' in resolved) {
						reply.fail(resolved.error);
						return;
					}
					folderRelativeDocuments = resolved.documents;
				}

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
						...(config.taskSelectionMode === 'document' && {
							taskSelectionMode: 'document' as const,
						}),
					});
					reply.send({
						success: result.success,
						playbookId: result.playbook?.id,
						error: result.error,
					});
					return;
				}

				if (config.launch) {
					const folderPath = session.autoRunFolderPath as string;
					const documents = folderRelativeDocuments.map((doc) => ({
						id: generateId(),
						filename: doc.filename,
						resetOnCompletion: doc.resetOnCompletion || false,
						isDuplicate: false,
					}));
					if (documents.length === 0) {
						reply.fail('No documents provided for auto-run');
						return;
					}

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
						...(config.taskSelectionMode === 'document' && {
							taskSelectionMode: 'document' as const,
						}),
						...(config.autoResumeOnError === false && { autoResumeOnError: false }),
						...(typeof config.autoResumeAfterMin === 'number' && {
							autoResumeAfterMin: config.autoResumeAfterMin,
						}),
						...(typeof config.maxAutoResumes === 'number' && {
							maxAutoResumes: config.maxAutoResumes,
						}),
						// A launch Cue made names the Cue run behind it; the run hands it
						// back at its end, wherever it executes (a worktree agent included).
						...(typeof config.cueRunId === 'string' &&
							config.cueRunId && { cueRunId: config.cueRunId }),
					};

					if (config.worktreeTarget) {
						batchConfig.worktreeTarget = config.worktreeTarget;
					} else if (config.worktree?.enabled) {
						batchConfig.worktreeTarget = {
							mode: 'create-new',
							newBranchName: config.worktree.branchName,
							baseBranch: config.worktree.baseBranch || config.worktree.prTargetBranch || 'main',
							createPROnCompletion: Boolean(config.worktree.createPROnCompletion),
							...(config.background === true && { quiet: true }),
						};
					}

					const dispatch = await resolveAutoRunDispatchTarget(session, batchConfig);
					if (!dispatch.ok) {
						logger.error('[Remote] Auto Run worktree target unavailable:', undefined, dispatch);
						reply.fail(dispatch.message);
						return;
					}

					// A hosted agent's start settles once its host took the run, or refused it,
					// so the caller hears which. Any other run's start settles when the run ends.
					if (hostedTargetOf(findSession(dispatch.sessionId))) {
						try {
							await startBatchRun(dispatch.sessionId, batchConfig, folderPath);
							reply.ok();
						} catch (err) {
							reply.fail(errorMessage(err));
						}
						return;
					}
					reply.ok();
					startBatchRun(dispatch.sessionId, batchConfig, folderPath).catch((err) => {
						logger.error('[Remote] Failed to start auto-run:', undefined, err);
					});
					return;
				}

				reply.fail(
					'Use --launch to start auto-run immediately, or --save-as to save as a playbook'
				);
			} catch (error) {
				logger.error('[Remote] Failed to configure auto-run:', undefined, error);
				reply.fail(String(error));
			}
		},

		'maestro:launchGoalRun': async ({
			sessionId,
			config,
			responseChannel,
		}: {
			sessionId: string;
			config: GoalRunLaunchInput;
			responseChannel: string;
		}) => {
			const reply = makeResultResponder<{
				success: boolean;
				tabId?: string;
				code?: string;
				error?: string;
			}>(
				(ch, res) => window.maestro.process.sendRemoteLaunchGoalRunResponse(ch, res),
				responseChannel
			);

			const session =
				findSession(sessionId) || selectSessionById(sessionId)(useSessionStore.getState());
			if (!session) {
				reply.fail(`Agent ${sessionId} not found`, { code: 'SESSION_NOT_FOUND' });
				return;
			}
			const goal = config?.goal?.trim() ?? '';
			if (!goal) {
				reply.fail('A non-empty goal is required', { code: 'EMPTY_GOAL' });
				return;
			}
			if (useSettingsStore.getState().autoRunDisabled) {
				reply.fail('Auto Run is disabled in Settings', { code: 'AUTO_RUN_DISABLED' });
				return;
			}
			if (!reserveGoalRunLaunch(sessionId)) {
				reply.fail(`Agent "${session.name}" already has an Auto Run in progress`, {
					code: 'AGENT_BUSY',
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
						...(typeof config.persistHours === 'number' && { persistHours: config.persistHours }),
					},
					...(config.model && { model: config.model }),
					...(config.effort && { effort: config.effort }),
					// Checked by main (`parseRunOnTarget`) before it is sent here.
					...(config.runOn && { runOn: config.runOn }),
				};

				const runPromise = startBatchRun(sessionId, batchConfig, session.autoRunFolderPath || '');
				runPromise.catch((err) => {
					logger.error('[Remote] Visible goal run failed:', undefined, err);
				});

				if (
					!(await waitForGoalRunStart(sessionId, runPromise, {
						settlesOnStart: !!hostedTargetOf(session),
					}))
				) {
					reply.fail(
						'The desktop app did not start the goal run (check the Auto Run prompt template and Settings)',
						{ code: 'LAUNCH_FAILED' }
					);
					return;
				}
				reply.ok({ tabId: session.activeTabId });
			} catch (error) {
				captureException(error, { extra: { event: 'maestro:launchGoalRun', sessionId } });
				reply.fail(errorMessage(error), { code: 'LAUNCH_FAILED' });
			} finally {
				releaseGoalRunLaunch(sessionId);
			}
		},

		'maestro:createWorktreeSession': async ({
			parentSessionId,
			config,
			responseChannel,
			background,
		}) => {
			const reply = makeResultResponder<{
				success: boolean;
				sessionId?: string;
				error?: string;
			}>(
				(ch, res) => window.maestro.process.sendRemoteCreateWorktreeSessionResponse(ch, res),
				responseChannel
			);
			try {
				const parent = findSession(parentSessionId);
				if (!parent) {
					reply.fail(`Parent agent ${parentSessionId} not found`);
					return;
				}

				let parentForSpawn = parent;
				if (parent.parentSessionId) {
					const grandparent = selectSessionById(parent.parentSessionId)(useSessionStore.getState());
					if (grandparent) parentForSpawn = grandparent;
				}

				const newSessionId = await spawnWorktreeAgentAndDispatch(parentForSpawn, {
					documents: [],
					prompt: '',
					loopEnabled: false,
					worktreeTarget: {
						mode: 'create-new',
						newBranchName: config.branchName,
						baseBranch: config.baseBranch || undefined,
						createPROnCompletion: false,
						...(background && { quiet: true }),
					},
				});
				if (!newSessionId) {
					reply.fail('Failed to create worktree agent');
					return;
				}

				// Confirm the child is saved before returning its id so a follow-up CLI command sees it.
				let saved = false;
				try {
					await flushSessionPersistenceNow(useSessionStore.getState().sessions);
					const child = selectSessionById(newSessionId)(useSessionStore.getState());
					saved =
						!!child && (await window.maestro.sessions.setMany([child], [], [child])) !== false;
				} catch (saveError) {
					captureException(saveError, {
						extra: { event: 'maestro:createWorktreeSession', newSessionId },
					});
					logger.error('[Remote] Failed to save new worktree agent:', undefined, saveError);
				}
				if (!saved) {
					reply.fail(
						`Worktree agent ${newSessionId} was created but is not saved yet. Check that ID before retrying.`
					);
					return;
				}

				if (!background) switchActiveSession(newSessionId, 'create-worktree');
				reply.ok({ sessionId: newSessionId });
			} catch (error) {
				captureException(error, { extra: { parentSessionId, responseChannel } });
				logger.error('[Remote] Failed to create worktree agent:', undefined, error);
				reply.fail(errorMessage(error));
			}
		},

		'maestro:getAutoRunDocs': (detail) =>
			withAutoRunFolder(
				detail,
				[] as Array<{
					filename: string;
					path: string;
					taskCount: number;
					completedCount: number;
					folder: string;
				}>,
				(ch, val) => window.maestro.process.sendRemoteGetAutoRunDocsResponse(ch, val),
				'get auto-run docs',
				async (_session, folderPath, sshRemoteId) => {
					const listResult = await window.maestro.autorun.listDocs(folderPath, sshRemoteId);
					const filePaths: string[] = listResult.success ? listResult.files || [] : [];
					// Task counts for every listed document in ONE main-process call (the
					// listing is capped at MAX_AUTO_RUN_DOCUMENTS). A `readDoc` per document
					// froze the app on a folder of thousands of them. If counting fails the
					// documents are still returned, with zero counts.
					let counts: Record<string, { completed: number; total: number }> = {};
					if (filePaths.length > 0) {
						try {
							const countResult = await window.maestro.autorun.countTasks(
								folderPath,
								filePaths,
								sshRemoteId
							);
							counts = countResult.success ? countResult.counts || {} : {};
						} catch {
							// Leave counts at 0
						}
					}
					return filePaths.map((filePath) => {
						const normalizedPath = filePath.replace(/\\/g, '/');
						const lastSlash = normalizedPath.lastIndexOf('/');
						const filename = lastSlash >= 0 ? normalizedPath.slice(lastSlash + 1) : normalizedPath;
						const folder = lastSlash >= 0 ? normalizedPath.slice(0, lastSlash) : '';
						const count = counts[filePath];
						return {
							filename,
							path: normalizedPath,
							taskCount: count?.total ?? 0,
							completedCount: count?.completed ?? 0,
							folder,
						};
					});
				}
			),

		'maestro:getAutoRunDocContent': (detail) =>
			withAutoRunFolder(
				detail,
				'',
				(ch, val) => window.maestro.process.sendRemoteGetAutoRunDocContentResponse(ch, val),
				'get auto-run doc content',
				async (_session, folderPath, sshRemoteId) => {
					const contentResult = await window.maestro.autorun.readDoc(
						folderPath,
						detail.filename,
						sshRemoteId
					);
					return contentResult.success ? contentResult.content || '' : '';
				}
			),

		'maestro:saveAutoRunDoc': (detail) =>
			withAutoRunFolder(
				detail,
				false,
				(ch, val) => window.maestro.process.sendRemoteSaveAutoRunDocResponse(ch, val),
				'save auto-run doc',
				async (_session, folderPath, sshRemoteId) => {
					const writeResult = await window.maestro.autorun.writeDoc(
						folderPath,
						detail.filename,
						detail.content,
						sshRemoteId
					);
					return writeResult.success ?? false;
				}
			),

		'maestro:stopAutoRun': ({ sessionId }: { sessionId: string }) => {
			stopBatchRun(sessionId);
		},

		'maestro:resetAutoRunDocTasks': (detail) =>
			withAutoRunFolder(
				detail,
				false,
				(ch, val) => window.maestro.process.sendRemoteResetAutoRunDocTasksResponse(ch, val),
				'reset auto-run doc tasks',
				async (session, folderPath, sshRemoteId) => {
					const readResult = await window.maestro.autorun.readDoc(
						folderPath,
						detail.filename,
						sshRemoteId
					);
					if (!readResult?.success) return false;
					const original: string = readResult.content ?? '';
					const reset = uncheckAllTasks(original);
					if (reset === original) return true;
					const writeResult = await window.maestro.autorun.writeDoc(
						folderPath,
						detail.filename,
						reset,
						sshRemoteId
					);
					if (writeResult?.success && session.autoRunSelectedFile + '.md' === detail.filename) {
						updateSessionWith(detail.sessionId, (s) => ({
							...s,
							autoRunContent: reset,
							autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
						}));
					}
					return Boolean(writeResult?.success);
				},
				true
			),

		'maestro:resumeAutoRunError': makeAutoRunErrorAction(
			'maestro:resumeAutoRunError',
			resumeAfterError,
			(ch, ok) => window.maestro.process.sendRemoteResumeAutoRunErrorResponse(ch, ok),
			'resume auto-run error'
		),
		'maestro:skipAutoRunDocument': makeAutoRunErrorAction(
			'maestro:skipAutoRunDocument',
			skipCurrentDocument,
			(ch, ok) => window.maestro.process.sendRemoteSkipAutoRunDocumentResponse(ch, ok),
			'skip auto-run document'
		),
		'maestro:abortAutoRunError': makeAutoRunErrorAction(
			'maestro:abortAutoRunError',
			abortBatchOnError,
			(ch, ok) => window.maestro.process.sendRemoteAbortAutoRunErrorResponse(ch, ok),
			'abort auto-run error'
		),

		// --- Playbook CRUD ---
		'maestro:listPlaybooks': makePlaybookHandler(
			'maestro:listPlaybooks',
			'list playbooks',
			[],
			(ch, val) => window.maestro.process.sendRemoteListPlaybooksResponse(ch, val),
			async ({ sessionId }) => {
				const result = await window.maestro.playbooks.list(sessionId);
				return Array.isArray(result?.playbooks) ? result.playbooks : [];
			}
		),
		'maestro:createPlaybook': makePlaybookHandler(
			'maestro:createPlaybook',
			'create playbook',
			null,
			(ch, val) => window.maestro.process.sendRemoteCreatePlaybookResponse(ch, val),
			async ({ sessionId, playbook }: any) => {
				const result = await window.maestro.playbooks.create(sessionId, playbook);
				return result?.playbook ?? null;
			}
		),
		'maestro:updatePlaybook': makePlaybookHandler(
			'maestro:updatePlaybook',
			'update playbook',
			null,
			(ch, val) => window.maestro.process.sendRemoteUpdatePlaybookResponse(ch, val),
			async ({ sessionId, playbookId, updates }: any) => {
				const result = await window.maestro.playbooks.update(sessionId, playbookId, updates);
				return result?.playbook ?? null;
			}
		),
		'maestro:deletePlaybook': makePlaybookHandler(
			'maestro:deletePlaybook',
			'delete playbook',
			false,
			(ch, val) => window.maestro.process.sendRemoteDeletePlaybookResponse(ch, val),
			async ({ sessionId, playbookId }: any) => {
				const result = await window.maestro.playbooks.delete(sessionId, playbookId);
				if (!result?.success) {
					captureMessage('playbooks.delete returned failure', {
						level: 'error',
						extra: { event: 'maestro:deletePlaybook', sessionId, playbookId, error: result?.error },
					});
					logger.error('[Remote] Failed to delete playbook:', undefined, result?.error);
				}
				return Boolean(result?.success);
			}
		),

		// --- Session CRUD ---
		'maestro:remoteCreateSession': async ({
			name,
			toolType,
			cwd,
			groupId,
			config,
			responseChannel,
			background,
		}) => {
			try {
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
					const problem = edit.ok
						? runOnGatewayEditProblem(edit.target, { gatewayUrl })
						: edit.error;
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
				// Auto Drive is a patch over the group's own: `off` must beat a group that is on.
				const autoDriveEdit = parseAutoDriveEdit(
					config?.autoDrive ?? null,
					config?.seedFromGroup === false
						? undefined
						: seedableGroup(groupId, useSessionStore.getState().groups)?.defaults?.autoDrive
				);
				if (!autoDriveEdit.ok) {
					logger.error(`[Remote] Refused create-agent Auto Drive: ${autoDriveEdit.error}`);
					window.maestro.process.sendRemoteCreateSessionResponse(responseChannel, null);
					return;
				}
				const { autoDrive } = autoDriveEdit;
				const explicitFields: GroupDefaultsCreateFields = {
					...(config?.nudgeMessage && { nudgeMessage: config.nudgeMessage as string }),
					...(autoDrive && { autoDrive }),
					...(config?.newSessionMessage && {
						newSessionMessage: config.newSessionMessage as string,
					}),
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
							sessionKind: config?.sessionKind === 'conversation' ? 'conversation' : undefined,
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
					...pickCreateSessionExtras(config, toolType),
					// The seed under the caller's explicit fields (see `seedRemoteCreate`),
					// laid over the raw config fields above so the seeded values win.
					...(seeded.fields as Partial<Session>),
					// Defaults the create has no field for. The token proxy is applied
					// below, through the writers that work out its address.
					...(seeded.extras.customEnvVarsDisabled && {
						customEnvVarsDisabled: seeded.extras.customEnvVarsDisabled,
					}),
					...(seeded.extras.tierTargets && { tierTargets: seeded.extras.tierTargets }),
					...(seeded.extras.systemOneOptOut && { systemOneOptOut: true }),
					claudeInteractive: newAgentClaudeInteractive(toolType),
				};

				// Save before showing or returning the id so follow-up CLI commands see it.
				if ((await window.maestro.sessions.setMany([newSession], [])) === false) {
					window.maestro.process.sendRemoteCreateSessionResponse(responseChannel, null);
					return;
				}
				setSessions((prev: Session[]) =>
					prev.some((session) => session.id === newId) ? prev : [...prev, newSession]
				);
				// Finish routing before the CLI can send the new agent its first turn.
				if (seeded.extras.tokenProxyMode) {
					await applySeededTokenProxy(newId, seeded.extras);
				} else {
					await applyDefaultAgentTokenProxy(newId);
				}
				if (!background) switchActiveSession(newId, 'create-agent');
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
				const routedSession = findSession(newId);
				if (routedSession && routedSession !== newSession) {
					await persistSessionBestEffort(routedSession, 'new CLI-created session');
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
		},

		'maestro:remoteDeleteSession': async ({ sessionId }: { sessionId: string }) => {
			const known = findSession(sessionId);
			if (!known || refuseStationAgentRemoval(known)) return;

			// The group's Offboarding prompt runs first, and removal waits for it.
			await offboardBeforeRemoval(sessionId);
			const session = findSession(sessionId);
			if (!session) return;

			const ignoreKill = (op: Promise<unknown>) => op.catch(() => {});
			await ignoreKill(killAgentAiProcesses(sessionId));
			await ignoreKill(window.maestro.process.kill(`${sessionId}-terminal`));
			for (const tab of session.terminalTabs || []) {
				await ignoreKill(window.maestro.process.kill(`${sessionId}-terminal-${tab.id}`));
			}

			try {
				await window.maestro.playbooks.deleteAll(sessionId);
			} catch (error) {
				captureException(error, { extra: { sessionId, operation: 'remote-delete-playbooks' } });
			}

			setSessions((prev: Session[]) => {
				const filtered = prev.filter((s) => s.id !== sessionId);
				if (filtered.length > 0 && useSessionStore.getState().activeSessionId === sessionId) {
					switchActiveSession(filtered[0].id, 'delete-agent-survivor');
				}
				return filtered;
			});

			try {
				await window.maestro.sessions.setMany([], [sessionId]);
			} catch (persistErr) {
				logger.error('[Remote] Failed to persist session removal:', undefined, persistErr);
			}
		},

		'maestro:remoteUpdateSessionCwd': ({ sessionId, newCwd, responseChannel }) => {
			const reply = makeResultResponder(
				(ch, res) => window.maestro.process.sendRemoteUpdateSessionCwdResponse(ch, res),
				responseChannel
			);
			const session = findSession(sessionId);
			if (!session) {
				reply.fail('Agent not found');
				return;
			}
			const blocker = workingDirectoryChangeBlocker(session);
			if (blocker) {
				reply.fail(blocker);
				return;
			}
			updateSessionWith(sessionId, (s) => withWorkingDirectory(s, newCwd));
			reply.ok();
		},

		'maestro:remoteUpdateSessionSsh': async ({ sessionId, sshPatch, responseChannel }) => {
			const reply = makeResultResponder(
				(ch, res) => window.maestro.process.sendRemoteUpdateSessionSshResponse(ch, res),
				responseChannel
			);
			const session = findSession(sessionId);
			if (!session) {
				reply.fail('Agent not found');
				return;
			}
			if (isStationPointer(session.liftedTo)) {
				reply.fail('This agent’s SSH configuration is managed by its Federation station.');
				return;
			}
			if (session.aiPid && session.aiPid > 0) {
				reply.fail('Agent process is running; stop it before changing SSH config');
				return;
			}

			const merged = { ...(session.sessionSshRemoteConfig ?? {}), ...sshPatch };
			const normalized = {
				...merged,
				enabled: merged.enabled ?? false,
				remoteId: merged.remoteId ?? null,
			};
			updateSessionWith(sessionId, (s) => ({ ...s, sessionSshRemoteConfig: normalized }));
			await persistSessionBestEffort(
				{ ...session, sessionSshRemoteConfig: normalized },
				'session SSH config'
			);
			reply.ok();
		},

		'maestro:remoteUpdateSessionConfig': async ({ sessionId, configPatch, responseChannel }) => {
			const reply = makeResultResponder<{
				success: boolean;
				error?: string;
				notices?: string[];
				[key: string]: unknown;
			}>(
				(ch, res) => window.maestro.process.sendRemoteUpdateSessionConfigResponse(ch, res),
				responseChannel
			);
			const session = findSession(sessionId);
			if (!session) {
				reply.fail('Agent not found');
				return;
			}

			const patchObj = configPatch as Record<string, unknown>;
			if ('tabProviderSelection' in patchObj) {
				reply.fail(
					'Per-tab provider switching has been removed. Change the provider in Edit Agent.'
				);
				return;
			}
			const requestedToolType =
				typeof patchObj.toolType === 'string' ? (patchObj.toolType as ToolType) : undefined;
			const migrationAction =
				typeof patchObj.migrationAction === 'string' ? patchObj.migrationAction : undefined;

			// 1. Provider switch / translation
			if (migrationAction === 'switch') {
				try {
					if (!requestedToolType) throw new Error('Switching provider requires a destination');
					const studioOn = selectStudioEnabled(useSettingsStore.getState());
					let notices: string[];
					if (studioOn && !isSessionRemote(session) && !session.liftedTo) {
						const inlineResult = switchSessionProviderInline(sessionId, requestedToolType);
						if (inlineResult.blockedReason) throw new Error(inlineResult.blockedReason);
						notices = inlineResult.notices;
					} else {
						notices = switchProviderWithoutConversion(sessionId, requestedToolType);
					}
					const switched = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
					if (switched) {
						const saved = await window.maestro.sessions.setMany([switched as any], []);
						if (saved === false) throw new Error('Failed to save switched provider');
					}
					reply.ok({ notices });
				} catch (error) {
					reply.fail(errorMessage(error));
				}
				return;
			}
			// One tab goes on without a conversion: the choice the card's review offers.
			if (migrationAction === 'continue') {
				try {
					const tabId = typeof patchObj.tabId === 'string' ? patchObj.tabId : undefined;
					if (!tabId || !isTranslationFallback(patchObj.translationFallback))
						throw new Error('Continuing without a conversion requires a tab and a choice');
					const notices = await continueWithoutTranslation(
						sessionId,
						tabId,
						requestedToolType ?? translationReviewDestination(session, tabId),
						patchObj.translationFallback
					);
					reply.ok({ notices });
				} catch (error) {
					reply.fail(errorMessage(error));
				}
				return;
			}
			if (requestedToolType || migrationAction) {
				const action = migrationAction ?? 'apply';
				if (!VALID_MIGRATION_ACTIONS.has(action)) {
					reply.fail('Invalid migration action');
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
					reply.fail(errorMessage(error));
					return;
				}
				const report = await requestProviderTranslation({
					agentId: sessionId,
					tabId,
					destination,
					action: action as 'plan' | 'apply' | 'status' | 'recover' | 'rollback',
					acceptLimitations: patchObj.acceptTranslationLimitations === true,
					projectResourcesIntoRepo: patchObj.projectResourcesIntoRepo === true,
					planId:
						typeof patchObj.migrationPlanId === 'string' ? patchObj.migrationPlanId : undefined,
					selectedUserResources: Array.isArray(patchObj.selectedUserResources)
						? (patchObj.selectedUserResources as string[])
						: undefined,
				});
				window.maestro.process.sendRemoteUpdateSessionConfigResponse(responseChannel, report);
				return;
			}

			// 2. Federation lift
			if ('liftedTo' in patchObj) {
				const pointer = readLiftedTo(patchObj.liftedTo);
				const liftBy = typeof patchObj.liftBy === 'number' ? patchObj.liftBy : undefined;
				const refusal = !pointer
					? "Invalid value for field 'liftedTo'"
					: readLiftedTo(session.liftedTo)
						? 'Agent was already lifted'
						: liftBy !== undefined && Date.now() > liftBy
							? 'The move reached this window after Maestro stopped waiting for it'
							: liftBusyReason(session);
				if (refusal || !pointer) {
					reply.fail(refusal ?? "Invalid value for field 'liftedTo'");
					return;
				}
				const idsIn = (value: unknown): string[] =>
					Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
				const moved = idsIn(patchObj.liftedQueueItemIds);
				const kept = idsIn(patchObj.keptQueueItemIds);
				const applyLift = (s: Session): Session => ({
					...s,
					...pointer.tokenSource,
					liftedTo: pointer,
					hostedOptOut: undefined,
					executionQueue: queueAfterLift(s.executionQueue ?? [], moved, kept),
				});
				// Saved before anything leaves the queue: a refusal here removes the host's copy, so the
				// messages must still be on this side.
				const saveError = await saveAgentOrReason(applyLift(session));
				if (saveError !== undefined) {
					reply.fail(`Could not save the agent: ${saveError}`);
					return;
				}
				// A moved message kept for an automatic retry waits in the host's queue now: the retry here
				// ends, or it would send its own copy as well. One the host did not take waits here, held.
				for (const tab of session.aiTabs) {
					const heldItemId = getRetryEntry(sessionId, tab.id)?.heldItemId;
					if (!heldItemId) continue;
					if (moved.includes(heldItemId)) settleRetryOnHost(sessionId, tab.id);
					else if (kept.includes(heldItemId)) {
						settleRetryOnHost(sessionId, tab.id, {
							error: 'The host did not take this message when the agent moved.',
						});
					}
				}
				updateSessionWith(sessionId, applyLift);
				reply.ok();
				return;
			}

			// 3. Federation Move Back (unlift)
			if ('returnedFromHost' in patchObj) {
				const returned = readReturnedFromHost(patchObj.returnedFromHost);
				const restoreBy = typeof patchObj.restoreBy === 'number' ? patchObj.restoreBy : undefined;
				const refusal = !returned
					? "Invalid value for field 'returnedFromHost'"
					: restoreBy !== undefined && Date.now() > restoreBy
						? 'The move back reached this window after Maestro stopped waiting for it'
						: returnRestoreRefusal(session);
				if (refusal || !returned) {
					reply.fail(refusal ?? "Invalid value for field 'returnedFromHost'");
					return;
				}
				const applyReturn = (s: Session): Session =>
					withReturnedFromHost(
						s as unknown as Record<string, unknown>,
						returned
					) as unknown as Session;
				const saveError = await saveAgentOrReason(applyReturn(session));
				if (saveError !== undefined) {
					reply.fail(`Could not save the agent: ${saveError}`);
					return;
				}
				updateSessionWith(sessionId, applyReturn);
				reply.ok();
				return;
			}

			// 4. Files panel root switch
			if ('fileTreeRoot' in patchObj) {
				const requested = patchObj.fileTreeRoot;
				if (requested !== null && typeof requested !== 'string') {
					reply.fail("Invalid value for 'fileTreeRoot'");
					return;
				}
				let switched: Session;
				try {
					switched = withFileTreeRoot(session, requested);
				} catch (err) {
					reply.fail(errorMessage(err));
					return;
				}
				updateSessionWith(sessionId, (s) => {
					try {
						return withFileTreeRoot(s, requested);
					} catch {
						return s;
					}
				});
				await persistSessionBestEffort(switched, 'Files panel root');
				reply.ok();
				return;
			}

			// 5. Per-AI-tab config patch
			const targetTabId = typeof patchObj.tabId === 'string' ? patchObj.tabId : undefined;
			if (targetTabId !== undefined) {
				if (
					'tabProvider' in patchObj ||
					'providerSessions' in patchObj ||
					'pendingTranslation' in patchObj
				) {
					reply.fail('Use tab provider to select a provider through the parking operation.');
					return;
				}
				const tabPatch: Record<string, unknown> = {};
				for (const key of Object.keys(patchObj)) {
					const kind = TAB_EDITABLE_KEYS[key];
					if (!kind) continue;
					const value = patchObj[key];
					if (value === null) {
						tabPatch[key] = undefined;
						continue;
					}
					const valid =
						kind === 'boolean'
							? typeof value === 'boolean'
							: kind === 'string'
								? typeof value === 'string'
								: kind === 'cyber'
									? session.toolType === 'codex' && isCodexCyberAccessProgram(value)
									: kind === 'pins'
										? Array.isArray(value)
										: asThinkingMode(value) !== undefined;
					if (!valid) {
						reply.fail(`Invalid value for tab field '${key}'`);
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
					reply.fail('No editable tab fields in patch');
					return;
				}
				if (!session.aiTabs?.some((t) => t.id === targetTabId)) {
					reply.fail('Tab not found');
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
						reply.fail(errorMessage(error));
						return;
					}
				}

				const thinking =
					'showThinking' in tabPatch ? (asThinkingMode(tabPatch.showThinking) ?? 'off') : undefined;
				delete tabPatch.showThinking;
				const pins =
					'pinnedMessages' in tabPatch ? normalizeMessagePins(tabPatch.pinnedMessages) : undefined;
				delete tabPatch.pinnedMessages;

				const applyTabPatch = (s: Session): Session => ({
					...s,
					aiTabs: mapSessionTab(s.aiTabs, targetTabId, (t) => {
						const next = { ...t, ...tabPatch };
						if ('agentSessionId' in tabPatch && tabPatch.agentSessionId !== t.agentSessionId) {
							next.nativeSessionBinding = undefined;
						}
						if (
							'pendingMergedContext' in tabPatch &&
							tabPatch.pendingMergedContext !== t.pendingMergedContext
						) {
							next.pendingContextInLogs = undefined;
						}
						return next;
					}),
				});

				if (Object.keys(tabPatch).length > 0) updateSessionWith(sessionId, applyTabPatch);
				if (thinking !== undefined) setTabThinkingMode(sessionId, targetTabId, thinking);
				if (pins) setTabPins(sessionId, targetTabId, pins);
				if (typeof tabPatch.starred === 'boolean') {
					starHostedTab(session, targetTabId, tabPatch.starred);
				}
				if (typeof tabPatch.agentSessionId === 'string') {
					updateHostedTab(session, targetTabId, { agentSessionId: tabPatch.agentSessionId });
				}

				try {
					// The store's record holds the settings and thinking writes above; the patch goes on
					// top of it (a no-op once it was applied), and on the captured record when the store
					// has none.
					const stored = selectSessionById(sessionId)(useSessionStore.getState());
					await window.maestro.sessions.setMany([applyTabPatch(stored ?? session) as any], []);
				} catch (persistErr) {
					logger.error('[Remote] Failed to persist tab config:', undefined, persistErr);
					reply.fail('Failed to persist tab config');
					return;
				}
				reply.ok();
				return;
			}

			// 6. Standard allowlisted session config fields + archive toggle
			const hasArchivedOp = Object.prototype.hasOwnProperty.call(patchObj, 'archived');
			let archivedOp: boolean | undefined;
			if (hasArchivedOp) {
				if (typeof patchObj.archived !== 'boolean') {
					reply.fail("Invalid value for field 'archived'");
					return;
				}
				archivedOp = patchObj.archived;
			}

			const runProblem = runSettingsProblem(patchObj, session.toolType);
			if (runProblem) {
				reply.fail(runProblem);
				return;
			}
			const updated: Partial<Session> = {};
			for (const key of Object.keys(patchObj)) {
				if (!EDITABLE_SESSION_CONFIG_KEYS.has(key)) continue;
				const value = patchObj[key];
				if (key === 'codexTransport' && value !== null && !isCodexTransport(value)) {
					reply.fail(`Invalid value for field '${key}'`);
					return;
				}
				if (key === 'harnessControlMode' && value !== null && !isHarnessControlMode(value)) {
					reply.fail(`Invalid value for field '${key}'`);
					return;
				}
				if (key === 'harnessControlMode' && value === 'current') {
					updated.harnessControlMode = undefined;
					continue;
				}
				if (key === 'sessionKind') {
					if (value !== null && value !== 'agent' && value !== 'conversation') {
						reply.fail(`Invalid value for field '${key}'`);
						return;
					}
					updated.sessionKind = value === 'conversation' ? 'conversation' : undefined;
					if (value !== 'conversation') updated.archivedAt = undefined;
					continue;
				}
				(updated as Record<string, unknown>)[key] = value === null ? undefined : value;
			}

			const patch = patchObj;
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
					reply.fail(edit.error);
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
					reply.fail(edit.error);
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
					reply.fail(edit.error);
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
					reply.fail(problem);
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
					reply.fail(
						'Background requests are routed by the token proxy, so a target cannot be set in the change that turns the proxy off or sets another gateway.'
					);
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
				reply.fail(gatewayProblem);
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
					reply.fail(modeResult.error);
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
					reply.fail(result.error);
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
					reply.fail(result.error);
					return;
				}
				updated.tokenProxyRetrieval = result.retrieval ? undefined : false;
			}

			// The System One opt-out goes through the validator the Models tab switch
			// uses. On is the absence of the field, so `false` and `null` both clear
			// it. The write below flushes to main, which is where a `maestro-cli s1`
			// request and the system prompt builder read it.
			if ('autoDrive' in patch) {
				const edit = parseAutoDriveEdit(patch.autoDrive, session.autoDrive);
				if (!edit.ok) {
					reply.fail(edit.error);
					return;
				}
				updated.autoDrive = edit.autoDrive;
			}
			if ('systemOneOptOut' in patch) {
				const edit = parseSystemOneOptOutEdit(patch.systemOneOptOut);
				if (!edit.ok) {
					reply.fail(edit.error);
					return;
				}
				updated.systemOneOptOut = edit.optOut;
			}

			// Peer grants (`update-agent --group-peers`, `--worktree-peers`, `--all-peers`)
			// are `null` (off) or a pair with a bit set, never an arbitrary object.
			for (const key of PEER_GRANT_FIELDS) {
				if (!(key in patch)) continue;
				const grant = parsePeerGrantValue(patch[key]);
				if (!grant.ok) {
					reply.fail(`${key}: ${grant.error}`);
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
					reply.fail(rows.error);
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
					reply.fail(parsed.error);
					return;
				}
				const problem = peerAgentEditsProblem(
					parsed.edits,
					new Set(sessionsRef.current.map((s) => s.id)),
					sessionId
				);
				if (problem) {
					reply.fail(problem);
					return;
				}
				const applied = applyPeerAgentEdits(
					'peerAgents' in updated ? updated.peerAgents : session.peerAgents,
					parsed.edits
				);
				if (!applied.ok) {
					reply.fail(applied.error);
					return;
				}
				updated.peerAgents = applied.peerAgents;
			}

			// The Agent Resilience switches, the Codex auto reset, the Additional
			// Directories list and parking an environment variable. Checked and
			// worked out by the shared function, against this agent's own records.
			const extras = applyAgentConfigExtras(session, patch);
			if (!extras.ok) {
				reply.fail(extras.error);
				return;
			}
			Object.assign(updated, extras.updated);

			if (patchObj.customContextWindow === null) {
				updated.contextWindowSource = undefined;
			}

			// A conductor writes env without having seen the secret vars; they are kept against the
			// record as it is when the patch is applied.
			const keepEnv = patchObj.customEnvVarsKeep;
			if (keepEnv !== undefined && !isEnvKeepList(keepEnv)) {
				reply.fail("Invalid value for field 'customEnvVarsKeep'");
				return;
			}
			const writtenEnv = updated.customEnvVars;

			if (Object.keys(updated).length === 0 && archivedOp === undefined) {
				reply.fail('No editable config fields in patch');
				return;
			}

			if (Object.keys(updated).length > 0) {
				const previousValues: Partial<Session> = {};
				let committedSession: Session | undefined;
				updateSessionWith(sessionId, (s) => {
					if (keepEnv && 'customEnvVars' in updated) {
						updated.customEnvVars =
							withKeptEnvVars(writtenEnv, s.customEnvVars, keepEnv) ?? undefined;
					}
					for (const key of Object.keys(updated) as Array<keyof Session>) {
						(previousValues as Record<string, unknown>)[key] = s[key];
					}
					committedSession = { ...s, ...updated };
					return committedSession;
				});

				const rollback = () => {
					updateSessionWith(sessionId, (s) => {
						let changed = false;
						const next = { ...s };
						for (const key of Object.keys(updated) as Array<keyof Session>) {
							if (Object.is(s[key], updated[key])) {
								(next as Record<string, unknown>)[key] = previousValues[key];
								changed = true;
							}
						}
						return changed ? next : s;
					});
				};

				try {
					const saved = await window.maestro.sessions.setMany(
						[(committedSession ?? { ...session, ...updated }) as any],
						[]
					);
					if (saved === false) {
						rollback();
						reply.fail('Failed to save session config');
						return;
					}
				} catch (persistErr) {
					rollback();
					logger.error('[Remote] Failed to persist session config:', undefined, persistErr);
					reply.fail(
						persistErr instanceof Error ? persistErr.message : 'Failed to save session config'
					);
					return;
				}
			}

			if (archivedOp !== undefined) {
				if (archivedOp) {
					const result = await archiveConversation(sessionId, { silent: true });
					if (!result.archived) {
						reply.fail(result.blockedReason ?? 'Failed to archive thread');
						return;
					}
				} else {
					const live = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
					if (!live || !isConversationSession(live)) {
						reply.fail('Only single-conversation threads can be restored from archive');
						return;
					}
					if (
						isArchivedConversation(live) &&
						!(await unarchiveConversation(sessionId, { select: false, silent: true }))
					) {
						reply.fail('Failed to save restored thread state');
						return;
					}
				}
			}

			reply.ok();
		},

		'maestro:remoteRenameSession': async ({ sessionId, newName, responseChannel }) => {
			const session = findSession(sessionId);
			if (!session) {
				window.maestro.process.sendRemoteRenameSessionResponse(responseChannel, false);
				return;
			}

			setSessions((prev: Session[]) => {
				const updated = prev.map((s) => (s.id === sessionId ? { ...s, name: newName } : s));
				const sess = updated.find((s) => s.id === sessionId);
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

			// Baseline keeps concurrent Move Back restores intact (#2199).
			await persistSessionBestEffort({ ...session, name: newName }, 'session rename', session);
			window.maestro.process.sendRemoteRenameSessionResponse(responseChannel, true);
		},

		// --- Group CRUD ---
		'maestro:remoteCreateGroup': async ({
			name,
			emoji,
			parentGroupId: requestedParentGroupId,
			appearance,
			responseChannel,
		}) => {
			const respond = (result: { id: string } | null) =>
				window.maestro.process.sendRemoteCreateGroupResponse(responseChannel, result);
			const trimmed = name.trim();
			const parentGroupId =
				typeof requestedParentGroupId === 'string' && requestedParentGroupId
					? requestedParentGroupId
					: undefined;
			const validated = validateGroupAppearance({
				emoji,
				icon: appearance?.icon,
				color: appearance?.color,
			});
			if (
				!trimmed ||
				!canCreateGroupInside(useSessionStore.getState().groups, parentGroupId) ||
				!validated.ok
			) {
				respond(null);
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
			respond(persisted ? { id: newGroupId } : null);
		},

		'maestro:remoteRenameGroup': ({ groupId, name, responseChannel }) => {
			const trimmed = name.trim();
			if (!trimmed) {
				window.maestro.process.sendRemoteRenameGroupResponse(responseChannel, false);
				return;
			}
			setGroups((prev: Group[]) =>
				prev.map((g) => (g.id === groupId ? { ...g, name: trimmed.toUpperCase() } : g))
			);
			window.maestro.process.sendRemoteRenameGroupResponse(responseChannel, true);
		},

		'maestro:remoteUpdateGroup': async ({
			groupId,
			update,
			responseChannel,
		}: {
			groupId: string;
			update: GroupUpdateRequest;
			responseChannel: string;
		}) => {
			const respond = (success: boolean) =>
				window.maestro.process.sendRemoteUpdateGroupResponse(responseChannel, success);
			const validated = validateGroupUpdate(update ?? {});
			if (!validated.ok) {
				respond(false);
				return;
			}
			const request = validated.value;
			const currentGroups = useSessionStore.getState().groups;
			if (
				!currentGroups.some((g) => g.id === groupId) ||
				(request.parentGroupId && !canSetGroupParent(currentGroups, groupId, request.parentGroupId))
			) {
				respond(false);
				return;
			}
			const nextGroups = applyGroupUpdate(
				currentGroups,
				groupId,
				request,
				new Set(request.clear ?? [])
			);
			setGroups(() => nextGroups);
			respond(await flushGroupsToDisk());
		},

		// A remote write to a group's Group Settings profile and pill label
		// (`maestro-cli update-group-settings`). The service folds the typed patch
		// into the form the dialog would hold and builds the profile with the
		// dialog's own validator, so a flag and a click store the same thing; the
		// group list is flushed before answering, so the caller's readback is
		// deterministic.
		'maestro:remoteUpdateGroupSettings': async ({
			groupId,
			request,
			responseChannel,
		}: {
			groupId: string;
			request: unknown;
			responseChannel: string;
		}) => {
			const result = await applyRemoteGroupSettings(groupId, request);
			window.maestro.process.sendRemoteUpdateGroupSettingsResponse(responseChannel, result);
		},

		'maestro:remoteDeleteGroup': ({ groupId }: { groupId: string }) => {
			setSessions((prev: Session[]) =>
				prev.map((s) => (s.groupId === groupId ? { ...s, groupId: undefined } : s))
			);
			setGroups((prev: Group[]) => removeGroupAndPromoteChildren(prev, groupId));
		},

		'maestro:remoteMoveSessionToGroup': ({ sessionId, groupId, responseChannel }) => {
			if (!findSession(sessionId)) {
				window.maestro.process.sendRemoteMoveSessionToGroupResponse(responseChannel, false);
				return;
			}
			setSessions((prev: Session[]) => withAgentInGroup(prev, sessionId, groupId));
			window.maestro.process.sendRemoteMoveSessionToGroupResponse(responseChannel, true);
		},
	});
}
